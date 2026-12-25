import { PLAYERS, RACKETS } from '../data';
import { clamp, lerp, smoothstep } from './physics';

type Vec3 = [number, number, number];
// Projected screen vertex: [sx, sy, depthZ, lightIntensity]
type VProj = [number, number, number, number];

interface RasterSlot {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  imageData: ImageData;
  depth: Float32Array;
  w: number;
  h: number;
}

export interface AthleteRenderParams {
  x: number; // screen foot center X (logical CSS px)
  y: number; // screen foot center Y (logical CSS px)
  scale: number; // court perspective scale (typically 0.48..1.2)
  playerId: number;
  racketId: number;
  isFar: boolean;
  holiday: boolean;
  velX: number; // lateral velocity in court units/sec
  swingSide: -1 | 1; // +1 forehand, -1 backhand
  swingAge: number; // seconds since swing contact (-1 if not swinging; negative = pre-contact)
  chargeLevel: number; // 0..1 windup coiling
  servePhase: number; // -1 if not serving; 0..1 during toss/serve
  clock: number;
}

function vAdd(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}
function vSub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function vMul(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}
function vLen(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}
function vNorm(a: Vec3): Vec3 {
  const l = vLen(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}
function vCross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}
function vLerp(a: Vec3, b: Vec3, t: number): Vec3 {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}
function rotY(p: Vec3, rad: number): Vec3 {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [p[0] * c - p[2] * s, p[1], p[0] * s + p[2] * c];
}

/**
 * Custom CPU Software 3D Z-Buffer Rasterizer for articulated tennis players.
 * Renders procedural 3D lofted torsos/skirts, ellipsoids, limbs, and strung rackets
 * into reusable small offscreen ImageData buffers with per-pixel depth sorting,
 * then composites them onto the main Canvas 2D court at 60 FPS.
 */
export class AthleteRasterizer {
  private slots: (RasterSlot | null)[] = [null, null];
  private ringCache = new Map<number, Array<[number, number]>>();

  private getRing(n: number): Array<[number, number]> {
    let lut = this.ringCache.get(n);
    if (!lut) {
      lut = [];
      for (let i = 0; i < n; i++) {
        const a = (Math.PI * 2 * i) / n;
        lut.push([Math.sin(a), Math.cos(a)]);
      }
      this.ringCache.set(n, lut);
    }
    return lut;
  }

  private getSlot(idx: number, w: number, h: number): RasterSlot {
    let s = this.slots[idx];
    if (!s || s.w !== w || s.h !== h) {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d')!;
      const imageData = ctx.createImageData(w, h);
      s = { canvas, ctx, imageData, depth: new Float32Array(w * h), w, h };
      this.slots[idx] = s;
    }
    s.depth.fill(-1e5);
    s.imageData.data.fill(0);
    return s;
  }

