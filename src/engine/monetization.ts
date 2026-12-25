import { BILLING_CONFIG } from '../billing-config';

const WALLET_KEY = 'deuce-club.wallet.v1';

export interface WalletState {
  dayKey: string;
  dailyLeft: number;
  bonusMatches: number;
  isPro: boolean;
  racketsUnlocked: boolean;
  redeemedCodes: string[];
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
      redeemedCodes: [],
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
      this.save();
    }
  }

  public getTotalMatchesLeft(): number {
    this.rolloverDayIfNeeded();
    if (this.wallet.isPro) return Infinity;
    return Math.max(0, this.wallet.dailyLeft) + Math.max(0, this.wallet.bonusMatches);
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

  public redeemActivationCode(rawCode: string): RedeemResult {
    const code = rawCode.trim().toUpperCase();
    if (!code) {
      return { ok: false, message: '请输入兑换码' };
    }
    if (this.wallet.redeemedCodes.includes(code)) {
      return { ok: false, message: '该兑换码已使用' };
    }

    if (code === 'DEUCE2026' || code === 'XMAS2026') {
      this.wallet.redeemedCodes.push(code);
      this.wallet.bonusMatches += 10;
      this.wallet.racketsUnlocked = true;
      this.save();
      return {
        ok: true,
        addedMatches: 10,
        message: '兑换成功，已到账 +10 局',
      };
    }

    const match = /^DC-(PRO|P20)-([A-Z0-9]{4})-([A-Z0-9]{4})$/.exec(code);
    if (!match) {
      return { ok: false, message: '兑换码无效' };
    }
    const [, tier, nonce, check] = match as unknown as [string, 'PRO' | 'P20', string, string];
    if (computeCodeChecksum(tier, nonce) !== check) {
      return { ok: false, message: '兑换码无效' };
    }

    this.wallet.redeemedCodes.push(code);
    this.wallet.racketsUnlocked = true;
    if (tier === 'PRO') {
      this.wallet.isPro = true;
      this.save();
      return {
        ok: true,
        unlockedPro: true,
        message: '兑换成功，已解锁永久无限畅玩',
      };
    }

    this.wallet.bonusMatches += 20;
    this.save();
    return {
      ok: true,
      addedMatches: 20,
      message: '兑换成功，已到账 +20 局',
    };
  }
}
