import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceCompanionController, type MpvCompanionTarget } from '../electron/voice-companion';
import { createInactiveMpvHudVoiceState, type MpvHudAction } from '../shared/mpv-hud';
import { VoiceDuckingEngine } from '../shared/voice-ducking';

afterEach(() => {
  vi.useRealTimers();
});

describe('VoiceDuckingEngine', () => {
  it('smoothly attacks over ~80ms, holds for ~900ms without pumping, and smoothly releases over ~400ms', () => {
    const engine = new VoiceDuckingEngine({
      enabled: true,
      duckFactor: 0.67,
      attackMs: 80,
      holdMs: 900,
      releaseMs: 400,
      initialVolume: 100,
    });

    // Idle baseline
    let res = engine.step(1000, { rms: 0.001 });
    expect(res.phase).toBe('idle');
    expect(res.multiplier).toBe(1);
    expect(res.targetVolume).toBeNull();
    expect(res.duckingActive).toBe(false);

    // Speech begins at t=1100 -> enters attacking without jumping instantly
    res = engine.step(1100, { rms: 0.05 });
    expect(res.phase).toBe('attacking');
    expect(res.multiplier).toBe(1);
    expect(res.targetVolume).toBeNull();

    // Halfway through 80ms attack (t=1140)
    res = engine.step(1140, { rms: 0.05 });
    expect(res.phase).toBe('attacking');
    expect(res.multiplier).toBeCloseTo(0.835, 3);
    expect(res.targetVolume).toBeCloseTo(83.5, 1);
    expect(res.duckingActive).toBe(true);

    // Attack finishes at t=1180 -> fully ducked to 67% (-33%)
    res = engine.step(1180, { rms: 0.05 });
    expect(res.phase).toBe('holding');
    expect(res.multiplier).toBeCloseTo(0.67, 4);
    expect(res.targetVolume).toBe(67);
    expect(res.duckingActive).toBe(true);

    // Speech stops at t=1220 -> stays in holding through speech pause (no pumping!)
    res = engine.step(1220, { rms: 0.0 });
    expect(res.phase).toBe('holding');
    expect(res.multiplier).toBeCloseTo(0.67, 4);
    expect(res.targetVolume).toBeNull();

    // Still holding at t=2040 (860ms after last speech at t=1180)
    res = engine.step(2040, { rms: 0.0 });
    expect(res.phase).toBe('holding');
    expect(res.multiplier).toBeCloseTo(0.67, 4);
    expect(res.targetVolume).toBeNull();

    // Hold expires at t=2080 (900ms since lastSpeechAtMs=1180) -> enters releasing
    res = engine.step(2080, { rms: 0.0 });
    expect(res.phase).toBe('releasing');
    expect(res.multiplier).toBeCloseTo(0.67, 4);

    // Halfway through 400ms release (t=2280)
    res = engine.step(2280, { rms: 0.0 });
    expect(res.phase).toBe('releasing');
    expect(res.multiplier).toBeCloseTo(0.835, 3);
    expect(res.targetVolume).toBeCloseTo(83.5, 1);

    // Release completes at t=2480 -> restored cleanly to exact pre-duck volume 100
    res = engine.step(2480, { rms: 0.0 });
    expect(res.phase).toBe('idle');
    expect(res.multiplier).toBe(1);
    expect(res.targetVolume).toBe(100);
    expect(res.duckingActive).toBe(false);
  });

  it('applies Schmitt-trigger RMS hysteresis so borderline speech does not chatter', () => {
    const engine = new VoiceDuckingEngine({
      speechOnRms: 0.02,
      speechOffRms: 0.012,
      attackMs: 80,
      holdMs: 900,
      releaseMs: 400,
      initialVolume: 80,
    });

    // Below on-threshold (0.016 < 0.02) stays idle
    expect(engine.step(100, { rms: 0.016 }).phase).toBe('idle');

    // Crosses on-threshold -> opens speech gate
    engine.step(200, { rms: 0.025 });
    const ducked = engine.step(280, { rms: 0.025 });
    expect(ducked.phase).toBe('holding');
    expect(ducked.targetVolume).toBeCloseTo(53.6, 1);

    // Dips to 0.015 (between off=0.012 and on=0.02): gate MUST remain open and refresh hold!
    engine.step(900, { rms: 0.015 });
    // 800ms after t=900 (t=1700), even if silent now, still within 900ms hold
    const stillHolding = engine.step(1700, { rms: 0.0 });
    expect(stillHolding.phase).toBe('holding');

    // Only releases after full 900ms of silence below 0.012 (t=1800+)
    const releasing = engine.step(1840, { rms: 0.0 });
    expect(releasing.phase).toBe('releasing');
    expect(releasing.multiplier).toBeGreaterThan(0.67);
  });

  it('ignores single-tick transient clicks and smoothly re-attacks if partner speaks mid-release', () => {
    const engine = new VoiceDuckingEngine({
      attackMs: 80,
      holdMs: 900,
      releaseMs: 400,
      initialVolume: 100,
    });

    // Transient 20ms click before any attenuation happened returns straight to idle
    engine.step(100, { rms: 0.05 });
    const afterBlip = engine.step(120, { rms: 0.0 });
    expect(afterBlip.phase).toBe('idle');
    expect(afterBlip.targetVolume).toBeNull();

    // Real speech -> full duck -> wait until midway through release
    engine.step(500, { rms: 0.05 });
    engine.step(580, { rms: 0.05 }); // full duck at 0.67
    engine.step(1480, { rms: 0.0 }); // hold ends
    const midRelease = engine.step(1680, { rms: 0.0 }); // halfway back (~0.835)
    expect(midRelease.phase).toBe('releasing');
    expect(midRelease.multiplier).toBeCloseTo(0.835, 2);

    // Partner speaks again mid-release -> smoothly re-ducks from 0.835 back to 0.67 (no jump!)
    const reAttack = engine.step(1700, { rms: 0.05 });
    expect(reAttack.phase).toBe('attacking');
    expect(reAttack.multiplier).toBeLessThan(midRelease.multiplier);
    expect(reAttack.multiplier).toBeGreaterThan(0.67);

    const backToDuck = engine.step(1740, { rms: 0.05 });
    expect(backToDuck.phase).toBe('holding');
    expect(backToDuck.multiplier).toBeCloseTo(0.67, 4);
  });

  it('ignores asynchronous mpv property-change echoes of our own ducking writes', () => {
    const engine = new VoiceDuckingEngine({ initialVolume: 100 });

    engine.step(1000, { rms: 0.05 });
    const step1 = engine.step(1040, { rms: 0.05 }); // writes 83.5
    const step2 = engine.step(1080, { rms: 0.05 }); // writes 67.0
    expect(step1.targetVolume).toBeCloseTo(83.5, 1);
    expect(step2.targetVolume).toBe(67);

    // Delayed echoes arrive asynchronously from mpv IPC
    expect(engine.onObservedVolume(83.5, 1100).manualChange).toBe(false);
    expect(engine.onObservedVolume(67.0, 1120).manualChange).toBe(false);
    expect(engine.getBaseVolume()).toBe(100);

    // Silence restores exact 100
    engine.step(1980, { rms: 0.0 });
    const restored = engine.step(2380, { rms: 0.0 });
    expect(restored.targetVolume).toBe(100);
  });

  it('never clobbers manual volume reductions mid-duck and restores proportionally', () => {
    const engine = new VoiceDuckingEngine({ initialVolume: 100, duckFactor: 0.67 });

    // Duck 100 -> 67
    engine.step(1000, { rms: 0.05 });
    engine.step(1080, { rms: 0.05 });
    expect(engine.onObservedVolume(67, 1090).manualChange).toBe(false);

    // User manually turns movie DOWN from 67 -> 50 while partner is speaking
    const manual = engine.onObservedVolume(50, 1200);
    expect(manual.manualChange).toBe(true);
    expect(manual.manualOverrideActive).toBe(false);
    expect(manual.baseVolume).toBeCloseTo(50 / 0.67, 2);

    // While partner keeps speaking, ducker MUST NOT clobber 50 back to 67
    const whileTalking = engine.step(1300, { rms: 0.05 });
    expect(whileTalking.targetVolume).toBeNull();

    // When partner stops talking, smoothly restores to the proportionally quieter base (~74.6)
    engine.step(2200, { rms: 0.0 }); // hold ends
    const restored = engine.step(2600, { rms: 0.0 });
    expect(restored.phase).toBe('idle');
    expect(restored.targetVolume).toBeCloseTo(74.6, 1);
  });

  it('never pulls volume down or boosts past 100 when user raises volume high mid-duck', () => {
    const engine = new VoiceDuckingEngine({ initialVolume: 100, duckFactor: 0.67 });

    // Duck 100 -> 67
    engine.step(1000, { rms: 0.05 });
    engine.step(1080, { rms: 0.05 });

    // User cranks movie UP to 95 mid-duck (95 / 0.67 > 100 ceiling)
    const manual = engine.onObservedVolume(95, 1150);
    expect(manual.manualChange).toBe(true);
    expect(manual.manualOverrideActive).toBe(true);
    expect(manual.baseVolume).toBe(95);

    // Must NOT pull 95 back down while partner keeps talking
    expect(engine.step(1300, { rms: 0.05 }).targetVolume).toBeNull();

    // When silence returns, must NOT blast up to 130 — stays right at 95!
    engine.step(2200, { rms: 0.0 });
    const afterRelease = engine.step(2600, { rms: 0.0 });
    expect(afterRelease.phase).toBe('idle');
    expect(afterRelease.targetVolume).toBeNull();
    expect(afterRelease.manualOverrideActive).toBe(false);

    // Subsequent speech cycle smoothly ducks from the new base volume 95
    engine.step(3000, { rms: 0.05 });
    const nextDuck = engine.step(3080, { rms: 0.05 });
    expect(nextDuck.targetVolume).toBeCloseTo(95 * 0.67, 1);
  });

  it('respects user muting mpv to 0 mid-duck without unmuting on silence', () => {
    const engine = new VoiceDuckingEngine({ initialVolume: 80, duckFactor: 0.67 });

    engine.step(1000, { rms: 0.05 });
    engine.step(1080, { rms: 0.05 });

    const muted = engine.onObservedVolume(0, 1150);
    expect(muted.manualChange).toBe(true);
    expect(muted.baseVolume).toBe(0);
    expect(muted.manualOverrideActive).toBe(true);

    // Must remain at 0 through silence and release
    engine.step(2050, { rms: 0.0 });
    const afterRelease = engine.step(2500, { rms: 0.0 });
    expect(afterRelease.phase).toBe('idle');
    expect(afterRelease.targetVolume).toBeNull();
    expect(engine.getBaseVolume()).toBe(0);
  });

  it('immediately restores exact pre-duck volume when auto-duck is toggled off mid-duck', () => {
    const engine = new VoiceDuckingEngine({ enabled: true, initialVolume: 85, duckFactor: 0.67 });

    engine.step(1000, { rms: 0.05 });
    const ducked = engine.step(1080, { rms: 0.05 });
    expect(ducked.targetVolume).toBeCloseTo(57.0, 1);

    // Toggle off mid-duck -> restores exact pre-duck volume 85
    const disabled = engine.setEnabled(false, 1200);
    expect(disabled.phase).toBe('idle');
    expect(disabled.multiplier).toBe(1);
    expect(disabled.targetVolume).toBe(85);
    expect(disabled.duckingActive).toBe(false);

    // Further speech while disabled does nothing
    const ignored = engine.step(1500, { rms: 0.08, speaking: true });
    expect(ignored.phase).toBe('idle');
    expect(ignored.targetVolume).toBeNull();
  });

  it('does not overwrite manual override volume when toggled off mid-duck', () => {
    const engine = new VoiceDuckingEngine({ enabled: true, initialVolume: 100, duckFactor: 0.67 });

    engine.step(1000, { rms: 0.05 });
    engine.step(1080, { rms: 0.05 });
    engine.onObservedVolume(92, 1120); // manual override at 92

    const disabled = engine.setEnabled(false, 1200);
    expect(disabled.targetVolume).toBeNull();
    expect(disabled.phase).toBe('idle');
    expect(engine.getBaseVolume()).toBe(92);
  });
});

