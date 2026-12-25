import { PLAYERS } from '../data';
import { clamp, lerp, smoothstep } from './physics';

export type Vec3 = [number, number, number];

export interface LegRig {
  sideSign: -1 | 1;
  hip: Vec3;
  knee: Vec3;
  ankle: Vec3;
  heading: number;
  heelLift: number;
}

export interface ArmRig {
  sideSign: -1 | 1;
  shoulder: Vec3;
  elbow: Vec3;
  palm: Vec3;
}

export interface AthleteRig {
  hips: Vec3;
  pelvisYaw: number;
  chest: Vec3;
  chestYaw: number;
  head: Vec3;
  faceYaw: number;
  headPitch: number;
  shoulderBank: number;
  legs: [LegRig, LegRig];
  arms: [ArmRig, ArmRig];
  hand: Vec3;
  racketAxis: Vec3;
  racketWidth: Vec3;
  racketTip: Vec3;
  load: number;
  runFactor: number;
  stridePhase: number;
  serving: boolean;
}

export interface PoseInput {
  playerId: number;
  isFar: boolean;
  velX: number; // court units / sec
  strokeSide: -1 | 1; // +1 ball to player's right (forehand), -1 left (backhand)
  strokeDt: number; // seconds relative to ball contact (negative = anticipation/windup, 0 = impact, positive = follow-through)
  chargeWind: number; // 0..1 manual hold charge intensity
  serveTime: number; // <0 when not serving; 0..1.75 during serve (1.0 = strike)
  contactOffsetCm: number; // lateral offset from player center to ball contact in cm (in screen-right space)
  contactHeightCm: number; // ball height at contact in cm
  clock: number;
  pointIndex: number;
}

// === VECTOR MATH HELPERS (centimeter local space: +X right, +Y up, +Z toward net) ===
export function vAdd(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}
export function vSub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
export function vMul(a: Vec3, k: number): Vec3 {
  return [a[0] * k, a[1] * k, a[2] * k];
}
export function vDot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
export function vLen(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}
export function vUnit(a: Vec3): Vec3 {
  const l = vLen(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}
export function vCross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}
export function vBlend(a: Vec3, b: Vec3, t: number): Vec3 {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}
export function rotY(v: Vec3, rad: number): Vec3 {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [v[0] * c - v[2] * s, v[1], v[0] * s + v[2] * c];
}
export function offsetRotY(origin: Vec3, local: Vec3, yaw: number): Vec3 {
  return vAdd(origin, rotY(local, yaw));
}

/**
 * Exact analytical 2-bone Inverse Kinematics solver using the law of cosines.
 * Keeps upper & lower bone lengths strictly invariant while bending toward `poleDir`.
 */
export function solveTwoBoneIK(
  root: Vec3,
  target: Vec3,
  upperLen: number,
  lowerLen: number,
  poleDir: Vec3
): Vec3 {
  const span = vSub(target, root);
  const rawDist = vLen(span);
  const minD = Math.abs(upperLen - lowerLen) + 0.05;
  const maxD = upperLen + lowerLen - 0.05;
  const d = clamp(rawDist, minD, maxD);
  const axis = rawDist > 1e-4 ? vMul(span, 1 / rawDist) : ([0, -1, 0] as Vec3);

  const projAlong = (d * d + upperLen * upperLen - lowerLen * lowerLen) / (2 * d);
  const perpDist = Math.sqrt(Math.max(0, upperLen * upperLen - projAlong * projAlong));

  // Orthogonalize pole hint against limb axis
  const orthoPole = vSub(poleDir, vMul(axis, vDot(axis, poleDir)));
  const bendDir = vUnit(vLen(orthoPole) > 1e-4 ? orthoPole : [0, 0, 1]);

  return vAdd(vAdd(root, vMul(axis, projAlong)), vMul(bendDir, perpDist));
}

/**
 * Shape-preserving cubic Hermite spline for irregularly spaced motion keyframes.
 * Automatically flattens tangents at local extrema so planted feet & wrists never overshoot.
 */
