import path from 'node:path';
import type { QualityProfile } from './types';

export interface ParsedByteRange {
  start: number;
  end: number;
  total: number;
}

export interface RangeRequestResult {
  valid: boolean;
  start: number;
  end: number;
  statusCode: 200 | 206 | 416;
}

/**
 * Sanitize a string for safe cross-platform filenames (Windows + macOS + Linux).
 */
export function sanitizeFilename(input: string, fallback = 'video'): string {
  const cleaned = input
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  if (!cleaned) return fallback;
  return cleaned.slice(0, 140);
}

/**
 * Build a tidy destination file path inside downloadDir:
 * - Movies: <downloadDir>/Movies/<Title> (<Year>) [<quality>].<ext>
 * - Episodes: <downloadDir>/Shows/<Series>/Season <XX>/<Series> - S<XX>E<YY> - <Title> [<quality>].<ext>
 */
export function buildDownloadFilePath(params: {
  downloadDir: string;
  itemType: string;
  title: string;
  year?: number;
  seriesName?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  quality: QualityProfile;
  extension?: string;
}): string {
  const ext = (params.extension || 'mkv').replace(/^\./, '').toLowerCase();
  const qualityTag = params.quality === 'original' ? '' : ` [${params.quality}]`;

  if (params.itemType === 'Episode' && params.seriesName) {
    const safeSeries = sanitizeFilename(params.seriesName, 'Show');
    const seasonNum = params.seasonNumber ?? 1;
    const epNum = params.episodeNumber ?? 1;
    const seasonFolder = `Season ${String(seasonNum).padStart(2, '0')}`;
    const code = `S${String(seasonNum).padStart(2, '0')}E${String(epNum).padStart(2, '0')}`;
    const safeEpTitle = sanitizeFilename(params.title, `Episode ${epNum}`);
    const fileName = `${safeSeries} - ${code} - ${safeEpTitle}${qualityTag}.${ext}`;
    return path.join(params.downloadDir, 'Shows', safeSeries, seasonFolder, fileName);
  }

  const safeTitle = sanitizeFilename(params.title, 'Movie');
  const yearTag = params.year ? ` (${params.year})` : '';
  const fileName = `${safeTitle}${yearTag}${qualityTag}.${ext}`;
  return path.join(params.downloadDir, 'Movies', fileName);
}

/**
 * Parse an HTTP Content-Range response header like "bytes 1024-2047/10000".
 */
export function parseContentRange(header: string | null | undefined): ParsedByteRange | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? -1 : Number(match[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end, total };
}

/**
 * Decide how a client should handle an HTTP response when resuming from `existingBytes`.
 */
export function resolveResumeStrategy(params: {
  existingBytes: number;
  statusCode: number;
  contentRange?: string | null;
  contentLength?: string | null;
}): {
  mode: 'append' | 'overwrite' | 'already-complete' | 'error';
  totalBytes: number;
  startByte: number;
  error?: string;
} {
  const { existingBytes, statusCode, contentRange, contentLength } = params;
  const parsedLen = contentLength ? Number(contentLength) : NaN;

  if (statusCode === 416) {
    const totalMatch = /\/(\d+)$/.exec((contentRange || '').trim());
    const total = totalMatch ? Number(totalMatch[1]) : existingBytes;
    if (existingBytes > 0 && total > 0 && existingBytes >= total) {
      return { mode: 'already-complete', totalBytes: total, startByte: total };
    }
    return { mode: 'error', totalBytes: total, startByte: 0, error: 'Range not satisfiable' };
  }

  if (statusCode === 206) {
    const range = parseContentRange(contentRange);
    if (!range) {
      return { mode: 'error', totalBytes: 0, startByte: 0, error: 'Invalid Content-Range header' };
    }
    if (range.start !== existingBytes) {
      return {
        mode: 'error',
        totalBytes: range.total,
        startByte: range.start,
        error: `Range start mismatch: expected ${existingBytes}, got ${range.start}`,
      };
    }
    const total = range.total > 0 ? range.total : range.end + 1;
    return { mode: 'append', totalBytes: total, startByte: range.start };
  }

  if (statusCode >= 200 && statusCode < 300) {
    const total = Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : 0;
    return { mode: 'overwrite', totalBytes: total, startByte: 0 };
  }

  return {
    mode: 'error',
    totalBytes: 0,
    startByte: 0,
    error: `Unexpected HTTP status ${statusCode}`,
  };
}

