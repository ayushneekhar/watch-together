import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DownloadManager } from '../electron/downloader';
import { AppStorage } from '../electron/storage';
import {
  computeWatchedCleanupSummary,
  isEntryWatched,
  selectExpiredWatchedDownloads,
  selectNextEpisodesToDownload,
} from '../shared/smart-downloads';
import { TICKS_PER_SECOND, type DownloadEntry, type MediaItem } from '../shared/types';

const DAY_MS = 24 * 60 * 60 * 1000;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-smart-dl-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeEntry(overrides: Partial<DownloadEntry>): DownloadEntry {
  return {
    id: 'dl-1',
    itemId: 'item-1',
    title: 'Episode 1',
    itemType: 'Episode',
    seriesId: 'series-1',
    seriesName: 'Severance',
    seasonNumber: 2,
    episodeNumber: 1,
    runtimeTicks: 3000 * TICKS_PER_SECOND,
    quality: '1080p',
    status: 'completed',
    downloadedBytes: 1_500_000_000,
    totalBytes: 1_500_000_000,
    speedBytesPerSec: 0,
    filePath: '/tmp/ep1.mkv',
    partPath: '',
    subtitles: [],
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: 1000,
    ...overrides,
  };
}

function makeEpisode(
  id: string,
  season: number,
  ep: number,
  played = false,
): MediaItem {
  return {
    id,
    name: `Episode ${ep}`,
    type: 'Episode',
    seriesId: 'series-1',
    seriesName: 'Severance',
    parentIndexNumber: season,
    indexNumber: ep,
    played,
    runtimeTicks: 3000 * TICKS_PER_SECOND,
  };
}

describe('Smart Downloads pure logic & isLinked safety', () => {
  it('identifies watched items via played flag or >= 90% resume position', () => {
    expect(isEntryWatched(makeEntry({ played: true }))).toBe(true);
    expect(
      isEntryWatched(
        makeEntry({
          played: false,
          runtimeTicks: 1000 * TICKS_PER_SECOND,
          resumePositionTicks: 900 * TICKS_PER_SECOND,
        }),
      ),
    ).toBe(true);
    expect(
      isEntryWatched(
        makeEntry({
          played: false,
          runtimeTicks: 1000 * TICKS_PER_SECOND,
          resumePositionTicks: 850 * TICKS_PER_SECOND,
        }),
      ),
    ).toBe(false);
  });

  it('STRICTLY skips externally linked files (isLinked: true) in watched cleanup summary and auto-delete', () => {
    const now = 100 * DAY_MS;
    const entries: DownloadEntry[] = [
      // App-managed watched 5 days ago -> ELIGIBLE for both
      makeEntry({
        id: 'app-old',
        itemId: 'i1',
        isLinked: false,
        played: true,
        watchedAt: now - 5 * DAY_MS,
        totalBytes: 2_000_000_000,
      }),
      // App-managed watched 1 day ago -> eligible for manual Free Up, NOT yet expired for 3-day auto-delete
      makeEntry({
        id: 'app-recent',
        itemId: 'i2',
        played: true,
        watchedAt: now - 1 * DAY_MS,
        totalBytes: 1_000_000_000,
      }),
      // Externally linked watched 30 days ago -> MUST NEVER BE INCLUDED!
      makeEntry({
        id: 'linked-old',
        itemId: 'i3',
        isLinked: true,
        played: true,
        watchedAt: now - 30 * DAY_MS,
        totalBytes: 10_000_000_000,
      }),
      // Unwatched app-managed -> never included
      makeEntry({
        id: 'app-unwatched',
        itemId: 'i4',
        played: false,
        totalBytes: 3_000_000_000,
      }),
    ];

    const cleanup = computeWatchedCleanupSummary(entries);
    expect(cleanup.count).toBe(2);
    expect(cleanup.reclaimableBytes).toBe(3_000_000_000);
    expect(cleanup.entryIds).toEqual(['app-old', 'app-recent']);
    expect(cleanup.entryIds).not.toContain('linked-old');

    const expired = selectExpiredWatchedDownloads(entries, 3, now);
    expect(expired.map((e) => e.id)).toEqual(['app-old']);
  });

  it('selects the next N unwatched episodes while respecting existing downloads, linked files, and season boundaries', () => {
    const seriesEpisodes: MediaItem[] = [
      makeEpisode('s00e01', 0, 1, false), // Specials -> skipped
      makeEpisode('s01e07', 1, 7, true),
      makeEpisode('s01e08', 1, 8, true),
      makeEpisode('s02e01', 2, 1, false),
      makeEpisode('s02e02', 2, 2, false),
      makeEpisode('s02e03', 2, 3, false),
    ];

    // S02E01 is already externally linked -> only S02E02 should be queued for keepNext=2
    const existing: DownloadEntry[] = [
      makeEntry({ id: 'd1', itemId: 's02e01', isLinked: true, played: false, status: 'completed' }),
    ];

    const toQueue = selectNextEpisodesToDownload({
      seriesEpisodes,
      existingEntries: existing,
      keepNextCount: 2,
    });
    expect(toQueue.map((e) => e.id)).toEqual(['s02e02']);

    // When neither S02E01 nor S02E02 is downloaded -> queues both
    const toQueueFresh = selectNextEpisodesToDownload({
      seriesEpisodes,
      existingEntries: [],
      keepNextCount: 2,
    });
    expect(toQueueFresh.map((e) => e.id)).toEqual(['s02e01', 's02e02']);
  });
});

