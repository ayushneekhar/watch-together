import { useEffect, useState } from 'react';
import { availableQualities, resolveQuality } from '../../shared/quality';
import type { MediaItem, QualityProfile } from '../../shared/types';

export function useDownloadQuality(
  item: MediaItem,
  defaultQuality: QualityProfile,
  episodes: MediaItem[] = [],
) {
  const [preferred, setQuality] = useState(defaultQuality);
  useEffect(() => {
    setQuality(defaultQuality);
  }, [item.id, defaultQuality]);

  // The series picker covers the whole season. Each episode is checked again on download.
  const options = item.type === 'Series' && episodes.length
    ? [...new Set(episodes.flatMap(availableQualities))]
    : availableQualities(item);

  return { options, quality: resolveQuality(preferred, options), setQuality };
}
