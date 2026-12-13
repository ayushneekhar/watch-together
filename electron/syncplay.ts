import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { evaluatePlaybackRecommendation } from '../shared/connection-advisor';
import { downloadEntryToMediaItem } from '../shared/offline-mode';
import { WATCHED_THRESHOLD_RATIO } from '../shared/smart-downloads';
import {
  SyncPlayEngine,
  computeExpectedPositionSec,
  secondsToTicks,
  ticksToSeconds,
  type SyncPlayServerCommand,
  type TimeSyncSample,
} from '../shared/syncplay-engine';
import { enrichSyncPlayGroups } from '../shared/syncplay-enrichment';
import {
  findEmbeddedMpvSubTrack,
  formatSubtitleTrackTitle,
  isBitmapSubtitleStream,
  mapEmbeddedMpvSubToJellyfinIndex,
  mapMpvAudioToJellyfinIndex,
} from '../shared/subtitle-tracks';
import type {
  DownloadedSubtitle,
  MediaItem,
  MediaStreamInfo,
  SyncPlayGroupInfo,
  SyncPlayState,
} from '../shared/types';
import type { DownloadManager } from './downloader';
import {
  parseSetSubtitleStreamIndexCommand,
  type JellyfinClient,
  type JellyfinGeneralCommand,
  type JellyfinGroupStateUpdate,
  type JellyfinGroupUpdateEvent,
  type JellyfinPlayQueueUpdate,
  type JellyfinRawGroupInfo,
} from './jellyfin';
import type { MpvController } from './mpv';
import type { AppStorage } from './storage';

function formatSubtitleLabel(stream: MediaStreamInfo): string {
  return (
    stream.displayTitle ||
    stream.title ||
    (stream.language ? stream.language.toUpperCase() : `Track ${stream.index}`)
  );
}

export class SyncPlayManager extends EventEmitter {
  private readonly engine = new SyncPlayEngine();
  private state: SyncPlayState;
  private commandTimer: NodeJS.Timeout | null = null;
  private driftTimer: NodeJS.Timeout | null = null;
  private timeSyncTimer: NodeJS.Timeout | null = null;
  private groupPollTimer: NodeJS.Timeout | null = null;
  private progressTimer: NodeJS.Timeout | null = null;
  private reconnectRecoveryTimer: NodeJS.Timeout | null = null;