function sampleSpline(time: number, frames: readonly (readonly number[])[]): number[] {
  let idx = 0;
  const last = frames.length - 1;
  while (idx < last - 1 && frames[idx + 1][0] < time) {
    idx++;
  }
  const a = frames[idx];
  const b = frames[idx + 1];
  const prev = frames[Math.max(0, idx - 1)];
  const next = frames[Math.min(last, idx + 2)];

  const segDt = Math.max(1e-5, b[0] - a[0]);
  const u = clamp((time - a[0]) / segDt, 0, 1);
  const s = smoothstep(u);

  const tangent = (p0: readonly number[], p1: readonly number[], p2: readonly number[], col: number): number => {
    const d0 = p1[col] - p0[col];
    const d1 = p2[col] - p1[col];
    if (d0 * d1 <= 0) return 0; // local extremum -> zero slope prevents overshoot
    return (segDt * (p2[col] - p0[col])) / Math.max(1e-5, p2[0] - p0[0]);
  };

  const result: number[] = [];
  for (let col = 1; col < a.length; col++) {
    const m0 = tangent(prev, a, b, col);
    const m1 = tangent(a, b, next, col);
    result.push(lerp(a[col], b[col], s) + u * (1 - u) * ((1 - u) * m0 - u * m1));
  }
  return result;
}

export const RACKET_SHAFT_CM = 47;

// Columns:
// [time, pelvisYaw, chestYaw, hipY, forwardZ, rearHeelCm, racketAz, racketPitch, faceRoll, gripX, gripY, gripZ]

const FOREHAND_KEYS: readonly (readonly number[])[] = [
  [-0.62, -0.24, -0.55, 81, -2, 0, 0.72, 0.85, 0.32, 34, 117, 33],
  [-0.40, -0.58, -1.16, 78, -7, 0, -0.46, 1.02, 0.16, 51, 122, 2],
  [-0.25, -0.65, -1.32, 74, -8, 0, -1.15, 0.68, -0.22, 52, 108, -24],
  [-0.14, -0.43, -1.20, 73, -6, 0, -1.46, -0.12, -0.50, 54, 86, -14],
  [-0.075, -0.10, -0.82, 77, -1, 1, -1.06, -0.40, -0.24, 53, 81, 12],
  [0.0, 0.26, -0.18, 82, 6, 4, 0.05, 0.03, 0.05, 40, 93, 43],
  [0.068, 0.48, 0.30, 85, 11, 7, 0.96, 0.42, 0.34, 24, 117, 62],
  [0.145, 0.64, 0.84, 86, 15, 10, 1.94, 0.72, 0.74, -9, 140, 54],
  [0.25, 0.74, 1.26, 85, 16, 12, 3.52, 0.48, 1.16, -38, 151, 15],
  [0.35, 0.64, 1.35, 83, 15, 10, 4.26, 0.19, 1.38, -43, 151, 0],
  [0.55, 0.22, 0.52, 80, 7, 3, 3.12, 1.00, 0.76, -23, 134, 34],
  [0.76, 0.0, 0.0, 80, 0, 0, 1.38, 0.88, 0.12, 8, 111, 52],
];

const TWO_HAND_BH_KEYS: readonly (readonly number[])[] = [
  [-0.62, -0.26, -0.55, 81, -2, 0, 1.00, 0.88, 0.26, 20, 112, 41],
  [-0.40, -0.64, -1.25, 78, -7, 0, -0.66, 0.84, 0.26, 40, 117, 11],
  [-0.25, -0.74, -1.48, 74, -8, 0, -1.20, 0.38, 0.04, 44, 100, -6],
  [-0.14, -0.58, -1.36, 73, -5, 0, -1.28, -0.24, -0.35, 46, 83, -1],
  [-0.075, -0.22, -1.02, 76, 0, 1, -0.88, -0.36, -0.20, 45, 79, 21],
  [0.0, 0.09, -0.52, 82, 7, 3, 0.08, 0.05, 0.04, 33, 94, 45],
  [0.068, 0.41, 0.06, 85, 12, 7, 0.94, 0.36, 0.24, 10, 117, 64],
  [0.145, 0.59, 0.64, 86, 15, 10, 1.96, 0.68, 0.55, -22, 141, 54],
  [0.25, 0.70, 1.12, 85, 16, 11, 3.60, 0.44, 1.00, -39, 150, 15],
  [0.35, 0.64, 1.22, 83, 15, 9, 4.10, 0.22, 1.12, -40, 148, 3],
  [0.55, 0.25, 0.49, 80, 7, 2, 2.74, 0.98, 0.70, -13, 132, 37],
  [0.76, 0.0, 0.0, 81, 0, 0, 1.76, 0.88, 0.12, -8, 111, 52],
];

