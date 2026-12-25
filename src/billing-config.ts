/**
 * Configuration for Deuce Club viral sharing & redemption-code unlocks.
 *
 * Works 100% statically on GitHub Pages with zero backend required:
 *   1. Daily free quota + viral referral links (?ref=...) + QR shareable match posters.
 *   2. Offline FNV-1a signed redemption codes generated via `npm run gen-code`:
 *        - `npm run gen-code pro`      -> DC-PRO-XXXX-XXXX (permanent CLUB PRO unlimited)
 *        - `npm run gen-code pack 5`   -> DC-P20-XXXX-XXXX (+20 non-expiring matches + all rackets)
 *        - Built-in promo codes: `XMAS2026` / `DEUCE2026` (+10 matches + all rackets)
 */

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

  proPerks: [
    '永久无限单机局数（告别每日次数限制）',
    '永久解锁「重炮」「旋风」全部高阶球拍',
    '球场记分牌与战绩海报专属 CLUB PRO 金标',
  ],

  redeemHint: '支持 Pro 永久码（DC-PRO-...）、20 局能量码（DC-P20-...）及活动福利码',
};
