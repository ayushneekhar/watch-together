import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { JellyfinClient } from '../electron/jellyfin';
import { MpvController } from '../electron/mpv';
import { SyncPlayManager } from '../electron/syncplay';
import { TelemetryLogger } from '../electron/telemetry';
import { secondsToTicks } from '../shared/syncplay-engine';
import type { PlayerState } from '../shared/types';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createFakeSyncPlayHarness() {
  const jf = new EventEmitter() as EventEmitter & {
    getAccessToken: () => string;
    getUtcTime: ReturnType<typeof vi.fn>;
    syncPlayList: ReturnType<typeof vi.fn>;
    syncPlayJoin: ReturnType<typeof vi.fn>;
    syncPlaySeek: ReturnType<typeof vi.fn>;
    syncPlayReady: ReturnType<typeof vi.fn>;
    syncPlayBuffering: ReturnType<typeof vi.fn>;
    syncPlayPing: ReturnType<typeof vi.fn>;
    getSessions: ReturnType<typeof vi.fn>;
    connectWebSocket: ReturnType<typeof vi.fn>;
    disconnectWebSocket: ReturnType<typeof vi.fn>;
  };
  jf.getAccessToken = () => 'tok-amrita';
  jf.getUtcTime = vi.fn().mockImplementation(async () => {
    const iso = new Date().toISOString();
    return { RequestReceptionTime: iso, ResponseTransmissionTime: iso };
  });
  jf.syncPlayList = vi.fn().mockResolvedValue([
    {
      groupId: 'g-1',
      groupName: 'Watch Together',
      state: 'Playing',
      participants: ['amrita', 'ayush'],
      lastUpdatedAt: new Date().toISOString(),
    },
  ]);
  jf.syncPlayJoin = vi.fn().mockResolvedValue(undefined);
  jf.syncPlaySeek = vi.fn().mockResolvedValue(undefined);
  jf.syncPlayReady = vi.fn().mockResolvedValue(undefined);
  jf.syncPlayBuffering = vi.fn().mockResolvedValue(undefined);
  jf.syncPlayPing = vi.fn().mockResolvedValue(undefined);
  jf.getSessions = vi.fn().mockResolvedValue([]);
  jf.connectWebSocket = vi.fn();
  jf.disconnectWebSocket = vi.fn();

  const pState: PlayerState = {
    running: true,
    itemId: 'item-1',
    itemTitle: 'Episode 1',
    sourceMode: 'local',
    filePath: '/tmp/ep1.mkv',
    paused: false,
    positionSec: 35.6,
    durationSec: 1200,
    speed: 1.0,
    buffering: false,
    tracks: [],
    activeAudioId: 1,
    activeSubId: null,
    mpvAvailable: true,
    mpvPath: '/usr/bin/mpv',
  };

  let pendingLocalSeek = false;
  const mpv = new EventEmitter() as EventEmitter & {
    getState: () => PlayerState;
    isRunning: () => boolean;
    hasPendingLocalSeek: () => boolean;
    setPause: ReturnType<typeof vi.fn>;
    seek: ReturnType<typeof vi.fn>;
    setSpeed: ReturnType<typeof vi.fn>;
    showOsd: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    setPendingLocalSeek: (v: boolean) => void;
  };
  mpv.getState = () => ({ ...pState });
  mpv.isRunning = () => pState.running;
  mpv.hasPendingLocalSeek = () => pendingLocalSeek;
  mpv.setPendingLocalSeek = (v: boolean) => {
    pendingLocalSeek = v;
  };
  mpv.setPause = vi.fn().mockImplementation(async (paused: boolean) => {
    pState.paused = paused;
  });
  mpv.seek = vi.fn().mockImplementation(async (sec: number) => {
    pState.positionSec = sec;
  });
  mpv.setSpeed = vi.fn().mockImplementation(async (speed: number) => {
    pState.speed = speed;
  });
  mpv.showOsd = vi.fn().mockResolvedValue(undefined);
  mpv.stop = vi.fn().mockResolvedValue(undefined);

  const downloads = {
    findCompletedByItemId: vi.fn().mockReturnValue(undefined),
    syncDirtyProgress: vi.fn().mockResolvedValue({ synced: 0, failed: 0 }),
    updateLocalProgress: vi.fn(),
  };

  const storage = {
    getSecrets: () => ({ username: 'amrita', deviceId: 'dev-1' }),
    getSettings: () => ({ autoJoinGroup: true, autoStreamOnFastConnection: false }),
  };

  const mgr = new SyncPlayManager(
    jf as never,
    mpv as never,
    downloads as never,
    storage as never,
  );

  return { jf, mpv, pState, mgr };
}