  public draw(targetCtx: CanvasRenderingContext2D, p: AthleteRenderParams): void {
    const profile = PLAYERS[p.playerId] ?? PLAYERS[5];
    const racket = RACKETS[p.racketId] ?? RACKETS[0];

    const slotIdx = p.isFar ? 1 : 0;
    // Choose crisp raster resolution proportional to scale without overspending CPU pixels
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const res = p.isFar
      ? clamp(p.scale * dpr * 1.15, 0.85, 1.5)
      : clamp(p.scale * dpr * 1.35, 1.15, 2.25);

    const modelW = 240;
    const modelH = 220;
    const bufW = Math.max(48, Math.ceil(modelW * res));
    const bufH = Math.max(48, Math.ceil(modelH * res));
    const slot = this.getSlot(slotIdx, bufW, bufH);

    const pixels = slot.imageData.data;
    const depth = slot.depth;
    const ox = modelW * 0.5;
    const oy = modelH * 0.86;
    const camTilt = 0.27; // isometric-like downward viewing pitch
    const faceSign = p.isFar ? -1 : 1; // near faces -Z (away); far faces +Z (towards camera)
    const rimBoost = p.holiday ? 0.92 : 0.58;

    const projectVert = (
      x: number,
      y: number,
      z: number,
      nx: number,
      ny: number,
      nz: number,
      ao = 1
    ): VProj => {
      // Transform local athlete coords (X right, Y up, -Z front toward net, +Z back) into view space.
      // Near player (faceSign=+1): +Z (back) is closer to viewer; Far player (faceSign=-1): -Z (front) is closer!
      const vx = x * faceSign;
      const vz = z * faceSign;
      const vnx = nx * faceSign;
      const vnz = nz * faceSign;

      // Key sun light from upper-right-front of viewer + crisp backlight rim
      const key = vnx * 0.52 + ny * 0.78 + vnz * 0.34;
      const rim = Math.max(0, -vnx * 0.65 + ny * 0.48 - vnz * 0.58);
      const light = ao * (0.56 + 0.14 * key + 0.48 * Math.max(0, key) + rimBoost * rim ** 4);

      const sx = (ox + vx) * res;
      const sy = (oy - y + camTilt * vz) * res;
      const sz = camTilt * y + vz; // larger sz = closer to viewer
      return [sx, sy, sz, light];
    };

    const drawTri = (A: VProj, B: VProj, C: VProj, hexColor: number): void => {
      const ax = A[0];
      const ay = A[1];
      const ux = B[0] - ax;
      const uy = B[1] - ay;
      const vx = C[0] - ax;
      const vy = C[1] - ay;
      const det = ux * vy - uy * vx;
      if (Math.abs(det) < 0.02) return;

      const minX = Math.max(0, Math.ceil(Math.min(ax, B[0], C[0])));
      const maxX = Math.min(bufW - 1, Math.floor(Math.max(ax, B[0], C[0])));
      const minY = Math.max(0, Math.ceil(Math.min(ay, B[1], C[1])));
      const maxY = Math.min(bufH - 1, Math.floor(Math.max(ay, B[1], C[1])));
      if (minX > maxX || minY > maxY) return;

      const invDet = 1 / det;
      const pX = vy * invDet;
      const pY = -vx * invDet;
      const qX = -uy * invDet;
      const qY = ux * invDet;

      const dz1 = B[2] - A[2];
      const dz2 = C[2] - A[2];
      const dl1 = B[3] - A[3];
      const dl2 = C[3] - A[3];

      const cr = (hexColor >> 16) & 255;
      const cg = (hexColor >> 8) & 255;
      const cb = hexColor & 255;

      for (let py = minY; py <= maxY; py++) {
        let w1 = pX * (minX - ax) + pY * (py - ay);
        let w2 = qX * (minX - ax) + qY * (py - ay);
        let idx = py * bufW + minX;
        for (let px = minX; px <= maxX; px++, w1 += pX, w2 += qX, idx++) {
          if (w1 < -1e-4 || w2 < -1e-4 || w1 + w2 > 1.0001) continue;
          const z = A[2] + dz1 * w1 + dz2 * w2;
          if (z <= depth[idx]) continue;
          depth[idx] = z;

          const b = A[3] + dl1 * w1 + dl2 * w2;
          const spec = Math.max(0, b - 1) * 32;
          const off = idx * 4;
          pixels[off] = Math.min(255, cr * b + spec);
          pixels[off + 1] = Math.min(255, cg * b + spec);
          pixels[off + 2] = Math.min(255, cb * (b * 0.94 + 0.06) + spec + (p.holiday ? 10 : 3));
          pixels[off + 3] = 255;
        }
      }
    };

    const joinRings = (r0: VProj[], r1: VProj[], col: number): void => {
      const n = r0.length;
      for (let i = 0, prev = n - 1; i < n; prev = i++) {
        drawTri(r0[prev], r0[i], r1[i], col);
        drawTri(r0[prev], r1[i], r1[prev], col);
      }
    };

    const drawLoft = (
      rows: Array<{ c: Vec3; rx: number; rz: number; yaw: number; col?: number; ao?: number }>,
      defaultCol: number,
      segs = 12,
      pleatAmp = 0
    ): void => {
      const lut = this.getRing(segs);
      let prevRing: VProj[] | null = null;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const prevR = rows[Math.max(0, i - 1)];
        const nextR = rows[Math.min(rows.length - 1, i + 1)];
        const dy = Math.max(1, nextR.c[1] - prevR.c[1]);
        const ny = clamp((prevR.rx + prevR.rz - nextR.rx - nextR.rz) / (2 * dy), -1.8, 1.8);
        const invN = 1 / Math.hypot(1, ny);
        const cy = Math.cos(row.yaw);
        const sy = Math.sin(row.yaw);
        const ao = row.ao ?? 1;
        const tRow = rows.length > 1 ? i / (rows.length - 1) : 0;

        const ring: VProj[] = [];
        for (let j = 0; j < segs; j++) {
          const [sn, cs] = lut[j];
          const ridge = pleatAmp > 0 && j % 2 === 1 ? pleatAmp * (1 - tRow) : 0;
          const lx = (row.rx - ridge) * sn;
          const lz = (row.rz - ridge) * cs;
          const wx = row.c[0] + lx * cy - lz * sy;
          const wz = row.c[2] + lx * sy + lz * cy;
          const nx = (sn * cy - cs * sy) * invN;
          const nz = (sn * sy + cs * cy) * invN;
          ring.push(projectVert(wx, row.c[1], wz, nx, ny * invN, nz, ao * (ridge > 0 ? 0.78 : 1)));
        }
        if (prevRing) joinRings(prevRing, ring, row.col ?? defaultCol);
        prevRing = ring;
      }
    };

