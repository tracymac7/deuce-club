/**
 * Operator configuration for Deuce Club viral sharing & single-tier ¥1.90 OPCPay (Alipay) checkout.
 *
 * Payment architecture mirrors RallyLens (`tennispro`):
 *   - Single SKU: CNY 1.90 (190 fen, QUANTITY / COUNT / 1) -> permanent CLUB PRO unlock.
 *   - Backend: Cloudflare Worker (`worker/index.js`) + D1 (`DB`) + `opcpay` 0.3.5.
 *   - Same-origin HttpOnly session cookie (`__Host-dc-guest`), QR code + Alipay link,
 *     idempotent `session` -> `prepare` -> `start` -> `check` -> `unlock` server verification.
 */

export interface ProductSku {
  id: 'club_pro';
  name: string;
  badge: string;
  priceCny: string;
  priceFen: number;
  grantsPro: true;
  perks: string[];
}

export const BILLING_CONFIG = {
  /** Free solo matches granted every calendar day */
  dailyFreeMatches: 5,
  /** Bonus matches granted per valid share action */
  shareBonusMatches: 3,
  /** Maximum instant share bonuses per calendar day */
  maxDailyShareBonuses: 2,
  /** Bonus matches granted to a newly invited friend opening a ?ref= link */
  referralWelcomeBonus: 3,
  /** Bonus matches granted when completing a real Friend Duel connection */
  duelMatchBonus: 2,

  /**
   * Optional canonical Cloudflare Worker HTTPS origin (e.g. 'https://deuce.mistankite.com').
   * When deployed on Cloudflare Workers directly, leave empty to use same-origin `/api/pay/*`.
   * If a user visits a static mirror (like GitHub Pages), setting this lets checkout redirect cleanly.
   */
  canonicalPayOrigin: '',

  supportHint: '免登录购买，由一人付和支付宝处理支付。若已付款未到账，请保留订单编号勿重复支付。',

  proSku: {
    id: 'club_pro',
    name: '俱乐部永久 Pro',
    badge: '一次买断 · 永久生效',
    priceCny: '¥1.90',
    priceFen: 190,
    grantsPro: true,
    perks: [
      '永久无限单机局数（告别每日次数限制）',
      '永久解锁「重炮」「旋风」全部高阶球拍',
      '球场记分牌与战绩海报专属 CLUB PRO 金标',
    ],
  } as ProductSku,
};