describe('Telemetry-driven SyncPlay & WS resilience fixes', () => {
  it('does not let runDriftCheck snap back a local user seek during mpv debounce or WAN seek flight', async () => {
    const { jf, mpv, pState, mgr } = createFakeSyncPlayHarness();

    // Put manager in an active Playing SyncPlay room at ~35.6s
    await mgr.joinGroup('g-1');
    jf.emit('syncplay-command', {
      GroupId: 'g-1',
      PlaylistItemId: 'pl-1',
      When: new Date().toISOString(),
      PositionTicks: secondsToTicks(35.6),
      Command: 'Unpause',
      EmittedAt: new Date().toISOString(),
    });
    await new Promise((r) => setTimeout(r, 25));
    mpv.seek.mockClear();

    // 1. User jumps +12s in mpv (28.9 -> 47.8s): mpv immediately emits local-seek-start
    pState.positionSec = 47.8;
    mpv.setPendingLocalSeek(true);
    mpv.emit('local-seek-start');

    // Drift check fires during mpv's 120ms debounce window — must NOT yank player back!
    const runDrift = (mgr as unknown as { runDriftCheck: () => Promise<void> }).runDriftCheck.bind(mgr);
    await runDrift();
    expect(mpv.seek).not.toHaveBeenCalled();

    // 2. 120ms debounce finishes and emits user-seek; POST /SyncPlay/Seek is slow in flight
    let resolveSeek!: () => void;
    jf.syncPlaySeek.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveSeek = resolve;
        }),
    );
    mpv.setPendingLocalSeek(false);
    mpv.emit('user-seek', 47.8);
    expect(jf.syncPlaySeek).toHaveBeenCalledWith(secondsToTicks(47.8));

    // Drift check fires while POST /SyncPlay/Seek is still in flight — still must NOT snap back!
    await runDrift();
    expect(mpv.seek).not.toHaveBeenCalled();

    resolveSeek();

    // 3. Once Jellyfin echoes Seek back, guard clears and normal drift detection resumes
    jf.emit('syncplay-command', {
      GroupId: 'g-1',
      PlaylistItemId: 'pl-1',
      When: new Date().toISOString(),
      PositionTicks: secondsToTicks(47.8),
      Command: 'Seek',
      EmittedAt: new Date().toISOString(),
    });
    await new Promise((r) => setTimeout(r, 25));

    // Simulate genuine large drift afterwards (not from a local seek) -> drift check corrects it
    pState.positionSec = 55.0;
    await runDrift();
    expect(mpv.seek).toHaveBeenCalled();
  });

  it('MpvController guards local seek immediately on IPC seek event and ignores remote seeks', async () => {
    const mpv = new MpvController();
    // Simulate running mpv state cleanly
    (mpv as unknown as { proc: object; state: PlayerState }).proc = { killed: false };
    (mpv as unknown as { state: PlayerState }).state.running = true;
    (mpv as unknown as { state: PlayerState }).state.positionSec = 47.8;
    (mpv as unknown as { remoteSuppressUntilMs: number }).remoteSuppressUntilMs = 0;

    let localSeekStartCount = 0;
    const userSeeks: number[] = [];
    mpv.on('local-seek-start', () => localSeekStartCount++);
    mpv.on('user-seek', (sec: number) => userSeeks.push(sec));

    const handleIpcData = (
      mpv as unknown as { handleIpcData: (chunk: string) => void }
    ).handleIpcData.bind(mpv);

    // Local seek event arrives -> immediately sets hasPendingLocalSeek() and emits local-seek-start
    handleIpcData('{"event":"seek"}\n');
    expect(localSeekStartCount).toBe(1);
    expect(mpv.hasPendingLocalSeek()).toBe(true);

    // After 120ms debounce -> emits user-seek and clears pending guard
    await new Promise((r) => setTimeout(r, 150));
    expect(userSeeks).toEqual([47.8]);
    expect(mpv.hasPendingLocalSeek()).toBe(false);

    // Remote seek suppression -> must NOT emit local-seek-start or user-seek
    (mpv as unknown as { remoteSuppressUntilMs: number }).remoteSuppressUntilMs = Date.now() + 1500;
    handleIpcData('{"event":"seek"}\n');
    expect(localSeekStartCount).toBe(1);
    expect(mpv.hasPendingLocalSeek()).toBe(false);
  });

  it('skips redundant GET /Sessions enrichment polling while already inside a SyncPlay room', async () => {
    const { jf, mgr } = createFakeSyncPlayHarness();

    // Outside a room -> calls /Sessions to enrich Join Room banner
    await mgr.refreshGroups();
    expect(jf.syncPlayList).toHaveBeenCalledTimes(1);
    expect(jf.getSessions).toHaveBeenCalledTimes(1);

    // Join room -> subsequent refreshGroups() skips /Sessions completely
    await mgr.joinGroup('g-1');
    jf.getSessions.mockClear();
    jf.syncPlayList.mockClear();

    await mgr.refreshGroups();
    expect(jf.syncPlayList).toHaveBeenCalledTimes(1);
    expect(jf.getSessions).not.toHaveBeenCalled();
  });

  it('tolerates 1 missed WS ping (logs ws.pong_slow) and only terminates after 2 consecutive missed pings', async () => {
    const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-ws-pong-test-'));
    cleanups.push(() => fs.rmSync(logsDir, { recursive: true, force: true }));

    const telemetry = new TelemetryLogger({
      logsDir,
      appVersion: '0.3.9',
      user: 'amrita',
      autoStart: false,
    });

    // Mode 1: Drop first ping, answer second ping with a message -> connection stays alive!
    let mode: 'recover-on-second' | 'dead' = 'recover-on-second';
    let pingCount = 0;

    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', autoPong: false });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const addr = wss.address();
    if (!addr || typeof addr === 'string') throw new Error('Invalid WSS address');
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const client of wss.clients) {
            client.terminate();
          }
          wss.close(() => resolve());
        }),
    );

    // Drop exactly one ping, then use real server traffic to prove liveness.
    wss.on('connection', (ws) => {
      ws.on('ping', () => {
        pingCount++;
        if (mode === 'recover-on-second' && pingCount >= 2) {
          ws.send(JSON.stringify({ MessageType: 'KeepAlive' }));
        }
      });
    });

    const jf = new JellyfinClient({ wsHeartbeatIntervalMs: 60, wsMaxMissedPongs: 2 });
    jf.setTelemetry(telemetry);
    jf.configure({
      serverUrl: `http://127.0.0.1:${addr.port}`,
      deviceId: 'dev-test',
      accessToken: 'tok-test',
    });
    cleanups.push(() => jf.disconnectWebSocket());

    const wsStates: boolean[] = [];
    jf.on('ws-state', (connected: boolean) => wsStates.push(connected));

    jf.connectWebSocket();
    // Seeing a third ping proves the client processed the second ping's reply.
    await vi.waitFor(() => expect(pingCount).toBeGreaterThanOrEqual(3), { timeout: 3000 });
    expect(jf.wsConnected).toBe(true);
    expect(wsStates).toEqual([true]);

    jf.disconnectWebSocket();

    // Mode 2: Dead/blackholed socket -> terminates after 2 missed pings
    mode = 'dead';
    const jfDead = new JellyfinClient({ wsHeartbeatIntervalMs: 50, wsMaxMissedPongs: 2 });
    jfDead.setTelemetry(telemetry);
    jfDead.configure({
      serverUrl: `http://127.0.0.1:${addr.port}`,
      deviceId: 'dev-test-2',
      accessToken: 'tok-test',
    });
    cleanups.push(() => jfDead.disconnectWebSocket());

    const closedPromise = new Promise<void>((resolve) => {
      jfDead.on('ws-state', (connected: boolean) => {
        if (!connected) resolve();
      });
    });
    jfDead.connectWebSocket();
    await closedPromise;

    const loggedEvents = fs
      .readFileSync(path.join(logsDir, 'upload-queue.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { ev: string; data?: Record<string, unknown> });

    expect(loggedEvents.some((e) => e.ev === 'ws.pong_slow')).toBe(true);
    const timeoutEv = loggedEvents.find((e) => e.ev === 'ws.pong_timeout');
    expect(timeoutEv).toBeDefined();
    expect(timeoutEv?.data?.missedPongs).toBe(2);
  });
});

it('debounces repeated mpv seek events and clears load listeners on timeout', async () => {
  vi.useFakeTimers();
  try {
    const mpv = new MpvController();
    const ipc = mpv as unknown as { handleIpcData: (data: string) => void; state: PlayerState; proc: object };
    ipc.proc = { killed: false };
    ipc.state.running = true;
    const seek = vi.fn();
    mpv.on('user-seek', seek);
    for (const pos of [20, 30, 40]) {
      ipc.state.positionSec = pos;
      ipc.handleIpcData('{"event":"seek"}\n');
      await vi.advanceTimersByTimeAsync(60);
    }
    await vi.advanceTimersByTimeAsync(120);
    expect(seek).toHaveBeenCalledTimes(1);
    expect(seek).toHaveBeenCalledWith(40);
    const failure = expect(mpv.waitUntilReady(10)).rejects.toThrow('Timed out');
    await vi.advanceTimersByTimeAsync(10);
    await failure;
    expect(mpv.listenerCount('exit')).toBe(0);
    expect(mpv.listenerCount('ready')).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