    const drawEllipsoid = (
      center: Vec3,
      rx: number,
      ry: number,
      rz: number,
      col: number,
      yaw = 0,
      segs = 10
    ): void => {
      const profileLevels: Array<[number, number]> = [
        [-0.98, 0.08],
        [-0.68, 0.74],
        [0, 1.0],
        [0.68, 0.74],
        [0.98, 0.08],
      ];
      drawLoft(
        profileLevels.map(([h, r]) => ({
          c: [center[0], center[1] + ry * h, center[2]] as Vec3,
          rx: rx * r,
          rz: rz * r,
          yaw,
        })),
        col,
        segs
      );
    };

    const drawTube = (
      a: Vec3,
      b: Vec3,
      sections: Array<[number, number, number?, number?]>,
      defaultCol: number,
      segs = 8
    ): void => {
      const delta = vSub(b, a);
      const len = vLen(delta);
      if (len < 0.1) return;
      const dir = vMul(delta, 1 / len);
      const ref: Vec3 = Math.abs(dir[0]) < 0.88 ? [1, 0, 0] : [0, 0, 1];
      const u = vNorm(vCross(dir, ref));
      const v = vCross(dir, u);
      const lut = this.getRing(segs);

      let prevRing: VProj[] | null = null;
      for (let i = 0; i < sections.length; i++) {
        const [t, rad, col, ao = 1] = sections[i];
        const prevS = sections[Math.max(0, i - 1)];
        const nextS = sections[Math.min(sections.length - 1, i + 1)];
        const slope = (prevS[1] - nextS[1]) / Math.max(0.5, len * (nextS[0] - prevS[0]));
        const invL = 1 / Math.hypot(1, slope);
        const center = vAdd(a, vMul(delta, t));

        const ring: VProj[] = [];
        for (let j = 0; j < segs; j++) {
          const [si, co] = lut[j];
          const rx = si * u[0] + co * v[0];
          const ry = si * u[1] + co * v[1];
          const rz = si * u[2] + co * v[2];
          ring.push(
            projectVert(
              center[0] + rad * rx,
              center[1] + rad * ry,
              center[2] + rad * rz,
              (rx + slope * dir[0]) * invL,
              (ry + slope * dir[1]) * invL,
              (rz + slope * dir[2]) * invL,
              ao
            )
          );
        }
        if (prevRing) joinRings(prevRing, ring, col ?? defaultCol);
        prevRing = ring;
      }
    };

    const drawRod = (a: Vec3, b: Vec3, r: number, col: number, segs = 6): void => {
      drawTube(
        a,
        b,
        [
          [0, r],
          [1, r],
        ],
        col,
        segs
      );
    };

    // === PROCEDURAL SKELETAL ANIMATION ===
    const pal = profile.palette;
    const isHolidayAlt = p.holiday && !profile.winterGuest;
    const jerseyCol = isHolidayAlt ? (p.playerId % 2 === 0 ? 0xd41c34 : 0x0b6344) : pal.jersey;
    const trimCol = p.holiday ? 0xfff8ec : pal.trim;
    const bottomCol = isHolidayAlt ? (p.playerId % 2 === 0 ? 0x0b3e36 : 0xa5182e) : pal.bottom;
    const white = 0xfaf8f2;
    const dark = 0x162229;

    const speedAbs = Math.min(1, Math.abs(p.velX) / 2.3);
    const runDir = Math.sign(p.velX) * faceSign;
    const strideCycle = p.clock * 11.5;
    const splitBounce = Math.sin(p.clock * 5.2) * (1 - speedAbs) * 2.2;

