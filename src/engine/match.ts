import {
  COURT_LIMIT_X,
  PLAYERS,
  RACKETS,
  SURFACES,
  getComboTier,
  isWinterEventWindow,
} from '../data';
import { CourtAudio } from './audio';
import { MonetizationManager } from './monetization';
import {
  DuelChannel,
  type DuelPacket,
  type DuelTransportState,
  encodeChallengeCode,
} from './multiplayer';
import {
  clamp,
  evaluateFootwork,
  evaluateStroke,
  judgeLineCall,
  lerp,
  sampleBallPosition,
  seededRandom,
} from './physics';
import type { BallState, CareerStats, ChallengeReport, MatchState, ShotPlan } from '../types';

const STATS_KEY = 'deuce-club.career.v1';
const PREFS_KEY = 'deuce-club.prefs.v1';

interface GesturePointer {
  id: number;
  startX: number;
  startY: number;
  currX: number;
  currY: number;
  startTime: number;
  lastTime: number;
  upwardSpeed: number;
  swiping: boolean;
  planted: boolean;
}

export class MatchEngine {
  public readonly state: MatchState;
  public readonly stats: CareerStats;
  public readonly audio = new CourtAudio();
  public readonly monetization = new MonetizationManager();
  public duel: DuelChannel | null = null;
  public duelTransport: DuelTransportState = 'connecting';
  public duelRematchLocal = false;
  public duelRematchPeer = false;

  private pointer: GesturePointer | null = null;
  private keys = { left: false, right: false, charge: false, chargeStart: 0 };
  private stepAudioCooldown = 0;
  private lateHangAge = 0;
  private lastShotTargetX: number | null = null;
  private repeatAimCount = 0;
  private lastIncomingAttack = false;
  private cpuDelayRemaining = 0;
  private cpuFatigue = 0;
  private duelJoinTimer: number | null = null;
  private pendingDuelShot: DuelPacket | null = null;
  private onStateEvent?: (ev: 'scene' | 'duel_ready' | 'duel_status' | 'duel_end' | 'toast', msg?: string) => void;

  constructor(
    onStateEvent?: (ev: 'scene' | 'duel_ready' | 'duel_status' | 'duel_end' | 'toast', msg?: string) => void
  ) {
    this.onStateEvent = onStateEvent;
    this.stats = this.loadStats();
    const prefs = this.loadPrefs();
    const inChristmas = isWinterEventWindow();

    if (!this.monetization.isRacketUnlocked(prefs.racketId)) {
      prefs.racketId = 0;
    }

    this.state = {
      scene: 'menu',
      phase: 'toss',
      clock: 0,
      paused: false,
      holiday: inChristmas,
      heroId: prefs.heroId,
      cpuId: prefs.cpuId,
      winterCpuId: 6,
      racketId: prefs.racketId,
      surfaceId: inChristmas ? 3 : prefs.surfaceId,

      advantage: 0,
      pointsPlayed: 0,
      pointsWon: 0,
      savedMatchPoints: 0,
      rally: 0,
      bestRally: 0,
      topSpeed: 0,
      perfectCount: 0,
      combo: 0,
      peakCombo: 0,
      lastWon: true,
      pointReason: '',
      difficulty: 0.52,
      seed: 0,
      serveIndex: 0,

      playerX: 0,
      playerTargetX: 0,
      playerVelX: 0,
      opponentX: 0,
      opponentTargetX: 0,
      opponentVelX: 0,
      opponentSide: 1,
      opponentSwingAt: -10,
      opponentServedAt: -10,
      playerSwingAt: -10,
      playerServedAt: -10,
      playerSwingSide: 1,
      playerSwingSweet: false,

      ball: null,
      tossAge: 0,
      pointAge: 0,
      nextBounceX: 0,
      nextBounceZ: 0.72,
      nextEndX: 0,
      serveByPlayer: false,

      charging: false,
      chargeLevel: 0,
      chargeStartClock: 0,
      aimPlan: null,
      queuedSwing: null,

      hitStop: 0,
      shake: 0,
      flash: 0,
      calloutText: '',
      calloutSub: '',
      calloutTier: null,
      calloutAge: 9,
      shotToast: '',
      shotToastAge: 0,
      lastLineCall: null,
      replayAge: 9,
      particles: [],
      trail: [],

      tutorialActive: this.stats.wins + this.stats.losses === 0,
      tutorialDismissed: false,
      rival: null,
      sameServe: true,
      duelMode: false,
      duelCode: '',
      duelHost: false,
      duelWaitingPeer: false,
    };

    this.audio.musicEnabled = prefs.music;
    this.audio.sfxEnabled = prefs.sfx;
  }

