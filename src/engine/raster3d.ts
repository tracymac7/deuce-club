import { PLAYERS, RACKETS } from '../data';
import { clamp, lerp, smoothstep } from './physics';
import {
  AthletePoseEngine,
  type PoseInput,
  type Vec3,
  offsetRotY,
  vAdd,
  vBlend,
  vCross,
  vLen,
  vMul,
  vSub,
  vUnit,
} from './skeleton';

type VProj = [number, number, number, number]; // [sx, sy, depthZ, light]

interface RasterBuffer {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  imageData: ImageData;
  depth: Float32Array;
  w: number;
  h: number;
}

export interface AthleteRenderParams extends PoseInput {
  x: number; // screen ground anchor X (CSS px)
  y: number; // screen ground anchor Y (CSS px)
  scale: number; // cm -> CSS px scale factor (approx 0.65..1.15 near, 0.35..0.55 far)
  racketId: number;
  holiday: boolean;
  sunny: boolean;
}

const CAM_TILT = 0.215;

/**
 * Supersampled CPU Software 3D Z-Buffer Rasterizer for tennis athletes.
 * Combines 2-Bone analytical IK poses, real articulated skeletal sun shadows,
 * 48-segment dynamic pleated skirts, sculpted sneakers/limbs/hairstyles,
 * and 36-segment dual-tone beveled rackets with crisp subpixel string beds.
 */
export class AthleteRasterizer {
  private poseEngine = new AthletePoseEngine();
  private buffers: (RasterBuffer | null)[] = [null, null];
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

  private acquireBuffer(slotIdx: number, w: number, h: number): RasterBuffer {
    let buf = this.buffers[slotIdx];
    if (!buf || buf.w !== w || buf.h !== h) {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d')!;
      const imageData = ctx.createImageData(w, h);
      buf = { canvas, ctx, imageData, depth: new Float32Array(w * h), w, h };
      this.buffers[slotIdx] = buf;
    }
    buf.depth.fill(-9999);
    buf.imageData.data.fill(0);
    return buf;
  }

