import { TICKS_PER_MS, TICKS_PER_SECOND } from './types';

export const RECONNECT_BACKOFF_BASE_MS = 1000;
export const RECONNECT_BACKOFF_CAP_MS = 8000;

/**
 * Exponential reconnect backoff: 1s -> 2s -> 4s -> 8s (capped).
 */
export function reconnectDelayMs(attempt: number): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(RECONNECT_BACKOFF_CAP_MS, RECONNECT_BACKOFF_BASE_MS * 2 ** Math.min(safeAttempt, 3));
}

export interface TimeSyncSample {
  clientSendMs: number;
  serverReceiveMs: number;
  serverTransmitMs: number;
  clientReceiveMs: number;
}

export interface TimeSyncResult {
  offsetMs: number; // serverTimeMs - localTimeMs
  rttMs: number;
}

export interface DriftConfig {
  deadbandSec: number; // |drift| <= deadband => speed 1.0, no action
  maxSpeedNudgeDriftSec: number; // deadband < |drift| <= max => speed nudge; > max => seek
  minSpeed: number;
  maxSpeed: number;
  speedGain: number; // proportional factor: speed = 1 + drift * speedGain
}

export const DEFAULT_DRIFT_CONFIG: DriftConfig = {
  deadbandSec: 0.15,
  maxSpeedNudgeDriftSec: 1.5,
  minSpeed: 0.94,
  maxSpeed: 1.06,
  speedGain: 0.08,
};

export interface DriftDecision {
  driftSec: number; // expectedPos - actualPos (> 0 means local player is behind)
  action: 'none' | 'speed' | 'seek';
  targetSpeed: number;
  targetPositionSec: number;
}

export interface PlaybackTimeline {
  isPlaying: boolean;
  anchorPositionTicks: number;
  anchorWhenServerMs: number;
  playlistItemId: string | null;
}

export interface SyncPlayServerCommand {
  GroupId: string;
  PlaylistItemId: string;
  When: string;
  PositionTicks?: number | null;
  Command: 'Unpause' | 'Pause' | 'Stop' | 'Seek';
  EmittedAt: string;
}

export interface ScheduledCommandPlan {
  command: SyncPlayServerCommand['Command'];
  playlistItemId: string;
  delayMs: number; // >= 0: wait this many ms on local clock before executing
  executeAtLocalMs: number;
  targetPositionSec: number | null;
}

/**
 * NTP-style server clock offset and RTT estimation from Jellyfin GET /GetUtcTime.
 * offset = ((t1 - t0) + (t2 - t3)) / 2
 * rtt = (t3 - t0) - (t2 - t1)
 */
export function computeTimeSyncSample(sample: TimeSyncSample): TimeSyncResult {
  const { clientSendMs: t0, serverReceiveMs: t1, serverTransmitMs: t2, clientReceiveMs: t3 } = sample;
  const rttMs = Math.max(0, (t3 - t0) - (t2 - t1));
  const offsetMs = ((t1 - t0) + (t2 - t3)) / 2;
  return { offsetMs, rttMs };
}

/**
 * Aggregate multiple time-sync samples by discarding outliers (highest RTT) and averaging best half.
 */
export function aggregateTimeSyncSamples(samples: TimeSyncSample[]): TimeSyncResult {
  if (samples.length === 0) {
    return { offsetMs: 0, rttMs: 0 };
  }
  const computed = samples.map(computeTimeSyncSample).sort((a, b) => a.rttMs - b.rttMs);
  const keepCount = Math.max(1, Math.ceil(computed.length / 2));
  const best = computed.slice(0, keepCount);
  const offsetMs = best.reduce((sum, s) => sum + s.offsetMs, 0) / best.length;
  const rttMs = best.reduce((sum, s) => sum + s.rttMs, 0) / best.length;
  return {
    offsetMs: Math.round(offsetMs),
    rttMs: Math.round(rttMs),
  };
}

