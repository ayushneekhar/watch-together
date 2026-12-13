import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DownloadManager } from '../electron/downloader';
import { JellyfinClient, parseSetSubtitleStreamIndexCommand } from '../electron/jellyfin';
import { MpvController, dedupeExternalSubtitlePaths } from '../electron/mpv';
import { SyncPlayManager } from '../electron/syncplay';
import { isTranscoderKeptSubtitleCodec } from '../shared/subtitle-codecs';
import {
  embeddedSubtitleStreamsForSource,
  findEmbeddedMpvSubTrack,
  formatSubtitleTrackTitle,
  mapEmbeddedMpvSubToJellyfinIndex,
  mapMpvAudioToJellyfinIndex,
} from '../shared/subtitle-tracks';
import type { DownloadEntry, MediaItem, MediaStreamInfo, MpvTrack } from '../shared/types';

function makeDownloadEntry(overrides: Partial<DownloadEntry> = {}): DownloadEntry {
  return {
    id: 'dl-1',
    itemId: 'movie-1',
    mediaSourceId: 'ms-1',
    title: 'Dune',
    itemType: 'Movie',
    quality: 'original',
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

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createHarness() {
  const jf = new EventEmitter() as EventEmitter & Record<string, ReturnType<typeof vi.fn>>;
  jf.getAccessToken = vi.fn().mockReturnValue('tok');
  jf.getUtcTime = vi.fn().mockResolvedValue({
    RequestReceptionTime: new Date().toISOString(),
    ResponseTransmissionTime: new Date().toISOString(),
  });
  jf.syncPlayList = vi.fn().mockResolvedValue([]);
  jf.getSessions = vi.fn().mockResolvedValue([]);
  jf.getItem = vi.fn();
  jf.getStreamUrl = vi.fn().mockReturnValue('https://jf.example/Videos/movie-1/stream');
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
    activeAudioId: number | null;
  } & Record<string, ReturnType<typeof vi.fn>>;
  mpv.running = true;
  mpv.itemId = 'movie-1';
  mpv.tracks = [];
  mpv.activeSubId = null;
  mpv.activeAudioId = null;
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
    activeAudioId: mpv.activeAudioId,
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
    const nextId = Math.max(0, ...mpv.tracks.map((t) => t.id)) + 1;
    mpv.tracks.push({ id: nextId, type: 'sub', selected: select, external: true, externalFilename: filePath });
    if (select) mpv.activeSubId = nextId;
  });
  mpv.reloadSubtitle = vi.fn().mockImplementation(async (trackId: number, filePath: string) => {
    mpv.tracks = mpv.tracks.filter((t) => t.id !== trackId);
    await mpv.addSubtitle(filePath, true);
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
    getSecrets: vi.fn().mockReturnValue({ deviceId: 'dev-1', username: 'Amrita' }),
  };

  const manager = new SyncPlayManager(jf as never, mpv as never, downloads as never, storage as never);
  return { jf, mpv, downloads, storage, manager };
}

const externalEnglish: MediaStreamInfo = {
  index: 3,
  type: 'Subtitle',
  codec: 'subrip',
  language: 'eng',
  displayTitle: 'English - SUBRIP - External',
  isExternal: true,
  isTextSubtitleStream: true,
};

function movieWith(streams: MediaStreamInfo[]): MediaItem {
  return { id: 'movie-1', name: 'Dune', type: 'Movie', mediaSourceId: 'ms-1', streams };
}

describe('SetSubtitleStreamIndex Reload / Version arguments', () => {
  it('parses optional Reload and Version flags', () => {
    expect(
      parseSetSubtitleStreamIndexCommand({
        Name: 'SetSubtitleStreamIndex',
        Arguments: { Index: '3', Reload: 'true', Version: 'abc123' },
      }),
    ).toEqual({ matched: true, index: 3, reload: true, version: 'abc123' });

    expect(
      parseSetSubtitleStreamIndexCommand({
        Name: 'SetSubtitleStreamIndex',
        Arguments: { Index: '3', Reload: 'false' },
      }),
    ).toStrictEqual({ matched: true, index: 3 });

    expect(
      parseSetSubtitleStreamIndexCommand({
        Name: 'SetSubtitleStreamIndex',
        Arguments: { Index: '-1', Reload: 'true' },
      }),
    ).toStrictEqual({ matched: true, index: -1 });
  });
});

