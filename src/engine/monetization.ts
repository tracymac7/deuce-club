import { BILLING_CONFIG, type ProductSku } from '../billing-config';
import { PLAYERS, SURFACES } from '../data';
import type { CareerStats, MatchState } from '../types';

const WALLET_KEY = 'deuce-club.wallet.v1';

export interface WalletState {
  /** Local calendar date YYYY-MM-DD for daily quota reset */
  dayKey: string;
  /** Daily free matches left today */
  dailyLeft: number;
  /** Persistent bonus matches (never expire across days: from referrals, shares, or energy packs) */
  bonusMatches: number;
  /** Whether permanent CLUB PRO is unlocked */
  isPro: boolean;
  /** Whether high-tier rackets (Power / Spin) are unlocked via share, referral, or Pro */
  racketsUnlocked: boolean;
  /** Number of instant share bonuses claimed today */
  sharesToday: number;
  /** Unique local invite code for this browser */
  myRefCode: string;
  /** Referral code this user arrived from (prevents claiming welcome bonus twice) */
  claimedRefFrom: string;
  /** Redeemed activation codes (prevents reusing the same code) */
  redeemedCodes: string[];
  /** Total friend duel bonus claims today */
  duelBonusesToday: number;
}

export interface RedeemResult {
  ok: boolean;
  message: string;
  unlockedPro?: boolean;
  addedMatches?: number;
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

/**
 * Deterministic lightweight FNV-1a checksum used to verify offline redemption codes:
 *   Format:
 *     - Pro lifetime pass:  DC-PRO-XXXX-CCCC
 *     - +20 matches pack:   DC-P20-XXXX-CCCC
 *   (Plus built-in demo trial code `DEUCE2026` for instant testing / early-bird fans!)
 */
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

