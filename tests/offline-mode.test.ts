import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DownloadManager } from '../electron/downloader';
import { JellyfinHttpError } from '../electron/jellyfin';
import { AppStorage } from '../electron/storage';
import {
  downloadEntryToMediaItem,
  isJellyfinAuthError,
  isLikelyTailscaleUrl,
  resolveStartupSession,
} from '../shared/offline-mode';
import { TICKS_PER_SECOND, type DownloadEntry } from '../shared/types';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-offline-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Offline Library Mode startup fallback', () => {
  const settings = {
    jellyfinUrl: 'https://host.tail65e4a4.ts.net:8920',
    seerrUrl: 'https://host.tail65e4a4.ts.net:5055',
    transcoderUrl: 'https://host.tail65e4a4.ts.net:8925',
  };

  it('returns an online session when getMe succeeds', () => {
    const session = resolveStartupSession({
      secrets: { jellyfinToken: 'tok', userId: 'u1', username: 'amrita', serverName: 'Home' },
      settings,
      completedLocalCount: 2,
      meResult: {
        ok: true,
        me: { userId: 'u1', username: 'Amrita', canDownload: true, serverName: 'Ayush Media' },
        seerrConnected: true,
      },
    });
    expect(session).not.toBeNull();
    expect(session?.offline).toBe(false);
    expect(session?.username).toBe('Amrita');
    expect(session?.seerrConnected).toBe(true);
  });

  it('falls back to Offline Library Mode when network/Tailscale is unreachable and token exists', () => {
    const session = resolveStartupSession({
      secrets: {
        jellyfinToken: 'saved-tok',
        userId: 'u-amrita',
        username: 'Amrita',
        serverName: 'Ayush Media',
      },
      settings,
      completedLocalCount: 0,
      meResult: { ok: false, isAuthError: false },
    });
    expect(session).not.toBeNull();
    expect(session?.offline).toBe(true);
    expect(session?.username).toBe('Amrita');
    expect(session?.serverName).toBe('Ayush Media');
    expect(session?.seerrConnected).toBe(false);
  });

  it('falls back to Offline Library Mode when completed local files exist even without a token', () => {
    const session = resolveStartupSession({
      secrets: {},
      settings,
      completedLocalCount: 3,
      meResult: { ok: false, isAuthError: false },
    });
    expect(session).not.toBeNull();
    expect(session?.offline).toBe(true);
  });

  it('returns null (Login screen) when Jellyfin explicitly rejects credentials with 401/403', () => {
    const session = resolveStartupSession({
      secrets: { jellyfinToken: 'revoked-tok', userId: 'u1', username: 'Amrita' },
      settings,
      completedLocalCount: 5,
      meResult: { ok: false, isAuthError: true },
    });
    expect(session).toBeNull();
  });

  it('returns null for a brand-new user with no credentials and no local downloads', () => {
    const session = resolveStartupSession({
      secrets: {},
      settings,
      completedLocalCount: 0,
      meResult: { ok: false, isAuthError: false },
    });
    expect(session).toBeNull();
  });

  it('distinguishes auth HTTP errors from network/Tailscale outages', () => {
    expect(isJellyfinAuthError(new JellyfinHttpError(401, '/Users/Me', 'Unauthorized'))).toBe(true);
    expect(isJellyfinAuthError(new JellyfinHttpError(403, '/Users/Me', 'Forbidden'))).toBe(true);
    expect(isJellyfinAuthError(new JellyfinHttpError(503, '/Users/Me', 'Unavailable'))).toBe(false);
    expect(isJellyfinAuthError(new TypeError('fetch failed'))).toBe(false);
    expect(isJellyfinAuthError(new Error('Jellyfin HTTP 401 on /Users/Me: bad token'))).toBe(true);
  });

  it('detects Tailscale hostnames and CGNAT IPs', () => {
    expect(isLikelyTailscaleUrl('https://ayushlive-hp-pavilion.tail65e4a4.ts.net:8920')).toBe(true);
    expect(isLikelyTailscaleUrl('http://100.88.12.34:8096')).toBe(true);
    expect(isLikelyTailscaleUrl('http://192.168.1.50:8096')).toBe(false);
    expect(isLikelyTailscaleUrl('not-a-url')).toBe(false);
  });

  it('converts a local DownloadEntry into a playable MediaItem with resume ticks', () => {
    const entry: DownloadEntry = {
      id: 'dl-1',
      itemId: 'item-1',
      mediaSourceId: 'ms-1',
      title: 'Dune',
      itemType: 'Movie',
      runtimeTicks: 100 * TICKS_PER_SECOND,
      resumePositionTicks: 40 * TICKS_PER_SECOND,
      resumeDirty: true,
      played: false,
      quality: '1080p',
      status: 'completed',
      downloadedBytes: 2_000_000,
      totalBytes: 2_000_000,
      speedBytesPerSec: 0,
      filePath: '/tmp/dune.mkv',
      partPath: '',
      subtitles: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const media = downloadEntryToMediaItem(entry);
    expect(media.id).toBe('item-1');
    expect(media.playbackPositionTicks).toBe(40 * TICKS_PER_SECOND);
    expect(media.playedPercentage).toBe(40);
  });
});