  public draw(targetCtx: CanvasRenderingContext2D, p: AthleteRenderParams): void {
    const profile = PLAYERS[p.playerId] ?? PLAYERS[5];
    const racket = RACKETS[p.racketId] ?? RACKETS[0];
    const rig = this.poseEngine.compute(p);

    const flip = p.isFar ? -1 : 1;
    const isFemale = profile.female;
    const isSanta = Boolean(profile.winterGuest);
    const hasSleeves = p.playerId <= 1 || isSanta || p.holiday;
    const highDetail = !p.isFar || p.scale > 0.55;

    const pal = profile.palette;
    const white = 0xfffdf3;
    const dark = 0x15242c;
    const kit = p.holiday ? (isSanta ? pal.jersey : p.playerId % 2 === 1 ? 0x096344 : 0xdc1936) : pal.jersey;
    const trim = p.holiday ? white : pal.trim;
    const shorts = p.holiday ? (isSanta ? 0x9b1427 : p.playerId % 2 === 1 ? 0xb51830 : 0x0a3e36) : pal.bottom;

    // 1. REAL ARTICULATED SKELETAL SHADOW PROJECTION ONTO COURT GROUND
    targetCtx.save();
    targetCtx.translate(p.x, p.y);
    targetCtx.scale(p.scale, p.scale);
    this.drawArticulatedShadow(targetCtx, rig, flip, p.sunny);
    targetCtx.restore();

    // 2. SUPERSAMPLED CPU Z-BUFFER RASTERIZATION
    const slotIdx = p.isFar ? 1 : 0;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const res = p.isFar
      ? clamp(p.scale * dpr * 1.9, 1.0, 1.7)
      : clamp(p.scale * dpr * 2.15, 1.65, 2.75);

    const frameW = 372;
    const frameH = 320;
    const bufW = Math.ceil(frameW * res);
    const bufH = Math.ceil(frameH * res);
    const buf = this.acquireBuffer(slotIdx, bufW, bufH);

    const pixels = buf.imageData.data;
    const depth = buf.depth;
    const dx = 186 - rig.hips[0] * flip;
    const dy = 276;
    const rimBoost = p.holiday ? 0.86 : 0.56;

    // Local coords: +X player right, +Y up, +Z toward net.
    // Near player (flip=+1): -Z (back) is closer to camera (sz = tilt*y - z).
    // Far player  (flip=-1): +Z (front) is closer to camera (sz = tilt*y + z).
    const vertex = (
      x: number,
      y: number,
      z: number,
      nx: number,
      ny: number,
      nz: number,
      ao = 1
    ): VProj => {
      const key = 0.54 * nx * flip + 0.78 * ny - 0.31 * nz * flip;
      const rim = Math.max(0, -nx * flip * 0.69 + ny * 0.52 + nz * flip * 0.47);
      const light = ao * (0.55 + 0.145 * key + 0.51 * Math.max(0, key) + rimBoost * rim ** 4);
      return [
        (dx + flip * x) * res,
        (dy - y - flip * CAM_TILT * z) * res,
        CAM_TILT * y - flip * z,
        light,
      ];
    };

    const tri = (A: VProj, B: VProj, C: VProj, hexCol: number): void => {
      const ax = A[0];
      const ay = A[1];
      const u = B[0] - ax;
      const v = B[1] - ay;
      const m = C[0] - ax;
      const n = C[1] - ay;
      const det = u * n - v * m;
      if (Math.abs(det) < 0.01) return;

      const x0 = Math.max(0, Math.ceil(Math.min(ax, B[0], C[0])));
      const x1 = Math.min(bufW - 1, Math.floor(Math.max(ax, B[0], C[0])));
      const y0 = Math.max(0, Math.ceil(Math.min(ay, B[1], C[1])));
      const y1 = Math.min(bufH - 1, Math.floor(Math.max(ay, B[1], C[1])));
      if (x0 > x1 || y0 > y1) return;

      const invDet = 1 / det;
      const pX = n * invDet;
      const pY = -m * invDet;
      const qX = -v * invDet;
      const qY = u * invDet;

      const dz1 = B[2] - A[2];
      const dz2 = C[2] - A[2];
      const dl1 = B[3] - A[3];
      const dl2 = C[3] - A[3];

      const cr = (hexCol >> 16) & 255;
      const cg = (hexCol >> 8) & 255;
      const cb = hexCol & 255;

      for (let py = y0; py <= y1; py++) {
        let a = pX * (x0 - ax) + pY * (py - ay);
        let d = qX * (x0 - ax) + qY * (py - ay);
        let idx = py * bufW + x0;
        for (let px = x0; px <= x1; px++, a += pX, d += qX, idx++) {
          if (a < -1e-5 || d < -1e-5 || a + d > 1.00001) continue;
          const z = A[2] + dz1 * a + dz2 * d;
          if (z < depth[idx]) continue;
          depth[idx] = z;

          const bright = A[3] + dl1 * a + dl2 * d;
          const spec = Math.max(0, bright - 1) * 34;
          const off = idx * 4;
          pixels[off] = Math.min(255, cr * bright + spec);
          pixels[off + 1] = Math.min(255, cg * bright + spec);
          pixels[off + 2] = Math.min(255, cb * (bright * 0.93 + 0.07) + spec + (p.holiday ? 9 : 4));
          pixels[off + 3] = 255;
        }
      }
    };

    const join = (r0: VProj[], r1: VProj[], col: number): void => {
      const len = r0.length;
      for (let j = 0, prev = len - 1; j < len; prev = j++) {
        tri(r0[prev], r0[j], r1[j], col);
        tri(r0[prev], r1[j], r1[prev], col);
      }
    };

    const loft = (
      rows: Array<[Vec3, number, number, number, (number | null)?, number?]>,
      defaultCol: number,
      N = 14,
      bank = 0
    ): void => {
      const table = this.getRing(N);
      let prev: VProj[] | null = null;
      for (let i = 0; i < rows.length; i++) {
        const [pt, rx, rz, yaw, mat, ao = 1] = rows[i];
        const lo = rows[Math.max(0, i - 1)];
        const hi = rows[Math.min(rows.length - 1, i + 1)];
        const ny = clamp((lo[1] + lo[2] - hi[1] - hi[2]) / (2 * Math.max(1, hi[0][1] - lo[0][1])), -2, 2);
        const invL = 1 / Math.hypot(1, ny);
        const ca = Math.cos(yaw);
        const sa = Math.sin(yaw);
        const frac = rows.length > 1 ? i / (rows.length - 1) : 0;
        const bankFactor = bank * smoothstep((frac - 0.46) / 0.5);

        const row: VProj[] = [];
        for (let j = 0; j < N; j++) {
          const [sn, cs] = table[j];
          const X = rx * sn;
          const Z = rz * cs;
          row.push(
            vertex(
              pt[0] + X * ca - Z * sa,
              pt[1] + bankFactor * sn,
              pt[2] + X * sa + Z * ca,
              (sn * ca - cs * sa) * invL,
              ny * invL,
              (sn * sa + cs * ca) * invL,
              ao
            )
          );
        }
        if (prev) join(prev, row, mat ?? defaultCol);
        prev = row;
      }
    };

    const egg = (pt: Vec3, rx: number, ry: number, rz: number, col: number, yaw = 0, N = 10): void => {
      const slices: Array<[number, number]> = [
        [-0.99, 0.06],
        [-0.66, 0.76],
        [0, 1.0],
        [0.66, 0.76],
        [0.99, 0.06],
      ];
      loft(
        slices.map(([h, r]) => [[pt[0], pt[1] + ry * h, pt[2]], r * rx, r * rz, yaw]),
        col,
        N
      );
    };

    const tube = (
      a: Vec3,
      b: Vec3,
      sections: Array<[number, number, (number | null)?, number?]>,
      defaultCol: number,
      N = 10
    ): void => {
      const delta = vSub(b, a);
      const len = vLen(delta);
      if (len < 0.01) return;
      const dir = vMul(delta, 1 / len);
      const u = vUnit(vCross(dir, Math.abs(dir[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1]));
      const v = vCross(dir, u);
      const table = this.getRing(N);

      let prev: VProj[] | null = null;
      for (let i = 0; i < sections.length; i++) {
        const [t, rad, mat, ao = 1] = sections[i];
        const lo = sections[Math.max(0, i - 1)];
        const hi = sections[Math.min(sections.length - 1, i + 1)];
        const slope = (lo[1] - hi[1]) / Math.max(0.5, len * (hi[0] - lo[0]));
        const invL = 1 / Math.hypot(1, slope);
        const center = vAdd(a, vMul(delta, t));

        const row: VProj[] = [];
        for (let j = 0; j < N; j++) {
          const [si, co] = table[j];
          const nx = si * u[0] + co * v[0];
          const ny = si * u[1] + co * v[1];
          const nz = si * u[2] + co * v[2];
          row.push(
            vertex(
              center[0] + rad * nx,
              center[1] + rad * ny,
              center[2] + rad * nz,
              (nx + slope * dir[0]) * invL,
              (ny + slope * dir[1]) * invL,
              (nz + slope * dir[2]) * invL,
              ao
            )
          );
        }
        if (prev) join(prev, row, mat ?? defaultCol);
        prev = row;
      }
    };

    const rod = (a: Vec3, b: Vec3, r: number, col: number, N = 6): void => {
      tube(
        a,
        b,
        [
          [0, r],
          [1, r],
        ],
        col,
        N
      );
    };

    // === 3. LEGS, SOCKS, SHORTS & SCULPTED 9-LAYER TENNIS SNEAKERS ===
    const legSkin = p.holiday ? 0x132238 : pal.skin;
    for (const leg of rig.legs) {
      const { hip, knee, ankle, heading, heelLift } = leg;
      const shoePt = (sx: number, sy: number, sz: number): Vec3 =>
        offsetRotY(ankle, [sx, sy + sz * heelLift * -0.58, sz], heading);

      const thighTop = isFemale ? 9.8 : 10.5;
      const kneeR = isFemale ? 5.45 : 5.9;
      tube(
        hip,
        knee,
        [
          [0.16, 4.6],
          [0.25, thighTop * 0.78, null, 0.62],
          [0.35, thighTop * 0.92, null, 0.82],
          [0.56, thighTop * 0.87, null, 0.94],
          [0.82, kneeR + 0.92],
          [0.97, kneeR],
          [1.06, 3.2],
        ],
        legSkin,
        12
      );
      egg(knee, kneeR, kneeR + 0.55, kneeR + 0.3, legSkin, 0, 10);
      tube(
        knee,
        ankle,
        [
          [0, kneeR],
          [0.14, kneeR - 0.22],
          [0.32, kneeR + 1.0],
          [0.48, kneeR + 0.18],
          [0.7, 3.9],
          [0.99, 3.0],
          [1.05, 2.0],
        ],
        legSkin,
        11
      );
      // Ribbed crew socks with contrast top stripe
      tube(
        knee,
        ankle,
        [
          [isFemale ? 0.71 : 0.59, 3.7],
          [isFemale ? 0.72 : 0.6, isFemale ? 4.95 : 5.55],
          [0.76, 4.82],
          [0.795, 4.62, trim],
          [0.84, 4.42],
          [0.99, 3.95],
        ],
        white,
        10
      );

      // Male athletic shorts legs
      if (!isFemale) {
        tube(
          hip,
          knee,
          [
            [-0.17, 9.0],
            [0.04, 11.9],
            [0.27, 12.0],
            [0.43, 11.7],
            [0.472, 11.7, p.playerId === 2 ? kit : trim],
            [0.5, 11.55],
            [0.525, 8.0, null, 0.58],
          ],
          shorts,
          12
        );
      }

      // 9-layer sculpted tennis sneaker (outsole, midsole, heel accent, laces)
      loft(
        [
          [shoePt(0, -7.5, 5), 5.6, 12.0, heading],
          [shoePt(0, -6.5, 5), 6.05, 13.6, heading, dark],
          [shoePt(0, -4.6, 5), 6.2, 13.9, heading],
          [shoePt(0, -3.6, 5), 6.0, 13.7, heading, trim],
          [shoePt(0, -1.6, 5), 5.8, 12.8, heading],
          [shoePt(0, 0.3, 2), 5.4, 10.0, heading],
          [shoePt(0, 3.0, 0.1), 5.2, 7.2, heading],
          [shoePt(0, 4.0, 0.1), 4.6, 6.4, heading, shorts],
          [shoePt(0, 4.2, 0), 2.0, 4.0, heading],
        ],
        white,
        12
      );
      rod(shoePt(-3, 1, -5.8), shoePt(3, 1, -5.8), 1.2, p.playerId === 2 ? kit : trim, 5);
      if (highDetail) {
        for (let i = 0; i < 3; i++) {
          rod(shoePt(-3, 2.5 - i, 6 + i * 2), shoePt(3, 2.5 - i, 6 + i * 2), 0.48, white, 4);
        }
      }
    }

    // === 4. DYNAMIC 48-SEGMENT PLEATED SKIRT OR SHORTS SADDLE ===
    const spineAt = (u: number, offX = 0, offZ = 0): Vec3 =>
      offsetRotY(vBlend(rig.hips, rig.chest, u), [offX, 0, offZ], lerp(rig.pelvisYaw, rig.chestYaw, u));

    if (isFemale) {
      // Skirt dynamically bridges left & right thighs so lunges flare naturally without thigh clipping
      const ring48 = this.getRing(48);
      const sway = Math.sin(rig.stridePhase) * rig.runFactor * 2.1 + Math.sin(rig.pelvisYaw - rig.chestYaw) * 1.45;
      let prevRow: VProj[] | null = null;
      for (const u of [0, 0.12, 0.28, 0.48, 0.69, 0.88, 0.946, 1.0]) {
        const a = vBlend(rig.legs[0].hip, rig.legs[0].knee, u * 0.49);
        const b = vBlend(rig.legs[1].hip, rig.legs[1].knee, u * 0.49);
        const rot = Math.atan2(b[2] - a[2], b[0] - a[0]);
        const halfSpan = Math.hypot(b[0] - a[0], b[2] - a[2]) * 0.5;
        const ca = Math.cos(rot);
        const sa = Math.sin(rot);
        const row: VProj[] = [];
        for (let j = 0; j < ring48.length; j++) {
          const [sn, cs] = ring48[j];
          const fold = j % 2 === 1 ? 1.85 * u : 0;
          const stretchU = lerp(sn, Math.tanh(sn * 3.0), smoothstep(u * 1.6));
          const X = stretchU * halfSpan + sn * (8.55 + 6.85 * u - fold);
          const Z = cs * (12.35 + u * 6.35 - fold);
          const y = rig.hips[1] + 3.8 - 22 * u + (sn * sway + sn * sn * (1.3 + Math.max(0, halfSpan - 15) * 0.3)) * u;
          const nrmU = lerp(sn, sn ** 3, u * 0.52);
          row.push(
            vertex(
              (a[0] + b[0]) * 0.5 + ca * X - sa * Z + u * sway,
              y,
              (a[2] + b[2]) * 0.5 + sa * X + ca * Z - u * 2.1,
              ca * nrmU - sa * cs,
              0.29,
              sa * nrmU + ca * cs,
              fold > 0 ? 0.72 : 1.0
            )
          );
        }
        if (prevRow) join(prevRow, row, u === 1.0 ? trim : shorts);
        prevRow = row;
      }
    } else {
      loft(
        [
          [spineAt(-0.23), 15, 10, rig.pelvisYaw],
          [spineAt(-0.11), 20.2, 12.3, rig.pelvisYaw],
          [rig.hips, 19.6, 12.2, rig.pelvisYaw],
          [spineAt(0.084), 17, 10, rig.pelvisYaw],
        ],
        shorts,
        14
      );
    }

    // === 5. 11-LAYER ANATOMICAL TORSO + PIPING + RACERBACK / WINTER WEAR ===
    const torsoRows: Array<[Vec3, number, number, number, (number | null)?, number?]> = [
      [spineAt(0.03), isFemale ? 18.2 : 19.7, 13.0, rig.pelvisYaw],
      [spineAt(0.106), isFemale ? 16.8 : 18.7, 12.1, rig.pelvisYaw, trim],
      [spineAt(0.15), isFemale ? 16.3 : 18.5, 11.6, rig.pelvisYaw],
      [spineAt(0.20), isFemale ? 15.3 : 17.8, 11.35, rig.pelvisYaw, null, 0.82],
      [spineAt(0.30), isFemale ? 14.7 : 17.0, 10.6, lerp(rig.pelvisYaw, rig.chestYaw, 0.3)],
      [spineAt(0.55), isFemale ? 15.3 : 18.4, 11.6, lerp(rig.pelvisYaw, rig.chestYaw, 0.58)],
      [spineAt(0.715, 0, isFemale ? 2 : 0), isFemale ? 17.2 : 20.3, isFemale ? 13.8 : 12.5, rig.chestYaw],
      [spineAt(0.884), isFemale ? 17.2 : 20.8, 11.0, rig.chestYaw],
      [rig.chest, isFemale ? 15.0 : 18.0, 9.4, rig.chestYaw],
      [spineAt(1.084), 8.6, 7.8, rig.chestYaw],
      [spineAt(1.10), 6.8, 6.2, rig.chestYaw, trim],
    ];
    if (isSanta) {
      for (let i = 0; i < torsoRows.length - 2; i++) {
        torsoRows[i][1] += 4.8 - Math.abs(4 - i) * 0.45;
        torsoRows[i][2] += 3.7 - Math.abs(4 - i) * 0.34;
      }
    }
    loft(torsoRows, kit, 22, rig.shoulderBank * 0.85);

    // Side jersey piping stripes & winter thermal leggings
    for (const j of [-1, 1] as const) {
      tube(
        spineAt(0.17, j * (isFemale ? 14.5 : 17.0), -4),
        spineAt(0.59, j * (isFemale ? 14.5 : 17.0), -5),
        [
          [0, 0.76],
          [0.56, 1.24],
          [1, 0.77],
        ],
        trim,
        6
      );
      if (p.holiday) {
        const l = rig.legs[j > 0 ? 1 : 0];
        tube(l.hip, l.knee, [[0.41, 9.0], [0.56, 9.0], [0.98, 5.63], [1.1, 4.1]], 0x112635, 10);
        tube(l.knee, l.ankle, [[0, 5.8], [0.3, 6.9], [0.65, 5.3], [0.75, 5.15, white], [0.95, 4.1, kit]], 0x132238, 10);
      }
    }

    // Neck
    const neckTop = vAdd(rig.head, [0, -7, -2]);
    tube(
      rig.chest,
      neckTop,
      [
        [0.02, 7.0],
        [0.5, 5.5, null, 0.76],
        [0.85, 5.6, null, 0.82],
        [1.1, 6.0],
      ],
      pal.skin,
      10
    );

    // === 6. ARMS, DELTOIDS, SLEEVES/RACERBACK STRAPS, WRISTBANDS & HANDS ===
    const armThick = [6.4, 6.6, 7.1, 6.5, 5.65, 5.4, 7.6][p.playerId] ?? 6.0;
    for (const arm of rig.arms) {
      const { sideSign: j, shoulder, elbow, palm } = arm;
      egg(shoulder, armThick + 0.9, armThick + 1.1, armThick + 1.25, pal.skin, rig.chestYaw, 10);
      tube(
        shoulder,
        elbow,
        [
          [-0.12, 4.0],
          [0.02, armThick + 0.7],
          [0.2, armThick + 0.5],
          [0.36, armThick - 0.4],
          [0.54, armThick - 0.2],
          [0.78, armThick - 1.1],
          [0.98, 3.75],
          [1.1, 0.5],
        ],
        pal.skin,
        11
      );
      egg(elbow, 3.9, 4.0, 3.98, pal.skin, 0, 8);
      tube(
        elbow,
        palm,
        [
          [0, 3.76],
          [0.24, armThick - 0.38],
          [0.4, armThick - 0.52],
          [0.7, 3.3],
          [0.9, 2.86],
          [1.0, 2.93],
        ],
        pal.skin,
        10
      );

      // Athletic wristband
      if (j === 1 || p.playerId === 2) {
        tube(
          elbow,
          palm,
          [
            [0.61, 3.55],
            [0.63, 4.22],
            [0.72, 4.18],
            [0.76, 4.12, trim],
            [0.81, 4.12],
            [0.835, 3.36],
          ],
          white,
          9
        );
      }

      // Sleeves or holiday knit long sleeves
      if (hasSleeves) {
        egg(shoulder, 8.6, 8.5, 8.0, kit, 0, 10);
        tube(
          shoulder,
          elbow,
          [
            [0, 8.5],
            [0.34, 8.95],
            [0.398, 8.7, trim],
            [0.42, 8.45],
            [0.44, 6.9, kit, 0.62],
          ],
          kit,
          11
        );
      }
      if (p.holiday) {
        tube(shoulder, elbow, [[0.18, 8.55], [0.61, 7.5], [0.95, 5.45], [1.08, 4.8]], kit, 10);
        tube(elbow, palm, [[0, 5.34], [0.23, 6.8], [0.67, 5.4], [0.70, 5.8], [0.87, 5.48, white]], kit, 10);
      }

      // Collar-to-shoulder yoke & sleeveless racerback tank straps!
      const collar = offsetRotY(rig.chest, [j * 7, 3.15, 0], rig.chestYaw);
      tube(
        collar,
        shoulder,
        [
          [-0.34, 4.0],
          [0.15, 6.2],
          [0.61, 7.4],
          [0.8, 7.05],
          [0.94, 6.5, hasSleeves ? kit : trim],
        ],
        kit,
        11
      );
      if (!hasSleeves) {
        const strapA = offsetRotY(rig.chest, [j * 11, rig.shoulderBank * j * 0.72 + 4, -3.2], rig.chestYaw);
        const strapB = offsetRotY(rig.chest, [j * 12.6, rig.shoulderBank * j * 0.6 - 1.4, -5.2], rig.chestYaw);
        const strapC = spineAt(0.79, j * (isFemale ? 12.6 : 15.5), -4.1);
        tube(strapA, strapB, [[0, 2.9], [0.45, 3.58], [1, 3.95]], kit, 9);
        tube(strapB, strapC, [[-0.14, 3.8], [0.79, 3.4], [1.22, 1.6]], kit, 8);
        rod(
          offsetRotY(strapA, [j * 1.7, -0.17, -1.8], rig.chestYaw),
          offsetRotY(strapB, [j * 1.8, 0.3, -2.65], rig.chestYaw),
          0.86,
          trim,
          5
        );
      }

      // Gripping hand + curled fingers on racket handle or open counterbalance hand
      if (j === 1 || vLen(vSub(palm, rig.hand)) < 14) {
        egg(palm, 4.6, 4.15, 4.65, pal.skin, 0, 8);
        if (highDetail) {
          for (let f = -1; f <= 2; f++) {
            egg(
              vAdd(vAdd(palm, vMul(rig.racketAxis, (f - 0.5) * 1.8)), vMul(rig.racketWidth, -1.7)),
              2.45,
              2.3,
              2.65,
              pal.skin,
              0,
              6
            );
          }
        }
      } else {
        const fingerDir = vUnit(vSub(palm, elbow));
        tube(
          elbow,
          palm,
          [
            [0.83, 2.6],
            [0.98, 3.85],
            [1.08, 3.2],
            [1.2, 1.7],
            [1.23, 0.2],
          ],
          pal.skin,
          8
        );
        rod(vAdd(palm, [0, 0, 1]), vAdd(vAdd(palm, vMul(fingerDir, 3)), [3, 0.8, 2]), 1.35, pal.skin, 5);
      }
    }

    // Subtle back jersey emblem chevron
    if (highDetail) {
      const emblem = spineAt(0.82, 0, -11.2);
      rod(offsetRotY(emblem, [-2, 2, 0], rig.chestYaw), offsetRotY(emblem, [2, 2, 0], rig.chestYaw), 0.6, trim, 4);
      rod(offsetRotY(emblem, [-1, 0.15, 0], rig.chestYaw), offsetRotY(emblem, [1, 0.15, 0], rig.chestYaw), 0.5, trim, 4);
    }

    // === 7. SCULPTED HEAD, FACIAL FEATURES & UNIQUE CHARACTER HAIRSTYLES ===
    const skull = (sx: number, sy: number, sz: number): Vec3 =>
      offsetRotY(rig.head, [sx, sy - rig.headPitch * sz, sz + rig.headPitch * sy], rig.faceYaw);

    loft(
      [
        [skull(0, -11, 4), 4.0, 5.0, rig.faceYaw],
        [skull(0, -7, 1.7), 7.6, 8.8, rig.faceYaw],
        [skull(0, 0.2, 0.3), 8.7, 10.2, rig.faceYaw],
        [skull(0, 6, -0.2), 8.5, 9.5, rig.faceYaw],
        [skull(0, 10, -0.5), 6.0, 8.0, rig.faceYaw],
      ],
      pal.skin,
      14
    );
    egg(skull(0, 4, -2.1), 9.6, 10.2, 10.2, pal.hair, rig.faceYaw, 14);
    egg(skull(0, -0.7, -4.8), 8.0, 8.0, 6.5, pal.hair, rig.faceYaw, 10);

    // Ears, earrings, brows, eyes, nose & mouth
    for (const j of [-1, 1] as const) {
      egg(skull(j * 8.4, -1, 0), 1.65, 3.1, 1.95, pal.skin, rig.faceYaw, 7);
      if (isFemale) egg(skull(j * 9.0, -3.2, 0.1), 0.72, 0.75, 0.72, 0xffdc9b, rig.faceYaw, 6);
      rod(skull(j * 8.1, 4, 2), skull(j * 8.2, -1, 2), 1.05, pal.hair, 5);
      rod(skull(j * 1.9, 2.3, 9.9), skull(j * 5.5, 2.86, 8.05), 0.78, pal.hair, 5);
      egg(skull(j * 3.65, 0.52, 9.75), 1.32, 0.56, 0.7, 0x39221a, rig.faceYaw, 6);
    }
    egg(skull(0, -2, 10.3), 1.3, 2.0, 1.5, pal.skin, rig.faceYaw, 7);
    rod(skull(-2.2, -5, 10.0), skull(2.2, -5, 10.0), 0.46, 0x874337, 4);

    // Visor / Headband for non-holiday mode
    if (!p.holiday && (p.playerId === 5 || p.playerId === 2 || p.playerId === 4)) {
      const bandCol = p.playerId === 2 ? trim : p.playerId === 4 ? kit : white;
      loft(
        [
          [skull(0, 1.7, -0.5), 9.8, 11.4, rig.faceYaw],
          [skull(0, 2.3, -0.5), 10.16, 11.65, rig.faceYaw],
          [skull(0, 5.6, -0.5), 10.0, 11.49, rig.faceYaw],
          [skull(0, 6.7, -0.5), 9.58, 11.0, rig.faceYaw],
        ],
        bandCol,
        16
      );
      if (p.playerId === 5) {
        egg(skull(0, 2.6, 10.0), 10.3, 1.18, 9.0, white, rig.faceYaw, 18);
      }
    }

    // Signature character hair silhouettes
    if (p.playerId === 5) {
      // Dynamic two-segment swinging ponytail with hair tie
      const tie = skull(0, 5.9, -10.7);
      const lag = 5 * rig.runFactor * Math.sin(rig.stridePhase - 0.75) - 9 * Math.sin(rig.chestYaw - rig.faceYaw);
      const mid = vAdd(tie, [lag, -10 + rig.runFactor * 3, -7.3]);
      const tipEnd = vAdd(mid, [lag * 0.54 + Math.sin(p.clock * 7) * 2, -12 - rig.runFactor * 3, -2 - rig.runFactor * 5]);
      egg(tie, 3.9, 4.5, 4.0, trim, 0, 8);
      tube(tie, mid, [[0, 2.85], [0.54, 4.6], [1, 3.95]], pal.hair, 9);
      tube(mid, tipEnd, [[-0.1, 3.94], [0.51, 3.72], [0.94, 2.5], [1.22, 0.1]], pal.hair, 9);
    } else if (p.playerId === 3) {
      // High curly bun crown with gold tie
      egg(skull(0, 13, -6.5), 7.5, 8.2, 7.5, pal.hair, 0, 10);
      for (let j = 0; j < 7; j++) {
        egg(skull(5 * Math.cos(j * 0.897), 14, 5 * Math.sin(j * 0.897) - 6), 3.5, 4.0, 3.6, pal.hair, rig.faceYaw, 7);
      }
      egg(skull(0, 9, -6.5), 6.94, 1.32, 7.0, trim, 0, 10);
    } else if (p.playerId === 0 || isSanta) {
      // Voluminous curly hair cluster
      for (let j = 0; j < 12; j++) {
        const a = (Math.PI * 2 * j) / 12;
        egg(skull(6.4 * Math.sin(a), 9 + 1.08 * Math.sin(a * 2), 6 * Math.cos(a) - 0.8), 3.6, 3.15, 4.6, pal.hair, a, 7);
      }
      egg(skull(-2.8, 12, 3), 6.7, 3.25, 5.4, pal.hair, rig.faceYaw, 9);
    }

    if (p.holiday) {
      // Festive winter Santa cap with swinging pom-pom & cozy knit scarf
      const pom = skull(13 + 2 * Math.sin(rig.stridePhase * 0.56), 15 + 1.6 * Math.sin(rig.stridePhase * 0.43), -8);
      loft(
        [
          [skull(0, 2, -1), 10.5, 12.0, rig.faceYaw],
          [skull(0, 7, -1), 11.8, 12.8, rig.faceYaw],
          [skull(0, 9, -1), 10.3, 11.6, rig.faceYaw],
          [skull(1, 15, -2), 9.3, 9.3, rig.faceYaw, 0xe31b32],
          [skull(4, 20, -3), 6.7, 6.8, rig.faceYaw, 0xc11425],
          [skull(7, 22, -4), 2.9, 3.4, rig.faceYaw, 0xd8132e],
        ],
        white,
        16
      );
      tube(skull(6, 19, -5), pom, [[0, 4.2], [0.5, 3.6], [1, 1.7]], 0xe5243b, 9);
      egg(pom, 4.65, 4.65, 4.65, white, 0, 9);
      tube(rig.chest, neckTop, [[-0.04, 9.8], [0.17, 10.5], [0.29, 10.2], [0.52, 8.1]], isSanta ? white : 0xe93036, 13);

      if (isSanta) {
        // Fluffy Santa mustache, full beard, rosy nose, leather belt & gold buckle
        for (const j of [-1, 1] as const) {
          egg(skull(j * 5, -5, 9), 5.7, 3.4, 3.2, white, rig.faceYaw, 8);
          egg(skull(j * 6, -9, 7), 5.4, 6.5, 4.6, white, rig.faceYaw, 8);
          egg(skull(j * 8, 1.2, -3.1), 3.7, 5.0, 5.4, white, rig.faceYaw, 8);
          rod(skull(j * 1.1, 3, 10.3), skull(6 * j, 3.6, 7.9), 1.32, white, 5);
        }
        for (let j = -2; j <= 2; j++) {
          egg(skull(j * 3.36, -12 + Math.abs(j), 9.73), 4.6, 8.4 - Math.abs(j) * 0.9, 4.2, white, rig.faceYaw, 8);
        }
        egg(skull(0, -2, 11.7), 2.75, 2.5, 2.6, 0xe08465, 0, 7);
        loft(
          [
            [spineAt(0.24), 23.0, 15.9, rig.pelvisYaw],
            [spineAt(0.33), 22.6, 15.6, rig.pelvisYaw],
          ],
          0x321e16,
          16
        );
        egg(spineAt(0.28, 0, 15.6), 4.0, 3.4, 1.5, 0xffc960, rig.pelvisYaw, 8);
        for (let j = 0; j < 3; j++) egg(spineAt(0.45 + 0.145 * j, 0, 14), 2, 2, 2, white, 0, 6);
      }
    } else if (p.playerId === 1) {
      // Maestro wavy hair + white headband with fluttering twin knot tails
      egg(skull(0, 10, -2.1), 10, 6.1, 10.6, pal.hair, rig.faceYaw, 14);
      for (let i = 0; i < 12; i++) {
        const a = (i * Math.PI) / 6;
        const hh = 10.8 + 1.1 * Math.sin(3 * a + 0.3);
        egg(skull(7.35 * Math.sin(a), hh, 8.1 * Math.cos(a) - 1.4), 3.75, 3.42, 4.15, i % 3 === 1 ? 0x5a3524 : pal.hair, rig.faceYaw + a, 8);
      }
      egg(skull(-2.1, 13.2, 3.6), 6.4, 3.87, 5.88, 0x54321f, rig.faceYaw - 0.25, 10);
      for (let i = -3; i <= 3; i++) {
        const a = i * 0.443;
        egg(skull(7.41 * Math.sin(a), -2.1 + 0.68 * Math.sin(i * 3), -8.62 * Math.cos(a) - 1.95), 3.2, 4.12, 3.42, i % 2 ? pal.hair : 0x392016, rig.faceYaw + a, 8);
      }
      loft(
        [
          [skull(0, 2.55, -1.2), 9.85, 12.1, rig.faceYaw],
          [skull(0, 3.18, -1.2), 10.54, 12.68, rig.faceYaw],
          [skull(0, 7.92, -1.2), 10.47, 12.6, rig.faceYaw, white],
          [skull(0, 8.36, -1.2), 10.08, 12.16, rig.faceYaw, 0xe3e3df],
        ],
        white,
        22
      );
      const knot = skull(-2.45, 4.9, -13.1);
      const lag = 2.85 * rig.runFactor * Math.sin(rig.stridePhase - 0.55) - 4.3 * Math.sin(rig.chestYaw - rig.faceYaw);
      egg(knot, 3.15, 2.45, 2.45, white, rig.faceYaw, 8);
      for (const j of [-1, 1] as const) {
        const tailEnd = skull(-2.45 + j * 5.4 + lag, j === 1 ? -3.4 : -6.6, -15.5 - rig.runFactor * 3.1 + Math.sin(p.clock * 6 + j));
        tube(knot, tailEnd, [[0, 1.85], [0.57, 1.58], [1, 1.36]], j === 1 ? 0xeeeae4 : white, 7);
      }
    } else if (p.playerId === 4) {
      // Shoulder-length athletic bob
      for (const j of [-1, 1] as const) {
        egg(skull(j * 7.87, -1, -3), 3.73, 10.0, 7.4, pal.hair, rig.faceYaw, 10);
        egg(skull(j * 7.8, -8, -6 + 1.7 * Math.sin(rig.stridePhase * 0.57)), 4.72, 6.94, 5.66, pal.hair, rig.faceYaw, 9);
      }
      egg(skull(0, -3, -7), 10.3, 11.1, 6.7, pal.hair, rig.faceYaw, 10);
    } else if (p.playerId === 2) {
      // Short buzz cut & trimmed jawline beard
      egg(skull(0, 6, -2), 9.25, 7.6, 10.2, pal.hair, rig.faceYaw, 13);
      for (const j of [-1, 1] as const) {
        rod(skull(j * 5, -6, 7.7), skull(0, -10, 8), 1.56, pal.hair, 5);
      }
    }

    // === 8. 36-SEGMENT DUAL-TONE BEVELED 3D TENNIS RACKET + RAZOR-SHARP STRING BED ===
    const rimCol = racket.frameColor;
    const faceNormal = vCross(rig.racketAxis, rig.racketWidth);
    const onHoop = (a: number, b: number): Vec3 => [
      rig.racketTip[0] + a * rig.racketAxis[0] + b * rig.racketWidth[0],
      rig.racketTip[1] + a * rig.racketAxis[1] + b * rig.racketWidth[1],
      rig.racketTip[2] + a * rig.racketAxis[2] + b * rig.racketWidth[2],
    ];

    const handleButt = vAdd(rig.hand, vMul(rig.racketAxis, -7));
    tube(
      handleButt,
      rig.racketTip,
      [
        [0, 2.05],
        [0.047, 2.3, dark],
        [0.072, 1.88],
        [0.383, 1.86],
        [0.407, 1.8, rimCol],
        [0.48, 1.3, dark],
      ],
      white,
      9
    );
    // Forked Y-throat struts
    for (const j of [-1, 1] as const) {
      rod(onHoop(-28, 0), onHoop(-15.1, j * 7.11), 1.14, dark, 6);
    }

    // 36-segment dual-tone beveled oval frame
    const ellipse36 = this.getRing(36);
    const frameProfile: Array<[number, number]> = [
      [16.9, 12.6],
      [17.96, 13.68],
      [19.18, 14.82],
    ];
    let prevHoop: VProj[] | null = null;
    for (let ring = 0; ring <= 3; ring++) {
      const [a, b] = frameProfile[ring % 3];
      const offset = ring === 3 ? -1.01 : ring === 1 ? 0.96 : 0;
      const row: VProj[] = [];
      for (const [sn, cs] of ellipse36) {
        const pt = onHoop(sn * a, cs * b);
        row.push(
          vertex(
            pt[0] + faceNormal[0] * offset,
            pt[1] + faceNormal[1] * offset,
            pt[2] + faceNormal[2] * offset,
            0,
            ring === 1 ? 0.24 : 0.95,
            0
          )
        );
      }
      if (prevHoop) join(prevHoop, row, ring === 1 ? dark : rimCol);
      prevHoop = row;
    }

    // Screen-space subpixel-width crisp woven tennis strings!
    const drawString = (aPt: Vec3, bPt: Vec3): void => {
      const va = vertex(aPt[0], aPt[1], aPt[2], 0, 0.38, 0);
      const vb = vertex(bPt[0], bPt[1], bPt[2], 0, 0.38, 0);
      const ddx = vb[0] - va[0];
      const ddy = vb[1] - va[1];
      const len = Math.hypot(ddx, ddy) || 1;
      const ox = (-0.48 * ddy) / len;
      const oy = (0.48 * ddx) / len;
      const p0: VProj = [va[0] - ox, va[1] - oy, va[2], va[3]];
      const p1: VProj = [va[0] + ox, va[1] + oy, va[2], va[3]];
      const p2: VProj = [vb[0] - ox, vb[1] - oy, vb[2], vb[3]];
      const p3: VProj = [vb[0] + ox, vb[1] + oy, vb[2], vb[3]];
      tri(p0, p1, p2, 0xeff5d9);
      tri(p1, p3, p2, 0xeff5d9);
    };
    const strCount = highDetail ? 5 : 3;
    for (let j = -strCount; j <= strCount; j++) {
      const u = j / (strCount + 0.6);
      const v = Math.sqrt(Math.max(0, 1 - u * u));
      drawString(onHoop(-17 * v, 13 * u), onHoop(17 * v, 13 * u));
      drawString(onHoop(17 * u, -13 * v), onHoop(17 * u, 13 * v));
    }

    // Blit high-res supersampled offscreen canvas down to court canvas (smooth hardware bilinear AA!)
    buf.ctx.putImageData(buf.imageData, 0, 0);
    targetCtx.save();
    targetCtx.translate(p.x, p.y);
    targetCtx.scale(p.scale, p.scale);
    targetCtx.drawImage(buf.canvas, -dx, -dy, bufW / res, bufH / res);
    targetCtx.restore();
  }

  /** Project the complete 3D skeleton & racket onto the ground plane for realistic grounded shadows */
  private drawArticulatedShadow(
    ctx: CanvasRenderingContext2D,
    rig: ReturnType<AthletePoseEngine['compute']>,
    flip: number,
    sunny: boolean
  ): void {
    const proj = (pt: Vec3): [number, number] => [
      pt[0] * flip - pt[1] * (sunny ? 0.68 : 0.32),
      -flip * CAM_TILT * pt[2] + pt[1] * (sunny ? 0.18 : 0.115),
    ];

    const addCapsule = (a: Vec3, b: Vec3, r: number): void => {
      const pa = proj(a);
      const pb = proj(b);
      const dx = pb[0] - pa[0];
      const dy = pb[1] - pa[1];
      const d = Math.hypot(dx, dy) || 1;
      const ux = (-r * dy) / d;
      const uy = (r * dx) / d;
      ctx.moveTo(pa[0] + ux, pa[1] + uy);
      ctx.lineTo(pb[0] + ux, pb[1] + uy);
      ctx.quadraticCurveTo(pb[0] + uy * 1.7, pb[1] - ux * 1.7, pb[0] - ux, pb[1] - uy);
      ctx.lineTo(pa[0] - ux, pa[1] - uy);
      ctx.quadraticCurveTo(pa[0] - uy * 1.7, pa[1] + ux * 1.7, pa[0] + ux, pa[1] + uy);
      ctx.closePath();
    };

    // Full humanoid silhouette cast shadow
    ctx.beginPath();
    for (const l of rig.legs) {
      addCapsule(l.ankle, l.knee, 4.6);
      addCapsule(l.knee, l.hip, 7.0);
      addCapsule(l.hip, rig.hips, 8.0);
    }
    addCapsule(rig.hips, rig.chest, 9.8);
    addCapsule(rig.chest, rig.head, 6.2);
    for (const a of rig.arms) {
      addCapsule(rig.chest, a.shoulder, 6.0);
      addCapsule(a.shoulder, a.elbow, 4.1);
      addCapsule(a.elbow, a.palm, 3.1);
    }
    addCapsule(rig.hand, rig.racketTip, 1.4);
    ctx.fillStyle = sunny ? 'rgba(22, 14, 24, 0.24)' : 'rgba(2, 22, 36, 0.21)';
    ctx.fill();

    // Head shadow blob & hollow racket hoop shadow
    const headSh = proj(rig.head);
    ctx.fillStyle = 'rgba(8, 16, 30, 0.14)';
    ctx.beginPath();
    ctx.ellipse(headSh[0], headSh[1], 9.8, 5.4, 0, 0, Math.PI * 2);
    ctx.fill();

    const hoopSh = proj(rig.racketTip);
    ctx.strokeStyle = 'rgba(8, 16, 30, 0.20)';
    ctx.lineWidth = 1.9;
    ctx.beginPath();
    ctx.ellipse(hoopSh[0], hoopSh[1], 11.2, 4.6, 0, 0, Math.PI * 2);
    ctx.stroke();

    // Per-foot soft ambient-occlusion contact shadows (fade when jumping/sprinting!)
    for (const l of rig.legs) {
      const groundAlpha = clamp(1 - (l.ankle[1] - 8) * 0.034, 0, 1);
      if (groundAlpha <= 0.02) continue;
      ctx.fillStyle = `rgba(6, 20, 25, ${(0.48 * groundAlpha).toFixed(3)})`;
      ctx.beginPath();
      ctx.ellipse(
        flip * (l.ankle[0] - Math.sin(l.heading) * 4),
        -CAM_TILT * flip * (l.ankle[2] + 3),
        12.5,
        3.5,
        0,
        0,
        Math.PI * 2
      );
      ctx.fill();
    }
  }
}
