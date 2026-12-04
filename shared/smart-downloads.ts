import type { DownloadEntry, MediaItem, WatchedCleanupSummary } from './types';

export const WATCHED_THRESHOLD_RATIO = 0.9;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Determine whether a local download entry counts as watched (either marked played
 * or watched past the 90% completion threshold).
 */
export function isEntryWatched(entry: DownloadEntry): boolean {
  if (entry.played === true) return true;
  if (
    typeof entry.runtimeTicks === 'number' &&
    entry.runtimeTicks > 0 &&
    typeof entry.resumePositionTicks === 'number' &&
    entry.resumePositionTicks > 0
  ) {
    return entry.resumePositionTicks / entry.runtimeTicks >= WATCHED_THRESHOLD_RATIO;
  }
  return false;
}

/**
 * Summarize watched downloads eligible for 1-click "Free up watched (X.X GB)" cleanup.
 * STRICTLY skips externally linked files (`isLinked === true`) so user-managed files
 * are never deleted or unlinked.
 */
export function computeWatchedCleanupSummary(entries: DownloadEntry[]): WatchedCleanupSummary {
  const eligible = entries.filter(
    (entry) =>
      entry.status === 'completed' &&
      entry.isLinked !== true &&
      isEntryWatched(entry),
  );

  const reclaimableBytes = eligible.reduce(
    (sum, entry) => sum + Math.max(0, entry.totalBytes || entry.downloadedBytes || 0),
    0,
  );

  return {
    count: eligible.length,
    reclaimableBytes,
    entryIds: eligible.map((entry) => entry.id),
  };
}

/**
 * Select watched app-managed downloads older than `autoDeleteDays` for Smart Downloads
 * automatic cleanup. STRICTLY skips externally linked files (`isLinked === true`).
 */
export function selectExpiredWatchedDownloads(
  entries: DownloadEntry[],
  autoDeleteDays: number,
  nowMs: number,
): DownloadEntry[] {
  if (!Number.isFinite(autoDeleteDays) || autoDeleteDays <= 0) {
    return [];
  }
  const cutoffMs = nowMs - autoDeleteDays * MS_PER_DAY;
  return entries.filter((entry) => {
    if (entry.status !== 'completed') return false;
    if (entry.isLinked === true) return false;
    if (!isEntryWatched(entry)) return false;
    if (typeof entry.watchedAt !== 'number' || entry.watchedAt <= 0) return false;
    return entry.watchedAt <= cutoffMs;
  });
}

function compareEpisodeOrder(a: MediaItem, b: MediaItem): number {
  const sa = a.parentIndexNumber ?? 1;
  const sb = b.parentIndexNumber ?? 1;
  if (sa !== sb) return sa - sb;
  const ea = a.indexNumber ?? 0;
  const eb = b.indexNumber ?? 0;
  return ea - eb;
}

/**
 * Select the next N unwatched episodes of a series to keep downloaded locally.
 * - Counts both completed and in-flight/paused downloads (including linked files)
 *   toward the "next N" window so we never double-download an already-present episode.
 * - Skips Specials (season 0) unless all downloaded/watched episodes are in season 0.
 */
export function selectNextEpisodesToDownload(params: {
  seriesEpisodes: MediaItem[];
  existingEntries: DownloadEntry[];
  keepNextCount: number;
}): MediaItem[] {
  const keepNext = Math.max(0, Math.floor(params.keepNextCount));
  if (keepNext === 0 || params.seriesEpisodes.length === 0) {
    return [];
  }

  const entryByItemId = new Map<string, DownloadEntry>();
  for (const entry of params.existingEntries) {
    if (entry.status === 'cancelled') continue;
    const prev = entryByItemId.get(entry.itemId);
    if (!prev || entry.status === 'completed') {
      entryByItemId.set(entry.itemId, entry);
    }
  }

  // Filter out Specials (season 0) unless user is explicitly downloading season 0
  const regularEpisodes = params.seriesEpisodes
    .filter((ep) => (ep.parentIndexNumber ?? 1) > 0)
    .sort(compareEpisodeOrder);
  const episodes =
    regularEpisodes.length > 0
      ? regularEpisodes
      : [...params.seriesEpisodes].sort(compareEpisodeOrder);

  const isEpisodeWatched = (ep: MediaItem): boolean => {
    if (ep.played === true) return true;
    const local = entryByItemId.get(ep.id);
    if (local && isEntryWatched(local)) return true;
    if (
      ep.runtimeTicks &&
      ep.runtimeTicks > 0 &&
      ep.playbackPositionTicks &&
      ep.playbackPositionTicks / ep.runtimeTicks >= WATCHED_THRESHOLD_RATIO
    ) {
      return true;
    }
    return false;
  };

  // Find the furthest watched episode index, or fallback to earliest downloaded/in-progress episode
  let lastWatchedIdx = -1;
  let firstLocalIdx = -1;
  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    if (isEpisodeWatched(ep)) {
      lastWatchedIdx = i;
    }
    if (firstLocalIdx === -1 && entryByItemId.has(ep.id)) {
      firstLocalIdx = i;
    }
  }

  const startIdx = lastWatchedIdx >= 0 ? lastWatchedIdx + 1 : firstLocalIdx >= 0 ? firstLocalIdx : 0;

  // Take the next `keepNext` unwatched episodes starting at startIdx
  const targetWindow: MediaItem[] = [];
  for (let i = startIdx; i < episodes.length && targetWindow.length < keepNext; i++) {
    const ep = episodes[i];
    if (!isEpisodeWatched(ep)) {
      targetWindow.push(ep);
    }
  }

  // Return only episodes in the window that are not already local/queued/downloading/paused
  return targetWindow.filter((ep) => {
    const existing = entryByItemId.get(ep.id);
    if (!existing) return true;
    return existing.status === 'error' || existing.status === 'cancelled';
  });
}