/**
 * Parse an incoming client HTTP Range header on the server side (`Range: bytes=start-end`).
 */
export function parseClientRangeHeader(
  rangeHeader: string | undefined,
  fileSize: number,
): RangeRequestResult {
  if (!rangeHeader) {
    return { valid: true, start: 0, end: Math.max(0, fileSize - 1), statusCode: 200 };
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return { valid: false, start: 0, end: 0, statusCode: 416 };
  }

  const startStr = match[1];
  const endStr = match[2];

  if (!startStr && !endStr) {
    return { valid: false, start: 0, end: 0, statusCode: 416 };
  }

  let start: number;
  let end: number;

  if (!startStr) {
    // Suffix range: bytes=-500
    const suffixLen = Number(endStr);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
      return { valid: false, start: 0, end: 0, statusCode: 416 };
    }
    start = Math.max(0, fileSize - suffixLen);
    end = Math.max(0, fileSize - 1);
  } else {
    start = Number(startStr);
    end = endStr ? Number(endStr) : fileSize - 1;
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= fileSize ||
    end < start
  ) {
    return { valid: false, start: 0, end: 0, statusCode: 416 };
  }

  end = Math.min(end, fileSize - 1);
  return { valid: true, start, end, statusCode: 206 };
}

/**
 * Exponentially weighted moving average speed & ETA tracker for downloads.
 */
export class SpeedTracker {
  private ewmaBytesPerSec = 0;
  private lastSampleBytes = 0;
  private lastSampleTimeMs = 0;
  private alpha: number;

  constructor(alpha = 0.3) {
    this.alpha = alpha;
  }

  reset(initialBytes: number, nowMs: number): void {
    this.ewmaBytesPerSec = 0;
    this.lastSampleBytes = initialBytes;
    this.lastSampleTimeMs = nowMs;
  }

  sample(
    downloadedBytes: number,
    totalBytes: number,
    nowMs: number,
  ): { speedBytesPerSec: number; etaSeconds?: number } {
    if (this.lastSampleTimeMs === 0) {
      this.lastSampleBytes = downloadedBytes;
      this.lastSampleTimeMs = nowMs;
      return { speedBytesPerSec: 0 };
    }
    const dtMs = nowMs - this.lastSampleTimeMs;
    if (dtMs <= 0) {
      return {
        speedBytesPerSec: Math.round(this.ewmaBytesPerSec),
        etaSeconds: this.computeEta(downloadedBytes, totalBytes),
      };
    }

    const deltaBytes = Math.max(0, downloadedBytes - this.lastSampleBytes);
    const instantSpeed = (deltaBytes * 1000) / dtMs;
    this.ewmaBytesPerSec =
      this.ewmaBytesPerSec === 0
        ? instantSpeed
        : this.alpha * instantSpeed + (1 - this.alpha) * this.ewmaBytesPerSec;

    this.lastSampleBytes = downloadedBytes;
    this.lastSampleTimeMs = nowMs;

    return {
      speedBytesPerSec: Math.round(this.ewmaBytesPerSec),
      etaSeconds: this.computeEta(downloadedBytes, totalBytes),
    };
  }

  private computeEta(downloadedBytes: number, totalBytes: number): number | undefined {
    if (totalBytes <= 0 || this.ewmaBytesPerSec < 1) return undefined;
    const remaining = Math.max(0, totalBytes - downloadedBytes);
    return Math.ceil(remaining / this.ewmaBytesPerSec);
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[idx]}`;
}

export function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '--:--';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}
