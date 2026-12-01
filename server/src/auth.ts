import crypto from 'node:crypto';
import type http from 'node:http';

export interface AuthenticatedUser {
  userId: string;
  username: string;
  canDownload: boolean;
}

export interface ResolvedMediaItem {
  id: string;
  name: string;
  type: string;
  path: string;
  durationSeconds: number;
  seriesName?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  year?: number;
}

interface CachedAuth {
  user: AuthenticatedUser;
  expiresAt: number;
}

const AUTH_TTL_MS = 60_000;

export class JellyfinAuthValidator {
  private cache = new Map<string, CachedAuth>();
  private jellyfinUrl: string;

  constructor(jellyfinUrl: string) {
    this.jellyfinUrl = jellyfinUrl.replace(/\/+$/, '');
  }

  extractToken(req: http.IncomingMessage, url: URL): string | null {
    const authHeader = req.headers.authorization;
    if (authHeader) {
      const tokenMatch = /Token="([^"]+)"/i.exec(authHeader);
      if (tokenMatch?.[1]) return tokenMatch[1];
      if (authHeader.toLowerCase().startsWith('bearer ')) {
        return authHeader.slice(7).trim();
      }
    }

    const xToken = req.headers['x-jellyfin-token'] || req.headers['x-emby-token'];
    if (typeof xToken === 'string' && xToken.trim()) {
      return xToken.trim();
    }

    const qToken = url.searchParams.get('token') || url.searchParams.get('api_key');
    if (qToken && qToken.trim()) {
      return qToken.trim();
    }

    return null;
  }

  async validateToken(token: string): Promise<AuthenticatedUser | null> {
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const cached = this.cache.get(hash);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.user;
    }

    try {
      const res = await fetch(`${this.jellyfinUrl}/Users/Me`, {
        headers: {
          Authorization: `MediaBrowser Client="WatchTogetherTranscoder", Device="Server", DeviceId="wt-transcoder", Version="1.0.0", Token="${token}"`,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        this.cache.delete(hash);
        return null;
      }
      const data = (await res.json()) as {
        Id?: string;
        Name?: string;
        Policy?: { EnableContentDownloading?: boolean };
      };
      if (!data.Id || !data.Name) return null;
      const user: AuthenticatedUser = {
        userId: data.Id,
        username: data.Name,
        canDownload: data.Policy?.EnableContentDownloading !== false,
      };
      this.cache.set(hash, { user, expiresAt: Date.now() + AUTH_TTL_MS });
      return user;
    } catch {
      return null;
    }
  }

  async resolveItem(
    token: string,
    userId: string,
    itemId: string,
  ): Promise<ResolvedMediaItem | null> {
    const res = await fetch(
      `${this.jellyfinUrl}/Users/${encodeURIComponent(userId)}/Items/${encodeURIComponent(itemId)}?Fields=Path,MediaSources`,
      {
        headers: {
          Authorization: `MediaBrowser Client="WatchTogetherTranscoder", Device="Server", DeviceId="wt-transcoder", Version="1.0.0", Token="${token}"`,
        },
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!res.ok) return null;
    const item = (await res.json()) as {
      Id?: string;
      Name?: string;
      Type?: string;
      Path?: string;
      RunTimeTicks?: number;
      SeriesName?: string;
      ParentIndexNumber?: number;
      IndexNumber?: number;
      ProductionYear?: number;
      MediaSources?: Array<{ Path?: string; RunTimeTicks?: number }>;
    };

    const mediaPath = item.Path || item.MediaSources?.[0]?.Path;
    if (!item.Id || !mediaPath) return null;

    const ticks = item.RunTimeTicks || item.MediaSources?.[0]?.RunTimeTicks || 0;
    return {
      id: item.Id,
      name: item.Name || item.Id,
      type: item.Type || 'Movie',
      path: mediaPath,
      durationSeconds: ticks > 0 ? ticks / 10_000_000 : 0,
      seriesName: item.SeriesName,
      seasonNumber: item.ParentIndexNumber,
      episodeNumber: item.IndexNumber,
      year: item.ProductionYear,
    };
  }
}
