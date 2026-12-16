export type VoiceDuckingPhase = 'idle' | 'attacking' | 'holding' | 'releasing';

export interface VoiceDuckingOptions {
  /** Whether automatic movie ducking is enabled (default true). */
  enabled?: boolean;
  /** Target multiplier while ducked, e.g. 0.67 = ~33% reduction (default 0.67). */
  duckFactor?: number;
  /** Smooth ramp-down duration in ms once speech starts (default 80). */
  attackMs?: number;
  /** Hold duration in ms after speech stops before releasing (default 900). */
  holdMs?: number;
  /** Smooth ramp-up duration in ms back to pre-duck volume (default 400). */
  releaseMs?: number;
  /** RMS threshold to open speech gate (default 0.02). */
  speechOnRms?: number;
  /** Lower RMS threshold to keep speech gate open — Schmitt hysteresis (default 0.012). */
  speechOffRms?: number;
  /** Initial observed mpv volume (default 100). */
  initialVolume?: number;
  /** Hard ceiling for mpv volume (default 130). */
  hardMaxVolume?: number;
  /** Ignore mpv property-change echoes within this volume delta of our recent writes (default 1.0). */
  echoTolerance?: number;
  /** Time window in ms during which recent ducking writes match mpv property echoes (default 750). */
  echoWindowMs?: number;
  /** Minimum volume delta before emitting a new mpv volume write (default 0.5). */
  minVolumeStep?: number;
}

export interface VoiceDuckingInput {
  rms?: number;
  speaking?: boolean;
}

export interface VoiceDuckingStepResult {
  phase: VoiceDuckingPhase;
  multiplier: number;
  baseVolume: number;
  targetVolume: number | null;
  duckingActive: boolean;
  manualOverrideActive: boolean;
}

export interface ObservedVolumeResult {
  manualChange: boolean;
  baseVolume: number;
  manualOverrideActive: boolean;
}