    // Determine swing phase
    const isServing = p.servePhase >= 0 && p.servePhase <= 1.1;
    const isSwinging = !isServing && p.swingAge >= -0.14 && p.swingAge <= 0.42;
    const side = p.swingSide; // +1 right (forehand), -1 left (backhand)
    const oneHanded = profile.oneHandedBH && side < 0;

    // Torso twist & lean (athletic crouched ready posture)
    let torsoYaw = 0;
    let bodyTiltX = clamp(runDir * speedAbs * 8, -9, 9);
    let hipY = 71 + splitBounce - speedAbs * 3.5;

    if (isServing) {
      if (p.servePhase < 0.55) {
        const t = smoothstep(p.servePhase / 0.55);
        torsoYaw = lerp(0.15, -0.78, t);
        hipY += Math.sin(t * Math.PI) * 5;
      } else {
        const t = smoothstep((p.servePhase - 0.55) / 0.45);
        torsoYaw = lerp(-0.78, 0.85, t);
        hipY += (1 - t) * 14;
      }
    } else if (isSwinging) {
      // p.swingAge: -0.14 (windup) -> 0 (contact) -> 0.42 (follow through)
      const u = clamp((p.swingAge + 0.14) / 0.56);
      const whip = smoothstep(clamp((p.swingAge + 0.12) / 0.24));
      torsoYaw = side * lerp(-0.92, 0.96, whip);
      hipY -= Math.sin(u * Math.PI) * 5;
    } else if (p.chargeLevel > 0.02) {
      torsoYaw = side * -0.82 * smoothstep(p.chargeLevel);
      hipY -= p.chargeLevel * 5.5;
    } else {
      torsoYaw = runDir * speedAbs * 0.32;
    }

    const hips: Vec3 = [bodyTiltX * 0.4, hipY, 0];
    const waist: Vec3 = [bodyTiltX * 0.65, hipY + 14, -1];
    const chest: Vec3 = [bodyTiltX * 0.9, hipY + 38, -3];
    const neck: Vec3 = [bodyTiltX * 0.95, hipY + 49, -4];
    const head: Vec3 = [bodyTiltX * 0.95, hipY + 61, -4];

    // Shoulders rotated by torsoYaw
    const shWidth = profile.female ? 15.5 : 19;
    const rShoulder = vAdd(chest, rotY([shWidth, 2, 0], torsoYaw));
    const lShoulder = vAdd(chest, rotY([-shWidth, 2, 0], torsoYaw));

    // Legs (wide athletic tennis split-step + dynamic stride)
    const stanceW = profile.female ? 18.5 : 20.5;
    const legLiftL = speedAbs * Math.max(0, Math.sin(strideCycle)) * 12;
    const legLiftR = speedAbs * Math.max(0, Math.sin(strideCycle + Math.PI)) * 12;
    const strideX = speedAbs * Math.cos(strideCycle) * 16;

    const rHip = vAdd(hips, [9.2, -2, 0]);
    const lHip = vAdd(hips, [-9.2, -2, 0]);
    const rFoot: Vec3 = [stanceW + strideX * 0.65, 5 + legLiftR, -3 + strideX * 0.4];
    const lFoot: Vec3 = [-stanceW - strideX * 0.65, 5 + legLiftL, 3 - strideX * 0.4];
    const rKnee: Vec3 = [
      lerp(rHip[0], rFoot[0], 0.54) + 3.2,
      lerp(rHip[1], rFoot[1], 0.48) + 4,
      lerp(rHip[2], rFoot[2], 0.5) - 10,
    ];
    const lKnee: Vec3 = [
      lerp(lHip[0], lFoot[0], 0.54) - 3.2,
      lerp(lHip[1], lFoot[1], 0.48) + 4,
      lerp(lHip[2], lFoot[2], 0.5) - 10,
    ];

    // Dominant (right) hand & non-dominant (left) hand targets + racket orientation
    let rHand: Vec3;
    let lHand: Vec3;
    let racketDir: Vec3;
    let racketFaceNormal: Vec3;