describe('SyncPlayManager remote subtitle reload, races and track sync', () => {
  it('re-downloads and reloads the same index when Reload is set', async () => {
    const { jf, mpv, downloads, manager } = createHarness();
    jf.getItem.mockResolvedValue(movieWith([externalEnglish]));
    downloads.downloadSubtitleForItem.mockResolvedValue({
      language: 'eng',
      title: 'English',
      codec: 'srt',
      filePath: '/tmp/Dune.eng.3.srt',
      streamIndex: 3,
    });

    await manager.handleGeneralCommand({ Name: 'SetSubtitleStreamIndex', Arguments: { Index: '3' } });
    expect(mpv.addSubtitle).toHaveBeenCalledTimes(1);
    expect(downloads.downloadSubtitleForItem).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ index: 3 }),
      expect.objectContaining({ forceRedownload: false }),
    );

    // Plain duplicate is still ignored
    await manager.handleGeneralCommand({ Name: 'SetSubtitleStreamIndex', Arguments: { Index: '3' } });
    expect(downloads.downloadSubtitleForItem).toHaveBeenCalledTimes(1);

    await manager.handleGeneralCommand({
      Name: 'SetSubtitleStreamIndex',
      Arguments: { Index: '3', Reload: 'true' },
    });
    expect(downloads.downloadSubtitleForItem).toHaveBeenCalledTimes(2);
    expect(downloads.downloadSubtitleForItem).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ index: 3 }),
      expect.objectContaining({ forceRedownload: true }),
    );
    expect(mpv.reloadSubtitle).toHaveBeenCalledWith(1, '/tmp/Dune.eng.3.srt', true, {
      title: 'English · External',
      lang: 'eng',
    });
    expect(mpv.tracks.filter((t) => t.type === 'sub')).toHaveLength(1);
    expect(manager.getState().lastEventMessage).toBe('Subtitles updated: English - SUBRIP - External');
  });

  it('reloads when the Version token changes and skips when it repeats', async () => {
    const { jf, mpv, downloads, manager } = createHarness();
    jf.getItem.mockResolvedValue(movieWith([externalEnglish]));
    downloads.downloadSubtitleForItem.mockResolvedValue({
      language: 'eng',
      title: 'English',
      codec: 'srt',
      filePath: '/tmp/Dune.eng.3.srt',
      streamIndex: 3,
    });

    const send = (version: string) =>
      manager.handleGeneralCommand({
        Name: 'SetSubtitleStreamIndex',
        Arguments: { Index: '3', Version: version },
      });

    await send('v1');
    expect(downloads.downloadSubtitleForItem).toHaveBeenCalledTimes(1);
    await send('v1');
    expect(downloads.downloadSubtitleForItem).toHaveBeenCalledTimes(1);
    await send('v2');
    expect(downloads.downloadSubtitleForItem).toHaveBeenCalledTimes(2);
    expect(mpv.reloadSubtitle).toHaveBeenCalledTimes(1);
  });

  it('discards a stale slower subtitle switch (A then B leaves B active)', async () => {
    const { jf, mpv, downloads, manager } = createHarness();
    const spanish: MediaStreamInfo = { ...externalEnglish, index: 4, language: 'spa', displayTitle: 'Spanish' };
    jf.getItem.mockResolvedValue(movieWith([externalEnglish, spanish]));

    const slowA = deferred<unknown>();
    downloads.downloadSubtitleForItem.mockImplementation(async (_item: MediaItem, stream: MediaStreamInfo) => {
      if (stream.index === 3) return slowA.promise;
      return { language: 'spa', title: 'Spanish', codec: 'srt', filePath: '/tmp/Dune.spa.4.srt', streamIndex: 4 };
    });

    const a = manager.handleGeneralCommand({ Name: 'SetSubtitleStreamIndex', Arguments: { Index: '3' } });
    await new Promise((r) => setTimeout(r, 5));
    await manager.handleGeneralCommand({ Name: 'SetSubtitleStreamIndex', Arguments: { Index: '4' } });
    slowA.resolve({ language: 'eng', title: 'English', codec: 'srt', filePath: '/tmp/Dune.eng.3.srt', streamIndex: 3 });
    await a;

    expect(mpv.addSubtitle).toHaveBeenCalledTimes(1);
    expect(mpv.addSubtitle).toHaveBeenCalledWith('/tmp/Dune.spa.4.srt', true, expect.anything());
    expect(manager.getState().lastEventMessage).toBe('Subtitles: Spanish');
  });

  it('selects an embedded text track already in the MKV instead of downloading it', async () => {
    const { jf, mpv, downloads, manager } = createHarness();
    mpv.tracks = [
      { id: 1, type: 'sub', lang: 'eng', title: 'Signs', codec: 'ass', selected: false, external: false },
      { id: 2, type: 'sub', lang: 'eng', title: 'Full', codec: 'ass', selected: false, external: false },
    ];
    jf.getItem.mockResolvedValue(
      movieWith([
        { index: 2, type: 'Subtitle', codec: 'ass', language: 'eng', title: 'Signs', isTextSubtitleStream: true },
        { index: 3, type: 'Subtitle', codec: 'ass', language: 'eng', title: 'Full', isTextSubtitleStream: true },
      ]),
    );

    await manager.handleGeneralCommand({ Name: 'SetSubtitleStreamIndex', Arguments: { Index: '3' } });
    expect(downloads.downloadSubtitleForItem).not.toHaveBeenCalled();
    expect(mpv.addSubtitle).not.toHaveBeenCalled();
    expect(mpv.setSubTrack).toHaveBeenCalledWith(2);
  });

  it('keeps activeRemoteSubIndex in sync with local sid changes and reports track indices', async () => {
    const { jf, mpv, downloads, manager } = createHarness();
    const item = movieWith([
      { index: 0, type: 'Video', codec: 'h264' },
      { index: 1, type: 'Audio', codec: 'eac3', language: 'eng' },
      { index: 2, type: 'Audio', codec: 'aac', language: 'jpn' },
      { index: 3, type: 'Subtitle', codec: 'subrip', language: 'eng', isTextSubtitleStream: true },
      { index: 4, type: 'Subtitle', codec: 'subrip', language: 'spa', isTextSubtitleStream: true },
    ]);
    jf.getItem.mockResolvedValue(item);
    downloads.findCompletedByItemId.mockReturnValue(makeDownloadEntry());
    mpv.tracks = [
      { id: 1, type: 'audio', lang: 'eng', selected: true },
      { id: 2, type: 'audio', lang: 'jpn', selected: false },
      { id: 1, type: 'sub', lang: 'eng', selected: false, external: false },
      { id: 2, type: 'sub', lang: 'spa', selected: false, external: false },
    ];

    await manager.playSolo('movie-1');
    mpv.activeAudioId = 2;
    mpv.emit('audio-track-changed', 2);
    // User picks Spanish locally (SyncPlayBar / mpv `j`)
    mpv.activeSubId = 2;
    mpv.emit('sub-track-changed', 2);
    await new Promise((r) => setTimeout(r, 200));

    expect(jf.reportPlaybackProgress).toHaveBeenCalledWith(
      expect.objectContaining({ AudioStreamIndex: 2, SubtitleStreamIndex: 4 }),
    );

    // Remote asks for English again: must not be swallowed as a duplicate
    await manager.handleGeneralCommand({ Name: 'SetSubtitleStreamIndex', Arguments: { Index: '3' } });
    expect(mpv.setSubTrack).toHaveBeenLastCalledWith(1);

    // Remote repeats English while it is active: duplicate, ignored
    mpv.emit('sub-track-changed', 1);
    mpv.setSubTrack.mockClear();
    await manager.handleGeneralCommand({ Name: 'SetSubtitleStreamIndex', Arguments: { Index: '3' } });
    expect(mpv.setSubTrack).not.toHaveBeenCalled();

    mpv.activeSubId = null;
    mpv.emit('sub-track-changed', null);
    await new Promise((r) => setTimeout(r, 200));
    expect(jf.reportPlaybackProgress).toHaveBeenLastCalledWith(
      expect.objectContaining({ SubtitleStreamIndex: -1 }),
    );
  });

  it('loads Jellyfin external sidecars at launch when streaming, fetching fresh streams if empty', async () => {
    const { jf, mpv, downloads, manager } = createHarness();
    downloads.findCompletedByItemId.mockReturnValue(undefined);
    const fresh = movieWith([externalEnglish]);
    jf.getItem.mockResolvedValueOnce({ ...fresh, streams: [] }).mockResolvedValue(fresh);
    downloads.syncNewExternalSubtitles.mockResolvedValue([
      { language: 'eng', title: 'English', codec: 'srt', filePath: '/tmp/subs/Dune.eng.3.srt', streamIndex: 3 },
    ]);

    await manager.playSolo('movie-1', true);
    await new Promise((r) => setTimeout(r, 20));

    expect(jf.getItem).toHaveBeenCalledTimes(2);
    expect(downloads.syncNewExternalSubtitles).toHaveBeenCalledWith(fresh, expect.anything());
    expect(mpv.addSubtitle).toHaveBeenCalledWith('/tmp/subs/Dune.eng.3.srt', false, {
      title: 'English · External',
      lang: 'eng',
    });
  });
});