  /** Consume 1 match quota when starting a solo match (returns false if empty) */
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
    if (racketId === 0) return true; // Balanced racket is always free
    return this.wallet.isPro || this.wallet.racketsUnlocked;
  }

  public getShareQuotaLeftToday(): number {
    this.rolloverDayIfNeeded();
    return Math.max(0, BILLING_CONFIG.maxDailyShareBonuses - this.wallet.sharesToday);
  }

  public getInviteUrl(): string {
    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.set('ref', this.wallet.myRefCode);
    return url.toString();
  }

  public buildInviteCopyText(stats: CareerStats): string {
    const url = this.getInviteUrl();
    const speedLine = stats.topSpeed > 0 ? `我刚刚打出了 ${stats.topSpeed} km/h 制胜球！` : '超上头的 3D 决胜两分网球！';
    return `🎾 ${speedLine}点链接进入 DEUCE CLUB 领 +${BILLING_CONFIG.referralWelcomeBonus} 局好友福利，还能和我在线开房对打：${url}`;
  }

  /** Claim instant share reward (up to 2x per day) + permanently unlock pro rackets */
  public claimShareReward(): { grantedMatches: number; unlockedRackets: boolean; message: string } {
    this.rolloverDayIfNeeded();
    const unlockedNow = !this.wallet.racketsUnlocked;
    this.wallet.racketsUnlocked = true;

    if (this.wallet.sharesToday < BILLING_CONFIG.maxDailyShareBonuses) {
      this.wallet.sharesToday++;
      const bonus = BILLING_CONFIG.shareBonusMatches;
      this.wallet.bonusMatches += bonus;
      this.save();
      return {
        grantedMatches: bonus,
        unlockedRackets: unlockedNow,
        message: unlockedNow
          ? `邀请文案已复制！获赠 +${bonus} 局能量并解锁全部高阶球拍`
          : `邀请文案已复制！获赠 +${bonus} 局畅玩能量`,
      };
    }

    this.save();
    return {
      grantedMatches: 0,
      unlockedRackets: unlockedNow,
      message: unlockedNow
        ? '邀请文案已复制！已为你解锁全部高阶球拍（今日分享能量已达上限）'
        : '邀请文案已复制！今日分享奖励已领完，明日 0 点自动刷新',
    };
  }

  /** Process incoming ?ref=XXXX referral link — awards friend welcome gift once */
  public claimIncomingReferral(refCode: string | null): string | null {
    if (!refCode) return null;
    const clean = refCode.trim().toUpperCase();
    if (!/^DC[A-Z0-9]{4}$/.test(clean)) return null;
    if (clean === this.wallet.myRefCode) return null; // self-click
    if (this.wallet.claimedRefFrom) return null; // already claimed welcome gift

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

  /** Redeem an offline signed activation code or promotional code */
  public redeemActivationCode(rawCode: string): RedeemResult {
    const code = rawCode.trim().toUpperCase();
    if (!code) {
      return { ok: false, message: '请输入兑换码或激活码' };
    }
    if (this.wallet.redeemedCodes.includes(code)) {
      return { ok: false, message: '该兑换码已经在本机使用过啦' };
    }

    // Built-in early-bird fan gift code for demo / community testing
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

    // Signed format: DC-PRO-XXXX-CCCC or DC-P20-XXXX-CCCC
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
   * Launch checkout for a product SKU:
   * - If `BILLING_CONFIG.apiBase` is configured, requests a real server-created Alipay / opcpay checkout URL.
   * - Else if `sku.checkoutUrl` is set, opens the external checkout page (Afdian / Breadfast / Alipay).
   * - Else returns `{ mode: 'manual' }` so UI guides the user cleanly to activation code / operator setup.
   */
  public async startCheckout(
    sku: ProductSku
  ): Promise<{ mode: 'redirect' | 'manual' | 'error'; url?: string; message?: string }> {
    if (BILLING_CONFIG.apiBase) {
      try {
        const returnUrl = new URL(window.location.href);
        returnUrl.search = '';
        returnUrl.searchParams.set('pay', 'return');
        returnUrl.searchParams.set('sku', sku.id);
        const res = await fetch(`${BILLING_CONFIG.apiBase.replace(/\/$/, '')}/api/pay/checkout`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ skuId: sku.id, returnUrl: returnUrl.toString() }),
        });
        const data = (await res.json()) as { checkoutUrl?: string; error?: string };
        if (res.ok && data.checkoutUrl) {
          return { mode: 'redirect', url: data.checkoutUrl };
        }
        return { mode: 'error', message: data.error || '创建支付单失败，请稍后重试' };
      } catch {
        return { mode: 'error', message: '支付服务暂不可用，请稍后重试或使用兑换码解锁' };
      }
    }

    if (sku.checkoutUrl) {
      return { mode: 'redirect', url: sku.checkoutUrl };
    }

    return {
      mode: 'manual',
      message: '当前为静态演示版：可在下方输入兑换码（体验码 XMAS2026 可领 +10 局），或在 billing-config.ts 填入你的收款链接 / 一人付后端地址立即启用实付',
    };
  }

  /** Verify server payment return (`?pay=return&order=...`) when `apiBase` is configured */
  public async verifyPaymentReturn(orderId: string | null, skuId: string | null): Promise<string | null> {
    if (!BILLING_CONFIG.apiBase || !orderId) return null;
    try {
      const res = await fetch(
        `${BILLING_CONFIG.apiBase.replace(/\/$/, '')}/api/pay/verify?order=${encodeURIComponent(orderId)}`,
        { credentials: 'include' }
      );
      const data = (await res.json()) as { paid?: boolean; skuId?: string };
      if (!res.ok || !data.paid) return null;

      const resolvedSku = data.skuId || skuId;
      if (resolvedSku === 'club_pro') {
        this.wallet.isPro = true;
        this.wallet.racketsUnlocked = true;
        this.save();
        return '支付宝支付已确认！已为你永久解锁 DEUCE CLUB Pro';
      }
      this.wallet.bonusMatches += 20;
      this.wallet.racketsUnlocked = true;
      this.save();
      return '支付宝支付已确认！+20 局畅玩能量已到账';
    } catch {
      return null;
    }
  }

  /**
   * Render a crisp 720×1080 editorial sports share poster directly on Canvas 2D
   * and trigger download (for sharing in WeChat / Moments to drive viral referrals!).
   */
  public async downloadSharePoster(state: MatchState, stats: CareerStats): Promise<boolean> {
    try {
      const W = 720;
      const H = 1080;
      const c = document.createElement('canvas');
      c.width = W;
      c.height = H;
      const ctx = c.getContext('2d')!;

      // Background dark pine gradient
      const bg = ctx.createLinearGradient(0, 0, W, H);
      bg.addColorStop(0, state.holiday ? '#101b3d' : '#081817');
      bg.addColorStop(0.55, '#0c2220');
      bg.addColorStop(1, '#061110');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, W, H);

      // Load cover photo softly into upper half
      await new Promise<void>((resolve) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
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
      ctx.fillText(state.holiday ? '❄ 圣诞雪夜限定赛 · 决胜两分' : '/// 决胜两分网球战报', 54, 418);

      ctx.fillStyle = '#ffffff';
      ctx.font = '900 italic 82px system-ui, sans-serif';
      ctx.fillText('DEUCE', 50, 502);

      ctx.fillStyle = 'rgba(235, 245, 243, 0.78)';
      ctx.font = '600 22px system-ui, sans-serif';
      ctx.fillText(`球员 ${hero.name} · ${surface.venueName}${state.holiday ? '（雪夜）' : ''}`, 54, 548);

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
        const cy = 592 + row * 144;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.roundRect(cx, cy, 298, 124, 22);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = '#c8ff2e';
        ctx.font = '900 40px system-ui, sans-serif';
        ctx.fillText(val, cx + 24, cy + 62);
        ctx.fillStyle = 'rgba(226, 238, 236, 0.72)';
        ctx.font = '600 18px system-ui, sans-serif';
        ctx.fillText(lbl, cx + 24, cy + 98);
      });

      // Bottom Invite Footer
      ctx.fillStyle = 'rgba(200, 255, 46, 0.12)';
      ctx.strokeStyle = 'rgba(200, 255, 46, 0.45)';
      ctx.beginPath();
      ctx.roundRect(54, 902, W - 108, 126, 22);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.font = '800 24px system-ui, sans-serif';
      ctx.fillText(`邀请码 ${this.wallet.myRefCode} · 进场领 +3 局免费福利`, 82, 954);
      ctx.fillStyle = '#c8ff2e';
      ctx.font = '600 17px system-ui, sans-serif';
      ctx.fillText(this.getInviteUrl().replace(/^https?:\/\//, ''), 82, 994);

      const link = document.createElement('a');
      link.download = `deuce-club-${this.wallet.myRefCode}.png`;
      link.href = c.toDataURL('image/png');
      link.click();
      return true;
    } catch {
      return false;
    }
  }
}