  public savePrefs(): void {
    try {
      localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({
          heroId: this.state.heroId,
          cpuId: this.state.cpuId,
          racketId: this.state.racketId,
          surfaceId: this.state.surfaceId,
          music: this.audio.musicEnabled,
          sfx: this.audio.sfxEnabled,
        })
      );
    } catch {
      // ignore storage errors
    }
  }

  private loadPrefs() {
    const fallback = { heroId: 5, cpuId: 0, racketId: 0, surfaceId: 3, music: true, sfx: true };
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      if (!raw) return fallback;
      const p = JSON.parse(raw);
      return {
        heroId: clamp(Number(p.heroId ?? 5), 0, 5),
        cpuId: clamp(Number(p.cpuId ?? 0), 0, 5),
        racketId: clamp(Number(p.racketId ?? 0), 0, 2),
        surfaceId: clamp(Number(p.surfaceId ?? 3), 0, 3),
        music: p.music !== false,
        sfx: p.sfx !== false,
      };
    } catch {
      return fallback;
    }
  }

  private loadStats(): CareerStats {
    const fallback: CareerStats = {
      wins: 0,
      losses: 0,
      bestRally: 0,
      bestStreak: 0,
      currentStreak: 0,
      topSpeed: 0,
      totalPerfects: 0,
    };
    try {
      const raw = localStorage.getItem(STATS_KEY);
      if (!raw) return fallback;
      return { ...fallback, ...JSON.parse(raw) };
    } catch {
      return fallback;
    }
  }

  private saveStats(): void {
    try {
      localStorage.setItem(STATS_KEY, JSON.stringify(this.stats));
    } catch {
      // ignore
    }
  }

  public getActiveOpponentId(): number {
    if (this.state.duelMode) return this.state.cpuId;
    return this.state.holiday ? this.state.winterCpuId : this.state.cpuId;
  }

  public startSoloMatch(holiday = this.state.holiday): void {
    this.closeDuel();
    const s = this.state;
    s.holiday = holiday;
    if (holiday) {
      s.surfaceId = 3; // Waterfront Harbor Snow Night!
    }
    const rival = s.rival;
    s.seed =
      rival && s.sameServe ? rival.seed : Math.floor(Math.random() * 1_000_000_000);
    s.difficulty = rival
      ? rival.difficulty
      : clamp(0.40 + this.stats.currentStreak * 0.06 - (this.stats.losses > 0 && this.stats.currentStreak === 0 ? Math.min(0.12, this.stats.losses * 0.05) : 0), 0.28, 0.84);
    this.resetMatchState();
    this.beginPoint();
    this.audio.unlock();
    this.audio.setMusicState(true, s.holiday);
    this.onStateEvent?.('scene');
  }

  public openDuelRoom(code: string, isHost: boolean): void {
    this.closeDuel();
    const s = this.state;
    s.duelMode = true;
    s.duelCode = code;
    s.duelHost = isHost;
    s.duelWaitingPeer = true;
    this.duelTransport = 'connecting';
    this.duelRematchLocal = false;
    this.duelRematchPeer = false;
    this.pendingDuelShot = null;

    this.duel = new DuelChannel(
      code,
      (pkt) => this.handleDuelPacket(pkt),
      (status) => {
        this.duelTransport = status;
        // Once cloud WebSocket finishes opening, guest immediately fires a fresh join ping!
        if (status === 'cloud' && !isHost && this.state.duelWaitingPeer) {
          this.sendJoinPing();
        }
        this.onStateEvent?.('duel_status');
      }
    );

    if (!isHost) {
      this.sendJoinPing();
      // Keep retrying join every 1.4s until host acknowledges ready (handles clock skew & slow mobile networks)
      let attempts = 0;
      this.duelJoinTimer = window.setInterval(() => {
        attempts++;
        if (!this.state.duelMode || !this.state.duelWaitingPeer) {
          this.stopDuelJoinTimer();
          return;
        }
        if (attempts > 35) {
          this.stopDuelJoinTimer();
          this.onStateEvent?.('toast', '连接超时，请确认房主仍在房间内且房号正确');
          return;
        }
        this.sendJoinPing();
      }, 1400);
    }
  }

  private sendJoinPing(): void {
    const s = this.state;
    this.duel?.send({
      kind: 'join',
      heroId: s.heroId,
      racketId: s.racketId,
    });
  }

  private stopDuelJoinTimer(): void {
    if (this.duelJoinTimer !== null) {
      clearInterval(this.duelJoinTimer);
      this.duelJoinTimer = null;
    }
  }

  public closeDuel(): void {
    this.stopDuelJoinTimer();
    this.pendingDuelShot = null;
    if (this.duel) {
      this.duel.send({ kind: 'leave' });
      this.duel.close();
      this.duel = null;
    }
    this.state.duelMode = false;
    this.state.duelCode = '';
    this.state.duelWaitingPeer = false;
  }

  public requestDuelRematch(): void {
    if (!this.duel) return;
    this.duelRematchLocal = true;
    this.duel.send({ kind: 'rematch' });
    this.checkDuelRematch();
  }

  private checkDuelRematch(): void {
    if (this.duelRematchLocal && this.duelRematchPeer) {
      this.duelRematchLocal = false;
      this.duelRematchPeer = false;
      this.pendingDuelShot = null;
      this.resetMatchState();
      this.beginPoint();
      this.onStateEvent?.('scene');
    }
  }

  private applyIncomingDuelShot(pkt: DuelPacket): void {
    const s = this.state;
    const startX = -(pkt.startX ?? 0);
    const bounceX = -(pkt.bounceX ?? 0);
    const bounceZ = clamp(1 - (pkt.bounceZ ?? 0.2), 0.48, 0.96);
    const endX = -(pkt.endX ?? bounceX);
    const spin = -(pkt.spin ?? 0);
    const isServe = (pkt.rally ?? 0) === 0;
    if (typeof pkt.rally === 'number' && pkt.rally > s.rally) {
      s.rally = pkt.rally;
    }
    s.opponentX = clamp(startX, -COURT_LIMIT_X, COURT_LIMIT_X);
    s.opponentTargetX = s.opponentX;
    this.launchIncomingBall({
      startX,
      bounceX,
      bounceZ,
      endX,
      spin,
      arc: pkt.arc ?? 1.2,
      duration: clamp(pkt.duration ?? 1.05, 0.72, 1.45),
      speedKmh: pkt.speedKmh ?? 138,
      isServe,
      sweetShot: Boolean(pkt.sweet),
      tierIndex: pkt.tierIndex ?? 0,
    });
    s.opponentSwingAt = s.clock;
    if (isServe) s.opponentServedAt = s.clock;
    s.opponentSide = startX >= s.opponentX ? 1 : -1;
    this.audio.play(isServe ? 'serve' : 'hit', s.surfaceId);
  }

  private handleDuelPacket(pkt: DuelPacket): void {
    const s = this.state;
    if (pkt.kind === 'join' && s.duelHost) {
      // Reply ready even if host already started point 0 (handles guest's retry ping or delayed receipt!)
      if (s.duelWaitingPeer) {
        s.cpuId = pkt.heroId ?? 0;
        s.duelWaitingPeer = false;
        s.seed = Math.floor(Math.random() * 1_000_000_000);
        this.duel?.send({
          kind: 'ready',
          heroId: s.heroId,
          surfaceId: s.surfaceId,
          holiday: s.holiday,
          seed: s.seed,
        });
        this.resetMatchState();
        this.beginPoint();
        this.monetization.claimDuelConnectBonus();
        this.audio.setMusicState(true, s.holiday);
        this.onStateEvent?.('duel_ready');
      } else if (s.scene === 'game' && s.pointsPlayed === 0 && s.rally === 0) {
        this.duel?.send({
          kind: 'ready',
          heroId: s.heroId,
          surfaceId: s.surfaceId,
          holiday: s.holiday,
          seed: s.seed,
        });
      }
    } else if (pkt.kind === 'ready' && !s.duelHost && s.duelWaitingPeer) {
      this.stopDuelJoinTimer();
      s.cpuId = pkt.heroId ?? 5;
      s.surfaceId = pkt.surfaceId ?? 3;
      s.holiday = Boolean(pkt.holiday);
      s.seed = pkt.seed ?? 42;
      s.duelWaitingPeer = false;
      this.resetMatchState();
      this.beginPoint();
      this.monetization.claimDuelConnectBonus();
      this.audio.setMusicState(true, s.holiday);
      this.onStateEvent?.('duel_ready');
    } else if (pkt.kind === 'shot' && s.scene === 'game') {
      const pktPt = pkt.point ?? s.pointsPlayed;
      // Ignore stale shots from an already-finished point
      if (pktPt < s.pointsPlayed) return;
      // If our client is still finishing the previous point celebration, buffer this shot so it launches cleanly right after!
      if (s.phase === 'point' || pktPt > s.pointsPlayed) {
        this.pendingDuelShot = pkt;
        return;
      }
      this.applyIncomingDuelShot(pkt);
    } else if (pkt.kind === 'lost' && s.scene === 'game') {
      const pktPt = pkt.point ?? s.pointsPlayed;
      if (pktPt !== s.pointsPlayed || s.phase === 'point') return;
      this.awardPoint(true, pkt.why || '对手失误');
    } else if (pkt.kind === 'rematch') {
      this.duelRematchPeer = true;
      this.checkDuelRematch();
    } else if (pkt.kind === 'leave') {
      this.onStateEvent?.('toast', '对手已离开房间');
      this.stopDuelJoinTimer();
      if (this.duel) {
        this.duel.close();
        this.duel = null;
      }
      s.duelMode = false;
      s.duelCode = '';
      s.duelWaitingPeer = false;
      this.returnToMenu();
    }
  }

  public returnToMenu(): void {
    this.state.scene = 'menu';
    this.state.paused = false;
    this.state.ball = null;
    this.clearGesture();
    this.audio.setMusicState(false, this.state.holiday);
    this.onStateEvent?.('scene');
  }

  public setPaused(p: boolean): void {
    if (this.state.scene !== 'game' || this.state.duelMode) return;
    this.state.paused = p;
    this.clearGesture();
    this.audio.setMusicState(!p, this.state.holiday);
  }

  public buildChallengeReport(): ChallengeReport {
    const s = this.state;
    return {
      heroId: s.heroId,
      cpuId: this.getActiveOpponentId(),
      racketId: s.racketId,
      surfaceId: s.surfaceId,
      holiday: s.holiday,
      wonPts: s.pointsWon,
      lostPts: s.pointsPlayed - s.pointsWon,
      topSpeed: s.topSpeed,
      bestRally: s.bestRally,
      perfects: s.perfectCount,
      peakCombo: s.peakCombo,
      seed: s.seed,
      difficulty: s.difficulty,
    };
  }

  public getShareUrl(): string {
    const code = encodeChallengeCode(this.buildChallengeReport());
    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.set('pk', code);
    return url.toString();
  }

  private resetMatchState(): void {
    const s = this.state;
    s.scene = 'game';
    s.paused = false;
    s.advantage = 0;
    s.pointsPlayed = 0;
    s.pointsWon = 0;
    s.savedMatchPoints = 0;
    s.rally = 0;
    s.bestRally = 0;
    s.topSpeed = 0;
    s.perfectCount = 0;
    s.combo = 0;
    s.peakCombo = 0;
    s.serveIndex = 0;
    s.playerX = 0;
    s.playerTargetX = 0;
    s.playerVelX = 0;
    s.opponentX = 0;
    s.opponentTargetX = 0;
    s.opponentVelX = 0;
    s.hitStop = 0;
    s.shake = 0;
    s.flash = 0;
    s.particles = [];
    s.trail = [];
    s.calloutAge = 9;
    s.shotToastAge = 0;
    s.replayAge = 9;
    s.lastLineCall = null;
    this.clearGesture();
  }

  private beginPoint(): void {
    const s = this.state;
    s.rally = 0;
    s.combo = 0;
    s.ball = null;
    s.trail = [];
    s.aimPlan = null;
    s.queuedSwing = null;
    s.charging = false;
    s.chargeLevel = 0;
    this.pointer = null;
    this.lateHangAge = 0;
    this.lastShotTargetX = null;
    this.repeatAimCount = 0;
    this.lastIncomingAttack = false;
    this.cpuDelayRemaining = 0;
    this.cpuFatigue = 0;

    // Alternate service box side every point (deuce court -> ad court)
    const boxSign = s.pointsPlayed % 2 === 0 ? 1 : -1;
    s.opponentX = -boxSign * 0.42;
    s.opponentTargetX = s.opponentX;
    s.playerX = boxSign * 0.36;
    s.playerTargetX = s.playerX;

    if (s.duelMode) {
      const hostServes = s.pointsPlayed % 2 === 0;
      s.serveByPlayer = s.duelHost ? hostServes : !hostServes;
      if (this.pendingDuelShot && (this.pendingDuelShot.point ?? s.pointsPlayed) === s.pointsPlayed && !s.serveByPlayer) {
        const queued = this.pendingDuelShot;
        this.pendingDuelShot = null;
        this.applyIncomingDuelShot(queued);
      } else if (s.serveByPlayer) {
        s.phase = 'toss';
        s.tossAge = 0;
      } else {
        s.phase = 'await';
        s.tossAge = 0;
      }
    } else {
      // In solo mode, opponent serves smoothly into the player's return window (keeps every rally instant & thrilling!)
      s.serveByPlayer = false;
      s.phase = 'toss';
      s.tossAge = 0;
    }
  }

  private launchCpuServe(): void {
    const s = this.state;
    const r1 = seededRandom(s.seed, s.serveIndex * 3 + 1);
    const r2 = seededRandom(s.seed, s.serveIndex * 3 + 2);
    const r3 = seededRandom(s.seed, s.serveIndex * 3 + 3);
    s.serveIndex++;

    const boxSign = s.pointsPlayed % 2 === 0 ? 1 : -1;
    const startX = -boxSign * 0.36;
    const bounceX = boxSign * lerp(0.18, s.pointsPlayed === 0 ? 0.56 : 0.76, r1);
    const bounceZ = lerp(0.66, 0.76, r2);
    const endX = clamp(bounceX + (bounceX - startX) * 0.3, -0.98, 0.98);
    const surface = SURFACES[s.surfaceId] ?? SURFACES[3];
    const speedKmh = Math.round(lerp(136, 178, r3 * 0.6 + s.difficulty * 0.4));
    // Readable serve pacing: slightly more generous on first warmup point, brisker as difficulty climbs
    const baseDur = lerp(1.44, 1.12, s.difficulty) + (s.tutorialActive ? 0.14 : 0);
    const duration = clamp(baseDur * (0.94 + surface.bounceSpeed * 0.06), 1.02, 1.56);

    s.opponentX = startX;
    s.opponentSwingAt = s.clock;
    s.opponentServedAt = s.clock;
    s.opponentSide = 1;
    this.lastIncomingAttack = false;
    this.audio.play('serve', s.surfaceId);

    this.launchIncomingBall({
      startX,
      bounceX,
      bounceZ,
      endX,
      spin: (r3 - 0.5) * 0.14,
      arc: 0.74,
      duration,
      speedKmh,
      isServe: true,
      sweetShot: false,
      tierIndex: 0,
    });
  }

  private launchDuelAutoServe(): void {
    const s = this.state;
    const boxSign = s.pointsPlayed % 2 === 0 ? 1 : -1;
    const startX = boxSign * 0.38;
    const bounceX = -boxSign * (0.28 + Math.random() * 0.42);
    const bounceZ = 0.24 + Math.random() * 0.12;
    const endX = clamp(bounceX + (bounceX - startX) * 0.3, -0.96, 0.96);
    const duration = 1.02;
    const speedKmh = 158;

    s.playerX = startX;
    s.playerSwingAt = s.clock;
    s.playerServedAt = s.clock;
    s.playerSwingSide = 1;
    s.playerSwingSweet = false;
    this.audio.play('serve', s.surfaceId);

    s.ball = {
      incoming: false,
      isServe: true,
      startX,
      startH: 2.35,
      bounceX,
      bounceZ,
      endX,
      endH: 0.95,
      spin: 0.06 * -boxSign,
      arc: 0.72,
      bounceU: 0.64,
      u: 0,
      duration,
      bounced: false,
      netFault: false,
      speedKmh,
      sweetShot: false,
      tierIndex: 0,
    };
    s.phase = 'flight';
    this.duel?.send({
      kind: 'shot',
      point: s.pointsPlayed,
      rally: 0,
      startX,
      bounceX,
      bounceZ,
      endX,
      spin: s.ball.spin,
      arc: s.ball.arc,
      duration: 1.24,
      speedKmh,
    });
  }

  private launchIncomingBall(cfg: {
    startX: number;
    bounceX: number;
    bounceZ: number;
    endX: number;
    spin: number;
    arc: number;
    duration: number;
    speedKmh: number;
    isServe: boolean;
    sweetShot: boolean;
    tierIndex: number;
  }): void {
    const s = this.state;
    const surface = SURFACES[s.surfaceId] ?? SURFACES[3];
    const bounceU = clamp(0.6 + (cfg.bounceZ - 0.6) * 0.35, 0.52, 0.74);

    s.ball = {
      incoming: true,
      isServe: cfg.isServe,
      startX: cfg.startX,
      startH: cfg.isServe ? 2.35 : 1.05,
      bounceX: cfg.bounceX,
      bounceZ: cfg.bounceZ,
      endX: cfg.endX,
      endH: clamp(0.88 * surface.bounceHeight, 0.65, 1.3),
      spin: cfg.spin,
      arc: cfg.arc,
      bounceU,
      u: 0,
      duration: cfg.duration,
      bounced: false,
      netFault: false,
      speedKmh: cfg.speedKmh,
      sweetShot: cfg.sweetShot,
      tierIndex: cfg.tierIndex,
    };
    s.nextBounceX = cfg.bounceX;
    s.nextBounceZ = cfg.bounceZ;
    s.nextEndX = cfg.endX;
    s.phase = 'receive';
    this.lateHangAge = 0;
    // If player was already holding down before the ball left opponent's racket, reset charge start cleanly
    if (this.pointer) {
      s.chargeStartClock = s.clock;
      s.charging = true;
    }
  }

  /**
   * Map screen X smoothly onto the near baseline with calmer sensitivity (~1.3x wider travel)
   * and gentle magnetic settling inside the active forehand/backhand sweet-spot rings so
   * players don't twitch-overshoot past their stance.
   */
  private screenXToCourtX(x: number, viewportW: number): number {
    const isPortrait = window.innerHeight > viewportW * 1.05;
    const nearHalfW = Math.min(viewportW * (isPortrait ? 0.45 : 0.375), 510);
    // 1.32x gentler lateral gain prevents twitchy overshooting on both mouse and touch
    const raw = clamp((x - viewportW * 0.5) / Math.max(155, nearHalfW * 1.32), -COURT_LIMIT_X, COURT_LIMIT_X);
    const s = this.state;
    if (s.phase === 'receive' && s.ball) {
      const foot = evaluateFootwork(raw, s.nextEndX, s.racketId, s.heroId);
      const dFH = Math.abs(raw - foot.forehandX);
      const dBH = Math.abs(raw - foot.backhandX);
      const snapRadius = 0.14;
      if (dFH < snapRadius && dFH <= dBH) {
        return lerp(raw, foot.forehandX, 0.48 * (1 - dFH / snapRadius));
      }
      if (dBH < snapRadius) {
        return lerp(raw, foot.backhandX, 0.48 * (1 - dBH / snapRadius));
      }
    }
    return raw;
  }

  /** Compute shot aim & depth from drag/swipe vector */
  private computeAimPlan(dx: number, dy: number, upwardSpeed: number, viewportW: number): ShotPlan {
    const s = this.state;
    const racket = RACKETS[s.racketId] ?? RACKETS[0];
    // Wide enough lateral gain so normal swipes easily aim anywhere inside court, while big sweeps paint the line or go wide
    const latRange = Math.max(105, Math.min(250, viewportW * 0.22)) / racket.angleBonus;
    const rawNorm = Math.max(0, Math.abs(dx) - 8) / latRange;
    // Soft knee between 0.86..1.32 makes painting the singles sideline feel rewarding instead of accidentally sailing out
    const shaped =
      rawNorm < 0.86
        ? rawNorm
        : rawNorm < 1.32
          ? 0.86 + (rawNorm - 0.86) * 0.26
          : 0.98 + (rawNorm - 1.32) * 0.65;
    const targetX = Math.sign(dx) * Math.min(1.22, shaped);

    // Smooth power curve: full hold + normal swipe lands deep IN (~0.88-0.96); only extreme violent over-flick goes long!
    const holdPower = s.charging ? 0.30 + 0.50 * clamp((s.clock - s.chargeStartClock) / 0.62) : 0.30;
    const swipeBoost = Math.min(0.14, dy / 920) + Math.max(0, dy - 260) * 0.00095;
    const flickPower = 0.32 + Math.min(0.46, dy * 0.0038) * clamp((upwardSpeed - 120) / 1100);
    const power = clamp(Math.max(holdPower, flickPower) + swipeBoost, 0.28, 1.04);

    // Target depth z (0 = far baseline, 0.34 = short midcourt); only power > 0.985 pushes past far baseline
    const targetZ = 0.34 - 0.315 * Math.min(0.985, power) - Math.max(0, power - 0.985) * 1.15;
    const call = judgeLineCall(targetX, targetZ, false);
    const b = s.ball;
    const timingOffset = b ? (b.u - 0.92) * b.duration + this.lateHangAge : 0;

    return {
      power,
      targetX,
      targetZ,
      call,
      releaseU: b ? b.u : 0,
      timingOffset,
    };
  }

  // === POINTER CONTROLS (Touch & Mouse) ===
  public onPointerDown(id: number, x: number, y: number, viewportW: number, timeMs: number): void {
    const s = this.state;
    this.audio.unlock();
    if (s.scene !== 'game' || s.paused || s.phase === 'point' || s.phase === 'await') return;
    if (this.pointer || s.queuedSwing) return;

    const foot = evaluateFootwork(s.playerX, s.nextEndX, s.racketId, s.heroId);
    // Keep stance anchored if already near hitting range so pressing down to charge never jerks feet away!
    const planted = s.phase === 'receive' && (foot.ready || foot.stretch) && (s.ball?.u ?? 0) > 0.22;
    if (!planted) {
      const target = this.screenXToCourtX(x, viewportW);
      // Blend smoothly on initial tap instead of snapping violently across court
      s.playerTargetX = lerp(s.playerX, target, 0.72);
    }

    this.pointer = {
      id,
      startX: x,
      startY: y,
      currX: x,
      currY: y,
      startTime: timeMs,
      lastTime: timeMs,
      upwardSpeed: 0,
      swiping: false,
      planted,
    };
    s.charging = s.phase === 'receive';
    s.chargeStartClock = s.clock;
    s.chargeLevel = s.charging ? 0.08 : 0;
  }

  public onPointerMove(id: number, x: number, y: number, viewportW: number, timeMs: number): void {
    const s = this.state;
    const ptr = this.pointer;
    if (!ptr || ptr.id !== id || s.paused) return;

    const dtMs = Math.max(8, timeMs - ptr.lastTime);
    const stepDx = x - ptr.currX;
    const stepDy = y - ptr.currY;
    const dyUp = ptr.startY - y;

    if (!ptr.swiping) {
      // Transition cleanly into upward shot swipe once user lifts finger/mouse by >= 14px during receive!
      if (dyUp >= 14 && s.phase === 'receive') {
        ptr.swiping = true;
      } else {
        if (ptr.planted && Math.abs(x - ptr.startX) > 20) {
          ptr.planted = false;
        }
        if (!ptr.planted) {
          // CRITICAL: Only shift horizontal footwork & update anchor when moving predominantly sideways or downward!
          // NEVER reset startY when moving upward, or smooth 60/120Hz human swipes get swallowed frame-by-frame!
          const mostlyHorizontal = Math.abs(stepDx) > Math.max(2.0, Math.abs(stepDy) * 1.5);
          const movingDown = y >= ptr.startY;
          if (mostlyHorizontal || movingDown || s.phase !== 'receive') {
            ptr.startX = x;
            if (movingDown || s.phase !== 'receive') {
              ptr.startY = y;
            }
            // Apply damped relative steering so fine micro-adjustments feel calm & controllable
            const isPortrait = window.innerHeight > viewportW * 1.05;
            const dragSpan = Math.max(180, Math.min(viewportW * (isPortrait ? 0.45 : 0.375), 510) * 1.38);
            const relTarget = clamp(s.playerTargetX + stepDx / dragSpan, -COURT_LIMIT_X, COURT_LIMIT_X);
            const absTarget = this.screenXToCourtX(x, viewportW);
            s.playerTargetX = lerp(relTarget, absTarget, 0.25);
          }
        }
      }
    }

    if (ptr.swiping && ptr.currY > y) {
      ptr.upwardSpeed = Math.max(ptr.upwardSpeed, ((ptr.currY - y) * 1000) / dtMs);
    }
    ptr.currX = x;
    ptr.currY = y;
    ptr.lastTime = timeMs;

    if (ptr.swiping) {
      s.aimPlan = this.computeAimPlan(x - ptr.startX, Math.max(0, dyUp), ptr.upwardSpeed, viewportW);
    }
  }

  public onPointerUp(id: number, x: number, y: number, viewportW: number): void {
    const s = this.state;
    const ptr = this.pointer;
    if (!ptr || ptr.id !== id) return;

    const dx = x - ptr.startX;
    const dy = Math.max(0, ptr.startY - y);
    const wasSwiping = ptr.swiping || dy >= 20;
    const speed = ptr.upwardSpeed;
    this.pointer = null;
    s.charging = false;
    s.chargeLevel = 0;

    if (!wasSwiping || dy < 20) {
      if (ptr.swiping) {
        this.showShotToast('上滑幅度稍小，再往前推一点');
      }
      s.aimPlan = null;
      return;
    }

    const b = s.ball;
    if (s.phase !== 'receive' || !b) {
      s.aimPlan = null;
      return;
    }

    // Allow swiping cleanly right around the bounce (or slightly before bounce) without false early faults
    const earlyGate = Math.max(0.26, b.bounceU - 0.24);
    if (b.u < earlyGate) {
      s.aimPlan = null;
      s.playerSwingAt = s.clock;
      this.audio.play('swing', s.surfaceId);
      this.showShotToast('挥拍太早！等球落向本方场地时再上滑');
      return;
    }

    const plan = this.computeAimPlan(dx, dy, speed, viewportW);
    s.queuedSwing = plan;
    s.aimPlan = null;
    const foot = evaluateFootwork(s.playerX, b.endX, s.racketId, s.heroId);
    if (b.u >= 0.88 && !foot.tooFar) {
      this.executePlayerContact(plan);
    }
  }

  public clearGesture(): void {
    this.pointer = null;
    this.state.charging = false;
    this.state.chargeLevel = 0;
    this.state.aimPlan = null;
    this.keys.left = false;
    this.keys.right = false;
    this.keys.charge = false;
  }

  // === BONUS KEYBOARD CONTROLS (Desktop ergonomics: A/D or Arrows + Space/W/Up) ===
  public onKeyDown(code: string): void {
    const s = this.state;
    if (s.scene !== 'game' || s.paused) return;
    this.audio.unlock();
    if (code === 'ArrowLeft' || code === 'KeyA') this.keys.left = true;
    if (code === 'ArrowRight' || code === 'KeyD') this.keys.right = true;
    if ((code === 'Space' || code === 'ArrowUp' || code === 'KeyW') && !this.keys.charge) {
      this.keys.charge = true;
      this.keys.chargeStart = s.clock;
      s.charging = true;
      s.chargeStartClock = s.clock;
    }
  }

  public onKeyUp(code: string): void {
    const s = this.state;
    if (code === 'ArrowLeft' || code === 'KeyA') this.keys.left = false;
    if (code === 'ArrowRight' || code === 'KeyD') this.keys.right = false;
    if ((code === 'Space' || code === 'ArrowUp' || code === 'KeyW') && this.keys.charge) {
      this.keys.charge = false;
      const held = s.clock - this.keys.chargeStart;
      s.charging = false;
      s.chargeLevel = 0;
      const b = s.ball;
      if (s.phase !== 'receive' || !b) return;
    if (b.u < Math.max(0.26, b.bounceU - 0.24)) {
      s.playerSwingAt = s.clock;
      this.audio.play('swing', s.surfaceId);
      this.showShotToast('挥拍太早！等球落向本方场地再释放');
      return;
    }
    const aimDir = (this.keys.right ? 1 : 0) - (this.keys.left ? 1 : 0);
    const racket = RACKETS[s.racketId] ?? RACKETS[0];
    const targetX = clamp(aimDir * 0.78 * racket.angleBonus, -0.95, 0.95);
    const power = clamp(0.38 + 0.54 * clamp(held / 0.58), 0.36, 0.94);
    const targetZ = 0.34 - 0.315 * power;
    const plan: ShotPlan = {
      power,
      targetX,
      targetZ,
      call: judgeLineCall(targetX, targetZ, false),
      releaseU: b.u,
      timingOffset: (b.u - 0.92) * b.duration + this.lateHangAge,
    };
    s.queuedSwing = plan;
    if (b.u >= 0.84) {
      this.executePlayerContact(plan);
    }
    }
  }

  private executePlayerContact(plan: ShotPlan): void {
    const s = this.state;
    const b = s.ball;
    if (!b || !b.incoming) return;

    const foot = evaluateFootwork(s.playerX, b.endX, s.racketId, s.heroId);
    s.queuedSwing = null;
    s.aimPlan = null;
    s.charging = false;
    s.chargeLevel = 0;

    if (foot.tooFar) {
      this.audio.play('swing', s.surfaceId);
      s.playerSwingAt = s.clock;
      s.playerSwingSide = foot.side;
      this.awardPoint(false, '离球太远，挥空未触球');
      return;
    }

    const res = evaluateStroke(plan, foot, s.heroId, s.racketId, s.surfaceId, b.endX);
    s.playerSwingAt = s.clock;
    s.playerSwingSide = foot.side;
    s.playerSwingSweet = res.isSweet;
    s.tutorialActive = false;

    // Net tape check
    if (res.clearance < 0) {
      s.ball = {
        incoming: false,
        isServe: false,
        startX: b.endX,
        startH: b.endH,
        bounceX: lerp(b.endX, plan.targetX, 0.5),
        bounceZ: 0.5,
        endX: lerp(b.endX, plan.targetX, 0.5),
        endH: 0.3,
        spin: 0,
        arc: 0.35,
        bounceU: 0.98,
        u: 0,
        duration: 0.42,
        bounced: false,
        netFault: true,
        speedKmh: res.speedKmh,
        sweetShot: false,
        tierIndex: 0,
      };
      s.phase = 'flight';
      this.audio.play('hit', s.surfaceId);
      return;
    }

    // Valid struck shot!
    s.rally++;
    s.bestRally = Math.max(s.bestRally, s.rally);
    s.topSpeed = Math.max(s.topSpeed, res.speedKmh);

    if (res.isSweet) {
      s.combo++;
      s.perfectCount++;
      s.peakCombo = Math.max(s.peakCombo, s.combo);
      const tier = getComboTier(s.combo);
      s.calloutTier = tier;
      s.calloutText = tier.label;
      s.calloutSub = `${res.speedKmh} km/h`;
      s.calloutAge = 0;
      s.hitStop = 0.085;
      s.shake = 5.5;
      s.flash = 0.16;
      this.spawnParticles(b.endX, 1, b.endH, tier.color, 26);
      this.audio.play(res.speedKmh >= 178 ? 'smash' : 'sweet', s.surfaceId);
      this.audio.playComboTier(tier);
      this.vibrate([18, 24, 14]);
    } else {
      s.combo = 0;
      s.hitStop = 0.028;
      s.shake = 1.8;
      s.flash = 0.06;
      this.spawnParticles(b.endX, 1, b.endH, '#88f4ff', 12);
      this.audio.play('hit', s.surfaceId);
      this.vibrate(10);
    }

    // Descriptive Chinese toast
    const handPrefix = res.isBackhand ? '反手' : '正手';
    const toast = res.placementLabel
      ? `${handPrefix}${res.placementLabel} · ${res.speedKmh} km/h`
      : res.isSweet
        ? `${handPrefix}甜点！· ${res.speedKmh} km/h`
        : foot.cramped
          ? '贴身挡球'
          : foot.stretch
            ? '极限伸拍救球'
            : `${handPrefix}回击 · ${res.speedKmh} km/h`;
    this.showShotToast(toast);

    const surface = SURFACES[s.surfaceId] ?? SURFACES[3];
    const bounceX = plan.targetX;
    const bounceZ = plan.targetZ;
    const endX = clamp(bounceX + (bounceX - b.endX) * 0.34, -1.35, 1.35);
    const spin = clamp((bounceX - b.endX) * 0.14 * (RACKETS[s.racketId]?.angleBonus ?? 1), -0.24, 0.24);
    const duration = clamp(1.36 - res.speedKmh * 0.0038, 0.56, 1.06) * (0.92 + surface.bounceSpeed * 0.08);
    const arc = clamp(1.38 - plan.power * 0.45 + (surface.bounceHeight - 1) * 0.35, 0.72, 1.55);

    s.ball = {
      incoming: false,
      isServe: false,
      startX: b.endX,
      startH: b.endH,
      bounceX,
      bounceZ,
      endX,
      endH: clamp(0.86 * surface.bounceHeight, 0.62, 1.25),
      spin,
      arc,
      bounceU: clamp(0.66 - bounceZ * 0.22, 0.54, 0.74),
      u: 0,
      duration,
      bounced: false,
      netFault: false,
      speedKmh: res.speedKmh,
      sweetShot: res.isSweet,
      tierIndex: res.isSweet ? Math.min(4, s.combo - 1) : 0,
    };
    // Track repetitive placement so AI punishes predictable center shots on deeper rallies
    if (this.lastShotTargetX !== null && Math.abs(plan.targetX - this.lastShotTargetX) < 0.28) {
      this.repeatAimCount++;
    } else {
      this.repeatAimCount = 0;
    }
    this.lastShotTargetX = plan.targetX;

    // Balanced pro CPU read & anticipation delay:
    // Shot 1 is read cleanly so single-shot cheese rarely wins; Shot 2+ corner combos & wrong-footing open clear winners!
    const lateralDelta = Math.abs(endX - s.opponentX);
    const wrongFooted =
      Math.abs(s.opponentVelX) > 0.32 && Math.sign(s.opponentVelX) !== Math.sign(endX - s.opponentX);
    this.cpuDelayRemaining =
      s.rally <= 1
        ? 0.065 + (res.isSweet ? 0.03 : 0)
        : 0.095 +
          (res.isSweet ? 0.055 : 0) +
          (wrongFooted ? 0.095 : 0) +
          clamp(lateralDelta * 0.042, 0, 0.075) +
          (plan.power > 0.78 ? 0.035 : 0);
    // Realistic rally fatigue — 3-5 angled shots visibly wear down the CPU's recovery speed
    this.cpuFatigue = Math.min(0.28, this.cpuFatigue + (lateralDelta > 0.72 ? 0.048 : 0.02));

    s.phase = 'flight';
    s.opponentTargetX = clamp(endX - Math.sign(endX - s.opponentX || 1) * 0.25, -COURT_LIMIT_X, COURT_LIMIT_X);

    if (s.duelMode && !plan.call.out) {
      this.duel?.send({
        kind: 'shot',
        point: s.pointsPlayed,
        rally: s.rally,
        startX: b.endX,
        bounceX,
        bounceZ,
        endX,
        spin,
        arc,
        duration: clamp(duration + 0.14, 0.85, 1.38),
        speedKmh: res.speedKmh,
        sweet: res.isSweet,
        tierIndex: s.ball.tierIndex,
      });
    }
  }

  private resolveCpuReturn(): void {
    const s = this.state;
    const b = s.ball;
    if (!b || b.incoming) return;

    const cpu = PLAYERS[this.getActiveOpponentId()] ?? PLAYERS[0];
    const dist = Math.abs(b.endX - s.opponentX);
    // Goldilocks athletic reach (~0.43-0.51): CPU tracks down 1 wide ball, but gets cleanly beaten by 2-3 shot corner combinations!
    const reachLimit = clamp((0.41 + s.difficulty * 0.10) * cpu.speedStat, 0.43, 0.51);

    // 1. Outright Clean Winner — CPU physically couldn't reach the open corner in time!
    if (dist > reachLimit) {
      s.opponentSwingAt = s.clock;
      s.opponentSide = b.endX >= s.opponentX ? 1 : -1;
      this.audio.play('swing', s.surfaceId);
      const label =
        b.sweetShot && Math.abs(b.bounceX) > 0.66
          ? '大角度甜点制胜分！'
          : b.sweetShot
            ? '甜点制胜分！'
            : Math.abs(b.bounceX) > 0.68
              ? '大角度制胜分！'
              : '精准落点制胜分！';
      this.awardPoint(true, label);
      return;
    }

    // 2. Stretched lunge or well-placed sweet-spot drive (from rally >= 2) forces realistic errors!
    const stretched = dist > reachLimit * 0.68;
    const sharpSweet = b.sweetShot && (Math.abs(b.bounceX) >= 0.52 || b.speedKmh >= 162);
    const pressureErrorChance =
      (stretched ? 0.26 : 0) +
      (sharpSweet ? 0.18 : 0) +
      (s.combo >= 2 ? 0.12 : 0) +
      Math.max(0, s.rally - 4) * 0.04 -
      s.difficulty * 0.12;

    if (s.rally >= 2 && (stretched || sharpSweet || s.rally >= 6) && Math.random() < clamp(pressureErrorChance, 0, 0.52)) {
      s.opponentSwingAt = s.clock;
      s.opponentSide = b.endX >= s.opponentX ? 1 : -1;
      this.audio.play('hit', s.surfaceId);
      if (Math.random() < 0.45) {
        this.audio.play('net', s.surfaceId);
        this.awardPoint(true, '连续压迫！对手救球下网');
      } else {
        const errSide = b.endX >= 0 ? 1 : -1;
        const errX = clamp(errSide * (1.06 + Math.random() * 0.14), -1.2, 1.2);
        const errZ = 0.85 + Math.random() * 0.24;
        s.lastLineCall = judgeLineCall(errX, errZ, true);
        s.replayAge = 0;
        this.awardPoint(true, `逼出失误！对手回球出${s.lastLineCall.lineName}`);
      }
      return;
    }

    // AI strikes back cleanly (or floats a weaker defensive ball when stretched hard)
    s.opponentSwingAt = s.clock;
    s.opponentSide = b.endX >= s.opponentX ? 1 : -1;
    this.audio.play('hit', s.surfaceId);
    this.spawnParticles(b.endX, 0, b.endH, '#f5ff8a', 10);

    // Balanced CPU response: readable rhythm with fair counter-attacks when you leave center sitters
    const isWarmup = s.rally <= 1;
    const isWeakSave = stretched;
    const cpuComfortable = !stretched && dist < 0.24 && (!b.sweetShot || b.speedKmh < 146);
    const attackChance =
      isWarmup || isWeakSave
        ? 0
        : clamp(
            0.14 +
              s.difficulty * 0.22 +
              (cpuComfortable ? 0.16 : 0) +
              Math.min(3, this.repeatAimCount) * 0.12,
            0.10,
            0.52
          );
    const isAttack = Math.random() < attackChance;
    this.lastIncomingAttack = isAttack;

    const openSide = s.playerX > 0.12 ? -1 : s.playerX < -0.12 ? 1 : Math.random() < 0.5 ? -1 : 1;
    const spread = isWeakSave
      ? 0.34
      : isWarmup
        ? 0.44
        : isAttack
          ? lerp(0.64, 0.86, s.difficulty)
          : lerp(0.46, 0.72, s.difficulty);
    const targetSide = isWarmup
      ? Math.random() < 0.65
        ? -Math.sign(b.startX || 1)
        : openSide
      : isAttack || Math.random() < 0.62
        ? openSide
        : -openSide;
    const bounceX = clamp(
      targetSide * (isWeakSave ? 0.14 + Math.random() * spread : isAttack ? lerp(0.50, 0.84, Math.random()) : 0.24 + Math.random() * spread),
      -0.90,
      0.90
    );
    const bounceZ = isWeakSave
      ? lerp(0.58, 0.70, Math.random())
      : lerp(0.68, isAttack ? 0.86 : 0.82, Math.random() * 0.65 + s.difficulty * 0.35);
    const endX = clamp(bounceX + (bounceX - b.endX) * (isAttack ? 0.24 : 0.20), -0.98, 0.98);
    const surface = SURFACES[s.surfaceId] ?? SURFACES[3];
    const speedKmh = Math.round(
      lerp(
        isWeakSave ? 100 : isWarmup ? 112 : isAttack ? 148 : 122,
        isWeakSave ? 118 : isWarmup ? 132 : isAttack ? 174 : 150,
        s.difficulty * 0.6 + Math.random() * 0.4
      ) * cpu.powerStat
    );
    const rawDuration = isWeakSave
      ? 1.38
      : isWarmup
        ? 1.32
        : isAttack
          ? lerp(1.12, 0.92, s.difficulty)
          : lerp(1.30, 1.06, s.difficulty) - Math.min(0.08, s.rally * 0.01);
    const duration = clamp(rawDuration * (0.94 + surface.bounceSpeed * 0.06), 0.88, 1.44);

    if (isWeakSave) {
      this.showShotToast('对手勉强防守！变线攻击空档');
    } else if (isAttack) {
      this.showShotToast('对手强攻变线！注意跑位');
    }

    this.launchIncomingBall({
      startX: b.endX,
      bounceX,
      bounceZ,
      endX,
      spin: (Math.random() - 0.5) * 0.16,
      arc: lerp(1.05, 1.38, Math.random()),
      duration,
      speedKmh,
      isServe: false,
      sweetShot: false,
      tierIndex: 0,
    });
  }

  private awardPoint(playerWon: boolean, reason: string): void {
    const s = this.state;
    if (s.phase === 'point') return;

    if (s.duelMode && !playerWon) {
      this.duel?.send({ kind: 'lost', point: s.pointsPlayed, why: `对手${reason}` });
    }

    if (playerWon && s.advantage < 0) {
      s.savedMatchPoints++;
    }
    s.pointsPlayed++;
    if (playerWon) s.pointsWon++;
    s.advantage += playerWon ? 1 : -1;
    s.lastWon = playerWon;
    s.pointReason = reason;
    s.phase = 'point';
    s.pointAge = 0;
    s.ball = null;
    s.combo = 0;
    s.queuedSwing = null;
    s.aimPlan = null;
    s.charging = false;
    s.chargeLevel = 0;
    s.flash = 0.22;

    if (Math.abs(s.advantage) >= 2) {
      // Match over!
      const matchWin = s.advantage > 0;
      if (!s.duelMode) {
        if (matchWin) {
          this.stats.wins++;
          this.stats.currentStreak++;
          this.stats.bestStreak = Math.max(this.stats.bestStreak, this.stats.currentStreak);
        } else {
          this.stats.losses++;
          this.stats.currentStreak = 0;
        }
        this.stats.bestRally = Math.max(this.stats.bestRally, s.bestRally);
        this.stats.topSpeed = Math.max(this.stats.topSpeed, s.topSpeed);
        this.stats.totalPerfects += s.perfectCount;
        this.saveStats();
      }
      this.audio.play(matchWin ? 'win' : 'lose', s.surfaceId);
    } else {
      this.audio.play(playerWon ? 'point' : 'fault', s.surfaceId);
    }
  }

  private spawnParticles(x: number, z: number, h: number, color: string, count: number): void {
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / count + Math.random() * 0.4;
      const spd = 55 + Math.random() * 190;
      this.state.particles.push({
        x,
        z,
        h,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 45,
        age: 0,
        life: 0.24 + Math.random() * 0.28,
        color,
        size: 2.2 + Math.random() * 2.8,
      });
    }
  }

  private showShotToast(msg: string): void {
    this.state.shotToast = msg;
    this.state.shotToastAge = 1.65;
  }

  private vibrate(pattern: number | number[]): void {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(pattern);
      }
    } catch {
      // ignore
    }
  }

  // === MAIN FIXED-TIMESTEP SIMULATION UPDATE ===
  public update(rawDt: number): void {
    const dt = Math.min(0.05, Math.max(0.001, rawDt));
    const s = this.state;
    s.clock += dt;

    if (s.scene !== 'game' || s.paused) return;

    // Decay VFX & UI timers
    s.shake = Math.max(0, s.shake - dt * 22);
    s.flash = Math.max(0, s.flash - dt * 1.4);
    s.calloutAge += dt;
    s.replayAge += dt;
    s.shotToastAge = Math.max(0, s.shotToastAge - dt);
    this.stepAudioCooldown = Math.max(0, this.stepAudioCooldown - dt);

    for (let i = s.particles.length - 1; i >= 0; i--) {
      const p = s.particles[i];
      p.age += dt;
      if (p.age >= p.life) s.particles.splice(i, 1);
    }
    for (let i = s.trail.length - 1; i >= 0; i--) {
      s.trail[i].age += dt;
      if (s.trail[i].age > 0.34) s.trail.splice(i, 1);
    }

    // Hit-stop impact freeze frame for visceral punch!
    if (s.hitStop > 0) {
      s.hitStop = Math.max(0, s.hitStop - dt);
      return;
    }

    // Keyboard lateral steering (calm, controllable precision — no overshooting!)
    if (this.keys.left || this.keys.right) {
      const dir = (this.keys.right ? 1 : 0) - (this.keys.left ? 1 : 0);
      s.playerTargetX = clamp(s.playerTargetX + dir * 2.05 * dt, -COURT_LIMIT_X, COURT_LIMIT_X);
    }

    // Update charge gauge
    if (s.charging) {
      s.chargeLevel = clamp((s.clock - s.chargeStartClock) / 0.62);
    }

    // Calm, weighty, non-twitchy player footwork with smooth acceleration & soft settle
    const hero = PLAYERS[s.heroId] ?? PLAYERS[5];
    const maxPlayerSpeed = 2.48 * hero.speedStat;
    const dxP = s.playerTargetX - s.playerX;
    const desiredVelP = clamp(dxP * 5.6, -1, 1) * maxPlayerSpeed;
    s.playerVelX += clamp(desiredVelP - s.playerVelX, -13.5 * dt, 13.5 * dt);
    const stepP = s.playerVelX * dt;
    if (Math.abs(dxP) < 0.005 || (stepP * dxP > 0 && Math.abs(stepP) >= Math.abs(dxP))) {
      s.playerX = s.playerTargetX;
      s.playerVelX = lerp(s.playerVelX, 0, Math.min(1, dt * 13));
    } else {
      s.playerX = clamp(s.playerX + stepP, -COURT_LIMIT_X, COURT_LIMIT_X);
    }
    if (Math.abs(s.playerVelX) > 1.15 && this.stepAudioCooldown <= 0) {
      this.audio.play('steps', s.surfaceId);
      this.stepAudioCooldown = 0.24;
    }

    // Balanced CPU footwork: returns single wide shots cleanly, opens up to 2-4 shot corner combos!
    const opp = PLAYERS[this.getActiveOpponentId()] ?? PLAYERS[0];
    const maxOppSpeed = lerp(1.42, 1.92, s.difficulty) * opp.speedStat * (1 - this.cpuFatigue);
    if (s.phase === 'receive') {
      // Pro recovery back toward center while watching your preparation
      s.opponentTargetX = lerp(s.opponentTargetX, 0, dt * 1.45);
      this.cpuDelayRemaining = 0;
    } else if (s.phase === 'flight' && this.cpuDelayRemaining > 0) {
      this.cpuDelayRemaining = Math.max(0, this.cpuDelayRemaining - dt);
    }

    if (s.phase === 'flight' && this.cpuDelayRemaining > 0) {
      s.opponentVelX = lerp(s.opponentVelX, 0, Math.min(1, dt * 12));
      s.opponentX = clamp(s.opponentX + s.opponentVelX * dt, -COURT_LIMIT_X, COURT_LIMIT_X);
    } else {
      const dxO = s.opponentTargetX - s.opponentX;
      const desiredVelO = clamp(dxO * 8.5, -1, 1) * maxOppSpeed;
      s.opponentVelX += clamp(desiredVelO - s.opponentVelX, -18 * dt, 18 * dt);
      const stepO = s.opponentVelX * dt;
      if (Math.abs(dxO) < 0.005 || (stepO * dxO > 0 && Math.abs(stepO) >= Math.abs(dxO))) {
        s.opponentX = s.opponentTargetX;
        s.opponentVelX = lerp(s.opponentVelX, 0, Math.min(1, dt * 14));
      } else {
        s.opponentX = clamp(s.opponentX + stepO, -COURT_LIMIT_X, COURT_LIMIT_X);
      }
    }

    // Phase state machine
    if (s.phase === 'toss') {
      s.tossAge += dt;
      const tossDuration = s.tutorialActive ? 1.28 : 0.92;
      if (s.tossAge >= tossDuration) {
        if (s.duelMode && s.serveByPlayer) {
          this.launchDuelAutoServe();
        } else {
          this.launchCpuServe();
        }
      }
      return;
    }

    if (s.phase === 'point') {
      s.pointAge += dt;
      const delay = Math.abs(s.advantage) >= 2 ? 1.85 : 1.55;
      if (s.pointAge >= delay) {
        if (Math.abs(s.advantage) >= 2) {
          s.scene = 'result';
          this.audio.setMusicState(false, s.holiday);
          this.onStateEvent?.('scene');
        } else {
          this.beginPoint();
        }
      }
      return;
    }

    if (s.phase === 'await') {
      return;
    }

    // Ball flight simulation (with subtle post-bounce readability slow-mo before swing!)
    const b = s.ball;
    if (!b) return;

    const prevU = b.u;
    const bounceSlow =
      b.incoming && b.u >= b.bounceU && !s.queuedSwing
        ? s.tutorialActive
          ? 0.68
          : this.lastIncomingAttack
            ? 0.90
            : 0.84
        : 1.0;
    b.u = Math.min(1.0, b.u + (dt * bounceSlow) / b.duration);
    const pos = sampleBallPosition(b, b.u);
    if (b.u < 1.0 || this.lateHangAge === 0) {
      s.trail.push({ x: pos.x, z: pos.z, h: pos.h, age: 0 });
    }

    // Trigger bounce sound & line check
    if (!b.bounced && b.u >= b.bounceU) {
      b.bounced = true;
      if (b.netFault) {
        this.audio.play('net', s.surfaceId);
        this.spawnParticles(b.bounceX, 0.5, 0.9, '#ffffff', 14);
        this.awardPoint(false, '回球下网');
        return;
      }
      this.audio.play('bounce', s.surfaceId);
      this.spawnParticles(b.bounceX, b.bounceZ, 0.04, '#f0f7d4', 8);

      if (!b.incoming) {
        const call = judgeLineCall(b.bounceX, b.bounceZ, false);
        if (call.out || call.lineKiss) {
          s.lastLineCall = call;
          s.replayAge = 0;
        }
        if (call.out) {
          this.awardPoint(false, `出${call.lineName} ${call.cm} cm`);
          return;
        }
      }
    }

    // Trigger queued player swing right in contact zone (if still running into range, wait until u>=1 before whiffing)
    if (b.incoming && s.queuedSwing && prevU < 0.92 && b.u >= 0.92) {
      const foot = evaluateFootwork(s.playerX, b.endX, s.racketId, s.heroId);
      if (!foot.tooFar) {
        this.executePlayerContact(s.queuedSwing);
        return;
      }
    }

    // Ball reaches baseline
    if (b.u >= 1.0) {
      if (b.incoming) {
        if (s.queuedSwing) {
          this.executePlayerContact(s.queuedSwing);
          return;
        }
        // Forgiving late-contact hang window so slightly late human releases still strike cleanly!
        this.lateHangAge += dt;
        const maxGrace = s.tutorialActive ? 0.28 : s.rally <= 2 ? 0.21 : this.lastIncomingAttack ? 0.135 : 0.175;
        if (this.lateHangAge >= maxGrace) {
          // If the player is ALREADY actively pushing upward with a valid aim plan right at the buzzer, fire a late rescue return!
          if (this.pointer?.swiping && s.aimPlan) {
            const rescuePlan: ShotPlan = {
              ...s.aimPlan,
              power: Math.min(0.76, s.aimPlan.power),
              timingOffset: 0.22,
            };
            this.pointer = null;
            this.executePlayerContact(rescuePlan);
            return;
          }
          const foot = evaluateFootwork(s.playerX, b.endX, s.racketId, s.heroId);
          const why = this.pointer?.swiping
            ? '松手稍晚，球落地瞬间即可上滑松手'
            : this.pointer
              ? '按住蓄力后需要向上滑并松手才能挥拍'
              : !foot.ready
                ? '站位偏远，先横拖对齐底线「正」或「反」圈'
                : '错过击球时机，球弹地时向上滑动松手';
          this.awardPoint(false, why);
        }
      } else {
        if (s.duelMode) {
          // Wait for remote peer to send their return or fault
          s.phase = 'await';
          s.ball = null;
        } else {
          this.resolveCpuReturn();
        }
      }
    }
  }
}