describe('DownloadManager Smart Downloads & Free Up Watched disk safety', () => {
  it('freeUpWatched deletes app-managed watched files from disk while leaving isLinked files completely untouched', () => {
    const baseDir = makeTempDir();
    const appWatchedFile = path.join(baseDir, 'app-watched.mkv');
    const linkedWatchedFile = path.join(baseDir, 'external-linked-watched.mkv');
    const appUnwatchedFile = path.join(baseDir, 'app-unwatched.mkv');
    fs.writeFileSync(appWatchedFile, 'a'.repeat(500));
    fs.writeFileSync(linkedWatchedFile, 'b'.repeat(900));
    fs.writeFileSync(appUnwatchedFile, 'c'.repeat(400));

    const storage = new AppStorage(baseDir);
    storage.saveDownloads([
      makeEntry({
        id: 'app-watched',
        itemId: 'i1',
        filePath: appWatchedFile,
        totalBytes: 500,
        played: true,
        watchedAt: 1000,
        isLinked: false,
      }),
      makeEntry({
        id: 'linked-watched',
        itemId: 'i2',
        filePath: linkedWatchedFile,
        totalBytes: 900,
        played: true,
        watchedAt: 1000,
        isLinked: true,
      }),
      makeEntry({
        id: 'app-unwatched',
        itemId: 'i3',
        filePath: appUnwatchedFile,
        totalBytes: 400,
        played: false,
      }),
    ]);

    const mockJellyfin = { getAccessToken: () => '' };
    const dm = new DownloadManager(storage, mockJellyfin as never);

    const summary = dm.getWatchedCleanupSummary();
    expect(summary.count).toBe(1);
    expect(summary.reclaimableBytes).toBe(500);
    expect(summary.entryIds).toEqual(['app-watched']);

    const result = dm.freeUpWatched();
    expect(result).toEqual({ deletedCount: 1, freedBytes: 500 });

    // App-managed watched file is deleted from disk & list
    expect(fs.existsSync(appWatchedFile)).toBe(false);
    // Externally linked file is STILL on disk AND STILL in Watch Together list!
    expect(fs.existsSync(linkedWatchedFile)).toBe(true);
    // Unwatched file is untouched
    expect(fs.existsSync(appUnwatchedFile)).toBe(true);
    expect(dm.list().map((e) => e.id).sort()).toEqual(['app-unwatched', 'linked-watched']);
  });

  it('deduplicates an oversized download request against the existing original', async () => {
    const baseDir = makeTempDir();
    const storage = new AppStorage(baseDir);
    const filePath = path.join(baseDir, 'original.mkv');
    fs.writeFileSync(filePath, 'existing episode');
    storage.saveDownloads([makeEntry({ itemId: 'ep-1', quality: 'original', filePath })]);
    const jellyfin = {
      getItem: async () => ({ ...makeEpisode('ep-1', 2, 1), width: 1280, height: 536 }),
    };
    const dm = new DownloadManager(storage, jellyfin as never);
    const entry = await dm.startDownload('ep-1', '1080p');
    expect(entry).toMatchObject({ quality: 'original', filePath, status: 'completed' });
    expect(dm.list()).toHaveLength(1);
  });

  it('runSmartDownloadsPass auto-deletes expired watched downloads (skipping isLinked) and queues next N episodes', async () => {
    const baseDir = makeTempDir();
    const now = 50 * DAY_MS;

    const expiredAppFile = path.join(baseDir, 'ep1-old.mkv');
    const expiredLinkedFile = path.join(baseDir, 'ep2-linked-old.mkv');
    fs.writeFileSync(expiredAppFile, 'x'.repeat(300));
    fs.writeFileSync(expiredLinkedFile, 'y'.repeat(600));

    const storage = new AppStorage(baseDir);
    storage.updateSettings({
      downloadDir: path.join(baseDir, 'dl'),
      defaultQuality: '1080p',
      smartDownloadsEnabled: true,
      smartDownloadsKeepNext: 2,
      smartDownloadsAutoDeleteDays: 3,
    });
    storage.saveDownloads([
      makeEntry({
        id: 'ep1-dl',
        itemId: 'ep-1',
        seriesId: 'series-1',
        episodeNumber: 1,
        filePath: expiredAppFile,
        totalBytes: 300,
        played: true,
        watchedAt: now - 4 * DAY_MS,
        isLinked: false,
      }),
      makeEntry({
        id: 'ep2-linked',
        itemId: 'ep-2',
        seriesId: 'series-1',
        episodeNumber: 2,
        filePath: expiredLinkedFile,
        totalBytes: 600,
        played: true,
        watchedAt: now - 10 * DAY_MS,
        isLinked: true,
      }),
    ]);

    const episodes: MediaItem[] = [
      makeEpisode('ep-1', 2, 1, true),
      makeEpisode('ep-2', 2, 2, true),
      makeEpisode('ep-3', 2, 3, false),
      makeEpisode('ep-4', 2, 4, false),
      makeEpisode('ep-5', 2, 5, false),
    ];

    const mockJellyfin = {
      getAccessToken: () => 'tok',
      getItemsByIds: vi.fn().mockResolvedValue(episodes.slice(0, 2)),
      getEpisodes: vi.fn().mockResolvedValue(episodes),
      getItem: vi.fn().mockImplementation(async (id: string) => episodes.find((e) => e.id === id)!),
      buildAuthHeader: () => 'MediaBrowser Token="tok"',
    };

    const dm = new DownloadManager(storage, mockJellyfin as never);
    // Spy on startDownload so we verify queueing without kicking off live HTTP requests
    const startSpy = vi
      .spyOn(dm, 'startDownload')
      .mockImplementation(async (itemId, quality) =>
        makeEntry({ id: `queued-${itemId}`, itemId, quality, status: 'queued' }),
      );

    const pass = await dm.runSmartDownloadsPass(now);

    expect(pass.deletedCount).toBe(1);
    expect(pass.freedBytes).toBe(300);
    expect(pass.queuedCount).toBe(2);

    // Expired app-managed ep1 was deleted; expired linked ep2 survived completely untouched
    expect(fs.existsSync(expiredAppFile)).toBe(false);
    expect(fs.existsSync(expiredLinkedFile)).toBe(true);
    expect(dm.list().some((e) => e.id === 'ep2-linked')).toBe(true);

    // Queued next 2 unwatched episodes (ep-3 and ep-4, NOT ep-5)
    expect(startSpy).toHaveBeenCalledTimes(2);
    expect(startSpy).toHaveBeenNthCalledWith(1, 'ep-3', '1080p');
    expect(startSpy).toHaveBeenNthCalledWith(2, 'ep-4', '1080p');
  });
});
