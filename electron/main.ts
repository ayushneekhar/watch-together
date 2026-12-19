import { app, BrowserWindow, dialog, ipcMain, powerMonitor, safeStorage, session, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isJellyfinAuthError, resolveStartupSession } from '../shared/offline-mode';
import type {
  MpvHudAction,
  MpvHudReaction,
  MpvHudToast,
  MpvHudVoiceState,
} from '../shared/mpv-hud';
import { isValidTelemetryCategory } from '../shared/telemetry';
import { normalizeVoiceDeviceName, type VoiceConnectionConfig } from '../shared/voice';
import type {
  AppSettings,
  AuthSession,
  DownloadEntry,
  PlaybackStoppedEvent,
  PlayerState,
  QualityProfile,
  SyncPlayState,
  UpdateState,
} from '../shared/types';
import { DownloadManager } from './downloader';
import { JellyfinClient } from './jellyfin';
import { MpvController } from './mpv';
import { SeerrClient } from './seerr';
import { AppStorage } from './storage';
import { SyncPlayManager } from './syncplay';
import { isAllowedTailscaleAuthUrl, TailscaleService } from './tailscale';
import { PcHealthMonitor, TelemetryLogger } from './telemetry';
import { VoiceCompanionController } from './voice-companion';

let mainWindow: BrowserWindow | null = null;
let storage: AppStorage;
let jellyfin: JellyfinClient;
let seerr: SeerrClient;
let downloads: DownloadManager;
let mpv: MpvController;
let syncPlay: SyncPlayManager;
let tailscale: TailscaleService;
let voiceCompanion: VoiceCompanionController;
let telemetry: TelemetryLogger;
let pcHealth: PcHealthMonitor;

let currentSession: AuthSession | null = null;
let updateState: UpdateState = { status: 'idle' };
let offlineReconnectTimer: NodeJS.Timeout | null = null;
let smartDownloadsTimer: NodeJS.Timeout | null = null;
let reconnectingSession = false;

function stopOfflineReconnectTimer(): void {
  if (offlineReconnectTimer) {
    clearInterval(offlineReconnectTimer);
    offlineReconnectTimer = null;
  }
}

function stopSmartDownloadsTimer(): void {
  if (smartDownloadsTimer) {
    clearInterval(smartDownloadsTimer);
    smartDownloadsTimer = null;
  }
}

function startSmartDownloadsLoop(): void {
  stopSmartDownloadsTimer();
  // Run once shortly after coming online (syncs watched flags + runs Smart Downloads if enabled)
  setTimeout(() => {
    if (currentSession && !currentSession.offline) {
      void downloads.runSmartDownloadsPass().catch(() => {});
    }
  }, 5_000);

  smartDownloadsTimer = setInterval(() => {
    if (currentSession && !currentSession.offline) {
      void downloads.runSmartDownloadsPass().catch(() => {});
    }
  }, 30 * 60_000);
}

function startOnlineServices(): void {
  stopOfflineReconnectTimer();
  syncPlay.start();
  downloads.resumePendingOnStartup();
  void downloads.syncDirtyProgress().catch(() => {});
  startSmartDownloadsLoop();
}

function startOfflineReconnectTimer(): void {
  if (offlineReconnectTimer) return;
  offlineReconnectTimer = setInterval(() => {
    if (!currentSession?.offline) {
      stopOfflineReconnectTimer();
      return;
    }
    void reconnectSession().catch(() => {});
  }, 15_000);
}

function setCurrentSession(next: AuthSession | null, notifyRenderer = false): void {
  currentSession = next;
  telemetry?.setUser(next?.username ?? null);
  if (notifyRenderer) {
    sendToRenderer('auth:session', next);
  }
}

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function setUpdateState(next: UpdateState): void {
  updateState = next;
  sendToRenderer('updates:state', updateState);
}