    if (isServing) {
      if (p.servePhase < 0.55) {
        const t = smoothstep(p.servePhase / 0.55);
        rHand = vAdd(rShoulder, [lerp(12, 16, t), lerp(-4, 24, t), lerp(-10, 12, t)]);
        lHand = vAdd(lShoulder, [-6, lerp(0, 42, t), lerp(-12, -16, t)]);
        racketDir = vNorm([0.2, 0.88, 0.4]);
        racketFaceNormal = vNorm([0.7, 0.2, -0.65]);
      } else {
        const t = smoothstep((p.servePhase - 0.55) / 0.45);
        const reach = Math.sin(t * Math.PI);
        rHand = vAdd(rShoulder, [lerp(14, -22, t), lerp(36, -12, t) + reach * 12, lerp(-8, -24, t)]);
        lHand = vAdd(lShoulder, [-8, lerp(34, -14, t), lerp(-10, 6, t)]);
        racketDir = vNorm([lerp(0.15, -0.65, t), lerp(0.95, -0.45, t), lerp(-0.35, -0.6, t)]);
        racketFaceNormal = vNorm([0.3, 0.4, -0.85]);
      }
    } else if (isSwinging) {
      const t = smoothstep(clamp((p.swingAge + 0.14) / 0.46));
      if (side > 0) {
        // Forehand whip: drawn back right -> forward contact -> across left shoulder follow-through
        const arcZ = -Math.sin(t * Math.PI) * 28;
        rHand = vAdd(chest, [lerp(36, -24, t), lerp(-6, 26, t), lerp(20, -14, t) + arcZ]);
        lHand = vAdd(lShoulder, [lerp(-12, -20, t), lerp(6, -6, t), lerp(-18, 12, t)]);
        racketDir = vNorm([lerp(0.85, -0.68, t), lerp(-0.1, 0.65, t), lerp(0.55, -0.35, t)]);
        racketFaceNormal = vNorm([lerp(0.35, 0.2, t), 0.35, -0.88]);
      } else if (oneHanded) {
        // Classic 1-handed backhand: tucked left -> sweeps forward-right high; left arm opens back for balance!
        const arcZ = -Math.sin(t * Math.PI) * 26;
        rHand = vAdd(chest, [lerp(-32, 34, t), lerp(-10, 28, t), lerp(18, -12, t) + arcZ]);
        lHand = vAdd(lShoulder, [lerp(-14, -30, t), lerp(4, 14, t), lerp(-8, 26, t)]);
        racketDir = vNorm([lerp(-0.88, 0.72, t), lerp(-0.18, 0.66, t), lerp(0.45, -0.25, t)]);
        racketFaceNormal = vNorm([-0.3, 0.32, -0.9]);
      } else {
        // Two-handed backhand: both hands drive together from left hip up over right shoulder
        const arcZ = -Math.sin(t * Math.PI) * 24;
        rHand = vAdd(chest, [lerp(-30, 26, t), lerp(-8, 22, t), lerp(18, -10, t) + arcZ]);
        lHand = vAdd(rHand, [-4, 4, 2]);
        racketDir = vNorm([lerp(-0.85, 0.62, t), lerp(-0.12, 0.68, t), lerp(0.5, -0.35, t)]);
        racketFaceNormal = vNorm([-0.25, 0.3, -0.92]);
      }
    } else if (p.chargeLevel > 0.02) {
      const c = smoothstep(p.chargeLevel);
      if (side > 0) {
        rHand = vAdd(chest, [lerp(18, 36, c), lerp(2, -4, c), lerp(-18, 18, c)]);
        lHand = vAdd(chest, [lerp(-6, -18, c), lerp(4, 10, c), lerp(-22, -22, c)]);
        racketDir = vNorm([lerp(0.35, 0.85, c), lerp(0.75, 0.15, c), lerp(-0.55, 0.52, c)]);
        racketFaceNormal = vNorm([0.55, 0.2, -0.8]);
      } else {
        rHand = vAdd(chest, [lerp(14, -28, c), lerp(2, -6, c), lerp(-18, 18, c)]);
        lHand = oneHanded
          ? vAdd(chest, [lerp(-6, -24, c), lerp(4, 4, c), lerp(-20, 10, c)])
          : vAdd(rHand, [-3, 3, 2]);
        racketDir = vNorm([lerp(0.2, -0.85, c), lerp(0.78, 0.1, c), lerp(-0.55, 0.52, c)]);
        racketFaceNormal = vNorm([-0.55, 0.2, -0.8]);
      }
    } else {
      // Athletic ready stance
      const sway = Math.sin(p.clock * 4.5) * 2;
      rHand = vAdd(chest, [16 + sway, 1, -20]);
      lHand = vAdd(chest, [-6 + sway, 4, -22]);
      racketDir = vNorm([0.36, 0.82, -0.45]);
      racketFaceNormal = vNorm([0.78, 0.25, -0.56]);
    }

