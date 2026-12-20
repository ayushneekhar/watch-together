import { availableQualities, resolveQuality } from './quality';
import { TICKS_PER_SECOND, type QualityProfile } from './types';

export interface ConnectionAdvice {
  measuredMbps: number | null;
  itemBitrateMbps: number | null;
  recommendation: 'stream' | 'download';
  suggestedQuality: QualityProfile;
  reason: string;
}

/**
 * Decide whether streaming now or downloading first is smarter based on real measured
 * throughput to the Jellyfin server and the item's actual bitrate.
 */
export function evaluatePlaybackRecommendation(params: {
  measuredMbps: number | null;
  fileSizeBytes?: number;
  runtimeTicks?: number;
  width?: number;
  height?: number;
}): ConnectionAdvice {
  const { measuredMbps, fileSizeBytes, runtimeTicks } = params;

  const options = availableQualities(params);
  let itemBitrateMbps: number | null = null;
  if (fileSizeBytes && fileSizeBytes > 0 && runtimeTicks && runtimeTicks > 0) {
    const durationSec = runtimeTicks / TICKS_PER_SECOND;
    if (durationSec > 10) {
      itemBitrateMbps = Math.round(((fileSizeBytes * 8) / (durationSec * 1_000_000)) * 10) / 10;
    }
  }

  if (measuredMbps === null || !Number.isFinite(measuredMbps) || measuredMbps <= 0) {
    return {
      measuredMbps: null,
      itemBitrateMbps,
      recommendation: 'download',
      suggestedQuality: resolveQuality('1080p', options),
      reason: 'Could not measure server speed — downloading first avoids buffering.',
    };
  }

  const roundedMbps = Math.round(measuredMbps * 10) / 10;
  // Require at least 25 Mbps AND 2.2x the file's average bitrate for worry-free direct streaming
  const requiredMbps = Math.max(25, (itemBitrateMbps ?? 10) * 2.2);

  if (roundedMbps >= requiredMbps) {
    return {
      measuredMbps: roundedMbps,
      itemBitrateMbps,
      recommendation: 'stream',
      suggestedQuality: 'original',
      reason: `Fast connection to server (~${roundedMbps >= 100 ? Math.round(roundedMbps) : roundedMbps} Mbps) — streaming directly will play smoothly without waiting for a download.`,
    };
  }

  const suggestedQuality = resolveQuality(
    roundedMbps < 3 ? '540p' : roundedMbps < 8 ? '720p' : '1080p',
    options,
  );
  const copy = suggestedQuality === 'original' ? 'the original file' : `a ${suggestedQuality} copy`;
  return {
    measuredMbps: roundedMbps,
    itemBitrateMbps,
    recommendation: 'download',
    suggestedQuality,
    reason: `Server throughput is ~${roundedMbps} Mbps${
      itemBitrateMbps ? ` (video is ~${itemBitrateMbps} Mbps)` : ''
    } — downloading ${copy} first will prevent buffering.`,
  };
}
