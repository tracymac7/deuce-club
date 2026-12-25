/**
 * Operator configuration for Deuce Club viral sharing & lightweight payments.
 *
 * Works out-of-the-box on static hosting (GitHub Pages) via:
 *   1. Daily free quota + viral referral links (?ref=...) + shareable match posters.
 *   2. External checkout links (e.g. Afdian / Breadfast / Alipay) + offline signed redemption codes.
 *
 * To upgrade to direct server-verified Alipay checkout (e.g. opcpay + Cloudflare Worker),
 * simply set `apiBase` to your Worker URL (implementing POST /api/pay/checkout & GET /api/pay/verify).
 */

export interface ProductSku {
  id: 'pack_20' | 'club_pro';
  name: string;
  badge: string;
  priceCny: string;
  priceFen: number;
  grantsMatches?: number;
  grantsPro?: boolean;
  perks: string[];
  /** Optional external checkout URL (Afdian / Mianbaoduo / Alipay payment link) */
  checkoutUrl: string;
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
   * Optional backend API base URL (e.g. 'https://pay.yourdomain.com') for direct
   * server-verified Alipay / opcpay checkout. Leave empty on static GitHub Pages.
   */
  apiBase: '',

  /** Optional operator contact hint shown in checkout sheet for support / code lookup */
  supportHint: '完成支付后将自动发放解锁码，或联系俱乐部运营者获取兑换码',

  products: [
    {
      id: 'club_pro',
      name: '俱乐部永久 Pro',
      badge: '最超值 · 一次买断',
      priceCny: '¥6.90',
      priceFen: 690,
      grantsPro: true,
      perks: [
        '永久无限单机局数（告别每日次数限制）',
        '永久解锁「重炮」「旋风」全部高阶球拍',
        '球场记分牌与战绩海报专属 CLUB PRO 金标',
      ],
      checkoutUrl: '',
    },
    {
      id: 'pack_20',
      name: '畅玩能量包（+20 局）',
      badge: '轻尝鲜 · 永不过期',
      priceCny: '¥1.90',
      priceFen: 190,
      grantsMatches: 20,
      perks: [
        '立即增加 20 局单机比赛额度（跨天累计不清零）',
        '同步永久解锁「重炮」「旋风」全套高阶球拍',
      ],
      checkoutUrl: '',
    },
  ] as ProductSku[],
};