    // Solve simple 2-bone elbow hints
    const solveElbow = (sh: Vec3, hand: Vec3, outwardSign: number): Vec3 => {
      const mid = vLerp(sh, hand, 0.5);
      return [mid[0] + outwardSign * 9, mid[1] - 8, mid[2] + 6];
    };
    const rElbow = solveElbow(rShoulder, rHand, 1);
    const lElbow = solveElbow(lShoulder, lHand, -1);

    // === BUILD 3D MESHES ===

    // 1. Legs & Sneakers
    const drawLeg = (hip: Vec3, knee: Vec3, foot: Vec3): void => {
      const sockTop = vLerp(knee, foot, 0.68);
      drawTube(
        hip,
        knee,
        [
          [0, profile.female ? 8.4 : 9.6, pal.skin],
          [0.55, profile.female ? 7.2 : 8.2, pal.skin],
          [1, profile.female ? 5.8 : 6.6, pal.skin],
        ],
        pal.skin,
        9
      );
      // Smooth knee joint cap
      drawEllipsoid(knee, profile.female ? 5.7 : 6.5, 5.4, 5.8, pal.skin, 0, 8);
      drawTube(
        knee,
        sockTop,
        [
          [0, profile.female ? 5.6 : 6.4, pal.skin],
          [0.42, profile.female ? 6.2 : 7.0, pal.skin],
          [1, 4.3, pal.skin],
        ],
        pal.skin,
        9
      );
      drawTube(
        sockTop,
        foot,
        [
          [0, 4.4, white],
          [1, 4.2, white],
        ],
        white,
        7
      );
      // Athletic tennis shoe
      const shoeCenter: Vec3 = [foot[0], foot[1] - 1.5, foot[2] - 4.5];
      drawEllipsoid(shoeCenter, 5.4, 3.8, 9.2, white, runDir * 0.2, 8);
      drawEllipsoid([shoeCenter[0], shoeCenter[1] - 2.3, shoeCenter[2]], 5.6, 1.4, 9.5, dark, runDir * 0.2, 8);
    };
    drawLeg(rHip, rKnee, rFoot);
    drawLeg(lHip, lKnee, lFoot);

    // 2. Skirt (pleated!) or Athletic Shorts
    if (profile.female) {
      drawLoft(
        [
          { c: [hips[0], hips[1] - 15, hips[2]], rx: 22.5, rz: 16.5, yaw: torsoYaw * 0.35, col: bottomCol, ao: 0.92 },
          { c: [hips[0], hips[1] - 10, hips[2]], rx: 20.0, rz: 14.5, yaw: torsoYaw * 0.4, col: trimCol, ao: 1.0 },
          { c: [hips[0], hips[1] - 6, hips[2]], rx: 18.2, rz: 13.4, yaw: torsoYaw * 0.42, col: bottomCol },
          { c: [hips[0], hips[1] + 5, hips[2]], rx: 14.8, rz: 11.2, yaw: torsoYaw * 0.5, col: bottomCol },
        ],
        bottomCol,
        18,
        2.4
      );
    } else {
      drawLoft(
        [
          { c: [hips[0], hips[1] - 12, hips[2]], rx: 16.5, rz: 12.2, yaw: torsoYaw * 0.35, col: bottomCol },
          { c: [hips[0], hips[1] - 2, hips[2]], rx: 16.8, rz: 12.5, yaw: torsoYaw * 0.4, col: bottomCol },
          { c: [hips[0], hips[1] + 6, hips[2]], rx: 15.6, rz: 11.4, yaw: torsoYaw * 0.5, col: bottomCol },
        ],
        bottomCol,
        12
      );
    }

    // 3. Torso / Jersey with piping trim
    const chestRx = profile.female ? 14.8 : 18.2;
    const waistRx = profile.female ? 11.6 : 14.4;
    drawLoft(
      [
        { c: [hips[0], hips[1] + 5, hips[2]], rx: waistRx + 1.2, rz: 9.8, yaw: torsoYaw * 0.55, col: jerseyCol },
        { c: waist, rx: waistRx, rz: 9.2, yaw: torsoYaw * 0.72, col: jerseyCol },
        { c: [chest[0], chest[1] - 8, chest[2]], rx: chestRx - 0.6, rz: 11.2, yaw: torsoYaw * 0.9, col: jerseyCol },
        { c: [chest[0], chest[1] + 4, chest[2]], rx: chestRx, rz: 10.8, yaw: torsoYaw, col: jerseyCol },
        { c: [chest[0], chest[1] + 8.5, chest[2]], rx: chestRx * 0.62, rz: 7.4, yaw: torsoYaw, col: trimCol },
      ],
      jerseyCol,
      14
    );

