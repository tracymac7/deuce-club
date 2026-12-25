import type { ComboTier } from '../types';

export type SoundKind =
  | 'hit'
  | 'sweet'
  | 'smash'
  | 'serve'
  | 'bounce'
  | 'steps'
  | 'swing'
  | 'net'
  | 'point'
  | 'fault'
  | 'select'
  | 'win'
  | 'lose';

/**
 * Zero-asset procedural Web Audio synthesizer for realistic tennis acoustics,
 * combo stingers, crowd swells, and toggleable background court grooves.
 */
export class CourtAudio {
  private ctx: AudioContext | null = null;
  private noiseBuf: AudioBuffer | null = null;
  private musicTimer: number | null = null;
  private musicStep = 0;
  private musicTrack: 'tour' | 'winter' = 'tour';
  private musicActive = false;

  public musicEnabled = true;
  public sfxEnabled = true;

  public unlock(): void {
    if (!this.ctx) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
      this.noiseBuf = this.buildNoiseBuffer(this.ctx, 1.8);
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  public setMusicState(playing: boolean, holiday: boolean): void {
    this.musicTrack = holiday ? 'winter' : 'tour';
    this.musicActive = playing;
    if (playing && this.musicEnabled && this.ctx) {
      this.startLoop();
    } else {
      this.stopLoop();
    }
  }

  public syncOptions(music: boolean, sfx: boolean, playing: boolean, holiday: boolean): void {
    this.musicEnabled = music;
    this.sfxEnabled = sfx;
    this.setMusicState(playing, holiday);
  }

  public destroy(): void {
    this.stopLoop();
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }

  public play(kind: SoundKind, surfaceId = 3): void {
    if (!this.sfxEnabled) return;
    this.unlock();
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const now = ctx.currentTime;

    switch (kind) {
      case 'select':
        this.tone(ctx, 580, 740, 0.055, 'triangle', 0.08, now);
        break;
      case 'swing':
        this.filteredNoise(ctx, 900, 320, 0.11, 0.08, 'bandpass', 1.8, now);
        break;
      case 'steps':
        this.filteredNoise(ctx, 2100, 1200, 0.05, 0.06, 'bandpass', 4.5, now);
        break;
      case 'bounce': {
        const pitch = surfaceId === 1 ? 145 : surfaceId === 2 ? 128 : 195;
        const dur = surfaceId === 2 ? 0.075 : 0.095;
        this.tone(ctx, pitch, pitch * 0.42, dur, 'sine', 0.22, now);
        this.filteredNoise(ctx, pitch * 5, pitch * 2, 0.045, 0.1, 'bandpass', 2.2, now);
        break;
      }
      case 'serve':
        this.tennisPop(ctx, 1.08, false, now);
        break;
      case 'hit':
        this.tennisPop(ctx, 0.96 + Math.random() * 0.1, false, now);
        break;
      case 'sweet':
        this.tennisPop(ctx, 1.12, true, now);
        break;
      case 'smash':
        this.tennisPop(ctx, 1.24, true, now);
        break;
      case 'net':
        this.tone(ctx, 140, 72, 0.14, 'triangle', 0.22, now);
        this.filteredNoise(ctx, 680, 260, 0.16, 0.16, 'bandpass', 2.5, now);
        break;
      case 'point':
        this.crowdSwell(ctx, 0.85, 0.18, now);
        this.tone(ctx, 523.25, 523.25, 0.14, 'triangle', 0.09, now + 0.04);
        this.tone(ctx, 659.25, 659.25, 0.22, 'triangle', 0.1, now + 0.13);
        break;
      case 'fault':
        this.filteredNoise(ctx, 540, 240, 0.45, 0.09, 'bandpass', 2.2, now);
        this.tone(ctx, 260, 195, 0.24, 'sine', 0.12, now);
        break;
      case 'win':
        this.crowdSwell(ctx, 1.4, 0.24, now);
        [523.25, 659.25, 783.99, 1046.5].forEach((freq, i) => {
          this.tone(ctx, freq, freq, 0.26, 'triangle', 0.11, now + i * 0.08);
        });
        break;
      case 'lose':
        [392, 349.23, 293.66].forEach((freq, i) => {
          this.tone(ctx, freq, freq * 0.96, 0.26, 'sine', 0.1, now + i * 0.11);
        });
        break;
    }
  }

  public playComboTier(tier: ComboTier): void {
    if (!this.sfxEnabled) return;
    this.unlock();
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const now = ctx.currentTime + 0.045;
    const chords: Record<ComboTier['key'], number[]> = {
      nice: [523.25, 659.25],
      better: [587.33, 739.99, 880],
      excellent: [659.25, 830.61, 987.77],
      perfect: [783.99, 987.77, 1174.66],
      unbelievable: [880, 1108.73, 1318.51, 1760],
    };
    const notes = chords[tier.key];
    notes.forEach((f, idx) => {
      this.tone(ctx, f, f * 1.006, 0.26, 'triangle', 0.085, now + idx * 0.045);
    });
  }

  private tennisPop(ctx: AudioContext, intensity: number, sweet: boolean, now: number): void {
    // Low thump of strings deflecting
    this.tone(ctx, 215 * intensity, 84, 0.085, 'sine', 0.34, now);
    // String bed pinging resonance
    this.tone(ctx, 510 * intensity, 420 * intensity, 0.075, 'triangle', 0.14, now);
    // Crisp percussive slap transient
    this.filteredNoise(ctx, 1850 * intensity, 720, 0.055, 0.26, 'bandpass', 1.6, now);
    if (sweet) {
      this.tone(ctx, 980, 1260, 0.13, 'sine', 0.11, now + 0.01);
      this.filteredNoise(ctx, 3600, 1800, 0.07, 0.12, 'highpass', 1.0, now);
    }
  }

  private crowdSwell(ctx: AudioContext, duration: number, gainPeak: number, now: number): void {
    if (!this.noiseBuf) return;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1150, now);
    filter.Q.setValueAtTime(0.9, now);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(gainPeak, now + 0.16);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    src.connect(filter).connect(gain).connect(ctx.destination);
    src.start(now);
    src.stop(now + duration + 0.05);
  }