describe('Offline resumeDirty progress queue and reconnect sync', () => {
  it('queues resumeDirty updates offline and flushes them to Jellyfin on reconnect', async () => {
    const baseDir = makeTempDir();
    const videoFile = path.join(baseDir, 'severance-s02e02.mkv');
    fs.writeFileSync(videoFile, 'dummy-video-bytes');

    const storage = new AppStorage(baseDir);
    storage.saveDownloads([
      {
        id: 'dl-1',
        itemId: 'ep-s02e02',
        mediaSourceId: 'ms-ep2',
        title: 'Goodbye, Mrs. Selvig',
        subtitle: 'Severance · S02E02',
        itemType: 'Episode',
        seriesId: 'series-sev',
        seriesName: 'Severance',
        seasonNumber: 2,
        episodeNumber: 2,
        runtimeTicks: 3000 * TICKS_PER_SECOND,
        quality: '1080p',
        status: 'completed',
        downloadedBytes: 17,
        totalBytes: 17,
        speedBytesPerSec: 0,
        filePath: videoFile,
        partPath: '',
        subtitles: [],
        createdAt: 1000,
        updatedAt: 1000,
        completedAt: 1000,
      },
    ]);

    const syncOfflineProgress = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const mockJellyfin = {
      getAccessToken: () => 'tok-123',
      syncOfflineProgress,
    };

    const dm = new DownloadManager(storage, mockJellyfin as never);

    // Watch to 95% offline -> marks played + watchedAt + resumeDirty
    const updated = dm.updateLocalProgress('ep-s02e02', {
      positionTicks: 2850 * TICKS_PER_SECOND,
      markDirty: true,
      nowMs: 500_000,
    });
    expect(updated?.resumeDirty).toBe(true);
    expect(updated?.played).toBe(true);
    expect(updated?.watchedAt).toBe(500_000);
    expect(dm.getDirtyProgressEntries()).toHaveLength(1);

    // First sync attempt while still offline fails -> stays dirty
    const res1 = await dm.syncDirtyProgress();
    expect(res1).toEqual({ synced: 0, failed: 1 });
    expect(dm.getDirtyProgressEntries()).toHaveLength(1);

    // Reconnect succeeds -> pushes progress + played flag and clears resumeDirty
    const res2 = await dm.syncDirtyProgress();
    expect(res2).toEqual({ synced: 1, failed: 0 });
    expect(syncOfflineProgress).toHaveBeenLastCalledWith({
      itemId: 'ep-s02e02',
      mediaSourceId: 'ms-ep2',
      positionTicks: 2850 * TICKS_PER_SECOND,
      played: true,
    });
    expect(dm.getDirtyProgressEntries()).toHaveLength(0);

    // Persisted cleanly to disk
    const reloaded = storage.getDownloads();
    expect(reloaded[0]?.resumeDirty).toBe(false);
    expect(reloaded[0]?.played).toBe(true);
  });
});