function isNewerVersion(latest: string, current: string): boolean {
  const a = latest.replace(/^v/i, '').split('.').map((n) => Number(n) || 0);
  const b = current.replace(/^v/i, '').split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

async function checkMacGitHubUpdate(): Promise<UpdateState> {
  setUpdateState({ status: 'checking' });
  try {
    const res = await fetch(
      'https://api.github.com/repos/ayushneekhar/watch-together/releases/latest',
      {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Watch-Together' },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status}`);
    }
    const rel = (await res.json()) as {
      tag_name?: string;
      html_url?: string;
      assets?: Array<{ name: string; browser_download_url: string }>;
    };
    const latestVer = (rel.tag_name || '').replace(/^v/i, '');
    const currentVer = app.getVersion();
    if (!latestVer || !isNewerVersion(latestVer, currentVer)) {
      setUpdateState({
        status: 'not-available',
        version: currentVer,
        message: `Up to date (v${currentVer})`,
      });
      return updateState;
    }

    const archSuffix = process.arch === 'arm64' ? 'arm64.dmg' : 'x64.dmg';
    const dmgAsset = (rel.assets || []).find((a) => a.name.endsWith(archSuffix));
    setUpdateState({
      status: 'available',
      version: latestVer,
      downloadUrl: dmgAsset?.browser_download_url || rel.html_url,
      message: `Update v${latestVer} is available — download the new .dmg to update.`,
    });
    return updateState;
  } catch (err) {
    setUpdateState({
      status: 'error',
      message: err instanceof Error ? err.message : 'Update check failed',
    });
    return updateState;
  }
}

function setupAutoUpdater(): void {
  if (process.platform === 'darwin') {
    // Unsigned macOS builds cannot use Squirrel in-place replacement; check GitHub Releases cleanly
    if (app.isPackaged) {
      setTimeout(() => {
        void checkMacGitHubUpdate().catch(() => {});
      }, 6000);
    }
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    setUpdateState({ status: 'checking' });
  });
  autoUpdater.on('update-available', (info) => {
    setUpdateState({ status: 'available', version: info.version });
  });
  autoUpdater.on('update-not-available', (info) => {
    setUpdateState({ status: 'not-available', version: info.version });
  });
  autoUpdater.on('download-progress', (p) => {
    setUpdateState({ status: 'downloading', progress: Math.round(p.percent) });
  });
  autoUpdater.on('update-downloaded', (info) => {
    setUpdateState({ status: 'downloaded', version: info.version, progress: 100 });
  });
  autoUpdater.on('error', (err) => {
    setUpdateState({ status: 'error', message: err?.message || 'Update check failed' });
  });

  if (app.isPackaged) {
    setTimeout(() => {
      void autoUpdater.checkForUpdates().catch(() => {});
    }, 6000);
  }
}

async function restoreSession(): Promise<AuthSession | null> {
  const settings = storage.getSettings();
  const secrets = storage.getSecrets();

  // Ephemeral test token override for automated headless E2E verification
  if (process.env.WT_TEST_TOKEN && process.env.WT_TEST_SERVER_URL) {
    jellyfin.configure({
      serverUrl: process.env.WT_TEST_SERVER_URL,
      deviceId: secrets.deviceId,
      accessToken: process.env.WT_TEST_TOKEN,
    });
    const me = await jellyfin.getMe();
    seerr.configure({ baseUrl: settings.seerrUrl });
    currentSession = {
      serverUrl: process.env.WT_TEST_SERVER_URL,
      seerrUrl: settings.seerrUrl,
      transcoderUrl: settings.transcoderUrl,
      userId: me.userId,
      username: me.username,
      serverName: me.serverName,
      seerrConnected: false,
      canDownload: me.canDownload,
    };
    telemetry?.setUser(me.username);
    syncPlay.start();
    downloads.resumePendingOnStartup();
    return currentSession;
  }

  const completedLocalCount = downloads.countCompletedLocalFiles();

  if (!secrets.jellyfinToken) {
    const fallback = resolveStartupSession({
      secrets,
      settings,
      completedLocalCount,
      meResult: { ok: false, isAuthError: false },
    });
    setCurrentSession(fallback, false);
    if (fallback?.offline) {
      startOfflineReconnectTimer();
    }
    return fallback;
  }

  jellyfin.configure({
    serverUrl: settings.jellyfinUrl,
    deviceId: secrets.deviceId,
    accessToken: secrets.jellyfinToken,
    userId: secrets.userId,
  });
  seerr.configure({
    baseUrl: settings.seerrUrl,
    sessionCookie: secrets.seerrCookie,
  });

  try {
    const me = await jellyfin.getMe();
    const seerrOk = await seerr.checkSession();
    const online = resolveStartupSession({
      secrets,
      settings,
      completedLocalCount,
      meResult: { ok: true, me, seerrConnected: seerrOk },
    });
    setCurrentSession(online, false);
    if (online) {
      // Keep cached user/server identity fresh for future offline boots
      if (secrets.username !== me.username || secrets.serverName !== me.serverName) {
        storage.saveSecrets({
          ...secrets,
          userId: me.userId,
          username: me.username,
          serverName: me.serverName,
        });
      }
      startOnlineServices();
    }
    return online;
  } catch (err) {
    const fallback = resolveStartupSession({
      secrets,
      settings,
      completedLocalCount,
      meResult: { ok: false, isAuthError: isJellyfinAuthError(err) },
    });
    setCurrentSession(fallback, false);
    if (fallback?.offline) {
      startOfflineReconnectTimer();
    }
    return fallback;
  }
}

async function reconnectSession(): Promise<AuthSession | null> {
  if (reconnectingSession) return currentSession;
  reconnectingSession = true;
  const wasOffline = Boolean(currentSession?.offline);
  try {
    const next = await restoreSession();
    if (!next && wasOffline) {
      // Token explicitly rejected (401/403) once server became reachable
      setCurrentSession(null, true);
      stopOfflineReconnectTimer();
      return null;
    }
    if (next && !next.offline && wasOffline) {
      setCurrentSession(next, true);
    }
    return next;
  } finally {
    reconnectingSession = false;
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle('auth:getSession', async () => {
    if (currentSession) return currentSession;
    return restoreSession();
  });

  ipcMain.handle('auth:reconnect', async () => reconnectSession());

  ipcMain.handle(
    'auth:login',
    async (
      _evt,
      payload: {
        jellyfinUrl: string;
        seerrUrl: string;
        transcoderUrl: string;
        username: string;
        password: string;
      },
    ) => {
      const updatedSettings = storage.updateSettings({
        jellyfinUrl: payload.jellyfinUrl,
        seerrUrl: payload.seerrUrl,
        transcoderUrl: payload.transcoderUrl,
      });
      const secrets = storage.getSecrets();

      jellyfin.configure({
        serverUrl: updatedSettings.jellyfinUrl,
        deviceId: secrets.deviceId,
      });
      const jfAuth = await jellyfin.authenticateByName(payload.username.trim(), payload.password);

      seerr.configure({ baseUrl: updatedSettings.seerrUrl });
      let seerrConnected = false;
      let seerrCookie: string | undefined;
      try {
        const seerrRes = await seerr.loginWithJellyfin(payload.username.trim(), payload.password);
        seerrConnected = seerrRes.ok;
        seerrCookie = seerrRes.cookie;
      } catch {
        seerrConnected = false;
      }

      // Persist tokens/cookies ONLY (encrypted via safeStorage); never store password
      storage.saveSecrets({
        deviceId: secrets.deviceId,
        jellyfinToken: jfAuth.accessToken,
        userId: jfAuth.userId,
        username: jfAuth.username,
        serverName: jfAuth.serverName,
        seerrCookie,
      });

      currentSession = {
        serverUrl: updatedSettings.jellyfinUrl,
        seerrUrl: updatedSettings.seerrUrl,
        transcoderUrl: updatedSettings.transcoderUrl,
        userId: jfAuth.userId,
        username: jfAuth.username,
        serverName: jfAuth.serverName,
        seerrConnected,
        canDownload: jfAuth.canDownload,
        offline: false,
      };
      telemetry?.setUser(jfAuth.username);
      telemetry?.log('ui', 'ui.login', { serverName: jfAuth.serverName, seerrConnected });

      startOnlineServices();
      void telemetry?.notifyOnline().catch(() => {});
      return currentSession;
    },
  );

  ipcMain.handle('auth:logout', async () => {
    telemetry?.log('ui', 'ui.logout');
    await telemetry?.flush({ force: true, timeoutMs: 1500 }).catch(() => {});
    stopOfflineReconnectTimer();
    stopSmartDownloadsTimer();
    await syncPlay.stop();
    storage.clearAuthSecrets();
    setCurrentSession(null, false);
  });

  ipcMain.handle('settings:get', () => storage.getSettings());
  ipcMain.handle('settings:update', (_evt, patch: Partial<AppSettings>) => {
    const next = storage.updateSettings(patch);
    if (patch.seerrUrl) {
      seerr.configure({ baseUrl: next.seerrUrl, sessionCookie: seerr.getSessionCookie() });
    }
    if (patch.voiceAutoDuck !== undefined) {
      voiceCompanion.setAutoDuckEnabled(next.voiceAutoDuck);
    }
    if (
      currentSession &&
      !currentSession.offline &&
      next.smartDownloadsEnabled &&
      (patch.smartDownloadsEnabled !== undefined ||
        patch.smartDownloadsKeepNext !== undefined ||
        patch.smartDownloadsAutoDeleteDays !== undefined)
    ) {
      void downloads.runSmartDownloadsPass().catch(() => {});
    }
    return next;
  });
  ipcMain.handle('settings:pickDownloadDir', async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: storage.getSettings().downloadDir,
    });
    if (res.canceled || !res.filePaths[0]) return null;
    storage.updateSettings({ downloadDir: res.filePaths[0] });
    return res.filePaths[0];
  });
  ipcMain.handle('settings:checkHealth', async () => {
    const [jfOk, seerrOk, transcoder] = await Promise.all([
      jellyfin
        .getPublicInfo()
        .then(() => true)
        .catch(() => false),
      seerr.checkSession(),
      downloads.checkTranscoderHealth(),
    ]);
    return {
      jellyfin: jfOk,
      seerr: seerrOk,
      transcoder,
      mpv: mpv.refreshBinary(),
    };
  });

  // Library
  ipcMain.handle('library:getHome', () => jellyfin.getHomeData());
  ipcMain.handle('library:getItem', (_evt, itemId: string) => jellyfin.getItem(itemId));
  ipcMain.handle('library:getSeasons', (_evt, seriesId: string) => jellyfin.getSeasons(seriesId));
  ipcMain.handle('library:getEpisodes', (_evt, seriesId: string, seasonId?: string) =>
    jellyfin.getEpisodes(seriesId, seasonId),
  );
  ipcMain.handle('library:search', (_evt, query: string) => jellyfin.searchItems(query));

  // Seerr
  ipcMain.handle('seerr:getDiscover', () => seerr.getDiscover());
  ipcMain.handle('seerr:search', (_evt, query: string) => seerr.search(query));
  ipcMain.handle('seerr:getDetail', (_evt, mediaType: 'movie' | 'tv', id: number) =>
    seerr.getDetail(mediaType, id),
  );
  ipcMain.handle(
    'seerr:createRequest',
    (_evt, payload: { mediaType: 'movie' | 'tv'; mediaId: number; seasons?: number[] | 'all' }) =>
      seerr.createRequest(payload),
  );
  ipcMain.handle('seerr:getRequests', () => seerr.getRequests());

  // Downloads
  ipcMain.handle('downloads:list', () => downloads.list());
  ipcMain.handle('downloads:getDiskUsage', () => downloads.getDiskUsage());
  ipcMain.handle(
    'downloads:start',
    (_evt, payload: { itemId: string; quality: QualityProfile }) =>
      downloads.startDownload(payload.itemId, payload.quality),
  );
  ipcMain.handle('downloads:pause', (_evt, downloadId: string) => downloads.pause(downloadId));
  ipcMain.handle('downloads:resume', (_evt, downloadId: string) => downloads.resume(downloadId));
  ipcMain.handle('downloads:cancel', (_evt, downloadId: string) => downloads.cancel(downloadId));
  ipcMain.handle('downloads:deleteLocal', (_evt, downloadId: string) =>
    downloads.deleteLocal(downloadId),
  );
  ipcMain.handle('downloads:unlinkLocal', (_evt, downloadId: string) =>
    downloads.unlink(downloadId),
  );
  ipcMain.handle(
    'downloads:linkFile',
    async (_evt, payload: { itemId: string; filePath?: string }) => {
      let chosenPath = payload.filePath;
      if (!chosenPath) {
        if (!mainWindow) return null;
        const res = await dialog.showOpenDialog(mainWindow, {
          title: 'Select Already-Downloaded Video File',
          properties: ['openFile'],
          filters: [
            {
              name: 'Video Files',
              extensions: ['mkv', 'mp4', 'm4v', 'avi', 'mov', 'webm', 'ts', 'wmv'],
            },
            { name: 'All Files', extensions: ['*'] },
          ],
        });
        if (res.canceled || !res.filePaths[0]) return null;
        chosenPath = res.filePaths[0];
      }
      return downloads.linkExistingFile(payload.itemId, chosenPath);
    },
  );
  ipcMain.handle('downloads:scanFolderForMatches', async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose Folder With Existing Downloads',
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const folderPath = res.filePaths[0];
    const candidates = await downloads.scanFolderForMatches(folderPath);
    return { folderPath, candidates };
  });
  ipcMain.handle(
    'downloads:linkMultiple',
    (_evt, links: Array<{ itemId: string; filePath: string }>) =>
      downloads.linkMultipleFiles(links),
  );
  ipcMain.handle('downloads:openFolder', async (_evt, downloadId?: string) => {
    if (downloadId) {
      const entry = downloads.list().find((e) => e.id === downloadId);
      if (entry?.filePath && fs.existsSync(entry.filePath)) {
        shell.showItemInFolder(entry.filePath);
        return;
      }
    }
    const dir = storage.getSettings().downloadDir;
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
  });
  ipcMain.handle('downloads:getWatchedCleanupSummary', () => downloads.getWatchedCleanupSummary());
  ipcMain.handle('downloads:freeUpWatched', () => downloads.freeUpWatched());
  ipcMain.handle('downloads:runSmartDownloadsNow', () => downloads.runSmartDownloadsPass());

  // Player
  ipcMain.handle('player:getState', () => mpv.getState());
  ipcMain.handle(
    'player:playSolo',
    (_evt, payload: { itemId: string; allowStreamFallback?: boolean }) => {
      telemetry?.log('ui', 'ui.play_solo', {
        itemId: payload.itemId,
        allowStreamFallback: Boolean(payload.allowStreamFallback),
      });
      return syncPlay.playSolo(payload.itemId, payload.allowStreamFallback);
    },
  );
  ipcMain.handle('player:togglePause', async () => {
    const p = mpv.getState();
    const inGroup = syncPlay.getState().inGroup;
    telemetry?.log('ui', 'ui.toggle_pause', {
      wasPaused: p.paused,
      inGroup,
      posSec: Math.round(p.positionSec * 10) / 10,
    });
    if (inGroup) {
      if (p.paused) await syncPlay.unpause();
      else await syncPlay.pause();
    } else {
      await mpv.setPause(!p.paused, false);
    }
  });
  ipcMain.handle('player:seek', (_evt, positionSec: number) => {
    telemetry?.log('ui', 'ui.seek', { targetSec: Math.round(positionSec * 10) / 10 });
    return syncPlay.seek(positionSec);
  });
  ipcMain.handle('player:setAudioTrack', (_evt, trackId: number) => mpv.setAudioTrack(trackId));
  ipcMain.handle('player:setSubTrack', (_evt, trackId: number | 'no') =>
    syncPlay.setSubtitleTrack(trackId),
  );
  ipcMain.handle('player:stop', () => {
    const p = mpv.getState();
    telemetry?.log('ui', 'ui.stop_player', {
      itemId: p.itemId,
      inGroup: syncPlay.getState().inGroup,
      posSec: Math.round(p.positionSec * 10) / 10,
    });
    return syncPlay.stopPlayer();
  });

  // SyncPlay
  ipcMain.handle('syncPlay:getState', () => syncPlay.getState());
  ipcMain.handle('syncPlay:refreshGroups', () => syncPlay.refreshGroups());
  ipcMain.handle(
    'syncPlay:watchTogether',
    (_evt, payload: { itemId: string; allowStreamFallback?: boolean; groupId?: string }) => {
      telemetry?.log('ui', 'ui.syncplay_watch_together', {
        itemId: payload.itemId,
        groupId: payload.groupId,
        allowStreamFallback: Boolean(payload.allowStreamFallback),
      });
      return syncPlay.watchTogether(payload);
    },
  );
  ipcMain.handle(
    'syncPlay:joinGroup',
    (_evt, payload: { groupId: string; allowStreamFallback?: boolean }) => {
      telemetry?.log('ui', 'ui.syncplay_join', {
        groupId: payload.groupId,
        allowStreamFallback: Boolean(payload.allowStreamFallback),
      });
      return syncPlay.joinGroup(payload.groupId, payload.allowStreamFallback);
    },
  );
  ipcMain.handle('syncPlay:confirmStreamFallback', (_evt, itemId: string) => {
    telemetry?.log('ui', 'ui.syncplay_confirm_stream', { itemId });
    return syncPlay.confirmStreamFallback(itemId);
  });
  ipcMain.handle('syncPlay:confirmLinkedLocal', (_evt, itemId: string) => {
    telemetry?.log('ui', 'ui.syncplay_confirm_local', { itemId });
    return syncPlay.confirmLinkedLocal(itemId);
  });
  ipcMain.handle('syncPlay:dismissMissingDownloadPrompt', () => {
    telemetry?.log('ui', 'ui.syncplay_dismiss_missing_dl');
    return syncPlay.dismissMissingDownloadPrompt();
  });
  ipcMain.handle('syncPlay:leaveGroup', () => {
    telemetry?.log('ui', 'ui.syncplay_leave', { groupId: syncPlay.getState().groupId });
    return syncPlay.leaveGroup();
  });
  ipcMain.handle('syncPlay:pause', () => {
    telemetry?.log('ui', 'ui.syncplay_pause');
    return syncPlay.pause();
  });
  ipcMain.handle('syncPlay:unpause', () => {
    telemetry?.log('ui', 'ui.syncplay_unpause');
    return syncPlay.unpause();
  });
  ipcMain.handle('syncPlay:seek', (_evt, positionSec: number) => {
    telemetry?.log('ui', 'ui.syncplay_seek', { targetSec: Math.round(positionSec * 10) / 10 });
    return syncPlay.seek(positionSec);
  });

  // Auto-updater
  ipcMain.handle('updates:getState', () => updateState);
  ipcMain.handle('updates:check', async () => {
    if (process.platform === 'darwin') {
      return checkMacGitHubUpdate();
    }
    if (!app.isPackaged) {
      setUpdateState({
        status: 'not-available',
        version: app.getVersion(),
        message: 'Running development build',
      });
      return updateState;
    }
    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      setUpdateState({
        status: 'error',
        message: err instanceof Error ? err.message : 'Update check failed',
      });
    }
    return updateState;
  });
  ipcMain.handle('updates:installNow', () => {
    autoUpdater.quitAndInstall();
  });
  ipcMain.handle('updates:openDownload', async (_evt, url?: string) => {
    const target =
      url || updateState.downloadUrl || 'https://github.com/ayushneekhar/watch-together/releases/latest';
    if (target.startsWith('https://')) {
      await shell.openExternal(target);
    }
  });

  // Voice Chat & In-MPV Companion HUD / Auto-Ducking
  ipcMain.handle('voice:getConfig', (): VoiceConnectionConfig => {
    const settings = storage.getSettings();
    const secrets = storage.getSecrets();
    const token = process.env.WT_TEST_TOKEN || secrets.jellyfinToken || null;
    const hostLabel = os.hostname().replace(/\.local$/i, '').trim();
    const deviceName = normalizeVoiceDeviceName(
      hostLabel ? `Watch Together (${hostLabel})` : 'Watch Together',
    );
    return {
      transcoderUrl: settings.transcoderUrl,
      jellyfinToken: token,
      deviceName,
    };
  });
  ipcMain.handle('voice:syncHudState', (_evt, state: MpvHudVoiceState) => {
    voiceCompanion.syncHudState(state);
  });
  ipcMain.handle('voice:pushHudToast', (_evt, toast: MpvHudToast) => {
    voiceCompanion.pushHudToast(toast);
  });
  ipcMain.handle('voice:pushHudReaction', (_evt, reaction: MpvHudReaction) => {
    voiceCompanion.pushHudReaction(reaction);
  });
  ipcMain.handle(
    'voice:reportPartnerAudio',
    (_evt, sample: { rms: number; speaking: boolean }) => {
      voiceCompanion.reportPartnerAudio(sample);
    },
  );

  // Tailscale
  ipcMain.handle('tailscale:getStatus', () => tailscale.getStatus());
  ipcMain.handle('tailscale:connect', () => tailscale.connect());
  ipcMain.handle('tailscale:disconnect', () => tailscale.disconnect());
  ipcMain.handle('tailscale:reconnect', () => tailscale.reconnect());
  ipcMain.handle('tailscale:openGui', () => tailscale.openGui());
  ipcMain.handle('tailscale:openAuthUrl', async (_evt, url: string) => {
    if (typeof url !== 'string' || !isAllowedTailscaleAuthUrl(url)) {
      return { ok: false, error: 'Blocked invalid Tailscale sign-in URL.' };
    }
    await shell.openExternal(url);
    return { ok: true };
  });

  // Diagnostic telemetry from renderer (fire-and-forget)
  ipcMain.on(
    'telemetry:log',
    (
      _evt,
      payload: { cat?: unknown; ev?: unknown; data?: Record<string, unknown> } | undefined,
    ) => {
      if (!payload || !isValidTelemetryCategory(payload.cat) || typeof payload.ev !== 'string') {
        return;
      }
      telemetry?.log(payload.cat, payload.ev, payload.data);
      if (payload.cat === 'net' && payload.ev === 'os.online') {
        void telemetry?.notifyOnline().catch(() => {});
      }
    },
  );
}