const ONE_HAND_BH_KEYS: readonly (readonly number[])[] = [
  [-0.62, -0.26, -0.55, 80, -2, 0, 0.92, 0.88, 0.34, 18, 113, 38],
  [-0.43, -0.66, -1.20, 77, -9, 0, -0.52, 1.04, 0.40, 38, 122, 6],
  [-0.28, -0.84, -1.60, 73, -12, 0, -1.02, 0.60, 0.22, 47, 111, -8],
  [-0.16, -0.78, -1.52, 72, -6, 0, -1.32, -0.16, -0.20, 49, 88, 0],
  [-0.08, -0.49, -1.22, 76, 2, 1, -0.94, -0.42, -0.28, 48, 80, 20],
  [0.0, -0.22, -0.80, 82, 9, 3, 0.08, 0.05, 0.04, 33, 94, 45],
  [0.065, -0.09, -0.54, 86, 13, 8, 0.62, 0.52, 0.26, 25, 122, 68],
  [0.14, 0.05, -0.16, 87, 15, 13, 1.36, 0.88, 0.46, -4, 151, 68],
  [0.24, 0.28, 0.16, 86, 15, 14, 2.28, 0.92, 0.68, -32, 169, 51],
  [0.35, 0.26, 0.26, 85, 12, 13, 2.82, 0.64, 0.82, -51, 167, 27],
  [0.55, 0.14, 0.16, 81, 8, 4, 2.50, 0.88, 0.60, -23, 133, 42],
  [0.76, 0.0, 0.0, 80, 0, 0, 1.76, 0.88, 0.12, -8, 111, 52],
];

const SERVE_KEYS: readonly (readonly number[])[] = [
  [0.0, -0.45, -0.58, 84, 0, 0, 1.98, -0.38, 0.20, 9, 109, 39],
  [0.28, -0.78, -0.98, 79, -5, 0, -0.10, -1.08, 0.12, 46, 97, -15],
  [0.52, -0.82, -1.18, 73, -7, 1, -0.84, 0.44, 0.16, 50, 138, -37],
  [0.68, -0.76, -1.28, 74, -7, 1, -1.28, 1.22, 0.46, 38, 154, -31],
  [0.82, -0.48, -1.20, 83, 0, 5, -2.40, -0.36, 0.62, 22, 161, -38],
  [0.90, -0.20, -0.86, 93, 6, 9, -2.22, -1.12, 0.76, 12, 177, -16],
  [0.955, 0.04, -0.48, 98, 12, 12, -0.86, 0.24, 0.48, 18, 198, 8],
  [1.0, 0.26, -0.09, 99, 17, 14, 0.70, 1.32, 0.04, 19, 203, 27],
  [1.07, 0.45, 0.50, 95, 21, 17, 1.84, 0.22, -0.62, -4, 180, 60],
  [1.18, 0.68, 1.12, 84, 24, 23, 2.82, -0.80, -1.24, -42, 108, 43],
  [1.32, 0.69, 1.20, 80, 20, 25, 3.40, -1.18, -1.38, -45, 92, 19],
  [1.52, 0.30, 0.48, 81, 9, 11, 2.10, -0.28, -0.74, -19, 99, 37],
  [1.76, 0.0, 0.0, 80, 0, 0, 1.38, 0.88, 0.12, 8, 111, 52],
];

const LATERAL_SHIFT_KEYS: readonly (readonly number[])[] = [
  [-0.62, 5],
  [-0.23, 16],
  [-0.09, 12],
  [0.0, 5],
  [0.15, -10],
  [0.29, -14],
  [0.58, -5],
  [0.76, 0],
];

const TORSO_TILT_KEYS: readonly (readonly number[])[] = [
  [-0.62, 2],
  [-0.19, 7],
  [0.0, 6],
  [0.28, -6],
  [0.65, 0],
];

const SHOULDER_BANK_KEYS: readonly (readonly number[])[] = [
  [-0.5, -1],
  [-0.15, -5],
  [0.0, -3],
  [0.16, 5],
  [0.33, 5],
  [0.73, 0],
];

const FOREHAND_OFFHAND_KEYS: readonly (readonly number[])[] = [
  [-0.62, 15, 122, 53],
  [-0.36, 28, 127, 48],
  [-0.18, 40, 120, 52],
  [-0.078, 11, 121, 61],
  [0.0, -24, 122, 54],
  [0.085, -31, 125, 36],
  [0.21, -22, 128, 24],
  [0.32, -13, 123, 26],
  [0.55, -12, 123, 41],
  [0.76, 9, 119, 53],
];

