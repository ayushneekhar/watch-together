import type { DownloadEntry, SyncPlayGroupInfo } from './types';

export interface RawJellyfinSession {
  Id?: string;
  UserId?: string;
  UserName?: string;
  NowPlayingItem?: {
    Id: string;
    Name: string;
    Type: string;
    SeriesId?: string;
    SeriesName?: string;
    ParentIndexNumber?: number;
    IndexNumber?: number;
  };
  PlayState?: {
    PositionTicks?: number;
    IsPaused?: boolean;
  };
}

export interface RoomLocalCopyBadge {
  kind: 'ready' | 'downloading' | 'transcoding' | 'queued';
  label: string;
  percent?: number;
}

export function formatDisplayName(raw?: string | null): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (trimmed === trimmed.toLowerCase()) {
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  }
  return trimmed;
}

export function formatEpisodeCode(
  seasonNumber?: number,
  episodeNumber?: number,
): string | undefined {
  if (typeof seasonNumber !== 'number' && typeof episodeNumber !== 'number') {
    return undefined;
  }
  const s = String(seasonNumber ?? 1).padStart(2, '0');
  const e = String(episodeNumber ?? 1).padStart(2, '0');
  return `S${s}E${e}`;
}

/**
 * Enrich SyncPlay groups from `/SyncPlay/List` with live NowPlayingItem info from `/Sessions`
 * so the in-app banner can show e.g. `Ayush is watching Severance · S02E02`.
 */
export function enrichSyncPlayGroups(
  groups: SyncPlayGroupInfo[],
  sessions: RawJellyfinSession[],
  currentUsername?: string | null,
): SyncPlayGroupInfo[] {
  const sessionByUser = new Map<string, RawJellyfinSession>();
  for (const s of sessions) {
    if (!s.UserName || !s.NowPlayingItem) continue;
    const key = s.UserName.trim().toLowerCase();
    if (!key) continue;
    // Prefer a session that is actively unpaused if a user has multiple sessions
    const existing = sessionByUser.get(key);
    if (!existing || (existing.PlayState?.IsPaused && !s.PlayState?.IsPaused)) {
      sessionByUser.set(key, s);
    }
  }

  const selfLower = (currentUsername || '').trim().toLowerCase();

  return groups.map((group) => {
    // Prefer another participant's active session over our own
    const orderedParticipants = [...group.participants].sort((a, b) => {
      const aIsSelf = a.trim().toLowerCase() === selfLower ? 1 : 0;
      const bIsSelf = b.trim().toLowerCase() === selfLower ? 1 : 0;
      return aIsSelf - bIsSelf;
    });

    let matched: RawJellyfinSession | undefined;
    for (const p of orderedParticipants) {
      const hit = sessionByUser.get(p.trim().toLowerCase());
      if (hit?.NowPlayingItem) {
        matched = hit;
        break;
      }
    }

    const np = matched?.NowPlayingItem;
    if (!np) {
      return group;
    }

    const isEpisode = np.Type.toLowerCase() === 'episode';
    const epCode = isEpisode
      ? formatEpisodeCode(np.ParentIndexNumber, np.IndexNumber)
      : undefined;

    let displayTitle: string;
    if (isEpisode && np.SeriesName) {
      displayTitle = epCode ? `${np.SeriesName} · ${epCode}` : `${np.SeriesName} — ${np.Name}`;
    } else {
      displayTitle = np.Name;
    }

    return {
      ...group,
      currentItemId: np.Id,
      currentItemTitle: displayTitle,
      currentItemType: np.Type,
      currentSeriesName: np.SeriesName,
      currentEpisodeCode: epCode,
      watchingUser: formatDisplayName(matched?.UserName),
    };
  });
}

/**
 * Compute the subtle local-copy readiness badge ("Local copy ready", "Downloading 64%", etc.)
 * for a given itemId when viewing or joining a SyncPlay room.
 */
export function getRoomLocalCopyBadge(
  itemId: string | null | undefined,
  downloads: DownloadEntry[],
): RoomLocalCopyBadge | null {
  if (!itemId) return null;

  const completed = downloads.find((d) => d.itemId === itemId && d.status === 'completed');
  if (completed) {
    return {
      kind: 'ready',
      label: 'Local copy ready',
      percent: 100,
    };
  }

  const active = downloads.find(
    (d) =>
      d.itemId === itemId &&
      (d.status === 'downloading' ||
        d.status === 'encoding' ||
        d.status === 'uploading' ||
        d.status === 'queued'),
  );
  if (!active) return null;

  if (active.status === 'downloading') {
    const pct =
      active.totalBytes > 0
        ? Math.min(99, Math.round((active.downloadedBytes / active.totalBytes) * 100))
        : 0;
    return {
      kind: 'downloading',
      label: active.totalBytes > 0 ? `Downloading ${pct}%` : 'Downloading…',
      percent: pct,
    };
  }

  if (active.status === 'encoding') {
    const pct = Math.min(99, Math.round((active.transcodeProgress || 0) * 100));
    return {
      kind: 'transcoding',
      label: `Encoding ${pct}%`,
      percent: pct,
    };
  }

  if (active.status === 'uploading') {
    const pct = Math.min(99, Math.round((active.uploadProgress || 0) * 100));
    return {
      kind: 'transcoding',
      label: `Uploading to Drive ${pct}%`,
      percent: pct,
    };
  }

  return {
    kind: 'queued',
    label: 'Download queued',
  };
}
