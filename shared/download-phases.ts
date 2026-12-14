import { formatBytes, formatDuration } from './format';
import type { DownloadEntry, DownloadStatus } from './types';

/** Server-side transcode job as returned by the companion transcoder. */
export interface TranscodeJobSnapshot {
  id: string;
  itemId: string;
  profile: '1080p' | '720p' | '540p';
  /** `transcoding` is the pre-0.3.2 name for `encoding`. */
  status: 'queued' | 'encoding' | 'transcoding' | 'uploading' | 'ready' | 'error' | 'cancelled';
  progress: number; // 0..1
  speed?: string;
  etaSeconds?: number;
  driveEnabled?: boolean;
  uploadProgress?: number; // 0..1
  uploadSpeedBytesPerSec?: number;
  uploadEtaSeconds?: number;
  driveFileId?: string;
  driveShareUrl?: string;
  driveDownloadUrl?: string;
  driveError?: string;
  sizeBytes: number;
  fileName: string;
  error?: string;
}

const ACTIVE_STATUSES: ReadonlySet<DownloadStatus> = new Set([
  'queued',
  'encoding',
  'uploading',
  'downloading',
]);

export function isActiveDownloadStatus(status: DownloadStatus): boolean {
  return ACTIVE_STATUSES.has(status);
}

function clampPct(n: number | undefined): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/**
 * Apply one polled server job snapshot to a download entry, moving it through
 * `encoding` → `uploading`. Returns `ready` once the file can be downloaded.
 */
export function applyTranscodeJobSnapshot(
  entry: DownloadEntry,
  job: TranscodeJobSnapshot,
  nowMs = Date.now(),
): 'pending' | 'ready' | 'failed' {
  entry.transcodeJobId = job.id;
  entry.transcodeDriveEnabled = job.driveEnabled ?? false;
  entry.updatedAt = nowMs;

  if (job.status === 'error' || job.status === 'cancelled') {
    return 'failed';
  }

  if (job.status === 'queued' || job.status === 'encoding' || job.status === 'transcoding') {
    entry.status = 'encoding';
    entry.transcodeQueued = job.status === 'queued';
    entry.transcodeProgress = job.progress;
    entry.transcodeSpeed = job.speed;
    entry.transcodeEtaSeconds = job.etaSeconds;
    return 'pending';
  }

  entry.transcodeQueued = false;
  entry.transcodeProgress = 1;
  entry.transcodeSpeed = undefined;
  entry.transcodeEtaSeconds = undefined;

  if (job.status === 'uploading') {
    entry.status = 'uploading';
    entry.uploadProgress = job.uploadProgress ?? 0;
    entry.uploadSpeedBytesPerSec = job.uploadSpeedBytesPerSec;
    entry.uploadEtaSeconds = job.uploadEtaSeconds;
    return 'pending';
  }

  // ready
  if (job.driveDownloadUrl) {
    entry.uploadProgress = 1;
  }
  entry.uploadSpeedBytesPerSec = undefined;
  entry.uploadEtaSeconds = undefined;
  if (job.sizeBytes > 0) {
    entry.totalBytes = job.sizeBytes;
  }
  return 'ready';
}

export type DownloadStepState = 'pending' | 'active' | 'done' | 'skipped';

export interface DownloadStep {
  key: 'encode' | 'upload' | 'download';
  label: string;
  state: DownloadStepState;
}

export interface DownloadProgressView {
  /** Main status line, e.g. `Encoding (720p)… 42%`. */
  label: string;
  /** 0..100 for the progress bar of the current phase. */
  percent: number;
  /** Secondary line, e.g. `1.2 GB / 3.4 GB · 8.2 MB/s · ETA 4:10`. */
  detail?: string;
  /** Extra note, e.g. Drive → server fallback reason. */
  note?: string;
  /** Step indicator for re-encoded downloads (absent for original quality). */
  steps?: DownloadStep[];
  tone: 'normal' | 'paused' | 'error';
}

function downloadPercent(entry: DownloadEntry): number {
  return entry.totalBytes > 0 ? clampPct((entry.downloadedBytes / entry.totalBytes) * 100) : 0;
}

function sourceLabel(entry: DownloadEntry): string {
  if (entry.quality === 'original') return 'Downloading';
  if (entry.downloadSource === 'drive') return 'Downloading from Google Drive';
  if (entry.downloadSource === 'server') return 'Downloading from server';
  return 'Downloading';
}

