import type { HomeData, MediaItem } from './types';

/**
 * Home-row deduplication.
 *
 * Jellyfin returns the same title more than once when it lives in several libraries
 * (e.g. a local disk library plus a cloud mount), and `/Items/Latest` / `/Items/Resume`
 * return individual episodes, so one show can fill several cards in a row. These helpers
 * collapse those duplicates while keeping Jellyfin's ordering.
 */

/** Lowercase, strip diacritics and punctuation so "Brothers" / "brothers." / "Brothérs" match. */
export function normalizeTitle(name: string | undefined): string {
  if (!name) return '';
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Identity keys for an item. Two items sharing any key are treated as the same entry.
 * - every item: its Jellyfin id
 * - Series: `series:<id>` so its episodes collapse into it, plus a `(type, title, year)` key
 * - Episode (when grouping by series): `series:<seriesId>` plus a series-name key that
 *   only matches other episodes, so the same show in two libraries collapses too
 * - everything else: `(type, title, year)`
 */
export function itemIdentityKeys(item: MediaItem, opts: { groupEpisodesBySeries: boolean }): string[] {
  const keys = [`id:${item.id}`];
  if (item.type === 'Episode') {
    if (opts.groupEpisodesBySeries) {
      if (item.seriesId) keys.push(`series:${item.seriesId}`);
      const seriesName = normalizeTitle(item.seriesName);
      if (seriesName) keys.push(`episodes-of:${seriesName}`);
    } else {
      const seriesName = normalizeTitle(item.seriesName);
      const name = normalizeTitle(item.name);
      if (seriesName && item.parentIndexNumber != null && item.indexNumber != null) {
        keys.push(`episode:${seriesName}:${item.parentIndexNumber}:${item.indexNumber}`);
      } else if (name) {
        keys.push(`episode:${seriesName}:${name}`);
      }
    }
    return keys;
  }
  if (item.type === 'Series') keys.push(`series:${item.id}`);
  const title = normalizeTitle(item.name);
  if (title) keys.push(`title:${item.type}:${title}:${item.productionYear ?? ''}`);
  return keys;
}

const TYPE_RANK: Record<string, number> = { Series: 3, Movie: 2, Season: 1, Episode: 0 };

/**
 * Positive when `a` is the better copy to show. Prefers Series over Episode, then the copy
 * the user has progress on, then the higher resolution / larger file, then the one with art.
 */
export function compareItemPreference(a: MediaItem, b: MediaItem): number {
  const typeDiff = (TYPE_RANK[a.type] ?? 1) - (TYPE_RANK[b.type] ?? 1);
  if (typeDiff !== 0) return typeDiff;
  const progress = (i: MediaItem) => ((i.playbackPositionTicks ?? 0) > 0 || i.played ? 1 : 0);
  const progressDiff = progress(a) - progress(b);
  if (progressDiff !== 0) return progressDiff;
  const heightDiff = (a.height ?? 0) - (b.height ?? 0);
  if (heightDiff !== 0) return heightDiff;
  const sizeDiff = (a.fileSizeBytes ?? 0) - (b.fileSizeBytes ?? 0);
  if (sizeDiff !== 0) return sizeDiff > 0 ? 1 : -1;
  const art = (i: MediaItem) => (i.posterUrl ? 1 : 0) + (i.backdropUrl ? 1 : 0);
  return art(a) - art(b);
}

interface DedupeOptions {
  groupEpisodesBySeries?: boolean;
  /** When true, a later duplicate may replace the kept one if it compares better. Default: keep first. */
  preferBetter?: boolean;
  limit?: number;
}

/**
 * Remove duplicates, keeping the slot of the first occurrence. With `preferBetter`, the
 * item shown in that slot is the best copy found (see `compareItemPreference`).
 */
export function dedupeMediaItems(items: MediaItem[], opts: DedupeOptions = {}): MediaItem[] {
  const groupEpisodesBySeries = opts.groupEpisodesBySeries ?? false;
  const kept: MediaItem[] = [];
  const slotByKey = new Map<string, number>();

  for (const item of items) {
    if (!item?.id) continue;
    const keys = itemIdentityKeys(item, { groupEpisodesBySeries });
    let slot: number | undefined;
    for (const key of keys) {
      slot = slotByKey.get(key);
      if (slot !== undefined) break;
    }
    if (slot === undefined) {
      slot = kept.length;
      kept.push(item);
    } else if (opts.preferBetter && compareItemPreference(item, kept[slot]) > 0) {
      kept[slot] = item;
    }
    for (const key of keys) {
      if (!slotByKey.has(key)) slotByKey.set(key, slot);
    }
    // Register the kept item's keys too, so a replacement still blocks its predecessor's twins.
    for (const key of itemIdentityKeys(kept[slot], { groupEpisodesBySeries })) {
      if (!slotByKey.has(key)) slotByKey.set(key, slot);
    }
  }

  return opts.limit !== undefined ? kept.slice(0, opts.limit) : kept;
}

/**
 * Continue Watching: one card per show (the first one Jellyfin returns, which is the most
 * recently played because `/Items/Resume` sorts by DatePlayed descending) and one per movie.
 */
export function dedupeContinueWatching(items: MediaItem[], limit?: number): MediaItem[] {
  return dedupeMediaItems(items, { groupEpisodesBySeries: true, preferBetter: false, limit });
}

/**
 * Recently Added: episodes are swapped for their Series entry when we already know it
 * (from the shows list), then everything is collapsed per series / title. A Series card
 * wins over a loose episode of the same show; otherwise one representative episode stays.
 */
export function dedupeRecentlyAdded(
  items: MediaItem[],
  opts: { seriesById?: Map<string, MediaItem>; limit?: number } = {},
): MediaItem[] {
  const promoted = items.map((item) => {
    if (item.type !== 'Episode' || !item.seriesId) return item;
    return opts.seriesById?.get(item.seriesId) ?? item;
  });
  return dedupeMediaItems(promoted, {
    groupEpisodesBySeries: true,
    preferBetter: true,
    limit: opts.limit,
  });
}

/** Movies / TV Shows grids: collapse by id and normalized (title, year) across libraries. */
export function dedupeLibraryItems(items: MediaItem[], limit?: number): MediaItem[] {
  return dedupeMediaItems(items, { groupEpisodesBySeries: false, preferBetter: true, limit });
}

export const HOME_LIMITS = {
  continueWatching: 16,
  recentlyAdded: 20,
} as const;

export function dedupeHomeData(raw: HomeData): HomeData {
  const shows = dedupeLibraryItems(raw.shows);
  const seriesById = new Map<string, MediaItem>();
  for (const s of raw.shows) seriesById.set(s.id, s);
  return {
    continueWatching: dedupeContinueWatching(raw.continueWatching, HOME_LIMITS.continueWatching),
    recentlyAdded: dedupeRecentlyAdded(raw.recentlyAdded, {
      seriesById,
      limit: HOME_LIMITS.recentlyAdded,
    }),
    movies: dedupeLibraryItems(raw.movies),
    shows,
  };
}
