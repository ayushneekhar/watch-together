import type {
  SeerrDetail,
  SeerrItem,
  SeerrMediaStatus,
  SeerrRequestEntry,
  SeerrSeason,
} from '../shared/types';

const TMDB_POSTER_BASE = 'https://image.tmdb.org/t/p/w342';
const TMDB_BACKDROP_BASE = 'https://image.tmdb.org/t/p/w780';

interface RawSeerrResult {
  id: number;
  mediaType?: 'movie' | 'tv' | 'person';
  title?: string;
  name?: string;
  overview?: string;
  releaseDate?: string;
  firstAirDate?: string;
  voteAverage?: number;
  posterPath?: string | null;
  backdropPath?: string | null;
  mediaInfo?: SeerrMediaStatus;
}

interface RawSeerrDetail extends RawSeerrResult {
  tagline?: string;
  runtime?: number;
  numberOfSeasons?: number;
  genres?: Array<{ id: number; name: string }>;
  seasons?: Array<{
    id: number;
    seasonNumber: number;
    name: string;
    episodeCount: number;
    airDate?: string;
    overview?: string;
    posterPath?: string | null;
  }>;
}

interface RawSeerrRequest {
  id: number;
  status: number;
  createdAt: string;
  type: 'movie' | 'tv';
  requestedBy?: { displayName?: string; jellyfinUsername?: string; username?: string };
  seasons?: Array<{ seasonNumber: number; status: number }>;
  media?: {
    id: number;
    tmdbId: number;
    status: number;
    downloadStatus?: Array<{
      size: number;
      sizeLeft: number;
      timeLeft?: string;
      title?: string;
    }>;
  };
}

export class SeerrClient {
  private baseUrl = '';
  private sessionCookie = '';

  configure(opts: { baseUrl: string; sessionCookie?: string }): void {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.sessionCookie = opts.sessionCookie || '';
  }

  getSessionCookie(): string {
    return this.sessionCookie;
  }

  isAuthenticated(): boolean {
    return Boolean(this.baseUrl && this.sessionCookie);
  }