function buildSteps(entry: DownloadEntry): DownloadStep[] | undefined {
  if (entry.quality === 'original') return undefined;
  // Show the Upload step unless the server told us Drive is off.
  const withUpload = entry.transcodeDriveEnabled !== false;
  const uploadDone = (entry.uploadProgress ?? 0) >= 1;

  const order: Array<DownloadStep['key']> = withUpload
    ? ['encode', 'upload', 'download']
    : ['encode', 'download'];

  // Which step is current? Paused/error/queued entries keep the step they stopped in.
  let current: DownloadStep['key'];
  if (entry.status === 'encoding') current = 'encode';
  else if (entry.status === 'uploading') current = 'upload';
  else if (entry.status === 'downloading' || entry.status === 'completed') current = 'download';
  else if (entry.downloadedBytes > 0) current = 'download';
  else if ((entry.uploadProgress ?? 0) > 0 && !uploadDone) current = 'upload';
  else if ((entry.transcodeProgress ?? 0) >= 1) current = withUpload && !uploadDone ? 'upload' : 'download';
  else current = 'encode';

  const currentIdx = order.indexOf(current);
  const labels = { encode: 'Encode', upload: 'Upload', download: 'Download' } as const;
  return order.map((key, idx) => {
    let state: DownloadStepState;
    if (entry.status === 'completed' || idx < currentIdx) state = 'done';
    else if (idx === currentIdx) state = entry.status === 'queued' ? 'pending' : 'active';
    else state = 'pending';
    // Server-side Drive upload failed: we went straight to the server download.
    if (key === 'upload' && state === 'done' && !uploadDone && entry.downloadSource === 'server') {
      state = 'skipped';
    }
    return { key, label: labels[key], state };
  });
}

/**
 * Single source of truth for how a download's current phase is described in the UI.
 */
export function getDownloadProgressView(entry: DownloadEntry): DownloadProgressView {
  const steps = buildSteps(entry);
  const fallbackNote =
    entry.downloadSource === 'server' && entry.driveFallbackReason
      ? `Google Drive unavailable (${entry.driveFallbackReason}), downloading from server instead`
      : undefined;

  switch (entry.status) {
    case 'queued':
      return { label: 'Queued', percent: 0, steps, tone: 'normal' };

    case 'encoding': {
      const pct = clampPct((entry.transcodeProgress ?? 0) * 100);
      if (entry.transcodeQueued) {
        return {
          label: `Waiting for server encoder (${entry.quality})…`,
          percent: 0,
          detail: 'Another encode is running on the server',
          steps,
          tone: 'normal',
        };
      }
      const parts: string[] = [];
      if (entry.transcodeSpeed) parts.push(entry.transcodeSpeed);
      if (entry.transcodeEtaSeconds !== undefined) parts.push(`ETA ${formatDuration(entry.transcodeEtaSeconds)}`);
      return {
        label: `Encoding (${entry.quality})… ${pct}%`,
        percent: pct,
        detail: parts.length ? parts.join(' · ') : undefined,
        steps,
        tone: 'normal',
      };
    }

    case 'uploading': {
      const pct = clampPct((entry.uploadProgress ?? 0) * 100);
      const parts: string[] = [];
      if (entry.uploadSpeedBytesPerSec && entry.uploadSpeedBytesPerSec > 0) {
        parts.push(`${formatBytes(entry.uploadSpeedBytesPerSec)}/s`);
      }
      if (entry.uploadEtaSeconds !== undefined) parts.push(`ETA ${formatDuration(entry.uploadEtaSeconds)}`);
      return {
        label: `Uploading to Google Drive… ${pct}%`,
        percent: pct,
        detail: parts.length ? parts.join(' · ') : undefined,
        steps,
        tone: 'normal',
      };
    }

    case 'downloading': {
      const pct = downloadPercent(entry);
      const speed =
        entry.speedBytesPerSec > 0 ? ` · ${formatBytes(entry.speedBytesPerSec)}/s` : '';
      const parts = [
        `${formatBytes(entry.downloadedBytes)} / ${entry.totalBytes > 0 ? formatBytes(entry.totalBytes) : '…'}`,
      ];
      if (entry.speedBytesPerSec > 0 && entry.etaSeconds !== undefined) {
        parts.push(`ETA ${formatDuration(entry.etaSeconds)}`);
      }
      return {
        label: `${sourceLabel(entry)}… ${pct}%${speed}`,
        percent: pct,
        detail: parts.join(' · '),
        note: fallbackNote,
        steps,
        tone: 'normal',
      };
    }

    case 'paused': {
      const inDownload = entry.downloadedBytes > 0;
      return {
        label: inDownload
          ? `Paused · ${formatBytes(entry.downloadedBytes)}${entry.totalBytes > 0 ? ` / ${formatBytes(entry.totalBytes)}` : ''} saved`
          : 'Paused',
        percent: inDownload ? downloadPercent(entry) : 0,
        steps,
        tone: 'paused',
      };
    }

    case 'error':
      return {
        label: entry.error || 'Error',
        percent: entry.downloadedBytes > 0 ? downloadPercent(entry) : 0,
        note: fallbackNote,
        steps,
        tone: 'error',
      };

    case 'completed':
      return { label: 'Completed', percent: 100, steps, tone: 'normal' };

    default:
      return { label: entry.status, percent: 0, tone: 'normal' };
  }
}

/** Short label for small badges (poster cards, episode rows). */
export function getCompactProgressLabel(entry: DownloadEntry): string {
  switch (entry.status) {
    case 'encoding':
      return entry.transcodeQueued
        ? 'Waiting'
        : `Encoding ${clampPct((entry.transcodeProgress ?? 0) * 100)}%`;
    case 'uploading':
      return `Uploading ${clampPct((entry.uploadProgress ?? 0) * 100)}%`;
    case 'downloading':
      return entry.totalBytes > 0 ? `${downloadPercent(entry)}%` : 'Downloading…';
    case 'queued':
      return 'Queued';
    default:
      return '';
  }
}
