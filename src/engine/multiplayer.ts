import type { ChallengeReport } from '../types';

export type DuelTransportState = 'connecting' | 'cloud' | 'local';

export interface DuelPacket {
  from: string;
  mid: string;
  ts: number;
  kind: 'join' | 'ready' | 'shot' | 'lost' | 'rematch' | 'leave';
  point?: number;
  rally?: number;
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

const CLOUD_BASE = 'https://ntfy.sh';
const CLOUD_WS_BASE = 'wss://ntfy.sh';

/**
 * Hybrid zero-backend real-time duel transport:
 * 1. Cloud Relay over standard Port-443 HTTPS/WSS (`ntfy.sh`) — works across
 *    different devices, phones, browsers, cellular 4G/5G, and strict corporate firewalls.
 * 2. Local Fast-Path via `BroadcastChannel` + `localStorage` (<1 ms between tabs of same browser).
 * Packets carry unique `mid` IDs so dual delivery is deduplicated cleanly.
 */
export class DuelChannel {
  public readonly code: string;
  public readonly peerId: string;
  public cloudReady = false;

  private readonly topic: string;
  private readonly storageKey: string;
  private readonly onPacket: (pkt: DuelPacket) => void;
  private readonly onStatus?: (state: DuelTransportState) => void;

  private bc: BroadcastChannel | null = null;
  private ws: WebSocket | null = null;
  private storageListener: ((e: StorageEvent) => void) | null = null;
  private reconnectTimer: number | null = null;
  private seenIds = new Set<string>();
  private closed = false;
  private seq = 0;

  constructor(
    code: string,
    onPacket: (pkt: DuelPacket) => void,
    onStatus?: (state: DuelTransportState) => void
  ) {
    this.code = code;
    this.peerId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    this.topic = `deuceclub_v2_room_${code}`;
    this.storageKey = `deuce-club.duel.v2.${code}`;
    this.onPacket = onPacket;
    this.onStatus = onStatus;

    this.setupLocalTransport();
    this.connectCloudSocket();
  }

  private setupLocalTransport(): void {
    if (typeof BroadcastChannel !== 'undefined') {
      this.bc = new BroadcastChannel(this.storageKey);
      this.bc.onmessage = (ev) => this.ingest(ev.data as DuelPacket);
    }

    this.storageListener = (ev: StorageEvent) => {
      if (ev.key !== this.storageKey || !ev.newValue) return;
      try {
        this.ingest(JSON.parse(ev.newValue) as DuelPacket);
      } catch {
        // ignore malformed storage relay
      }
    };
    window.addEventListener('storage', this.storageListener);
  }

  private connectCloudSocket(): void {
    if (this.closed || typeof WebSocket === 'undefined') {
      this.onStatus?.('local');
      return;
    }

    this.onStatus?.('connecting');
    try {
      const ws = new WebSocket(`${CLOUD_WS_BASE}/${this.topic}/ws`);
      this.ws = ws;

      ws.onopen = () => {
        if (this.closed) {
          ws.close();
          return;
        }
        this.cloudReady = true;
        this.onStatus?.('cloud');
      };

      ws.onmessage = (ev) => {
        try {
          const envelope = JSON.parse(String(ev.data)) as { event?: string; message?: string };
          if (envelope.event !== 'message' || !envelope.message) return;
          const pkt = JSON.parse(envelope.message) as DuelPacket;
          this.ingest(pkt);
        } catch {
          // ignore keepalive / non-JSON envelopes
        }
      };

      ws.onerror = () => {
        this.cloudReady = false;
        this.onStatus?.('local');
      };

      ws.onclose = () => {
        this.cloudReady = false;
        if (this.closed) return;
        this.onStatus?.('local');
        this.reconnectTimer = window.setTimeout(() => this.connectCloudSocket(), 2200);
      };
    } catch {
      this.cloudReady = false;
      this.onStatus?.('local');
    }
  }

  private ingest(pkt: DuelPacket | null | undefined): void {
    if (this.closed || !pkt || !pkt.mid || pkt.from === this.peerId) return;
    // Drop stale packets older than 30 seconds
    if (typeof pkt.ts === 'number' && Math.abs(Date.now() - pkt.ts) > 30_000) return;
    if (this.seenIds.has(pkt.mid)) return;

    this.seenIds.add(pkt.mid);
    if (this.seenIds.size > 200) {
      const first = this.seenIds.values().next().value;
      if (first) this.seenIds.delete(first);
    }
    this.onPacket(pkt);
  }

  public send(packet: Omit<DuelPacket, 'from' | 'mid' | 'ts'>): void {
    if (this.closed) return;
    this.seq++;
    const full: DuelPacket = {
      ...packet,
      from: this.peerId,
      mid: `${this.peerId}:${this.seq}`,
      ts: Date.now(),
    };

    // 1. Instant local delivery (same-browser tabs)
    if (this.bc) {
      try {
        this.bc.postMessage(full);
      } catch {
        // ignore closed channel
      }
    } else {
      try {
        localStorage.setItem(this.storageKey, JSON.stringify(full));
      } catch {
        // ignore quota
      }
    }

    // 2. Cloud Port-443 delivery (cross-device / cross-browser / mobile 4G/5G)
    this.publishCloud(full, 1);
  }

  private publishCloud(full: DuelPacket, retriesLeft: number): void {
    const payload = JSON.stringify(full);
    fetch(`${CLOUD_BASE}/${this.topic}`, {
      method: 'POST',
      body: payload,
      keepalive: full.kind === 'leave',
    })
      .then((res) => {
        if (!res.ok && retriesLeft > 0 && !this.closed) {
          window.setTimeout(() => this.publishCloud(full, retriesLeft - 1), 350);
        }
      })
      .catch(() => {
        if (retriesLeft > 0 && !this.closed) {
          window.setTimeout(() => this.publishCloud(full, retriesLeft - 1), 350);
        }
      });
  }

  public close(): void {
    this.closed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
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
