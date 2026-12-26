import { EventEmitter } from 'node:events';
import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { buildMpvOpenArgs } from '../electron/mpv';
import { SyncPlayManager } from '../electron/syncplay';
import { VoiceCompanionController } from '../electron/voice-companion';
import {
  MPV_HUD_ACTION_MESSAGE,
  parseMpvHudClientMessage,
  type MpvHudAction,
} from '../shared/mpv-hud';
import {
  dedupeStreamSubtitleTracks,
  selectPriorityEmbeddedTextSubtitles,
} from '../shared/subtitle-tracks';
import { SyncPlayEngine, secondsToTicks } from '../shared/syncplay-engine';
import type { MediaItem, MediaStreamInfo, MpvTrack } from '../shared/types';

function createStreamHarness(sourceMode: 'stream' | 'local' = 'stream') {
  const jf = new EventEmitter() as EventEmitter & Record<string, ReturnType<typeof vi.fn>>;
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
  jf.getStreamUrl = vi.fn().mockReturnValue('https://jf.example/Videos/ep-1/stream?Static=true');
  jf.reportPlaybackStart = vi.fn().mockResolvedValue(undefined);
  jf.reportPlaybackProgress = vi.fn().mockResolvedValue(undefined);
  jf.reportPlaybackStopped = vi.fn().mockResolvedValue(undefined);
  jf.connectWebSocket = vi.fn();
  jf.disconnectWebSocket = vi.fn();

  const mpv = new EventEmitter() as EventEmitter & {
    running: boolean;
    paused: boolean;
    buffering: boolean;
    positionSec: number;
    durationSec: number;
    speed: number;
    itemId: string | null;
    sourceMode: 'stream' | 'local';
    tracks: MpvTrack[];
    activeSubId: number | null;
    activeAudioId: number | null;
  } & Record<string, ReturnType<typeof vi.fn>>;

  mpv.running = true;
  mpv.paused = false;
  mpv.buffering = false;
  mpv.positionSec = 100;
  mpv.durationSec = 3600;
  mpv.speed = 1.0;
  mpv.itemId = 'ep-1';
  mpv.sourceMode = sourceMode;
  mpv.tracks = [];
  mpv.activeSubId = null;
  mpv.activeAudioId = 1;

  mpv.isRunning = vi.fn(() => mpv.running);
  mpv.getState = vi.fn(() => ({
    running: mpv.running,
    itemId: mpv.itemId,
    itemTitle: 'The Sound of Magic',
    sourceMode: mpv.sourceMode,
    filePath:
      mpv.sourceMode === 'stream'
        ? 'https://jf.example/Videos/ep-1/stream?Static=true'
        : '/tmp/ep1.mkv',
    paused: mpv.paused,
    positionSec: mpv.positionSec,
    durationSec: mpv.durationSec,
    speed: mpv.speed,
    buffering: mpv.buffering,
    tracks: mpv.tracks,
    activeAudioId: mpv.activeAudioId,
    activeSubId: mpv.activeSubId,
    volume: 100,
    mpvAvailable: true,
    mpvPath: '/usr/bin/mpv',
  }));
  mpv.open = vi.fn().mockImplementation(async (opts: { itemId: string; sourceMode: 'stream' | 'local' }) => {
    mpv.running = true;
    mpv.itemId = opts.itemId;
    mpv.sourceMode = opts.sourceMode;
  });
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
  mpv.setSubTrack = vi.fn().mockImplementation(async (id: number | 'no') => {
    mpv.activeSubId = id === 'no' ? null : id;
    mpv.tracks = mpv.tracks.map((t) =>
      t.type === 'sub' ? { ...t, selected: t.id === mpv.activeSubId } : t,
    );
  });
  mpv.addSubtitle = vi.fn().mockImplementation(
    async (filePath: string, select = true, labels?: { title?: string; lang?: string }) => {
      const nextId = Math.max(0, ...mpv.tracks.map((t) => t.id)) + 1;
      mpv.tracks.push({
        id: nextId,
        type: 'sub',
        title: labels?.title,
        lang: labels?.lang,
        codec: 'subrip',
        selected: select,
        external: true,
        externalFilename: filePath,
      });
      if (select) {
        mpv.activeSubId = nextId;
        mpv.tracks = mpv.tracks.map((t) =>
          t.type === 'sub' ? { ...t, selected: t.id === nextId } : t,
        );
      }
    },
  );
  mpv.reloadSubtitle = vi.fn().mockImplementation(async (trackId: number, filePath: string) => {
    mpv.tracks = mpv.tracks.filter((t) => t.id !== trackId);
    await mpv.addSubtitle(filePath, true);
  });
  mpv.disableSubtitles = vi.fn().mockImplementation(async () => {
    mpv.activeSubId = null;
  });
  mpv.showOsd = vi.fn().mockResolvedValue(undefined);
  mpv.stop = vi.fn().mockResolvedValue(undefined);

  const downloads = {
    findCompletedByItemId: vi.fn(),
    updateLocalProgress: vi.fn(),
    syncDirtyProgress: vi.fn().mockResolvedValue({ synced: 0, failed: 0 }),
    runSmartDownloadsPass: vi.fn().mockResolvedValue({ queuedCount: 0, deletedCount: 0, freedBytes: 0 }),
    downloadSubtitleForItem: vi.fn(),
    syncNewExternalSubtitles: vi.fn().mockResolvedValue([]),
  };

  const storage = {
    getSettings: vi.fn().mockReturnValue({
      downloadDir: os.tmpdir(),
      autoJoinGroup: true,
      autoStreamOnFastConnection: true,
    }),
    getSecrets: vi.fn().mockReturnValue({ deviceId: 'dev-1', username: 'Ayush' }),
  };

  const manager = new SyncPlayManager(
    jf as never,
    mpv as never,
    downloads as never,
    storage as never,
  );

  return { jf, mpv, downloads, storage, manager };
}