    // Neck & Head
    drawRod(vAdd(chest, [0, 7, 0]), head, 5.2, pal.skin, 7);
    drawEllipsoid(head, 9.6, 11.4, 10.2, pal.skin, torsoYaw * 0.35, 10);

    // Hair & Headwear (visor / headband / ponytail / Santa hat)
    if (pal.santaHat) {
      drawEllipsoid([head[0], head[1] + 6, head[2] + 1], 10.6, 4.2, 11.2, white, 0, 10);
      drawLoft(
        [
          { c: [head[0], head[1] + 8, head[2] + 1], rx: 9.8, rz: 10.2, yaw: 0, col: 0xd91d36 },
          { c: [head[0] + 3, head[1] + 19, head[2] + 5], rx: 6.2, rz: 6.4, yaw: 0, col: 0xd91d36 },
          { c: [head[0] + 9, head[1] + 25, head[2] + 11], rx: 2.0, rz: 2.0, yaw: 0, col: 0xd91d36 },
        ],
        0xd91d36,
        10
      );
      drawEllipsoid([head[0] + 10, head[1] + 25, head[2] + 12], 3.8, 3.8, 3.8, white, 0, 8);
      // Beard
      drawEllipsoid([head[0], head[1] - 6, head[2] - 7], 8.6, 7.6, 6.2, white, 0, 8);
    } else {
      // Main hair cap
      drawEllipsoid([head[0], head[1] + 3.2, head[2] + 2.2], 10.1, 10.2, 10.4, pal.hair, torsoYaw * 0.3, 10);
      if (profile.female) {
        // Ponytail or bun
        const ponySwing = -runDir * speedAbs * 7 - torsoYaw * 6;
        if (profile.id === 3) {
          drawEllipsoid([head[0], head[1] + 12, head[2] + 4], 6.8, 6.5, 6.8, pal.hair, 0, 8);
        } else {
          drawTube(
            [head[0], head[1] + 2, head[2] + 9],
            [head[0] + ponySwing, head[1] - 11, head[2] + 16],
            [
              [0, 5.2, pal.hair],
              [0.5, 4.4, pal.hair],
              [1, 2.2, pal.hair],
            ],
            pal.hair,
            7
          );
        }
      }
      if (pal.headband) {
        drawLoft(
          [
            { c: [head[0], head[1] + 2.5, head[2]], rx: 10.4, rz: 10.9, yaw: torsoYaw * 0.3, col: pal.accent },
            { c: [head[0], head[1] + 6.8, head[2]], rx: 10.3, rz: 10.8, yaw: torsoYaw * 0.3, col: pal.accent },
          ],
          pal.accent,
          12
        );
      }
      if (pal.visor) {
        drawLoft(
          [
            { c: [head[0], head[1] + 3.0, head[2]], rx: 10.5, rz: 11.0, yaw: torsoYaw * 0.3, col: white },
            { c: [head[0], head[1] + 7.2, head[2]], rx: 10.4, rz: 10.9, yaw: torsoYaw * 0.3, col: white },
          ],
          white,
          12
        );
        // Visor peak facing court (-Z)
        const peakPos = vAdd(head, rotY([0, 4.5, -12.5], torsoYaw * 0.35));
        drawEllipsoid(peakPos, 9.6, 1.5, 7.2, white, torsoYaw * 0.35, 10);
      }
    }

