import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { dedupeHomeData } from '../shared/home-dedupe';
import { reconnectDelayMs, type SyncPlayServerCommand } from '../shared/syncplay-engine';
import type { RawJellyfinSession } from '../shared/syncplay-enrichment';
import { sanitizeEndpointPath } from '../shared/telemetry';
import type {
  HomeData,
  MediaItem,
  MediaStreamInfo,
  SyncPlayGroupInfo,
  SyncPlayGroupState,
  SyncPlayQueueItem,
} from '../shared/types';
import type { TelemetryLogger } from './telemetry';

export class JellyfinHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly endpoint: string,
    detail: string,
  ) {
    super(`Jellyfin HTTP ${status} on ${endpoint}: ${detail}`);
    this.name = 'JellyfinHttpError';
  }
}

export interface JellyfinAuthResult {
  accessToken: string;
  userId: string;
  username: string;
  serverName: string;
  canDownload: boolean;
}

export interface JellyfinGroupUpdateEvent {
  GroupId: string;
  Type:
    | 'UserJoined'
    | 'UserLeft'
    | 'GroupJoined'
    | 'GroupLeft'
    | 'StateUpdate'
    | 'PlayQueue'
    | 'NotInGroup'
    | 'GroupDoesNotExist'
    | 'LibraryAccessDenied'
    | string;
  Data: unknown;
}

export interface JellyfinPlayQueueUpdate {
  Reason: string;
  LastUpdate: string;
  Playlist: SyncPlayQueueItem[];
  PlayingItemIndex: number;
  StartPositionTicks: number;
  IsPlaying: boolean;
  ShuffleMode: string;
  RepeatMode: string;
}

export interface JellyfinGroupStateUpdate {
  State: SyncPlayGroupState;
  Reason: string;
}

export interface JellyfinRawGroupInfo {
  GroupId: string;
  GroupName: string;
  State: SyncPlayGroupState;
  Participants: string[];
  LastUpdatedAt: string;
}

export interface JellyfinGeneralCommand {
  Name?: string;
  ControllingUserId?: string;
  Arguments?: Record<string, unknown>;
}

export type ParsedSubtitleStreamCommand =
  | { matched: false }
  | {
      matched: true;
      index: number;
      /** Sender says the track at this index changed on the server; reload it. */
      reload?: boolean;
      /** Opaque version token for the subtitle file at this index. */
      version?: string;
    };

function parseBooleanArg(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (typeof raw === 'string') return /^(true|1|yes)$/i.test(raw.trim());
  return false;
}

function parseVersionArg(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return undefined;
}

/**
 * Parse a Jellyfin WebSocket `GeneralCommand` payload for `SetSubtitleStreamIndex`.
 * Returns `{ matched: true, index }` where `index < 0` means disable subtitles,
 * or `{ matched: false }` for unrelated or malformed commands. Optional `Reload` /
 * `Version` arguments flag that the subtitle at an unchanged index was modified.
 */
export function parseSetSubtitleStreamIndexCommand(data: unknown): ParsedSubtitleStreamCommand {
  const base = parseStreamIndex(data, 'SetSubtitleStreamIndex');
  if (!base.matched || base.index < 0) return base;
  const record = data as Record<string, unknown>;
  const rawArgs = record.Arguments ?? record.arguments;
  const args =
    rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {};
  const result: ParsedSubtitleStreamCommand = { matched: true, index: base.index };
  if (parseBooleanArg(args.Reload ?? args.reload)) result.reload = true;
  const version = parseVersionArg(args.Version ?? args.version);
  if (version !== undefined) result.version = version;
  return result;
}

export function parseStreamIndex(
  data: unknown,
  command: 'SetSubtitleStreamIndex' | 'SetAudioStreamIndex',
): { matched: false } | { matched: true; index: number } {
  if (!data || typeof data !== 'object') return { matched: false };
  const record = data as Record<string, unknown>;
  const rawName = record.Name ?? record.name;
  if (typeof rawName !== 'string' || rawName.trim().toLowerCase() !== command.toLowerCase()) {
    return { matched: false };
  }

  const rawArgs = record.Arguments ?? record.arguments;
  const args =
    rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : undefined;
  const rawIndex = args ? (args.Index ?? args.index) : undefined;

  if (rawIndex === null || rawIndex === undefined || rawIndex === '') {
    return { matched: true, index: -1 };
  }

  if (typeof rawIndex === 'number') {
    if (!Number.isInteger(rawIndex)) return { matched: false };
    return { matched: true, index: rawIndex < 0 ? -1 : rawIndex };
  }

  if (typeof rawIndex === 'string') {
    const trimmed = rawIndex.trim();
    if (!trimmed) return { matched: true, index: -1 };
    if (!/^-?\d+$/.test(trimmed)) return { matched: false };
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed)) return { matched: false };
    return { matched: true, index: parsed < 0 ? -1 : parsed };
  }

  return { matched: false };
}

