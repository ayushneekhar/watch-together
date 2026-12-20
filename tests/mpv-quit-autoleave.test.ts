import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyMpvExit, MpvController, type MpvExitInfo } from '../electron/mpv';
import { shouldAutoLeaveRoomOnMpvExit, SyncPlayManager } from '../electron/syncplay';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('classifyMpvExit', () => {
  it('treats app-requested stops as internal even when mpv exits cleanly', () => {
    expect(classifyMpvExit({ intentional: true, ended: false, code: 0, signal: null })).toBe(
      'internal',
    );
    expect(classifyMpvExit({ intentional: true, ended: true, code: 0, signal: null })).toBe(
      'internal',
    );
    expect(
      classifyMpvExit({ intentional: true, ended: false, code: null, signal: 'SIGKILL' }),
    ).toBe('internal');
  });

  it('separates EOF auto-close, user quit and failures', () => {
    expect(classifyMpvExit({ intentional: false, ended: true, code: 0, signal: null })).toBe('eof');
    expect(classifyMpvExit({ intentional: false, ended: false, code: 0, signal: null })).toBe(
      'user-quit',
    );
    expect(classifyMpvExit({ intentional: false, ended: false, code: 2, signal: null })).toBe(
      'error',
    );
    expect(classifyMpvExit({ intentional: false, ended: false, code: 4, signal: null })).toBe(
      'error',
    );
    expect(
      classifyMpvExit({ intentional: false, ended: false, code: null, signal: 'SIGSEGV' }),
    ).toBe('error');
  });
});

describe('shouldAutoLeaveRoomOnMpvExit', () => {
  const base = {
    reason: 'user-quit' as const,
    inRoom: true,
    mpvTransitionActive: false,
    loadingQueueItem: false,
    waitingForDownload: false,
    playerRunning: false,
  };

  it('leaves only on a direct user quit while in a room', () => {
    expect(shouldAutoLeaveRoomOnMpvExit(base)).toEqual({ leave: true });
  });

  it('never leaves for internal restarts, EOF, crashes, or when outside a room', () => {
    for (const reason of ['internal', 'eof', 'error', undefined] as const) {
      expect(shouldAutoLeaveRoomOnMpvExit({ ...base, reason })).toEqual({
        leave: false,
        skipReason: 'not_user_quit',
      });
    }
    expect(shouldAutoLeaveRoomOnMpvExit({ ...base, inRoom: false })).toEqual({
      leave: false,
      skipReason: 'not_in_room',
    });
  });

  it('never leaves during item/source switches or download prompts', () => {
    expect(shouldAutoLeaveRoomOnMpvExit({ ...base, mpvTransitionActive: true })).toEqual({
      leave: false,
      skipReason: 'mpv_transition',
    });
    expect(shouldAutoLeaveRoomOnMpvExit({ ...base, loadingQueueItem: true })).toEqual({
      leave: false,
      skipReason: 'loading_queue_item',
    });
    expect(shouldAutoLeaveRoomOnMpvExit({ ...base, waitingForDownload: true })).toEqual({
      leave: false,
      skipReason: 'waiting_for_download',
    });
    expect(shouldAutoLeaveRoomOnMpvExit({ ...base, playerRunning: true })).toEqual({
      leave: false,
      skipReason: 'player_running',
    });
  });
});

/**
 * Minimal stand-in for the mpv binary: serves JSON IPC on --input-ipc-server, answers every
 * command, exits on `quit`, and can quit on its own (like a user pressing `q`) after a delay.
 */
const FAKE_MPV_SOURCE = `#!/usr/bin/env node
const net = require('node:net');
const fs = require('node:fs');
const arg = process.argv.find((a) => a.startsWith('--input-ipc-server='));
const ipcPath = arg.slice('--input-ipc-server='.length);
try { fs.rmSync(ipcPath, { force: true }); } catch {}
const server = net.createServer((conn) => {
  let buf = '';
  conn.setEncoding('utf-8');
  conn.on('error', () => {});
  conn.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      conn.write(JSON.stringify({ request_id: msg.request_id, error: 'success', data: null }) + '\\n');
      if (Array.isArray(msg.command) && msg.command[0] === 'quit') {
        setTimeout(() => process.exit(0), 10);
      }
    }
  });
});
server.listen(ipcPath);
const selfQuitMs = Number(process.env.FAKE_MPV_SELF_QUIT_MS || 0);
if (selfQuitMs > 0) setTimeout(() => process.exit(0), selfQuitMs);
setTimeout(() => process.exit(3), 15000);
`;