export function ticksToSeconds(ticks: number): number {
  return ticks / TICKS_PER_SECOND;
}

export function secondsToTicks(seconds: number): number {
  return Math.max(0, Math.round(seconds * TICKS_PER_SECOND));
}

export function localToServerMs(localMs: number, serverTimeOffsetMs: number): number {
  return localMs + serverTimeOffsetMs;
}

export function serverToLocalMs(serverMs: number, serverTimeOffsetMs: number): number {
  return serverMs - serverTimeOffsetMs;
}

export function toServerIsoString(localMs: number, serverTimeOffsetMs: number): string {
  return new Date(localToServerMs(localMs, serverTimeOffsetMs)).toISOString();
}

/**
 * Compute expected playback position in seconds at localNowMs given the active SyncPlay timeline.
 */
export function computeExpectedPositionSec(
  timeline: PlaybackTimeline,
  localNowMs: number,
  serverTimeOffsetMs: number,
): number {
  const baseSec = ticksToSeconds(timeline.anchorPositionTicks);
  if (!timeline.isPlaying) {
    return Math.max(0, baseSec);
  }
  const nowServerMs = localToServerMs(localNowMs, serverTimeOffsetMs);
  const elapsedSec = (nowServerMs - timeline.anchorWhenServerMs) / 1000;
  return Math.max(0, baseSec + Math.max(0, elapsedSec));
}

/**
 * Plan how and when to execute an incoming Jellyfin SyncPlay SendCommand.
 * Matches jellyfin-web: commands with `When` in the future are scheduled for exact local time;
 * if `When` is already slightly in the past for an Unpause command, fast-forward target position
 * by the elapsed time so playback lands tightly in sync immediately.
 */
export function planSyncPlayCommand(
  cmd: SyncPlayServerCommand,
  localNowMs: number,
  serverTimeOffsetMs: number,
): ScheduledCommandPlan {
  const whenServerMs = Date.parse(cmd.When);
  const executeAtLocalMs = Number.isFinite(whenServerMs)
    ? serverToLocalMs(whenServerMs, serverTimeOffsetMs)
    : localNowMs;
  const rawDelayMs = executeAtLocalMs - localNowMs;
  const delayMs = Math.max(0, Math.round(rawDelayMs));

  let targetPositionSec: number | null =
    typeof cmd.PositionTicks === 'number' ? ticksToSeconds(cmd.PositionTicks) : null;

  if (cmd.Command === 'Unpause' && targetPositionSec !== null && rawDelayMs < 0) {
    // We received Unpause slightly after `When`; compensate immediately.
    targetPositionSec = Math.max(0, targetPositionSec + Math.abs(rawDelayMs) / 1000);
  }

  return {
    command: cmd.Command,
    playlistItemId: cmd.PlaylistItemId,
    delayMs,
    executeAtLocalMs: localNowMs + delayMs,
    targetPositionSec,
  };
}

/**
 * Compute drift correction action comparing expected SyncPlay position vs local mpv position.
 * Positive driftSec means local player is BEHIND expected position (needs speedup or forward seek).
 * Negative driftSec means local player is AHEAD of expected position (needs slowdown or backward seek).
 */
export function evaluateDrift(
  expectedPositionSec: number,
  actualPositionSec: number,
  config: DriftConfig = DEFAULT_DRIFT_CONFIG,
): DriftDecision {
  const driftSec = expectedPositionSec - actualPositionSec;
  const absDrift = Math.abs(driftSec);

  if (absDrift <= config.deadbandSec) {
    return {
      driftSec,
      action: 'none',
      targetSpeed: 1.0,
      targetPositionSec: expectedPositionSec,
    };
  }

  if (absDrift <= config.maxSpeedNudgeDriftSec) {
    const rawSpeed = 1.0 + driftSec * config.speedGain;
    const clampedSpeed = Math.max(config.minSpeed, Math.min(config.maxSpeed, rawSpeed));
    const roundedSpeed = Math.round(clampedSpeed * 1000) / 1000;
    return {
      driftSec,
      action: 'speed',
      targetSpeed: roundedSpeed,
      targetPositionSec: expectedPositionSec,
    };
  }

  return {
    driftSec,
    action: 'seek',
    targetSpeed: 1.0,
    targetPositionSec: Math.max(0, expectedPositionSec),
  };
}

