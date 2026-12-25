import {
  BALL_RADIUS_M,
  COURT_HALF_WIDTH_M,
  COURT_LENGTH_M,
  COURT_LIMIT_X,
  PLAYERS,
  RACKETS,
  SURFACES,
} from '../data';
import type { BallState, FootworkState, LineCallResult, ShotPlan } from '../types';

export function clamp(v: number, lo = 0, hi = 1): number {
  return Math.min(hi, Math.max(lo, v));
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function easeOutCubic(t: number): number {
  const x = clamp(t);
  return 1 - (1 - x) ** 3;
}

export function smoothstep(t: number): number {
  const x = clamp(t);
  return x * x * (3 - 2 * x);
}

/** Deterministic PRNG (Mulberry32) for identical serve sequences in PK Challenge mode */
export function seededRandom(seed: number, step: number): number {
  let t = (seed + step * 0x6d2b79f5) | 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/**
 * Evaluate exact ITF singles line call in real meters.
 * x in [-1, 1] maps to [-4.115m, +4.115m]; z in [0, 1] maps to [0, 23.77m].
 */
export function judgeLineCall(x: number, z: number, nearSide = false): LineCallResult {
  const sideOver = (Math.abs(x) - 1) * COURT_HALF_WIDTH_M;
  const deepOver = (nearSide ? z - 1 : -z) * COURT_LENGTH_M;
  const maxOver = Math.max(sideOver, deepOver);
  const gap = maxOver - BALL_RADIUS_M;
  const isBaseline = deepOver > sideOver;
  const out = gap > 1e-6;
  const lineKiss = !out && maxOver >= -0.085;
  const side: -1 | 1 = x < 0 ? -1 : 1;
  const lineName = isBaseline ? '底线' : x < 0 ? '左边线' : '右边线';
  return {
    x,
    z,
    out,
    lineKiss,
    isBaseline,
    nearSide,
    side,
    cm: Math.max(1, Math.round(Math.abs(gap) * 100)),
    lineName,
  };
}

/** Net top tape height in meters as a function of court lateral coordinate x */
export function netTapeHeight(x: number): number {
  const span = Math.min(1.4, Math.abs(x) / 1.38);
  return 0.914 + 0.156 * span * span;
}

/** Evaluate 3D court position (x, z, h in meters) of an active ball at normalized time u in [0, 1] */
export function sampleBallPosition(ball: BallState, u: number): { x: number; z: number; h: number } {
  const t = clamp(u, 0, 1.35);
  const bU = ball.bounceU;
  if (t <= bU) {
    const f = t / Math.max(0.001, bU);
    const zStart = ball.incoming ? 0 : 1;
    const z = lerp(zStart, ball.bounceZ, f);
    const x = lerp(ball.startX, ball.bounceX, f) + Math.sin(Math.PI * f) * ball.spin;
    const h = (1 - f) * ball.startH + 4 * f * (1 - f) * ball.arc;
    return { x, z, h: Math.max(0, h) };
  }
  const f = (t - bU) / Math.max(0.001, 1 - bU);
  const zEnd = ball.incoming ? 1 : 0;
  const z = lerp(ball.bounceZ, zEnd, f);
  const x = lerp(ball.bounceX, ball.endX, f);
  const h = ball.endH * f * (1 + 0.56 * (1 - f));
  return { x, z, h: Math.max(0, h) };
}

/**
 * Evaluate player's footwork stance relative to the incoming ball's expected baseline crossing.
 * Positive delta = ball is to the player's right (forehand); negative = left (backhand).
 */
export function evaluateFootwork(
  playerX: number,
  targetBallX: number,
  racketId: number,
  heroId: number
): FootworkState {
  const racket = RACKETS[racketId] ?? RACKETS[0];
  const hero = PLAYERS[heroId] ?? PLAYERS[5];
  const reachScale = racket.sweetBonus * (0.94 + 0.06 * hero.speedStat);

  const delta = targetBallX - playerX;
  const dist = Math.abs(delta);
  const side: -1 | 1 = delta >= 0 ? 1 : -1;

  // Ideal horizontal spacing from player's body center to contact point (~0.28 court units ≈ 1.15m)
  // Physically realistic human arm + racket reach: beyond ~0.52 court units (~2.1m) is a clean whiff!
  const idealSpacing = 0.28;
  const forehandX = clamp(targetBallX - idealSpacing, -COURT_LIMIT_X, COURT_LIMIT_X);
  const backhandX = clamp(targetBallX + idealSpacing, -COURT_LIMIT_X, COURT_LIMIT_X);

  const sweetTol = 0.145 * reachScale;
  const maxReach = clamp(0.50 * (0.92 + 0.08 * reachScale), 0.48, 0.56);
  const stretchStart = maxReach - 0.105;

  const cramped = dist < 0.115;
  const ideal = !cramped && Math.abs(dist - idealSpacing) <= sweetTol;
  const ready = dist >= 0.09 && dist <= stretchStart;
  const stretch = dist > stretchStart && dist <= maxReach;
  const tooFar = dist > maxReach;

  return {
    delta,
    dist,
    side,
    ready,
    ideal,
    cramped,
    stretch,
    tooFar,
    forehandX,
    backhandX,
  };
}

/** Compute outgoing shot speed, net clearance, sweet-spot status, and placement label */
export function evaluateStroke(
  plan: ShotPlan,
  footwork: FootworkState,
  heroId: number,
  racketId: number,
  surfaceId: number,
  fromX: number
): {
  isBackhand: boolean;
  isSweet: boolean;
  wellTimed: boolean;
  speedKmh: number;
  clearance: number;
  placementLabel: string;
} {
  const hero = PLAYERS[heroId] ?? PLAYERS[5];
  const racket = RACKETS[racketId] ?? RACKETS[0];
  const surface = SURFACES[surfaceId] ?? SURFACES[3];

  const isBackhand = footwork.side < 0;
  const timingWindow = 0.185 * racket.sweetBonus;
  const wellTimed = Math.abs(plan.timingOffset) <= timingWindow;
  const isSweet = footwork.ideal && wellTimed && plan.power >= 0.42 && !plan.call.out;

  const baseSpeed = 104 + plan.power * 72;
  const sweetBoost = isSweet ? 16 : footwork.cramped || footwork.stretch ? -14 : 0;
  const bhFactor = isBackhand ? (hero.oneHandedBH ? 0.99 : 0.96) : 1.02;
  const surfaceFactor = surface.bounceSpeed < 1 ? 1.05 : surface.bounceSpeed > 1.15 ? 0.94 : 1.0;
  const speedKmh = Math.round(
    clamp(baseSpeed * hero.powerStat * racket.speedBonus * bhFactor * surfaceFactor + sweetBoost, 78, 224)
  );

  // Net clearance heuristic: only truly reckless full-power shots from cramped/desperate stretch catch the tape
  const apexMargin =
    0.36 -
    (plan.power > 0.95 ? (plan.power - 0.95) * 1.5 : 0) -
    (footwork.cramped ? 0.16 : 0) -
    (footwork.stretch ? 0.12 : 0) +
    (surface.bounceHeight - 1) * 0.16;
  const clearance = apexMargin;

  // Tactical placement label
  let placementLabel = '';
  const lateralSwing = Math.abs(plan.targetX - fromX);
  const nearSideline = Math.abs(plan.targetX) >= 0.72 && !plan.call.out;
  if (nearSideline && lateralSwing >= 0.95) {
    placementLabel = '大角度斜线';
  } else if (nearSideline && Math.sign(plan.targetX) === Math.sign(fromX) && Math.abs(fromX) > 0.35) {
    placementLabel = '压线直线';
  } else if (!plan.call.out && plan.targetZ <= 0.08 && plan.power > 0.72) {
    placementLabel = '底线深球';
  }

  return {
    isBackhand,
    isSweet,
    wellTimed,
    speedKmh,
    clearance,
    placementLabel,
  };
}
