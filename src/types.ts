export type SceneMode = 'menu' | 'game' | 'result';
export type MatchPhase = 'toss' | 'receive' | 'flight' | 'point' | 'await';
export type PanelId =
  | ''
  | 'hero'
  | 'cpu'
  | 'racket'
  | 'surface'
  | 'winter'
  | 'duel'
  | 'join'
  | 'wait'
  | 'guide'
  | 'stats'
  | 'sound'
  | 'pause'
  | 'pk'
  | 'pass';

export interface PlayerProfile {
  id: number;
  name: string;
  title: string;
  oneHandedBH: boolean;
  female: boolean;
  winterGuest?: boolean;
  speedStat: number; // lateral reach multiplier
  powerStat: number; // shot speed bonus
  avatarCol: number; // 0..2 in 3x2 roster sheet
  avatarRow: number; // 0..1 in 3x2 roster sheet
  palette: {
    skin: number;
    jersey: number;
    trim: number;
    hair: number;
    bottom: number;
    accent: number;
    visor?: boolean;
    headband?: boolean;
    santaHat?: boolean;
  };
}

export interface RacketSpec {
  id: number;
  name: string;
  tagline: string;
  detail: string;
  colorHex: string;
  frameColor: number;
  glowHex: string;
  sweetBonus: number;
  speedBonus: number;
  angleBonus: number;
}

export interface SurfaceSpec {
  id: number;
  name: string;
  slamName: string;
  cityLabel: string;
  arenaLabel: string;
  venueName: string;
  tagline: string;
  bounceSpeed: number; // post-bounce time factor (lower = faster skid)
  bounceHeight: number; // bounce height factor
  courtBands: [string, string, string];
  apronColor: string;
  outerColor: string;
  wallColors: [string, string];
  wallTrim: string;
  skyTheme: 'ao' | 'rg' | 'wim' | 'uso';
}

export interface ComboTier {
  key: 'nice' | 'better' | 'excellent' | 'perfect' | 'unbelievable';
  label: string;
  color: string;
  deepColor: string;
  duration: number;
}

export interface LineCallResult {
  x: number;
  z: number;
  out: boolean;
  lineKiss: boolean;
  isBaseline: boolean;
  nearSide: boolean;
  side: -1 | 1;
  cm: number;
  lineName: string;
}

export interface BallState {
  incoming: boolean; // true = moving from far (0) -> near (1)
  isServe: boolean;
  startX: number;
  startH: number;
  bounceX: number;
  bounceZ: number;
  endX: number;
  endH: number;
  spin: number;
  arc: number;
  bounceU: number; // normalized time [0..1] when ball hits court
  u: number; // normalized flight progress [0..1]
  duration: number; // seconds
  bounced: boolean;
  netFault: boolean;
  speedKmh: number;
  sweetShot: boolean;
  tierIndex: number;
}

export interface ShotPlan {
  power: number; // 0..1.05
  targetX: number; // normalized court x
  targetZ: number; // normalized bounce z (near 0 = deep far baseline)
  call: LineCallResult;
  releaseU: number;
  timingOffset: number; // seconds relative to ideal contact window
}

export interface SparkParticle {
  x: number;
  z: number;
  h: number;
  vx: number;
  vy: number;
  age: number;
  life: number;
  color: string;
  size: number;
}

export interface TrailPoint {
  x: number;
  z: number;
  h: number;
  age: number;
}

export interface FootworkState {
  delta: number;
  dist: number;
  side: -1 | 1; // +1 = ball to player's right (forehand), -1 = left (backhand)
  ready: boolean;
  ideal: boolean;
  cramped: boolean;
  stretch: boolean;
  tooFar: boolean;
  forehandX: number;
  backhandX: number;
}

export interface CareerStats {
  wins: number;
  losses: number;
  bestRally: number;
  bestStreak: number;
  currentStreak: number;
  topSpeed: number;
  totalPerfects: number;
}

export interface ChallengeReport {
  heroId: number;
  cpuId: number;
  racketId: number;
  surfaceId: number;
  holiday: boolean;
  wonPts: number;
  lostPts: number;
  topSpeed: number;
  bestRally: number;
  perfects: number;
  peakCombo: number;
  seed: number;
  difficulty: number;
}

export interface MatchState {
  scene: SceneMode;
  phase: MatchPhase;
  clock: number;
  paused: boolean;
  holiday: boolean;
  heroId: number;
  cpuId: number;
  winterCpuId: number;
  racketId: number;
  surfaceId: number;

  // Score (Deuce sudden death: starts 0, +-2 ends match)
  advantage: number; // -2..+2
  pointsPlayed: number;
  pointsWon: number;
  savedMatchPoints: number;
  rally: number;
  bestRally: number;
  topSpeed: number;
  perfectCount: number;
  combo: number;
  peakCombo: number;
  lastWon: boolean;
  pointReason: string;
  difficulty: number;
  seed: number;
  serveIndex: number;

  // Entities
  playerX: number;
  playerTargetX: number;
  playerVelX: number;
  opponentX: number;
  opponentTargetX: number;
  opponentVelX: number;
  opponentSide: -1 | 1;
  opponentSwingAt: number;
  opponentServedAt: number;
  playerSwingAt: number;
  playerServedAt: number;
  playerSwingSide: -1 | 1;
  playerSwingSweet: boolean;

  // Active rally ball
  ball: BallState | null;
  tossAge: number;
  pointAge: number;
  nextBounceX: number;
  nextBounceZ: number;
  nextEndX: number;
  serveByPlayer: boolean;

  // Input & gesture
  charging: boolean;
  chargeLevel: number;
  chargeStartClock: number;
  aimPlan: ShotPlan | null;
  queuedSwing: ShotPlan | null;

  // Juice & feedback
  hitStop: number;
  shake: number;
  flash: number;
  calloutText: string;
  calloutSub: string;
  calloutTier: ComboTier | null;
  calloutAge: number;
  shotToast: string;
  shotToastAge: number;
  lastLineCall: LineCallResult | null;
  replayAge: number;
  particles: SparkParticle[];
  trail: TrailPoint[];

  // Tutorial & Rival/Duel
  tutorialActive: boolean;
  tutorialDismissed: boolean;
  rival: ChallengeReport | null;
  sameServe: boolean;
  duelMode: boolean;
  duelCode: string;
  duelHost: boolean;
  duelWaitingPeer: boolean;
}