/**
 * Pure SyncPlay state tracker used by the Electron SyncPlayManager and unit tests.
 */
export class SyncPlayEngine {
  private serverTimeOffsetMs = 0;
  private rttMs = 0;
  private stickyGroupId: string | null = null;
  private intentionalLeave = false;
  private timeline: PlaybackTimeline = {
    isPlaying: false,
    anchorPositionTicks: 0,
    anchorWhenServerMs: 0,
    playlistItemId: null,
  };
  private config: DriftConfig;

  constructor(config: DriftConfig = DEFAULT_DRIFT_CONFIG) {
    this.config = config;
  }

  /**
   * Mark a SyncPlay group as the active sticky room. Any non-intentional drop
   * (WS close, timeout, transient NotInGroup/GroupLeft) will auto-rejoin this room.
   */
  enterRoom(groupId: string): void {
    this.stickyGroupId = groupId;
    this.intentionalLeave = false;
  }

  /**
   * User explicitly clicked Leave Room — stops all automatic WebSocket/group rejoin.
   */
  markIntentionalLeave(): void {
    this.intentionalLeave = true;
    this.stickyGroupId = null;
    this.timeline = {
      isPlaying: false,
      anchorPositionTicks: 0,
      anchorWhenServerMs: 0,
      playlistItemId: null,
    };
  }

  /**
   * Confirmed server-side room closure (room no longer exists in GET /SyncPlay/List).
   */
  markRoomEnded(): void {
    this.stickyGroupId = null;
    this.timeline = {
      isPlaying: false,
      anchorPositionTicks: 0,
      anchorWhenServerMs: 0,
      playlistItemId: null,
    };
  }

  getStickyGroupId(): string | null {
    return this.stickyGroupId;
  }

  isIntentionalLeave(): boolean {
    return this.intentionalLeave;
  }

  shouldAutoRejoin(): boolean {
    return Boolean(this.stickyGroupId && !this.intentionalLeave);
  }

  getReconnectDelayMs(attempt: number): number {
    return reconnectDelayMs(attempt);
  }

  updateTimeSync(samples: TimeSyncSample[]): TimeSyncResult {
    const agg = aggregateTimeSyncSamples(samples);
    this.serverTimeOffsetMs = agg.offsetMs;
    this.rttMs = agg.rttMs;
    return agg;
  }

  getTimeSync(): TimeSyncResult {
    return { offsetMs: this.serverTimeOffsetMs, rttMs: this.rttMs };
  }

  getTimeline(): PlaybackTimeline {
    return { ...this.timeline };
  }

  setTimelineFromQueue(params: {
    playlistItemId: string | null;
    startPositionTicks: number;
    isPlaying: boolean;
    localNowMs: number;
  }): void {
    // Jellyfin sends a position sampled now. LastUpdate is the playlist edit
    // time and may predate the current playback position by hours.
    this.timeline = {
      isPlaying: params.isPlaying,
      anchorPositionTicks: params.startPositionTicks,
      anchorWhenServerMs: localToServerMs(params.localNowMs, this.serverTimeOffsetMs),
      playlistItemId: params.playlistItemId,
    };
  }

  /**
   * Freeze the active timeline while the group is Waiting/Paused/Idle so drift
   * checks cannot extrapolate against a stale pre-buffer or pre-seek anchor.
   */
  suspendTimeline(localNowMs = Date.now()): void {
    if (!this.timeline.isPlaying) return;
    this.timeline = {
      ...this.timeline,
      anchorPositionTicks: this.estimateServerPositionTicks(localNowMs),
      isPlaying: false,
    };
  }