describe('VoiceCompanionController', () => {
  function createMockMpv(initialVolume = 100) {
    const emitter = new EventEmitter() as MpvCompanionTarget & {
      running: boolean;
      volume: number;
      setVolume: ReturnType<typeof vi.fn>;
      sendHudVoiceState: ReturnType<typeof vi.fn>;
      sendHudToast: ReturnType<typeof vi.fn>;
      sendHudReaction: ReturnType<typeof vi.fn>;
      sendHudChat: ReturnType<typeof vi.fn>;
    };
    emitter.running = true;
    emitter.volume = initialVolume;
    emitter.isRunning = () => emitter.running;
    emitter.getState = () => ({ volume: emitter.volume });
    emitter.setVolume = vi.fn(async (vol: number) => {
      emitter.volume = vol;
    });
    emitter.sendHudVoiceState = vi.fn(async () => {});
    emitter.sendHudToast = vi.fn(async () => {});
    emitter.sendHudReaction = vi.fn(async () => {});
    emitter.sendHudChat = vi.fn(async () => {});
    return emitter;
  }

  it('syncs HUD state on hud-ready, forwards hotkey actions, and auto-releases PTT on mpv exit', () => {
    const mpv = createMockMpv(90);
    const controller = new VoiceCompanionController(mpv, { autoDuckEnabled: true });
    const actions: MpvHudAction[] = [];
    controller.on('hotkey-action', (a: MpvHudAction) => actions.push(a));

    controller.syncHudState({
      ...createInactiveMpvHudVoiceState(),
      active: true,
      pttActive: true,
      partnerName: 'Amrita',
      partnerConnected: true,
      partnerCount: 1,
    });
    expect(mpv.sendHudVoiceState).toHaveBeenCalledTimes(1);

    // hud-ready from Lua script re-pushes active voice state instead of emitting hotkey-action
    mpv.emit('hud-action', { type: 'hud-ready' } satisfies MpvHudAction);
    expect(mpv.sendHudVoiceState).toHaveBeenCalledTimes(2);
    expect(actions).toHaveLength(0);

    // Hotkey actions pass through to renderer
    mpv.emit('hud-action', { type: 'mic-toggle' } satisfies MpvHudAction);
    mpv.emit('hud-action', { type: 'reaction', slot: 2 } satisfies MpvHudAction);
    expect(actions).toEqual([
      { type: 'mic-toggle' },
      { type: 'reaction', slot: 2 },
    ]);

    // mpv exits while PTT is held -> automatically emits ptt-up safety release
    mpv.running = false;
    mpv.emit('exit');
    expect(actions[actions.length - 1]).toEqual({ type: 'ptt-up' });

    controller.dispose();
  });

  it('smoothly ducks mpv volume on partner audio and restores on silence or voice leave', () => {
    vi.useFakeTimers();
    let now = 1000;
    const mpv = createMockMpv(100);
    const controller = new VoiceCompanionController(mpv, {
      autoDuckEnabled: true,
      tickIntervalMs: 40,
      now: () => now,
    });

    controller.syncHudState({
      ...createInactiveMpvHudVoiceState(),
      active: true,
      partnerName: 'Ayush',
      partnerConnected: true,
      partnerCount: 1,
    });

    // Partner starts talking
    controller.reportPartnerAudio({ rms: 0.05, speaking: false });
    now += 40;
    vi.advanceTimersByTime(40);
    now += 40;
    vi.advanceTimersByTime(40);

    // Reaches ~67% volume
    expect(mpv.volume).toBeCloseTo(67, 1);

    // Leaving voice mid-duck immediately restores exact pre-duck volume (100)
    controller.syncHudState(createInactiveMpvHudVoiceState());
    expect(mpv.volume).toBe(100);

    controller.dispose();
  });
});
