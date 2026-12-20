import type {
  MpvHudAction,
  MpvHudChat,
  MpvHudReaction,
  MpvHudToast,
  MpvHudVoiceState,
} from './mpv-hud';
import type { TelemetryCategory } from './telemetry';
import type { VoiceConnectionConfig } from './voice';

export const TICKS_PER_SECOND = 10_000_000;
export const TICKS_PER_MS = 10_000;

export const DEFAULT_JELLYFIN_URL = 'https://ayushlive-hp-pavilion.tail65e4a4.ts.net:8920';
export const DEFAULT_SEERR_URL = 'https://ayushlive-hp-pavilion.tail65e4a4.ts.net:5055';
export const DEFAULT_TRANSCODER_URL = 'https://ayushlive-hp-pavilion.tail65e4a4.ts.net:8925';

export type QualityProfile = 'original' | '1080p' | '720p' | '540p';

export interface ServerConfig {
  jellyfinUrl: string;
  seerrUrl: string;
  transcoderUrl: string;
}

export interface AuthSession {
  serverUrl: string;
  seerrUrl: string;
  transcoderUrl: string;
  userId: string;
  username: string;
  serverName: string;
  seerrConnected: boolean;
  canDownload: boolean;
  offline?: boolean;
}

export interface AppSettings {
  jellyfinUrl: string;
  seerrUrl: string;
  transcoderUrl: string;
  downloadDir: string;
  defaultQuality: QualityProfile;
  autoJoinGroup: boolean;
  autoStreamOnFastConnection: boolean;
  smartDownloadsEnabled: boolean;
  smartDownloadsKeepNext: number;
  smartDownloadsAutoDeleteDays: number;
  autoConnectTailscale: boolean;
  voiceAutoDuck: boolean;
}

export interface MediaStreamInfo {
  index: number;
  type: 'Video' | 'Audio' | 'Subtitle' | 'EmbeddedImage' | string;
  codec?: string;
  language?: string;
  displayTitle?: string;
  title?: string;
  isDefault?: boolean;
  isExternal?: boolean;
  deliveryUrl?: string;
  isTextSubtitleStream?: boolean;
  isForced?: boolean;
  /** Server-side file path (set for external sidecar subtitles). */
  path?: string;
}

export interface MediaItem {
  id: string;
  name: string;
  type: 'Movie' | 'Series' | 'Season' | 'Episode' | string;
  overview?: string;
  productionYear?: number;
  communityRating?: number;
  officialRating?: string;
  runtimeTicks?: number;
  playbackPositionTicks?: number;
  played?: boolean;
  playedPercentage?: number;
  seriesId?: string;
  seriesName?: string;
  seasonId?: string;
  seasonName?: string;
  parentIndexNumber?: number;
  indexNumber?: number;
  posterUrl?: string;
  backdropUrl?: string;
  thumbUrl?: string;
  mediaSourceId?: string;
  fileSizeBytes?: number;
  container?: string;
  originalFileName?: string;
  videoCodec?: string;
  width?: number;
  height?: number;
  streams?: MediaStreamInfo[];
  genres?: string[];
}

export interface HomeData {
  continueWatching: MediaItem[];
  recentlyAdded: MediaItem[];
  movies: MediaItem[];
  shows: MediaItem[];
}

/**
 * Re-encoded downloads move through: queued → encoding → uploading (Drive) → downloading → completed.
 * Original-quality downloads skip straight from queued to downloading.
 */
export type DownloadStatus =
  | 'queued'
  | 'encoding'
  | 'uploading'
  | 'downloading'
  | 'paused'
  | 'completed'
  | 'error'
  | 'cancelled';

export type DownloadSource = 'drive' | 'server' | 'jellyfin';

export interface DownloadedSubtitle {
  language: string;
  title: string;
  codec: string;
  filePath: string;
  streamIndex?: number;
}

