import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { SyncPlayManager } from '../electron/syncplay';
import {
  enrichSyncPlayGroups,
  getRoomLocalCopyBadge,
  type RawJellyfinSession,
} from '../shared/syncplay-enrichment';
import { secondsToTicks } from '../shared/syncplay-engine';
import {
  TICKS_PER_SECOND,
  type DownloadEntry,
  type PlaybackStoppedEvent,
  type SyncPlayGroupInfo,
} from '../shared/types';

function makeDownloadEntry(overrides: Partial<DownloadEntry>): DownloadEntry {
  return {
    id: 'dl-1',
    itemId: 'item-1',
    title: 'Episode 2',
    itemType: 'Episode',
    quality: '1080p',
    status: 'completed',
    downloadedBytes: 1_000_000,
    totalBytes: 1_000_000,
    speedBytesPerSec: 0,
    filePath: '/tmp/ep2.mkv',
    partPath: '',
    subtitles: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('Enriched in-app SyncPlay room banner & local copy status', () => {
  it('enriches open room with partner NowPlayingItem from Jellyfin /Sessions', () => {
    const groups: SyncPlayGroupInfo[] = [
      {
        groupId: 'g-1',
        groupName: 'Watch Together',
        state: 'Playing',
        participants: ['ayush'],
        lastUpdatedAt: '2026-12-04T08:00:00Z',
      },
    ];
    const sessions: RawJellyfinSession[] = [
      {
        UserName: 'ayush',
        NowPlayingItem: {
          Id: 'ep-sev-202',
          Name: 'Goodbye, Mrs. Selvig',
          Type: 'Episode',
          SeriesId: 'ser-sev',
          SeriesName: 'Severance',
          ParentIndexNumber: 2,
          IndexNumber: 2,
        },
        PlayState: { IsPaused: false },
      },
    ];

    const enriched = enrichSyncPlayGroups(groups, sessions, 'amrita');
    expect(enriched[0]?.watchingUser).toBe('Ayush');
    expect(enriched[0]?.currentItemId).toBe('ep-sev-202');
    expect(enriched[0]?.currentItemTitle).toBe('Severance · S02E02');
    expect(enriched[0]?.currentEpisodeCode).toBe('S02E02');
  });

  it('enriches movie sessions and prefers partner session over self', () => {
    const groups: SyncPlayGroupInfo[] = [
      {
        groupId: 'g-2',
        groupName: 'Movie Night',
        state: 'Paused',
        participants: ['amrita', 'ayush'],
        lastUpdatedAt: '2026-12-04T08:00:00Z',
      },
    ];
    const sessions: RawJellyfinSession[] = [
      {
        UserName: 'amrita',
        NowPlayingItem: { Id: 'old-id', Name: 'Old Movie', Type: 'Movie' },
      },
      {
        UserName: 'ayush',
        NowPlayingItem: { Id: 'dune-2', Name: 'Dune: Part Two', Type: 'Movie' },
      },
    ];

    const enriched = enrichSyncPlayGroups(groups, sessions, 'amrita');
    expect(enriched[0]?.watchingUser).toBe('Ayush');
    expect(enriched[0]?.currentItemTitle).toBe('Dune: Part Two');
    expect(enriched[0]?.currentItemId).toBe('dune-2');
  });

  it('computes Local copy ready / Downloading 64% / Preparing badges cleanly', () => {
    const downloads: DownloadEntry[] = [
      makeDownloadEntry({ itemId: 'ready-1', status: 'completed' }),
      makeDownloadEntry({ itemId: 'linked-1', status: 'completed', isLinked: true }),
      makeDownloadEntry({
        itemId: 'dl-64',
        status: 'downloading',
        downloadedBytes: 640,
        totalBytes: 1000,
      }),
      makeDownloadEntry({
        itemId: 'tc-42',
        status: 'encoding',
        transcodeProgress: 0.42,
      }),
      makeDownloadEntry({ itemId: 'q-1', status: 'queued' }),
    ];

    expect(getRoomLocalCopyBadge('ready-1', downloads)).toEqual({
      kind: 'ready',
      label: 'Local copy ready',
      percent: 100,
    });
    expect(getRoomLocalCopyBadge('linked-1', downloads)?.label).toBe('Local copy ready');
    expect(getRoomLocalCopyBadge('dl-64', downloads)).toEqual({
      kind: 'downloading',
      label: 'Downloading 64%',
      percent: 64,
    });
    expect(getRoomLocalCopyBadge('tc-42', downloads)).toEqual({
      kind: 'transcoding',
      label: 'Encoding 42%',
      percent: 42,
    });
    expect(getRoomLocalCopyBadge('q-1', downloads)?.label).toBe('Download queued');
    expect(getRoomLocalCopyBadge('missing', downloads)).toBeNull();
  });
});

describe('SyncPlayManager WebSocket reconnect recovery & offline playback', () => {
  function createHarness() {
    const jf = new EventEmitter() as EventEmitter & {
      getAccessToken: ReturnType<typeof vi.fn>;
      getUtcTime: ReturnType<typeof vi.fn>;
      syncPlayList: ReturnType<typeof vi.fn>;
      getSessions: ReturnType<typeof vi.fn>;
      syncPlayJoin: ReturnType<typeof vi.fn>;
      syncPlayLeave: ReturnType<typeof vi.fn>;
      syncPlayPause: ReturnType<typeof vi.fn>;
      syncPlayUnpause: ReturnType<typeof vi.fn>;
      syncPlaySeek: ReturnType<typeof vi.fn>;
      syncPlayPing: ReturnType<typeof vi.fn>;
      syncPlayReady: ReturnType<typeof vi.fn>;
      syncPlayBuffering: ReturnType<typeof vi.fn>;
      getItem: ReturnType<typeof vi.fn>;
      markItemPlayed: ReturnType<typeof vi.fn>;
      reportPlaybackStart: ReturnType<typeof vi.fn>;
      reportPlaybackProgress: ReturnType<typeof vi.fn>;
      reportPlaybackStopped: ReturnType<typeof vi.fn>;
      connectWebSocket: ReturnType<typeof vi.fn>;
      disconnectWebSocket: ReturnType<typeof vi.fn>;
    };
    jf.getAccessToken = vi.fn().mockReturnValue('tok');
    jf.getUtcTime = vi.fn().mockImplementation(async () => {
      const iso = new Date().toISOString();
      return { RequestReceptionTime: iso, ResponseTransmissionTime: iso };
    });
    jf.syncPlayList = vi.fn().mockResolvedValue([]);
    jf.getSessions = vi.fn().mockResolvedValue([]);
    jf.syncPlayJoin = vi.fn().mockResolvedValue(undefined);
    jf.syncPlayLeave = vi.fn().mockResolvedValue(undefined);
    jf.syncPlayPause = vi.fn().mockResolvedValue(undefined);
    jf.syncPlayUnpause = vi.fn().mockResolvedValue(undefined);
    jf.syncPlaySeek = vi.fn().mockResolvedValue(undefined);
    jf.syncPlayPing = vi.fn().mockResolvedValue(undefined);
    jf.syncPlayReady = vi.fn().mockResolvedValue(undefined);
    jf.syncPlayBuffering = vi.fn().mockResolvedValue(undefined);
    jf.getItem = vi.fn();
    jf.markItemPlayed = vi.fn().mockResolvedValue(undefined);
    jf.reportPlaybackStart = vi.fn().mockResolvedValue(undefined);
    jf.reportPlaybackProgress = vi.fn().mockResolvedValue(undefined);
    jf.reportPlaybackStopped = vi.fn().mockResolvedValue(undefined);
    jf.connectWebSocket = vi.fn();
    jf.disconnectWebSocket = vi.fn();

    const mpv = new EventEmitter() as EventEmitter & {
      running: boolean;
      paused: boolean;
      positionSec: number;
      durationSec: number;
      speed: number;
      itemId: string | null;
      isRunning: ReturnType<typeof vi.fn>;
      getState: ReturnType<typeof vi.fn>;
      open: ReturnType<typeof vi.fn>;
      waitUntilReady: ReturnType<typeof vi.fn>;
      setPause: ReturnType<typeof vi.fn>;
      setSpeed: ReturnType<typeof vi.fn>;
      seek: ReturnType<typeof vi.fn>;
      showOsd: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    };
    mpv.running = true;
    mpv.paused = false;
    mpv.positionSec = 100;
    mpv.durationSec = 3600;
    mpv.speed = 1.0;
    mpv.itemId = 'ep-1';
    mpv.isRunning = vi.fn(() => mpv.running);
    mpv.getState = vi.fn(() => ({
      running: mpv.running,
      itemId: mpv.itemId,
      itemTitle: 'Severance',
      sourceMode: 'local' as const,
      filePath: '/tmp/ep1.mkv',
      paused: mpv.paused,
      positionSec: mpv.positionSec,
      durationSec: mpv.durationSec,
      speed: mpv.speed,
      buffering: false,
      tracks: [],
      activeAudioId: null,
      activeSubId: null,
      mpvAvailable: true,
      mpvPath: '/usr/bin/mpv',
    }));
    mpv.open = vi.fn().mockResolvedValue(undefined);
    mpv.waitUntilReady = vi.fn().mockResolvedValue(undefined);
    mpv.setPause = vi.fn().mockImplementation(async (p: boolean) => {
      mpv.paused = p;
    });
    mpv.setSpeed = vi.fn().mockImplementation(async (s: number) => {
      mpv.speed = s;
    });
    mpv.seek = vi.fn().mockImplementation(async (pos: number) => {
      mpv.positionSec = pos;
    });
    mpv.showOsd = vi.fn().mockResolvedValue(undefined);
    mpv.stop = vi.fn().mockResolvedValue(undefined);

    const downloads = {
      findCompletedByItemId: vi.fn(),
      updateLocalProgress: vi.fn(),
      syncDirtyProgress: vi.fn().mockResolvedValue({ synced: 0, failed: 0 }),
      runSmartDownloadsPass: vi.fn().mockResolvedValue({ queuedCount: 0, deletedCount: 0, freedBytes: 0 }),
    };

    const storage = {
      getSettings: vi.fn().mockReturnValue({
        autoJoinGroup: true,
        autoStreamOnFastConnection: true,
      }),
      getSecrets: vi.fn().mockReturnValue({
        deviceId: 'dev-1',
        username: 'Amrita',
      }),
    };

    const manager = new SyncPlayManager(
      jf as never,
      mpv as never,
      downloads as never,
      storage as never,
    );

    return { jf, mpv, downloads, storage, manager };
  }

  it('rejoins the SyncPlay room automatically when dropped during a Wi-Fi blip', async () => {
    const { jf, mpv, downloads, manager } = createHarness();

    // Join room initially
    jf.syncPlayList.mockResolvedValueOnce([
      {
        groupId: 'room-1',
        groupName: 'Watch Together',
        state: 'Playing',
        participants: ['Ayush', 'Amrita'],
        lastUpdatedAt: new Date().toISOString(),
      },
    ]);
    await manager.joinGroup('room-1');
    jf.syncPlayJoin.mockClear();

    // Wi-Fi drops -> marks reconnecting and resets speed to 1.0
    jf.emit('ws-state', false, false);
    expect(manager.getState().reconnecting).toBe(true);
    expect(mpv.setSpeed).toHaveBeenCalledWith(1.0);

    // Server dropped Amrita from participants while socket was down
    jf.syncPlayList.mockResolvedValueOnce([
      {
        groupId: 'room-1',
        groupName: 'Watch Together',
        state: 'Playing',
        participants: ['Ayush'],
        lastUpdatedAt: new Date().toISOString(),
      },
    ]);

    // WS comes back -> automatic reconnect recovery rejoins room + flushes dirty progress
    jf.emit('ws-state', true, true);
    await vi.waitFor(() => {
      expect(jf.syncPlayJoin).toHaveBeenCalledWith('room-1');
      expect(manager.getState().reconnecting).toBe(false);
    });
    expect(downloads.syncDirtyProgress).toHaveBeenCalled();
    expect(jf.syncPlayPing).toHaveBeenCalled();
  });

  it('re-anchors drift immediately on reconnect when still listed in the group', async () => {
    const { jf, mpv, manager } = createHarness();

    jf.syncPlayList.mockResolvedValueOnce([
      {
        groupId: 'room-2',
        groupName: 'Watch Together',
        state: 'Playing',
        participants: ['Ayush', 'Amrita'],
        lastUpdatedAt: new Date().toISOString(),
      },
    ]);
    await manager.joinGroup('room-2');

    // Feed an active playing timeline at t=200s (while mpv is lagging at 100s)
    const nowIso = new Date().toISOString();
    jf.emit('syncplay-command', {
      GroupId: 'room-2',
      PlaylistItemId: 'pl-1',
      When: nowIso,
      PositionTicks: secondsToTicks(200),
      Command: 'Unpause',
      EmittedAt: nowIso,
    });
    mpv.positionSec = 100;
    mpv.seek.mockClear();
    jf.syncPlayJoin.mockClear();

    // Brief blip & reconnect while still in participants
    jf.emit('ws-state', false, false);
    jf.syncPlayList.mockResolvedValueOnce([
      {
        groupId: 'room-2',
        groupName: 'Watch Together',
        state: 'Playing',
        participants: ['Ayush', 'Amrita'],
        lastUpdatedAt: new Date().toISOString(),
      },
    ]);
    jf.emit('ws-state', true, true);

    await vi.waitFor(() => {
      expect(manager.getState().reconnecting).toBe(false);
    });
    expect(jf.syncPlayJoin).not.toHaveBeenCalled();
    expect(mpv.seek).toHaveBeenCalled();
    const seekTarget = mpv.seek.mock.calls[0]?.[0] as number;
    expect(seekTarget).toBeGreaterThanOrEqual(199);
  });

  it('exits cleanly if the SyncPlay room ended while disconnected', async () => {
    const { jf, mpv, manager } = createHarness();

    jf.syncPlayList.mockResolvedValueOnce([
      {
        groupId: 'room-3',
        groupName: 'Watch Together',
        state: 'Playing',
        participants: ['Ayush', 'Amrita'],
        lastUpdatedAt: new Date().toISOString(),
      },
    ]);
    await manager.joinGroup('room-3');

    jf.emit('ws-state', false, false);
    // Room no longer exists when WS returns
    jf.syncPlayList.mockResolvedValueOnce([]);
    jf.emit('ws-state', true, true);

    await vi.waitFor(() => {
      expect(manager.getState().inGroup).toBe(false);
      expect(manager.getState().reconnecting).toBe(false);
    });
    expect(mpv.showOsd).toHaveBeenCalledWith('Watch Together · Room ended', 2000);
  });

  it('plays a downloaded local copy offline when jellyfin.getItem fails and resumes from dirty local position', async () => {
    const { jf, mpv, downloads, manager } = createHarness();
    jf.getItem.mockRejectedValue(new TypeError('fetch failed'));
    downloads.findCompletedByItemId.mockReturnValue(
      makeDownloadEntry({
        itemId: 'offline-movie',
        title: 'Arrival',
        itemType: 'Movie',
        filePath: '/videos/Arrival.mkv',
        runtimeTicks: 7000 * TICKS_PER_SECOND,
        resumePositionTicks: 1234 * TICKS_PER_SECOND,
        resumeDirty: true,
      }),
    );

    await manager.playSolo('offline-movie', false);

    expect(mpv.open).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: 'offline-movie',
        source: '/videos/Arrival.mkv',
        sourceMode: 'local',
        startSec: 1234,
      }),
    );
  });

  it('retries auto-rejoin with exponential backoff (1s -> 2s -> 4s -> 8s capped) without kicking user out on flaky network', async () => {
    vi.useFakeTimers();
    try {
      const { jf, manager } = createHarness();
      jf.emit('ws-state', true, false);
      jf.syncPlayList.mockResolvedValueOnce([
        {
          groupId: 'room-flaky',
          groupName: 'Watch Together',
          state: 'Playing',
          participants: ['Ayush', 'Amrita'],
          lastUpdatedAt: new Date().toISOString(),
        },
      ]);
      await manager.joinGroup('room-flaky');
      jf.syncPlayJoin.mockClear();
      jf.syncPlayList.mockClear();

      // Network drops: room stays sticky and shows Reconnecting to room…
      jf.emit('ws-state', false, false);
      expect(manager.getState().inGroup).toBe(true);
      expect(manager.getState().groupId).toBe('room-flaky');
      expect(manager.getState().reconnecting).toBe(true);
      expect(manager.getState().lastEventMessage).toBe('Reconnecting to room…');

      // WS reconnects, but first 4 GET /SyncPlay/List requests fail with network errors
      jf.syncPlayList
        .mockRejectedValueOnce(new Error('timeout 1'))
        .mockRejectedValueOnce(new Error('timeout 2'))
        .mockRejectedValueOnce(new Error('timeout 3'))
        .mockRejectedValueOnce(new Error('timeout 4'))
        .mockResolvedValueOnce([
          {
            groupId: 'room-flaky',
            groupName: 'Watch Together',
            state: 'Playing',
            participants: ['Ayush'],
            lastUpdatedAt: new Date().toISOString(),
          },
        ]);

      jf.emit('ws-state', true, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(jf.syncPlayList).toHaveBeenCalledTimes(1);
      expect(manager.getState().inGroup).toBe(true);
      expect(manager.getState().reconnecting).toBe(true);

      // 1s backoff -> attempt 2
      await vi.advanceTimersByTimeAsync(999);
      expect(jf.syncPlayList).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(jf.syncPlayList).toHaveBeenCalledTimes(2);
      expect(manager.getState().inGroup).toBe(true);

      // 2s backoff -> attempt 3
      await vi.advanceTimersByTimeAsync(1999);
      expect(jf.syncPlayList).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(jf.syncPlayList).toHaveBeenCalledTimes(3);

      // 4s backoff -> attempt 4
      await vi.advanceTimersByTimeAsync(3999);
      expect(jf.syncPlayList).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(jf.syncPlayList).toHaveBeenCalledTimes(4);

      // 8s capped backoff -> attempt 5 succeeds and silently rejoins room
      await vi.advanceTimersByTimeAsync(7999);
      expect(jf.syncPlayList).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(jf.syncPlayList).toHaveBeenCalledTimes(5);
      expect(jf.syncPlayJoin).toHaveBeenCalledWith('room-flaky');
      expect(manager.getState().inGroup).toBe(true);
      expect(manager.getState().reconnecting).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores involuntary NotInGroup / GroupLeft drops while !intentionalLeave and silently rejoins', async () => {
    const { jf, manager } = createHarness();
    jf.emit('ws-state', true, false);
    jf.syncPlayList.mockResolvedValueOnce([
      {
        groupId: 'room-sticky',
        groupName: 'Movie Night',
        state: 'Playing',
        participants: ['Ayush', 'Amrita'],
        lastUpdatedAt: new Date().toISOString(),
      },
    ]);
    await manager.joinGroup('room-sticky');
    jf.syncPlayJoin.mockClear();

    // Server sends involuntary NotInGroup while Ayush is still in the room
    jf.syncPlayList.mockResolvedValueOnce([
      {
        groupId: 'room-sticky',
        groupName: 'Movie Night',
        state: 'Playing',
        participants: ['Ayush'],
        lastUpdatedAt: new Date().toISOString(),
      },
    ]);
    jf.emit('syncplay-group-update', { Type: 'NotInGroup', GroupId: 'room-sticky' });

    // Room must NEVER drop back to manual Join Room
    expect(manager.getState().inGroup).toBe(true);
    expect(manager.getState().groupId).toBe('room-sticky');

    await vi.waitFor(() => {
      expect(jf.syncPlayJoin).toHaveBeenCalledWith('room-sticky');
      expect(manager.getState().reconnecting).toBe(false);
    });
    expect(manager.getState().inGroup).toBe(true);
  });

  it('seeks local player smoothly to live position BEFORE sending Ready on silent rejoin with zero spurious Pause or Buffering', async () => {
    const { jf, mpv, downloads, manager } = createHarness();
    const callOrder: string[] = [];

    downloads.findCompletedByItemId.mockReturnValue(
      makeDownloadEntry({ itemId: 'ep-1', filePath: '/tmp/ep1.mkv' }),
    );
    jf.getItem.mockResolvedValue({
      id: 'ep-1',
      name: 'Pilot',
      type: 'Episode',
      seriesName: 'Severance',
      runtimeTicks: 3600 * TICKS_PER_SECOND,
    });

    mpv.seek.mockImplementation(async (pos: number) => {
      callOrder.push(`seek:${Math.round(pos)}`);
      mpv.positionSec = pos;
    });
    jf.syncPlayReady.mockImplementation(async () => {
      callOrder.push('ready');
    });

    jf.emit('ws-state', true, false);
    jf.syncPlayList.mockResolvedValueOnce([
      {
        groupId: 'room-playing',
        groupName: 'Watch Together',
        state: 'Playing',
        participants: ['Ayush', 'Amrita'],
        lastUpdatedAt: new Date().toISOString(),
      },
    ]);
    await manager.joinGroup('room-playing');

    // Amrita is playing ep-1 locally at 580s when Wi-Fi blips and Ayush moves ahead to 620s
    mpv.itemId = 'ep-1';
    mpv.running = true;
    mpv.paused = false;
    mpv.positionSec = 580;

    jf.emit('ws-state', false, false);
    jf.syncPlayList.mockResolvedValueOnce([
      {
        groupId: 'room-playing',
        groupName: 'Watch Together',
        state: 'Playing',
        participants: ['Ayush'],
        lastUpdatedAt: new Date().toISOString(),
      },
    ]);
    jf.emit('ws-state', true, true);
    await vi.waitFor(() => {
      expect(jf.syncPlayJoin).toHaveBeenCalledWith('room-playing');
    });

    // Server sends PlayQueue after silent rejoin (with an old LastUpdate timestamp)
    jf.emit('syncplay-group-update', {
      Type: 'PlayQueue',
      GroupId: 'room-playing',
      Data: {
        PlayingItemIndex: 0,
        StartPositionTicks: secondsToTicks(620),
        IsPlaying: true,
        LastUpdate: new Date(Date.now() - 3600_000).toISOString(),
        Playlist: [{ ItemId: 'ep-1', PlaylistItemId: 'pl-live-1' }],
      },
    });

    await vi.waitFor(() => {
      expect(jf.syncPlayReady).toHaveBeenCalledTimes(1);
    });

    // Seek MUST happen BEFORE Ready, and ZERO Pause / Buffering commands may be emitted!
    expect(callOrder[0]).toBe('seek:620');
    expect(callOrder[1]).toBe('ready');
    expect(jf.syncPlayBuffering).not.toHaveBeenCalled();
    expect(jf.syncPlayPause).not.toHaveBeenCalled();
    expect(mpv.setPause).not.toHaveBeenCalledWith(true, expect.anything());

    // Local mpv buffering events must also never trigger room-wide Buffering pauses
    mpv.emit('buffering', true);
    expect(jf.syncPlayBuffering).not.toHaveBeenCalled();
  });

  it('stops all auto-rejoin permanently when user explicitly clicks Leave Room (intentionalLeave)', async () => {
    const { jf, manager } = createHarness();
    jf.emit('ws-state', true, false);
    jf.syncPlayList.mockResolvedValueOnce([
      {
        groupId: 'room-leave',
        groupName: 'Watch Together',
        state: 'Playing',
        participants: ['Ayush', 'Amrita'],
        lastUpdatedAt: new Date().toISOString(),
      },
    ]);
    await manager.joinGroup('room-leave');
    jf.syncPlayJoin.mockClear();

    // Drop WS -> reconnecting
    jf.emit('ws-state', false, false);
    expect(manager.getState().reconnecting).toBe(true);

    // User explicitly clicks Leave Room while disconnected
    await manager.leaveGroup();
    expect(manager.getState().inGroup).toBe(false);
    expect(manager.getState().groupId).toBeNull();
    expect(manager.getState().reconnecting).toBe(false);

    // WS reconnects later and room still exists on server -> MUST NOT auto-rejoin!
    jf.syncPlayList.mockResolvedValue([
      {
        groupId: 'room-leave',
        groupName: 'Watch Together',
        state: 'Playing',
        participants: ['Ayush'],
        lastUpdatedAt: new Date().toISOString(),
      },
    ]);
    jf.emit('ws-state', true, true);
    await new Promise((r) => setTimeout(r, 30));

    expect(jf.syncPlayJoin).not.toHaveBeenCalled();
    expect(manager.getState().inGroup).toBe(false);
  });
});

describe('Playback end auto-close & instant accurate resume / watched reporting', () => {
  function createPlaybackHarness() {
    const jf = new EventEmitter() as EventEmitter & {
      getAccessToken: ReturnType<typeof vi.fn>;
      getUtcTime: ReturnType<typeof vi.fn>;
      syncPlayList: ReturnType<typeof vi.fn>;
      getSessions: ReturnType<typeof vi.fn>;
      syncPlayLeave: ReturnType<typeof vi.fn>;
      getItem: ReturnType<typeof vi.fn>;
      markItemPlayed: ReturnType<typeof vi.fn>;
      reportPlaybackStart: ReturnType<typeof vi.fn>;
      reportPlaybackProgress: ReturnType<typeof vi.fn>;
      reportPlaybackStopped: ReturnType<typeof vi.fn>;
    };
    jf.getAccessToken = vi.fn().mockReturnValue('tok');
    jf.getUtcTime = vi.fn().mockResolvedValue({
      RequestReceptionTime: new Date().toISOString(),
      ResponseTransmissionTime: new Date().toISOString(),
    });
    jf.syncPlayList = vi.fn().mockResolvedValue([]);
    jf.getSessions = vi.fn().mockResolvedValue([]);
    jf.syncPlayLeave = vi.fn().mockResolvedValue(undefined);
    jf.getItem = vi.fn();
    jf.markItemPlayed = vi.fn().mockResolvedValue(undefined);
    jf.reportPlaybackStart = vi.fn().mockResolvedValue(undefined);
    jf.reportPlaybackProgress = vi.fn().mockResolvedValue(undefined);
    jf.reportPlaybackStopped = vi.fn().mockResolvedValue(undefined);

    const mpv = new EventEmitter() as EventEmitter & {
      running: boolean;
      positionSec: number;
      durationSec: number;
      itemId: string | null;
      isRunning: ReturnType<typeof vi.fn>;
      getState: ReturnType<typeof vi.fn>;
      open: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      setSpeed: ReturnType<typeof vi.fn>;
      showOsd: ReturnType<typeof vi.fn>;
    };
    mpv.running = false;
    mpv.positionSec = 0;
    mpv.durationSec = 0;
    mpv.itemId = null;
    mpv.isRunning = vi.fn(() => mpv.running);
    mpv.getState = vi.fn(() => ({
      running: mpv.running,
      itemId: mpv.itemId,
      itemTitle: 'Movie',
      sourceMode: 'local' as const,
      filePath: '/videos/movie.mkv',
      paused: false,
      positionSec: mpv.positionSec,
      durationSec: mpv.durationSec,
      speed: 1,
      buffering: false,
      tracks: [],
      activeAudioId: null,
      activeSubId: null,
      mpvAvailable: true,
      mpvPath: '/usr/bin/mpv',
    }));
    mpv.open = vi.fn().mockImplementation(async (opts: { itemId: string; startSec?: number }) => {
      mpv.running = true;
      mpv.itemId = opts.itemId;
      mpv.positionSec = opts.startSec ?? 0;
    });
    mpv.stop = vi.fn().mockImplementation(async () => {
      if (!mpv.running) return;
      const itemId = mpv.itemId;
      const positionSec = mpv.positionSec;
      const durationSec = mpv.durationSec;
      mpv.running = false;
      mpv.itemId = null;
      mpv.durationSec = 0;
      mpv.positionSec = 0;
      mpv.emit('exit', { itemId, positionSec, durationSec, ended: false });
    });
    mpv.setSpeed = vi.fn().mockResolvedValue(undefined);
    mpv.showOsd = vi.fn().mockResolvedValue(undefined);

    const downloads = {
      findCompletedByItemId: vi.fn(),
      updateLocalProgress: vi.fn(),
      syncDirtyProgress: vi.fn().mockResolvedValue({ synced: 0, failed: 0 }),
      runSmartDownloadsPass: vi.fn().mockResolvedValue({ queuedCount: 0, deletedCount: 0, freedBytes: 0 }),
    };

    const storage = {
      getSettings: vi.fn().mockReturnValue({ autoJoinGroup: true, autoStreamOnFastConnection: true }),
      getSecrets: vi.fn().mockReturnValue({ deviceId: 'dev-1', username: 'Ayush' }),
    };

    const manager = new SyncPlayManager(
      jf as never,
      mpv as never,
      downloads as never,
      storage as never,
    );
    return { jf, mpv, downloads, manager };
  }

  it('flushes PositionTicks = runtimeTicks + markItemPlayed and emits playback-stopped (ended/played) on EOF auto-close', async () => {
    const { jf, mpv, downloads, manager } = createPlaybackHarness();
    const runtimeTicks = 7200 * TICKS_PER_SECOND;
    downloads.findCompletedByItemId.mockReturnValue(
      makeDownloadEntry({ itemId: 'movie-end', filePath: '/videos/end.mkv', runtimeTicks }),
    );
    jf.getItem.mockResolvedValue({
      id: 'movie-end',
      name: 'Interstellar',
      type: 'Movie',
      mediaSourceId: 'ms-1',
      runtimeTicks,
      playbackPositionTicks: 1800 * TICKS_PER_SECOND, // stale 30-min progress before finishing
    });

    const events: PlaybackStoppedEvent[] = [];
    manager.on('playback-stopped', (evt: PlaybackStoppedEvent) => events.push(evt));

    await manager.playSolo('movie-end', false);
    mpv.durationSec = 7200;
    mpv.positionSec = 7198;

    // Simulate mpv auto-closing on EOF (--keep-open=no): state resets to idle BEFORE 'exit'
    mpv.running = false;
    mpv.itemId = null;
    mpv.durationSec = 0;
    mpv.positionSec = 0;
    mpv.emit('exit', { itemId: 'movie-end', positionSec: 7198, durationSec: 7200, ended: true });

    await vi.waitFor(() => {
      expect(events).toHaveLength(1);
    });

    expect(jf.reportPlaybackStopped).toHaveBeenCalledWith(
      expect.objectContaining({
        ItemId: 'movie-end',
        MediaSourceId: 'ms-1',
        PositionTicks: runtimeTicks,
      }),
    );
    expect(jf.markItemPlayed).toHaveBeenCalledWith('movie-end');
    expect(downloads.updateLocalProgress).toHaveBeenCalledWith('movie-end', {
      positionTicks: 0,
      runtimeTicks,
      played: true,
      markDirty: false,
    });
    expect(events[0]).toEqual({
      itemId: 'movie-end',
      seriesId: undefined,
      itemType: 'Movie',
      positionTicks: 0,
      runtimeTicks,
      played: true,
      ended: true,
      reportedOnline: true,
    });
  });

  it('awaits reportPlaybackStopped reliably on mid-video stopPlayer and emits exact resume timestamp', async () => {
    const { jf, mpv, downloads, manager } = createPlaybackHarness();
    const runtimeTicks = 7200 * TICKS_PER_SECOND;
    downloads.findCompletedByItemId.mockReturnValue(
      makeDownloadEntry({ itemId: 'movie-mid', filePath: '/videos/mid.mkv', runtimeTicks }),
    );
    jf.getItem.mockResolvedValue({
      id: 'movie-mid',
      name: 'Dune',
      type: 'Movie',
      mediaSourceId: 'ms-2',
      runtimeTicks,
      playbackPositionTicks: 1800 * TICKS_PER_SECOND,
    });

    let stoppedCompleted = false;
    jf.reportPlaybackStopped.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 40));
      stoppedCompleted = true;
    });

    const events: PlaybackStoppedEvent[] = [];
    manager.on('playback-stopped', (evt: PlaybackStoppedEvent) => events.push(evt));

    await manager.playSolo('movie-mid', false);
    mpv.durationSec = 7200;
    mpv.positionSec = 2535; // 42m 15s

    // Pressing Back / Stop must await full reportPlaybackStopped completion before resolving
    await manager.stopPlayer();
    expect(stoppedCompleted).toBe(true);

    expect(jf.reportPlaybackStopped).toHaveBeenCalledWith(
      expect.objectContaining({
        ItemId: 'movie-mid',
        PositionTicks: secondsToTicks(2535),
      }),
    );
    expect(jf.markItemPlayed).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      itemId: 'movie-mid',
      seriesId: undefined,
      itemType: 'Movie',
      positionTicks: secondsToTicks(2535),
      runtimeTicks,
      played: false,
      ended: false,
      reportedOnline: true,
    });
  });
});