    // 4. Arms & Wristbands
    const sleeveLen = profile.female ? 0.16 : 0.36;
    const drawArm = (sh: Vec3, el: Vec3, hand: Vec3): void => {
      const slv = vLerp(sh, el, sleeveLen);
      if (sleeveLen > 0.2) {
        drawTube(
          sh,
          slv,
          [
            [0, 6.2, jerseyCol],
            [1, 5.6, jerseyCol],
          ],
          jerseyCol,
          7
        );
      }
      drawEllipsoid(sh, profile.female ? 5.2 : 6.2, 5.2, 5.2, sleeveLen > 0.2 ? jerseyCol : pal.skin, 0, 7);
      drawTube(
        sleeveLen > 0.2 ? slv : sh,
        el,
        [
          [0, profile.female ? 4.9 : 5.7, pal.skin],
          [1, profile.female ? 4.1 : 4.8, pal.skin],
        ],
        pal.skin,
        8
      );
      drawEllipsoid(el, profile.female ? 4.1 : 4.8, 4.1, 4.1, pal.skin, 0, 7);
      const wrist = vLerp(el, hand, 0.82);
      drawTube(
        el,
        wrist,
        [
          [0, profile.female ? 3.9 : 4.6, pal.skin],
          [1, profile.female ? 3.2 : 3.7, pal.skin],
        ],
        pal.skin,
        7
      );
      drawTube(
        wrist,
        hand,
        [
          [0, 3.6, white],
          [1, 3.6, pal.skin],
        ],
        white,
        7
      );
      drawEllipsoid(hand, 3.5, 3.5, 3.5, pal.skin, 0, 6);
    };
    drawArm(rShoulder, rElbow, rHand);
    drawArm(lShoulder, lElbow, lHand);

    // 5. Detailed 3D Tennis Racket (Grip + Y-Throat + Oval Frame + String Bed!)
    const rAxis = vNorm(racketDir);
    const rPlaneU = vNorm(vCross(rAxis, racketFaceNormal));
    const gripEnd = vAdd(rHand, vMul(rAxis, 14));
    const hoopCenter = vAdd(rHand, vMul(rAxis, 34));

    // Grip handle
    drawRod(rHand, gripEnd, 2.3, dark, 6);

    // Oval hoop vertices (16 segments)
    const hoopSegs = 16;
    const hoopRadL = 13.5;
    const hoopRadW = 10.2;
    const hoopPts: Vec3[] = [];
    for (let i = 0; i < hoopSegs; i++) {
      const a = (Math.PI * 2 * i) / hoopSegs;
      const pt = vAdd(
        vAdd(hoopCenter, vMul(rAxis, Math.cos(a) * hoopRadL)),
        vMul(rPlaneU, Math.sin(a) * hoopRadW)
      );
      hoopPts.push(pt);
    }
    // Forked Y-throat connecting grip to bottom shoulders of hoop
    drawRod(gripEnd, hoopPts[6], 1.6, racket.frameColor, 5);
    drawRod(gripEnd, hoopPts[10], 1.6, racket.frameColor, 5);
    // Oval frame ring
    for (let i = 0; i < hoopSegs; i++) {
      drawRod(hoopPts[i], hoopPts[(i + 1) % hoopSegs], 1.75, racket.frameColor, 5);
    }
    // Woven string grid (mains + crosses)
    const stringCol = 0xe8f0f6;
    for (const frac of [-0.55, 0, 0.55]) {
      const span = Math.sqrt(Math.max(0.1, 1 - frac * frac));
      const a = vAdd(
        vAdd(hoopCenter, vMul(rPlaneU, frac * hoopRadW)),
        vMul(rAxis, -span * hoopRadL * 0.92)
      );
      const b = vAdd(
        vAdd(hoopCenter, vMul(rPlaneU, frac * hoopRadW)),
        vMul(rAxis, span * hoopRadL * 0.92)
      );
      drawRod(a, b, 0.55, stringCol, 4);
    }
    for (const frac of [-0.52, 0, 0.52]) {
      const span = Math.sqrt(Math.max(0.1, 1 - frac * frac));
      const a = vAdd(
        vAdd(hoopCenter, vMul(rAxis, frac * hoopRadL)),
        vMul(rPlaneU, -span * hoopRadW * 0.92)
      );
      const b = vAdd(
        vAdd(hoopCenter, vMul(rAxis, frac * hoopRadL)),
        vMul(rPlaneU, span * hoopRadW * 0.92)
      );
      drawRod(a, b, 0.55, stringCol, 4);
    }

    // Blit software-rasterized 3D athlete onto main court canvas
    slot.ctx.putImageData(slot.imageData, 0, 0);
    const drawW = modelW * p.scale;
    const drawH = modelH * p.scale;
    targetCtx.drawImage(slot.canvas, p.x - ox * p.scale, p.y - oy * p.scale, drawW, drawH);
  }
}