describe('Embedded subtitle / audio track mapping', () => {
  const pgsEng: MediaStreamInfo = { index: 2, type: 'Subtitle', codec: 'PGSSUB', language: 'eng', isTextSubtitleStream: false };
  const srtEng: MediaStreamInfo = { index: 3, type: 'Subtitle', codec: 'subrip', language: 'eng', isTextSubtitleStream: true };
  const srtFre: MediaStreamInfo = { index: 4, type: 'Subtitle', codec: 'subrip', language: 'fre', isTextSubtitleStream: true };
  const streams = [pgsEng, srtEng, srtFre];

  it('uses the same subtitle codec rule as the transcoder', () => {
    expect(isTranscoderKeptSubtitleCodec('subrip')).toBe(true);
    expect(isTranscoderKeptSubtitleCodec('PGSSUB')).toBe(false);
    expect(isTranscoderKeptSubtitleCodec('dvd_subtitle')).toBe(false);
    expect(embeddedSubtitleStreamsForSource(streams, { transcoded: true }).map((s) => s.index)).toEqual([3, 4]);
    expect(embeddedSubtitleStreamsForSource(streams).map((s) => s.index)).toEqual([2, 3, 4]);
  });

  it('maps ordinals past dropped bitmap streams in transcoded downloads', () => {
    // Transcoded MKV only has the two SRT tracks; without language tags only ordinal works
    const tracks: MpvTrack[] = [
      { id: 1, type: 'sub', selected: false, external: false },
      { id: 2, type: 'sub', selected: false, external: false },
    ];
    const noLang = streams.map((s) => ({ ...s, language: undefined }));
    expect(findEmbeddedMpvSubTrack(noLang[2], noLang, tracks, { transcoded: true })?.id).toBe(2);
    expect(findEmbeddedMpvSubTrack(noLang[2], noLang, tracks, { transcoded: false })?.id).toBeUndefined();
    expect(mapEmbeddedMpvSubToJellyfinIndex(tracks[0], noLang, tracks, { transcoded: true })).toBe(3);
  });

  it('prefers language + title + forced over ordinal', () => {
    const tracks: MpvTrack[] = [
      { id: 1, type: 'sub', lang: 'fre', selected: false, external: false },
      { id: 2, type: 'sub', lang: 'en', forced: true, selected: false, external: false },
      { id: 3, type: 'sub', lang: 'eng', selected: false, external: false },
    ];
    const forcedEng: MediaStreamInfo = { ...srtEng, index: 5, isForced: true };
    const all = [srtEng, srtFre, forcedEng];
    expect(findEmbeddedMpvSubTrack(srtEng, all, tracks)?.id).toBe(3);
    expect(findEmbeddedMpvSubTrack(forcedEng, all, tracks)?.id).toBe(2);
    expect(findEmbeddedMpvSubTrack(srtFre, all, tracks)?.id).toBe(1);
    expect(mapEmbeddedMpvSubToJellyfinIndex(tracks[1], all, tracks)).toBe(5);
  });

  it('maps mpv audio tracks to Jellyfin audio indices', () => {
    const audio: MediaStreamInfo[] = [
      { index: 1, type: 'Audio', language: 'eng' },
      { index: 2, type: 'Audio', language: 'jpn' },
    ];
    const tracks: MpvTrack[] = [
      { id: 1, type: 'audio', lang: 'eng', selected: true },
      { id: 2, type: 'audio', lang: 'jpn', selected: false },
    ];
    expect(mapMpvAudioToJellyfinIndex(tracks[1], audio, tracks)).toBe(2);
  });

  it('builds clean subtitle titles for mpv', () => {
    expect(formatSubtitleTrackTitle(externalEnglish)).toBe('English · External');
    expect(formatSubtitleTrackTitle({ ...srtEng, title: 'Signs', isForced: true })).toBe('Signs · Forced');
  });
});