describe('SyncPlayEngine timeline suspend & resume', () => {
  it('suspends drift calculation while Waiting and re-anchors cleanly on resumeTimelineAt', () => {
    const engine = new SyncPlayEngine();
    const t0 = 1_000_000;
    engine.applyCommand(
      {
        GroupId: 'g1',
        PlaylistItemId: 'pl-1',
        When: new Date(t0).toISOString(),
        PositionTicks: secondsToTicks(116),
        Command: 'Unpause',
        EmittedAt: new Date(t0).toISOString(),
      },
      t0,
    );

    // 4.5s later without suspend, drift would be +4.5s (hard seek)
    expect(engine.checkDrift(116, t0 + 4500).action).toBe('seek');

    // Suspending freezes the timeline so drift check stays quiet
    engine.suspendTimeline();
    expect(engine.getTimeline().isPlaying).toBe(false);
    expect(engine.checkDrift(116, t0 + 4500)).toMatchObject({ action: 'none', targetSpeed: 1.0 });

    // Resuming at current local position re-anchors cleanly with ~0 drift
    engine.resumeTimelineAt(117.6, t0 + 4600);
    expect(engine.getTimeline().isPlaying).toBe(true);
    expect(engine.checkDrift(117.6, t0 + 4600).action).toBe('none');
    expect(engine.checkDrift(118.6, t0 + 5600).action).toBe('none');

    // Calling resumeTimelineAt while already playing must not clobber the server anchor
    engine.resumeTimelineAt(999, t0 + 5700);
    expect(engine.checkDrift(118.7, t0 + 5700).action).toBe('none');
  });
});

