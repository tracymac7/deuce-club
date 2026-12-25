import { encode as encodeQR } from 'uqr';
import { BILLING_CONFIG } from '../billing-config';

export interface PayPolicy {
  mode: 'live' | 'free' | 'static' | 'redirect';
  priceFen: number;
  unit: 'COUNT' | 'POINT';
  units: number;
  canonical?: string;
}

export interface PayActionResponse {
  state: 'unlocked' | 'ready' | 'insufficient' | 'waiting' | 'pending';
  reference?: string;
  url?: string;
  expires?: number | null;
  priceFen?: number;
  unit?: 'COUNT' | 'POINT';
  units?: number;
}

export const PAY_MESSAGES: Record<string, string> = {
  session: '无法读取购买凭据。请允许本站使用 Cookie，返回原浏览器重试。已付款请勿重复购买。',
  owner: '此浏览器无法验证原订单。请回到付款时的浏览器，保留订单编号，不要重复付款。',
  offline: '暂时无法连接支付宝支付服务，请稍后重试。已付款请勿重复支付。',
  plan: '一人付 ¥1.90 套餐尚未匹配或已变更，暂时无法下单。',
  limit: '查询过于频繁，请稍后再试。',
  expired: '原付款入口已过期。如已付款请点击查询解锁，切勿重复付款。',
  link: '付款链接未通过安全验证，请稍后重试。',
  review: '核销未完成，请保留订单编号联系运营者，切勿重复购买。',
  access: '暂时无法核实可用次数，请稍后重试。已付款请勿重复购买。',
  pending: '正在确认订单，请稍后点击查询，无需重新付款。',
  unavailable: '暂时无法确认支付结果，请保留本页并稍后重试。已付款请勿重复支付。',
};

function makeTimeout(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

export function isTemporaryPayError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  if (err && typeof err === 'object') {
    const e = err as { name?: string; message?: string; status?: number };
    if (e.name === 'TimeoutError') return true;
    if (e.message === 'unavailable' && typeof e.status === 'number' && [502, 503, 504].includes(e.status)) {
      return true;
    }
  }
  return false;
}

export function formatPayPrice(priceFen: number): string {
  return `¥${(priceFen / 100).toFixed(2)}`;
}

export function formatPayQuota(unit: 'COUNT' | 'POINT', units: number): string {
  return `${units}${unit === 'POINT' ? ' 积分' : ' 次'}`;
}

export class PayClient {
  public policy: PayPolicy = {
    mode: 'static',
    priceFen: BILLING_CONFIG.proSku.priceFen,
    unit: 'COUNT',
    units: 1,
  };

  public async fetchConfig(): Promise<PayPolicy> {
    try {
      const res = await fetch('/api/pay/config', {
        cache: 'no-store',
        signal: makeTimeout(4000),
      });
      if (res.status === 404) {
        this.policy = BILLING_CONFIG.canonicalPayOrigin
          ? {
              mode: 'redirect',
              priceFen: 190,
              unit: 'COUNT',
              units: 1,
              canonical: BILLING_CONFIG.canonicalPayOrigin.replace(/\/$/, ''),
            }
          : { mode: 'static', priceFen: 190, unit: 'COUNT', units: 1 };
        return this.policy;
      }
      if (res.ok) {
        const cfg = (await res.json()) as {
          enabled?: boolean;
          mode?: string;
          canonical?: string;
          priceFen?: number;
          unit?: 'COUNT' | 'POINT';
          units?: number;
        };
        if (cfg.enabled === false && cfg.mode === 'free') {
          this.policy = { mode: 'free', priceFen: 190, unit: 'COUNT', units: 1 };
          return this.policy;
        }
        if (cfg.enabled === true && cfg.canonical && window.location.origin !== cfg.canonical) {
          this.policy = {
            mode: 'redirect',
            priceFen: 190,
            unit: 'COUNT',
            units: 1,
            canonical: cfg.canonical,
          };
          return this.policy;
        }
        if (
          cfg.enabled === true &&
          cfg.priceFen === 190 &&
          ((cfg.unit === 'COUNT' && cfg.units === 1) ||
            (cfg.unit === 'POINT' && Number.isSafeInteger(cfg.units) && (cfg.units ?? 0) > 0))
        ) {
          this.policy = {
            mode: 'live',
            priceFen: cfg.priceFen,
            unit: cfg.unit,
            units: cfg.units!,
          };
          return this.policy;
        }
      }
    } catch {
      // Static preview or temporary network blip
    }
    if (BILLING_CONFIG.canonicalPayOrigin) {
      this.policy = {
        mode: 'redirect',
        priceFen: 190,
        unit: 'COUNT',
        units: 1,
        canonical: BILLING_CONFIG.canonicalPayOrigin.replace(/\/$/, ''),
      };
    }
    return this.policy;
  }

  public async ensureGuestSession(): Promise<{ ok: boolean; isPro: boolean; reference: string | null }> {
    const run = async () => {
      const res = await fetch('/api/pay/session', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: makeTimeout(15000),
      });
      const body = (await res.json()) as {
        ok?: boolean;
        isPro?: boolean;
        reference?: string | null;
        error?: string;
      };
      if (!res.ok || body.ok !== true) {
        throw Object.assign(new Error(body.error || 'session'), { status: res.status });
      }
      return { ok: true, isPro: body.isPro === true, reference: body.reference ?? null };
    };
    const navLocks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (navLocks && typeof navLocks.request === 'function') {
      return navLocks.request('deuceclub-guest', run);
    }
    return run();
  }

  public async request(
    action: 'prepare' | 'start' | 'check' | 'unlock',
    orderId: string
  ): Promise<PayActionResponse> {
    const res = await fetch(`/api/pay/${action}`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: orderId }),
      signal: makeTimeout(30000),
    });
    const body = (await res.json()) as PayActionResponse & { error?: string };
    if (!res.ok) {
      throw Object.assign(new Error(body.error || 'unavailable'), { status: res.status });
    }
    return body;
  }

  public renderQrToCanvas(canvas: HTMLCanvasElement, url: string): boolean {
    try {
      const { data } = encodeQR(url, { border: 4, ecc: 'M' });
      const size = data.length;
      const cell = 5;
      canvas.width = size * cell;
      canvas.height = size * cell;
      const ctx = canvas.getContext('2d');
      if (!ctx) return false;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#071f1c';
      data.forEach((row, y) => {
        row.forEach((dark, x) => {
          if (dark) ctx.fillRect(x * cell, y * cell, cell, cell);
        });
      });
      return true;
    } catch {
      return false;
    }
  }
}
