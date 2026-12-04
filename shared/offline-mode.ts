import type { AuthSession, DownloadEntry, MediaItem } from './types';

export interface StartupSecretsLike {
  jellyfinToken?: string;
  userId?: string;
  username?: string;
  serverName?: string;
}

export interface StartupSettingsLike {
  jellyfinUrl: string;
  seerrUrl: string;
  transcoderUrl: string;
}

export type StartupMeResult =
  | {
      ok: true;
      me: { userId: string; username: string; canDownload: boolean; serverName: string };
      seerrConnected: boolean;
    }
  | {
      ok: false;
      isAuthError: boolean;
    };

/**
 * Determine if an error from Jellyfin indicates an explicit authentication rejection
 * (401 Unauthorized / 403 Forbidden) as opposed to a network / Tailscale / server outage.
 */
export function isJellyfinAuthError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const maybeStatus = (err as { status?: unknown }).status;
  if (maybeStatus === 401 || maybeStatus === 403) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /Jellyfin HTTP (401|403)\b/i.test(msg);
}

/**
 * Resolve startup session, falling back cleanly to Offline Library Mode when
 * Jellyfin is unreachable (Wi-Fi off / Tailscale disconnected) and either saved
 * credentials or local downloads exist.
 *
 * Explicit 401/403 responses still return null so the user can re-sign in.
 */
export function resolveStartupSession(params: {
  secrets: StartupSecretsLike;
  settings: StartupSettingsLike;
  completedLocalCount: number;
  meResult: StartupMeResult;
}): AuthSession | null {
  const { secrets, settings, completedLocalCount, meResult } = params;

  if (meResult.ok) {
    return {
      serverUrl: settings.jellyfinUrl,
      seerrUrl: settings.seerrUrl,
      transcoderUrl: settings.transcoderUrl,
      userId: meResult.me.userId,
      username: meResult.me.username,
      serverName: meResult.me.serverName,
      seerrConnected: meResult.seerrConnected,
      canDownload: meResult.me.canDownload,
      offline: false,
    };
  }

  if (meResult.isAuthError) {
    return null;
  }

  const hasSavedCredentials = Boolean(secrets.jellyfinToken);
  if (!hasSavedCredentials && completedLocalCount <= 0) {
    return null;
  }

  return {
    serverUrl: settings.jellyfinUrl,
    seerrUrl: settings.seerrUrl,
    transcoderUrl: settings.transcoderUrl,
    userId: secrets.userId || '',
    username: secrets.username || 'Local User',
    serverName: secrets.serverName || 'Jellyfin',
    seerrConnected: false,
    canDownload: true,
    offline: true,
  };
}

/**
 * Build a minimal playable MediaItem from a completed local DownloadEntry so
 * playback works seamlessly while completely offline.
 */
export function downloadEntryToMediaItem(entry: DownloadEntry): MediaItem {
  const playbackPositionTicks = entry.resumePositionTicks ?? 0;
  const playedPercentage =
    entry.runtimeTicks && entry.runtimeTicks > 0 && playbackPositionTicks > 0
      ? Math.min(100, Math.round((playbackPositionTicks / entry.runtimeTicks) * 100))
      : entry.played
        ? 100
        : undefined;

  return {
    id: entry.itemId,
    name: entry.title,
    type: entry.itemType || 'Movie',
    runtimeTicks: entry.runtimeTicks,
    playbackPositionTicks,
    played: entry.played ?? false,
    playedPercentage,
    seriesId: entry.seriesId,
    seriesName: entry.seriesName,
    parentIndexNumber: entry.seasonNumber,
    indexNumber: entry.episodeNumber,
    posterUrl: entry.posterUrl,
    mediaSourceId: entry.mediaSourceId,
    fileSizeBytes: entry.totalBytes,
  };
}

/**
 * Check whether a URL points to a Tailscale host (.ts.net or 100.64.0.0/10 CGNAT range).
 */
export function isLikelyTailscaleUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.endsWith('.ts.net')) return true;
    const parts = host.split('.').map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
    }
    return false;
  } catch {
    return false;
  }
}
