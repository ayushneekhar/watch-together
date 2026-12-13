import { describe, expect, it } from 'vitest';
import {
  applyTranscodeJobSnapshot,
  getCompactProgressLabel,
  getDownloadProgressView,
  isActiveDownloadStatus,
  type TranscodeJobSnapshot,
} from '../shared/download-phases';
import type { DownloadEntry } from '../shared/types';

function makeEntry(overrides: Partial<DownloadEntry> = {}): DownloadEntry {
  return {
    id: 'dl-1',
    itemId: 'item-1',
    title: 'Movie',
    itemType: 'Movie',
    quality: '720p',
    status: 'queued',
    downloadedBytes: 0,
    totalBytes: 0,
    speedBytesPerSec: 0,
    filePath: '/tmp/movie.mkv',
    partPath: '/tmp/movie.mkv.part',
    subtitles: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function job(overrides: Partial<TranscodeJobSnapshot>): TranscodeJobSnapshot {
  return {
    id: 'job-1',
    itemId: 'item-1',
    profile: '720p',
    status: 'encoding',
    progress: 0,
    driveEnabled: true,
    sizeBytes: 0,
    fileName: 'Movie [720p].mkv',
    ...overrides,
  };
}

function stepStates(entry: DownloadEntry): string {
  return (getDownloadProgressView(entry).steps || []).map((s) => `${s.key}:${s.state}`).join(' ');
}

describe('download state transitions (encoding → uploading → downloading → completed)', () => {
  it('walks every phase with phase-specific labels, percentages and step states', () => {
    const entry = makeEntry();
    expect(stepStates(entry)).toBe('encode:pending upload:pending download:pending');

    // Server queue
    expect(applyTranscodeJobSnapshot(entry, job({ status: 'queued' }))).toBe('pending');
    expect(entry.status).toBe('encoding');
    expect(getDownloadProgressView(entry).label).toBe('Waiting for server encoder (720p)…');

    // Stage 1: encoding
    expect(applyTranscodeJobSnapshot(entry, job({ progress: 0.42, speed: '3.1x', etaSeconds: 90 }))).toBe(
      'pending',
    );
    let view = getDownloadProgressView(entry);
    expect(entry.status).toBe('encoding');
    expect(view.label).toBe('Encoding (720p)… 42%');
    expect(view.percent).toBe(42);
    expect(view.detail).toContain('3.1x');
    expect(stepStates(entry)).toBe('encode:active upload:pending download:pending');
    expect(getCompactProgressLabel(entry)).toBe('Encoding 42%');

    // Stage 2: uploading (bar restarts at the upload %, not the encode %)
    expect(
      applyTranscodeJobSnapshot(
        entry,
        job({ status: 'uploading', progress: 1, uploadProgress: 0.68, uploadSpeedBytesPerSec: 8 * 1024 * 1024 }),
      ),
    ).toBe('pending');
    view = getDownloadProgressView(entry);
    expect(entry.status).toBe('uploading');
    expect(view.label).toBe('Uploading to Google Drive… 68%');
    expect(view.percent).toBe(68);
    expect(view.detail).toContain('8.00 MB/s');
    expect(stepStates(entry)).toBe('encode:done upload:active download:pending');
    expect(getCompactProgressLabel(entry)).toBe('Uploading 68%');

    // Ready with a Drive copy
    expect(
      applyTranscodeJobSnapshot(
        entry,
        job({ status: 'ready', progress: 1, uploadProgress: 1, sizeBytes: 1000, driveDownloadUrl: 'https://drive.usercontent.google.com/download?id=x' }),
      ),
    ).toBe('ready');
    expect(entry.totalBytes).toBe(1000);
    expect(entry.uploadProgress).toBe(1);

    // Stage 3: downloading from Drive
    entry.status = 'downloading';
    entry.downloadSource = 'drive';
    entry.downloadedBytes = 350;
    entry.speedBytesPerSec = Math.round(8.2 * 1024 * 1024);
    entry.etaSeconds = 10;
    view = getDownloadProgressView(entry);
    expect(view.label).toBe('Downloading from Google Drive… 35% · 8.20 MB/s');
    expect(view.percent).toBe(35);
    expect(view.detail).toContain('350 B / 1000 B');
    expect(view.note).toBeUndefined();
    expect(stepStates(entry)).toBe('encode:done upload:done download:active');

    // Completed
    entry.status = 'completed';
    entry.downloadedBytes = 1000;
    expect(isActiveDownloadStatus(entry.status)).toBe(false);
    expect(stepStates(entry)).toBe('encode:done upload:done download:done');
  });

  it('labels the server fallback clearly and explains why', () => {
    const entry = makeEntry({
      status: 'downloading',
      transcodeDriveEnabled: true,
      transcodeProgress: 1,
      uploadProgress: 1,
      downloadSource: 'server',
      driveFallbackReason: 'download quota exceeded',
      downloadedBytes: 100,
      totalBytes: 400,
    });
    const view = getDownloadProgressView(entry);
    expect(view.label).toBe('Downloading from server… 25%');
    expect(view.note).toContain('download quota exceeded');
  });

  it('marks Upload as skipped when the server upload failed and the file comes from the server', () => {
    const entry = makeEntry({ transcodeDriveEnabled: true });
    expect(applyTranscodeJobSnapshot(entry, job({ status: 'ready', progress: 1, driveError: 'rclone failed' }))).toBe(
      'ready',
    );
    entry.status = 'downloading';
    entry.downloadSource = 'server';
    expect(stepStates(entry)).toBe('encode:done upload:skipped download:active');
  });

  it('uses a two-step indicator when the server has Drive disabled, and none for original quality', () => {
    const entry = makeEntry();
    applyTranscodeJobSnapshot(entry, job({ driveEnabled: false, progress: 0.1 }));
    expect(stepStates(entry)).toBe('encode:active download:pending');

    const original = makeEntry({ quality: 'original', status: 'downloading', totalBytes: 10, downloadedBytes: 5 });
    expect(getDownloadProgressView(original).steps).toBeUndefined();
    expect(getDownloadProgressView(original).label).toBe('Downloading… 50%');
  });

  it('treats legacy `transcoding` server status as encoding and reports failures', () => {
    const entry = makeEntry();
    expect(applyTranscodeJobSnapshot(entry, job({ status: 'transcoding', progress: 0.5 }))).toBe('pending');
    expect(entry.status).toBe('encoding');
    expect(applyTranscodeJobSnapshot(entry, job({ status: 'error', error: 'boom' }))).toBe('failed');
  });
});