const SERVE_OFFHAND_KEYS: readonly (readonly number[])[] = [
  [0.0, 0, 111, 40],
  [0.28, -22, 132, 56],
  [0.52, -21, 184, 29],
  [0.70, -17, 191, 18],
  [0.89, -24, 154, 37],
  [1.0, -23, 128, 30],
  [1.27, -3, 118, 46],
  [1.65, 5, 119, 52],
];

const ONE_HAND_OFFHAND_KEYS: readonly (readonly number[])[] = [
  [-0.21, -39, 98, 21],
  [-0.09, -37, 100, 3],
  [0.0, -34, 110, -16],
  [0.12, -49, 127, -30],
  [0.26, -58, 135, -26],
  [0.42, -45, 119, -1],
  [0.69, -5, 115, 38],
];

interface MotionCache {
  playerId: number;
  pointIndex: number;
  time: number;
  side: -1 | 1;
  blendStart: number;
  baseRig: AthleteRig;
  lastRig: AthleteRig;
}

const BACK_LENGTHS = [53, 54, 52, 51, 52, 50, 54];
const SHOULDER_HALF_W = [18.4, 19.0, 20.6, 18.2, 17.2, 17.3, 21.8];
const CADENCE_RATES = [18.4, 19.6, 19.3, 18.5, 18.3, 20.2, 15.2];

/**
 * Stateful pose synthesizer with cross-side blending so switching between
 * forehand & backhand mid-rally transitions smoothly without popping.
 */
export class AthletePoseEngine {
  private caches: (MotionCache | null)[] = [null, null];

  public compute(input: PoseInput): AthleteRig {
    const raw = this.evaluatePose(input);
    const slot = input.isFar ? 1 : 0;
    const prev = this.caches[slot];
    const now = input.clock;

    if (
      prev &&
      prev.playerId === input.playerId &&
      prev.pointIndex === input.pointIndex &&
      now >= prev.time &&
      now - prev.time < 0.08 &&
      input.serveTime < 0 &&
      input.strokeDt < -0.014
    ) {
      const switched = input.strokeSide !== prev.side;
      const blendStart = switched ? now : prev.blendStart;
      if (blendStart >= 0) {
        const elapsed = (now - blendStart) / 0.11;
        const frac = smoothstep(elapsed);
        if (frac < 1) {
          const fromRig = switched ? prev.lastRig : prev.baseRig;
          // Ensure impact frame converges cleanly to exact target
          const alpha = Math.max(frac, smoothstep((input.strokeDt + 0.11) / 0.095));
          const merged = this.blendRigs(fromRig, raw, alpha);
          this.caches[slot] = {
            playerId: input.playerId,
            pointIndex: input.pointIndex,
            time: now,
            side: input.strokeSide,
            blendStart,
            baseRig: fromRig,
            lastRig: merged,
          };
          return merged;
        }
      }
    }

    this.caches[slot] = {
      playerId: input.playerId,
      pointIndex: input.pointIndex,
      time: now,
      side: input.strokeSide,
      blendStart: -1,
      baseRig: raw,
      lastRig: raw,
    };
    return raw;
  }

