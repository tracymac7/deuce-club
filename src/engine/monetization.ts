import { encode as encodeQR } from 'uqr';
import { BILLING_CONFIG } from '../billing-config';
import { PLAYERS, SURFACES } from '../data';
import type { CareerStats, MatchState } from '../types';

const WALLET_KEY = 'deuce-club.wallet.v1';

export interface WalletState {
  dayKey: string;
  dailyLeft: number;
  bonusMatches: number;
  isPro: boolean;
  racketsUnlocked: boolean;
  sharesToday: number;
  myRefCode: string;
  claimedRefFrom: string;
  redeemedCodes: string[];
  duelBonusesToday: number;
  /** Server-verified OPCPay reference once unlocked */
  proOrderRef: string;
  /** Current in-flight 32-hex order ID preserved across Alipay app redirect/return */
  pendingOrderId: string;
  /** Provider reference returned by Worker for pending order */
  pendingReference: string;
}

export interface RedeemResult {
  ok: boolean;
  message: string;
  unlockedPro?: boolean;
  addedMatches?: number;
}

export interface RenderedPoster {
  dataUrl: string;
  blob: Blob | null;
  filename: string;
  inviteUrl: string;
}

function getTodayKey(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function makeRefCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 4; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return `DC${out}`;
}

function makeOrderHex32(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replaceAll('-', '').toLowerCase();
  }
  let hex = '';
  for (let i = 0; i < 32; i++) {
    hex += Math.floor(Math.random() * 16).toString(16);
  }
  return hex;
}

const CODE_SALT = 'DEUCE_CLUB_PAY_V1_2026';