  private tone(
    ctx: AudioContext,
    f0: number,
    f1: number,
    dur: number,
    type: OscillatorType,
    vol: number,
    startAt: number
  ): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, startAt);
    if (f1 !== f0) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, f1), startAt + dur);
    }
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.linearRampToValueAtTime(vol, startAt + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + dur);
    osc.connect(gain).connect(ctx.destination);
    osc.start(startAt);
    osc.stop(startAt + dur + 0.02);
  }

  private filteredNoise(
    ctx: AudioContext,
    f0: number,
    f1: number,
    dur: number,
    vol: number,
    filterType: BiquadFilterType,
    q: number,
    startAt: number
  ): void {
    if (!this.noiseBuf) return;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.setValueAtTime(f0, startAt);
    filter.frequency.exponentialRampToValueAtTime(Math.max(60, f1), startAt + dur);
    filter.Q.setValueAtTime(q, startAt);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(vol, startAt);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + dur);
    src.connect(filter).connect(gain).connect(ctx.destination);
    src.start(startAt);
    src.stop(startAt + dur + 0.03);
  }

  private buildNoiseBuffer(ctx: AudioContext, sec: number): AudioBuffer {
    const len = Math.floor(ctx.sampleRate * sec);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      ch[i] = Math.random() * 2 - 1;
    }
    return buf;
  }

  private startLoop(): void {
    if (this.musicTimer !== null) return;
    const stepMs = 260;
    const tourBass = [110, 0, 110, 130.81, 146.83, 0, 130.81, 98];
    const tourPluck = [329.63, 392, 440, 523.25, 440, 392, 329.63, 293.66];
    const winterChimes = [523.25, 659.25, 783.99, 659.25, 587.33, 739.99, 880, 783.99];

    this.musicTimer = window.setInterval(() => {
      if (!this.musicEnabled || !this.musicActive || !this.ctx || this.ctx.state !== 'running') return;
      const now = this.ctx.currentTime;
      const idx = this.musicStep % 8;
      this.musicStep++;

      if (this.musicTrack === 'winter') {
        const note = winterChimes[idx];
        this.tone(this.ctx, note, note, 0.36, 'sine', 0.032, now);
        if (idx % 2 === 0) {
          this.tone(this.ctx, note * 0.5, note * 0.5, 0.42, 'triangle', 0.025, now);
        }
      } else {
        const bass = tourBass[idx];
        if (bass > 0) {
          this.tone(this.ctx, bass, bass * 0.99, 0.2, 'triangle', 0.04, now);
        }
        if (idx % 2 === 1) {
          const pluck = tourPluck[idx];
          this.tone(this.ctx, pluck, pluck, 0.16, 'sine', 0.024, now);
        }
      }
    }, stepMs);
  }

  private stopLoop(): void {
    if (this.musicTimer !== null) {
      clearInterval(this.musicTimer);
      this.musicTimer = null;
    }
  }
}