describe('SyncPlay buffering, Waiting state, scheduled Unpause, and echo-seek fixes', () => {
  async function joinPlayingRoom(harness: ReturnType<typeof createStreamHarness>) {
    const { jf, manager } = harness;
    jf.syncPlayList.mockResolvedValueOnce([
      {
        groupId: 'room-1',
        groupName: 'Watch Together',
        state: 'Playing',
        participants: ['Ayush'],
        lastUpdatedAt: new Date().toISOString(),
      },
    ]);
    await manager.joinGroup('room-1');
    const internal = manager as unknown as {
      state: { currentPlaylistItemId: string | null };
      runDriftCheck: () => Promise<void>;
    };
    internal.state.currentPlaylistItemId = 'pl-1';
    return internal;
  }

  it('ignores obsolete rooms and prevents a delayed Unpause from overriding a newer Pause', async () => {
    const harness = createStreamHarness();
    const { jf, mpv, manager } = harness;
    await joinPlayingRoom(harness);
    let finishSeek!: () => void;
    mpv.seek.mockImplementationOnce(() => new Promise<void>((resolve) => { finishSeek = resolve; }));
    const command = {
      GroupId: 'room-1', PlaylistItemId: 'pl-1', Command: 'Unpause',
      When: new Date().toISOString(), PositionTicks: secondsToTicks(200),
    };
    jf.emit('syncplay-command', { ...command, GroupId: 'old-room' });
    jf.emit('syncplay-command', { ...command, PlaylistItemId: 'old-item' });
    expect(mpv.seek).not.toHaveBeenCalled();
    jf.emit('syncplay-command', command);
    jf.emit('syncplay-command', { ...command, Command: 'Pause', PositionTicks: secondsToTicks(100) });
    await vi.waitFor(() => expect(manager.getState().groupState).toBe('Paused'));
    finishSeek();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mpv.setPause).not.toHaveBeenCalledWith(false, true);
    expect(manager.getState().groupState).toBe('Paused');
    await manager.leaveGroup();
    jf.emit('syncplay-command', command);
    expect(mpv.seek).toHaveBeenCalledTimes(1);
  });

  it('keeps Ready behind a slow Buffering request and drops stale acknowledgements after leave', async () => {
    const harness = createStreamHarness();
    const { jf, mpv, manager } = harness;
    await joinPlayingRoom(harness);
    let finish!: () => void;
    jf.syncPlayBuffering.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    mpv.emit('buffering', true);
    mpv.emit('buffering', false);
    expect(jf.syncPlayReady).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(jf.syncPlayReady).toHaveBeenCalledTimes(1));
    mpv.emit('buffering', true);
    mpv.emit('buffering', false);
    await manager.leaveGroup();
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(jf.syncPlayReady).toHaveBeenCalledTimes(1);
  });

  it('opens only the latest queue item and respects a pause during metadata lookup', async () => {
    const harness = createStreamHarness('local');
    const { jf, mpv, downloads } = harness;
    await joinPlayingRoom(harness);
    downloads.findCompletedByItemId.mockReturnValue({ filePath: '/tmp/local.mkv', quality: 'original' });
    let resolveFirst!: (item: MediaItem) => void;
    jf.getItem.mockImplementationOnce(() => new Promise<MediaItem>((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValue({ id: 'new', type: 'Movie', name: 'New' });
    const queue = (id: string) => jf.emit('syncplay-group-update', {
      Type: 'PlayQueue', GroupId: 'room-1',
      Data: { PlayingItemIndex: 0, IsPlaying: true, Playlist: [{ ItemId: id, PlaylistItemId: id }] },
    });
    queue('old');
    await vi.waitFor(() => expect(jf.getItem).toHaveBeenCalledTimes(1));
    queue('new');
    jf.emit('syncplay-command', {
      GroupId: 'room-1', PlaylistItemId: 'new', Command: 'Pause',
      When: new Date().toISOString(), PositionTicks: secondsToTicks(60),
    });
    resolveFirst({ id: 'old', name: 'Old', type: 'Movie' });
    await vi.waitFor(() => expect(jf.syncPlayReady).toHaveBeenCalledTimes(1));
    expect(mpv.open).toHaveBeenCalledTimes(1);
    expect(mpv.open).toHaveBeenCalledWith(expect.objectContaining({ itemId: 'new', startSec: 60 }));
    expect(jf.syncPlayReady).toHaveBeenCalledWith(expect.objectContaining({
      PlaylistItemId: 'new', IsPlaying: false, PositionTicks: secondsToTicks(60),
    }));
    expect(mpv.setPause).not.toHaveBeenCalledWith(false, true);
  });

  it('coalesces simultaneous clock measurements', async () => {
    const { manager, jf } = createStreamHarness();
    await Promise.all([manager.syncClock(), manager.syncClock(), manager.syncClock()]);
    expect(jf.getUtcTime).toHaveBeenCalledTimes(5);
  });

  it('maps Jellyfin audio indices to mpv track IDs without selecting missing tracks', async () => {
    const { manager, jf, mpv } = createStreamHarness();
    jf.getItem.mockResolvedValue({
      id: 'ep-1', name: 'Movie', type: 'Movie',
      streams: [{ type: 'Audio', index: 2 }, { type: 'Audio', index: 5 }],
    });
    await manager.playSolo('ep-1', true);
    mpv.tracks = [
      { type: 'audio', id: 1, selected: true },
      { type: 'audio', id: 2, selected: false },
    ];
    mpv.setAudioTrack = vi.fn().mockResolvedValue(undefined);
    for (const Index of ['2', '5', '9', 'invalid']) {
      await manager.handleGeneralCommand({ Name: 'SetAudioStreamIndex', Arguments: { Index } });
    }
    expect(mpv.setAudioTrack).toHaveBeenCalledTimes(1);
    expect(mpv.setAudioTrack).toHaveBeenCalledWith(2);
  });

  it('does not let a late progress report overwrite the final stop position', async () => {
    const { manager, jf, mpv, downloads } = createStreamHarness();
    jf.getItem.mockResolvedValue({ id: 'ep-1', name: 'Movie', type: 'Movie' });
    await manager.playSolo('ep-1', true);
    let finish!: () => void;
    jf.reportPlaybackProgress.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    mpv.emit('user-pause', true);
    mpv.emit('exit', { itemId: 'ep-1', positionSec: 120, durationSec: 3600 });
    await vi.waitFor(() => expect(downloads.updateLocalProgress).toHaveBeenCalledTimes(1));
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(downloads.updateLocalProgress).toHaveBeenCalledTimes(1);
    expect(downloads.updateLocalProgress).toHaveBeenCalledWith('ep-1',
      expect.objectContaining({ positionTicks: secondsToTicks(120) }));
  });

  it('does not drift-seek against stale Playing timeline during/right after Waiting (Buffer)', async () => {
    vi.useFakeTimers();
    try {
      const harness = createStreamHarness('stream');
      const { jf, mpv } = harness;
      const internal = await joinPlayingRoom(harness);

      // Playing cleanly at t=116.4s
      const t0 = Date.now();
      mpv.positionSec = 116.4;
      mpv.paused = false;
      jf.emit('syncplay-command', {
        GroupId: 'room-1',
        PlaylistItemId: 'pl-1',
        When: new Date(t0).toISOString(),
        PositionTicks: secondsToTicks(116.4),
        Command: 'Unpause',
        EmittedAt: new Date(t0).toISOString(),
      });
      await vi.advanceTimersByTimeAsync(20);
      mpv.seek.mockClear();

      // Buffer stall begins -> Jellyfin moves group to Waiting (Buffer)
      mpv.buffering = true;
      jf.emit('syncplay-group-update', {
        GroupId: 'room-1',
        Type: 'StateUpdate',
        Data: { State: 'Waiting', Reason: 'Buffer' },
      });

      // 4.5s later, mpv clears paused-for-cache BEFORE Jellyfin's Unpause arrives
      await vi.advanceTimersByTimeAsync(4500);
      mpv.buffering = false;
      mpv.positionSec = 117.8;

      // Drift check fires 200ms later while still Waiting — MUST NOT hard-seek forward to 122.3!
      await internal.runDriftCheck();
      expect(mpv.seek).not.toHaveBeenCalled();
      expect(mpv.setSpeed).not.toHaveBeenCalledWith(expect.not.closeTo(1.0, 2));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not drift-seek when Jellyfin transitions Waiting -> Playing (Ready) without a separate Unpause', async () => {
    vi.useFakeTimers();
    try {
      const harness = createStreamHarness('stream');
      const { jf, mpv } = harness;
      const internal = await joinPlayingRoom(harness);

      const t0 = Date.now();
      mpv.positionSec = 132.3;
      jf.emit('syncplay-command', {
        GroupId: 'room-1',
        PlaylistItemId: 'pl-1',
        When: new Date(t0).toISOString(),
        PositionTicks: secondsToTicks(132.3),
        Command: 'Unpause',
        EmittedAt: new Date(t0).toISOString(),
      });
      await vi.advanceTimersByTimeAsync(20);
      mpv.seek.mockClear();

      // Enter Waiting (Buffer) for 1.6s
      mpv.buffering = true;
      jf.emit('syncplay-group-update', {
        GroupId: 'room-1',
        Type: 'StateUpdate',
        Data: { State: 'Waiting', Reason: 'Buffer' },
      });
      await vi.advanceTimersByTimeAsync(1600);

      // Buffer ends and Jellyfin sends StateUpdate(Playing, Ready) without an Unpause command
      mpv.buffering = false;
      mpv.positionSec = 132.4;
      jf.emit('syncplay-group-update', {
        GroupId: 'room-1',
        Type: 'StateUpdate',
        Data: { State: 'Playing', Reason: 'Ready' },
      });

      await vi.advanceTimersByTimeAsync(250);
      mpv.positionSec = 132.65;
      await internal.runDriftCheck();

      expect(mpv.seek).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses already-playing mpv while waiting for future Unpause, skips drift checks while pending, and avoids backward seek', async () => {
    vi.useFakeTimers();
    try {
      const harness = createStreamHarness('stream');
      const { jf, mpv } = harness;
      const internal = await joinPlayingRoom(harness);

      // mpv just exited paused-for-cache at 116.66s (paused=false)
      mpv.paused = false;
      mpv.buffering = false;
      mpv.positionSec = 116.66;
      mpv.seek.mockClear();
      mpv.setPause.mockClear();
      mpv.setSpeed.mockClear();

      // Jellyfin sends Unpause scheduled 500ms in the future targeting 116.47s
      const now = Date.now();
      jf.emit('syncplay-command', {
        GroupId: 'room-1',
        PlaylistItemId: 'pl-1',
        When: new Date(now + 500).toISOString(),
        PositionTicks: secondsToTicks(116.47),
        Command: 'Unpause',
        EmittedAt: new Date(now).toISOString(),
      });
      jf.emit('syncplay-group-update', {
        GroupId: 'room-1',
        Type: 'StateUpdate',
        Data: { State: 'Playing', Reason: 'Ready' },
      });

      // Immediately pauses mpv so it stops advancing past 116.47s during the 500ms wait
      expect(mpv.setPause).toHaveBeenCalledWith(true, true);
      expect(mpv.paused).toBe(true);

      // Drift check mid-wait must be a no-op (even if mpv hadn't paused yet)
      mpv.paused = false;
      await vi.advanceTimersByTimeAsync(200);
      await internal.runDriftCheck();
      expect(mpv.seek).not.toHaveBeenCalled();
      expect(mpv.setSpeed).not.toHaveBeenCalledWith(expect.not.closeTo(1.0, 2));

      // When the 500ms timer fires, |116.66 - 116.47| <= 0.35 -> no backward seek, clean unpause!
      mpv.paused = true;
      await vi.advanceTimersByTimeAsync(310);
      expect(mpv.seek).not.toHaveBeenCalled();
      expect(mpv.setPause).toHaveBeenLastCalledWith(false, true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a pending future Unpause timer if Waiting (Buffer) arrives before When', async () => {
    vi.useFakeTimers();
    try {
      const harness = createStreamHarness('stream');
      const { jf, mpv } = harness;
      await joinPlayingRoom(harness);

      mpv.positionSec = 134.55;
      mpv.paused = false;
      const now = Date.now();
      jf.emit('syncplay-command', {
        GroupId: 'room-1',
        PlaylistItemId: 'pl-1',
        When: new Date(now + 500).toISOString(),
        PositionTicks: secondsToTicks(132.99),
        Command: 'Unpause',
        EmittedAt: new Date(now).toISOString(),
      });
      mpv.seek.mockClear();
      mpv.setPause.mockClear();

      // Another buffer stall hits 200ms later -> Waiting cancels the stale timer
      await vi.advanceTimersByTimeAsync(200);
      jf.emit('syncplay-group-update', {
        GroupId: 'room-1',
        Type: 'StateUpdate',
        Data: { State: 'Waiting', Reason: 'Buffer' },
      });

      // Advance past the original When: stale timer must NOT seek or unpause!
      await vi.advanceTimersByTimeAsync(400);
      expect(mpv.seek).not.toHaveBeenCalled();
      expect(mpv.setPause).not.toHaveBeenCalledWith(false, true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('absorbs small stream overshoot (<= 1.0s) on Unpause without a cache-wiping backward seek, but still seeks larger gaps', async () => {
    vi.useFakeTimers();
    try {
      const harness = createStreamHarness('stream');
      const { jf, mpv } = harness;
      await joinPlayingRoom(harness);

      // Stream is 0.6s ahead of Unpause target -> skip backward seek
      mpv.positionSec = 117.1;
      mpv.paused = true;
      const now = Date.now();
      jf.emit('syncplay-command', {
        GroupId: 'room-1',
        PlaylistItemId: 'pl-1',
        When: new Date(now).toISOString(),
        PositionTicks: secondsToTicks(116.5),
        Command: 'Unpause',
        EmittedAt: new Date(now).toISOString(),
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(mpv.seek).not.toHaveBeenCalled();
      expect(mpv.setPause).toHaveBeenCalledWith(false, true);

      // Stream is 2.0s ahead -> genuinely out of sync, MUST seek
      mpv.positionSec = 120.0;
      jf.emit('syncplay-command', {
        GroupId: 'room-1',
        PlaylistItemId: 'pl-1',
        When: new Date(Date.now()).toISOString(),
        PositionTicks: secondsToTicks(118.0),
        Command: 'Unpause',
        EmittedAt: new Date(Date.now()).toISOString(),
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(mpv.seek).toHaveBeenCalledWith(expect.closeTo(118.0, 1), true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips redundant echo-seek on local user seek while still resetting speed and acking Ready', async () => {
    const harness = createStreamHarness('stream');
    const { jf, mpv } = harness;
    await joinPlayingRoom(harness);

    // User already sought mpv to 1376.41s; Jellyfin echoes Seek back to 1376.41s
    mpv.positionSec = 1376.41;
    mpv.seek.mockClear();
    mpv.setSpeed.mockClear();
    jf.syncPlayReady.mockClear();

    jf.emit('syncplay-command', {
      GroupId: 'room-1',
      PlaylistItemId: 'pl-1',
      When: new Date().toISOString(),
      PositionTicks: secondsToTicks(1376.41),
      Command: 'Seek',
      EmittedAt: new Date().toISOString(),
    });

    await vi.waitFor(() => {
      expect(jf.syncPlayReady).toHaveBeenCalledTimes(1);
    });
    expect(mpv.seek).not.toHaveBeenCalled();
    expect(mpv.setSpeed).toHaveBeenCalledWith(1.0);

    // Genuine remote Seek far from current position MUST still seek mpv
    jf.syncPlayReady.mockClear();
    jf.emit('syncplay-command', {
      GroupId: 'room-1',
      PlaylistItemId: 'pl-1',
      When: new Date().toISOString(),
      PositionTicks: secondsToTicks(1500.0),
      Command: 'Seek',
      EmittedAt: new Date().toISOString(),
    });

    await vi.waitFor(() => {
      expect(jf.syncPlayReady).toHaveBeenCalledTimes(1);
    });
    expect(mpv.seek).toHaveBeenCalledWith(1500.0, true);
  });
});

describe('Stream subtitle cache-flush prevention & mpv stream launch flags', () => {
  const streams: MediaStreamInfo[] = [
    { index: 0, type: 'Video', codec: 'h264' },
    { index: 1, type: 'Audio', codec: 'aac', language: 'kor' },
    { index: 2, type: 'Subtitle', codec: 'subrip', language: 'eng', title: 'English', isDefault: true, isExternal: false, isTextSubtitleStream: true },
    { index: 3, type: 'Subtitle', codec: 'subrip', language: 'eng', title: 'English (SDH)', isExternal: false, isTextSubtitleStream: true },
    { index: 4, type: 'Subtitle', codec: 'subrip', language: 'fre', title: 'French', isExternal: false, isTextSubtitleStream: true },
    { index: 5, type: 'Subtitle', codec: 'pgssub', language: 'jpn', title: 'Japanese PGS', isExternal: false, isTextSubtitleStream: false },
  ];

  const episode: MediaItem = {
    id: 'ep-1',
    name: 'Don’t Let Me Dream Any Longer',
    type: 'Episode',
    seriesName: 'The Sound of Magic',
    mediaSourceId: 'ms-1',
    streams,
  };

  it('adds tuned cache flags and wt-stream script-opt only for stream mode', () => {
    const streamArgs = buildMpvOpenArgs(
      {
        itemId: 'ep-1',
        title: 'Episode 1',
        source: 'https://jf.example/Videos/ep-1/stream?Static=true',
        sourceMode: 'stream',
      },
      { ipcPath: '/tmp/test.sock', hudScript: '/app/watch-together-hud.lua' },
    ).args;

    expect(streamArgs).toContain('--cache=yes');
    expect(streamArgs).toContain('--cache-pause-wait=3');
    expect(streamArgs).toContain('--cache-secs=120');
    expect(streamArgs).toContain('--demuxer-max-bytes=64MiB');
    expect(streamArgs).toContain('--demuxer-max-back-bytes=32MiB');
    expect(streamArgs).toContain('--script-opts-append=wt-stream=1');
    expect(streamArgs).toContain(
      '--script-opts-append=osc-sub_track_mbtn_left_command=script-message wt-hud-action sub-cycle next',
    );

    const localArgs = buildMpvOpenArgs(
      {
        itemId: 'ep-1',
        title: 'Episode 1',
        source: '/tmp/ep1.mkv',
        sourceMode: 'local',
      },
      { ipcPath: '/tmp/test.sock', hudScript: '/app/watch-together-hud.lua' },
    ).args;

    expect(localArgs).not.toContain('--cache-pause-wait=3');
    expect(localArgs).not.toContain('--cache-secs=120');
    expect(localArgs).not.toContain('--script-opts-append=wt-stream=1');
  });

  it('parses sub-cycle HUD actions and does not forward them as voice hotkeys', () => {
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'sub-cycle', 'next'])).toEqual({
      type: 'sub-cycle',
      direction: 'next',
    });
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'sub-cycle', 'prev'])).toEqual({
      type: 'sub-cycle',
      direction: 'prev',
    });
    expect(parseMpvHudClientMessage([MPV_HUD_ACTION_MESSAGE, 'sub-cycle', 'invalid'])).toBeNull();

    const fakeMpv = Object.assign(new EventEmitter(), {
      isRunning: () => true,
      getState: () => ({ volume: 100 }),
      setVolume: vi.fn().mockResolvedValue(undefined),
      sendHudVoiceState: vi.fn().mockResolvedValue(undefined),
      sendHudToast: vi.fn().mockResolvedValue(undefined),
      sendHudReaction: vi.fn().mockResolvedValue(undefined),
      sendHudChat: vi.fn().mockResolvedValue(undefined),
    });
    const companion = new VoiceCompanionController(fakeMpv);
    const forwarded: MpvHudAction[] = [];
    companion.on('hotkey-action', (a: MpvHudAction) => forwarded.push(a));

    fakeMpv.emit('hud-action', { type: 'sub-cycle', direction: 'next' });
    fakeMpv.emit('hud-action', { type: 'mic-toggle' });

    expect(forwarded).toEqual([{ type: 'mic-toggle' }]);
    companion.dispose();
  });

  it('externalizes embedded text subtitle switches via SyncPlayBar (setSubtitleTrack) on streams without touching embedded sid', async () => {
    const { jf, mpv, downloads, manager } = createStreamHarness('stream');
    jf.getItem.mockResolvedValue(episode);
    downloads.findCompletedByItemId.mockReturnValue(undefined);
    downloads.downloadSubtitleForItem.mockImplementation(
      async (_item: MediaItem, stream: MediaStreamInfo) => ({
        language: stream.language || 'und',
        title: stream.title || `Sub ${stream.index}`,
        codec: 'srt',
        filePath: `/tmp/subs/ep-1.${stream.language}.${stream.index}.srt`,
        streamIndex: stream.index,
      }),
    );

    await manager.playSolo('ep-1', true);
    mpv.tracks = [
      { id: 1, type: 'sub', lang: 'eng', title: 'English', codec: 'subrip', selected: true, external: false },
      { id: 2, type: 'sub', lang: 'eng', title: 'English (SDH)', codec: 'subrip', selected: false, external: false },
      { id: 3, type: 'sub', lang: 'fre', title: 'French', codec: 'subrip', selected: false, external: false },
      { id: 4, type: 'sub', lang: 'jpn', title: 'Japanese PGS', codec: 'hdmv_pgs_subtitle', selected: false, external: false },
    ];
    mpv.activeSubId = 1;
    mpv.setSubTrack.mockClear();
    mpv.addSubtitle.mockClear();
    downloads.downloadSubtitleForItem.mockClear();

    // Pick embedded English (SDH) (track id 2) while streaming -> must download & addSubtitle, NOT setSubTrack(2)
    await manager.setSubtitleTrack(2);
    expect(downloads.downloadSubtitleForItem).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ep-1' }),
      expect.objectContaining({ index: 3 }),
      expect.anything(),
    );
    expect(mpv.addSubtitle).toHaveBeenCalledWith(
      '/tmp/subs/ep-1.eng.3.srt',
      true,
      { title: 'English (SDH)', lang: 'eng' },
    );
    expect(mpv.setSubTrack).not.toHaveBeenCalledWith(2);
    const extSdhId = mpv.activeSubId;
    expect(extSdhId).toBe(5);

    // Picking embedded track 2 again reuses the loaded external track id 5 without re-downloading
    downloads.downloadSubtitleForItem.mockClear();
    mpv.addSubtitle.mockClear();
    await manager.setSubtitleTrack(2);
    expect(downloads.downloadSubtitleForItem).not.toHaveBeenCalled();
    expect(mpv.addSubtitle).not.toHaveBeenCalled();
    expect(mpv.setSubTrack).toHaveBeenCalledWith(extSdhId);

    // Bitmap PGS track (id 4) cannot be extracted as text -> falls back directly to embedded setSubTrack(4)
    await manager.setSubtitleTrack(4);
    expect(mpv.setSubTrack).toHaveBeenCalledWith(4);
  });

  it('externalizes remote SetSubtitleStreamIndex for embedded text tracks when streaming', async () => {
    const { jf, mpv, downloads, manager } = createStreamHarness('stream');
    jf.getItem.mockResolvedValue(episode);
    downloads.downloadSubtitleForItem.mockResolvedValue({
      language: 'fre',
      title: 'French',
      codec: 'srt',
      filePath: '/tmp/subs/ep-1.fre.4.srt',
      streamIndex: 4,
    });

    mpv.tracks = [
      { id: 1, type: 'sub', lang: 'eng', title: 'English', codec: 'subrip', selected: true, external: false },
      { id: 2, type: 'sub', lang: 'eng', title: 'English (SDH)', codec: 'subrip', selected: false, external: false },
      { id: 3, type: 'sub', lang: 'fre', title: 'French', codec: 'subrip', selected: false, external: false },
    ];

    await manager.handleGeneralCommand({
      Name: 'SetSubtitleStreamIndex',
      Arguments: { Index: '4' },
    });

    expect(downloads.downloadSubtitleForItem).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ep-1' }),
      expect.objectContaining({ index: 4 }),
      expect.anything(),
    );
    expect(mpv.addSubtitle).toHaveBeenCalledWith('/tmp/subs/ep-1.fre.4.srt', true, {
      title: 'French',
      lang: 'fre',
    });
    expect(mpv.setSubTrack).not.toHaveBeenCalledWith(3);
  });

  it('cycles subtitles via j/J hud-action on streams without duplicates or embedded switches', async () => {
    const { jf, mpv, downloads, manager } = createStreamHarness('stream');
    jf.getItem.mockResolvedValue(episode);
    downloads.findCompletedByItemId.mockReturnValue(undefined);
    downloads.downloadSubtitleForItem.mockImplementation(
      async (_item: MediaItem, stream: MediaStreamInfo) => ({
        language: stream.language || 'und',
        title: stream.title || `Sub ${stream.index}`,
        codec: 'srt',
        filePath: `/tmp/subs/ep-1.${stream.language}.${stream.index}.srt`,
        streamIndex: stream.index,
      }),
    );

    await manager.playSolo('ep-1', true);
    mpv.tracks = [
      { id: 1, type: 'sub', lang: 'eng', title: 'English', codec: 'subrip', selected: false, external: false },
      { id: 2, type: 'sub', lang: 'fre', title: 'French', codec: 'subrip', selected: false, external: false },
    ];
    mpv.activeSubId = null;
    mpv.setSubTrack.mockClear();
    mpv.addSubtitle.mockClear();

    // Press j from Off -> loads English externally (id 3), never calls setSubTrack(1)
    mpv.emit('hud-action', { type: 'sub-cycle', direction: 'next' });
    await vi.waitFor(() => {
      expect(mpv.activeSubId).toBe(3);
    });
    expect(mpv.setSubTrack).not.toHaveBeenCalledWith(1);

    // Press j again -> loads French externally (id 4), skips duplicate embedded English!
    mpv.emit('hud-action', { type: 'sub-cycle', direction: 'next' });
    await vi.waitFor(() => {
      expect(mpv.activeSubId).toBe(4);
    });
    expect(mpv.setSubTrack).not.toHaveBeenCalledWith(2);

    // Press j again -> wraps around to Off ('no')
    mpv.emit('hud-action', { type: 'sub-cycle', direction: 'next' });
    await vi.waitFor(() => {
      expect(mpv.activeSubId).toBeNull();
    });
    expect(mpv.setSubTrack).toHaveBeenCalledWith('no');
  });

  it('selects priority embedded text tracks for pre-cache and deduplicates shadowed tracks in UI', () => {
    const picked = selectPriorityEmbeddedTextSubtitles(streams, 2);
    expect(picked.map((s) => s.index)).toEqual([2, 3]);

    const uiTracks = dedupeStreamSubtitleTracks(
      [
        { id: 1, type: 'sub', lang: 'eng', title: 'English', selected: false, external: false },
        { id: 2, type: 'sub', lang: 'fre', title: 'French', selected: false, external: false },
        { id: 3, type: 'sub', lang: 'eng', title: 'English', selected: true, external: true },
        { id: 4, type: 'sub', lang: 'eng', title: 'English · External', selected: false, external: true },
      ],
      3,
    );
    // Embedded English (id 1) is shadowed by extracted external English (id 3), while
    // French (id 2) and Jellyfin sidecar English · External (id 4) remain visible.
    expect(uiTracks.map((t) => t.id)).toEqual([2, 3, 4]);
  });
});