describe('JellyfinClient subtitle URL and media source selection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds the fallback subtitle URL with the /0/ segment', () => {
    const jf = new JellyfinClient();
    jf.configure({ serverUrl: 'https://jf.example', deviceId: 'd', accessToken: 't', userId: 'u' });
    expect(
      jf.getSubtitleDownloadUrl('item-1', 'ms-1', { index: 3, type: 'Subtitle', codec: 'subrip' }),
    ).toBe('https://jf.example/Videos/item-1/ms-1/Subtitles/3/0/Stream.srt');
  });

  it('maps streams from the requested media source', async () => {
    const jf = new JellyfinClient();
    jf.configure({ serverUrl: 'https://jf.example', deviceId: 'd', accessToken: 't', userId: 'u' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        new Response(
          JSON.stringify({
            Id: 'item-1',
            Name: 'Dune',
            Type: 'Movie',
            MediaSources: [
              { Id: 'ms-a', MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'h264' }] },
              {
                Id: 'ms-b',
                MediaStreams: [
                  { Index: 0, Type: 'Video', Codec: 'hevc' },
                  { Index: 1, Type: 'Subtitle', Codec: 'subrip', IsForced: true, Path: '/media/Dune.en.forced.srt' },
                ],
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );
    const item = await jf.getItem('item-1', { mediaSourceId: 'ms-b' });
    expect(item.mediaSourceId).toBe('ms-b');
    expect(item.videoCodec).toBe('hevc');
    expect(item.streams?.[1]).toMatchObject({ isForced: true, path: '/media/Dune.en.forced.srt' });
    const fallback = await jf.getItem('item-1', { mediaSourceId: 'missing' });
    expect(fallback.mediaSourceId).toBe('ms-a');
  });
});

describe('MpvController subtitle labels and dedupe', () => {
  it('dedupes external subtitle paths by resolved path', () => {
    const out = dedupeExternalSubtitlePaths(
      ['/movies/a.srt', '/movies/../movies/a.srt', '/movies/b.srt', '/missing.srt'],
      (p) => p !== '/missing.srt',
      false,
    );
    expect(out).toEqual(['/movies/a.srt', '/movies/b.srt']);
  });

  it('sends sub-add with title/lang and sub-remove + sub-add on reload', async () => {
    const received: unknown[][] = [];
    const sockPath = path.join(os.tmpdir(), `wt-mpv-label-test-${process.pid}-${Date.now()}.sock`);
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
          received.push(msg.command);
          conn.write(JSON.stringify({ request_id: msg.request_id, error: 'success', data: null }) + '\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const client = net.createConnection(sockPath);
    await new Promise<void>((resolve) => client.once('connect', resolve));
    try {
      const mpv = new MpvController();
      const internal = mpv as unknown as { socket: net.Socket | null; handleIpcData: (c: string) => void };
      internal.socket = client;
      client.setEncoding('utf-8');
      client.on('data', (chunk: string) => internal.handleIpcData(chunk));

      await mpv.addSubtitle('/m/dune.eng.3.srt', true, { title: 'English · External', lang: 'eng' });
      await mpv.reloadSubtitle(4, '/m/dune.eng.3.srt', true, { title: 'English · External', lang: 'eng' });
      expect(received).toEqual([
        ['sub-add', '/m/dune.eng.3.srt', 'select', 'English · External', 'eng'],
        ['sub-remove', 4],
        ['sub-add', '/m/dune.eng.3.srt', 'select', 'English · External', 'eng'],
      ]);
    } finally {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(sockPath, { force: true });
    }
  });

  it('emits sub-track-changed only when sid actually changes', () => {
    const mpv = new MpvController();
    const seen: Array<number | null> = [];
    mpv.on('sub-track-changed', (id: number | null) => seen.push(id));
    const internal = mpv as unknown as { handlePropertyChange: (n: string, d: unknown) => void };
    internal.handlePropertyChange('sid', 2);
    internal.handlePropertyChange('sid', 2);
    internal.handlePropertyChange('sid', false);
    expect(seen).toEqual([2, null]);
  });
});

describe('DownloadManager forced re-download, empty files and linked sidecars', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function setup(entry: DownloadEntry, downloadDir: string) {
    const storage = {
      getDownloads: vi.fn().mockReturnValue([entry]),
      saveDownloads: vi.fn(),
      getSettings: vi.fn().mockReturnValue({ downloadDir }),
    };
    const jf = new JellyfinClient();
    jf.configure({ serverUrl: 'https://jf.example', deviceId: 'd', accessToken: 't', userId: 'u' });
    return new DownloadManager(storage as never, jf);
  }

  it('overwrites the cached subtitle when forceRedownload is set', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-sub-force-'));
    tmpDirs.push(tmpDir);
    const moviePath = path.join(tmpDir, 'Dune.mkv');
    fs.writeFileSync(moviePath, 'fake');
    const dm = setup(makeDownloadEntry({ filePath: moviePath }), tmpDir);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('old cue', { status: 200 }))
      .mockResolvedValueOnce(new Response('re-synced cue', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const item = movieWith([externalEnglish]);
    const first = await dm.downloadSubtitleForItem(item, externalEnglish);
    const cached = await dm.downloadSubtitleForItem(item, externalEnglish);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(cached!.filePath, 'utf-8')).toBe('old cue');

    const forced = await dm.downloadSubtitleForItem(item, externalEnglish, { forceRedownload: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(forced?.filePath).toBe(first?.filePath);
    expect(fs.readFileSync(forced!.filePath, 'utf-8')).toBe('re-synced cue');
  });

  it('reuses a linked file sidecar instead of downloading a duplicate', async () => {
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-sub-app-'));
    const libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-sub-lib-'));
    tmpDirs.push(appDir, libDir);
    const moviePath = path.join(libDir, 'Dune (2021).mkv');
    fs.writeFileSync(moviePath, 'fake');
    const sidecar = path.join(libDir, 'Dune (2021).en.srt');
    fs.writeFileSync(sidecar, '1\n00:00:01,000 --> 00:00:02,000\nHi\n');
    const dm = setup(makeDownloadEntry({ filePath: moviePath, isLinked: true }), appDir);

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const item = movieWith([externalEnglish]);
    const sub = await dm.downloadSubtitleForItem(item, externalEnglish);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sub).toMatchObject({ filePath: sidecar, streamIndex: 3 });
    expect(fs.existsSync(path.join(appDir, 'subtitles'))).toBe(false);

    // Sidecar was discovered after linking, so it is new for mpv
    const dm2 = setup(makeDownloadEntry({ filePath: moviePath, isLinked: true }), appDir);
    const added = await dm2.syncNewExternalSubtitles(item);
    expect(added.map((s) => s.filePath)).toEqual([sidecar]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns cached streaming subtitles so they load again on the next stream', async () => {
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-sub-stream-'));
    tmpDirs.push(appDir);
    const dm = setup(makeDownloadEntry({ itemId: 'other-item', filePath: path.join(appDir, 'x.mkv') }), appDir);
    const fetchMock = vi.fn().mockImplementation(async () => new Response('cue', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const item = movieWith([externalEnglish]);
    expect(await dm.syncNewExternalSubtitles(item)).toHaveLength(1);
    expect(await dm.syncNewExternalSubtitles(item)).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('skips 0-byte subtitle responses', async () => {
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-sub-empty-'));
    tmpDirs.push(appDir);
    const moviePath = path.join(appDir, 'Dune.mkv');
    const dm = setup(makeDownloadEntry({ filePath: moviePath }), appDir);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })));

    const internal = dm as unknown as {
      fetchExternalSubtitles: (e: DownloadEntry, i: MediaItem) => Promise<unknown[]>;
    };
    const saved = await internal.fetchExternalSubtitles(makeDownloadEntry({ filePath: moviePath }), movieWith([externalEnglish]));
    expect(saved).toEqual([]);
    expect(fs.readdirSync(appDir).filter((f) => f.endsWith('.srt'))).toEqual([]);
  });
});
