import type { QualityProfile } from './types';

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

export function estimateQualitySizeBytes(
  quality: QualityProfile,
  runtimeTicks?: number,
  originalSizeBytes?: number,
): number | null {
  if (quality === 'original') {
    return originalSizeBytes && originalSizeBytes > 0 ? originalSizeBytes : null;
  }
  if (!runtimeTicks || runtimeTicks <= 0) {
    return originalSizeBytes && originalSizeBytes > 0 ? originalSizeBytes : null;
  }
  const durationSec = runtimeTicks / 10_000_000;
  // ~5.0 Mbps total for 1080p (4.5M video + audio copy), ~2.6 Mbps total for 720p (2.2M video + audio copy)
  const targetMbps = quality === '1080p' ? 5.0 : 2.6;
  const estimated = Math.round((durationSec * targetMbps * 1_000_000) / 8);
  if (originalSizeBytes && originalSizeBytes > 0) {
    return Math.min(estimated, originalSizeBytes);
  }
  return estimated;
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