  private activePlaySessionId: string | null = null;
  private activeMediaItem: MediaItem | null = null;
  private allowedStreamItemIds = new Set<string>();
  private lastHardSeekMs = 0;
  private loadingQueueItem = false;
  private recoveringReconnect = false;
  private activeRemoteSubIndex: number | null = null;
  private pendingRemoteSubIndex: number | null = null;
  private injectedSubPaths = new Set<string>();
  private injectedSubPathsByIndex = new Map<number, string>();
  /** Bumped on every remote subtitle request; stale async completions compare against it. */
  private subRequestSeq = 0;
  /** Last applied `Version` token per Jellyfin subtitle stream index. */
  private remoteSubVersions = new Map<number, string>();
  /** The playing file is a Watch Together transcode (bitmap subtitles were dropped). */
  private activeSourceTranscoded = false;
  private trackReportTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly jellyfin: JellyfinClient,
    private readonly mpv: MpvController,
    private readonly downloads: DownloadManager,
    private readonly storage: AppStorage,
  ) {
    super();
    this.state = this.createInitialState();
    this.bindEvents();
  }

  private createInitialState(): SyncPlayState {
    return {
      connected: false,
      reconnecting: false,
      inGroup: false,
      groupId: null,
      groupName: null,
      groupState: 'Idle',
      participants: [],
      currentItemId: null,
      currentPlaylistItemId: null,
      currentItemTitle: null,
      serverTimeOffsetMs: 0,
      rttMs: 0,
      driftSec: 0,
      correctionMode: 'none',
      waitingForDownloadItem: null,
      connectionAdvice: null,
      availableGroups: [],
      lastEventMessage: null,
    };
  }

  getState(): SyncPlayState {
    return {
      ...this.state,
      participants: [...this.state.participants],
      availableGroups: [...this.state.availableGroups],
    };
  }

  start(): void {
    this.jellyfin.connectWebSocket();
    void this.syncClock();
    void this.refreshGroups();

    if (!this.timeSyncTimer) {
      this.timeSyncTimer = setInterval(() => {
        void this.syncClock();
      }, 60_000);
    }
    if (!this.groupPollTimer) {
      this.groupPollTimer = setInterval(() => {
        void this.refreshGroups();
      }, 8_000);
    }
    if (!this.driftTimer) {
      this.driftTimer = setInterval(() => {
        void this.runDriftCheck();
      }, 500);
    }
    if (!this.progressTimer) {
      this.progressTimer = setInterval(() => {
        void this.reportProgressTick();
      }, 10_000);
    }
  }

  async stop(): Promise<void> {
    this.clearScheduledCommand();
    if (this.timeSyncTimer) clearInterval(this.timeSyncTimer);
    if (this.groupPollTimer) clearInterval(this.groupPollTimer);
    if (this.driftTimer) clearInterval(this.driftTimer);
    if (this.progressTimer) clearInterval(this.progressTimer);
    if (this.reconnectRecoveryTimer) clearTimeout(this.reconnectRecoveryTimer);
    if (this.trackReportTimer) clearTimeout(this.trackReportTimer);
    this.trackReportTimer = null;
    this.timeSyncTimer = null;
    this.groupPollTimer = null;
    this.driftTimer = null;
    this.progressTimer = null;
    this.reconnectRecoveryTimer = null;

    if (this.state.inGroup) {
      await this.leaveGroup().catch(() => {});
    }
    await this.stopPlaybackReporting();
    await this.mpv.stop().catch(() => {});
    this.jellyfin.disconnectWebSocket();
    this.state = this.createInitialState();
    this.emitState();
  }

  private bindEvents(): void {
    this.jellyfin.on('ws-state', (connected: boolean, isReconnect = false) => {
      this.state.connected = connected;
      if (connected) {
        void this.downloads.syncDirtyProgress().catch(() => {});
        if (this.state.inGroup && (isReconnect || this.state.reconnecting)) {
          void this.handleReconnectRecovery();
        } else {
          this.state.reconnecting = false;
          void this.syncClock();
          void this.refreshGroups();
        }
      } else if (this.state.inGroup) {
        this.state.reconnecting = true;
        this.state.correctionMode = 'none';
        this.state.lastEventMessage = 'Connection blip — reconnecting…';
        void this.mpv.setSpeed(1.0).catch(() => {});
      }
      this.emitState();
    });

    this.jellyfin.on('syncplay-group-update', (evt: JellyfinGroupUpdateEvent) => {
      void this.handleGroupUpdate(evt);
    });

    this.jellyfin.on('syncplay-command', (cmd: SyncPlayServerCommand) => {
      this.handleSyncCommand(cmd);
    });

    this.jellyfin.on('general-command', (cmd: JellyfinGeneralCommand) => {
      void this.handleGeneralCommand(cmd);
    });

    this.mpv.on('user-pause', (paused: boolean) => {
      if (this.state.inGroup) {
        void (paused ? this.jellyfin.syncPlayPause() : this.jellyfin.syncPlayUnpause()).catch(
          () => {},
        );
      } else {
        void this.reportProgressTick();
      }
    });

    this.mpv.on('user-seek', (positionSec: number) => {
      if (this.state.inGroup) {
        void this.jellyfin.syncPlaySeek(secondsToTicks(positionSec)).catch(() => {});
      } else {
        void this.reportProgressTick();
      }
    });

    this.mpv.on('buffering', (buffering: boolean) => {
      if (!this.state.inGroup || !this.state.currentPlaylistItemId) return;
      const pState = this.mpv.getState();
      const payload = this.engine.buildReadyPayload({
        positionSec: pState.positionSec,
        isPlaying: !pState.paused,
        playlistItemId: this.state.currentPlaylistItemId,
        localNowMs: Date.now(),
      });
      if (buffering) {
        void this.jellyfin.syncPlayBuffering(payload).catch(() => {});
      } else {
        void this.jellyfin.syncPlayReady(payload).catch(() => {});
      }
    });

    this.mpv.on('sub-track-changed', () => {
      this.handleLocalSubTrackChange();
    });

    this.mpv.on('audio-track-changed', () => {
      this.scheduleTrackReport();
    });

    this.mpv.on('exit', (info: { itemId: string | null; positionSec: number }) => {
      this.resetSubtitleTracking();
      void this.reportStopped(info.itemId, info.positionSec);
    });
  }

  async syncClock(): Promise<void> {
    if (!this.jellyfin.getAccessToken()) return;
    const samples: TimeSyncSample[] = [];
    for (let i = 0; i < 5; i++) {
      try {
        const t0 = Date.now();
        const res = await this.jellyfin.getUtcTime();
        const t3 = Date.now();
        const t1 = Date.parse(res.RequestReceptionTime);
        const t2 = Date.parse(res.ResponseTransmissionTime);
        if (Number.isFinite(t1) && Number.isFinite(t2)) {
          samples.push({
            clientSendMs: t0,
            serverReceiveMs: t1,
            serverTransmitMs: t2,
            clientReceiveMs: t3,
          });
        }
      } catch {
        break;
      }
    }
    if (samples.length === 0) return;

    const agg = this.engine.updateTimeSync(samples);
    this.state.serverTimeOffsetMs = agg.offsetMs;
    this.state.rttMs = agg.rttMs;
    this.emitState();

    if (this.state.inGroup) {
      void this.jellyfin.syncPlayPing(agg.rttMs).catch(() => {});
    }
  }

  async refreshGroups(): Promise<SyncPlayGroupInfo[]> {
    if (!this.jellyfin.getAccessToken()) return [];
    try {
      const [rawGroups, sessions] = await Promise.all([
        this.jellyfin.syncPlayList(),
        this.jellyfin.getSessions().catch(() => []),
      ]);
      const selfName = this.storage.getSecrets().username;
      const groups = enrichSyncPlayGroups(rawGroups, sessions, selfName);
      this.state.availableGroups = groups;
      this.emitState();
      return groups;
    } catch {
      return this.state.availableGroups;
    }
  }

  /**
   * Recover an active SyncPlay session after a WebSocket drop / Wi-Fi blip:
   * 1. Re-sync NTP server clock so offset & RTT are fresh.
   * 2. Inspect live groups — if the room ended, clean up; if dropped from participants
   *    (or the partner switched items while we were offline), rejoin the room so Jellyfin
   *    re-sends GroupJoined + PlayQueue.
   * 3. Otherwise immediately re-anchor mpv drift & playback state and notify SyncPlay Ready/Ping.
   */
  async handleReconnectRecovery(): Promise<void> {
    if (this.recoveringReconnect) return;
    const gid = this.state.groupId;
    if (!this.state.inGroup || !gid) {
      this.state.reconnecting = false;
      this.emitState();
      return;
    }

    if (this.reconnectRecoveryTimer) {
      clearTimeout(this.reconnectRecoveryTimer);
      this.reconnectRecoveryTimer = null;
    }

    this.recoveringReconnect = true;
    try {
      await this.syncClock();

      let rawGroups: SyncPlayGroupInfo[];
      try {
        const [listed, sessions] = await Promise.all([
          this.jellyfin.syncPlayList(),
          this.jellyfin.getSessions().catch(() => []),
        ]);
        const selfName = this.storage.getSecrets().username;
        rawGroups = enrichSyncPlayGroups(listed, sessions, selfName);
        this.state.availableGroups = rawGroups;
      } catch {
        // Server still unreachable briefly right after socket open — retry shortly
        if (this.state.inGroup && this.state.connected) {
          this.reconnectRecoveryTimer = setTimeout(() => {
            this.reconnectRecoveryTimer = null;
            void this.handleReconnectRecovery();
          }, 2500);
        }
        return;
      }

      const match = rawGroups.find((g) => g.groupId === gid);
      if (!match) {
        this.clearScheduledCommand();
        await this.mpv.setSpeed(1.0).catch(() => {});
        this.state.inGroup = false;
        this.state.reconnecting = false;
        this.state.groupId = null;
        this.state.groupName = null;
        this.state.groupState = 'Idle';
        this.state.participants = [];
        this.state.driftSec = 0;
        this.state.correctionMode = 'none';
        this.state.lastEventMessage = 'SyncPlay room ended';
        this.emitState();
        void this.mpv.showOsd('Watch Together · Room ended', 2000);
        return;
      }

      const selfName = (this.storage.getSecrets().username || '').trim().toLowerCase();
      const stillIn =
        selfName.length > 0 &&
        match.participants.some((p) => p.trim().toLowerCase() === selfName);
      const itemChangedWhileOffline = Boolean(
        match.currentItemId &&
          this.state.currentItemId &&
          match.currentItemId !== this.state.currentItemId,
      );

      this.state.groupName = match.groupName || this.state.groupName;
      this.state.groupState = match.state;
      this.state.participants = match.participants;

      if (!stillIn || itemChangedWhileOffline) {
        await this.jellyfin.syncPlayJoin(gid);
      } else if (this.mpv.isRunning()) {
        const p = this.mpv.getState();
        if (match.state === 'Paused' && !p.paused) {
          await this.mpv.setPause(true, true).catch(() => {});
          await this.mpv.setSpeed(1.0).catch(() => {});
        } else if (match.state === 'Playing') {
          const decision = this.engine.checkDrift(p.positionSec, Date.now());
          if (Math.abs(decision.driftSec) > 0.35) {
            this.lastHardSeekMs = Date.now();
            await this.mpv.setSpeed(1.0).catch(() => {});
            await this.mpv.seek(decision.targetPositionSec, true).catch(() => {});
          }
          if (p.paused) {
            await this.mpv.setPause(false, true).catch(() => {});
          }
        }

        if (this.state.currentPlaylistItemId) {
          const updatedP = this.mpv.getState();
          await this.jellyfin
            .syncPlayReady(
              this.engine.buildReadyPayload({
                positionSec: updatedP.positionSec,
                isPlaying: match.state === 'Playing' && !updatedP.paused,
                playlistItemId: this.state.currentPlaylistItemId,
                localNowMs: Date.now(),
              }),
            )
            .catch(() => {});
        }
      }

      void this.jellyfin.syncPlayPing(this.state.rttMs).catch(() => {});
      this.state.reconnecting = false;
      this.state.lastEventMessage = 'Reconnected to room';
      this.emitState();
      void this.mpv.showOsd('Watch Together · Reconnected', 1800);
    } catch {
      if (this.state.inGroup && this.state.connected) {
        this.reconnectRecoveryTimer = setTimeout(() => {
          this.reconnectRecoveryTimer = null;
          void this.handleReconnectRecovery();
        }, 3000);
      }
    } finally {
      this.recoveringReconnect = false;
    }
  }

  async playSolo(itemId: string, allowStreamFallback = false): Promise<void> {
    if (this.state.inGroup) {
      await this.leaveGroup();
    }
    const local = this.downloads.findCompletedByItemId(itemId);
    let item: MediaItem;
    try {
      item = await this.jellyfin.getItem(itemId, { mediaSourceId: local?.mediaSourceId });
    } catch (err) {
      if (local) {
        item = downloadEntryToMediaItem(local);
      } else {
        throw err;
      }
    }

    if (!local && !allowStreamFallback) {
      throw new Error('This title is not downloaded locally yet.');
    }

    // Prefer unsynced local resume position when offline progress is pending
    const resumeTicks =
      local?.resumeDirty && typeof local.resumePositionTicks === 'number'
        ? local.resumePositionTicks
        : item.playbackPositionTicks && item.playbackPositionTicks > 0
          ? item.playbackPositionTicks
          : (local?.resumePositionTicks ?? 0);

    const startSec = resumeTicks > 0 ? ticksToSeconds(resumeTicks) : 0;

    await this.openMediaInMpv({
      item,
      localPath: local?.filePath,
      localSubtitles: local?.subtitles,
      transcoded: Boolean(local && local.quality !== 'original'),
      startSec,
      startPaused: false,
    });
  }

  async watchTogether(opts: {
    itemId: string;
    allowStreamFallback?: boolean;
    groupId?: string;
  }): Promise<SyncPlayState> {
    if (opts.allowStreamFallback) {
      this.allowedStreamItemIds.add(opts.itemId);
    }

    // Check if local copy exists BEFORE joining unless stream fallback was explicitly allowed
    const local = this.downloads.findCompletedByItemId(opts.itemId);
    const settings = this.storage.getSettings();
    if (!local && !this.allowedStreamItemIds.has(opts.itemId)) {
      const item = await this.jellyfin.getItem(opts.itemId);
      const mbps = await this.jellyfin.measureThroughputMbps(item.id);
      const advice = evaluatePlaybackRecommendation({
        measuredMbps: mbps,
        fileSizeBytes: item.fileSizeBytes,
        runtimeTicks: item.runtimeTicks,
      });

      if (advice.recommendation === 'stream' && settings.autoStreamOnFastConnection) {
        // Fast connection: stream immediately without interrupting the user
        this.allowedStreamItemIds.add(opts.itemId);
        this.state.connectionAdvice = advice;
      } else {
        this.state.waitingForDownloadItem = item;
        this.state.connectionAdvice = advice;
        this.emitState();
        return this.getState();
      }
    }

    this.state.waitingForDownloadItem = null;
    await this.syncClock();

    const groups = await this.refreshGroups();

    // If user specified a group, join it; else if autoJoinGroup is on and an open group exists, join it!
    const targetGroup =
      (opts.groupId ? groups.find((g) => g.groupId === opts.groupId) : undefined) ||
      (settings.autoJoinGroup && groups.length > 0 ? groups[0] : undefined);

    if (this.state.inGroup && (!targetGroup || this.state.groupId !== targetGroup.groupId)) {
      await this.jellyfin.syncPlayLeave().catch(() => {});
    }

    if (targetGroup && this.state.groupId !== targetGroup.groupId) {
      await this.jellyfin.syncPlayJoin(targetGroup.groupId);
      this.state.inGroup = true;
      this.state.groupId = targetGroup.groupId;
      this.state.groupName = targetGroup.groupName;
      this.state.participants = targetGroup.participants;
      this.state.groupState = targetGroup.state;
      this.state.lastEventMessage = `Joined ${targetGroup.groupName}`;
      this.emitState();

      // If group is idle (no item playing yet), start playing the requested item for everyone
      if (targetGroup.state === 'Idle') {
        const item = await this.jellyfin.getItem(opts.itemId);
        await this.jellyfin.syncPlaySetNewQueue({
          playingQueue: [opts.itemId],
          playingItemPosition: 0,
          startPositionTicks: item.playbackPositionTicks || 0,
        });
      }
    } else if (!this.state.inGroup) {
      const created = await this.jellyfin.syncPlayNew('Watch Together');
      this.state.inGroup = true;
      this.state.groupId = created.GroupId;
      this.state.groupName = created.GroupName;
      this.state.participants = created.Participants || [];
      this.state.groupState = created.State;
      this.state.lastEventMessage = 'Created Watch Together room';
      this.emitState();

      const item = await this.jellyfin.getItem(opts.itemId);
      await this.jellyfin.syncPlaySetNewQueue({
        playingQueue: [opts.itemId],
        playingItemPosition: 0,
        startPositionTicks: item.playbackPositionTicks || 0,
      });
    } else {
      // Already in group; switch queue to requested item
      const item = await this.jellyfin.getItem(opts.itemId);
      await this.jellyfin.syncPlaySetNewQueue({
        playingQueue: [opts.itemId],
        playingItemPosition: 0,
        startPositionTicks: item.playbackPositionTicks || 0,
      });
    }

    void this.jellyfin.syncPlayPing(this.state.rttMs).catch(() => {});
    return this.getState();
  }

  async joinGroup(groupId: string, allowStreamFallback = false): Promise<SyncPlayState> {
    await this.syncClock();
    if (this.state.inGroup && this.state.groupId !== groupId) {
      await this.jellyfin.syncPlayLeave().catch(() => {});
    }
    await this.jellyfin.syncPlayJoin(groupId);
    const groups = await this.refreshGroups();
    const found = groups.find((g) => g.groupId === groupId);
    this.state.inGroup = true;
    this.state.groupId = groupId;
    this.state.groupName = found?.groupName || 'Watch Together';
    this.state.participants = found?.participants || [];
    this.state.groupState = found?.state || 'Idle';
    this.state.lastEventMessage = `Joined ${this.state.groupName}`;
    if (allowStreamFallback && this.state.currentItemId) {
      this.allowedStreamItemIds.add(this.state.currentItemId);
    }
    this.emitState();
    void this.jellyfin.syncPlayPing(this.state.rttMs).catch(() => {});
    return this.getState();
  }

  async confirmStreamFallback(itemId: string): Promise<void> {
    this.allowedStreamItemIds.add(itemId);
    const pending = this.state.waitingForDownloadItem;
    this.state.waitingForDownloadItem = null;
    this.emitState();

    if (this.state.inGroup && this.state.currentItemId === itemId && this.state.currentPlaylistItemId) {
      await this.loadQueueItemIntoMpv(
        itemId,
        this.state.currentPlaylistItemId,
        this.engine.getTimeline().anchorPositionTicks,
        this.engine.getTimeline().isPlaying,
      );
    } else if (pending) {
      await this.watchTogether({ itemId, allowStreamFallback: true });
    }
  }

  async confirmLinkedLocal(itemId: string): Promise<void> {
    const pending = this.state.waitingForDownloadItem;
    this.state.waitingForDownloadItem = null;
    this.emitState();

    if (this.state.inGroup && this.state.currentItemId === itemId && this.state.currentPlaylistItemId) {
      await this.loadQueueItemIntoMpv(
        itemId,
        this.state.currentPlaylistItemId,
        this.engine.getTimeline().anchorPositionTicks,
        this.engine.getTimeline().isPlaying,
      );
    } else if (pending) {
      await this.watchTogether({ itemId });
    }
  }

  dismissMissingDownloadPrompt(): void {
    this.state.waitingForDownloadItem = null;
    this.state.connectionAdvice = null;
    this.emitState();
  }

  async leaveGroup(): Promise<void> {
    this.clearScheduledCommand();
    if (this.state.inGroup) {
      await this.jellyfin.syncPlayLeave().catch(() => {});
    }
    await this.mpv.setSpeed(1.0).catch(() => {});
    this.state.inGroup = false;
    this.state.reconnecting = false;
    this.state.groupId = null;
    this.state.groupName = null;
    this.state.groupState = 'Idle';
    this.state.participants = [];
    this.state.currentItemId = null;
    this.state.currentPlaylistItemId = null;
    this.state.currentItemTitle = null;
    this.state.driftSec = 0;
    this.state.correctionMode = 'none';
    this.state.waitingForDownloadItem = null;
    this.state.lastEventMessage = 'Left Watch Together room';
    this.emitState();
    void this.refreshGroups();
  }

  async pause(): Promise<void> {
    if (this.state.inGroup) {
      await this.jellyfin.syncPlayPause();
    } else {
      await this.mpv.setPause(true, false);
    }
  }

  async unpause(): Promise<void> {
    if (this.state.inGroup) {
      await this.jellyfin.syncPlayUnpause();
    } else {
      await this.mpv.setPause(false, false);
    }
  }

  async seek(positionSec: number): Promise<void> {
    if (this.state.inGroup) {
      await this.jellyfin.syncPlaySeek(secondsToTicks(positionSec));
    } else {
      await this.mpv.seek(positionSec, false);
    }
  }

  private async handleGroupUpdate(evt: JellyfinGroupUpdateEvent): Promise<void> {
    if (evt.Type === 'GroupJoined') {
      const info = evt.Data as JellyfinRawGroupInfo;
      this.state.inGroup = true;
      this.state.reconnecting = false;
      this.state.groupId = info.GroupId;
      this.state.groupName = info.GroupName;
      this.state.groupState = info.State;
      this.state.participants = info.Participants || [];
      this.state.lastEventMessage = `Joined ${info.GroupName}`;
      this.emitState();
      void this.jellyfin.syncPlayPing(this.state.rttMs).catch(() => {});
      return;
    }

    if (evt.Type === 'UserJoined') {
      const username = String(evt.Data || '');
      if (username && !this.state.participants.includes(username)) {
        this.state.participants.push(username);
      }
      this.state.lastEventMessage = `${username} joined`;
      this.emitState();
      void this.mpv.showOsd(`${username} joined Watch Together`);
      return;
    }

    if (evt.Type === 'UserLeft') {
      const username = String(evt.Data || '');
      this.state.participants = this.state.participants.filter((p) => p !== username);
      this.state.lastEventMessage = `${username} left`;
      this.emitState();
      void this.mpv.showOsd(`${username} left Watch Together`);
      return;
    }

    if (evt.Type === 'StateUpdate') {
      const upd = evt.Data as JellyfinGroupStateUpdate;
      this.state.groupState = upd.State;
      this.state.lastEventMessage = upd.Reason ? `${upd.State} (${upd.Reason})` : upd.State;
      this.emitState();
      return;
    }

    if (evt.Type === 'GroupLeft' || evt.Type === 'NotInGroup' || evt.Type === 'GroupDoesNotExist') {
      this.clearScheduledCommand();
      this.state.inGroup = false;
      this.state.reconnecting = false;
      this.state.groupId = null;
      this.state.groupName = null;
      this.state.groupState = 'Idle';
      this.state.participants = [];
      this.state.driftSec = 0;
      this.state.correctionMode = 'none';
      this.emitState();
      void this.refreshGroups();
      return;
    }

    if (evt.Type === 'PlayQueue') {
      const queue = evt.Data as JellyfinPlayQueueUpdate;
      const current = queue.Playlist?.[queue.PlayingItemIndex];
      if (!current) return;

      this.state.currentItemId = current.ItemId;
      this.state.currentPlaylistItemId = current.PlaylistItemId;
      this.engine.setTimelineFromQueue({
        playlistItemId: current.PlaylistItemId,
        startPositionTicks: queue.StartPositionTicks || 0,
        isPlaying: Boolean(queue.IsPlaying),
        lastUpdateIso: queue.LastUpdate,
        localNowMs: Date.now(),
      });
      this.emitState();

      await this.loadQueueItemIntoMpv(
        current.ItemId,
        current.PlaylistItemId,
        queue.StartPositionTicks || 0,
        Boolean(queue.IsPlaying),
      );
    }
  }

  private async loadQueueItemIntoMpv(
    itemId: string,
    playlistItemId: string,
    startPositionTicks: number,
    isPlaying: boolean,
  ): Promise<void> {
    if (this.loadingQueueItem) return;
    this.loadingQueueItem = true;

    try {
      const local = this.downloads.findCompletedByItemId(itemId);
      const item = await this.jellyfin.getItem(itemId, { mediaSourceId: local?.mediaSourceId });
      this.state.currentItemTitle =
        item.type === 'Episode' && item.seriesName
          ? `${item.seriesName} — ${item.name}`
          : item.name;
      this.emitState();

      if (!local && !this.allowedStreamItemIds.has(itemId)) {
        const mbps = await this.jellyfin.measureThroughputMbps(item.id);
        const advice = evaluatePlaybackRecommendation({
          measuredMbps: mbps,
          fileSizeBytes: item.fileSizeBytes,
          runtimeTicks: item.runtimeTicks,
        });
        const settings = this.storage.getSettings();
        if (advice.recommendation === 'stream' && settings.autoStreamOnFastConnection) {
          this.allowedStreamItemIds.add(itemId);
          this.state.connectionAdvice = advice;
        } else {
          // Offer smart recommendation cleanly in the UI
          this.state.waitingForDownloadItem = item;
          this.state.connectionAdvice = advice;
          this.state.lastEventMessage =
            advice.recommendation === 'stream'
              ? 'Fast connection — stream or download'
              : 'Slow connection — download recommended';
          this.emitState();
          return;
        }
      }

      this.state.waitingForDownloadItem = null;
      const timeline = this.engine.getTimeline();
      const startSec =
        isPlaying && timeline.playlistItemId === playlistItemId
          ? computeExpectedPositionSec(
              timeline,
              Date.now(),
              this.engine.getTimeSync().offsetMs,
            )
          : ticksToSeconds(startPositionTicks);

      // Signal Buffering to Jellyfin SyncPlay before loading local file
      await this.jellyfin
        .syncPlayBuffering(
          this.engine.buildReadyPayload({
            positionSec: startSec,
            isPlaying,
            playlistItemId,
            localNowMs: Date.now(),
          }),
        )
        .catch(() => {});

      const mpvState = this.mpv.getState();
      if (!mpvState.running || mpvState.itemId !== itemId) {
        await this.openMediaInMpv({
          item,
          localPath: local?.filePath,
          localSubtitles: local?.subtitles,
          transcoded: Boolean(local && local.quality !== 'original'),
          startSec,
          startPaused: true,
        });
        await this.mpv.waitUntilReady(15_000);
      } else {
        await this.mpv.setPause(true, true);
        if (Math.abs(mpvState.positionSec - startSec) > 0.5) {
          await this.mpv.seek(startSec, true);
        }
      }

      // Signal Ready so Jellyfin transitions the group out of Waiting -> Playing/Paused
      const readyPayload = this.engine.buildReadyPayload({
        positionSec: startSec,
        isPlaying,
        playlistItemId,
        localNowMs: Date.now(),
      });
      await this.jellyfin.syncPlayReady(readyPayload).catch(() => {});
      await this.mpv.showOsd(
        local ? 'Watch Together · Playing local copy' : 'Watch Together · Streaming',
      );
    } catch (err) {
      this.state.lastEventMessage =
        err instanceof Error ? `Playback error: ${err.message}` : String(err);
      this.emitState();
    } finally {
      this.loadingQueueItem = false;
    }
  }

  private handleSyncCommand(cmd: SyncPlayServerCommand): void {
    const plan = this.engine.applyCommand(cmd, Date.now());
    this.clearScheduledCommand();

    const execute = async () => {
      this.commandTimer = null;
      if (!this.mpv.isRunning()) return;

      if (plan.command === 'Unpause') {
        if (plan.targetPositionSec !== null) {
          const cur = this.mpv.getState().positionSec;
          if (Math.abs(cur - plan.targetPositionSec) > 0.35) {
            await this.mpv.seek(plan.targetPositionSec, true).catch(() => {});
          }
        }
        await this.mpv.setSpeed(1.0).catch(() => {});
        await this.mpv.setPause(false, true).catch(() => {});
        this.state.groupState = 'Playing';
        this.state.lastEventMessage = 'Playing in sync';
        this.emitState();
        void this.mpv.showOsd('Watch Together · Playing', 1500);
      } else if (plan.command === 'Pause') {
        await this.mpv.setPause(true, true).catch(() => {});
        await this.mpv.setSpeed(1.0).catch(() => {});
        if (plan.targetPositionSec !== null) {
          const cur = this.mpv.getState().positionSec;
          if (Math.abs(cur - plan.targetPositionSec) > 0.35) {
            await this.mpv.seek(plan.targetPositionSec, true).catch(() => {});
          }
        }
        this.state.groupState = 'Paused';
        this.state.driftSec = 0;
        this.state.correctionMode = 'none';
        this.state.lastEventMessage = 'Paused';
        this.emitState();
        void this.mpv.showOsd('Watch Together · Paused', 1500);
      } else if (plan.command === 'Seek') {
        if (plan.targetPositionSec !== null) {
          await this.mpv.seek(plan.targetPositionSec, true).catch(() => {});
          await this.mpv.setSpeed(1.0).catch(() => {});
          const timeline = this.engine.getTimeline();
          if (this.state.currentPlaylistItemId) {
            await this.jellyfin
              .syncPlayReady(
                this.engine.buildReadyPayload({
                  positionSec: plan.targetPositionSec,
                  isPlaying: timeline.isPlaying,
                  playlistItemId: this.state.currentPlaylistItemId,
                  localNowMs: Date.now(),
                }),
              )
              .catch(() => {});
          }
          void this.mpv.showOsd('Watch Together · Synced seek', 1200);
        }
      } else if (plan.command === 'Stop') {
        await this.mpv.stop().catch(() => {});
        this.state.groupState = 'Idle';
        this.state.driftSec = 0;
        this.state.correctionMode = 'none';
        this.emitState();
      }
    };

    if (plan.delayMs <= 15) {
      void execute();
    } else {
      this.commandTimer = setTimeout(() => {
        void execute();
      }, plan.delayMs);
    }
  }

  private async runDriftCheck(): Promise<void> {
    if (!this.state.inGroup || !this.mpv.isRunning()) return;
    const p = this.mpv.getState();
    if (p.paused || p.buffering) {
      if (this.state.correctionMode !== 'none') {
        this.state.correctionMode = 'none';
        this.state.driftSec = 0;
        this.emitState();
      }
      return;
    }

    const decision = this.engine.checkDrift(p.positionSec, Date.now());
    this.state.driftSec = Math.round(decision.driftSec * 1000) / 1000;
    this.state.correctionMode = decision.action;

    if (decision.action === 'none') {
      if (Math.abs(p.speed - 1.0) > 0.005) {
        await this.mpv.setSpeed(1.0).catch(() => {});
      }
    } else if (decision.action === 'speed') {
      if (Math.abs(p.speed - decision.targetSpeed) > 0.005) {
        await this.mpv.setSpeed(decision.targetSpeed).catch(() => {});
      }
    } else if (decision.action === 'seek') {
      const now = Date.now();
      if (now - this.lastHardSeekMs >= 2000) {
        this.lastHardSeekMs = now;
        await this.mpv.setSpeed(1.0).catch(() => {});
        await this.mpv.seek(decision.targetPositionSec, true).catch(() => {});
      }
    }

    this.emitState();
  }

  async handleGeneralCommand(cmd: JellyfinGeneralCommand): Promise<void> {
    const parsed = parseSetSubtitleStreamIndexCommand(cmd);
    if (!parsed.matched) return;
    await this.handleRemoteSubtitleIndex(parsed.index, {
      reload: parsed.reload,
      version: parsed.version,
    });
  }

  private async handleRemoteSubtitleIndex(
    index: number,
    opts: { reload?: boolean; version?: string } = {},
  ): Promise<void> {
    if (!this.mpv.isRunning()) return;
    const itemId = this.activeMediaItem?.id || this.mpv.getState().itemId;
    if (!itemId) return;

    if (index < 0) {
      // Invalidate any in-flight load so it cannot re-enable subtitles after "Off"
      this.subRequestSeq++;
      const alreadyOff =
        this.activeRemoteSubIndex === -1 && this.mpv.getState().activeSubId === null;
      this.activeRemoteSubIndex = -1;
      this.pendingRemoteSubIndex = null;
      await this.mpv.disableSubtitles().catch(() => {});
      if (!alreadyOff) {
        this.state.lastEventMessage = 'Subtitles: Off';
        this.emitState();
        void this.mpv.showOsd('Subtitles: Off', 2500);
      }
      return;
    }

    const versionChanged =
      opts.version !== undefined && this.remoteSubVersions.get(index) !== opts.version;
    const forceReload = opts.reload === true || versionChanged;

    if (!forceReload) {
      if (this.pendingRemoteSubIndex === index) return;
      if (this.activeRemoteSubIndex === index && this.mpv.getState().activeSubId !== null) return;
    }

    const seq = ++this.subRequestSeq;
    const isCurrent = () => seq === this.subRequestSeq && this.isPlayingItem(itemId);
    this.pendingRemoteSubIndex = index;
    try {
      const item = await this.jellyfin.getItem(itemId, {
        timeoutMs: 8_000,
        mediaSourceId: this.activeMediaItem?.mediaSourceId,
      });
      if (!isCurrent()) return;
      if (this.activeMediaItem?.id === itemId && item.streams && item.streams.length > 0) {
        this.activeMediaItem = { ...this.activeMediaItem, streams: item.streams };
      }

      const stream = item.streams?.find((s) => s.type === 'Subtitle' && s.index === index);
      if (!stream) return;

      const label = formatSubtitleLabel(stream);
      const labels = { title: formatSubtitleTrackTitle(stream), lang: stream.language };

      // 1. Embedded tracks already inside the playing file: select them directly. This avoids
      //    duplicate HTTP-extracted tracks and keeps ASS styling/fonts from MKV attachments.
      if (!stream.isExternal) {
        const target = findEmbeddedMpvSubTrack(stream, item.streams, this.mpv.getState().tracks, {
          transcoded: this.activeSourceTranscoded,
        });
        if (target) {
          await this.mpv.setSubTrack(target.id);
          if (!isCurrent()) return;
          this.markRemoteSubtitleActive(index, label);
          return;
        }
      }

      // 2. External subtitle already loaded in mpv and unchanged on the server
      const knownPath = this.injectedSubPathsByIndex.get(index);
      const knownTrack = knownPath ? this.findLoadedExternalSubTrack(knownPath) : undefined;
      if (knownTrack && !forceReload) {
        await this.mpv.setSubTrack(knownTrack.id);
        if (!isCurrent()) return;
        this.markRemoteSubtitleActive(index, label);
        return;
      }

      // 3. Download (re-download when the server copy was modified) and load or reload it
      const canDownloadText = !isBitmapSubtitleStream(stream) || Boolean(stream.deliveryUrl);
      if (!canDownloadText || typeof this.downloads.downloadSubtitleForItem !== 'function') return;

      const downloaded = await this.downloads
        .downloadSubtitleForItem(item, stream, {
          timeoutMs: 12_000,
          forceRedownload: forceReload,
        })
        .catch(() => null);
      if (!isCurrent() || !downloaded) return;

      this.injectedSubPathsByIndex.set(index, downloaded.filePath);
      const loadedTrack = this.findLoadedExternalSubTrack(downloaded.filePath);
      if (forceReload && (knownTrack || loadedTrack)) {
        await this.mpv.reloadSubtitle((knownTrack || loadedTrack)!.id, downloaded.filePath, true, labels);
      } else if (loadedTrack) {
        await this.mpv.setSubTrack(loadedTrack.id);
      } else {
        await this.mpv.addSubtitle(downloaded.filePath, true, labels);
      }
      this.injectedSubPaths.add(path.resolve(downloaded.filePath));
      if (opts.version !== undefined) this.remoteSubVersions.set(index, opts.version);
      if (!isCurrent()) return;
      this.markRemoteSubtitleActive(index, label, forceReload);
    } catch {
      // Best-effort: never disrupt active playback if remote subtitle fetch fails
    } finally {
      if (seq === this.subRequestSeq && this.pendingRemoteSubIndex === index) {
        this.pendingRemoteSubIndex = null;
      }
    }
  }

  private markRemoteSubtitleActive(index: number, label: string, reloaded = false): void {
    this.activeRemoteSubIndex = index;
    const text = reloaded ? `Subtitles updated: ${label}` : `Subtitles: ${label}`;
    this.state.lastEventMessage = text;
    this.emitState();
    void this.mpv.showOsd(text, 2500);
  }

  /** Jellyfin subtitle stream index of mpv's active track; -1 when off, undefined if unknown. */
  private resolveActiveSubtitleStreamIndex(): number | undefined {
    const p = this.mpv.getState();
    const tracks = p.tracks || [];
    if (tracks.length === 0) return undefined;
    if (p.activeSubId === null || p.activeSubId === undefined) return -1;
    const track = tracks.find((t) => t.type === 'sub' && t.id === p.activeSubId);
    if (!track) return undefined;
    if (track.external) {
      if (!track.externalFilename) return undefined;
      const resolved = path.resolve(track.externalFilename);
      for (const [idx, filePath] of this.injectedSubPathsByIndex) {
        if (path.resolve(filePath) === resolved) return idx;
      }
      return undefined;
    }
    return mapEmbeddedMpvSubToJellyfinIndex(track, this.activeMediaItem?.streams, tracks, {
      transcoded: this.activeSourceTranscoded,
    });
  }

  /** Jellyfin audio stream index of mpv's active audio track, undefined if unknown. */
  private resolveActiveAudioStreamIndex(): number | undefined {
    const p = this.mpv.getState();
    const tracks = p.tracks || [];
    if (p.activeAudioId === null || p.activeAudioId === undefined) return undefined;
    const track = tracks.find((t) => t.type === 'audio' && t.id === p.activeAudioId);
    if (!track) return undefined;
    return mapMpvAudioToJellyfinIndex(track, this.activeMediaItem?.streams, tracks);
  }

  private trackIndicesForReport(): { AudioStreamIndex?: number; SubtitleStreamIndex?: number } {
    const out: { AudioStreamIndex?: number; SubtitleStreamIndex?: number } = {};
    const audio = this.resolveActiveAudioStreamIndex();
    const sub = this.resolveActiveSubtitleStreamIndex();
    if (audio !== undefined) out.AudioStreamIndex = audio;
    if (sub !== undefined) out.SubtitleStreamIndex = sub;
    return out;
  }

  /**
   * mpv's `sid` changed (SyncPlayBar pick, mpv `j` key, or our own remote switch). Keep
   * `activeRemoteSubIndex` in sync so a later remote command for the previous index is not
   * ignored as a duplicate, and report the new track to Jellyfin.
   */
  private handleLocalSubTrackChange(): void {
    const itemId = this.mpv.getState().itemId;
    if (!this.activeMediaItem || this.activeMediaItem.id !== itemId) return;
    // A remote switch in flight sets the index itself once it finishes
    if (this.pendingRemoteSubIndex === null) {
      this.activeRemoteSubIndex = this.resolveActiveSubtitleStreamIndex() ?? null;
    }
    this.scheduleTrackReport();
  }

  private scheduleTrackReport(): void {
    if (this.trackReportTimer) clearTimeout(this.trackReportTimer);
    this.trackReportTimer = setTimeout(() => {
      this.trackReportTimer = null;
      void this.reportProgressTick();
    }, 150);
  }

  private findLoadedExternalSubTrack(filePath: string) {
    const resolved = path.resolve(filePath);
    return this.mpv
      .getState()
      .tracks.find(
        (t) =>
          t.type === 'sub' &&
          Boolean(t.externalFilename) &&
          path.resolve(t.externalFilename!) === resolved,
      );
  }

  private isPlayingItem(itemId: string): boolean {
    if (!this.mpv.isRunning()) return false;
    return (this.activeMediaItem?.id || this.mpv.getState().itemId) === itemId;
  }

  private resetSubtitleTracking(): void {
    this.subRequestSeq++;
    this.activeRemoteSubIndex = null;
    this.pendingRemoteSubIndex = null;
    this.injectedSubPaths.clear();
    this.injectedSubPathsByIndex.clear();
    this.remoteSubVersions.clear();
  }

  /**
   * Load Jellyfin external subtitles that mpv was not launched with: new server-side
   * sidecars for local copies, and every external sidecar when streaming (the static
   * stream only carries embedded tracks). Runs in the background whenever online.
   */
  private async syncNewExternalSubtitlesOnLaunch(item: MediaItem): Promise<void> {
    if (!this.jellyfin.getAccessToken()) return;
    if (typeof this.downloads.syncNewExternalSubtitles !== 'function') return;
    try {
      // Offline-built or cached items may carry no (or an empty) stream list
      const freshItem =
        item.streams && item.streams.length > 0
          ? item
          : await this.jellyfin.getItem(item.id, {
              timeoutMs: 3_000,
              mediaSourceId: item.mediaSourceId,
            });
      if (!this.isPlayingItem(item.id)) return;
      if (
        this.activeMediaItem?.id === item.id &&
        !(this.activeMediaItem.streams && this.activeMediaItem.streams.length > 0) &&
        freshItem.streams &&
        freshItem.streams.length > 0
      ) {
        this.activeMediaItem = { ...this.activeMediaItem, streams: freshItem.streams };
      }

      const added = await this.downloads.syncNewExternalSubtitles(freshItem, {
        timeoutMs: 3_000,
      });
      if (!this.isPlayingItem(item.id)) return;

      // Linked sidecars loaded at launch may only now be matched to a Jellyfin stream index
      const entry = this.downloads.findCompletedByItemId?.(item.id);
      for (const sub of entry?.subtitles || []) {
        if (
          sub.streamIndex !== undefined &&
          !this.injectedSubPathsByIndex.has(sub.streamIndex) &&
          this.injectedSubPaths.has(path.resolve(sub.filePath))
        ) {
          this.injectedSubPathsByIndex.set(sub.streamIndex, sub.filePath);
        }
      }

      if (added.length === 0) return;

      await this.mpv.waitUntilReady(5_000).catch(() => {});
      if (!this.isPlayingItem(item.id)) return;

      let injectedCount = 0;
      for (const sub of added) {
        const resolved = path.resolve(sub.filePath);
        if (this.injectedSubPaths.has(resolved)) continue;
        const stream =
          sub.streamIndex !== undefined
            ? freshItem.streams?.find((s) => s.type === 'Subtitle' && s.index === sub.streamIndex)
            : undefined;
        const labels = stream
          ? { title: formatSubtitleTrackTitle(stream), lang: stream.language }
          : { title: sub.title, lang: sub.language && sub.language !== 'und' ? sub.language : undefined };
        this.injectedSubPaths.add(resolved);
        if (sub.streamIndex !== undefined) {
          this.injectedSubPathsByIndex.set(sub.streamIndex, sub.filePath);
        }
        await this.mpv.addSubtitle(sub.filePath, false, labels);
        injectedCount++;
      }

      if (injectedCount > 0) {
        const label =
          injectedCount === 1
            ? `Subtitles synced: ${added[0].title}`
            : `Synced ${injectedCount} new subtitles`;
        void this.mpv.showOsd(label, 2500);
      }
    } catch {
      // Best-effort: never delay or block offline/local playback
    }
  }

  private async openMediaInMpv(params: {
    item: MediaItem;
    localPath?: string;
    localSubtitles?: DownloadedSubtitle[];
    /** The local file is a Watch Together transcode (not the original). */
    transcoded?: boolean;
    startSec: number;
    startPaused: boolean;
  }): Promise<void> {
    await this.stopPlaybackReporting();
    this.resetSubtitleTracking();

    const sourceMode = params.localPath ? 'local' : 'stream';
    const source = params.localPath || this.jellyfin.getStreamUrl(params.item.id, params.item.mediaSourceId);
    const title =
      params.item.type === 'Episode' && params.item.seriesName
        ? `${params.item.seriesName} — ${params.item.name}`
        : params.item.name;

    const localSubtitles: DownloadedSubtitle[] = [];
    const seenSubPaths = new Set<string>();
    for (const sub of params.localSubtitles || []) {
      const resolved = path.resolve(sub.filePath);
      if (seenSubPaths.has(resolved)) continue;
      seenSubPaths.add(resolved);
      localSubtitles.push(sub);
    }

    await this.mpv.open({
      itemId: params.item.id,
      title,
      source,
      sourceMode,
      startSec: params.startSec,
      startPaused: params.startPaused,
      externalSubtitles: localSubtitles.map((s) => s.filePath),
    });

    // Register after open(): stopping the previous mpv emits 'exit', which resets tracking
    this.resetSubtitleTracking();
    for (const sub of localSubtitles) {
      this.injectedSubPaths.add(path.resolve(sub.filePath));
      if (sub.streamIndex !== undefined) {
        this.injectedSubPathsByIndex.set(sub.streamIndex, sub.filePath);
      }
    }
    this.activeSourceTranscoded = Boolean(params.localPath && params.transcoded);
    this.activeMediaItem = params.item;
    this.activePlaySessionId = crypto.randomUUID();
    await this.jellyfin
      .reportPlaybackStart({
        ItemId: params.item.id,
        MediaSourceId: params.item.mediaSourceId,
        PositionTicks: secondsToTicks(params.startSec),
        IsPaused: params.startPaused,
        PlaySessionId: this.activePlaySessionId,
        ...this.trackIndicesForReport(),
      })
      .catch(() => {});

    // Local and streaming playback both pick up Jellyfin external sidecars when online
    void this.syncNewExternalSubtitlesOnLaunch(params.item);
  }

  private async reportProgressTick(): Promise<void> {
    if (!this.activeMediaItem || !this.activePlaySessionId || !this.mpv.isRunning()) return;
    const p = this.mpv.getState();
    const positionTicks = secondsToTicks(p.positionSec);
    const runtimeTicks =
      this.activeMediaItem.runtimeTicks ||
      (p.durationSec > 0 ? secondsToTicks(p.durationSec) : undefined);

    let reportedOnline = false;
    if (this.jellyfin.getAccessToken()) {
      try {
        await this.jellyfin.reportPlaybackProgress({
          ItemId: this.activeMediaItem.id,
          MediaSourceId: this.activeMediaItem.mediaSourceId,
          PositionTicks: positionTicks,
          IsPaused: p.paused,
          PlaySessionId: this.activePlaySessionId,
          ...this.trackIndicesForReport(),
        });
        reportedOnline = true;
      } catch {
        reportedOnline = false;
      }
    }

    this.downloads.updateLocalProgress(this.activeMediaItem.id, {
      positionTicks,
      runtimeTicks,
      markDirty: !reportedOnline,
    });
  }

  private async reportStopped(itemId: string | null, positionSec: number): Promise<void> {
    if (!this.activePlaySessionId || !this.activeMediaItem) return;
    if (itemId && itemId !== this.activeMediaItem.id) return;
    const sid = this.activePlaySessionId;
    const item = this.activeMediaItem;
    const durationSec = this.mpv.getState().durationSec;
    this.activePlaySessionId = null;
    this.activeMediaItem = null;

    const positionTicks = secondsToTicks(positionSec);
    const runtimeTicks =
      item.runtimeTicks || (durationSec > 0 ? secondsToTicks(durationSec) : undefined);
    const reachedWatched = Boolean(
      runtimeTicks && runtimeTicks > 0 && positionTicks / runtimeTicks >= WATCHED_THRESHOLD_RATIO,
    );

    let reportedOnline = false;
    if (this.jellyfin.getAccessToken()) {
      try {
        await this.jellyfin.reportPlaybackStopped({
          ItemId: item.id,
          MediaSourceId: item.mediaSourceId,
          PositionTicks: positionTicks,
          PlaySessionId: sid,
        });
        reportedOnline = true;
      } catch {
        reportedOnline = false;
      }
    }

    this.downloads.updateLocalProgress(item.id, {
      positionTicks,
      runtimeTicks,
      played: reachedWatched || undefined,
      markDirty: !reportedOnline,
    });

    if (reportedOnline && reachedWatched && item.type === 'Episode') {
      void this.downloads.runSmartDownloadsPass().catch(() => {});
    }
  }

  private async stopPlaybackReporting(): Promise<void> {
    if (!this.activePlaySessionId || !this.activeMediaItem) return;
    const pos = this.mpv.getState().positionSec;
    await this.reportStopped(this.activeMediaItem.id, pos);
  }

  private clearScheduledCommand(): void {
    if (this.commandTimer) {
      clearTimeout(this.commandTimer);
      this.commandTimer = null;
    }
  }

  private emitState(): void {
    this.emit('state', this.getState());
  }
}