export interface PlaybackReportPayload {
  ItemId: string;
  MediaSourceId?: string;
  PositionTicks: number;
  IsPaused: boolean;
  PlaySessionId: string;
  CanSeek?: boolean;
  /** Jellyfin audio stream index of the active mpv audio track. */
  AudioStreamIndex?: number;
  /** Jellyfin subtitle stream index of the active mpv subtitle track (-1 = off). */
  SubtitleStreamIndex?: number;
}

export const JELLYFIN_SESSION_CAPABILITIES = {
  PlayableMediaTypes: ['Video'],
  SupportedCommands: ['PlayState', 'Play', 'SetSubtitleStreamIndex', 'SetAudioStreamIndex'],
  SupportsMediaControl: true,
  SupportsRemoteControl: true,
  SupportsPersistentIdentifier: true,
} as const;

interface RawMediaStream {
  Index: number;
  Type: string;
  Codec?: string;
  Language?: string;
  DisplayTitle?: string;
  Title?: string;
  IsDefault?: boolean;
  IsExternal?: boolean;
  DeliveryUrl?: string;
  IsTextSubtitleStream?: boolean;
  IsForced?: boolean;
  Path?: string;
  Width?: number;
  Height?: number;
}

interface RawMediaSource {
  Id?: string;
  Size?: number;
  Container?: string;
  RunTimeTicks?: number;
  MediaStreams?: RawMediaStream[];
}

interface RawBaseItem {
  Id: string;
  Name: string;
  Type: string;
  Path?: string;
  Overview?: string;
  ProductionYear?: number;
  CommunityRating?: number;
  OfficialRating?: string;
  RunTimeTicks?: number;
  SeriesId?: string;
  SeriesName?: string;
  SeasonId?: string;
  SeasonName?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  ImageTags?: Record<string, string>;
  BackdropImageTags?: string[];
  ParentBackdropItemId?: string;
  ParentBackdropImageTags?: string[];
  SeriesPrimaryImageTag?: string;
  Genres?: string[];
  UserData?: {
    PlaybackPositionTicks?: number;
    Played?: boolean;
    PlayedPercentage?: number;
  };
  MediaSources?: RawMediaSource[];
}

const APP_CLIENT_NAME = 'Watch Together';
const APP_VERSION = '0.1.0';
export const WS_HEARTBEAT_INTERVAL_MS = 5_000;
export const WS_MAX_MISSED_PONGS = 2;

export class JellyfinClient extends EventEmitter {
  private serverUrl = '';
  private accessToken = '';
  private userId = '';
  private deviceId = '';
  private deviceName = os.hostname() || 'Desktop';

  private ws: WebSocket | null = null;
  private heartbeat?: NodeJS.Timeout;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private shouldReconnect = false;
  private wasConnectedOnce = false;
  public wsConnected = false;
  private cachedSpeedTest: { mbps: number; measuredAt: number } | null = null;
  private telemetry: TelemetryLogger | null = null;
  private readonly wsHeartbeatIntervalMs: number;
  private readonly wsMaxMissedPongs: number;

  constructor(opts?: { wsHeartbeatIntervalMs?: number; wsMaxMissedPongs?: number }) {
    super();
    this.wsHeartbeatIntervalMs = Math.max(20, opts?.wsHeartbeatIntervalMs ?? WS_HEARTBEAT_INTERVAL_MS);
    this.wsMaxMissedPongs = Math.max(1, opts?.wsMaxMissedPongs ?? WS_MAX_MISSED_PONGS);
  }

  setTelemetry(telemetry: TelemetryLogger | null): void {
    this.telemetry = telemetry;
  }

  configure(opts: {
    serverUrl: string;
    deviceId: string;
    accessToken?: string;
    userId?: string;
  }): void {
    this.cachedSpeedTest = null;
    this.serverUrl = opts.serverUrl.replace(/\/+$/, '');
    this.deviceId = opts.deviceId;
    this.accessToken = opts.accessToken || '';
    this.userId = opts.userId || '';
  }

  getServerUrl(): string {
    return this.serverUrl;
  }

  getAccessToken(): string {
    return this.accessToken;
  }

  getUserId(): string {
    return this.userId;
  }

  getDeviceId(): string {
    return this.deviceId;
  }