  async loginWithJellyfin(username: string, password: string): Promise<{ ok: boolean; cookie?: string }> {
    if (!this.baseUrl) return { ok: false };
    const res = await fetch(`${this.baseUrl}/api/v1/auth/jellyfin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(12_000),
    });

    if (!res.ok) {
      return { ok: false };
    }

    const cookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [res.headers.get('set-cookie') || ''];
    const sidCookie = cookies
      .map((c) => c.split(';')[0]?.trim() || '')
      .find((c) => c.startsWith('connect.sid='));

    if (!sidCookie) {
      return { ok: false };
    }

    this.sessionCookie = sidCookie;
    return { ok: true, cookie: sidCookie };
  }

  async checkSession(): Promise<boolean> {
    if (!this.baseUrl || !this.sessionCookie) return false;
    try {
      const res = await fetch(`${this.baseUrl}/api/v1/auth/me`, {
        headers: {
          Cookie: this.sessionCookie,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async request<T>(endpoint: string, init: RequestInit = {}): Promise<T> {
    if (!this.baseUrl) throw new Error('Seerr URL is not configured');
    if (!this.sessionCookie) throw new Error('Not signed in to Seerr');

    const headers: Record<string, string> = {
      Cookie: this.sessionCookie,
      Accept: 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    };
    if (init.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(`${this.baseUrl}${endpoint}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Seerr HTTP ${res.status} on ${endpoint}: ${errText.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  }

  async getDiscover(): Promise<{
    trending: SeerrItem[];
    popularMovies: SeerrItem[];
    popularTv: SeerrItem[];
  }> {
    const [trending, movies, tv] = await Promise.all([
      this.request<{ results: RawSeerrResult[] }>('/api/v1/discover/trending?page=1'),
      this.request<{ results: RawSeerrResult[] }>('/api/v1/discover/movies?page=1'),
      this.request<{ results: RawSeerrResult[] }>('/api/v1/discover/tv?page=1'),
    ]);

    return {
      trending: (trending.results || [])
        .filter((r) => r.mediaType === 'movie' || r.mediaType === 'tv')
        .map((r) => this.mapItem(r)),
      popularMovies: (movies.results || []).map((r) => this.mapItem(r, 'movie')),
      popularTv: (tv.results || []).map((r) => this.mapItem(r, 'tv')),
    };
  }

  async search(query: string): Promise<SeerrItem[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const data = await this.request<{ results: RawSeerrResult[] }>(
      `/api/v1/search?query=${encodeURIComponent(trimmed)}&page=1`,
    );
    return (data.results || [])
      .filter((r) => r.mediaType === 'movie' || r.mediaType === 'tv')
      .map((r) => this.mapItem(r));
  }

  async getDetail(mediaType: 'movie' | 'tv', id: number): Promise<SeerrDetail> {
    const raw = await this.request<RawSeerrDetail>(`/api/v1/${mediaType}/${id}`);
    const base = this.mapItem(raw, mediaType);
    const seasons: SeerrSeason[] | undefined = raw.seasons
      ?.filter((s) => s.seasonNumber > 0)
      .map((s) => ({
        id: s.id,
        seasonNumber: s.seasonNumber,
        name: s.name,
        episodeCount: s.episodeCount,
        airDate: s.airDate,
        overview: s.overview,
        posterUrl: s.posterPath ? `${TMDB_POSTER_BASE}${s.posterPath}` : undefined,
      }));
    return {
      ...base,
      tagline: raw.tagline,
      runtime: raw.runtime,
      numberOfSeasons: raw.numberOfSeasons,
      seasons,
      genres: raw.genres?.map((g) => g.name),
    };
  }

  async createRequest(payload: {
    mediaType: 'movie' | 'tv';
    mediaId: number;
    seasons?: number[] | 'all';
  }): Promise<{ ok: boolean }> {
    const body: Record<string, unknown> = {
      mediaType: payload.mediaType,
      mediaId: payload.mediaId,
    };
    if (payload.mediaType === 'tv') {
      body.seasons = payload.seasons && payload.seasons.length > 0 ? payload.seasons : 'all';
    }
    await this.request('/api/v1/request', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return { ok: true };
  }

  async getRequests(): Promise<SeerrRequestEntry[]> {
    const data = await this.request<{ results: RawSeerrRequest[] }>(
      '/api/v1/request?take=30&sort=added',
    );
    const entries: SeerrRequestEntry[] = [];

    // Resolve titles/posters in small parallel batches (cached per request list)
    const rawList = data.results || [];
    const details = await Promise.all(
      rawList.map(async (req) => {
        const tmdbId = req.media?.tmdbId;
        if (!tmdbId) return null;
        try {
          return await this.request<RawSeerrDetail>(`/api/v1/${req.type}/${tmdbId}`);
        } catch {
          return null;
        }
      }),
    );

    for (let i = 0; i < rawList.length; i++) {
      const req = rawList[i];
      const detail = details[i];
      const dl = req.media?.downloadStatus?.[0];
      let downloadProgress: number | undefined;
      if (dl && dl.size > 0) {
        downloadProgress = Math.max(0, Math.min(100, Math.round(((dl.size - dl.sizeLeft) / dl.size) * 100)));
      }
      entries.push({
        id: req.id,
        status: req.status,
        createdAt: req.createdAt,
        type: req.type,
        mediaId: req.media?.id ?? 0,
        tmdbId: req.media?.tmdbId ?? 0,
        title: detail?.title || detail?.name || `TMDB #${req.media?.tmdbId ?? req.id}`,
        posterUrl: detail?.posterPath ? `${TMDB_POSTER_BASE}${detail.posterPath}` : undefined,
        mediaStatus: req.media?.status ?? 1,
        requestedBy:
          req.requestedBy?.displayName ||
          req.requestedBy?.jellyfinUsername ||
          req.requestedBy?.username,
        seasons: req.seasons?.map((s) => s.seasonNumber),
        downloadProgress,
        downloadTimeLeft: dl?.timeLeft,
      });
    }

    return entries;
  }

  private mapItem(raw: RawSeerrResult, fallbackType?: 'movie' | 'tv'): SeerrItem {
    const mediaType = raw.mediaType === 'tv' || fallbackType === 'tv' ? 'tv' : 'movie';
    return {
      id: raw.id,
      mediaType,
      title: raw.title || raw.name || 'Untitled',
      overview: raw.overview || '',
      releaseDate: raw.releaseDate || raw.firstAirDate,
      voteAverage: raw.voteAverage,
      posterUrl: raw.posterPath ? `${TMDB_POSTER_BASE}${raw.posterPath}` : undefined,
      backdropUrl: raw.backdropPath ? `${TMDB_BACKDROP_BASE}${raw.backdropPath}` : undefined,
      mediaInfo: raw.mediaInfo,
    };
  }
}