function createWindow(): void {
  const iconPath = path.join(__dirname, '..', '..', 'build', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#000000',
    show: process.env.WT_HEADLESS !== '1',
    title: 'Watch Together',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 16, y: 14 } } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    const indexHtml = path.join(__dirname, '..', '..', 'dist', 'index.html');
    void mainWindow.loadFile(indexHtml);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

const gotLock = process.env.WT_ALLOW_MULTI_INSTANCE === '1' ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(() => {
    const userDataDir = process.env.WT_USER_DATA_DIR || app.getPath('userData');
    storage = new AppStorage(userDataDir, safeStorage);
    const cachedSecrets = storage.getSecrets();
    telemetry = new TelemetryLogger({
      logsDir: path.join(userDataDir, 'logs'),
      appVersion: app.getVersion(),
      user: cachedSecrets.username || 'anonymous',
      getUploadConfig: () => {
        const settings = storage.getSettings();
        const secrets = storage.getSecrets();
        const token = process.env.WT_TEST_TOKEN || secrets.jellyfinToken || null;
        if (!settings.transcoderUrl || !token) return null;
        return { transcoderUrl: settings.transcoderUrl, token };
      },
    });
    telemetry.log('ui', 'app.start', {
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
    });

    jellyfin = new JellyfinClient();
    jellyfin.setTelemetry(telemetry);
    seerr = new SeerrClient();
    downloads = new DownloadManager(storage, jellyfin);
    downloads.setTelemetry(telemetry);
    mpv = new MpvController(process.resourcesPath);
    mpv.setTelemetry(telemetry);
    pcHealth = new PcHealthMonitor(telemetry, () => mpv.getHealthSnapshot(), 15_000);
    voiceCompanion = new VoiceCompanionController(mpv, {
      autoDuckEnabled: storage.getSettings().voiceAutoDuck,
    });
    syncPlay = new SyncPlayManager(jellyfin, mpv, downloads, storage);
    syncPlay.setTelemetry(telemetry);
    tailscale = new TailscaleService();

    jellyfin.on('ws-state', (connected: boolean) => {
      if (connected) {
        void telemetry.notifyOnline().catch(() => {});
      }
    });

    powerMonitor.on('suspend', () => {
      telemetry.log('net', 'power.suspend');
    });
    powerMonitor.on('resume', () => {
      telemetry.log('net', 'power.resume');
      void telemetry.notifyOnline().catch(() => {});
    });
    powerMonitor.on('lock-screen', () => {
      telemetry.log('net', 'power.lock');
    });
    powerMonitor.on('unlock-screen', () => {
      telemetry.log('net', 'power.unlock');
      void telemetry.notifyOnline().catch(() => {});
    });

    downloads.on('updated', (entries: DownloadEntry[]) => {
      sendToRenderer('downloads:updated', entries);
    });
    mpv.on('state', (state: PlayerState) => {
      if (state.running) {
        pcHealth.start();
      } else {
        pcHealth.stop();
      }
      sendToRenderer('player:state', state);
    });
    mpv.on('exit', () => {
      pcHealth.stop();
    });
    syncPlay.on('state', (state: SyncPlayState) => {
      sendToRenderer('syncPlay:state', state);
    });
    syncPlay.on('playback-stopped', (event: PlaybackStoppedEvent) => {
      sendToRenderer('player:playbackStopped', event);
      if (
        event.ended &&
        process.env.WT_HEADLESS !== '1' &&
        mainWindow &&
        !mainWindow.isDestroyed()
      ) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    });
    voiceCompanion.on('hotkey-action', (action: MpvHudAction) => {
      sendToRenderer('voice:hudAction', action);
    });

    registerIpcHandlers();
    setupAutoUpdater();

    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      if (permission === 'media' || permission === 'mediaKeySystem') {
        callback(true);
        return;
      }
      callback(false);
    });
    session.defaultSession.setPermissionCheckHandler((_webContents, permission) => {
      return permission === 'media';
    });

    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  let quitting = false;
  app.on('before-quit', (e) => {
    if (quitting) return;
    quitting = true;
    e.preventDefault();
    stopOfflineReconnectTimer();
    stopSmartDownloadsTimer();
    pcHealth?.stop();
    voiceCompanion?.dispose();
    downloads?.shutdown();
    telemetry?.log('ui', 'app.quit');
    void (syncPlay ? syncPlay.stop() : Promise.resolve())
      .finally(() => (telemetry ? telemetry.shutdown(2_000) : Promise.resolve()))
      .finally(() => {
        app.exit(0);
      });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