  private blendRigs(a: AthleteRig, b: AthleteRig, t: number): AthleteRig {
    const axis = vUnit(vBlend(a.racketAxis, b.racketAxis, t));
    const rawW = vBlend(a.racketWidth, b.racketWidth, t);
    const width = vUnit(vSub(rawW, vMul(axis, vDot(axis, rawW))));
    const hand = vBlend(a.hand, b.hand, t);

    const legs: [LegRig, LegRig] = [0, 1].map((idx) => ({
      sideSign: b.legs[idx].sideSign,
      hip: vBlend(a.legs[idx].hip, b.legs[idx].hip, t),
      knee: vBlend(a.legs[idx].knee, b.legs[idx].knee, t),
      ankle: vBlend(a.legs[idx].ankle, b.legs[idx].ankle, t),
      heading: lerp(a.legs[idx].heading, b.legs[idx].heading, t),
      heelLift: lerp(a.legs[idx].heelLift, b.legs[idx].heelLift, t),
    })) as [LegRig, LegRig];

    const arms: [ArmRig, ArmRig] = [0, 1].map((idx) => ({
      sideSign: b.arms[idx].sideSign,
      shoulder: vBlend(a.arms[idx].shoulder, b.arms[idx].shoulder, t),
      elbow: vBlend(a.arms[idx].elbow, b.arms[idx].elbow, t),
      palm: vBlend(a.arms[idx].palm, b.arms[idx].palm, t),
    })) as [ArmRig, ArmRig];

    return {
      hips: vBlend(a.hips, b.hips, t),
      pelvisYaw: lerp(a.pelvisYaw, b.pelvisYaw, t),
      chest: vBlend(a.chest, b.chest, t),
      chestYaw: lerp(a.chestYaw, b.chestYaw, t),
      head: vBlend(a.head, b.head, t),
      faceYaw: lerp(a.faceYaw, b.faceYaw, t),
      headPitch: lerp(a.headPitch, b.headPitch, t),
      shoulderBank: lerp(a.shoulderBank, b.shoulderBank, t),
      legs,
      arms,
      hand,
      racketAxis: axis,
      racketWidth: width,
      racketTip: vAdd(hand, vMul(axis, RACKET_SHAFT_CM)),
      load: lerp(a.load, b.load, t),
      runFactor: lerp(a.runFactor, b.runFactor, t),
      stridePhase: b.stridePhase,
      serving: b.serving,
    };
  }