export function computeCodeChecksum(tier: 'PRO' | 'P20', nonce: string): string {
  const input = `${CODE_SALT}:${tier}:${nonce.toUpperCase()}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let v = h >>> 0;
  let tag = '';
  for (let i = 0; i < 4; i++) {
    tag += alphabet[v % alphabet.length];
    v = Math.floor(v / alphabet.length);
  }
  return tag;
}

export function generateRedemptionCode(tier: 'PRO' | 'P20', customNonce?: string): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const nonce =
    customNonce?.toUpperCase().slice(0, 4) ||
    Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return `DC-${tier}-${nonce}-${computeCodeChecksum(tier, nonce)}`;
}

export class MonetizationManager {
  public wallet: WalletState;

  constructor() {
    this.wallet = this.load();
    this.rolloverDayIfNeeded();
  }

  private load(): WalletState {
    const today = getTodayKey();
    const fresh: WalletState = {
      dayKey: today,
      dailyLeft: BILLING_CONFIG.dailyFreeMatches,
      bonusMatches: 0,
      isPro: false,
      racketsUnlocked: false,
      sharesToday: 0,
      myRefCode: makeRefCode(),
      claimedRefFrom: '',
      redeemedCodes: [],
      duelBonusesToday: 0,
      proOrderRef: '',
      pendingOrderId: '',
      pendingReference: '',
    };
    try {
      const raw = localStorage.getItem(WALLET_KEY);
      if (!raw) return fresh;
      const parsed = JSON.parse(raw) as Partial<WalletState>;
      return {
        ...fresh,
        ...parsed,
        redeemedCodes: Array.isArray(parsed.redeemedCodes) ? parsed.redeemedCodes : [],
      };
    } catch {
      return fresh;
    }
  }

  public save(): void {
    try {
      localStorage.setItem(WALLET_KEY, JSON.stringify(this.wallet));
    } catch {
      // ignore quota errors
    }
  }

  public rolloverDayIfNeeded(): void {
    const today = getTodayKey();
    if (this.wallet.dayKey !== today) {
      this.wallet.dayKey = today;
      this.wallet.dailyLeft = BILLING_CONFIG.dailyFreeMatches;
      this.wallet.sharesToday = 0;
      this.wallet.duelBonusesToday = 0;
      this.save();
    }
  }

  public getTotalMatchesLeft(): number {
    this.rolloverDayIfNeeded();
    if (this.wallet.isPro) return Infinity;
    return Math.max(0, this.wallet.dailyLeft) + Math.max(0, this.wallet.bonusMatches);
  }

  public canStartSolo(): boolean {
    return this.wallet.isPro || this.getTotalMatchesLeft() > 0;
  }

  public consumeSoloMatch(): boolean {
    this.rolloverDayIfNeeded();
    if (this.wallet.isPro) return true;
    if (this.wallet.dailyLeft > 0) {
      this.wallet.dailyLeft--;
      this.save();
      return true;
    }
    if (this.wallet.bonusMatches > 0) {
      this.wallet.bonusMatches--;
      this.save();
      return true;
    }
    return false;
  }

  public isRacketUnlocked(racketId: number): boolean {
    if (racketId === 0) return true;
    return this.wallet.isPro || this.wallet.racketsUnlocked;
  }

  public getShareQuotaLeftToday(): number {
    this.rolloverDayIfNeeded();
    return Math.max(0, BILLING_CONFIG.maxDailyShareBonuses - this.wallet.sharesToday);
  }

  public getInviteUrl(): string {
    const url = new URL(window.location.href);
    url.search = '';
    url.hash = '';
    url.searchParams.set('ref', this.wallet.myRefCode);
    return url.toString();
  }

  public buildInviteCopyText(stats: CareerStats): string {
    const url = this.getInviteUrl();
    const speedLine =
      stats.topSpeed > 0 ? `我刚刚打出了 ${stats.topSpeed} km/h 制胜球！` : '超上头的 3D 决胜两分网球！';
    return `🎾 ${speedLine}点链接进入 DEUCE CLUB 领 +${BILLING_CONFIG.referralWelcomeBonus} 局好友福利，还能和我在线开房对打：${url}`;
  }

  public canNativeShareLink(): boolean {
    if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return false;
    const ua = navigator.userAgent || '';
    if (/MicroMessenger/i.test(ua) && !/wxwork/i.test(ua)) return false;
    return true;
  }

  public canNativeShareFile(blob: Blob | null, filename: string): boolean {
    if (!blob || typeof navigator === 'undefined' || typeof navigator.share !== 'function') return false;
    try {
      const file = new File([blob], filename, { type: 'image/png' });
      return typeof navigator.canShare === 'function' ? navigator.canShare({ files: [file] }) : false;
    } catch {
      return false;
    }
  }

  /** Claim instant share reward (up to 2x per day) + permanently unlock high-tier rackets */
  public claimShareReward(): { grantedMatches: number; unlockedRackets: boolean; message: string } {
    this.rolloverDayIfNeeded();
    const unlockedNow = !this.wallet.racketsUnlocked;
    this.wallet.racketsUnlocked = true;

    if (!this.wallet.isPro && this.wallet.sharesToday < BILLING_CONFIG.maxDailyShareBonuses) {
      this.wallet.sharesToday++;
      const bonus = BILLING_CONFIG.shareBonusMatches;
      this.wallet.bonusMatches += bonus;
      this.save();
      return {
        grantedMatches: bonus,
        unlockedRackets: unlockedNow,
        message: unlockedNow
          ? `福利已到账！获赠 +${bonus} 局能量，并已永久解锁「重炮」「旋风」高阶球拍`
          : `福利已到账！获赠 +${bonus} 局畅玩能量`,
      };
    }

    this.save();
    return {
      grantedMatches: 0,
      unlockedRackets: unlockedNow,
      message: unlockedNow
        ? '已为你永久解锁「重炮」「旋风」高阶球拍！'
        : this.wallet.isPro
          ? '专属邀请链接已就绪，好友通过链接进场立领 +3 局！'
          : '专属邀请链接已就绪（今日免费分享局数已领完，明日 0 点刷新）',
    };
  }

  /** Process incoming ?ref=XXXX referral link — awards friend welcome gift once */
  public claimIncomingReferral(refCode: string | null): string | null {
    if (!refCode) return null;
    const clean = refCode.trim().toUpperCase();
    if (!/^DC[A-Z0-9]{4}$/.test(clean)) return null;
    if (clean === this.wallet.myRefCode) return null;
    if (this.wallet.claimedRefFrom) return null;

    this.wallet.claimedRefFrom = clean;
    this.wallet.bonusMatches += BILLING_CONFIG.referralWelcomeBonus;
    this.wallet.racketsUnlocked = true;
    this.save();
    return `收到好友邀请礼！已自动到账 +${BILLING_CONFIG.referralWelcomeBonus} 局畅玩额度并解锁全套高阶球拍`;
  }

  /** Reward both players when a real Friend Duel match connects (max 2x/day) */
  public claimDuelConnectBonus(): number {
    this.rolloverDayIfNeeded();
    if (this.wallet.isPro || this.wallet.duelBonusesToday >= 2) return 0;
    this.wallet.duelBonusesToday++;
    this.wallet.bonusMatches += BILLING_CONFIG.duelMatchBonus;
    this.save();
    return BILLING_CONFIG.duelMatchBonus;
  }

  /** Get or generate a persistent 32-hex order ID so returning from Alipay checks the exact same order */
  public getOrCreatePendingOrderId(overrideOrderId?: string | null): string {
    if (overrideOrderId && /^[0-9a-f]{32}$/.test(overrideOrderId)) {
      if (this.wallet.pendingOrderId !== overrideOrderId) {
        this.wallet.pendingOrderId = overrideOrderId;
        this.save();
      }
      return overrideOrderId;
    }
    if (/^[0-9a-f]{32}$/.test(this.wallet.pendingOrderId)) {
      return this.wallet.pendingOrderId;
    }
    const created = makeOrderHex32();
    this.wallet.pendingOrderId = created;
    this.wallet.pendingReference = '';
    this.save();
    return created;
  }

  public setPendingReference(reference: string): void {
    if (reference && this.wallet.pendingReference !== reference) {
      this.wallet.pendingReference = reference;
      this.save();
    }
  }

  /** Apply a server-verified OPCPay Pro unlock grant */
  public applyServerProGrant(reference: string): void {
    this.wallet.isPro = true;
    this.wallet.racketsUnlocked = true;
    if (reference) this.wallet.proOrderRef = reference;
    this.wallet.pendingOrderId = '';
    this.wallet.pendingReference = '';
    this.save();
  }

  /** Redeem an offline signed activation code or promotional code */
  public redeemActivationCode(rawCode: string): RedeemResult {
    const code = rawCode.trim().toUpperCase();
    if (!code) {
      return { ok: false, message: '请输入兑换码或激活码' };
    }
    if (this.wallet.redeemedCodes.includes(code)) {
      return { ok: false, message: '该兑换码已经在本机使用过啦' };
    }

    if (code === 'DEUCE2026' || code === 'XMAS2026') {
      this.wallet.redeemedCodes.push(code);
      this.wallet.bonusMatches += 10;
      this.wallet.racketsUnlocked = true;
      this.save();
      return {
        ok: true,
        addedMatches: 10,
        message: '兑换成功！已到账 +10 局畅玩额度并解锁全套球拍',
      };
    }

    const match = /^DC-(PRO|P20)-([A-Z0-9]{4})-([A-Z0-9]{4})$/.exec(code);
    if (!match) {
      return { ok: false, message: '兑换码格式不正确（示例：DC-PRO-XXXX-XXXX）' };
    }
    const [, tier, nonce, check] = match as unknown as [string, 'PRO' | 'P20', string, string];
    if (computeCodeChecksum(tier, nonce) !== check) {
      return { ok: false, message: '兑换码校验失败，请检查是否输入有误' };
    }

    this.wallet.redeemedCodes.push(code);
    this.wallet.racketsUnlocked = true;
    if (tier === 'PRO') {
      this.wallet.isPro = true;
      this.save();
      return {
        ok: true,
        unlockedPro: true,
        message: '激活成功！欢迎成为 DEUCE CLUB 永久 Pro 会员',
      };
    }

    this.wallet.bonusMatches += 20;
    this.save();
    return {
      ok: true,
      addedMatches: 20,
      message: '兑换成功！已立即到账 +20 局永久畅玩能量',
    };
  }

  /**
   * Render a crisp 720×1080 editorial share poster WITH a real scannable QR code
   * pointing to the player's referral link, and return both dataUrl & Blob for reliable
   * inline preview, mobile long-press save, desktop download, and Web Share!
   */
  public async renderSharePoster(state: MatchState, stats: CareerStats): Promise<RenderedPoster | null> {
    try {
      const W = 720;
      const H = 1080;
      const c = document.createElement('canvas');
      c.width = W;
      c.height = H;
      const ctx = c.getContext('2d')!;
      const inviteUrl = this.getInviteUrl();

      // Background dark pine gradient
      const bg = ctx.createLinearGradient(0, 0, W, H);
      bg.addColorStop(0, state.holiday ? '#101b3d' : '#081817');
      bg.addColorStop(0.55, '#0c2220');
      bg.addColorStop(1, '#061110');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, W, H);

      // Load cover photo softly into upper half (same-origin relative path, never taints canvas)
      await new Promise<void>((resolve) => {
        const img = new Image();
        img.onload = () => {
          ctx.save();
          ctx.globalAlpha = 0.42;
          const scale = Math.max(W / img.width, 540 / img.height);
          const dw = img.width * scale;
          const dh = img.height * scale;
          ctx.drawImage(img, W - dw * 0.85, 0, dw, dh);
          ctx.restore();
          const fade = ctx.createLinearGradient(0, 200, 0, 580);
          fade.addColorStop(0, 'rgba(8,22,21,0)');
          fade.addColorStop(1, '#091817');
          ctx.fillStyle = fade;
          ctx.fillRect(0, 200, W, 380);
          resolve();
        };
        img.onerror = () => resolve();
        img.src = './assets/cover.jpg';
      });

      // Top club emblem (tennis ball with seam arcs)
      ctx.save();
      ctx.fillStyle = '#c8ff2e';
      ctx.beginPath();
      ctx.arc(64, 68, 20, 0, Math.PI * 2);
      ctx.fill();
      ctx.clip();
      ctx.strokeStyle = '#0d1c19';
      ctx.lineWidth = 3.2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(44, 68, 16, -0.78, 0.78);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(84, 68, 16, Math.PI - 0.78, Math.PI + 0.78);
      ctx.stroke();
      ctx.restore();

      ctx.font = '800 18px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = 'rgba(244,248,247,0.82)';
      ctx.fillText('DEUCE TENNIS CLUB', 100, 74);

      if (this.wallet.isPro) {
        ctx.fillStyle = 'rgba(255, 215, 102, 0.2)';
        ctx.strokeStyle = '#ffd766';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.roundRect(W - 188, 48, 136, 38, 19);
        ctx.fill();
        ctx.stroke();
        ctx.font = '800 15px system-ui, sans-serif';
        ctx.fillStyle = '#ffd766';
        ctx.textAlign = 'center';
        ctx.fillText('★ CLUB PRO', W - 120, 73);
        ctx.textAlign = 'left';
      }

      // Main Headline
      const hero = PLAYERS[state.heroId] ?? PLAYERS[5];
      const surface = SURFACES[state.surfaceId] ?? SURFACES[3];
      ctx.fillStyle = '#c8ff2e';
      ctx.font = '800 22px system-ui, sans-serif';
      ctx.fillText(state.holiday ? '❄ 圣诞雪夜限定赛 · 决胜两分' : '/// 决胜两分网球战报', 54, 412);

      ctx.fillStyle = '#ffffff';
      ctx.font = '900 italic 82px system-ui, sans-serif';
      ctx.fillText('DEUCE', 50, 496);

      ctx.fillStyle = 'rgba(235, 245, 243, 0.78)';
      ctx.font = '600 22px system-ui, sans-serif';
      ctx.fillText(`球员 ${hero.name} · ${surface.venueName}${state.holiday ? '（雪夜）' : ''}`, 54, 540);

      // 4 Stat Cards
      const topSpeed = Math.max(state.topSpeed, stats.topSpeed);
      const bestRally = Math.max(state.bestRally, stats.bestRally);
      const cards: Array<[string, string]> = [
        [`${topSpeed || '--'} km/h`, '个人最快球速'],
        [`${bestRally} 拍`, '最长回合拉锯'],
        [`${stats.wins} 胜`, `最高 ${stats.bestStreak} 连胜`],
        [`${Math.max(state.peakCombo, stats.totalPerfects)} 次`, '累计甜点击球'],
      ];

      cards.forEach(([val, lbl], idx) => {
        const col = idx % 2;
        const row = Math.floor(idx / 2);
        const cx = 54 + col * 314;
        const cy = 578 + row * 140;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.roundRect(cx, cy, 298, 120, 22);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = '#c8ff2e';
        ctx.font = '900 38px system-ui, sans-serif';
        ctx.fillText(val, cx + 24, cy + 58);
        ctx.fillStyle = 'rgba(226, 238, 236, 0.72)';
        ctx.font = '600 18px system-ui, sans-serif';
        ctx.fillText(lbl, cx + 24, cy + 94);
      });

      // Bottom Invite Footer with REAL scannable QR code
      ctx.fillStyle = 'rgba(200, 255, 46, 0.12)';
      ctx.strokeStyle = 'rgba(200, 255, 46, 0.45)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(54, 882, W - 108, 152, 22);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.font = '800 24px system-ui, sans-serif';
      ctx.fillText(`微信扫码进场 · 领 +${BILLING_CONFIG.referralWelcomeBonus} 局福利`, 80, 938);
      ctx.fillStyle = 'rgba(235, 245, 243, 0.78)';
      ctx.font = '600 18px system-ui, sans-serif';
      ctx.fillText(`邀请码 ${this.wallet.myRefCode} · 同步解锁全部高阶球拍`, 80, 976);
      ctx.fillStyle = '#c8ff2e';
      ctx.font = '600 15px system-ui, sans-serif';
      const shortUrl = inviteUrl.replace(/^https?:\/\//, '');
      ctx.fillText(shortUrl.length > 38 ? shortUrl.slice(0, 38) + '…' : shortUrl, 80, 1012);

      // Draw QR code on right side of invite card
      try {
        const qr = encodeQR(inviteUrl, { border: 2, ecc: 'M' });
        const qrSize = 116;
        const qrX = W - 54 - qrSize - 18;
        const qrY = 900;
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.roundRect(qrX, qrY, qrSize, qrSize, 12);
        ctx.fill();
        const mod = (qrSize - 12) / qr.data.length;
        ctx.fillStyle = '#071f1c';
        qr.data.forEach((row, ry) => {
          row.forEach((dark, rx) => {
            if (dark) {
              ctx.fillRect(qrX + 6 + rx * mod, qrY + 6 + ry * mod, Math.ceil(mod), Math.ceil(mod));
            }
          });
        });
      } catch {
        // text invite link still visible
      }

      const dataUrl = c.toDataURL('image/png');
      const blob = await new Promise<Blob | null>((resolve) => {
        try {
          c.toBlob((b) => resolve(b), 'image/png');
        } catch {
          resolve(null);
        }
      });

      return {
        dataUrl,
        blob,
        filename: `deuce-club-${this.wallet.myRefCode}.png`,
        inviteUrl,
      };
    } catch {
      return null;
    }
  }
}
