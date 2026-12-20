import { normalizeTitle } from './home-dedupe';
import type { HomeData, MediaItem } from './types';

export const HERO_MAX_ITEMS = 5;

/** `mapItem` falls back to the Primary (poster) image for `backdropUrl`; only real backdrops suit a wide banner. */
export function hasWideBackdrop(item: MediaItem): boolean {
  return Boolean(item.backdropUrl && /\/Images\/Backdrop(\?|\/|$)/.test(item.backdropUrl));
}

/** Ask Jellyfin for a larger rendition of the backdrop for the full-width banner. */
export function heroBackdropUrl(url: string, maxWidth = 1920): string {
  return /([?&])maxWidth=\d+/.test(url)
    ? url.replace(/([?&])maxWidth=\d+/, `$1maxWidth=${maxWidth}`)
    : url;
}

export function isInProgress(item: MediaItem): boolean {
  return !item.played && (item.playbackPositionTicks ?? 0) > 0;
}

function showKey(item: MediaItem): string {
  if (item.type === 'Episode') {
    return item.seriesId ? `series:${item.seriesId}` : `name:${normalizeTitle(item.seriesName)}`;
  }
  if (item.type === 'Series') return `series:${item.id}`;
  return `item:${item.id}`;
}

function nameKey(item: MediaItem): string {
  return normalizeTitle(item.type === 'Episode' ? item.seriesName : item.name);
}

/**
 * Pick the spotlight items: the most recent Continue Watching entry first, then Recently
 * Added titles, then more Continue Watching, then the library grids. Only items with a real
 * backdrop qualify, and each show appears at most once.
 */
export function pickHeroItems(data: HomeData | null, max = HERO_MAX_ITEMS): MediaItem[] {
  if (!data) return [];
  const picked: MediaItem[] = [];
  const seen = new Set<string>();

  const tryAdd = (item: MediaItem): void => {
    if (picked.length >= max || !hasWideBackdrop(item)) return;
    const name = nameKey(item);
    const keys = name ? [showKey(item), `name:${name}`] : [showKey(item)];
    if (keys.some((k) => seen.has(k))) return;
    keys.forEach((k) => seen.add(k));
    picked.push(item);
  };

  const [firstResume, ...restResume] = data.continueWatching;
  if (firstResume) tryAdd(firstResume);
  data.recentlyAdded.forEach(tryAdd);
  restResume.forEach(tryAdd);
  data.movies.forEach(tryAdd);
  data.shows.forEach(tryAdd);
  return picked;
}