  /**
   * Re-anchor a suspended timeline to the current local position when Jellyfin
   * transitions Waiting -> Playing (Reason: Ready) without a separate Unpause.
   */
  resumeTimelineAt(positionSec: number, localNowMs: number): void {
    if (this.timeline.isPlaying) return;
    this.timeline = {
      ...this.timeline,
      isPlaying: true,
      anchorPositionTicks: secondsToTicks(positionSec),
      anchorWhenServerMs: localToServerMs(localNowMs, this.serverTimeOffsetMs),
    };
  }

  applyCommand(cmd: SyncPlayServerCommand, localNowMs: number): ScheduledCommandPlan {
    const plan = planSyncPlayCommand(cmd, localNowMs, this.serverTimeOffsetMs);
    const whenServerMs = Number.isFinite(Date.parse(cmd.When))
      ? Date.parse(cmd.When)
      : localToServerMs(localNowMs, this.serverTimeOffsetMs);

    const posTicks =
      typeof cmd.PositionTicks === 'number'
        ? cmd.PositionTicks
        : this.estimateServerPositionTicks(serverToLocalMs(whenServerMs, this.serverTimeOffsetMs));

    if (cmd.Command === 'Unpause') {
      this.timeline = {
        isPlaying: true,
        anchorPositionTicks: posTicks,
        anchorWhenServerMs: whenServerMs,
        playlistItemId: cmd.PlaylistItemId || this.timeline.playlistItemId,
      };
    } else if (cmd.Command === 'Pause') {
      this.timeline = {
        isPlaying: false,
        anchorPositionTicks: posTicks,
        anchorWhenServerMs: whenServerMs,
        playlistItemId: cmd.PlaylistItemId || this.timeline.playlistItemId,
      };
    } else if (cmd.Command === 'Seek') {
      this.timeline = {
        ...this.timeline,
        anchorPositionTicks: posTicks,
        anchorWhenServerMs: whenServerMs,
        playlistItemId: cmd.PlaylistItemId || this.timeline.playlistItemId,
      };
    } else if (cmd.Command === 'Stop') {
      this.timeline = {
        isPlaying: false,
        anchorPositionTicks: 0,
        anchorWhenServerMs: whenServerMs,
        playlistItemId: null,
      };
    }

    return plan;
  }

  checkDrift(actualPositionSec: number, localNowMs: number, smoothRejoin = false): DriftDecision {
    if (!this.timeline.isPlaying) {
      return {
        driftSec: 0,
        action: 'none',
        targetSpeed: 1.0,
        targetPositionSec: actualPositionSec,
      };
    }
    const expected = computeExpectedPositionSec(
      this.timeline,
      localNowMs,
      this.serverTimeOffsetMs,
    );
    // A short server-side join handshake can leave an uninterrupted peer
    // slightly ahead. Recover that gap gradually without replaying frames.
    return evaluateDrift(expected, actualPositionSec, smoothRejoin
      ? { ...this.config, maxSpeedNudgeDriftSec: 4 }
      : this.config);
  }

  buildReadyPayload(params: {
    positionSec: number;
    isPlaying: boolean;
    playlistItemId: string;
    localNowMs: number;
  }): { When: string; PositionTicks: number; IsPlaying: boolean; PlaylistItemId: string } {
    return {
      When: toServerIsoString(params.localNowMs, this.serverTimeOffsetMs),
      PositionTicks: secondsToTicks(params.positionSec),
      IsPlaying: params.isPlaying,
      PlaylistItemId: params.playlistItemId,
    };
  }

  estimateServerPositionTicks(localNowMs: number): number {
    const sec = computeExpectedPositionSec(this.timeline, localNowMs, this.serverTimeOffsetMs);
    return Math.round(sec * TICKS_PER_MS * 1000);
  }
}
