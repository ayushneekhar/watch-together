import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DownloadManager } from '../electron/downloader';
import {
  JELLYFIN_SESSION_CAPABILITIES,
  JellyfinClient,
  parseSetSubtitleStreamIndexCommand,
} from '../electron/jellyfin';
import { MpvController } from '../electron/mpv';
import { SyncPlayManager } from '../electron/syncplay';
import type { DownloadEntry, MediaItem, MpvTrack } from '../shared/types';

function makeDownloadEntry(overrides: Partial<DownloadEntry> = {}): DownloadEntry {
  return {
    id: 'dl-1',
    itemId: 'movie-1',
    mediaSourceId: 'ms-1',
    title: 'Dune',
    itemType: 'Movie',
    quality: '1080p',
    status: 'completed',
    downloadedBytes: 1_000_000,
    totalBytes: 1_000_000,
    speedBytesPerSec: 0,
    filePath: '/tmp/dune.mkv',
    partPath: '',
    subtitles: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('Jellyfin session capabilities & SetSubtitleStreamIndex command parsing', () => {
  it('advertises SupportsRemoteControl and SetSubtitleStreamIndex in session capabilities', () => {
    expect(JELLYFIN_SESSION_CAPABILITIES.SupportsRemoteControl).toBe(true);
    expect(JELLYFIN_SESSION_CAPABILITIES.SupportsMediaControl).toBe(true);
    expect(JELLYFIN_SESSION_CAPABILITIES.SupportedCommands).toContain('SetSubtitleStreamIndex');
    expect(JELLYFIN_SESSION_CAPABILITIES.SupportedCommands).toContain('PlayState');
    expect(JELLYFIN_SESSION_CAPABILITIES.SupportedCommands).toContain('Play');
  });

  it('parses SetSubtitleStreamIndex case-insensitively with string or integer indices', () => {
    expect(
      parseSetSubtitleStreamIndexCommand({
        Name: 'SetSubtitleStreamIndex',
        Arguments: { Index: '4' },
      }),
    ).toEqual({ matched: true, index: 4 });

    expect(
      parseSetSubtitleStreamIndexCommand({
        Name: 'setsubtitlestreamindex',
        Arguments: { Index: 0 },
      }),
    ).toEqual({ matched: true, index: 0 });

    expect(
      parseSetSubtitleStreamIndexCommand({
        Name: 'SetSubtitleStreamIndex',
        Arguments: { index: '12' },
      }),
    ).toEqual({ matched: true, index: 12 });
  });

  it('treats -1, null, empty, or missing Index as disabling subtitles (-1)', () => {
    expect(
      parseSetSubtitleStreamIndexCommand({
        Name: 'SetSubtitleStreamIndex',
        Arguments: { Index: -1 },
      }),
    ).toEqual({ matched: true, index: -1 });

    expect(
      parseSetSubtitleStreamIndexCommand({
        Name: 'SetSubtitleStreamIndex',
        Arguments: { Index: '-1' },
      }),
    ).toEqual({ matched: true, index: -1 });

    expect(
      parseSetSubtitleStreamIndexCommand({
        Name: 'SetSubtitleStreamIndex',
        Arguments: { Index: null },
      }),
    ).toEqual({ matched: true, index: -1 });

    expect(
      parseSetSubtitleStreamIndexCommand({
        Name: 'SetSubtitleStreamIndex',
        Arguments: {},
      }),
    ).toEqual({ matched: true, index: -1 });
  });

  it('ignores unrelated or malformed GeneralCommand payloads', () => {
    expect(parseSetSubtitleStreamIndexCommand(null)).toEqual({ matched: false });
    expect(
      parseSetSubtitleStreamIndexCommand({ Name: 'SetAudioStreamIndex', Arguments: { Index: '1' } }),
    ).toEqual({ matched: false });
    expect(
      parseSetSubtitleStreamIndexCommand({
        Name: 'SetSubtitleStreamIndex',
        Arguments: { Index: 'not-a-number' },
      }),
    ).toEqual({ matched: false });
  });
});

describe('MpvController subtitle IPC helpers', () => {
  it('is a safe no-op when mpv is not running', async () => {
    const mpv = new MpvController();
    await expect(mpv.addSubtitle('/tmp/en.srt', true)).resolves.toBeUndefined();
    await expect(mpv.addSubtitle('/tmp/en.srt', false)).resolves.toBeUndefined();
    await expect(mpv.disableSubtitles()).resolves.toBeUndefined();
  });

  it('sends sub-add (select/auto) and sid=no commands over mpv JSON IPC', async () => {
    const received: Array<{ command: unknown[]; request_id: number }> = [];
    const sockPath = path.join(os.tmpdir(), `wt-mpv-sub-test-${process.pid}-${Date.now()}.sock`);
    const server = net.createServer((conn) => {
      let buf = '';
      conn.setEncoding('utf-8');
      conn.on('data', (chunk: string) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as { command: unknown[]; request_id: number };
          received.push(msg);
          conn.write(JSON.stringify({ request_id: msg.request_id, error: 'success', data: null }) + '\n');
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const client = net.createConnection(sockPath);
    await new Promise<void>((resolve) => client.once('connect', resolve));

    try {
      const mpv = new MpvController();
      const internal = mpv as unknown as {
        socket: net.Socket | null;
        handleIpcData: (chunk: string) => void;
      };
      internal.socket = client;
      client.setEncoding('utf-8');
      client.on('data', (chunk: string) => internal.handleIpcData(chunk));

      await mpv.addSubtitle('/movies/dune.eng.3.srt', true);
      await mpv.addSubtitle('/movies/dune.spa.4.vtt', false);
      await mpv.disableSubtitles();

      expect(received.map((m) => m.command)).toEqual([
        ['sub-add', '/movies/dune.eng.3.srt', 'select'],
        ['sub-add', '/movies/dune.spa.4.vtt', 'auto'],
        ['set_property', 'sid', 'no'],
      ]);
    } finally {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(sockPath, { force: true });
    }
  });
});

describe('SyncPlayManager live remote subtitle push & launch-time sync', () => {
  function createHarness() {
    const jf = new EventEmitter() as EventEmitter & {
      getAccessToken: ReturnType<typeof vi.fn>;
      getUtcTime: ReturnType<typeof vi.fn>;
      syncPlayList: ReturnType<typeof vi.fn>;
      getSessions: ReturnType<typeof vi.fn>;
      getItem: ReturnType<typeof vi.fn>;
      reportPlaybackStart: ReturnType<typeof vi.fn>;
      reportPlaybackProgress: ReturnType<typeof vi.fn>;
      reportPlaybackStopped: ReturnType<typeof vi.fn>;
      connectWebSocket: ReturnType<typeof vi.fn>;
      disconnectWebSocket: ReturnType<typeof vi.fn>;
    };
    jf.getAccessToken = vi.fn().mockReturnValue('tok');
    jf.getUtcTime = vi.fn().mockResolvedValue({
      RequestReceptionTime: new Date().toISOString(),
      ResponseTransmissionTime: new Date().toISOString(),
    });
    jf.syncPlayList = vi.fn().mockResolvedValue([]);
    jf.getSessions = vi.fn().mockResolvedValue([]);
    jf.getItem = vi.fn();
    jf.reportPlaybackStart = vi.fn().mockResolvedValue(undefined);
    jf.reportPlaybackProgress = vi.fn().mockResolvedValue(undefined);
    jf.reportPlaybackStopped = vi.fn().mockResolvedValue(undefined);
    jf.connectWebSocket = vi.fn();
    jf.disconnectWebSocket = vi.fn();

    const mpv = new EventEmitter() as EventEmitter & {
      running: boolean;
      itemId: string | null;
      tracks: MpvTrack[];
      activeSubId: number | null;
      isRunning: ReturnType<typeof vi.fn>;
      getState: ReturnType<typeof vi.fn>;
      open: ReturnType<typeof vi.fn>;
      waitUntilReady: ReturnType<typeof vi.fn>;
      addSubtitle: ReturnType<typeof vi.fn>;
      disableSubtitles: ReturnType<typeof vi.fn>;
      setSubTrack: ReturnType<typeof vi.fn>;
      showOsd: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    };
    mpv.running = true;
    mpv.itemId = 'movie-1';
    mpv.tracks = [];
    mpv.activeSubId = null;
    mpv.isRunning = vi.fn(() => mpv.running);
    mpv.getState = vi.fn(() => ({
      running: mpv.running,
      itemId: mpv.itemId,
      itemTitle: 'Dune',
      sourceMode: 'local' as const,
      filePath: '/tmp/dune.mkv',
      paused: false,
      positionSec: 120,
      durationSec: 7200,
      speed: 1,
      buffering: false,
      tracks: mpv.tracks,
      activeAudioId: 1,
      activeSubId: mpv.activeSubId,
      mpvAvailable: true,
      mpvPath: '/usr/bin/mpv',
    }));
    mpv.open = vi.fn().mockImplementation(async (opts: { itemId: string }) => {
      mpv.running = true;
      mpv.itemId = opts.itemId;
    });
    mpv.waitUntilReady = vi.fn().mockResolvedValue(undefined);
    mpv.addSubtitle = vi.fn().mockImplementation(async (filePath: string, select = true) => {
      const nextId = mpv.tracks.length + 1;
      mpv.tracks.push({
        id: nextId,
        type: 'sub',
        selected: select,
        external: true,
        externalFilename: filePath,
      });
      if (select) mpv.activeSubId = nextId;
    });
    mpv.disableSubtitles = vi.fn().mockImplementation(async () => {
      mpv.activeSubId = null;
    });
    mpv.setSubTrack = vi.fn().mockImplementation(async (id: number | 'no') => {
      mpv.activeSubId = id === 'no' ? null : id;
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

  it('downloads and hot-injects external subtitle on SetSubtitleStreamIndex and guards duplicates', async () => {
    const { jf, mpv, downloads, manager } = createHarness();
    const movie: MediaItem = {
      id: 'movie-1',
      name: 'Dune',
      type: 'Movie',
      mediaSourceId: 'ms-1',
      streams: [
        { index: 0, type: 'Video', codec: 'h264' },
        {
          index: 3,
          type: 'Subtitle',
          codec: 'subrip',
          language: 'eng',
          displayTitle: 'English',
          isExternal: true,
          isTextSubtitleStream: true,
        },
      ],
    };
    jf.getItem.mockResolvedValue(movie);
    downloads.downloadSubtitleForItem.mockResolvedValue({
      language: 'eng',
      title: 'English',
      codec: 'srt',
      filePath: '/tmp/Dune.eng.3.srt',
      streamIndex: 3,
    });

    await manager.handleGeneralCommand({
      Name: 'SetSubtitleStreamIndex',
      Arguments: { Index: '3' },
    });

    expect(downloads.downloadSubtitleForItem).toHaveBeenCalledTimes(1);
    expect(mpv.addSubtitle).toHaveBeenCalledWith('/tmp/Dune.eng.3.srt', true, {
      title: 'English · External',
      lang: 'eng',
    });
    expect(mpv.showOsd).toHaveBeenCalledWith('Subtitles: English', 2500);
    expect(manager.getState().lastEventMessage).toBe('Subtitles: English');

    // Duplicate command for the same active stream index is ignored
    await manager.handleGeneralCommand({
      Name: 'SetSubtitleStreamIndex',
      Arguments: { Index: '3' },
    });
    expect(downloads.downloadSubtitleForItem).toHaveBeenCalledTimes(1);
    expect(mpv.addSubtitle).toHaveBeenCalledTimes(1);

    // Disable subtitles via -1
    await manager.handleGeneralCommand({
      Name: 'SetSubtitleStreamIndex',
      Arguments: { Index: '-1' },
    });
    expect(mpv.disableSubtitles).toHaveBeenCalledTimes(1);
    expect(mpv.showOsd).toHaveBeenCalledWith('Subtitles: Off', 2500);

    // Re-enabling stream 3 reuses the already-loaded mpv track via setSubTrack instead of duplicating sub-add
    await manager.handleGeneralCommand({
      Name: 'SetSubtitleStreamIndex',
      Arguments: { Index: 3 },
    });
    expect(mpv.setSubTrack).toHaveBeenCalledWith(1);
    expect(mpv.addSubtitle).toHaveBeenCalledTimes(1);
  });

  it('falls back to matching embedded subtitle track in mpv for bitmap subtitles', async () => {
    const { jf, mpv, downloads, manager } = createHarness();
    mpv.tracks = [
      { id: 1, type: 'sub', lang: 'eng', codec: 'hdmv_pgs_subtitle', selected: false, external: false },
      { id: 2, type: 'sub', lang: 'fre', codec: 'hdmv_pgs_subtitle', selected: false, external: false },
    ];
    jf.getItem.mockResolvedValue({
      id: 'movie-1',
      name: 'Dune',
      type: 'Movie',
      mediaSourceId: 'ms-1',
      streams: [
        { index: 2, type: 'Subtitle', codec: 'pgssub', language: 'eng', isExternal: false, isTextSubtitleStream: false },
        {
          index: 3,
          type: 'Subtitle',
          codec: 'pgssub',
          language: 'fre',
          displayTitle: 'French (PGS)',
          isExternal: false,
          isTextSubtitleStream: false,
        },
      ],
    });

    await manager.handleGeneralCommand({
      Name: 'SetSubtitleStreamIndex',
      Arguments: { Index: '3' },
    });

    expect(downloads.downloadSubtitleForItem).not.toHaveBeenCalled();
    expect(mpv.setSubTrack).toHaveBeenCalledWith(2);
    expect(mpv.showOsd).toHaveBeenCalledWith('Subtitles: French (PGS)', 2500);
  });

  it('syncs newly added external subtitles in the background on local mpv launch', async () => {
    const { jf, mpv, downloads, manager } = createHarness();
    const localEntry = makeDownloadEntry({ itemId: 'movie-1', filePath: '/tmp/dune.mkv' });
    downloads.findCompletedByItemId.mockReturnValue(localEntry);
    jf.getItem.mockResolvedValue({
      id: 'movie-1',
      name: 'Dune',
      type: 'Movie',
      mediaSourceId: 'ms-1',
      streams: [
        {
          index: 5,
          type: 'Subtitle',
          codec: 'subrip',
          language: 'eng',
          displayTitle: 'English (New)',
          isExternal: true,
          isTextSubtitleStream: true,
        },
      ],
    });
    downloads.syncNewExternalSubtitles.mockResolvedValue([
      {
        language: 'eng',
        title: 'English (New)',
        codec: 'srt',
        filePath: '/tmp/dune.eng.5.srt',
        streamIndex: 5,
      },
    ]);

    await manager.playSolo('movie-1');
    // Allow background launch-time sync microtasks to settle
    await new Promise((r) => setTimeout(r, 20));

    expect(downloads.syncNewExternalSubtitles).toHaveBeenCalledTimes(1);
    expect(mpv.addSubtitle).toHaveBeenCalledWith('/tmp/dune.eng.5.srt', false, {
      title: 'English (New) · External',
      lang: 'eng',
    });
    expect(mpv.showOsd).toHaveBeenCalledWith('Subtitles synced: English (New)', 2500);
  });
});

describe('DownloadManager subtitle download & persistence', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('downloads external subtitle alongside movie, persists to DownloadEntry, and skips duplicates', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-sub-dl-'));
    tmpDirs.push(tmpDir);
    const moviePath = path.join(tmpDir, 'Dune (2021).mkv');
    fs.writeFileSync(moviePath, 'fake-mkv');

    const entry = makeDownloadEntry({
      itemId: 'movie-1',
      filePath: moviePath,
      subtitles: [],
    });

    const storage = {
      getDownloads: vi.fn().mockReturnValue([entry]),
      saveDownloads: vi.fn(),
      getSettings: vi.fn().mockReturnValue({ downloadDir: tmpDir }),
    };

    const jf = new JellyfinClient();
    jf.configure({
      serverUrl: 'https://jf.example',
      deviceId: 'dev-1',
      accessToken: 'tok',
      userId: 'u-1',
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response('1\n00:00:01,000 --> 00:00:03,000\nHello world\n', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const dm = new DownloadManager(storage as never, jf);
    const item: MediaItem = {
      id: 'movie-1',
      name: 'Dune',
      type: 'Movie',
      mediaSourceId: 'ms-1',
      streams: [
        {
          index: 4,
          type: 'Subtitle',
          codec: 'subrip',
          language: 'eng',
          displayTitle: 'English',
          isExternal: true,
          isTextSubtitleStream: true,
        },
      ],
    };

    const first = await dm.downloadSubtitleForItem(item, item.streams![0]);
    expect(first).not.toBeNull();
    expect(first?.filePath).toBe(path.join(tmpDir, 'Dune (2021).eng.4.srt'));
    expect(fs.readFileSync(first!.filePath, 'utf-8')).toContain('Hello world');
    expect(storage.saveDownloads).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second call reuses existing non-empty file without hitting network again
    const second = await dm.downloadSubtitleForItem(item, item.streams![0]);
    expect(second?.filePath).toBe(first?.filePath);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // syncNewExternalSubtitles also skips already-downloaded subtitle
    const added = await dm.syncNewExternalSubtitles(item);
    expect(added).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stores subtitles for linked/imported files in downloadDir/subtitles/<itemId>', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-sub-linked-'));
    const externalMovieDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-sub-ext-'));
    tmpDirs.push(tmpDir, externalMovieDir);

    const linkedMoviePath = path.join(externalMovieDir, 'Imported.mkv');
    fs.writeFileSync(linkedMoviePath, 'fake-mkv');

    const entry = makeDownloadEntry({
      itemId: 'movie-linked',
      filePath: linkedMoviePath,
      isLinked: true,
      subtitles: [],
    });

    const storage = {
      getDownloads: vi.fn().mockReturnValue([entry]),
      saveDownloads: vi.fn(),
      getSettings: vi.fn().mockReturnValue({ downloadDir: tmpDir }),
    };

    const jf = new JellyfinClient();
    jf.configure({
      serverUrl: 'https://jf.example',
      deviceId: 'dev-1',
      accessToken: 'tok',
      userId: 'u-1',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n', { status: 200 })),
    );

    const dm = new DownloadManager(storage as never, jf);
    const item: MediaItem = {
      id: 'movie-linked',
      name: 'Imported Movie',
      type: 'Movie',
      mediaSourceId: 'ms-linked',
      streams: [
        {
          index: 2,
          type: 'Subtitle',
          codec: 'webvtt',
          language: 'eng',
          displayTitle: 'English',
          isExternal: true,
          isTextSubtitleStream: true,
        },
      ],
    };

    const sub = await dm.downloadSubtitleForItem(item, item.streams![0]);
    expect(sub).not.toBeNull();
    expect(sub?.filePath.startsWith(path.join(tmpDir, 'subtitles', 'movie-linked'))).toBe(true);
    expect(fs.existsSync(sub!.filePath)).toBe(true);
  });
});
