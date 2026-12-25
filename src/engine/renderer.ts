import { COMBO_TIERS, PLAYERS, SURFACES } from '../data';
import { clamp, evaluateFootwork, lerp, netTapeHeight, sampleBallPosition } from './physics';
import { AthleteRasterizer } from './raster3d';
import type { MatchState, SurfaceSpec } from '../types';

interface ScreenPt {
  x: number;
  y: number;
  k: number; // perspective scale factor at depth z
}

interface Snowflake {
  x: number; // 0..1
  y: number; // 0..1
  z: number; // 0.3..1.4 depth
  vx: number;
  vy: number;
  phase: number;
}

export class CourtRenderer {
  private rasterizer = new AthleteRasterizer();
  private snowflakes: Snowflake[] = [];
  private crowdSeeds: Array<{ u: number; row: number; colIdx: number; flashPhase: number }> = [];

  constructor() {
    // Pre-generate deterministic stadium spectator dots (zero flicker, zero per-frame GC)
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0xffffffff;
    };
    for (let i = 0; i < 240; i++) {
      this.crowdSeeds.push({
        u: rand(),
        row: Math.floor(rand() * 5),
        colIdx: Math.floor(rand() * 6),
        flashPhase: rand() * 40,
      });
    }

    // Pre-generate multi-depth snow particles for Winter Snow Night mode
    for (let i = 0; i < 85; i++) {
      this.snowflakes.push({
        x: Math.random(),
        y: Math.random(),
        z: 0.35 + Math.random() * 1.15,
        vx: (Math.random() - 0.5) * 0.03,
        vy: 0.05 + Math.random() * 0.09,
        phase: Math.random() * Math.PI * 2,
      });
    }
  }

  public render(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    state: MatchState,
    dt: number,
    isPro = false
  ): void {
    if (state.scene === 'menu') {
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#15090c';
      ctx.fillRect(0, 0, w, h);
      return;
    }

    const surface = SURFACES[state.surfaceId] ?? SURFACES[3];
    const isPortrait = h > w * 1.05;
    const horizonY = Math.round(h * (isPortrait ? 0.25 : 0.22));
    const wallBottomY = horizonY + Math.round(h * 0.068);
    const farY = wallBottomY + Math.round(h * 0.065);
    const nearY = Math.round(h * (isPortrait ? 0.81 : 0.845));

    // Analytical perspective projection: z=0 (far baseline) -> z=1 (near baseline)
    const farHalfW = Math.min(w * (isPortrait ? 0.27 : 0.195), 255);
    const nearHalfW = Math.min(w * (isPortrait ? 0.45 : 0.375), 510);
    const centerX = w * 0.5;

    // Perspective parameter so equal world distances foreshorten accurately
    const depthRatio = nearHalfW / Math.max(40, farHalfW);
    const project = (x: number, z: number, heightM = 0): ScreenPt => {
      // Map z in [-0.35, 1.35] smoothly with projective foreshortening
      const invZ = lerp(1 / depthRatio, 1, z);
      const scale = clamp(invZ, 0.2, 1.7);
      const yNorm = (invZ - 1 / depthRatio) / (1 - 1 / depthRatio);
      const sx = centerX + x * nearHalfW * scale;
      const sy = lerp(farY, nearY, yNorm) - heightM * nearHalfW * 0.175 * scale;
      return { x: sx, y: sy, k: scale };
    };

    ctx.save();
    // Apply subtle impact camera shake
    if (state.shake > 0.05) {
      const sx = (Math.random() - 0.5) * state.shake * 2;
      const sy = (Math.random() - 0.5) * state.shake * 1.4;
      ctx.translate(sx, sy);
    }

    // 1. Sky & Venue Backdrop
    this.drawSkyline(ctx, w, horizonY, surface, state.holiday, state.clock);

    // 2. Perimeter Stadium Wall ("DEUCE" branding + venue name)
    this.drawPerimeterWall(ctx, w, horizonY, wallBottomY, surface, state.holiday);

    // 3. Outer Court Apron & Playing Surface
    this.drawCourt(ctx, w, h, wallBottomY, surface, project, state.holiday);

    // 4. Target Bounce Mark & Footwork Guides (when ball is incoming)
    if (state.phase === 'receive' && state.ball) {
      this.drawReceiveGuides(ctx, state, project);
    }

    // 5. Aiming Preview Arc while swiping
    if (state.aimPlan && state.ball) {
      this.drawAimPreview(ctx, state, project);
    }

    // 6. Far Player + Real Articulated Skeletal Shadow (always behind net)
    const farBase = project(state.opponentX, 0.0, 0);
    const cmUnit = nearHalfW / 378;
    const oppScale = cmUnit * farBase.k;
    const isSunny = surface.skyTheme !== 'uso' && !state.holiday;

    // Continuous serve & pre-contact timeline for far opponent
    const tossDur = state.tutorialActive ? 1.28 : 0.92;
    const sinceOppServe = state.clock - state.opponentServedAt;
    const sinceOppSwing = state.clock - state.opponentSwingAt;
    let oppServeTime = -1;
    if (state.phase === 'toss' && !state.serveByPlayer) {
      oppServeTime = clamp(state.tossAge / tossDur, 0, 1.0);
    } else if (sinceOppServe >= 0 && sinceOppServe < 0.78) {
      oppServeTime = 1.0 + sinceOppServe;
    }

    let oppStrokeDt = 2.0;
    let oppStrokeSide = state.opponentSide;
    let oppContactOffsetCm = 76;
    let oppContactHeightCm = 94;
    if (state.phase === 'flight' && state.ball && !state.ball.incoming) {
      oppStrokeDt = (state.ball.u - 1.0) * state.ball.duration;
      oppStrokeSide = state.ball.endX >= state.opponentX ? 1 : -1;
      oppContactOffsetCm = (state.ball.endX - state.opponentX) * 378;
      oppContactHeightCm = state.ball.endH * 100;
    } else if (sinceOppSwing >= 0 && sinceOppSwing < 0.78 && oppServeTime < 0) {
      oppStrokeDt = sinceOppSwing;
    }

    this.rasterizer.draw(ctx, {
      x: farBase.x,
      y: farBase.y + 3 * oppScale,
      scale: oppScale,
      playerId: state.holiday && !state.duelMode ? state.winterCpuId : state.cpuId,
      racketId: (state.cpuId + 1) % 3,
      isFar: true,
      holiday: state.holiday,
      sunny: isSunny,
      velX: state.opponentVelX,
      strokeSide: oppStrokeSide,
      strokeDt: oppStrokeDt,
      chargeWind: 0,
      serveTime: oppServeTime,
      contactOffsetCm: oppContactOffsetCm,
      contactHeightCm: oppContactHeightCm,
      clock: state.clock,
      pointIndex: state.pointsPlayed,
    });

    // If ball is on the far side of the net (z < 0.5), draw ball before net so net occludes cleanly!
    const ballPos = state.ball ? sampleBallPosition(state.ball, state.ball.u) : null;
    if (ballPos && ballPos.z < 0.5) {
      this.drawBallAndTrail(ctx, state, ballPos, project);
    }

    // 7. 3D Perspective Tennis Net
    this.drawNet(ctx, project, state.holiday);

    // If ball is on the near side of the net (z >= 0.5), draw ball in front of net!
    if (ballPos && ballPos.z >= 0.5) {
      this.drawBallAndTrail(ctx, state, ballPos, project);
    }

    // Also render tossed ball above server during toss phase (realistic proportional ball scale!)
    if (state.phase === 'toss') {
      const t = clamp(state.tossAge / tossDur, 0, 1);
      const tossX = state.serveByPlayer ? state.playerX : state.opponentX;
      const tossZ = state.serveByPlayer ? 0.98 : 0.02;
      const tossH = 1.15 + Math.sin(t * Math.PI) * 1.65;
      const tp = project(tossX, tossZ, tossH);
      this.drawTennisBall(ctx, tp.x, tp.y, Math.max(2.6, 5.2 * tp.k), false, '#d9ff3b');
    }

    // 8. Near Player + Real Articulated Skeletal Shadow
    const nearBase = project(state.playerX, 1.0, 0);
    const heroScale = cmUnit * nearBase.k;
    const footState = evaluateFootwork(state.playerX, state.nextEndX, state.racketId, state.heroId);

    const sinceHeroServe = state.clock - state.playerServedAt;
    const sinceHeroSwing = state.clock - state.playerSwingAt;
    let heroServeTime = -1;
    if (state.phase === 'toss' && state.serveByPlayer) {
      heroServeTime = clamp(state.tossAge / tossDur, 0, 1.0);
    } else if (sinceHeroServe >= 0 && sinceHeroServe < 0.78) {
      heroServeTime = 1.0 + sinceHeroServe;
    }

    let heroStrokeDt = 2.0;
    let heroStrokeSide: -1 | 1 = footState.side;
    let heroContactOffsetCm = 80;
    let heroContactHeightCm = 94;
    if (sinceHeroSwing >= 0 && sinceHeroSwing < 0.78 && heroServeTime < 0) {
      heroStrokeDt = sinceHeroSwing;
      heroStrokeSide = state.playerSwingSide;
    } else if (state.phase === 'receive' && state.ball && state.ball.incoming) {
      // Continuous pre-contact timeline: player split-steps, turns, coils, and drops racket BEFORE ball arrives!
      heroStrokeDt = (state.ball.u - 1.0) * state.ball.duration;
      heroStrokeSide = footState.side;
      heroContactOffsetCm = (state.ball.endX - state.playerX) * 378;
      heroContactHeightCm = state.ball.endH * 100;
    } else if (state.charging) {
      heroStrokeDt = -0.36;
      heroStrokeSide = footState.side;
    }

    this.rasterizer.draw(ctx, {
      x: nearBase.x,
      y: nearBase.y + 4 * heroScale,
      scale: heroScale,
      playerId: state.heroId,
      racketId: state.racketId,
      isFar: false,
      holiday: state.holiday,
      sunny: isSunny,
      velX: state.playerVelX,
      strokeSide: heroStrokeSide,
      strokeDt: heroStrokeDt,
      chargeWind: state.charging ? clamp(state.chargeLevel * 1.15, 0, 1) : 0,
      serveTime: heroServeTime,
      contactOffsetCm: heroContactOffsetCm,
      contactHeightCm: heroContactHeightCm,
      clock: state.clock,
      pointIndex: state.pointsPlayed,
    });

    // 9. Particles (sparks & dust)
    this.drawParticles(ctx, state, project);

    // 10. Winter Snowfall Overlay (foreground layer)
    if (state.holiday) {
      this.drawSnow(ctx, w, h, dt, state.clock);
    }

    // 11. Subtle Flash Vignette on Sweet-Spot or Point Score
    if (state.flash > 0.005) {
      ctx.fillStyle = `rgba(218, 255, 110, ${state.flash * 0.28})`;
      ctx.fillRect(0, 0, w, h);
    }

    ctx.restore();

    // 12. Kinetic Combo Callout, Hawk-Eye Close Call PIP, Broadcast Scoreboard & Charge HUD
    this.drawCallout(ctx, w, h, state);
    if (state.lastLineCall && state.replayAge < 2.1) {
      this.drawHawkEyePip(ctx, w, h, state);
    }
    this.drawInGameHud(ctx, w, h, state, nearY, isPro);
  }

  private drawSkyline(
    ctx: CanvasRenderingContext2D,
    w: number,
    horizonY: number,
    surface: SurfaceSpec,
    holiday: boolean,
    clock: number
  ): void {
    if (surface.skyTheme === 'ao') {
      this.drawAustralianOpenArena(ctx, w, horizonY, clock);
    } else if (surface.skyTheme === 'rg') {
      this.drawRolandGarrosArena(ctx, w, horizonY, clock);
    } else if (surface.skyTheme === 'wim') {
      this.drawWimbledonArena(ctx, w, horizonY, clock);
    } else {
      this.drawUSOpenArena(ctx, w, horizonY, holiday, clock);
    }

    if (holiday) {
      // Magical festive Christmas night veil & hanging warm-gold string lights
      if (surface.skyTheme !== 'uso') {
        const nightVeil = ctx.createLinearGradient(0, 0, 0, horizonY);
        nightVeil.addColorStop(0, 'rgba(11, 18, 48, 0.56)');
        nightVeil.addColorStop(1, 'rgba(16, 20, 44, 0.44)');
        ctx.fillStyle = nightVeil;
        ctx.fillRect(0, 0, w, horizonY);
      }
      this.drawFestiveLights(ctx, w, horizonY, clock);
    }
  }

  /** 1. Australian Open — Melbourne Park · Rod Laver Arena */
  private drawAustralianOpenArena(
    ctx: CanvasRenderingContext2D,
    w: number,
    hY: number,
    clock: number
  ): void {
    // Luminous Australian summer azure sky
    const sky = ctx.createLinearGradient(0, 0, 0, hY);
    sky.addColorStop(0, '#1360be');
    sky.addColorStop(0.55, '#4da3e8');
    sky.addColorStop(1, '#cbe8ff');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, hY);

    // Warm Melbourne summer sun glow (upper right)
    const sunX = w * 0.78;
    const sunY = hY * 0.24;
    const sunGlow = ctx.createRadialGradient(sunX, sunY, 4, sunX, sunY, hY * 0.58);
    sunGlow.addColorStop(0, 'rgba(255, 252, 232, 0.85)');
    sunGlow.addColorStop(0.35, 'rgba(255, 240, 188, 0.26)');
    sunGlow.addColorStop(1, 'rgba(255, 240, 188, 0)');
    ctx.fillStyle = sunGlow;
    ctx.fillRect(0, 0, w, hY);

    // Distant Melbourne CBD skyline peeking cleanly between scoreboard & roof (Eureka Tower at x=0.25!)
    ctx.fillStyle = 'rgba(24, 68, 126, 0.44)';
    const towers: Array<[number, number, number]> = [
      [0.20, 0.028, 0.44],
      [0.232, 0.022, 0.56],
      [0.258, 0.020, 0.76], // Eureka Tower slender peak
      [0.284, 0.032, 0.48],
      [0.322, 0.026, 0.36],
      [0.72, 0.028, 0.42],
      [0.755, 0.036, 0.50],
      [0.798, 0.026, 0.38],
    ];
    for (const [fx, fw, fh] of towers) {
      const tx = w * fx;
      const tw = Math.max(12, w * fw);
      const th = hY * fh;
      ctx.fillRect(tx, hY - th, tw, th);
    }
    // Eureka Tower golden upper crown
    ctx.fillStyle = 'rgba(248, 206, 98, 0.78)';
    ctx.fillRect(w * 0.258, hY * 0.24, Math.max(12, w * 0.020), 6);

    // Rod Laver Arena outer navy-blue stadium bowl
    ctx.fillStyle = '#0c2c54';
    ctx.beginPath();
    ctx.moveTo(0, hY);
    ctx.lineTo(0, hY * 0.48);
    ctx.quadraticCurveTo(w * 0.5, hY * 0.36, w, hY * 0.48);
    ctx.lineTo(w, hY);
    ctx.closePath();
    ctx.fill();

    // Mid-bowl Melbourne blue seating tier
    ctx.fillStyle = '#144478';
    ctx.beginPath();
    ctx.moveTo(0, hY);
    ctx.lineTo(0, hY * 0.62);
    ctx.quadraticCurveTo(w * 0.5, hY * 0.52, w, hY * 0.62);
    ctx.lineTo(w, hY);
    ctx.closePath();
    ctx.fill();

    // Sunlit summer crowd dots
    this.drawCrowdDots(
      ctx,
      w,
      hY * 0.54,
      hY * 0.94,
      ['#f7fbff', '#62c4ff', '#ffd65c', '#e64b5f', '#2265b8', '#d7e8f7'],
      false,
      clock
    );

    // Iconic white LED mid-tier fascia ribbon
    ctx.strokeStyle = 'rgba(66, 184, 255, 0.72)';
    ctx.lineWidth = Math.max(2, hY * 0.024);
    ctx.beginPath();
    ctx.moveTo(0, hY * 0.64);
    ctx.quadraticCurveTo(w * 0.5, hY * 0.54, w, hY * 0.64);
    ctx.stroke();

    // Iconic Rod Laver Arena faceted silver-white retractable roof steel trusses (open center!)
    ctx.fillStyle = '#dce9f5';
    ctx.strokeStyle = '#97b4cf';
    ctx.lineWidth = 1.4;
    // Left roof wing
    ctx.beginPath();
    ctx.moveTo(0, hY * 0.16);
    ctx.lineTo(w * 0.34, hY * 0.25);
    ctx.lineTo(w * 0.30, hY * 0.42);
    ctx.lineTo(0, hY * 0.46);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Right roof wing
    ctx.beginPath();
    ctx.moveTo(w, hY * 0.16);
    ctx.lineTo(w * 0.66, hY * 0.25);
    ctx.lineTo(w * 0.70, hY * 0.42);
    ctx.lineTo(w, hY * 0.46);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Diagonal truss struts across both roof wings
    ctx.strokeStyle = 'rgba(42, 78, 118, 0.42)';
    ctx.lineWidth = 1.1;
    for (let i = 0; i < 6; i++) {
      const lx0 = (w * 0.32 * i) / 6;
      const lx1 = (w * 0.32 * (i + 1)) / 6;
      ctx.beginPath();
      ctx.moveTo(lx0, hY * 0.20);
      ctx.lineTo(lx1, hY * 0.42);
      ctx.stroke();

      const rx0 = w - lx0;
      const rx1 = w - lx1;
      ctx.beginPath();
      ctx.moveTo(rx0, hY * 0.20);
      ctx.lineTo(rx1, hY * 0.42);
      ctx.stroke();
    }

    // Floodlight pods along roof edge
    for (const fx of [0.29, 0.71]) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(w * fx - 12, hY * 0.34, 24, 6);
    }
  }

  /** 2. Roland-Garros — Paris · Court Philippe-Chatrier */
  private drawRolandGarrosArena(
    ctx: CanvasRenderingContext2D,
    w: number,
    hY: number,
    clock: number
  ): void {
    // Warm Parisian May-June sky
    const sky = ctx.createLinearGradient(0, 0, 0, hY);
    sky.addColorStop(0, '#2a6aa6');
    sky.addColorStop(0.55, '#86bad9');
    sky.addColorStop(1, '#f3dbc0');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, hY);

    // Soft Parisian fair-weather clouds
    this.drawCloud(ctx, w * 0.24, hY * 0.24, w * 0.09, hY * 0.11, 0.45);
    this.drawCloud(ctx, w * 0.62, hY * 0.19, w * 0.11, hY * 0.10, 0.38);

    // Subtle iconic Eiffel Tower silhouette rising cleanly in open Parisian sky (x=0.77)
    const efX = w * 0.77;
    const efTop = hY * 0.04;
    const efBase = hY * 0.52;
    ctx.save();
    ctx.fillStyle = 'rgba(66, 86, 110, 0.45)';
    ctx.beginPath();
    ctx.moveTo(efX, efTop);
    ctx.quadraticCurveTo(efX - 2, (efTop + efBase) * 0.55, efX - 18, efBase);
    ctx.lineTo(efX - 9, efBase);
    ctx.quadraticCurveTo(efX, efBase - 14, efX + 9, efBase);
    ctx.lineTo(efX + 18, efBase);
    ctx.quadraticCurveTo(efX + 2, (efTop + efBase) * 0.55, efX, efTop);
    ctx.closePath();
    ctx.fill();
    ctx.fillRect(efX - 10, efTop + (efBase - efTop) * 0.66, 20, 2.5);
    ctx.fillRect(efX - 5.5, efTop + (efBase - efTop) * 0.42, 11, 2);
    ctx.restore();

    // Bois de Boulogne lush green treetops on far left behind stadium
    ctx.fillStyle = '#255a3b';
    for (let i = 0; i < 6; i++) {
      ctx.beginPath();
      ctx.arc(w * (0.03 + i * 0.042), hY * 0.56, hY * (0.14 + (i % 2) * 0.05), 0, Math.PI * 2);
      ctx.fill();
    }

    // Court Philippe-Chatrier iconic warm Parisian cream-limestone louvered upper facade
    const facade = ctx.createLinearGradient(0, hY * 0.34, 0, hY * 0.64);
    facade.addColorStop(0, '#f3efe6');
    facade.addColorStop(1, '#d9d0be');
    ctx.fillStyle = facade;
    ctx.beginPath();
    ctx.moveTo(0, hY * 0.66);
    ctx.lineTo(0, hY * 0.42);
    ctx.quadraticCurveTo(w * 0.5, hY * 0.30, w, hY * 0.42);
    ctx.lineTo(w, hY * 0.66);
    ctx.closePath();
    ctx.fill();

    // Signature horizontal white architectural louvers on Chatrier facade
    ctx.strokeStyle = 'rgba(130, 120, 104, 0.32)';
    ctx.lineWidth = 1;
    for (let r = 0; r < 5; r++) {
      const ly = hY * (0.40 + r * 0.045);
      ctx.beginPath();
      ctx.moveTo(0, ly + 8);
      ctx.quadraticCurveTo(w * 0.5, ly - 10, w, ly + 8);
      ctx.stroke();
    }

    // Iconic 11-wing white retractable roof edges flanking left & right
    ctx.fillStyle = '#fbf9f4';
    ctx.strokeStyle = 'rgba(110, 118, 126, 0.45)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(0, hY * 0.24);
    ctx.lineTo(w * 0.26, hY * 0.31);
    ctx.lineTo(w * 0.23, hY * 0.40);
    ctx.lineTo(0, hY * 0.39);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(w, hY * 0.24);
    ctx.lineTo(w * 0.74, hY * 0.31);
    ctx.lineTo(w * 0.77, hY * 0.40);
    ctx.lineTo(w, hY * 0.39);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Lower Roland-Garros Forest Green spectator bowl
    ctx.fillStyle = '#164b35';
    ctx.beginPath();
    ctx.moveTo(0, hY);
    ctx.lineTo(0, hY * 0.58);
    ctx.quadraticCurveTo(w * 0.5, hY * 0.49, w, hY * 0.58);
    ctx.lineTo(w, hY);
    ctx.closePath();
    ctx.fill();

    // Terracotta VIP / media ribbon
    ctx.strokeStyle = 'rgba(214, 110, 62, 0.78)';
    ctx.lineWidth = Math.max(2, hY * 0.025);
    ctx.beginPath();
    ctx.moveTo(0, hY * 0.62);
    ctx.quadraticCurveTo(w * 0.5, hY * 0.53, w, hY * 0.62);
    ctx.stroke();

    // Parisian sunlit spectator crowd (straw hats, ivory, navy, ochre)
    this.drawCrowdDots(
      ctx,
      w,
      hY * 0.58,
      hY * 0.94,
      ['#f9f3e3', '#e5c687', '#d87643', '#234264', '#f2e4ce', '#c9532b'],
      false,
      clock
    );
  }

  /** 3. Wimbledon — London · All England Club Centre Court */
  private drawWimbledonArena(
    ctx: CanvasRenderingContext2D,
    w: number,
    hY: number,
    clock: number
  ): void {
    // Classic English summer sky
    const sky = ctx.createLinearGradient(0, 0, 0, hY);
    sky.addColorStop(0, '#366c93');
    sky.addColorStop(0.58, '#87bace');
    sky.addColorStop(1, '#e1ede5');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, hY);

    // Soft billowing London summer clouds
    this.drawCloud(ctx, w * 0.32, hY * 0.22, w * 0.12, hY * 0.12, 0.55);
    this.drawCloud(ctx, w * 0.72, hY * 0.26, w * 0.10, hY * 0.10, 0.5);

    // Iconic Wimbledon Centre Court translucent white arched retractable roof canopy
    const roof = ctx.createLinearGradient(0, hY * 0.12, 0, hY * 0.48);
    roof.addColorStop(0, 'rgba(246, 250, 252, 0.92)');
    roof.addColorStop(1, 'rgba(210, 224, 226, 0.85)');
    ctx.fillStyle = roof;
    ctx.beginPath();
    ctx.moveTo(0, hY * 0.44);
    ctx.lineTo(0, hY * 0.18);
    ctx.quadraticCurveTo(w * 0.20, hY * 0.10, w * 0.35, hY * 0.28);
    ctx.lineTo(w * 0.32, hY * 0.46);
    ctx.closePath();
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(w, hY * 0.44);
    ctx.lineTo(w, hY * 0.18);
    ctx.quadraticCurveTo(w * 0.80, hY * 0.10, w * 0.65, hY * 0.28);
    ctx.lineTo(w * 0.68, hY * 0.46);
    ctx.closePath();
    ctx.fill();

    // Roof steel arch ribs
    ctx.strokeStyle = 'rgba(130, 152, 160, 0.55)';
    ctx.lineWidth = 1.4;
    for (const frac of [0.1, 0.2, 0.3, 0.7, 0.8, 0.9]) {
      ctx.beginPath();
      ctx.moveTo(w * frac, hY * 0.16);
      ctx.lineTo(w * (frac < 0.5 ? frac + 0.03 : frac - 0.03), hY * 0.44);
      ctx.stroke();
    }

    // All England Club dark racing-green tiered stands
    ctx.fillStyle = '#0e3c25';
    ctx.beginPath();
    ctx.moveTo(0, hY);
    ctx.lineTo(0, hY * 0.44);
    ctx.quadraticCurveTo(w * 0.5, hY * 0.36, w, hY * 0.44);
    ctx.lineTo(w, hY);
    ctx.closePath();
    ctx.fill();

    // Wimbledon spectator crowd (classic whites, cream, pastel & royal purple hats)
    this.drawCrowdDots(
      ctx,
      w,
      hY * 0.48,
      hY * 0.90,
      ['#fbfbf7', '#f0e7d5', '#7e48a6', '#e0c692', '#cde0d4', '#f8d7dc'],
      false,
      clock
    );

    // Famous Royal Box center balcony (warm oak trim, cream pillars & dark green canopy)
    const rbW = Math.min(200, w * 0.28);
    const rbX = w * 0.5 - rbW * 0.5;
    const rbY = hY * 0.52;
    const rbH = hY * 0.38;
    ctx.fillStyle = '#11432a';
    ctx.fillRect(rbX, rbY, rbW, rbH);
    // Royal Box cream awning & timber columns flanking the clock
    ctx.fillStyle = '#f0e7d4';
    ctx.fillRect(rbX, rbY, rbW, 4);
    ctx.fillStyle = 'rgba(240, 231, 212, 0.45)';
    for (const colFrac of [0.16, 0.32, 0.68, 0.84]) {
      ctx.fillRect(rbX + rbW * colFrac - 1.5, rbY + 4, 3, rbH - 6);
    }
    // Warm balcony rail
    ctx.fillStyle = '#c9a658';
    ctx.fillRect(rbX, rbY + rbH - 5, rbW, 3);
    ctx.strokeStyle = '#d7b96b';
    ctx.lineWidth = 1.4;
    ctx.strokeRect(rbX, rbY, rbW, rbH);
    // Classic Wimbledon dark-green & gold clock right at center above wall
    const clkR = Math.max(8, hY * 0.072);
    ctx.fillStyle = '#0a2f1d';
    ctx.strokeStyle = '#eccb70';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(w * 0.5, rbY + rbH * 0.5, clkR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // Clock hands
    ctx.strokeStyle = '#fff0b8';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(w * 0.5, rbY + rbH * 0.5);
    ctx.lineTo(w * 0.5, rbY + rbH * 0.5 - clkR * 0.62);
    ctx.moveTo(w * 0.5, rbY + rbH * 0.5);
    ctx.lineTo(w * 0.5 + clkR * 0.48, rbY + rbH * 0.5 + clkR * 0.16);
    ctx.stroke();

    // Lush English ivy hedge accent strip along top of perimeter
    ctx.fillStyle = '#1b5e35';
    ctx.fillRect(0, hY - 6, w, 6);
  }

  /** 4. US Open — New York · Flushing Meadows · Arthur Ashe Stadium (Night Session) */
  private drawUSOpenArena(
    ctx: CanvasRenderingContext2D,
    w: number,
    hY: number,
    holiday: boolean,
    clock: number
  ): void {
    // Legendary Flushing Meadows night-session sky
    const sky = ctx.createLinearGradient(0, 0, 0, hY);
    if (holiday) {
      sky.addColorStop(0, '#070e24');
      sky.addColorStop(0.58, '#132046');
      sky.addColorStop(1, '#261d40');
    } else {
      sky.addColorStop(0, '#08122b');
      sky.addColorStop(0.55, '#172a57');
      sky.addColorStop(1, '#3b2e5e');
    }
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, hY);

    // Distant illuminated Manhattan skyline peeking cleanly past top-left scoreboard (Empire State spire at x=0.25)
    ctx.fillStyle = 'rgba(20, 32, 66, 0.88)';
    const nyTowers: Array<[number, number, number]> = [
      [0.20, 0.022, 0.52],
      [0.228, 0.020, 0.66],
      [0.252, 0.022, 0.80], // Empire State Building silhouette
      [0.280, 0.024, 0.54],
      [0.308, 0.020, 0.44],
    ];
    for (const [fx, fw, fh] of nyTowers) {
      const tx = w * fx;
      const tw = Math.max(10, w * fw);
      const th = hY * fh;
      ctx.fillRect(tx, hY - th, tw, th);
    }
    // Empire State illuminated spire
    const esX = w * 0.252 + Math.max(10, w * 0.022) * 0.5;
    ctx.strokeStyle = 'rgba(255, 224, 148, 0.82)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(esX, hY * 0.20);
    ctx.lineTo(esX, hY * 0.05);
    ctx.stroke();

    // Subtle Unisphere steel globe landmark silhouette cleanly visible on right (Flushing Meadows, x=0.77!)
    const uniX = w * 0.77;
    const uniY = hY * 0.22;
    const uniR = Math.max(11, hY * 0.12);
    ctx.save();
    ctx.strokeStyle = 'rgba(182, 214, 250, 0.48)';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.arc(uniX, uniY, uniR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(uniX, uniY, uniR * 1.25, uniR * 0.34, -0.35, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(uniX, uniY, uniR * 0.45, uniR, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // Arthur Ashe colossal 3-tier steep circular colosseum bowl
    ctx.fillStyle = '#0f2142';
    ctx.beginPath();
    ctx.moveTo(0, hY);
    ctx.lineTo(0, hY * 0.38);
    ctx.quadraticCurveTo(w * 0.5, hY * 0.26, w, hY * 0.38);
    ctx.lineTo(w, hY);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#152e58';
    ctx.beginPath();
    ctx.moveTo(0, hY);
    ctx.lineTo(0, hY * 0.58);
    ctx.quadraticCurveTo(w * 0.5, hY * 0.47, w, hY * 0.58);
    ctx.lineTo(w, hY);
    ctx.closePath();
    ctx.fill();

    // Glowing electric-blue & championship-gold stadium LED ribbon boards
    ctx.strokeStyle = holiday ? 'rgba(247, 203, 103, 0.78)' : 'rgba(56, 178, 255, 0.82)';
    ctx.lineWidth = Math.max(2, hY * 0.022);
    ctx.beginPath();
    ctx.moveTo(0, hY * 0.57);
    ctx.quadraticCurveTo(w * 0.5, hY * 0.46, w, hY * 0.57);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(242, 193, 78, 0.72)';
    ctx.lineWidth = Math.max(1.5, hY * 0.016);
    ctx.beginPath();
    ctx.moveTo(0, hY * 0.77);
    ctx.quadraticCurveTo(w * 0.5, hY * 0.68, w, hY * 0.77);
    ctx.stroke();

    // Night-session crowd with occasional sparkling camera flashes!
    this.drawCrowdDots(
      ctx,
      w,
      hY * 0.44,
      hY * 0.94,
      ['#98b4d8', '#f2c14e', '#e8eef8', '#4ea0e8', '#c85064', '#6b85a8'],
      true,
      clock
    );

    // Iconic Arthur Ashe Stadium white geometric steel-truss retractable roof frame
    ctx.strokeStyle = 'rgba(224, 236, 250, 0.82)';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    // Left open roof truss beam
    ctx.moveTo(0, hY * 0.14);
    ctx.lineTo(w * 0.34, hY * 0.22);
    ctx.moveTo(0, hY * 0.26);
    ctx.lineTo(w * 0.32, hY * 0.31);
    // Right open roof truss beam
    ctx.moveTo(w, hY * 0.14);
    ctx.lineTo(w * 0.66, hY * 0.22);
    ctx.moveTo(w, hY * 0.26);
    ctx.lineTo(w * 0.68, hY * 0.31);
    ctx.stroke();

    // Cross bracing inside Arthur Ashe roof frame
    ctx.strokeStyle = 'rgba(205, 224, 246, 0.42)';
    ctx.lineWidth = 1.1;
    for (let i = 0; i < 6; i++) {
      const x0 = (w * 0.32 * i) / 6;
      const x1 = (w * 0.32 * (i + 1)) / 6;
      ctx.beginPath();
      ctx.moveTo(x0, hY * 0.16);
      ctx.lineTo(x1, hY * 0.30);
      ctx.moveTo(w - x0, hY * 0.16);
      ctx.lineTo(w - x1, hY * 0.30);
      ctx.stroke();
    }

    // 4 dazzling stadium floodlight arrays casting soft night glow
    for (const fx of [0.16, 0.32, 0.68, 0.84]) {
      const lx = w * fx;
      const ly = hY * (fx === 0.32 || fx === 0.68 ? 0.27 : 0.21);
      const glow = ctx.createRadialGradient(lx, ly, 2, lx, ly, hY * 0.26);
      glow.addColorStop(0, 'rgba(255, 252, 236, 0.96)');
      glow.addColorStop(0.35, 'rgba(210, 232, 255, 0.28)');
      glow.addColorStop(1, 'rgba(210, 232, 255, 0)');
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(lx, ly, hY * 0.26, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private drawCloud(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    alpha: number
  ): void {
    ctx.save();
    ctx.fillStyle = `rgba(255, 255, 255, ${alpha})`;
    const puffs: Array<[number, number, number, number]> = [
      [cx, cy, rx, ry],
      [cx - rx * 0.52, cy + ry * 0.18, rx * 0.62, ry * 0.72],
      [cx + rx * 0.54, cy + ry * 0.16, rx * 0.58, ry * 0.68],
    ];
    for (const [px, py, prx, pry] of puffs) {
      ctx.beginPath();
      ctx.ellipse(px, py, prx, pry, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawCrowdDots(
    ctx: CanvasRenderingContext2D,
    w: number,
    yTop: number,
    yBot: number,
    palette: string[],
    isNight: boolean,
    clock: number
  ): void {
    ctx.save();
    // Subtle tiered seating row lines & vertical stadium aisle stairs for architectural depth
    ctx.strokeStyle = isNight ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.12)';
    ctx.lineWidth = 1;
    for (let r = 0; r < 5; r++) {
      const y = lerp(yTop, yBot, r / 5);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.quadraticCurveTo(w * 0.5, y - (yBot - yTop) * 0.22, w, y);
      ctx.stroke();
    }
    ctx.strokeStyle = isNight ? 'rgba(255, 255, 255, 0.08)' : 'rgba(255, 255, 255, 0.12)';
    ctx.lineWidth = 2;
    for (const ax of [0.14, 0.32, 0.68, 0.86]) {
      ctx.beginPath();
      ctx.moveTo(w * ax, yTop - 4);
      ctx.lineTo(w * (ax + (ax < 0.5 ? -0.02 : 0.02)), yBot + 4);
      ctx.stroke();
    }

    for (const s of this.crowdSeeds) {
      const x = s.u * w;
      const archLift = Math.sin(s.u * Math.PI) * (yBot - yTop) * 0.22;
      const y = lerp(yTop, yBot, (s.row + 0.5) / 5) - archLift;
      ctx.fillStyle = palette[s.colIdx % palette.length];
      ctx.globalAlpha = isNight ? 0.54 : 0.72;
      ctx.fillRect(x, y, 3, 2.2);

      // Subtle night-session camera flash sparkle in the Arthur Ashe stands
      if (isNight && Math.sin(clock * 3.1 + s.flashPhase) > 0.992) {
        ctx.globalAlpha = 0.95;
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(x + 1.5, y + 1, 3.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  private drawFestiveLights(
    ctx: CanvasRenderingContext2D,
    w: number,
    horizonY: number,
    clock: number
  ): void {
    const strands = 3;
    for (let s = 0; s < strands; s++) {
      const x0 = (w / strands) * s;
      const x1 = (w / strands) * (s + 1);
      const midX = (x0 + x1) * 0.5;
      const sag = horizonY * (0.34 + (s % 2) * 0.08);
      ctx.strokeStyle = 'rgba(255, 245, 225, 0.2)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x0, horizonY * 0.06);
      ctx.quadraticCurveTo(midX, sag, x1, horizonY * 0.06);
      ctx.stroke();

      const bulbs = 7;
      for (let b = 1; b < bulbs; b++) {
        const t = b / bulbs;
        const bx = lerp(x0, x1, t);
        const by = (1 - t) * (1 - t) * horizonY * 0.06 + 2 * (1 - t) * t * sag + t * t * horizonY * 0.06;
        const twinkle = 0.55 + 0.45 * Math.sin(clock * 3.4 + s * 4 + b * 1.7);
        ctx.fillStyle = `rgba(255, 232, 168, ${twinkle})`;
        ctx.beginPath();
        ctx.arc(bx, by, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private drawPerimeterWall(
    ctx: CanvasRenderingContext2D,
    w: number,
    topY: number,
    bottomY: number,
    surface: SurfaceSpec,
    holiday: boolean
  ): void {
    const h = bottomY - topY;
    const grad = ctx.createLinearGradient(0, topY, 0, bottomY);
    grad.addColorStop(0, surface.wallColors[0]);
    grad.addColorStop(1, surface.wallColors[1]);
    ctx.fillStyle = grad;
    ctx.fillRect(0, topY, w, h);

    // Signature Grand Slam top trim ribbon (Royal Purple for Wimbledon, Cyan for AO, Terracotta for RG, Gold for US Open)
    const trimH = surface.skyTheme === 'wim' ? Math.max(4, h * 0.14) : 2.5;
    ctx.fillStyle = surface.wallTrim;
    ctx.fillRect(0, topY, w, trimH);
    if (surface.skyTheme === 'wim') {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.fillRect(0, topY + trimH, w, 1.5);
    }
    ctx.fillStyle = 'rgba(0, 0, 0, 0.38)';
    ctx.fillRect(0, bottomY - 2, w, 2);

    // Panel dividers
    const panels = 5;
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    for (let i = 1; i < panels; i++) {
      const px = (w / panels) * i;
      ctx.beginPath();
      ctx.moveTo(px, topY + trimH);
      ctx.lineTo(px, bottomY);
      ctx.stroke();
    }

    // Authentic Grand Slam championship lettering across backboards
    const midY = topY + trimH + (h - trimH) * 0.52;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const centerText =
      surface.skyTheme === 'ao'
        ? 'AO'
        : surface.skyTheme === 'rg'
          ? 'ROLAND-GARROS'
          : surface.skyTheme === 'wim'
            ? 'WIMBLEDON'
            : 'US OPEN';

    ctx.font =
      surface.skyTheme === 'wim'
        ? `800 ${Math.max(13, Math.round(h * 0.34))}px Georgia, "Times New Roman", serif`
        : `900 ${surface.skyTheme === 'ao' ? '' : 'italic '}${Math.max(13, Math.round(h * (surface.skyTheme === 'ao' ? 0.48 : 0.34)))}px system-ui, -apple-system, sans-serif`;
    ctx.fillStyle = surface.skyTheme === 'wim' ? 'rgba(248, 244, 232, 0.84)' : 'rgba(255, 255, 255, 0.78)';
    ctx.fillText(centerText, w * 0.5, midY);

    ctx.font = `700 ${Math.max(10, Math.round(h * 0.22))}px system-ui, -apple-system, sans-serif`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.54)';
    const leftLabel = surface.cityLabel;
    const rightLabel = holiday ? `${surface.arenaLabel} · 雪夜` : surface.arenaLabel;
    ctx.fillText(leftLabel, w * 0.25, midY);
    ctx.fillText(rightLabel, w * 0.75, midY);
    ctx.restore();
  }

  private drawCourt(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    wallBottomY: number,
    surface: SurfaceSpec,
    project: (x: number, z: number, h?: number) => ScreenPt,
    holiday: boolean
  ): void {
    // Authentic Grand Slam outer apron background
    const apronGrad = ctx.createLinearGradient(0, wallBottomY, 0, h);
    if (holiday && surface.skyTheme === 'uso') {
      apronGrad.addColorStop(0, '#185442');
      apronGrad.addColorStop(1, '#10392d');
    } else {
      apronGrad.addColorStop(0, surface.apronColor);
      apronGrad.addColorStop(1, surface.outerColor);
    }
    ctx.fillStyle = apronGrad;
    ctx.fillRect(0, wallBottomY, w, h - wallBottomY);

    // Surface-specific outer apron texture (clay broom grain vs subtle hard/grass sheen)
    ctx.save();
    if (surface.skyTheme === 'rg') {
      ctx.fillStyle = 'rgba(255, 224, 196, 0.035)';
      for (let i = 0; i < 18; i++) {
        const ry = lerp(wallBottomY, h, i / 18);
        ctx.fillRect(0, ry, w, 2.5);
      }
    } else {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.018)';
      for (let i = -4; i < 14; i++) {
        const bx = i * (w / 10);
        ctx.beginPath();
        ctx.moveTo(bx, wallBottomY);
        ctx.lineTo(bx + w * 0.045, wallBottomY);
        ctx.lineTo(bx - w * 0.075, h);
        ctx.lineTo(bx - w * 0.12, h);
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.restore();

    // Subtle real-broadcast painted city wordmark on far baseline apron (AO "MELBOURNE", RG "PARIS", USO "NEW YORK")
    if (surface.skyTheme !== 'wim') {
      const farApron = project(0, -0.075);
      ctx.save();
      ctx.translate(farApron.x, farApron.y);
      ctx.scale(1, 0.42);
      ctx.font = `900 ${Math.max(15, Math.round(farApron.k * 34))}px system-ui, -apple-system, sans-serif`;
      ctx.fillStyle =
        surface.skyTheme === 'ao'
          ? 'rgba(255, 255, 255, 0.42)'
          : surface.skyTheme === 'rg'
            ? 'rgba(255, 236, 218, 0.28)'
            : 'rgba(255, 255, 255, 0.34)';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(surface.cityLabel, 0, 0);
      ctx.restore();
    }

    // Inner playable court rectangle (doubles width = 1.335 * singles half-width)
    const doublesX = 1.335;
    const pFL = project(-doublesX, 0);
    const pFR = project(doublesX, 0);
    const pNR = project(doublesX, 1);
    const pNL = project(-doublesX, 1);

    // Clip inner court surface & render surface-authentic finish
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pFL.x, pFL.y);
    ctx.lineTo(pFR.x, pFR.y);
    ctx.lineTo(pNR.x, pNR.y);
    ctx.lineTo(pNL.x, pNL.y);
    ctx.closePath();
    ctx.clip();

    if (surface.skyTheme === 'wim') {
      // Wimbledon: crisp alternating mowed perennial ryegrass lanes
      const stripes = 10;
      for (let i = 0; i < stripes; i++) {
        const x0 = lerp(-doublesX, doublesX, i / stripes);
        const x1 = lerp(-doublesX, doublesX, (i + 1) / stripes);
        const a = project(x0, 0);
        const b = project(x1, 0);
        const c = project(x1, 1);
        const d = project(x0, 1);
        ctx.fillStyle = i % 2 === 0 ? surface.courtBands[0] : surface.courtBands[1];
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.lineTo(c.x, c.y);
        ctx.lineTo(d.x, d.y);
        ctx.closePath();
        ctx.fill();
      }
      // Authentic Wimbledon Week-2 worn baseline earth patches at center service positions
      for (const bz of [0.015, 0.985]) {
        const wp = project(0, bz);
        const rw = 62 * wp.k;
        const rh = 14 * wp.k;
        const wear = ctx.createRadialGradient(wp.x, wp.y, 2, wp.x, wp.y, rw);
        wear.addColorStop(0, 'rgba(182, 146, 92, 0.42)');
        wear.addColorStop(0.55, 'rgba(164, 134, 84, 0.18)');
        wear.addColorStop(1, 'rgba(164, 134, 84, 0)');
        ctx.fillStyle = wear;
        ctx.beginPath();
        ctx.ellipse(wp.x, wp.y, rw, rh, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (surface.skyTheme === 'rg') {
      // Roland-Garros: rich continuous crushed red-brick Terre Battue clay + brushed dust texture
      const clayGrad = ctx.createLinearGradient(0, pFL.y, 0, pNL.y);
      clayGrad.addColorStop(0, surface.courtBands[1]);
      clayGrad.addColorStop(0.55, surface.courtBands[0]);
      clayGrad.addColorStop(1, surface.courtBands[2]);
      ctx.fillStyle = clayGrad;
      ctx.fillRect(0, pFL.y, w, pNL.y - pFL.y);

      // Subtle broom-swept horizontal clay ridges & baseline slide scuffs
      ctx.fillStyle = 'rgba(255, 222, 188, 0.05)';
      for (let i = 0; i < 16; i++) {
        const y = lerp(pFL.y, pNL.y, i / 16);
        ctx.fillRect(0, y, w, 2);
      }
      for (const bz of [0.03, 0.97]) {
        const sp = project(0, bz);
        const scuff = ctx.createRadialGradient(sp.x, sp.y, 3, sp.x, sp.y, 78 * sp.k);
        scuff.addColorStop(0, 'rgba(240, 180, 136, 0.24)');
        scuff.addColorStop(1, 'rgba(240, 180, 136, 0)');
        ctx.fillStyle = scuff;
        ctx.beginPath();
        ctx.ellipse(sp.x, sp.y, 78 * sp.k, 16 * sp.k, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      // Australian Open & US Open: smooth pro acrylic hard court (uniform matte blue with soft overhead light sheen)
      const hardGrad = ctx.createLinearGradient(0, pFL.y, 0, pNL.y);
      hardGrad.addColorStop(0, surface.courtBands[1]);
      hardGrad.addColorStop(0.5, surface.courtBands[0]);
      hardGrad.addColorStop(1, surface.courtBands[2]);
      ctx.fillStyle = hardGrad;
      ctx.fillRect(0, pFL.y, w, pNL.y - pFL.y);

      // Subtle center stadium overhead light sheen
      const sheen = ctx.createRadialGradient(
        w * 0.5,
        lerp(pFL.y, pNL.y, 0.42),
        10,
        w * 0.5,
        lerp(pFL.y, pNL.y, 0.42),
        w * 0.42
      );
      sheen.addColorStop(0, 'rgba(255, 255, 255, 0.09)');
      sheen.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = sheen;
      ctx.fillRect(0, pFL.y, w, pNL.y - pFL.y);
    }

    // Subtle sunlight wash or chilly winter frost glaze
    const glaze = ctx.createLinearGradient(0, pFL.y, 0, pNL.y);
    if (holiday) {
      glaze.addColorStop(0, 'rgba(130, 195, 255, 0.14)');
      glaze.addColorStop(1, 'rgba(10, 26, 48, 0.22)');
    } else {
      glaze.addColorStop(0, 'rgba(255, 255, 255, 0.06)');
      glaze.addColorStop(0.5, 'rgba(255, 255, 255, 0)');
      glaze.addColorStop(1, 'rgba(0, 0, 0, 0.11)');
    }
    ctx.fillStyle = glaze;
    ctx.fillRect(0, pFL.y, w, pNL.y - pFL.y);
    ctx.restore();

    // Crisp ITF White Court Lines
    const drawLine = (x0: number, z0: number, x1: number, z1: number, weight = 1): void => {
      const a = project(x0, z0);
      const b = project(x1, z1);
      ctx.strokeStyle = 'rgba(246, 250, 252, 0.92)';
      ctx.lineWidth = Math.max(1.4, ((a.k + b.k) * 0.5) * 2.6 * weight);
      ctx.lineCap = 'butt';
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    };

    // Baselines
    drawLine(-doublesX, 0, doublesX, 0, 1.15);
    drawLine(-doublesX, 1, doublesX, 1, 1.35);
    // Doubles sidelines
    drawLine(-doublesX, 0, -doublesX, 1, 1.0);
    drawLine(doublesX, 0, doublesX, 1, 1.0);
    // Singles sidelines
    drawLine(-1, 0, -1, 1, 1.0);
    drawLine(1, 0, 1, 1, 1.0);
    // Service lines (6.40m from net -> z = 0.5 ± 0.269)
    drawLine(-1, 0.231, 1, 0.231, 0.92);
    drawLine(-1, 0.769, 1, 0.769, 0.92);
    // Center service line
    drawLine(0, 0.231, 0, 0.769, 0.92);
    // Baseline center hash marks
    drawLine(0, 0, 0, 0.024, 1.0);
    drawLine(0, 0.976, 0, 1, 1.15);
  }

  private drawNet(
    ctx: CanvasRenderingContext2D,
    project: (x: number, z: number, h?: number) => ScreenPt,
    holiday: boolean
  ): void {
    const netSpan = 1.44;
    const postL0 = project(-netSpan, 0.5, 0);
    const postL1 = project(-netSpan, 0.5, netTapeHeight(-netSpan));
    const postR0 = project(netSpan, 0.5, 0);
    const postR1 = project(netSpan, 0.5, netTapeHeight(netSpan));

    // Cast net shadow on court surface
    const shL = project(-netSpan - 0.14, 0.56, 0);
    const shR = project(netSpan - 0.04, 0.56, 0);
    ctx.fillStyle = holiday ? 'rgba(4, 12, 24, 0.24)' : 'rgba(6, 18, 22, 0.22)';
    ctx.beginPath();
    ctx.moveTo(postL0.x, postL0.y);
    ctx.lineTo(postR0.x, postR0.y);
    ctx.lineTo(shR.x, shR.y);
    ctx.lineTo(shL.x, shL.y);
    ctx.closePath();
    ctx.fill();

    // Net translucent mesh body
    const cols = 38;
    const rows = 6;
    ctx.save();
    ctx.strokeStyle = 'rgba(18, 28, 34, 0.62)';
    ctx.lineWidth = 1;

    // Vertical mesh threads
    for (let i = 0; i <= cols; i++) {
      const x = lerp(-netSpan, netSpan, i / cols);
      const bot = project(x, 0.5, 0.02);
      const top = project(x, 0.5, netTapeHeight(x));
      ctx.beginPath();
      ctx.moveTo(bot.x, bot.y);
      ctx.lineTo(top.x, top.y);
      ctx.stroke();
    }

    // Horizontal mesh threads following net sag curve
    for (let r = 0; r < rows; r++) {
      const frac = r / rows;
      ctx.beginPath();
      for (let i = 0; i <= 20; i++) {
        const x = lerp(-netSpan, netSpan, i / 20);
        const p = project(x, 0.5, lerp(0.04, netTapeHeight(x) - 0.04, frac));
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
    }

    // Center white tension strap
    const midBot = project(0, 0.5, 0);
    const midTop = project(0, 0.5, netTapeHeight(0));
    ctx.strokeStyle = 'rgba(244, 248, 250, 0.92)';
    ctx.lineWidth = Math.max(2, midTop.k * 3.2);
    ctx.beginPath();
    ctx.moveTo(midBot.x, midBot.y);
    ctx.lineTo(midTop.x, midTop.y);
    ctx.stroke();

    // Bright white top tape ribbon
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = Math.max(3, midTop.k * 5.2);
    ctx.beginPath();
    for (let i = 0; i <= 24; i++) {
      const x = lerp(-netSpan, netSpan, i / 24);
      const p = project(x, 0.5, netTapeHeight(x));
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();

    // Dark cylindrical net posts + metallic caps
    for (const [bot, top] of [
      [postL0, postL1],
      [postR0, postR1],
    ]) {
      ctx.strokeStyle = '#18242a';
      ctx.lineWidth = Math.max(4, top.k * 6.5);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(bot.x, bot.y);
      ctx.lineTo(top.x, top.y);
      ctx.stroke();

      ctx.fillStyle = '#d4e2ea';
      ctx.beginPath();
      ctx.arc(top.x, top.y, Math.max(2.5, top.k * 3.6), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawReceiveGuides(
    ctx: CanvasRenderingContext2D,
    state: MatchState,
    project: (x: number, z: number, h?: number) => ScreenPt
  ): void {
    const b = state.ball!;
    const pulse = 0.72 + 0.28 * Math.sin(state.clock * 12);

    // 1. Incoming ball bounce ring on court
    if (!b.bounced) {
      const bp = project(b.bounceX, b.bounceZ, 0.01);
      const shrink = lerp(1.35, 0.72, clamp(b.u / b.bounceU));
      ctx.save();
      ctx.strokeStyle = `rgba(224, 255, 118, ${0.75 * pulse})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(bp.x, bp.y, 20 * bp.k * shrink, 8.5 * bp.k * shrink, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = 'rgba(224, 255, 118, 0.85)';
      ctx.beginPath();
      ctx.arc(bp.x, bp.y, 2.5 * bp.k, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 2. Auto Forehand ('正') & Backhand ('反') Footwork Stance Rings along near baseline
    const foot = evaluateFootwork(state.playerX, b.endX, state.racketId, state.heroId);
    const drawStance = (x: number, label: string, active: boolean): void => {
      const sp = project(x, 1.0, 0);
      ctx.save();
      ctx.strokeStyle = active ? 'rgba(200, 255, 46, 0.92)' : 'rgba(240, 248, 252, 0.42)';
      ctx.fillStyle = active ? 'rgba(200, 255, 46, 0.14)' : 'rgba(12, 24, 24, 0.18)';
      ctx.lineWidth = active ? 2.2 : 1.3;
      ctx.beginPath();
      ctx.ellipse(sp.x, sp.y + 4, 26 * sp.k, 7 * sp.k, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Label badge below ring
      const pillY = sp.y + 21;
      ctx.fillStyle = active ? 'rgba(200, 255, 46, 0.92)' : 'rgba(11, 24, 24, 0.72)';
      ctx.beginPath();
      ctx.roundRect(sp.x - 13, pillY - 9, 26, 18, 6);
      ctx.fill();
      ctx.font = '700 11px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = active ? '#0d1c16' : 'rgba(240, 248, 250, 0.82)';
      ctx.fillText(label, sp.x, pillY + 0.5);
      ctx.restore();
    };

    const fhActive = foot.ideal && foot.side > 0;
    const bhActive = foot.ideal && foot.side < 0;
    drawStance(foot.forehandX, '正', fhActive);
    drawStance(foot.backhandX, '反', bhActive);
  }

  private drawAimPreview(
    ctx: CanvasRenderingContext2D,
    state: MatchState,
    project: (x: number, z: number, h?: number) => ScreenPt
  ): void {
    const plan = state.aimPlan!;
    const fromX = state.ball ? state.ball.endX : state.playerX;
    const target = project(plan.targetX, plan.targetZ, 0.02);
    const color = plan.call.out ? 'rgba(255, 86, 86, 0.9)' : 'rgba(200, 255, 46, 0.88)';

    ctx.save();
    // Dashed parabolic aim preview
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.setLineDash([7, 6]);
    ctx.beginPath();
    for (let i = 0; i <= 14; i++) {
      const t = i / 14;
      const x = lerp(fromX, plan.targetX, t);
      const z = lerp(1.0, plan.targetZ, t);
      const h = Math.sin(t * Math.PI) * 1.15 + (1 - t) * 0.85;
      const pt = project(x, z, h);
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    // Landing reticle
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.ellipse(target.x, target.y, 17 * target.k, 7 * target.k, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(target.x, target.y, 3 * target.k, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawBallAndTrail(
    ctx: CanvasRenderingContext2D,
    state: MatchState,
    ballPos: { x: number; z: number; h: number },
    project: (x: number, z: number, h?: number) => ScreenPt
  ): void {
    const b = state.ball!;
    const tier = b.sweetShot ? COMBO_TIERS[b.tierIndex] ?? COMBO_TIERS[0] : null;
    const ribbonCol = tier ? tier.color : '#e2ff66';

    // Luminous tapered trail (scaled realistically to sleek tennis ball width!)
    if (state.trail.length >= 2) {
      ctx.save();
      ctx.lineCap = 'round';
      for (let i = 1; i < state.trail.length; i++) {
        const a = state.trail[i - 1];
        const c = state.trail[i];
        const frac = i / state.trail.length;
        const pa = project(a.x, a.z, a.h);
        const pc = project(c.x, c.z, c.h);
        ctx.strokeStyle = ribbonCol;
        ctx.globalAlpha = frac * (b.sweetShot ? 0.72 : 0.34);
        ctx.lineWidth = Math.max(1.0, frac * (b.sweetShot ? 8.8 : 4.4) * pc.k);
        ctx.beginPath();
        ctx.moveTo(pa.x, pa.y);
        ctx.lineTo(pc.x, pc.y);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Ball ground shadow (proportional to realistic ball radius)
    const sh = project(ballPos.x, ballPos.z, 0);
    const shScale = clamp(1 - ballPos.h * 0.24, 0.35, 1);
    this.drawGroundShadow(ctx, sh.x, sh.y, 5.8 * sh.k * shScale, 2.3 * sh.k * shScale, 0.42 * shScale);

    // Realistic proportional tennis ball sphere (~40% of head size, ~5.2px near / ~2.6px far)
    const bp = project(ballPos.x, ballPos.z, ballPos.h);
    const radius = Math.max(2.6, 5.2 * bp.k);
    this.drawTennisBall(ctx, bp.x, bp.y, radius, b.sweetShot, ribbonCol);
  }

  private drawTennisBall(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    r: number,
    glow: boolean,
    glowCol: string
  ): void {
    ctx.save();
    if (glow) {
      const aura = ctx.createRadialGradient(x, y, r * 0.35, x, y, r * 2.2);
      aura.addColorStop(0, glowCol);
      aura.addColorStop(1, 'rgba(200, 255, 46, 0)');
      ctx.globalAlpha = 0.55;
      ctx.fillStyle = aura;
      ctx.beginPath();
      ctx.arc(x, y, r * 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    const grad = ctx.createRadialGradient(x - r * 0.32, y - r * 0.35, r * 0.1, x, y, r);
    grad.addColorStop(0, '#f7ff9c');
    grad.addColorStop(0.55, '#d4f62d');
    grad.addColorStop(1, '#84aa15');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();

    // Subtle white tennis seam arc
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.lineWidth = Math.max(0.9, r * 0.14);
    ctx.beginPath();
    ctx.arc(x - r * 0.4, y, r * 0.65, -0.7, 0.7);
    ctx.stroke();
    ctx.restore();
  }

  private drawGroundShadow(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    rx: number,
    ry: number,
    alpha: number
  ): void {
    ctx.save();
    const grad = ctx.createRadialGradient(x, y, rx * 0.1, x, y, rx);
    grad.addColorStop(0, `rgba(4, 14, 16, ${alpha})`);
    grad.addColorStop(1, 'rgba(4, 14, 16, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawParticles(
    ctx: CanvasRenderingContext2D,
    state: MatchState,
    project: (x: number, z: number, h?: number) => ScreenPt
  ): void {
    ctx.save();
    for (const p of state.particles) {
      const origin = project(p.x, p.z, p.h);
      const t = p.age / p.life;
      const px = origin.x + p.vx * p.age;
      const py = origin.y + p.vy * p.age + 240 * p.age * p.age;
      ctx.globalAlpha = Math.max(0, 1 - t);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(px, py, Math.max(1, p.size * (1 - t * 0.5)), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawSnow(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    dt: number,
    clock: number
  ): void {
    ctx.save();
    for (const f of this.snowflakes) {
      f.y += f.vy * f.z * dt;
      f.x += (f.vx + Math.sin(clock * 1.4 + f.phase) * 0.015) * dt;
      if (f.y > 1.04) {
        f.y = -0.04;
        f.x = Math.random();
      }
      if (f.x < -0.04) f.x = 1.04;
      if (f.x > 1.04) f.x = -0.04;

      ctx.fillStyle = `rgba(235, 246, 255, ${clamp(0.25 + f.z * 0.42, 0.2, 0.85)})`;
      ctx.beginPath();
      ctx.arc(f.x * w, f.y * h, 1.3 + f.z * 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawCallout(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    state: MatchState
  ): void {
    const tier = state.calloutTier;
    if (!tier || state.calloutAge > tier.duration) return;
    const t = state.calloutAge / tier.duration;
    const pop = t < 0.16 ? lerp(0.55, 1.12, t / 0.16) : lerp(1.12, 0.98, (t - 0.16) / 0.84);
    const alpha = t > 0.72 ? lerp(1, 0, (t - 0.72) / 0.28) : 1;

    ctx.save();
    ctx.translate(w * 0.5, h * 0.34 - t * 24);
    ctx.scale(pop, pop);
    ctx.rotate(-0.04);
    ctx.globalAlpha = alpha;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    ctx.font = '900 italic 44px system-ui, -apple-system, sans-serif';
    ctx.lineWidth = 8;
    ctx.strokeStyle = 'rgba(8, 18, 20, 0.82)';
    ctx.strokeText(state.calloutText, 0, 0);

    const grad = ctx.createLinearGradient(0, -24, 0, 24);
    grad.addColorStop(0, '#ffffff');
    grad.addColorStop(0.45, tier.color);
    grad.addColorStop(1, tier.deepColor);
    ctx.fillStyle = grad;
    ctx.fillText(state.calloutText, 0, 0);

    if (state.calloutSub) {
      ctx.font = '800 14px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
      ctx.fillText(`${state.combo}× SWEET SPOT · ${state.calloutSub}`, 0, 32);
    }
    ctx.restore();
  }

  /** Zoomed Hawk-Eye Line Call PIP showing exact court-meter bounce distance */
  private drawHawkEyePip(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    state: MatchState
  ): void {
    const call = state.lastLineCall!;
    const boxW = 166;
    const boxH = 104;
    const bx = w - boxW - 18;
    const by = Math.max(76, h * 0.13);
    const alpha = state.replayAge > 1.7 ? lerp(1, 0, (state.replayAge - 1.7) / 0.4) : 1;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = 'rgba(10, 22, 24, 0.88)';
    ctx.strokeStyle = call.out ? 'rgba(255, 92, 92, 0.85)' : 'rgba(200, 255, 46, 0.85)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(bx, by, boxW, boxH, 14);
    ctx.fill();
    ctx.stroke();

    // Header
    ctx.font = '800 11px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = call.out ? '#ff6b6b' : '#c8ff2e';
    ctx.textAlign = 'left';
    ctx.fillText(call.out ? `OUT · ${call.lineName} ${call.cm} cm` : `IN · 压线好球`, bx + 12, by + 20);

    // Mini zoomed court line + ball imprint
    const cx = bx + boxW * 0.5;
    const cy = by + 64;
    ctx.fillStyle = 'rgba(246, 252, 255, 0.88)';
    if (call.isBaseline) {
      ctx.fillRect(bx + 18, cy - 3, boxW - 36, 6);
    } else {
      ctx.fillRect(cx - 3, by + 30, 6, 62);
    }
    const shift = clamp(call.out ? 16 + Math.min(20, call.cm * 0.7) : -4, -18, 36);
    const mx = call.isBaseline ? cx : cx + shift * call.side;
    const my = call.isBaseline ? cy - shift : cy;
    ctx.fillStyle = call.out ? '#ff5d5d' : '#c8ff2e';
    ctx.beginPath();
    ctx.ellipse(mx, my, 12, 9, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawInGameHud(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    state: MatchState,
    nearY: number,
    isPro = false
  ): void {
    const hero = PLAYERS[state.heroId] ?? PLAYERS[5];
    const opp = PLAYERS[state.holiday && !state.duelMode ? state.winterCpuId : state.cpuId] ?? PLAYERS[0];

    // 1. Broadcast Scoreboard (top-left)
    const sbX = 18;
    const sbY = 18;
    const sbW = isPro ? 222 : 204;
    const sbH = 68;
    ctx.save();
    ctx.fillStyle = 'rgba(28, 13, 18, 0.86)';
    ctx.strokeStyle = isPro ? 'rgba(247, 203, 103, 0.72)' : 'rgba(247, 203, 103, 0.34)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.roundRect(sbX, sbY, sbW, sbH, 14);
    ctx.fill();
    ctx.stroke();

    const oppScore = state.advantage === -1 ? 'AD' : state.advantage <= -2 ? 'WIN' : '40';
    const heroScore = state.advantage === 1 ? 'AD' : state.advantage >= 2 ? 'WIN' : '40';

    const drawScoreRow = (
      y: number,
      name: string,
      score: string,
      serving: boolean,
      highlight: boolean,
      showProBadge = false
    ): void => {
      if (serving) {
        ctx.fillStyle = '#f7cb67';
        ctx.beginPath();
        ctx.arc(sbX + 16, y, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.font = '700 13px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = highlight ? '#fffaf4' : 'rgba(246, 232, 222, 0.84)';
      ctx.fillText(name, sbX + 28, y);

      if (showProBadge) {
        const nameW = ctx.measureText(name).width;
        const bx = sbX + 34 + nameW;
        const by = y - 8;
        ctx.fillStyle = 'rgba(217, 38, 56, 0.35)';
        ctx.strokeStyle = 'rgba(247, 203, 103, 0.85)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(bx, by, 34, 16, 8);
        ctx.fill();
        ctx.stroke();
        ctx.font = '900 9.5px system-ui, -apple-system, sans-serif';
        ctx.fillStyle = '#ffe394';
        ctx.textAlign = 'center';
        ctx.fillText('PRO', bx + 17, y + 0.5);
      }

      ctx.font = '900 16px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'right';
      ctx.fillStyle = score === 'AD' || score === 'WIN' ? '#f7cb67' : '#fffaf4';
      ctx.fillText(score, sbX + sbW - 14, y);
    };

    drawScoreRow(sbY + 22, opp.name, oppScore, !state.serveByPlayer, state.advantage < 0, false);
    ctx.strokeStyle = 'rgba(247, 203, 103, 0.16)';
    ctx.beginPath();
    ctx.moveTo(sbX + 12, sbY + 35);
    ctx.lineTo(sbX + sbW - 12, sbY + 35);
    ctx.stroke();
    drawScoreRow(sbY + 49, hero.name, heroScore, state.serveByPlayer, state.advantage > 0, isPro);
    ctx.restore();

    // 2. Rally Counter Pill (bottom-left)
    if (state.rally > 0) {
      ctx.save();
      ctx.fillStyle = 'rgba(28, 13, 18, 0.84)';
      ctx.strokeStyle = 'rgba(247, 203, 103, 0.36)';
      ctx.beginPath();
      ctx.roundRect(18, h - 54, 92, 34, 17);
      ctx.fill();
      ctx.stroke();
      ctx.font = '800 13px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = '#f7cb67';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${state.rally} 回击`, 64, h - 37);
      ctx.restore();
    }

    // 3. Charge Meter & Timing Bar below near baseline
    const hudY = Math.min(h - 38, nearY + 52);
    if (state.charging || state.chargeLevel > 0.02) {
      const barW = Math.min(240, w * 0.45);
      const barH = 8;
      const bx = (w - barW) * 0.5;
      const by = hudY - 26;
      ctx.save();
      ctx.fillStyle = 'rgba(24, 12, 16, 0.8)';
      ctx.beginPath();
      ctx.roundRect(bx, by, barW, barH, 4);
      ctx.fill();

      // Sweet zone indicator highlight on bar
      ctx.fillStyle = 'rgba(247, 203, 103, 0.28)';
      ctx.fillRect(bx + barW * 0.45, by, barW * 0.42, barH);

      const isOutRisk = Boolean(state.aimPlan?.call.out);
      const fillCol = isOutRisk ? '#ff5d54' : state.chargeLevel > 0.88 ? '#ffe27a' : '#e63946';
      ctx.fillStyle = fillCol;
      ctx.beginPath();
      ctx.roundRect(bx, by, barW * clamp(state.chargeLevel), barH, 4);
      ctx.fill();
      ctx.restore();
    }

    // 4. Live Interactive Tutorial Pill or Shot Feedback Toast
    if (state.phase === 'point') {
      this.drawBottomPill(
        ctx,
        w * 0.5,
        hudY,
        state.lastWon ? `得分 · ${state.pointReason}` : `失分 · ${state.pointReason}`,
        state.lastWon ? '#f7cb67' : '#ff8c94'
      );
    } else if (state.duelMode && state.phase === 'await') {
      this.drawBottomPill(
        ctx,
        w * 0.5,
        hudY,
        state.rally === 0 ? '等待好友发球…' : '等待好友回击…',
        '#f7cb67'
      );
    } else if (state.shotToastAge > 0 && state.shotToast) {
      this.drawBottomPill(ctx, w * 0.5, hudY, state.shotToast, '#fff8ee');
    } else if (state.tutorialActive && !state.tutorialDismissed && state.phase === 'receive') {
      const b = state.ball;
      const foot = evaluateFootwork(state.playerX, state.nextEndX, state.racketId, state.heroId);
      const step = !foot.ready ? 0 : !state.charging ? 1 : 2;
      const labels = ['横拖站位', '按住蓄力', '落地松手上滑'];
      const pillW = 286;
      const px = w * 0.5 - pillW * 0.5;
      const py = hudY - 17;
      ctx.save();
      ctx.fillStyle = 'rgba(28, 13, 18, 0.88)';
      ctx.strokeStyle = 'rgba(247, 203, 103, 0.34)';
      ctx.beginPath();
      ctx.roundRect(px, py, pillW, 34, 17);
      ctx.fill();
      ctx.stroke();

      const segW = pillW / 3;
      labels.forEach((lbl, i) => {
        const sx = px + segW * i;
        if (i === step) {
          ctx.fillStyle = '#d92638';
          ctx.beginPath();
          ctx.roundRect(sx + 3, py + 3, segW - 6, 28, 14);
          ctx.fill();
        }
        ctx.font = '700 12px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = i === step ? '#fffaf5' : 'rgba(246, 232, 222, 0.74)';
        ctx.fillText(lbl, sx + segW * 0.5, py + 17.5);
      });
      ctx.restore();

      if (b && !foot.ready) {
        const hint = b.endX > state.playerX ? '向右拖拽到正手位 →' : '← 向左拖拽到反手位';
        this.drawBottomPill(ctx, w * 0.5, hudY + 38, hint, '#fff8ee');
      }
    }
  }

  private drawBottomPill(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    text: string,
    textColor: string
  ): void {
    ctx.save();
    ctx.font = '700 13px system-ui, -apple-system, sans-serif';
    const tw = ctx.measureText(text).width;
    const pw = Math.max(120, tw + 34);
    ctx.fillStyle = 'rgba(28, 13, 18, 0.88)';
    ctx.strokeStyle = 'rgba(247, 203, 103, 0.34)';
    ctx.beginPath();
    ctx.roundRect(cx - pw * 0.5, cy - 17, pw, 34, 17);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = textColor;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, cx, cy + 0.5);
    ctx.restore();
  }
}