export interface DownloadEntry {
  id: string;
  itemId: string;
  mediaSourceId?: string;
  title: string;
  subtitle?: string;
  itemType: string;
  seriesId?: string;
  seriesName?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  posterUrl?: string;
  runtimeTicks?: number;
  resumePositionTicks?: number;
  resumeDirty?: boolean;
  played?: boolean;
  watchedAt?: number;
  quality: QualityProfile;
  status: DownloadStatus;
  transcodeJobId?: string;
  transcodeProgress?: number;
  transcodeSpeed?: string;
  transcodeEtaSeconds?: number;
  /** Server job is waiting behind another encode. */
  transcodeQueued?: boolean;
  /** Server uploads finished encodes to Google Drive (adds the Upload step). */
  transcodeDriveEnabled?: boolean;
  uploadProgress?: number; // 0..1
  uploadSpeedBytesPerSec?: number;
  uploadEtaSeconds?: number;
  /** Where the file bytes come from during `downloading`. */
  downloadSource?: DownloadSource;
  /** Why we switched from Google Drive to the server (shown in the UI). */
  driveFallbackReason?: string;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  etaSeconds?: number;
  filePath: string;
  partPath: string;
  isLinked?: boolean;
  subtitles: DownloadedSubtitle[];
  error?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export interface WatchedCleanupSummary {
  count: number;
  reclaimableBytes: number;
  entryIds: string[];
}

export interface LocalFileMatchCandidate {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  matchedItem: MediaItem | null;
  confidence: 'high' | 'medium' | 'none';
  alreadyLinked: boolean;
}

export interface DiskUsageSummary {
  downloadDir: string;
  totalFiles: number;
  usedBytes: number;
}

export interface MpvTrack {
  id: number;
  type: 'video' | 'audio' | 'sub';
  title?: string;
  lang?: string;
  codec?: string;
  selected: boolean;
  external?: boolean;
  externalFilename?: string;
  forced?: boolean;
}

export interface PlayerState {
  running: boolean;
  itemId: string | null;
  itemTitle: string | null;
  sourceMode: 'local' | 'stream' | null;
  filePath: string | null;
  paused: boolean;
  positionSec: number;
  durationSec: number;
  speed: number;
  buffering: boolean;
  tracks: MpvTrack[];
  activeAudioId: number | null;
  activeSubId: number | null;
  volume?: number;
  mpvAvailable: boolean;
  mpvPath: string | null;
}

export interface PlaybackStoppedEvent {
  itemId: string;
  seriesId?: string;
  itemType: string;
  positionTicks: number;
  runtimeTicks?: number;
  played: boolean;
  ended: boolean;
  reportedOnline: boolean;
}

export type SyncPlayGroupState = 'Idle' | 'Waiting' | 'Paused' | 'Playing';

export interface SyncPlayGroupInfo {
  groupId: string;
  groupName: string;
  state: SyncPlayGroupState;
  participants: string[];
  lastUpdatedAt: string;
  currentItemId?: string;
  currentItemTitle?: string;
  currentItemType?: string;
  currentSeriesName?: string;
  currentEpisodeCode?: string;
  watchingUser?: string;
}

export interface SyncPlayQueueItem {
  ItemId: string;
  PlaylistItemId: string;
}

export interface ConnectionAdvice {
  measuredMbps: number | null;
  itemBitrateMbps: number | null;
  recommendation: 'stream' | 'download';
  suggestedQuality: QualityProfile;
  reason: string;
}

export interface SyncPlayState {
  connected: boolean;
  reconnecting: boolean;
  inGroup: boolean;
  groupId: string | null;
  groupName: string | null;
  groupState: SyncPlayGroupState;
  participants: string[];
  currentItemId: string | null;
  currentPlaylistItemId: string | null;
  currentItemTitle: string | null;
  serverTimeOffsetMs: number;
  rttMs: number;
  driftSec: number;
  correctionMode: 'none' | 'speed' | 'seek';
  waitingForDownloadItem: MediaItem | null;
  connectionAdvice: ConnectionAdvice | null;
  availableGroups: SyncPlayGroupInfo[];
  lastEventMessage: string | null;
}

export interface SeerrMediaStatus {
  status: number; // 1=unknown, 2=pending, 3=processing, 4=partially_available, 5=available
  downloadStatus?: Array<{
    size: number;
    sizeLeft: number;
    status: string;
    title?: string;
    timeLeft?: string;
    estimatedCompletionTime?: string;
  }>;
  requests?: Array<{
    id: number;
    status: number; // 1=pending, 2=approved, 3=declined
    createdAt: string;
    seasons?: Array<{ seasonNumber: number; status: number }>;
  }>;
  jellyfinMediaId?: string;
}

export interface SeerrItem {
  id: number;
  mediaType: 'movie' | 'tv';
  title: string;
  overview: string;
  releaseDate?: string;
  voteAverage?: number;
  posterUrl?: string;
  backdropUrl?: string;
  mediaInfo?: SeerrMediaStatus;
}

export interface SeerrSeason {
  id: number;
  seasonNumber: number;
  name: string;
  episodeCount: number;
  airDate?: string;
  overview?: string;
  posterUrl?: string;
}

export interface SeerrDetail extends SeerrItem {
  tagline?: string;
  runtime?: number;
  numberOfSeasons?: number;
  seasons?: SeerrSeason[];
  genres?: string[];
}

export interface SeerrRequestEntry {
  id: number;
  status: number;
  createdAt: string;
  type: 'movie' | 'tv';
  mediaId: number;
  tmdbId: number;
  title: string;
  posterUrl?: string;
  mediaStatus: number;
  requestedBy?: string;
  seasons?: number[];
  downloadProgress?: number;
  downloadTimeLeft?: string;
}

export interface UpdateState {
  status: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error';
  version?: string;
  progress?: number;
  message?: string;
  downloadUrl?: string;
}

export interface TranscoderHealth {
  ok: boolean;
  nvenc: boolean;
  driveEnabled?: boolean;
  cacheBytes: number;
  maxCacheBytes: number;
  activeJobs: number;
  error?: string;
}

export type TailscaleConnectionState =
  | 'running'
  | 'stopped'
  | 'needs_login'
  | 'starting'
  | 'unknown';

export interface TailscaleStatus {
  installed: boolean;
  state: TailscaleConnectionState;
  authUrl?: string;
  selfName?: string;
  permissionDenied?: boolean;
  error?: string;
}

export interface TailscaleActionResult {
  ok: boolean;
  needsLogin?: boolean;
  authUrl?: string;
  permissionDenied?: boolean;
  error?: string;
  status?: TailscaleStatus;
}

export interface WatchTogetherApi {
  auth: {
    getSession: () => Promise<AuthSession | null>;
    reconnect: () => Promise<AuthSession | null>;
    login: (payload: {
      jellyfinUrl: string;
      seerrUrl: string;
      transcoderUrl: string;
      username: string;
      password: string;
    }) => Promise<AuthSession>;
    logout: () => Promise<void>;
    onSessionChanged: (cb: (session: AuthSession | null) => void) => () => void;
  };
  settings: {
    get: () => Promise<AppSettings>;
    update: (patch: Partial<AppSettings>) => Promise<AppSettings>;
    pickDownloadDir: () => Promise<string | null>;
    checkHealth: () => Promise<{
      jellyfin: boolean;
      seerr: boolean;
      transcoder: TranscoderHealth;
      mpv: { available: boolean; path: string | null };
    }>;
  };
  library: {
    getHome: () => Promise<HomeData>;
    getItem: (itemId: string) => Promise<MediaItem>;
    getSeasons: (seriesId: string) => Promise<MediaItem[]>;
    getEpisodes: (seriesId: string, seasonId?: string) => Promise<MediaItem[]>;
    search: (query: string) => Promise<MediaItem[]>;
  };
  seerr: {
    getDiscover: () => Promise<{
      trending: SeerrItem[];
      popularMovies: SeerrItem[];
      popularTv: SeerrItem[];
    }>;
    search: (query: string) => Promise<SeerrItem[]>;
    getDetail: (mediaType: 'movie' | 'tv', id: number) => Promise<SeerrDetail>;
    createRequest: (payload: {
      mediaType: 'movie' | 'tv';
      mediaId: number;
      seasons?: number[] | 'all';
    }) => Promise<{ ok: boolean }>;
    getRequests: () => Promise<SeerrRequestEntry[]>;
  };
  downloads: {
    list: () => Promise<DownloadEntry[]>;
    getDiskUsage: () => Promise<DiskUsageSummary>;
    start: (payload: { itemId: string; quality: QualityProfile }) => Promise<DownloadEntry>;
    pause: (downloadId: string) => Promise<void>;
    resume: (downloadId: string) => Promise<void>;
    cancel: (downloadId: string) => Promise<void>;
    deleteLocal: (downloadId: string) => Promise<void>;
    unlinkLocal: (downloadId: string) => Promise<void>;
    linkFile: (payload: { itemId: string; filePath?: string }) => Promise<DownloadEntry | null>;
    scanFolderForMatches: () => Promise<{
      folderPath: string;
      candidates: LocalFileMatchCandidate[];
    } | null>;
    linkMultiple: (
      links: Array<{ itemId: string; filePath: string }>,
    ) => Promise<DownloadEntry[]>;
    openFolder: (downloadId?: string) => Promise<void>;
    getWatchedCleanupSummary: () => Promise<WatchedCleanupSummary>;
    freeUpWatched: () => Promise<{ deletedCount: number; freedBytes: number }>;
    runSmartDownloadsNow: () => Promise<{
      queuedCount: number;
      deletedCount: number;
      freedBytes: number;
    }>;
    onUpdated: (cb: (entries: DownloadEntry[]) => void) => () => void;
  };
  player: {
    getState: () => Promise<PlayerState>;
    playSolo: (payload: { itemId: string; allowStreamFallback?: boolean }) => Promise<void>;
    togglePause: () => Promise<void>;
    seek: (positionSec: number) => Promise<void>;
    setAudioTrack: (trackId: number) => Promise<void>;
    setSubTrack: (trackId: number | 'no') => Promise<void>;
    stop: () => Promise<void>;
    onStateChanged: (cb: (state: PlayerState) => void) => () => void;
    onPlaybackStopped: (cb: (event: PlaybackStoppedEvent) => void) => () => void;
  };
  syncPlay: {
    getState: () => Promise<SyncPlayState>;
    refreshGroups: () => Promise<SyncPlayGroupInfo[]>;
    watchTogether: (payload: {
      itemId: string;
      allowStreamFallback?: boolean;
      groupId?: string;
    }) => Promise<SyncPlayState>;
    joinGroup: (payload: {
      groupId: string;
      allowStreamFallback?: boolean;
    }) => Promise<SyncPlayState>;
    confirmStreamFallback: (itemId: string) => Promise<void>;
    confirmLinkedLocal: (itemId: string) => Promise<void>;
    dismissMissingDownloadPrompt: () => Promise<void>;
    leaveGroup: () => Promise<void>;
    pause: () => Promise<void>;
    unpause: () => Promise<void>;
    seek: (positionSec: number) => Promise<void>;
    onStateChanged: (cb: (state: SyncPlayState) => void) => () => void;
  };
  updates: {
    getState: () => Promise<UpdateState>;
    check: () => Promise<UpdateState>;
    installNow: () => Promise<void>;
    openDownload: (url?: string) => Promise<void>;
    onStateChanged: (cb: (state: UpdateState) => void) => () => void;
  };
  voice: {
    getConfig: () => Promise<VoiceConnectionConfig>;
    syncHudState: (state: MpvHudVoiceState) => Promise<void>;
    pushHudToast: (toast: MpvHudToast) => Promise<void>;
    pushHudReaction: (reaction: MpvHudReaction) => Promise<void>;
    pushHudChat: (chat: MpvHudChat) => Promise<void>;
    reportPartnerAudio: (sample: { rms: number; speaking: boolean }) => Promise<void>;
    onHudAction: (cb: (action: MpvHudAction) => void) => () => void;
  };
  tailscale: {
    getStatus: () => Promise<TailscaleStatus>;
    connect: () => Promise<TailscaleActionResult>;
    disconnect: () => Promise<TailscaleActionResult>;
    reconnect: () => Promise<TailscaleActionResult>;
    openGui: () => Promise<{ ok: boolean; error?: string }>;
    openAuthUrl: (url: string) => Promise<{ ok: boolean; error?: string }>;
  };
  telemetry: {
    log: (cat: TelemetryCategory, ev: string, data?: Record<string, unknown>) => void;
  };
  platform: string;
}