  private evaluatePose(inp: PoseInput): AthleteRig {
    const profile = PLAYERS[inp.playerId] ?? PLAYERS[5];
    const flip = inp.isFar ? -1 : 1;
    const serving = inp.serveTime >= 0;
    // In local player coordinates (+X = player's right):
    // Near player (flip=+1): screen-right strokeSide (+1) is forehand (+1)
    // Far player (flip=-1): screen-right strokeSide (+1) is far player's left = backhand (-1)
    const s: -1 | 1 = serving ? 1 : ((inp.strokeSide * flip) >= 0 ? 1 : -1);
    const isBH = s < 0;
    const isOneHandBH = isBH && profile.oneHandedBH;

    const t = serving ? inp.serveTime : inp.strokeDt;
    const stridePhase = inp.clock * (CADENCE_RATES[inp.playerId] ?? 19) * 0.72 + inp.playerId * 0.42;
    // Responsive run detection (activates noticeably even at moderate jog velocity!)
    const velNorm = clamp(Math.abs(inp.velX) / 1.15, 0, 1);
    const strideSin = Math.sin(stridePhase);
    // Keep athletic running steps visible right up until the final plant (~0.14s before contact)
    const plantGate = 1 - smoothstep((inp.strokeDt + 0.14) / 0.10) * (1 - smoothstep((inp.strokeDt - 0.14) / 0.18));
    const runFactor = serving ? 0 : velNorm * plantGate;
    // Athletic split-step micro-hop right as opponent strikes (~0.85s before ball arrives)
    const splitHop = serving ? 0 : Math.sin(Math.PI * clamp((inp.strokeDt + 0.86) / 0.22)) * (1 - smoothstep(velNorm * 2));

    // While sprinting hard to chase a wide ball, defer full stroke-coil lock so legs & hips visibly run first!
    const rawLoad = serving
      ? 1 - smoothstep((t - 1.52) / 0.24)
      : inp.strokeDt < -0.58
        ? inp.chargeWind
        : inp.strokeDt < 0
          ? Math.max(inp.chargeWind, smoothstep((inp.strokeDt + 0.56) / 0.28))
          : 1 - smoothstep((t - 0.50) / 0.25);
    const sprintSuppress = serving || inp.strokeDt > -0.24 ? 1 : 1 - runFactor * 0.62;
    const load = rawLoad * sprintSuppress;

    const press = serving ? 0 : smoothstep((t + 0.30) / 0.30) * (1 - smoothstep(t / 0.26));
    const prep = serving ? 0 : load * (1 - smoothstep((t - 0.28) / 0.42));

    const track = serving
      ? SERVE_KEYS
      : isOneHandBH
        ? ONE_HAND_BH_KEYS
        : isBH
          ? TWO_HAND_BH_KEYS
          : FOREHAND_KEYS;

    const [
      hipTurn,
      bodyTurn,
      hipLevel,
      advanceZ,
      rearHeel,
      racketAz,
      racketPitch,
      faceRoll,
      gripX,
      gripY,
      gripZ,
    ] = sampleSpline(t, track);

    const signedRun = clamp(inp.velX / 1.15, -1, 1) * flip * runFactor;
    const runDirSign = signedRun >= 0 ? 1 : -1;
    // Turn pelvis & torso authentically into the sprint direction (no crab-gliding!)
    const sprintTurnPelvis = signedRun * 0.58 * (1 - load * 0.45);
    const sprintTurnChest = signedRun * 0.42 * (1 - load * 0.55);
    const pelvisYaw = hipTurn * load * s + sprintTurnPelvis + 0.18 * strideSin * runFactor;
    const chestYaw = bodyTurn * load * s + sprintTurnChest - 0.24 * strideSin * runFactor;
    const idleBreath = 1.35 * Math.sin(inp.clock * 5.0 + inp.playerId) + 1.0 * Math.sin(inp.clock * 9.0 + 0.4);
    // Natural double-frequency vertical running bounce (each foot strike dips & rebounds!)
    const runBob = (Math.abs(strideSin) * 7.2 - 3.6) * runFactor;

    // Reach & jam adjustments in centimeters based on true incoming contact offset
    const lateralLen = clamp(Math.abs(inp.contactOffsetCm), 0, 210);
    const wideStretch = Math.max(0, lateralLen - (isBH ? 82 : 95));
    const crampedJam = Math.max(0, 58 - lateralLen);
    const reachNorm = clamp(wideStretch / 52, 0, 1);

    const plantWeight = smoothstep((t + 0.36) / 0.32) * (1 - smoothstep((t - 0.04) / 0.30));
    const slideCm = serving
      ? 0
      : wideStretch * 0.65 * press + Math.max(0, wideStretch - 10) * 0.24 * plantWeight - crampedJam * 0.65 * press;
    const shiftCm = serving ? 0 : load * sampleSpline(t, LATERAL_SHIFT_KEYS)[0];
    const lateralX = s * (slideCm + shiftCm);

    const dipCm = (serving ? 0 : reachNorm * press * 11) + runFactor * 4.5;
    const baseHipY =
      lerp(79 + idleBreath, hipLevel, load) -
      dipCm +
      runBob +
      splitHop * 4.2 -
      (serving ? 0 : prep * 4 * (1 - smoothstep((t + 0.14) / 0.19)));

    const hips: Vec3 = [lateralX + signedRun * 6.5, baseHipY, advanceZ * load];

    const tiltX = serving
      ? sampleSpline(t, [[0, 0], [0.6, -9], [0.9, -4], [1.0, 1], [1.27, -6], [1.76, 0]])[0]
      : s * (reachNorm * 9.5 * press + load * sampleSpline(t, TORSO_TILT_KEYS)[0]);

    const forwardBend = serving
      ? sampleSpline(t, [[0, 9], [0.67, -14], [0.92, -9], [1.0, 3], [1.22, 23], [1.72, 13]])[0]
      : 13 + runFactor * 8.5 + reachNorm * 7 * press - 7 * smoothstep((inp.strokeDt + 0.01) / 0.18) * load;

    const spineLen = BACK_LENGTHS[inp.playerId] ?? 52;
    const spineY = Math.sqrt(Math.max(200, spineLen * spineLen - forwardBend * forwardBend - tiltX * tiltX));
    const chest: Vec3 = vAdd(hips, [tiltX + signedRun * 14.5, spineY, forwardBend]);

    const shoulderBank = serving
      ? sampleSpline(t, [[0, 0], [0.62, -14], [0.9, 4], [1.0, 15], [1.21, -4], [1.7, 0]])[0]
      : s * load * sampleSpline(t, SHOULDER_BANK_KEYS)[0] + strideSin * runFactor * 3.5;

    const faceYaw = serving
      ? -0.24 * load
      : s * (-0.56 * prep + 0.72 * smoothstep((t - 0.10) / 0.34) * prep) + signedRun * 0.26 * (1 - load) + 0.04 * Math.sin(inp.clock * 5.2) * (1 - load);
    const headPitch = serving
      ? -0.58 * Math.sin(clamp(t, 0, 1) * Math.PI * 0.8) * load
      : (0.10 + clamp((115 - inp.contactHeightCm) * 0.004, -0.09, 0.21)) * prep;

    const head: Vec3 = vAdd(chest, [-Math.sin(faceYaw) * 7, 20, Math.cos(faceYaw) * 7 + headPitch * 9]);

    // === 2-BONE ANALYTICAL IK FOR BOTH LEGS (TRUE ALTERNATING SPRINT STRIDE!) ===
    const legs: LegRig[] = [];
    const stanceHalfW = serving ? lerp(25, 19, load) : 25.0 + prep * 8.5 + press * 10 * reachNorm;
    const turnAmount = serving ? load : (isOneHandBH ? 1.2 : isBH ? 1.0 : 0.69) * load;

    for (const j of [-1, 1] as const) {
      const isRearFoot = j === s;
      // Alternating 180-degree opposite gait phases for left & right legs!
      const legPhase = stridePhase + (j === 1 ? 0 : Math.PI);
      const legFwd = Math.sin(legPhase); // -1 (push-off back) .. +1 (reaching forward along run dir)
      const legLiftWave = Math.max(0, Math.cos(legPhase)); // lifts cleanly mid-swing!
      const hip = offsetRotY(hips, [j * 9.5, 0, 0], pelvisYaw);
      const jump = serving ? 9.5 * Math.sin(Math.PI * clamp((t - 0.90) / 0.25)) : splitHop * 3.6;
      const runFootLift = runFactor * (26 * legLiftWave + 6 * Math.max(0, -legFwd));
      const lift = (isRearFoot ? rearHeel * load * (serving ? 1 : 0.78) : 0) + runFootLift + jump;
      const pivot = serving ? 0 : load * smoothstep((t + 0.02) / 0.29);

      // Blend from wide tennis stance into true alternating crossover sprint stride!
      const staticX = s * slideCm + j * (stanceHalfW - (isRearFoot ? pivot * 15 : pivot * 3));
      const sprintX = s * slideCm + j * 9.5 + legFwd * runDirSign * 31;
      const ankleX = lerp(staticX, sprintX, runFactor);

      const staticZ =
        -j * s * turnAmount * (serving ? 22 : 18) +
        (isRearFoot ? pivot * 23 : 0) +
        (serving && !isRearFoot ? smoothstep((t - 0.85) / 0.30) * 17 * load : 0);
      const sprintZ = 14 * legFwd + (j === 1 ? -4 : 4);
      const ankleZ = lerp(staticZ, sprintZ, runFactor);

      const ankle: Vec3 = [ankleX, 8 + lift, ankleZ];
      const staticHeading = -j * (0.39 + 0.50 * turnAmount * (isRearFoot ? 1 : -0.15)) + s * pivot * (isRearFoot ? 1.36 : 0.45);
      // Point shoes into the running direction while sprinting!
      const sprintHeading = -runDirSign * 1.05 + j * 0.1;
      const heading = lerp(staticHeading, sprintHeading, runFactor);
      const kneePole: Vec3 = [
        lerp(-Math.sin(staticHeading) * 0.42 + j * 0.09, runDirSign * 0.85, runFactor),
        -0.08 + runFactor * 0.14 * legLiftWave,
        lerp(Math.cos(staticHeading), 0.55, runFactor),
      ];
      const knee = solveTwoBoneIK(hip, ankle, 45, 44, kneePole);

      legs.push({
        sideSign: j,
        hip,
        knee,
        ankle,
        heading,
        heelLift: clamp((lift - jump) / 14 + runFactor * Math.max(0, -legFwd) * 0.75, 0, 1),
      });
    }

    // === RACKET ORIENTATION & WRIST LAG WHIP ===
    const wristWhip = serving ? 0 : Math.sin(Math.PI * clamp((inp.strokeDt + 0.15) / 0.15)) * (inp.playerId === 2 ? 0.24 : 0.14);
    const az = lerp(isBH ? Math.PI - 1.11 : 1.11, racketAz - wristWhip, load);
    const pitch = lerp(0.86 + 0.04 * Math.sin(stridePhase * 0.27), racketPitch - 0.42 * wristWhip, load);
    const racketAxis: Vec3 = [
      s * Math.cos(az) * Math.cos(pitch),
      Math.sin(pitch),
      Math.sin(az) * Math.cos(pitch),
    ];
    const planeUp: Vec3 = [
      -s * Math.cos(az) * Math.sin(pitch),
      Math.cos(pitch),
      -Math.sin(az) * Math.sin(pitch),
    ];
    const twist = lerp(-0.43, faceRoll, load);
    const racketWidth = vAdd(vMul(planeUp, Math.cos(twist)), vMul(vCross(racketAxis, planeUp), Math.sin(twist)));

    // Translate dominant hand precisely to meet incoming ball at contact (without distorting racket scale!)
    let hand: Vec3 = [s * gripX, gripY, gripZ];
    if (!serving) {
      const a0 = isBH ? 0.08 : 0.05;
      const p0 = isBH ? 0.05 : 0.03;
      const z0 = isBH ? 45 : 43;
      const targetReachX = clamp(lateralLen, 36, 138);
      const targetReachY = clamp(inp.contactHeightCm, 58, 152);
      hand[0] += s * (targetReachX - (isBH ? 33 : 40) - RACKET_SHAFT_CM * Math.cos(a0) * Math.cos(p0)) * press;
      hand[1] += (targetReachY - (isBH ? 94 : 93) - RACKET_SHAFT_CM * Math.sin(p0) - flip * 0.215 * (z0 + RACKET_SHAFT_CM * Math.sin(a0) * Math.cos(p0))) * press;
    }

    // Athletic pumping arm swing when sprinting before entering stroke coil!
    const pumpX = -strideSin * runFactor * 14;
    const pumpZ = strideSin * runFactor * 16;
    const readyHand: Vec3 = [
      12 + signedRun * 14 + pumpX * 0.6,
      109 + idleBreath - 5 * runFactor + Math.abs(strideSin) * 5 * runFactor,
      46 + runFactor * 4 + pumpZ * 0.5,
    ];
    hand = vBlend(readyHand, hand, load);
    const racketTip = vAdd(hand, vMul(racketAxis, RACKET_SHAFT_CM));

    // Support (left) hand: locked on throat for 2HBH, counterbalances back for 1HBH, pumps during sprint, tosses on serve
    const offHand: Vec3 = vAdd(hand, vMul(racketAxis, 9.4));
    if (isOneHandBH) {
      const release = load * smoothstep((inp.strokeDt + 0.19) / 0.135) * (1 - smoothstep((inp.strokeDt - 0.32) / 0.33));
      const counter = sampleSpline(inp.strokeDt, ONE_HAND_OFFHAND_KEYS);
      offHand[0] = lerp(offHand[0], counter[0] - slideCm, release);
      offHand[1] = lerp(offHand[1], counter[1], release);
      offHand[2] = lerp(offHand[2], counter[2], release);
    } else if (!isBH) {
      const targetOff = sampleSpline(t, serving ? SERVE_OFFHAND_KEYS : FOREHAND_OFFHAND_KEYS);
      const sprintOff: Vec3 = [-16 + signedRun * 10 - pumpX, 108 - 4 * runFactor, 40 - pumpZ];
      const baseOff = vBlend(sprintOff, [targetOff[0] + slideCm, targetOff[1], targetOff[2]], load);
      offHand[0] = lerp(offHand[0], baseOff[0], Math.max(load, runFactor));
      offHand[1] = lerp(offHand[1], baseOff[1], Math.max(load, runFactor));
      offHand[2] = lerp(offHand[2], baseOff[2], Math.max(load, runFactor));
    }

    // === 2-BONE ANALYTICAL IK FOR BOTH ARMS ===
    const arms: ArmRig[] = [];
    const shHalf = SHOULDER_HALF_W[inp.playerId] ?? 18.2;
    for (const j of [-1, 1] as const) {
      const shoulder = offsetRotY(chest, [j * shHalf, shoulderBank * j, 0], chestYaw);
      const palm = j === 1 ? hand : offHand;
      const elbowPole = rotY([j * 0.88, -1.0, -0.74], chestYaw * 0.72);
      if (serving && j > 0) {
        elbowPole[1] += 2.0 * smoothstep((t - 0.40) / 0.32) * (1 - smoothstep((t - 0.90) / 0.12));
      }
      const elbow = solveTwoBoneIK(shoulder, palm, 32, 34, elbowPole);
      arms.push({ sideSign: j, shoulder, elbow, palm });
    }

    return {
      hips,
      pelvisYaw,
      chest,
      chestYaw,
      head,
      faceYaw,
      headPitch,
      shoulderBank,
      legs: legs as [LegRig, LegRig],
      arms: arms as [ArmRig, ArmRig],
      hand,
      racketAxis,
      racketWidth,
      racketTip,
      load,
      runFactor,
      stridePhase,
      serving,
    };
  }
}
