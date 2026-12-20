import { EventEmitter } from 'node:events';
import {
  createInactiveMpvHudVoiceState,
  type MpvHudAction,
  type MpvHudChat,
  type MpvHudReaction,
  type MpvHudToast,
  type MpvHudVoiceState,
} from '../shared/mpv-hud';
import {
  VoiceDuckingEngine,
  type VoiceDuckingInput,
  type VoiceDuckingStepResult,
} from '../shared/voice-ducking';

export interface MpvCompanionTarget extends EventEmitter {
  isRunning(): boolean;
  getState(): { volume?: number };
  setVolume(volume: number): Promise<void>;
  sendHudVoiceState(state: MpvHudVoiceState): Promise<void>;
  sendHudToast(toast: MpvHudToast): Promise<void>;
  sendHudReaction(reaction: MpvHudReaction): Promise<void>;
  sendHudChat(chat: MpvHudChat): Promise<void>;
}

export interface VoiceCompanionControllerOptions {
  autoDuckEnabled?: boolean;
  tickIntervalMs?: number;
  now?: () => number;
}

const DEFAULT_TICK_INTERVAL_MS = 40;

/**
 * Coordinates the bundled mpv Lua HUD script, in-player voice hotkeys, and
 * smooth automatic movie audio ducking inside the Electron main process.
 */
export class VoiceCompanionController extends EventEmitter {
  private readonly ducking: VoiceDuckingEngine;
  private readonly tickIntervalMs: number;
  private readonly now: () => number;

  private hudState: MpvHudVoiceState = createInactiveMpvHudVoiceState();
  private tickTimer: NodeJS.Timeout | null = null;
  private lastDuckingActive = false;

  private readonly onMpvReady = (): void => {
    const initialVol = this.mpv.getState().volume;
    if (typeof initialVol === 'number' && Number.isFinite(initialVol)) {
      this.ducking.onObservedVolume(initialVol, this.now());
    }
    if (this.hudState.active) {
      void this.mpv.sendHudVoiceState(this.buildEffectiveHudState());
    }
  };

  private readonly onMpvVolumeChanged = (volume: number): void => {
    this.ducking.onObservedVolume(volume, this.now());
  };

  private readonly onMpvHudAction = (action: MpvHudAction): void => {
    if (action.type === 'hud-ready') {
      if (this.hudState.active && this.mpv.isRunning()) {
        void this.mpv.sendHudVoiceState(this.buildEffectiveHudState());
      }
      return;
    }
    if (action.type === 'sub-cycle') {
      return;
    }
    this.emit('hotkey-action', action);
  };

  private readonly onMpvExit = (): void => {
    const hadPtt = this.hudState.pttActive;
    this.stopTickLoop();
    this.ducking.reset({ restoreVolume: false, initialVolume: 100 });
    this.lastDuckingActive = false;
    if (hadPtt) {
      this.hudState = { ...this.hudState, pttActive: false };
      this.emit('hotkey-action', { type: 'ptt-up' } satisfies MpvHudAction);
    }
  };

  constructor(
    private readonly mpv: MpvCompanionTarget,
    opts: VoiceCompanionControllerOptions = {},
  ) {
    super();
    this.tickIntervalMs = Math.max(15, opts.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS);
    this.now = opts.now ?? (() => Date.now());
    this.ducking = new VoiceDuckingEngine({
      enabled: opts.autoDuckEnabled ?? true,
      initialVolume: mpv.getState().volume ?? 100,
    });

    this.mpv.on('ready', this.onMpvReady);
    this.mpv.on('volume-changed', this.onMpvVolumeChanged);
    this.mpv.on('hud-action', this.onMpvHudAction);
    this.mpv.on('exit', this.onMpvExit);
  }

  getDuckingEngine(): VoiceDuckingEngine {
    return this.ducking;
  }

  setAutoDuckEnabled(enabled: boolean): void {
    const result = this.ducking.setEnabled(enabled, this.now());
    if (!enabled) {
      this.stopTickLoop();
    }
    this.applyDuckingResult(result);
  }

  syncHudState(next: MpvHudVoiceState): void {
    this.hudState = { ...next };

    if (!next.active) {
      this.stopTickLoop();
      const restore = this.ducking.reset({ restoreVolume: true, nowMs: this.now() });
      this.lastDuckingActive = false;
      if (restore !== null && this.mpv.isRunning()) {
        void this.mpv.setVolume(restore).catch(() => {});
      }
    }

    if (this.mpv.isRunning()) {
      void this.mpv.sendHudVoiceState(this.buildEffectiveHudState());
    }
  }

  pushHudToast(toast: MpvHudToast): void {
    if (!this.mpv.isRunning()) return;
    void this.mpv.sendHudToast(toast);
  }

  pushHudReaction(reaction: MpvHudReaction): void {
    if (!this.mpv.isRunning()) return;
    void this.mpv.sendHudReaction(reaction);
  }

  pushHudChat(chat: MpvHudChat): void {
    if (!this.mpv.isRunning()) return;
    void this.mpv.sendHudChat(chat);
  }

  reportPartnerAudio(sample: VoiceDuckingInput): void {
    if (!this.hudState.active || !this.mpv.isRunning()) {
      return;
    }
    const result = this.ducking.step(this.now(), sample);
    this.applyDuckingResult(result);
    if (this.ducking.needsTick()) {
      this.ensureTickLoop();
    } else {
      this.stopTickLoop();
    }
  }

  dispose(): void {
    this.stopTickLoop();
    const restore = this.ducking.reset({ restoreVolume: true, nowMs: this.now() });
    if (restore !== null && this.mpv.isRunning()) {
      void this.mpv.setVolume(restore).catch(() => {});
    }
    this.mpv.off('ready', this.onMpvReady);
    this.mpv.off('volume-changed', this.onMpvVolumeChanged);
    this.mpv.off('hud-action', this.onMpvHudAction);
    this.mpv.off('exit', this.onMpvExit);
  }

  private buildEffectiveHudState(): MpvHudVoiceState {
    return {
      ...this.hudState,
      duckingActive: this.ducking.isDucking(),
    };
  }

  private applyDuckingResult(result: VoiceDuckingStepResult): void {
    if (result.targetVolume !== null && this.mpv.isRunning()) {
      void this.mpv.setVolume(result.targetVolume).catch(() => {});
    }
    if (result.duckingActive !== this.lastDuckingActive) {
      this.lastDuckingActive = result.duckingActive;
      if (this.hudState.active && this.mpv.isRunning()) {
        void this.mpv.sendHudVoiceState(this.buildEffectiveHudState());
      }
    }
  }

  private ensureTickLoop(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      if (!this.hudState.active || !this.mpv.isRunning()) {
        this.stopTickLoop();
        return;
      }
      const result = this.ducking.step(this.now());
      this.applyDuckingResult(result);
      if (!this.ducking.needsTick()) {
        this.stopTickLoop();
      }
    }, this.tickIntervalMs);
    this.tickTimer.unref?.();
  }

  private stopTickLoop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }
}