  buildAuthHeader(includeToken = true): string {
    const safeDevice = this.deviceName.replace(/"/g, '');
    const parts = [
      `Client="${APP_CLIENT_NAME}"`,
      `Device="${safeDevice}"`,
      `DeviceId="${this.deviceId}"`,
      `Version="${APP_VERSION}"`,
    ];
    if (includeToken && this.accessToken) {
      parts.push(`Token="${this.accessToken}"`);
    }
    return `MediaBrowser ${parts.join(', ')}`;
  }

  private async request<T>(
    endpoint: string,
    init: RequestInit = {},
    opts: { includeToken?: boolean; timeoutMs?: number; expectVoid?: boolean } = {},
  ): Promise<T> {
    if (!this.serverUrl) {
      throw new Error('Jellyfin server URL is not configured');
    }
    const headers: Record<string, string> = {
      Authorization: this.buildAuthHeader(opts.includeToken !== false),
      Accept: 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    };
    if (init.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const method = (init.method || 'GET').toUpperCase();
    const cleanEndpoint = sanitizeEndpointPath(endpoint);
    const t0 = performance.now();

    let res: Response;
    try {
      res = await fetch(`${this.serverUrl}${endpoint}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
    } catch (err) {
      const durationMs = Math.round(performance.now() - t0);
      this.telemetry?.log('net', 'http.error', {
        target: 'jellyfin',
        method,
        endpoint: cleanEndpoint,
        durationMs,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }

    const durationMs = Math.round(performance.now() - t0);
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      this.telemetry?.log('net', 'http.error', {
        target: 'jellyfin',
        method,
        endpoint: cleanEndpoint,
        status: res.status,
        durationMs,
        detail: errText.slice(0, 140) || undefined,
      });
      throw new JellyfinHttpError(res.status, endpoint, errText.slice(0, 200));
    }

    if (durationMs > 1500) {
      this.telemetry?.log('net', 'http.slow', {
        target: 'jellyfin',
        method,
        endpoint: cleanEndpoint,
        status: res.status,
        durationMs,
      });
    }

    if (opts.expectVoid || res.status === 204) {
      await res.body?.cancel().catch(() => {});
      return undefined as T;
    }
    const text = await res.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  async getPublicInfo(): Promise<{ ServerName: string; Version: string; Id: string }> {
    return this.request('/System/Info/Public', { method: 'GET' }, { includeToken: false, timeoutMs: 8000 });
  }

  async authenticateByName(username: string, password: string): Promise<JellyfinAuthResult> {
    const info = await this.getPublicInfo().catch(() => ({ ServerName: 'Jellyfin', Version: '', Id: '' }));
    const data = await this.request<{
      AccessToken: string;
      User: { Id: string; Name: string; Policy?: { EnableContentDownloading?: boolean } };
    }>(
      '/Users/AuthenticateByName',
      {
        method: 'POST',
        body: JSON.stringify({ Username: username, Pw: password }),
      },
      { includeToken: false },
    );

    this.accessToken = data.AccessToken;
    this.userId = data.User.Id;

    return {
      accessToken: data.AccessToken,
      userId: data.User.Id,
      username: data.User.Name,
      serverName: info.ServerName || 'Jellyfin',
      canDownload: data.User.Policy?.EnableContentDownloading !== false,
    };
  }

  async getMe(): Promise<{ userId: string; username: string; canDownload: boolean; serverName: string }> {
    const [me, info] = await Promise.all([
      this.request<{ Id: string; Name: string; Policy?: { EnableContentDownloading?: boolean } }>('/Users/Me'),
      this.getPublicInfo().catch(() => ({ ServerName: 'Jellyfin', Version: '', Id: '' })),
    ]);
    this.userId = me.Id;
    return {
      userId: me.Id,
      username: me.Name,
      canDownload: me.Policy?.EnableContentDownloading !== false,
      serverName: info.ServerName || 'Jellyfin',
    };
  }

  async getHomeData(): Promise<HomeData> {
    const uid = encodeURIComponent(this.userId);
    const [resumeRes, latestRes, moviesRes, showsRes] = await Promise.all([
      this.request<{ Items: RawBaseItem[] }>(
        // Over-fetch: several episodes of one show collapse into a single card below.
        `/Users/${uid}/Items/Resume?Limit=40&Recursive=true&MediaTypes=Video&Fields=Overview,MediaSources,Genres`,
      ),
      this.request<RawBaseItem[]>(
        `/Users/${uid}/Items/Latest?Limit=40&GroupItems=true&Fields=Overview,MediaSources,Genres&IncludeItemTypes=Movie,Series,Episode`,
      ),
      this.request<{ Items: RawBaseItem[] }>(
        `/Users/${uid}/Items?Recursive=true&IncludeItemTypes=Movie&SortBy=DateCreated,SortName&SortOrder=Descending&Limit=80&Fields=Overview,MediaSources,Genres`,
      ),
      this.request<{ Items: RawBaseItem[] }>(
        `/Users/${uid}/Items?Recursive=true&IncludeItemTypes=Series&SortBy=DateCreated,SortName&SortOrder=Descending&Limit=80&Fields=Overview,Genres`,
      ),
    ]);

    return dedupeHomeData({
      continueWatching: (resumeRes.Items || []).map((i) => this.mapItem(i)),
      recentlyAdded: (latestRes || []).map((i) => this.mapItem(i)),
      movies: (moviesRes.Items || []).map((i) => this.mapItem(i)),
      shows: (showsRes.Items || []).map((i) => this.mapItem(i)),
    });
  }

  /**
   * Fetch one item. Pass `mediaSourceId` to map streams/size/container from that media
   * source (e.g. the version that was downloaded) instead of the first one.
   */
  async getItem(
    itemId: string,
    opts?: { timeoutMs?: number; mediaSourceId?: string },
  ): Promise<MediaItem> {
    const uid = encodeURIComponent(this.userId);
    const raw = await this.request<RawBaseItem>(
      `/Users/${uid}/Items/${encodeURIComponent(itemId)}?Fields=Overview,MediaSources,Genres`,
      {},
      { timeoutMs: opts?.timeoutMs },
    );
    return this.mapItem(raw, opts?.mediaSourceId);
  }

  async getSeasons(seriesId: string): Promise<MediaItem[]> {
    const uid = encodeURIComponent(this.userId);
    const res = await this.request<{ Items: RawBaseItem[] }>(
      `/Shows/${encodeURIComponent(seriesId)}/Seasons?UserId=${uid}&Fields=Overview`,
    );
    return (res.Items || []).map((i) => this.mapItem(i));
  }

  async getEpisodes(seriesId: string, seasonId?: string): Promise<MediaItem[]> {
    const uid = encodeURIComponent(this.userId);
    const seasonParam = seasonId ? `&SeasonId=${encodeURIComponent(seasonId)}` : '';
    const res = await this.request<{ Items: RawBaseItem[] }>(
      `/Shows/${encodeURIComponent(seriesId)}/Episodes?UserId=${uid}${seasonParam}&Fields=Overview,MediaSources`,
    );
    return (res.Items || []).map((i) => this.mapItem(i));
  }

  async searchItems(query: string): Promise<MediaItem[]> {
    const uid = encodeURIComponent(this.userId);
    const res = await this.request<{ Items: RawBaseItem[] }>(
      `/Users/${uid}/Items?Recursive=true&IncludeItemTypes=Movie,Series,Episode&SearchTerm=${encodeURIComponent(query)}&Limit=30&Fields=Overview,MediaSources,Genres,Path`,
    );
    return (res.Items || []).map((i) => this.mapItem(i));
  }

  async getAllPlayableItems(): Promise<MediaItem[]> {
    const uid = encodeURIComponent(this.userId);
    const res = await this.request<{ Items: RawBaseItem[] }>(
      `/Users/${uid}/Items?Recursive=true&IncludeItemTypes=Movie,Episode&SortBy=SortName&SortOrder=Ascending&Limit=2000&Fields=Path,MediaSources`,
      {},
      { timeoutMs: 25_000 },
    );
    return (res.Items || []).map((i) => this.mapItem(i));
  }

  async getItemsByIds(itemIds: string[]): Promise<MediaItem[]> {
    const cleanIds = Array.from(new Set(itemIds.filter(Boolean)));
    if (cleanIds.length === 0 || !this.userId) return [];
    const uid = encodeURIComponent(this.userId);
    const results: MediaItem[] = [];
    // Batch in chunks of 50 to keep URL lengths safe
    for (let i = 0; i < cleanIds.length; i += 50) {
      const chunk = cleanIds.slice(i, i + 50);
      const res = await this.request<{ Items: RawBaseItem[] }>(
        `/Users/${uid}/Items?Ids=${encodeURIComponent(chunk.join(','))}&Fields=MediaSources`,
        {},
        { timeoutMs: 12_000 },
      );
      for (const raw of res.Items || []) {
        results.push(this.mapItem(raw));
      }
    }
    return results;
  }

  async getSessions(): Promise<RawJellyfinSession[]> {
    const list = await this.request<RawJellyfinSession[]>(
      '/Sessions',
      { method: 'GET' },
      { timeoutMs: 8_000 },
    );
    return Array.isArray(list) ? list : [];
  }

  async markItemPlayed(itemId: string): Promise<void> {
    if (!this.userId) return;
    const uid = encodeURIComponent(this.userId);
    await this.request(
      `/Users/${uid}/PlayedItems/${encodeURIComponent(itemId)}`,
      { method: 'POST' },
      { expectVoid: true, timeoutMs: 8_000 },
    );
  }

  async syncOfflineProgress(params: {
    itemId: string;
    mediaSourceId?: string;
    positionTicks: number;
    played: boolean;
  }): Promise<void> {
    const playSessionId = crypto.randomUUID();
    await this.reportPlaybackStopped({
      ItemId: params.itemId,
      MediaSourceId: params.mediaSourceId,
      PositionTicks: Math.max(0, Math.round(params.positionTicks)),
      PlaySessionId: playSessionId,
    });
    if (params.played) {
      await this.markItemPlayed(params.itemId);
    }
  }

  getDownloadUrl(itemId: string): string {
    return `${this.serverUrl}/Items/${encodeURIComponent(itemId)}/Download`;
  }

  /**
   * Measure real-world throughput (Mbps) to Jellyfin by fetching a 1 MiB byte range
   * of an item. Cached for 2 minutes so repeated Watch Together clicks stay instant.
   */
  async measureThroughputMbps(itemId: string, forceRefresh = false): Promise<number | null> {
    if (
      !forceRefresh &&
      this.cachedSpeedTest &&
      Date.now() - this.cachedSpeedTest.measuredAt < 120_000
    ) {
      return this.cachedSpeedTest.mbps;
    }
    try {
      const url = this.getDownloadUrl(itemId);
      const t0 = performance.now();
      const res = await fetch(url, {
        headers: {
          Authorization: this.buildAuthHeader(true),
          Range: 'bytes=0-1048575',
        },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      // A proxy can ignore Range and return the full movie. Never buffer the response.
      const reader = res.body.getReader();
      let bytes = 0;
      try {
        while (bytes < 1_048_576) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
      const dtSec = Math.max(0.005, (performance.now() - t0) / 1000);
      if (bytes < 64 * 1024) return null;
      const mbps = (bytes * 8) / (dtSec * 1_000_000);
      this.cachedSpeedTest = { mbps, measuredAt: Date.now() };
      return mbps;
    } catch {
      return null;
    }
  }

  getStreamUrl(itemId: string, mediaSourceId?: string): string {
    const qs = new URLSearchParams({
      Static: 'true',
      api_key: this.accessToken,
    });
    if (mediaSourceId) qs.set('MediaSourceId', mediaSourceId);
    return `${this.serverUrl}/Videos/${encodeURIComponent(itemId)}/stream?${qs.toString()}`;
  }

  getSubtitleDownloadUrl(itemId: string, mediaSourceId: string, stream: MediaStreamInfo): string {
    if (stream.deliveryUrl) {
      if (stream.deliveryUrl.startsWith('http')) return stream.deliveryUrl;
      return `${this.serverUrl}${stream.deliveryUrl}`;
    }
    const ext = this.subtitleExtensionForCodec(stream.codec);
    return `${this.serverUrl}/Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(mediaSourceId)}/Subtitles/${stream.index}/0/Stream.${ext}`;
  }

  subtitleExtensionForCodec(codec?: string): string {
    const c = (codec || 'srt').toLowerCase();
    if (c === 'subrip' || c === 'srt') return 'srt';
    if (c === 'ass' || c === 'ssa') return c;
    if (c === 'webvtt' || c === 'vtt') return 'vtt';
    return 'srt';
  }

  // --- Server Time Sync ---
  async getUtcTime(): Promise<{ RequestReceptionTime: string; ResponseTransmissionTime: string }> {
    return this.request('/GetUtcTime', { method: 'GET' }, { timeoutMs: 5000 });
  }

  // --- Playback Session Reporting ---
  async reportPlaybackStart(payload: PlaybackReportPayload): Promise<void> {
    await this.request(
      '/Sessions/Playing',
      {
        method: 'POST',
        body: JSON.stringify({
          CanSeek: true,
          PlayMethod: 'DirectPlay',
          ...payload,
        }),
      },
      { expectVoid: true },
    );
  }

  async reportPlaybackProgress(payload: PlaybackReportPayload): Promise<void> {
    await this.request(
      '/Sessions/Playing/Progress',
      {
        method: 'POST',
        body: JSON.stringify({
          CanSeek: true,
          PlayMethod: 'DirectPlay',
          ...payload,
        }),
      },
      { expectVoid: true },
    );
  }

  async reportPlaybackStopped(payload: {
    ItemId: string;
    MediaSourceId?: string;
    PositionTicks: number;
    PlaySessionId: string;
  }): Promise<void> {
    await this.request(
      '/Sessions/Playing/Stopped',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      { expectVoid: true },
    );
  }

  // --- SyncPlay REST API ---
  async syncPlayList(): Promise<SyncPlayGroupInfo[]> {
    const list = await this.request<JellyfinRawGroupInfo[]>('/SyncPlay/List');
    return (list || []).map((g) => ({
      groupId: g.GroupId,
      groupName: g.GroupName,
      state: g.State,
      participants: g.Participants || [],
      lastUpdatedAt: g.LastUpdatedAt,
    }));
  }

  async syncPlayNew(groupName: string): Promise<JellyfinRawGroupInfo> {
    return this.request('/SyncPlay/New', {
      method: 'POST',
      body: JSON.stringify({ GroupName: groupName }),
    });
  }

  async syncPlayJoin(groupId: string): Promise<void> {
    await this.request(
      '/SyncPlay/Join',
      {
        method: 'POST',
        body: JSON.stringify({ GroupId: groupId }),
      },
      { expectVoid: true },
    );
  }

  async syncPlayLeave(): Promise<void> {
    await this.request('/SyncPlay/Leave', { method: 'POST' }, { expectVoid: true });
  }

  async syncPlaySetNewQueue(params: {
    playingQueue: string[];
    playingItemPosition: number;
    startPositionTicks: number;
  }): Promise<void> {
    await this.request(
      '/SyncPlay/SetNewQueue',
      {
        method: 'POST',
        body: JSON.stringify({
          PlayingQueue: params.playingQueue,
          PlayingItemPosition: params.playingItemPosition,
          StartPositionTicks: params.startPositionTicks,
        }),
      },
      { expectVoid: true },
    );
  }

  async syncPlayPause(): Promise<void> {
    await this.request('/SyncPlay/Pause', { method: 'POST' }, { expectVoid: true });
  }

  async syncPlayUnpause(): Promise<void> {
    await this.request('/SyncPlay/Unpause', { method: 'POST' }, { expectVoid: true });
  }

  async syncPlaySeek(positionTicks: number): Promise<void> {
    await this.request(
      '/SyncPlay/Seek',
      {
        method: 'POST',
        body: JSON.stringify({ PositionTicks: Math.max(0, Math.round(positionTicks)) }),
      },
      { expectVoid: true },
    );
  }

  async syncPlayStop(): Promise<void> {
    await this.request('/SyncPlay/Stop', { method: 'POST' }, { expectVoid: true });
  }

  async syncPlayBuffering(payload: {
    When: string;
    PositionTicks: number;
    IsPlaying: boolean;
    PlaylistItemId: string;
  }): Promise<void> {
    await this.request(
      '/SyncPlay/Buffering',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      { expectVoid: true },
    );
  }

  async syncPlayReady(payload: {
    When: string;
    PositionTicks: number;
    IsPlaying: boolean;
    PlaylistItemId: string;
  }): Promise<void> {
    await this.request(
      '/SyncPlay/Ready',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      { expectVoid: true },
    );
  }

  async syncPlayPing(pingMs: number): Promise<void> {
    await this.request(
      '/SyncPlay/Ping',
      {
        method: 'POST',
        body: JSON.stringify({ Ping: Math.max(0, Math.round(pingMs)) }),
      },
      { expectVoid: true },
    );
  }

  // --- WebSocket Connection ---
  connectWebSocket(): void {
    if (!this.serverUrl || !this.accessToken || !this.deviceId) return;
    if (this.shouldReconnect) return;
    this.shouldReconnect = true;
    this.openSocket();
  }

  disconnectWebSocket(): void {
    this.shouldReconnect = false;
    this.wasConnectedOnce = false;
    this.reconnectAttempt = 0;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.on('error', () => {});
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (this.wsConnected) {
      this.wsConnected = false;
      this.emit('ws-state', false, false);
    }
  }

  private openSocket(): void {
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.on('error', () => {});
        this.ws.terminate();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    const wsBase = this.serverUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const wsUrl = `${wsBase}/socket?api_key=${encodeURIComponent(this.accessToken)}&deviceId=${encodeURIComponent(this.deviceId)}`;

    const connectAttempt = this.reconnectAttempt;
    const connectStartMs = performance.now();
    this.telemetry?.log('ws', 'ws.connect', {
      attempt: connectAttempt,
      isReconnect: this.wasConnectedOnce,
    });

    const ws = new WebSocket(wsUrl, {
      handshakeTimeout: 8000,
      headers: { Authorization: this.buildAuthHeader(true) },
    });
    this.ws = ws;

    let openedAt: number | undefined;
    let missedPongs = 0;
    let pingSentAtMs = 0;
    let firstUnansweredPingMs = 0;
    let lastMsgAtMs = Date.now();
    let loggedFirstPong = false;
    let pongSamples: number[] = [];

    ws.on('pong', () => {
      missedPongs = 0;
      firstUnansweredPingMs = 0;
      if (pingSentAtMs > 0) {
        const rttMs = Math.max(0, Math.round(performance.now() - pingSentAtMs));
        pingSentAtMs = 0;
        pongSamples.push(rttMs);
        const isSpike = rttMs >= 150;
        if (!loggedFirstPong || isSpike || pongSamples.length >= 6) {
          loggedFirstPong = true;
          const minRttMs = Math.min(...pongSamples);
          const maxRttMs = Math.max(...pongSamples);
          const avgRttMs = Math.round(
            pongSamples.reduce((sum, v) => sum + v, 0) / pongSamples.length,
          );
          this.telemetry?.log('ws', 'ws.pong', {
            rttMs,
            minRttMs,
            maxRttMs,
            avgRttMs,
            samples: pongSamples.length,
            ...(isSpike ? { spike: true } : {}),
          });
          pongSamples = [];
        }
      }
    });
    ws.on('open', () => {
      lastMsgAtMs = Date.now();
      missedPongs = 0;
      firstUnansweredPingMs = 0;
      // A half-open Wi-Fi connection may never produce a close frame, while brief 4-6s
      // WAN/Wi-Fi spikes should not drop an otherwise live session. Require consecutive
      // missed pings (default 2 x 5s = ~10s) before terminating.
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => {
        if (missedPongs >= this.wsMaxMissedPongs) {
          const refMs = firstUnansweredPingMs || pingSentAtMs;
          this.telemetry?.log('ws', 'ws.pong_timeout', {
            missedPongs,
            pingAgeMs: refMs > 0 ? Math.round(performance.now() - refMs) : undefined,
            sinceLastMsgMs: Date.now() - lastMsgAtMs,
          });
          ws.terminate();
          return;
        }
        if (missedPongs > 0) {
          const refMs = firstUnansweredPingMs || pingSentAtMs;
          this.telemetry?.log('ws', 'ws.pong_slow', {
            missedPongs,
            pingAgeMs: refMs > 0 ? Math.round(performance.now() - refMs) : undefined,
            sinceLastMsgMs: Date.now() - lastMsgAtMs,
          });
        }
        missedPongs++;
        const sentNow = performance.now();
        pingSentAtMs = sentNow;
        if (firstUnansweredPingMs === 0) {
          firstUnansweredPingMs = sentNow;
        }
        try {
          ws.ping();
        } catch (err) {
          this.telemetry?.log('ws', 'ws.ping_error', {
            error: err instanceof Error ? err.message : String(err),
          });
          ws.terminate();
        }
      }, this.wsHeartbeatIntervalMs);
      const isReconnect = this.wasConnectedOnce;
      const handshakeMs = Math.round(performance.now() - connectStartMs);
      this.wasConnectedOnce = true;
      openedAt = performance.now();
      this.wsConnected = true;
      this.telemetry?.log('ws', 'ws.open', {
        isReconnect,
        handshakeMs,
        attempt: connectAttempt,
      });
      this.emit('ws-state', true, isReconnect);
      // Report basic capabilities so Jellyfin registers this session for SyncPlay WS dispatch
      void this.postSessionCapabilities().catch(() => {});
      this.startKeepAlive(30_000);
    });

    ws.on('message', (raw) => {
      // Any server traffic proves the socket is alive even if a proxy strips pong frames
      missedPongs = 0;
      firstUnansweredPingMs = 0;
      lastMsgAtMs = Date.now();
      try {
        const msg = JSON.parse(raw.toString('utf-8')) as {
          MessageType?: string;
          Data?: unknown;
        };
        if (msg.MessageType === 'ForceKeepAlive' && typeof msg.Data === 'number') {
          this.startKeepAlive(Math.max(5000, Math.floor((msg.Data * 1000) / 2)));
        } else if (msg.MessageType === 'SyncPlayCommand' && msg.Data) {
          this.emit('syncplay-command', msg.Data as SyncPlayServerCommand);
        } else if (msg.MessageType === 'SyncPlayGroupUpdate' && msg.Data) {
          this.emit('syncplay-group-update', msg.Data as JellyfinGroupUpdateEvent);
        } else if (msg.MessageType === 'GeneralCommand' && msg.Data) {
          this.emit('general-command', msg.Data as JellyfinGeneralCommand);
        }
      } catch {
        // ignore malformed frames
      }
    });

    ws.on('close', (code: number, reasonBuf: Buffer) => {
      clearInterval(this.heartbeat);
      this.ws = null;
      this.clearKeepAlive();
      const wasConnected = this.wsConnected;
      if (this.wsConnected) {
        this.wsConnected = false;
        this.emit('ws-state', false, false);
      }
      const reason = reasonBuf ? reasonBuf.toString('utf-8').slice(0, 120) : '';
      // A connection that repeatedly drops just after the handshake must keep backing off.
      if (openedAt !== undefined && performance.now() - openedAt >= this.wsHeartbeatIntervalMs * 2) {
        this.reconnectAttempt = 0;
      }
      const nextRetryMs = this.shouldReconnect ? reconnectDelayMs(this.reconnectAttempt) : undefined;
      this.telemetry?.log('ws', 'ws.close', {
        code,
        reason: reason || undefined,
        wasConnected,
        nextRetryMs,
      });
      this.scheduleReconnect();
    });

    ws.on('error', (err: Error) => {
      this.telemetry?.log('ws', 'ws.error', {
        message: err?.message || String(err),
        code: (err as NodeJS.ErrnoException)?.code,
      });
      // 'close' follows and handles reconnect
    });
  }

  private async postSessionCapabilities(): Promise<void> {
    await this.request(
      '/Sessions/Capabilities/Full',
      {
        method: 'POST',
        body: JSON.stringify(JELLYFIN_SESSION_CAPABILITIES),
      },
      { expectVoid: true },
    );
  }

  private startKeepAlive(intervalMs: number): void {
    this.clearKeepAlive();
    this.keepAliveTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ MessageType: 'KeepAlive' }));
        } catch {
          // ignore
        }
      }
    }, intervalMs);
  }

  private clearKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private clearTimers(): void {
    clearInterval(this.heartbeat);
    this.clearKeepAlive();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.shouldReconnect) return;
    if (this.reconnectTimer) return;
    const delay = reconnectDelayMs(this.reconnectAttempt);
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldReconnect) {
        this.openSocket();
      }
    }, delay);
  }

  private imageUrl(itemId: string, type: 'Primary' | 'Backdrop' | 'Thumb', tag?: string, maxWidth = 480): string {
    const qs = new URLSearchParams({ maxWidth: String(maxWidth), quality: '88' });
    if (tag) qs.set('tag', tag);
    return `${this.serverUrl}/Items/${encodeURIComponent(itemId)}/Images/${type}?${qs.toString()}`;
  }

  private mapItem(raw: RawBaseItem, preferredMediaSourceId?: string): MediaItem {
    const ms =
      (preferredMediaSourceId
        ? raw.MediaSources?.find((m) => m.Id === preferredMediaSourceId)
        : undefined) ?? raw.MediaSources?.[0];
    const videoStream = ms?.MediaStreams?.find((s) => s.Type === 'Video');
    const streams: MediaStreamInfo[] | undefined = ms?.MediaStreams?.map((s) => ({
      index: s.Index,
      type: s.Type,
      codec: s.Codec,
      language: s.Language,
      displayTitle: s.DisplayTitle,
      title: s.Title,
      isDefault: s.IsDefault,
      isExternal: s.IsExternal,
      deliveryUrl: s.DeliveryUrl,
      isTextSubtitleStream: s.IsTextSubtitleStream,
      isForced: s.IsForced,
      path: s.Path,
    }));

    let posterUrl: string | undefined;
    if (raw.ImageTags?.Primary) {
      posterUrl = this.imageUrl(raw.Id, 'Primary', raw.ImageTags.Primary, 420);
    } else if (raw.SeriesId && raw.SeriesPrimaryImageTag) {
      posterUrl = this.imageUrl(raw.SeriesId, 'Primary', raw.SeriesPrimaryImageTag, 420);
    }

    let backdropUrl: string | undefined;
    if (raw.BackdropImageTags?.[0]) {
      backdropUrl = this.imageUrl(raw.Id, 'Backdrop', raw.BackdropImageTags[0], 1280);
    } else if (raw.ParentBackdropItemId && raw.ParentBackdropImageTags?.[0]) {
      backdropUrl = this.imageUrl(
        raw.ParentBackdropItemId,
        'Backdrop',
        raw.ParentBackdropImageTags[0],
        1280,
      );
    } else if (raw.ImageTags?.Primary) {
      backdropUrl = this.imageUrl(raw.Id, 'Primary', raw.ImageTags.Primary, 960);
    }

    const thumbUrl = raw.ImageTags?.Thumb
      ? this.imageUrl(raw.Id, 'Thumb', raw.ImageTags.Thumb, 640)
      : backdropUrl || posterUrl;

    return {
      id: raw.Id,
      name: raw.Name,
      type: raw.Type,
      overview: raw.Overview,
      productionYear: raw.ProductionYear,
      communityRating: raw.CommunityRating,
      officialRating: raw.OfficialRating,
      runtimeTicks: raw.RunTimeTicks ?? ms?.RunTimeTicks,
      playbackPositionTicks: raw.UserData?.PlaybackPositionTicks ?? 0,
      played: raw.UserData?.Played ?? false,
      playedPercentage: raw.UserData?.PlayedPercentage,
      seriesId: raw.SeriesId,
      seriesName: raw.SeriesName,
      seasonId: raw.SeasonId,
      seasonName: raw.SeasonName,
      parentIndexNumber: raw.ParentIndexNumber,
      indexNumber: raw.IndexNumber,
      posterUrl,
      backdropUrl,
      thumbUrl,
      mediaSourceId: ms?.Id,
      fileSizeBytes: ms?.Size,
      container: ms?.Container,
      originalFileName: raw.Path ? path.basename(raw.Path) : undefined,
      videoCodec: videoStream?.Codec,
      width: videoStream?.Width,
      height: videoStream?.Height,
      streams,
      genres: raw.Genres,
    };
  }
}
