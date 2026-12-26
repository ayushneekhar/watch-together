import { describe, expect, it } from 'vitest';
import {
  SyncPlayEngine,
  aggregateTimeSyncSamples,
  computeExpectedPositionSec,
  computeTimeSyncSample,
  evaluateDrift,
  planSyncPlayCommand,
  reconnectDelayMs,
  secondsToTicks,
  ticksToSeconds,
} from '../shared/syncplay-engine';

describe('SyncPlay time synchronization', () => {
  it('computes server offset and RTT from a single NTP sample', () => {
    // Server clock is +500ms ahead of client; network RTT is 60ms (30ms each way), server proc 10ms
    const res = computeTimeSyncSample({
      clientSendMs: 1000,
      serverReceiveMs: 1530,
      serverTransmitMs: 1540,
      clientReceiveMs: 1070,
    });
    expect(res.rttMs).toBe(60);
    expect(res.offsetMs).toBe(500);
  });

  it('discards high-RTT outliers when aggregating multiple samples', () => {
    const res = aggregateTimeSyncSamples([
      { clientSendMs: 1000, serverReceiveMs: 1520, serverTransmitMs: 1525, clientReceiveMs: 1045 }, // rtt 40, offset 500
      { clientSendMs: 2000, serverReceiveMs: 2525, serverTransmitMs: 2530, clientReceiveMs: 2055 }, // rtt 50, offset 500
      { clientSendMs: 3000, serverReceiveMs: 3900, serverTransmitMs: 3910, clientReceiveMs: 3500 }, // noisy spike: rtt 490, offset 655
      { clientSendMs: 4000, serverReceiveMs: 4520, serverTransmitMs: 4522, clientReceiveMs: 4042 }, // rtt 40, offset 500
    ]);
    expect(res.offsetMs).toBe(500);
    expect(res.rttMs).toBeLessThanOrEqual(45);
  });
});

describe('SyncPlay command scheduling and expected position', () => {
  it('schedules future Unpause command at exact local time', () => {
    const serverOffsetMs = 1000; // server is +1s ahead
    const localNowMs = 10_000; // server time is 11_000
    const whenIso = new Date(11_400).toISOString(); // 400ms in the future

    const plan = planSyncPlayCommand(
      {
        GroupId: 'g1',
        PlaylistItemId: 'p1',
        When: whenIso,
        PositionTicks: secondsToTicks(120),
        Command: 'Unpause',
        EmittedAt: new Date(11_000).toISOString(),
      },
      localNowMs,
      serverOffsetMs,
    );

    expect(plan.delayMs).toBe(400);
    expect(plan.executeAtLocalMs).toBe(10_400);
    expect(plan.targetPositionSec).toBeCloseTo(120, 3);
  });

  it('compensates target position when Unpause arrives after When', () => {
    const serverOffsetMs = 0;
    const localNowMs = 10_500;
    const whenIso = new Date(10_200).toISOString(); // 300ms in the past

    const plan = planSyncPlayCommand(
      {
        GroupId: 'g1',
        PlaylistItemId: 'p1',
        When: whenIso,
        PositionTicks: secondsToTicks(60),
        Command: 'Unpause',
        EmittedAt: whenIso,
      },
      localNowMs,
      serverOffsetMs,
    );

    expect(plan.delayMs).toBe(0);
    expect(plan.targetPositionSec).toBeCloseTo(60.3, 3);
  });

  it('computes advancing expected position while playing and frozen while paused', () => {
    const playingPos = computeExpectedPositionSec(
      {
        isPlaying: true,
        anchorPositionTicks: secondsToTicks(30),
        anchorWhenServerMs: 50_000,
        playlistItemId: 'p1',
      },
      55_000,
      200, // server is +200ms ahead => serverNow = 55_200 => elapsed = 5.2s
    );
    expect(playingPos).toBeCloseTo(35.2, 3);

    const pausedPos = computeExpectedPositionSec(
      {
        isPlaying: false,
        anchorPositionTicks: secondsToTicks(30),
        anchorWhenServerMs: 50_000,
        playlistItemId: 'p1',
      },
      99_000,
      200,
    );
    expect(pausedPos).toBeCloseTo(30, 3);
  });
});

describe('SyncPlay drift correction', () => {
  it('returns none inside deadband', () => {
    const d = evaluateDrift(100.0, 99.9);
    expect(d.action).toBe('none');
    expect(d.targetSpeed).toBe(1.0);
  });

  it('nudges speed up when slightly behind', () => {
    const d = evaluateDrift(100.6, 100.0);
    expect(d.action).toBe('speed');
    expect(d.driftSec).toBeCloseTo(0.6, 3);
    expect(d.targetSpeed).toBeGreaterThan(1.0);
    expect(d.targetSpeed).toBeLessThanOrEqual(1.06);
  });

  it('nudges speed down when slightly ahead', () => {
    const d = evaluateDrift(100.0, 100.7);
    expect(d.action).toBe('speed');
    expect(d.driftSec).toBeCloseTo(-0.7, 3);
    expect(d.targetSpeed).toBeLessThan(1.0);
    expect(d.targetSpeed).toBeGreaterThanOrEqual(0.94);
  });

  it('requests hard seek when drift exceeds threshold', () => {
    const d = evaluateDrift(120.0, 117.5);
    expect(d.action).toBe('seek');
    expect(d.targetSpeed).toBe(1.0);
    expect(d.targetPositionSec).toBeCloseTo(120.0, 3);
  });
});

