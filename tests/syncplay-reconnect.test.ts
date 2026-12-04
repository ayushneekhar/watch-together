import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { SyncPlayManager } from '../electron/syncplay';
import {
  enrichSyncPlayGroups,
  getRoomLocalCopyBadge,
  type RawJellyfinSession,
} from '../shared/syncplay-enrichment';
import { secondsToTicks } from '../shared/syncplay-engine';
import { TICKS_PER_SECOND, type DownloadEntry, type SyncPlayGroupInfo } from '../shared/types';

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
        status: 'transcoding',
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
      label: 'Preparing 42%',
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
      syncPlayPing: ReturnType<typeof vi.fn>;
      syncPlayReady: ReturnType<typeof vi.fn>;
      syncPlayBuffering: ReturnType<typeof vi.fn>;
      getItem: ReturnType<typeof vi.fn>;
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
    jf.syncPlayPing = vi.fn().mockResolvedValue(undefined);
    jf.syncPlayReady = vi.fn().mockResolvedValue(undefined);
    jf.syncPlayBuffering = vi.fn().mockResolvedValue(undefined);
    jf.getItem = vi.fn();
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
});
