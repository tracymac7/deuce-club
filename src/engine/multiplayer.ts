import type { ChallengeReport } from '../types';

export interface DuelPacket {
  from: string;
  kind: 'join' | 'ready' | 'shot' | 'lost' | 'rematch' | 'leave';
  point?: number;
  heroId?: number;
  racketId?: number;
  surfaceId?: number;
  holiday?: boolean;
  seed?: number;
  startX?: number;
  bounceX?: number;
  bounceZ?: number;
  endX?: number;
  spin?: number;
  arc?: number;
  duration?: number;
  speedKmh?: number;
  sweet?: boolean;
  tierIndex?: number;
  why?: string;
}

/**
 * Local multi-tab real-time duel transport powered by BroadcastChannel
 * (with automatic localStorage event fallback). Lets two browser tabs/windows
 * play head-to-head without needing an external WebSocket server.
 */
export class DuelChannel {
  public readonly code: string;
  public readonly peerId: string;
  private bc: BroadcastChannel | null = null;
  private storageKey: string;
  private onPacket: (pkt: DuelPacket) => void;
  private storageListener: ((e: StorageEvent) => void) | null = null;

  constructor(code: string, onPacket: (pkt: DuelPacket) => void) {
    this.code = code;
    this.peerId = Math.random().toString(36).slice(2, 10);
    this.storageKey = `deuce-club.duel.${code}`;
    this.onPacket = onPacket;

    if (typeof BroadcastChannel !== 'undefined') {
      this.bc = new BroadcastChannel(this.storageKey);
      this.bc.onmessage = (ev) => {
        const pkt = ev.data as DuelPacket;
        if (pkt && pkt.from !== this.peerId) {
          this.onPacket(pkt);
        }
      };
    }

    this.storageListener = (ev: StorageEvent) => {
      if (ev.key !== this.storageKey || !ev.newValue) return;
      try {
        const pkt = JSON.parse(ev.newValue) as DuelPacket;
        if (pkt && pkt.from !== this.peerId) {
          this.onPacket(pkt);
        }
      } catch {
        // ignore malformed relay
      }
    };
    window.addEventListener('storage', this.storageListener);
  }

  public send(packet: Omit<DuelPacket, 'from'>): void {
    const full: DuelPacket = { ...packet, from: this.peerId };
    if (this.bc) {
      this.bc.postMessage(full);
    } else {
      try {
        localStorage.setItem(this.storageKey, JSON.stringify({ ...full, _t: Date.now() }));
      } catch {
        // ignore quota errors
      }
    }
  }

  public close(): void {
    if (this.bc) {
      this.bc.close();
      this.bc = null;
    }
    if (this.storageListener) {
      window.removeEventListener('storage', this.storageListener);
      this.storageListener = null;
    }
  }
}

export function generateRoomCode(): string {
  return String(1000 + Math.floor(Math.random() * 9000));
}

/** Encode completed match report into a compact URL-safe PK Challenge code */
export function encodeChallengeCode(r: ChallengeReport): string {
  return [
    1,
    r.heroId,
    r.racketId,
    r.surfaceId,
    r.wonPts,
    r.lostPts,
    r.topSpeed,
    r.bestRally,
    r.perfects,
    r.peakCombo,
    r.seed,
    Math.round(r.difficulty * 1000),
    r.cpuId,
    r.holiday ? 1 : 0,
  ].join('_');
}

/** Decode PK Challenge code from URL query `?pk=...` */
export function decodeChallengeCode(raw: string | null): ChallengeReport | null {
  if (!raw) return null;
  const parts = raw.trim().split('_').map(Number);
  if (parts.length < 14 || parts[0] !== 1 || parts.some((n) => !Number.isFinite(n))) {
    return null;
  }
  return {
    heroId: Math.max(0, Math.min(5, parts[1])),
    racketId: Math.max(0, Math.min(2, parts[2])),
    surfaceId: Math.max(0, Math.min(3, parts[3])),
    wonPts: Math.max(0, parts[4]),
    lostPts: Math.max(0, parts[5]),
    topSpeed: Math.max(0, parts[6]),
    bestRally: Math.max(0, parts[7]),
    perfects: Math.max(0, parts[8]),
    peakCombo: Math.max(0, parts[9]),
    seed: Math.max(0, parts[10]),
    difficulty: Math.max(0.25, Math.min(0.9, parts[11] / 1000)),
    cpuId: Math.max(0, Math.min(6, parts[12])),
    holiday: parts[13] === 1,
  };
}
