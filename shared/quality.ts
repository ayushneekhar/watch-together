import type { MediaItem, QualityProfile } from './types';

type SourceDimensions = Pick<MediaItem, 'width' | 'height'>;

export function availableQualities({ width = 0, height = 0 }: SourceDimensions): QualityProfile[] {
  const w = Number.isFinite(width) && width > 0 ? width : 0;
  const h = Number.isFinite(height) && height > 0 ? height : 0;

  // Either axis can establish the source tier, including cropped widescreen video.
  if ((!w && !h) || w >= 1600 || h >= 900) return ['540p', '720p', '1080p', 'original'];
  if (w >= 1100 || h >= 600) return ['540p', '720p', 'original'];
  if (w >= 800 || h >= 480) return ['540p', 'original'];
  return ['original'];
}

export function resolveQuality(
  preferred: QualityProfile,
  available: readonly QualityProfile[],
): QualityProfile {
  return available.includes(preferred) ? preferred : 'original';
}
