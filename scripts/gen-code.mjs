#!/usr/bin/env node
/**
 * Generate offline-verifiable Deuce Club redemption codes.
 * Usage:
 *   npm run gen-code pro       # generates 1 lifetime CLUB PRO code (DC-PRO-XXXX-CCCC)
 *   npm run gen-code pack 5    # generates 5 +20-match pack codes (DC-P20-XXXX-CCCC)
 */

const SALT = 'DEUCE_CLUB_PAY_V1_2026';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function checksum(tier, nonce) {
  const input = `${SALT}:${tier}:${nonce}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  let v = h >>> 0;
  let tag = '';
  for (let i = 0; i < 4; i++) {
    tag += ALPHABET[v % ALPHABET.length];
    v = Math.floor(v / ALPHABET.length);
  }
  return tag;
}

function makeCode(tier) {
  let nonce = '';
  for (let i = 0; i < 4; i++) {
    nonce += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  }
  return `DC-${tier}-${nonce}-${checksum(tier, nonce)}`;
}

const rawType = (process.argv[2] || 'pro').toLowerCase();
const count = Math.max(1, Math.min(50, Number(process.argv[3] || 1)));
const tier = rawType === 'pack' || rawType === 'p20' ? 'P20' : 'PRO';

console.log(`Generating ${count} ${tier === 'PRO' ? 'CLUB PRO (¥6.90 永久)' : '能量包 +20局 (¥1.90)'} code(s):`);
for (let i = 0; i < count; i++) {
  console.log(' ', makeCode(tier));
}
