import { describe, expect, it } from 'vitest';
import path from 'node:path';
import {
  SpeedTracker,
  buildDownloadFilePath,
  formatBytes,
  formatDuration,
  parseClientRangeHeader,
  parseContentRange,
  resolveResumeStrategy,
  sanitizeFilename,
} from '../shared/download-utils';

describe('Filename sanitization and path building', () => {
  it('strips invalid cross-platform characters', () => {
    expect(sanitizeFilename('Spider-Man: Across / The * Verse?')).toBe(
      'Spider-Man Across The Verse',
    );
    expect(sanitizeFilename('   ...   ', 'fallback')).toBe('fallback');
  });

  it('builds structured Movie and Episode paths with quality tags', () => {
    const moviePath = buildDownloadFilePath({
      downloadDir: '/videos/Watch Together',
      itemType: 'Movie',
      title: 'Dune: Part Two',
      year: 2024,
      quality: '1080p',
      extension: 'mkv',
    });
    expect(moviePath).toBe(
      path.join('/videos/Watch Together', 'Movies', 'Dune Part Two (2024) [1080p].mkv'),
    );

    const epPath = buildDownloadFilePath({
      downloadDir: '/videos/Watch Together',
      itemType: 'Episode',
      seriesName: 'Mob Psycho 100',
      seasonNumber: 3,
      episodeNumber: 4,
      title: 'Divine Tree 1',
      quality: 'original',
      extension: 'mkv',
    });
    expect(epPath).toBe(
      path.join(
        '/videos/Watch Together',
        'Shows',
        'Mob Psycho 100',
        'Season 03',
        'Mob Psycho 100 - S03E04 - Divine Tree 1.mkv',
      ),
    );
  });
});

describe('HTTP Range resume helpers', () => {
  it('parses Content-Range headers', () => {
    expect(parseContentRange('bytes 1024-4095/8192')).toEqual({
      start: 1024,
      end: 4095,
      total: 8192,
    });
    expect(parseContentRange('invalid')).toBeNull();
  });

  it('chooses append mode on matching 206 Partial Content', () => {
    expect(
      resolveResumeStrategy({
        existingBytes: 1024,
        statusCode: 206,
        contentRange: 'bytes 1024-4095/4096',
        contentLength: '3072',
      }),
    ).toEqual({
      mode: 'append',
      totalBytes: 4096,
      startByte: 1024,
    });
  });

  it('falls back to overwrite on 200 OK when server ignores Range', () => {
    expect(
      resolveResumeStrategy({
        existingBytes: 1024,
        statusCode: 200,
        contentLength: '4096',
      }),
    ).toEqual({
      mode: 'overwrite',
      totalBytes: 4096,
      startByte: 0,
    });
  });

  it('detects already-complete on 416 when existingBytes == total', () => {
    expect(
      resolveResumeStrategy({
        existingBytes: 4096,
        statusCode: 416,
        contentRange: 'bytes */4096',
      }),
    ).toEqual({
      mode: 'already-complete',
      totalBytes: 4096,
      startByte: 4096,
    });
  });

  it('rejects mismatched 206 start byte', () => {
    const res = resolveResumeStrategy({
      existingBytes: 1024,
      statusCode: 206,
      contentRange: 'bytes 2048-4095/4096',
    });
    expect(res.mode).toBe('error');
  });

  it('parses client Range header on server side', () => {
    expect(parseClientRangeHeader(undefined, 1000)).toEqual({
      valid: true,
      start: 0,
      end: 999,
      statusCode: 200,
    });
    expect(parseClientRangeHeader('bytes=100-199', 1000)).toEqual({
      valid: true,
      start: 100,
      end: 199,
      statusCode: 206,
    });
    expect(parseClientRangeHeader('bytes=500-', 1000)).toEqual({
      valid: true,
      start: 500,
      end: 999,
      statusCode: 206,
    });
    expect(parseClientRangeHeader('bytes=1000-', 1000).statusCode).toBe(416);
    expect(parseClientRangeHeader('bytes=-200', 1000)).toEqual({
      valid: true,
      start: 800,
      end: 999,
      statusCode: 206,
    });
  });
});

describe('SpeedTracker and formatters', () => {
  it('computes smoothed speed and ETA', () => {
    const tracker = new SpeedTracker(0.5);
    tracker.reset(0, 1000);
    const s1 = tracker.sample(1_000_000, 10_000_000, 2000); // 1 MB/s
    expect(s1.speedBytesPerSec).toBe(1_000_000);
    expect(s1.etaSeconds).toBe(9);

    const s2 = tracker.sample(3_000_000, 10_000_000, 3000); // instant 2 MB/s -> ewma 1.5 MB/s
    expect(s2.speedBytesPerSec).toBe(1_500_000);
    expect(s2.etaSeconds).toBe(5);
  });

  it('formats bytes and durations cleanly', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.50 KB');
    expect(formatBytes(1.5 * 1024 * 1024 * 1024)).toBe('1.50 GB');
    expect(formatDuration(65)).toBe('1:05');
    expect(formatDuration(3661)).toBe('1:01:01');
  });
});