describe('SyncPlayEngine stateful timeline', () => {
  it('tracks Unpause -> drift check -> Seek -> Pause transitions accurately', () => {
    const engine = new SyncPlayEngine();
    engine.updateTimeSync([
      { clientSendMs: 1000, serverReceiveMs: 1020, serverTransmitMs: 1020, clientReceiveMs: 1040 },
    ]);

    const t0 = 100_000;
    engine.applyCommand(
      {
        GroupId: 'g1',
        PlaylistItemId: 'pl-1',
        When: new Date(t0).toISOString(),
        PositionTicks: secondsToTicks(10),
        Command: 'Unpause',
        EmittedAt: new Date(t0).toISOString(),
      },
      t0,
    );

    // 5 seconds later, expected position is 15.0s; local player at 14.5s -> speed up
    const drift1 = engine.checkDrift(14.5, t0 + 5000);
    expect(drift1.action).toBe('speed');
    expect(drift1.driftSec).toBeCloseTo(0.5, 2);

    // Remote seek to 300s
    engine.applyCommand(
      {
        GroupId: 'g1',
        PlaylistItemId: 'pl-1',
        When: new Date(t0 + 6000).toISOString(),
        PositionTicks: secondsToTicks(300),
        Command: 'Seek',
        EmittedAt: new Date(t0 + 6000).toISOString(),
      },
      t0 + 6000,
    );

    const drift2 = engine.checkDrift(15.0, t0 + 6000);
    expect(drift2.action).toBe('seek');
    expect(drift2.targetPositionSec).toBeCloseTo(300, 2);

    // Remote pause at 302s
    engine.applyCommand(
      {
        GroupId: 'g1',
        PlaylistItemId: 'pl-1',
        When: new Date(t0 + 8000).toISOString(),
        PositionTicks: secondsToTicks(302),
        Command: 'Pause',
        EmittedAt: new Date(t0 + 8000).toISOString(),
      },
      t0 + 8000,
    );

    const drift3 = engine.checkDrift(302.0, t0 + 20_000);
    expect(drift3.action).toBe('none');
    expect(ticksToSeconds(engine.getTimeline().anchorPositionTicks)).toBeCloseTo(302, 2);
  });

  it('computes capped exponential reconnect backoff 1s -> 2s -> 4s -> 8s', () => {
    expect(reconnectDelayMs(0)).toBe(1000);
    expect(reconnectDelayMs(1)).toBe(2000);
    expect(reconnectDelayMs(2)).toBe(4000);
    expect(reconnectDelayMs(3)).toBe(8000);
    expect(reconnectDelayMs(4)).toBe(8000);
    expect(reconnectDelayMs(10)).toBe(8000);
    expect(reconnectDelayMs(-2)).toBe(1000);
  });

  it('tracks sticky room and intentionalLeave separately for auto-rejoin decisions', () => {
    const engine = new SyncPlayEngine();
    expect(engine.shouldAutoRejoin()).toBe(false);
    expect(engine.isIntentionalLeave()).toBe(false);

    engine.enterRoom('room-sticky');
    expect(engine.getStickyGroupId()).toBe('room-sticky');
    expect(engine.isIntentionalLeave()).toBe(false);
    expect(engine.shouldAutoRejoin()).toBe(true);

    // Explicit Leave Room permanently disables auto-rejoin until user joins another room
    engine.markIntentionalLeave();
    expect(engine.isIntentionalLeave()).toBe(true);
    expect(engine.getStickyGroupId()).toBeNull();
    expect(engine.shouldAutoRejoin()).toBe(false);

    // Joining a new room resets intentionalLeave
    engine.enterRoom('room-2');
    expect(engine.isIntentionalLeave()).toBe(false);
    expect(engine.shouldAutoRejoin()).toBe(true);
  });

  it('anchors PlayQueue timeline to localNowMs and supports smoothRejoin drift recovery', () => {
    const engine = new SyncPlayEngine();
    const t0 = 500_000;
    engine.setTimelineFromQueue({
      playlistItemId: 'pl-live',
      startPositionTicks: secondsToTicks(600),
      isPlaying: true,
      localNowMs: t0,
    });

    // 2 seconds later, expected position is 602s
    expect(ticksToSeconds(engine.estimateServerPositionTicks(t0 + 2000))).toBeCloseTo(602, 2);

    // 2.5s drift normally triggers hard seek, but smoothRejoin recovers gently via speed nudge
    expect(engine.checkDrift(599.5, t0 + 2000, false).action).toBe('seek');
    expect(engine.checkDrift(599.5, t0 + 2000, true).action).toBe('speed');
  });
});

it('holds future anchors and freezes the current position when Pause omits ticks', () => {
  const engine = new SyncPlayEngine();
  const cmd = {
    GroupId: 'g', PlaylistItemId: 'a', When: new Date(5000).toISOString(),
    EmittedAt: new Date(4000).toISOString(),
  };
  engine.applyCommand({ ...cmd, Command: 'Unpause', PositionTicks: secondsToTicks(20) }, 4000);
  expect(engine.estimateServerPositionTicks(4000)).toBe(secondsToTicks(20));
  engine.applyCommand({ ...cmd, Command: 'Pause', When: new Date(9000).toISOString() }, 9000);
  expect(engine.estimateServerPositionTicks(15000)).toBe(secondsToTicks(24));
});
