import { contextBridge, ipcRenderer } from 'electron';
import type { MpvHudAction } from '../shared/mpv-hud';
import type { TelemetryCategory } from '../shared/telemetry';
import type {
  AuthSession,
  DownloadEntry,
  PlaybackStoppedEvent,
  PlayerState,
  SyncPlayState,
  UpdateState,
  WatchTogetherApi,
} from '../shared/types';

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_evt: Electron.IpcRendererEvent, payload: T) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.off(channel, listener);
  };
}

const api: WatchTogetherApi = {
  auth: {
    getSession: () => ipcRenderer.invoke('auth:getSession'),
    reconnect: () => ipcRenderer.invoke('auth:reconnect'),
    login: (payload) => ipcRenderer.invoke('auth:login', payload),
    logout: () => ipcRenderer.invoke('auth:logout'),
    onSessionChanged: (cb) => subscribe<AuthSession | null>('auth:session', cb),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    update: (patch) => ipcRenderer.invoke('settings:update', patch),
    pickDownloadDir: () => ipcRenderer.invoke('settings:pickDownloadDir'),
    checkHealth: () => ipcRenderer.invoke('settings:checkHealth'),
  },
  library: {
    getHome: () => ipcRenderer.invoke('library:getHome'),
    getItem: (itemId) => ipcRenderer.invoke('library:getItem', itemId),
    getSeasons: (seriesId) => ipcRenderer.invoke('library:getSeasons', seriesId),
    getEpisodes: (seriesId, seasonId) => ipcRenderer.invoke('library:getEpisodes', seriesId, seasonId),
    search: (query) => ipcRenderer.invoke('library:search', query),
  },
  seerr: {
    getDiscover: () => ipcRenderer.invoke('seerr:getDiscover'),
    search: (query) => ipcRenderer.invoke('seerr:search', query),
    getDetail: (mediaType, id) => ipcRenderer.invoke('seerr:getDetail', mediaType, id),
    createRequest: (payload) => ipcRenderer.invoke('seerr:createRequest', payload),
    getRequests: () => ipcRenderer.invoke('seerr:getRequests'),
  },
  downloads: {
    list: () => ipcRenderer.invoke('downloads:list'),
    getDiskUsage: () => ipcRenderer.invoke('downloads:getDiskUsage'),
    start: (payload) => ipcRenderer.invoke('downloads:start', payload),
    pause: (downloadId) => ipcRenderer.invoke('downloads:pause', downloadId),
    resume: (downloadId) => ipcRenderer.invoke('downloads:resume', downloadId),
    cancel: (downloadId) => ipcRenderer.invoke('downloads:cancel', downloadId),
    deleteLocal: (downloadId) => ipcRenderer.invoke('downloads:deleteLocal', downloadId),
    unlinkLocal: (downloadId) => ipcRenderer.invoke('downloads:unlinkLocal', downloadId),
    linkFile: (payload) => ipcRenderer.invoke('downloads:linkFile', payload),
    scanFolderForMatches: () => ipcRenderer.invoke('downloads:scanFolderForMatches'),
    linkMultiple: (links) => ipcRenderer.invoke('downloads:linkMultiple', links),
    openFolder: (downloadId) => ipcRenderer.invoke('downloads:openFolder', downloadId),
    getWatchedCleanupSummary: () => ipcRenderer.invoke('downloads:getWatchedCleanupSummary'),
    freeUpWatched: () => ipcRenderer.invoke('downloads:freeUpWatched'),
    runSmartDownloadsNow: () => ipcRenderer.invoke('downloads:runSmartDownloadsNow'),
    onUpdated: (cb) => subscribe<DownloadEntry[]>('downloads:updated', cb),
  },
  player: {
    getState: () => ipcRenderer.invoke('player:getState'),
    playSolo: (payload) => ipcRenderer.invoke('player:playSolo', payload),
    togglePause: () => ipcRenderer.invoke('player:togglePause'),
    seek: (positionSec) => ipcRenderer.invoke('player:seek', positionSec),
    setAudioTrack: (trackId) => ipcRenderer.invoke('player:setAudioTrack', trackId),
    setSubTrack: (trackId) => ipcRenderer.invoke('player:setSubTrack', trackId),
    stop: () => ipcRenderer.invoke('player:stop'),
    onStateChanged: (cb) => subscribe<PlayerState>('player:state', cb),
    onPlaybackStopped: (cb) => subscribe<PlaybackStoppedEvent>('player:playbackStopped', cb),
  },
  syncPlay: {
    getState: () => ipcRenderer.invoke('syncPlay:getState'),
    refreshGroups: () => ipcRenderer.invoke('syncPlay:refreshGroups'),
    watchTogether: (payload) => ipcRenderer.invoke('syncPlay:watchTogether', payload),
    joinGroup: (payload) => ipcRenderer.invoke('syncPlay:joinGroup', payload),
    confirmStreamFallback: (itemId) => ipcRenderer.invoke('syncPlay:confirmStreamFallback', itemId),
    confirmLinkedLocal: (itemId) => ipcRenderer.invoke('syncPlay:confirmLinkedLocal', itemId),
    dismissMissingDownloadPrompt: () => ipcRenderer.invoke('syncPlay:dismissMissingDownloadPrompt'),
    leaveGroup: () => ipcRenderer.invoke('syncPlay:leaveGroup'),
    pause: () => ipcRenderer.invoke('syncPlay:pause'),
    unpause: () => ipcRenderer.invoke('syncPlay:unpause'),
    seek: (positionSec) => ipcRenderer.invoke('syncPlay:seek', positionSec),
    onStateChanged: (cb) => subscribe<SyncPlayState>('syncPlay:state', cb),
  },
  updates: {
    getState: () => ipcRenderer.invoke('updates:getState'),
    check: () => ipcRenderer.invoke('updates:check'),
    installNow: () => ipcRenderer.invoke('updates:installNow'),
    openDownload: (url) => ipcRenderer.invoke('updates:openDownload', url),
    onStateChanged: (cb) => subscribe<UpdateState>('updates:state', cb),
  },
  voice: {
    getConfig: () => ipcRenderer.invoke('voice:getConfig'),
    syncHudState: (state) => ipcRenderer.invoke('voice:syncHudState', state),
    pushHudToast: (toast) => ipcRenderer.invoke('voice:pushHudToast', toast),
    pushHudReaction: (reaction) => ipcRenderer.invoke('voice:pushHudReaction', reaction),
    pushHudChat: (chat) => ipcRenderer.invoke('voice:pushHudChat', chat),
    reportPartnerAudio: (sample) => ipcRenderer.invoke('voice:reportPartnerAudio', sample),
    onHudAction: (cb) => subscribe<MpvHudAction>('voice:hudAction', cb),
  },
  tailscale: {
    getStatus: () => ipcRenderer.invoke('tailscale:getStatus'),
    connect: () => ipcRenderer.invoke('tailscale:connect'),
    disconnect: () => ipcRenderer.invoke('tailscale:disconnect'),
    reconnect: () => ipcRenderer.invoke('tailscale:reconnect'),
    openGui: () => ipcRenderer.invoke('tailscale:openGui'),
    openAuthUrl: (url) => ipcRenderer.invoke('tailscale:openAuthUrl', url),
  },
  telemetry: {
    log: (cat: TelemetryCategory, ev: string, data?: Record<string, unknown>) => {
      ipcRenderer.send('telemetry:log', { cat, ev, data });
    },
  },
  platform: process.platform,
};

contextBridge.exposeInMainWorld('watchTogether', api);