interface PendingWrite {
  volume: number;
  atMs: number;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function roundVolume(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Deterministic, smooth audio-ducking state machine for mpv movie playback:
 * - Schmitt-trigger RMS hysteresis + optional server speaking hint
 * - Smooth attack (~80ms), hold (~900ms) to avoid pumping between words, and smooth release (~400ms)
 * - Tracks recent ducking writes so asynchronous mpv `volume` property echoes are ignored,
 *   while genuine user volume adjustments mid-duck are never clobbered.
 */
export class VoiceDuckingEngine {
  private enabled: boolean;
  private readonly duckFactor: number;
  private readonly attackMs: number;
  private readonly holdMs: number;
  private readonly releaseMs: number;
  private readonly speechOnRms: number;
  private readonly speechOffRms: number;
  private readonly hardMaxVolume: number;
  private readonly echoTolerance: number;
  private readonly echoWindowMs: number;
  private readonly minVolumeStep: number;

  private phase: VoiceDuckingPhase = 'idle';
  private multiplier = 1.0;
  private baseVolume: number;
  private preDuckCeiling: number;
  private currentAppliedVolume: number;
  private manualOverrideActive = false;
  private speechGateOpen = false;
  private lastSpeechAtMs = 0;
  private lastTickAtMs: number | null = null;
  private recentWrites: PendingWrite[] = [];

  constructor(opts: VoiceDuckingOptions = {}) {
    this.enabled = opts.enabled ?? true;
    this.duckFactor = clamp(opts.duckFactor ?? 0.67, 0.1, 0.95);
    this.attackMs = Math.max(0, opts.attackMs ?? 80);
    this.holdMs = Math.max(0, opts.holdMs ?? 900);
    this.releaseMs = Math.max(0, opts.releaseMs ?? 400);
    this.speechOnRms = Math.max(0.001, opts.speechOnRms ?? 0.02);
    this.speechOffRms = Math.max(0, Math.min(this.speechOnRms, opts.speechOffRms ?? 0.012));
    this.hardMaxVolume = Math.max(100, opts.hardMaxVolume ?? 130);
    this.echoTolerance = Math.max(0.1, opts.echoTolerance ?? 1.0);
    this.echoWindowMs = Math.max(50, opts.echoWindowMs ?? 750);
    this.minVolumeStep = Math.max(0.1, opts.minVolumeStep ?? 0.5);

    const initial = clamp(opts.initialVolume ?? 100, 0, this.hardMaxVolume);
    this.baseVolume = initial;
    this.preDuckCeiling = Math.max(100, initial);
    this.currentAppliedVolume = initial;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getPhase(): VoiceDuckingPhase {
    return this.phase;
  }

  getMultiplier(): number {
    return this.multiplier;
  }

  getBaseVolume(): number {
    return this.baseVolume;
  }

  isDucking(): boolean {
    return this.enabled && !this.manualOverrideActive && this.phase !== 'idle' && this.multiplier < 0.995;
  }

  needsTick(): boolean {
    return this.phase !== 'idle';
  }

  /**
   * Reset runtime ramp state when mpv restarts or voice disconnects.
   * Returns a volume to restore if mpv is still running and currently ducked.
   */
  reset(opts?: { restoreVolume?: boolean; initialVolume?: number; nowMs?: number }): number | null {
    const wasDucked = this.phase !== 'idle' && !this.manualOverrideActive && this.multiplier < 0.999;
    const restoreTarget = opts?.restoreVolume && wasDucked ? roundVolume(this.baseVolume) : null;

    this.phase = 'idle';
    this.multiplier = 1.0;
    this.manualOverrideActive = false;
    this.speechGateOpen = false;
    this.lastSpeechAtMs = 0;
    this.lastTickAtMs = null;
    this.recentWrites = [];

    if (typeof opts?.initialVolume === 'number' && Number.isFinite(opts.initialVolume)) {
      const clamped = clamp(opts.initialVolume, 0, this.hardMaxVolume);
      this.baseVolume = clamped;
      this.preDuckCeiling = Math.max(100, clamped);
      this.currentAppliedVolume = clamped;
    } else if (restoreTarget !== null) {
      this.currentAppliedVolume = restoreTarget;
      if (typeof opts?.nowMs === 'number') {
        this.recentWrites.push({ volume: restoreTarget, atMs: opts.nowMs });
      }
    }

    return restoreTarget;
  }

  /**
   * Enable or disable automatic ducking.
   * When disabled mid-duck (without a manual override), returns the exact pre-duck volume
   * to restore immediately.
   */
  setEnabled(enabled: boolean, nowMs: number): VoiceDuckingStepResult {
    if (this.enabled === enabled) {
      return this.snapshot(null);
    }
    this.enabled = enabled;
    if (!enabled) {
      const shouldRestore =
        this.phase !== 'idle' &&
        !this.manualOverrideActive &&
        Math.abs(this.baseVolume - this.currentAppliedVolume) > 0.05;
      const target = shouldRestore ? roundVolume(this.baseVolume) : null;
      this.phase = 'idle';
      this.multiplier = 1.0;
      this.manualOverrideActive = false;
      this.speechGateOpen = false;
      this.lastTickAtMs = nowMs;
      if (target !== null) {
        this.currentAppliedVolume = target;
        this.recentWrites.push({ volume: target, atMs: nowMs });
      }
      return this.snapshot(target);
    }

    this.lastTickAtMs = nowMs;
    return this.snapshot(null);
  }

  /**
   * Feed an observed mpv `volume` property value.
   * Distinguishes echoes of our own ducking writes from genuine manual user adjustments.
   */
  onObservedVolume(volume: number, nowMs: number): ObservedVolumeResult {
    if (!Number.isFinite(volume)) {
      return {
        manualChange: false,
        baseVolume: this.baseVolume,
        manualOverrideActive: this.manualOverrideActive,
      };
    }

    const clamped = clamp(volume, 0, this.hardMaxVolume);
    this.pruneWrites(nowMs);

    // Check whether this property-change matches one of our own recent ducking writes
    const matchIdx = this.recentWrites.findIndex(
      (w) => Math.abs(w.volume - clamped) <= this.echoTolerance,
    );
    if (matchIdx >= 0) {
      // Drop matched write and any older superseded writes
      this.recentWrites.splice(0, matchIdx + 1);
      return {
        manualChange: false,
        baseVolume: this.baseVolume,
        manualOverrideActive: this.manualOverrideActive,
      };
    }

    // Genuine manual user volume change (or initial mpv volume report)
    this.recentWrites = [];

    if (!this.enabled || this.phase === 'idle' || this.manualOverrideActive || this.multiplier >= 0.999) {
      this.baseVolume = clamped;
      this.preDuckCeiling = Math.max(100, clamped);
      this.currentAppliedVolume = clamped;
      return {
        manualChange: true,
        baseVolume: this.baseVolume,
        manualOverrideActive: this.manualOverrideActive,
      };
    }

    // Mid-duck manual volume adjustment: NEVER clobber the user's chosen volume!
    if (clamped <= 0.5) {
      // User muted the movie completely — stay at 0 and yield this duck cycle
      this.baseVolume = 0;
      this.currentAppliedVolume = 0;
      this.manualOverrideActive = true;
      return {
        manualChange: true,
        baseVolume: this.baseVolume,
        manualOverrideActive: this.manualOverrideActive,
      };
    }

    const inferredBase = clamped / this.multiplier;
    if (inferredBase <= this.preDuckCeiling + 0.01) {
      // Proportionally adjust base volume so current volume == clamped right now,
      // and silence smoothly restores to the proportionally updated base volume.
      this.baseVolume = clamp(inferredBase, 0, this.preDuckCeiling);
      this.currentAppliedVolume = clamped;
    } else {
      // User raised volume above what preDuckCeiling * multiplier allows (e.g. turned up to 95%):
      // respect their exact volume and yield the rest of this duck cycle so we never pull it back down.
      this.baseVolume = clamped;
      this.preDuckCeiling = Math.max(100, clamped);
      this.currentAppliedVolume = clamped;
      this.manualOverrideActive = true;
    }

    return {
      manualChange: true,
      baseVolume: this.baseVolume,
      manualOverrideActive: this.manualOverrideActive,
    };
  }

  /**
   * Advance the ducking state machine at timestamp `nowMs` with optional partner speech input.
   */
  step(nowMs: number, input?: VoiceDuckingInput): VoiceDuckingStepResult {
    this.pruneWrites(nowMs);

    if (input !== undefined) {
      this.updateSpeechGate(input);
    }

    const prevTick = this.lastTickAtMs;
    const dt = prevTick === null ? 0 : Math.max(0, nowMs - prevTick);
    this.lastTickAtMs = nowMs;

    if (!this.enabled) {
      return this.snapshot(null);
    }

    const duckRange = 1.0 - this.duckFactor;

    if (this.speechGateOpen) {
      this.lastSpeechAtMs = nowMs;

      if (this.phase === 'idle') {
        this.preDuckCeiling = Math.max(100, this.baseVolume);
        this.manualOverrideActive = false;
        this.phase = 'attacking';
        // On the exact transition tick from idle -> attacking, attack has just begun (0ms elapsed),
        // unless attackMs === 0 (instant attack).
        if (this.attackMs === 0) {
          this.multiplier = this.duckFactor;
          this.phase = 'holding';
        }
      } else {
        if (this.phase === 'releasing') {
          this.phase = 'attacking';
        }
        if (this.phase === 'attacking') {
          const delta = this.attackMs > 0 ? (duckRange * dt) / this.attackMs : duckRange;
          this.multiplier = Math.max(this.duckFactor, this.multiplier - delta);
          if (this.multiplier <= this.duckFactor + 1e-6) {
            this.multiplier = this.duckFactor;
            this.phase = 'holding';
          }
        }
      }
    } else {
      if (this.phase === 'attacking') {
        // Transient blip before any ducking occurred: return directly to idle
        if (this.multiplier >= 1.0 - 1e-6) {
          this.multiplier = 1.0;
          this.phase = 'idle';
          this.manualOverrideActive = false;
        } else {
          // Partial duck already applied: honor hold window before releasing smoothly
          this.phase = 'holding';
        }
      }

      if (this.phase === 'holding') {
        const silentForMs = nowMs - this.lastSpeechAtMs;
        if (silentForMs >= this.holdMs) {
          this.phase = 'releasing';
          const releaseElapsed = Math.min(dt, silentForMs - this.holdMs);
          if (releaseElapsed > 0 || this.releaseMs === 0) {
            const delta =
              this.releaseMs > 0 ? (duckRange * releaseElapsed) / this.releaseMs : duckRange;
            this.multiplier = Math.min(1.0, this.multiplier + delta);
            if (this.multiplier >= 1.0 - 1e-6) {
              this.multiplier = 1.0;
              this.phase = 'idle';
              this.manualOverrideActive = false;
            }
          }
        }
      } else if (this.phase === 'releasing') {
        const delta = this.releaseMs > 0 ? (duckRange * dt) / this.releaseMs : duckRange;
        this.multiplier = Math.min(1.0, this.multiplier + delta);
        if (this.multiplier >= 1.0 - 1e-6) {
          this.multiplier = 1.0;
          this.phase = 'idle';
          this.manualOverrideActive = false;
        }
      }
    }

    if (this.manualOverrideActive) {
      return this.snapshot(null);
    }

    const desired = roundVolume(clamp(this.baseVolume * this.multiplier, 0, this.hardMaxVolume));
    const diff = Math.abs(desired - this.currentAppliedVolume);
    const shouldWrite =
      diff >= this.minVolumeStep || (this.phase === 'idle' && diff > 0.05);

    if (shouldWrite) {
      this.currentAppliedVolume = desired;
      this.recentWrites.push({ volume: desired, atMs: nowMs });
      return this.snapshot(desired);
    }

    return this.snapshot(null);
  }

  private updateSpeechGate(input: VoiceDuckingInput): void {
    const hasRms = typeof input.rms === 'number' && Number.isFinite(input.rms);
    if (hasRms) {
      const rms = input.rms!;
      if (!this.speechGateOpen) {
        this.speechGateOpen = rms >= this.speechOnRms || input.speaking === true;
      } else {
        this.speechGateOpen = rms >= this.speechOffRms || input.speaking === true;
      }
      return;
    }
    if (typeof input.speaking === 'boolean') {
      this.speechGateOpen = input.speaking;
    }
  }

  private pruneWrites(nowMs: number): void {
    const cutoff = nowMs - this.echoWindowMs;
    while (this.recentWrites.length > 0 && this.recentWrites[0].atMs < cutoff) {
      this.recentWrites.shift();
    }
  }

  private snapshot(targetVolume: number | null): VoiceDuckingStepResult {
    return {
      phase: this.phase,
      multiplier: this.multiplier,
      baseVolume: this.baseVolume,
      targetVolume,
      duckingActive: this.isDucking(),
      manualOverrideActive: this.manualOverrideActive,
    };
  }
}
