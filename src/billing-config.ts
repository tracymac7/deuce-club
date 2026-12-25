/**
 * Minimal quota configuration for Deuce Club redemption-code unlocks.
 * Generate codes locally via `npm run gen-code pro` or `npm run gen-code pack 5`.
 */
export const BILLING_CONFIG = {
  /** Free solo matches granted every calendar day */
  dailyFreeMatches: 5,
};