function installFakeMpv(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-fake-mpv-'));
  const bin = path.join(dir, 'mpv');
  fs.writeFileSync(bin, FAKE_MPV_SOURCE, { mode: 0o755 });
  const prev = {
    path: process.env.WT_MPV_PATH,
    headless: process.env.WT_MPV_HEADLESS,
    selfQuit: process.env.FAKE_MPV_SELF_QUIT_MS,
  };
  process.env.WT_MPV_PATH = bin;
  process.env.WT_MPV_HEADLESS = '1';
  cleanups.push(() => {
    process.env.WT_MPV_PATH = prev.path;
    process.env.WT_MPV_HEADLESS = prev.headless;
    process.env.FAKE_MPV_SELF_QUIT_MS = prev.selfQuit;
    if (prev.path === undefined) delete process.env.WT_MPV_PATH;
    if (prev.headless === undefined) delete process.env.WT_MPV_HEADLESS;
    if (prev.selfQuit === undefined) delete process.env.FAKE_MPV_SELF_QUIT_MS;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

function nextExit(controller: MpvController): Promise<MpvExitInfo> {
  return new Promise((resolve) => controller.once('exit', resolve));
}

const OPEN_OPTS = {
  itemId: 'ep-1',
  title: 'Severance — Hello, Ms. Cobel',
  source: '/tmp/fake-episode.mkv',
  sourceMode: 'local' as const,
};

describe.skipIf(process.platform === 'win32')('MpvController exit reasons (fake mpv binary)', () => {
  it('reports internal for app-requested stops and item switches', async () => {
    installFakeMpv();
    const controller = new MpvController();
    cleanups.push(() => controller.stop());

    await controller.open(OPEN_OPTS);
    expect(controller.isRunning()).toBe(true);

    // Item switch: open() stops the previous process first
    const switchExit = nextExit(controller);
    await controller.open({ ...OPEN_OPTS, itemId: 'ep-2' });
    expect((await switchExit).reason).toBe('internal');
    expect(controller.isRunning()).toBe(true);

    const stopExit = nextExit(controller);
    await controller.stop();
    const info = await stopExit;
    expect(info.reason).toBe('internal');
    expect(info.itemId).toBe('ep-2');
  }, 20_000);

  it('reports user-quit when mpv closes on its own with exit code 0', async () => {
    installFakeMpv();
    process.env.FAKE_MPV_SELF_QUIT_MS = '400';
    const controller = new MpvController();
    cleanups.push(() => controller.stop());

    const exited = nextExit(controller);
    await controller.open(OPEN_OPTS);
    const info = await exited;
    expect(info.reason).toBe('user-quit');
    expect(info.code).toBe(0);
    expect(controller.isRunning()).toBe(false);
  }, 20_000);
});

function createHarness() {
  const jf = new EventEmitter() as EventEmitter & Record<string, ReturnType<typeof vi.fn>>;
  jf.getAccessToken = vi.fn().mockReturnValue('tok');
  jf.getUtcTime = vi.fn().mockImplementation(async () => {
    const iso = new Date().toISOString();
    return { RequestReceptionTime: iso, ResponseTransmissionTime: iso };
  });
  jf.syncPlayList = vi.fn().mockResolvedValue([
    {
      groupId: 'room-1',
      groupName: 'Watch Together',
      state: 'Playing',
      participants: ['Ayush', 'Amrita'],
      lastUpdatedAt: new Date().toISOString(),
    },
  ]);
  jf.getSessions = vi.fn().mockResolvedValue([]);
  for (const name of [
    'syncPlayJoin',
    'syncPlayLeave',
    'syncPlayPing',
    'syncPlayReady',
    'syncPlayBuffering',
    'reportPlaybackStart',
    'reportPlaybackProgress',
    'reportPlaybackStopped',
    'markItemPlayed',
  ]) {
    jf[name] = vi.fn().mockResolvedValue(undefined);
  }
  jf.getItem = vi.fn().mockImplementation(async (id: string) => ({
    id,
    name: 'Hello, Ms. Cobel',
    type: 'Episode',
    seriesName: 'Severance',
    mediaSourceId: 'ms-1',
    runtimeTicks: 3000 * 10_000_000,
    streams: [],
  }));
  jf.measureThroughputMbps = vi.fn().mockResolvedValue(5);
  jf.getStreamUrl = vi.fn().mockReturnValue('http://jf/stream');
  jf.connectWebSocket = vi.fn();
  jf.disconnectWebSocket = vi.fn();

  const mpv = new EventEmitter() as EventEmitter & Record<string, unknown> & {
    running: boolean;
  };
  mpv.running = false;
  mpv.isRunning = vi.fn(() => mpv.running);
  mpv.getState = vi.fn(() => ({
    running: mpv.running,
    itemId: mpv.running ? 'ep-1' : null,
    itemTitle: null,
    sourceMode: 'local',
    filePath: null,
    paused: false,
    positionSec: 0,
    durationSec: 0,
    speed: 1,
    buffering: false,
    tracks: [],
    activeAudioId: null,
    activeSubId: null,
    volume: 100,
    mpvAvailable: true,
    mpvPath: '/usr/bin/mpv',
  }));
  mpv.open = vi.fn().mockImplementation(async () => {
    mpv.running = true;
  });
  for (const name of ['setPause', 'setSpeed', 'seek', 'showOsd', 'stop', 'addSubtitle']) {
    mpv[name] = vi.fn().mockResolvedValue(undefined);
  }
  mpv.waitUntilReady = vi.fn().mockResolvedValue(undefined);
  mpv.waitForDecode = vi.fn().mockResolvedValue(undefined);

  const downloads = {
    findCompletedByItemId: vi.fn().mockReturnValue(undefined),
    updateLocalProgress: vi.fn(),
    syncDirtyProgress: vi.fn().mockResolvedValue({ synced: 0, failed: 0 }),
  };
  const storage = {
    getSettings: vi.fn().mockReturnValue({ autoJoinGroup: true, autoStreamOnFastConnection: false }),
    getSecrets: vi.fn().mockReturnValue({ deviceId: 'dev-1', username: 'Ayush' }),
  };

  const manager = new SyncPlayManager(jf as never, mpv as never, downloads as never, storage as never);
  return { jf, mpv, downloads, manager };
}

function emitExit(mpv: EventEmitter & { running: boolean }, reason: MpvExitInfo['reason']): void {
  mpv.running = false;
  mpv.emit('exit', {
    itemId: 'ep-1',
    positionSec: 120,
    durationSec: 3000,
    ended: reason === 'eof',
    code: 0,
    signal: null,
    stderr: '',
    reason,
  } satisfies MpvExitInfo);
}

describe('SyncPlayManager auto-leaves the room when the user closes mpv', () => {
  it('leaves the SyncPlay group on a direct user quit', async () => {
    const { jf, mpv, manager } = createHarness();
    await manager.joinGroup('room-1');
    expect(manager.getState().inGroup).toBe(true);

    emitExit(mpv, 'user-quit');

    await vi.waitFor(() => expect(jf.syncPlayLeave).toHaveBeenCalledTimes(1));
    const state = manager.getState();
    expect(state.inGroup).toBe(false);
    expect(state.groupId).toBeNull();
    expect(state.lastEventMessage).toBe('Left room — player closed');
  });

  it('stays in the room for internal restarts, EOF auto-close and crashes', async () => {
    const { jf, mpv, manager } = createHarness();
    await manager.joinGroup('room-1');

    emitExit(mpv, 'internal');
    emitExit(mpv, 'eof');
    emitExit(mpv, 'error');
    await new Promise((r) => setTimeout(r, 20));

    expect(jf.syncPlayLeave).not.toHaveBeenCalled();
    expect(manager.getState().inGroup).toBe(true);
  });

  it('stays in the room when mpv exits while Watch Together is switching items', async () => {
    const { jf, mpv, downloads, manager } = createHarness();
    await manager.joinGroup('room-1');
    downloads.findCompletedByItemId.mockReturnValue({
      itemId: 'ep-2',
      filePath: '/videos/ep2.mkv',
      mediaSourceId: 'ms-2',
      quality: 'original',
      subtitles: [],
    });
    // The previous process closes "by itself" in the middle of open() (e.g. a racing user
    // close during an episode switch): the explicit transition flag keeps the room.
    (mpv.open as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      emitExit(mpv, 'user-quit');
      mpv.running = true;
    });

    jf.emit('syncplay-group-update', {
      Type: 'PlayQueue',
      GroupId: 'room-1',
      Data: {
        Reason: 'NewPlaylist',
        LastUpdate: new Date().toISOString(),
        Playlist: [{ ItemId: 'ep-2', PlaylistItemId: 'pl-2' }],
        PlayingItemIndex: 0,
        StartPositionTicks: 0,
        IsPlaying: false,
        ShuffleMode: 'Sorted',
        RepeatMode: 'RepeatNone',
      },
    });

    await vi.waitFor(() => expect(mpv.open).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(jf.syncPlayLeave).not.toHaveBeenCalled();
    expect(manager.getState().inGroup).toBe(true);
  });

  it('stays in the room while the download / stream prompt is showing', async () => {
    const { jf, mpv, manager } = createHarness();
    await manager.joinGroup('room-1');

    // Partner queued an item we have not downloaded on a slow link -> prompt shown
    jf.emit('syncplay-group-update', {
      Type: 'PlayQueue',
      GroupId: 'room-1',
      Data: {
        Reason: 'NewPlaylist',
        LastUpdate: new Date().toISOString(),
        Playlist: [{ ItemId: 'ep-9', PlaylistItemId: 'pl-9' }],
        PlayingItemIndex: 0,
        StartPositionTicks: 0,
        IsPlaying: false,
        ShuffleMode: 'Sorted',
        RepeatMode: 'RepeatNone',
      },
    });
    await vi.waitFor(() => expect(manager.getState().waitingForDownloadItem).not.toBeNull());

    emitExit(mpv, 'user-quit');
    await new Promise((r) => setTimeout(r, 20));
    expect(jf.syncPlayLeave).not.toHaveBeenCalled();
    expect(manager.getState().inGroup).toBe(true);
  });

  it('does nothing for a solo-playback user quit', async () => {
    const { jf, mpv, manager } = createHarness();
    emitExit(mpv, 'user-quit');
    await new Promise((r) => setTimeout(r, 20));
    expect(jf.syncPlayLeave).not.toHaveBeenCalled();
    expect(manager.getState().inGroup).toBe(false);
  });
});
