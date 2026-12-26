import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { evaluatePlaybackRecommendation } from '../shared/connection-advisor';
import type { MpvHudAction } from '../shared/mpv-hud';
import { downloadEntryToMediaItem } from '../shared/offline-mode';
import { WATCHED_THRESHOLD_RATIO } from '../shared/smart-downloads';
import { isBitmapSubtitleCodec } from '../shared/subtitle-codecs';
import {
  SyncPlayEngine,
  reconnectDelayMs,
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
  selectPriorityEmbeddedTextSubtitles,
} from '../shared/subtitle-tracks';
import type {
  DownloadedSubtitle,
  MediaItem,
  MediaStreamInfo,
  PlaybackStoppedEvent,
  SyncPlayGroupInfo,
  SyncPlayState,
} from '../shared/types';
import type { DownloadManager } from './downloader';
import {
  parseSetSubtitleStreamIndexCommand,
  parseStreamIndex,
  type JellyfinClient,
  type JellyfinGeneralCommand,
  type JellyfinGroupStateUpdate,
  type JellyfinGroupUpdateEvent,
  type JellyfinPlayQueueUpdate,
  type JellyfinRawGroupInfo,
} from './jellyfin';
import type { MpvController, MpvExitReason } from './mpv';
import type { AppStorage } from './storage';
import type { TelemetryLogger } from './telemetry';

function formatSubtitleLabel(stream: MediaStreamInfo): string {
  return (
    stream.displayTitle ||
    stream.title ||
    (stream.language ? stream.language.toUpperCase() : `Track ${stream.index}`)
  );
}

export type MpvExitRoomSkipReason =
  | 'not_user_quit'
  | 'not_in_room'
  | 'mpv_transition'
  | 'loading_queue_item'
  | 'waiting_for_download'
  | 'player_running';

/**
 * Decide whether an mpv exit should make the user leave their SyncPlay room.
 * Only a direct user close (`q` / `Q` / window close) does; internal restarts, item/source
 * switches, download/stream prompts, EOF auto-close and crashes never do.
 */
export function shouldAutoLeaveRoomOnMpvExit(input: {
  reason: MpvExitReason | undefined;
  inRoom: boolean;
  mpvTransitionActive: boolean;
  loadingQueueItem: boolean;
  waitingForDownload: boolean;
  playerRunning: boolean;
}): { leave: true } | { leave: false; skipReason: MpvExitRoomSkipReason } {
  if (input.reason !== 'user-quit') return { leave: false, skipReason: 'not_user_quit' };
  if (!input.inRoom) return { leave: false, skipReason: 'not_in_room' };
  if (input.mpvTransitionActive) return { leave: false, skipReason: 'mpv_transition' };
  if (input.loadingQueueItem) return { leave: false, skipReason: 'loading_queue_item' };
  if (input.waitingForDownload) return { leave: false, skipReason: 'waiting_for_download' };
  // A replacement mpv is already up (e.g. a racing restart): the room is still in use.
  if (input.playerRunning) return { leave: false, skipReason: 'player_running' };
  return { leave: true };
}

export class SyncPlayManager extends EventEmitter {
  private readonly engine = new SyncPlayEngine();
  private state: SyncPlayState;
  private commandVersion = 0;
  private pendingCommand: SyncPlayServerCommand['Command'] | null = null;
  private queueVersion = 0;
  private queueLoad: Promise<void> | null = null;
  private bufferReport: Promise<void> | null = null;
  private clockSync: Promise<void> | null = null;
  private progressVersion = 0;
  private commandTimer: NodeJS.Timeout | null = null;
  private driftTimer: NodeJS.Timeout | null = null;
  private timeSyncTimer: NodeJS.Timeout | null = null;
  private groupPollTimer: NodeJS.Timeout | null = null;
  private progressTimer: NodeJS.Timeout | null = null;
  private reconnectRecoveryTimer: NodeJS.Timeout | null = null;

  private activePlaySessionId: string | null = null;
  private activeMediaItem: MediaItem | null = null;
  private inFlightStopPromise: Promise<void> | null = null;
  private allowedStreamItemIds = new Set<string>();
  private lastHardSeekMs = 0;
  private loadingQueueItem = false;
  // Sticky room tracking: bumped on room changes/resets so stale async callbacks abort cleanly.
  private roomVersion = 0;
  private creatingRoom = false;
  private recoveryAttempt = 0;
  private forceJoin = false;
  private joiningPlaying = false;
  private silentRejoinUntilMs = 0;
  private smoothRejoinUntilMs = 0;
  private recoveringReconnect = false;
  private activeRemoteSubIndex: number | null = null;
  private pendingRemoteSubIndex: number | null = null;
  private injectedSubPaths = new Set<string>();
  private injectedSubPathsByIndex = new Map<number, string>();
  /** Bumped on every remote subtitle request; stale async completions compare against it. */
  private subRequestSeq = 0;
  /** Tracks the in-flight target of rapid `j`/`J` presses while an external sub is fetching. */
  private pendingCycleSubTarget: number | 'no' | null = null;
  /** Last applied `Version` token per Jellyfin subtitle stream index. */
  private remoteSubVersions = new Map<number, string>();
  /** The playing file is a Watch Together transcode (bitmap subtitles were dropped). */
  private activeSourceTranscoded = false;
  private trackReportTimer: NodeJS.Timeout | null = null;
  private telemetry: TelemetryLogger | null = null;
  private lastDriftAction: 'none' | 'speed' | 'seek' = 'none';
  private lastDriftLogMs = 0;
  /** Holds off runDriftCheck() while a local mpv seek debounce or outgoing /SyncPlay/Seek is in flight. */
  private localSeekGuardUntilMs = 0;
  /** >0 while Watch Together itself is stopping/restarting mpv (item or source switch, Stop). */
  private mpvTransitionDepth = 0;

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

  setTelemetry(telemetry: TelemetryLogger | null): void {
    this.telemetry = telemetry;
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
      this.telemetry?.log('syncplay', 'syncplay.ws_state', {
        connected,
        isReconnect,
        inGroup: this.state.inGroup,
        groupId: this.state.groupId,
        reconnecting: this.state.reconnecting,
        shouldAutoRejoin: this.engine.shouldAutoRejoin(),
      });
      if (connected) {
        void this.downloads.syncDirtyProgress().catch(() => {});
        if (this.engine.shouldAutoRejoin() && (isReconnect || this.state.reconnecting)) {
          void this.handleReconnectRecovery();
        } else {
          this.state.reconnecting = false;
          void this.syncClock();
          void this.refreshGroups();
        }
      } else if (this.engine.shouldAutoRejoin()) {
        this.cancelRecovery();
        this.markDisconnected(false, true);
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
        if (this.state.reconnecting || this.loadingQueueItem) {
          this.telemetry?.log('syncplay', 'syncplay.out_suppressed', {
            action: paused ? 'pause' : 'play',
            reason: this.state.reconnecting ? 'reconnecting' : 'loading_queue_item',
          });
          return;
        }
        void (paused ? this.pause() : this.unpause()).catch(() => {});
      } else {
        void this.reportProgressTick();
      }
    });

    this.mpv.on('local-seek-start', () => {
      if (this.state.inGroup && !this.state.reconnecting && !this.loadingQueueItem) {
        this.localSeekGuardUntilMs = Math.max(this.localSeekGuardUntilMs, Date.now() + 600);
      }
    });

    this.mpv.on('user-seek', (positionSec: number) => {
      if (this.state.inGroup) {
        if (this.state.reconnecting || this.loadingQueueItem) {
          this.telemetry?.log('syncplay', 'syncplay.out_suppressed', {
            action: 'seek',
            positionSec: Math.round(positionSec * 10) / 10,
            reason: this.state.reconnecting ? 'reconnecting' : 'loading_queue_item',
          });
          return;
        }
        void this.seek(positionSec).catch(() => {});
      } else {
        void this.reportProgressTick();
      }
    });

    this.mpv.on('buffering', (buffering: boolean) => {
      if (!this.state.inGroup || !this.state.currentPlaylistItemId) return;
      const pState = this.mpv.getState();
      if (this.state.reconnecting || this.loadingQueueItem || pState.sourceMode === 'local') {
        if (buffering) {
          this.telemetry?.log('syncplay', 'syncplay.out_buffering_suppressed', {
            source: 'mpv_buffering',
            reason: this.state.reconnecting
              ? 'reconnecting'
              : this.loadingQueueItem
                ? 'loading_queue_item'
                : 'local_source',
            posSec: Math.round(pState.positionSec * 10) / 10,
            sourceMode: pState.sourceMode,
          });
        }
        return;
      }
      const payload = this.engine.buildReadyPayload({
        positionSec: pState.positionSec,
        isPlaying: !pState.paused,
        playlistItemId: this.state.currentPlaylistItemId,
        localNowMs: Date.now(),
      });
      if (buffering) {
        this.telemetry?.log('syncplay', 'syncplay.out_buffering', {
          source: 'mpv_buffering',
          posSec: Math.round(pState.positionSec * 10) / 10,
          isPlaying: !pState.paused,
          playlistItemId: this.state.currentPlaylistItemId,
        });
      } else {
        this.telemetry?.log('syncplay', 'syncplay.out_ready', {
          source: 'mpv_buffering_end',
          posSec: Math.round(pState.positionSec * 10) / 10,
          isPlaying: !pState.paused,
          playlistItemId: this.state.currentPlaylistItemId,
        });
      }
      // Keep Buffering and Ready in order even when recovery is faster than an HTTP round trip.
      const version = this.roomVersion;
      const isCurrent = () => version === this.roomVersion && !this.state.reconnecting &&
        payload.PlaylistItemId === this.state.currentPlaylistItemId;
      const send = async () => {
        if (!isCurrent()) return;
        try {
          if (buffering) await this.jellyfin.syncPlayBuffering(payload);
          else await this.jellyfin.syncPlayReady(payload);
        } catch {
          if (isCurrent()) this.retryRecovery();
        }
      };
      const report = this.bufferReport ? this.bufferReport.then(send) : send();
      this.bufferReport = report;
      void report.finally(() => {
        if (this.bufferReport === report) this.bufferReport = null;
      });
    });

    this.mpv.on('sub-track-changed', () => {
      this.handleLocalSubTrackChange();
    });

    this.mpv.on('audio-track-changed', () => {
      this.scheduleTrackReport();
    });

    this.mpv.on('hud-action', (action: MpvHudAction) => {
      if (action.type === 'sub-cycle') {
        void this.cycleSubtitleTrack(action.direction).catch(() => {});
      }
    });

    this.mpv.on(
      'exit',
      (info: {
        itemId: string | null;
        positionSec: number;
        durationSec?: number;
        ended?: boolean;
        reason?: MpvExitReason;
      }) => {
        this.handleMpvExitRoomMembership(info.reason);
        this.resetSubtitleTracking();
        const p = this.reportStopped(
          info.itemId,
          info.positionSec,
          info.durationSec ?? 0,
          Boolean(info.ended),
        );
        this.inFlightStopPromise = p;
        void p.finally(() => {
          if (this.inFlightStopPromise === p) {
            this.inFlightStopPromise = null;
          }
        });
      },
    );
  }

  /**
   * The user closed mpv directly (`q` / `Q` / window close) while in a room: leave the SyncPlay
   * group so partners and the app stop showing them as present. Internal restarts (item/source
   * switches, Stop commands, download/stream prompts) never trigger this.
   */
  private handleMpvExitRoomMembership(reason: MpvExitReason | undefined): void {
    const decision = shouldAutoLeaveRoomOnMpvExit({
      reason,
      inRoom: this.state.inGroup || Boolean(this.engine.getStickyGroupId()),
      mpvTransitionActive: this.mpvTransitionDepth > 0,
      loadingQueueItem: this.loadingQueueItem,
      waitingForDownload: Boolean(this.state.waitingForDownloadItem),
      playerRunning: this.mpv.isRunning(),
    });
    if (!decision.leave) {
      if (reason === 'user-quit' && decision.skipReason !== 'not_in_room') {
        this.telemetry?.log('syncplay', 'syncplay.mpv_quit_kept_room', {
          groupId: this.state.groupId,
          skipReason: decision.skipReason,
        });
      }
      return;
    }
    this.telemetry?.log('syncplay', 'syncplay.mpv_quit_leave', { groupId: this.state.groupId });
    void this.leaveGroup('Left room — player closed').catch(() => {});
  }

  syncClock(): Promise<void> {
    if (this.clockSync) return this.clockSync;
    const sync = this.sampleClock().finally(() => {
      if (this.clockSync === sync) this.clockSync = null;
    });
    this.clockSync = sync;
    return sync;
  }

  private async sampleClock(): Promise<void> {
    const version = this.roomVersion;
    if (!this.jellyfin.getAccessToken()) return;
    const samples: TimeSyncSample[] = [];
    for (let i = 0; i < 5; i++) {
      try {
        const t0 = Date.now();
        const res = await this.jellyfin.getUtcTime();
        if (version !== this.roomVersion) return;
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
    if (samples.length === 0 || version !== this.roomVersion) return;

    const agg = this.engine.updateTimeSync(samples);
    this.state.serverTimeOffsetMs = agg.offsetMs;
    this.state.rttMs = agg.rttMs;
    this.telemetry?.log('syncplay', 'syncplay.clock_sync', {
      offsetMs: Math.round(agg.offsetMs),
      rttMs: Math.round(agg.rttMs),
      samples: samples.length,
    });
    this.emitState();

    if (this.state.inGroup && !this.state.reconnecting) {
      void this.jellyfin.syncPlayPing(agg.rttMs).catch(() => this.retryRecovery());
    }
  }

  async refreshGroups(): Promise<SyncPlayGroupInfo[]> {
    if (!this.jellyfin.getAccessToken()) return [];
    const version = this.roomVersion;
    try {
      const needSessionEnrichment = !this.state.inGroup;
      const [rawGroups, sessions] = await Promise.all([
        this.jellyfin.syncPlayList(),
        needSessionEnrichment
          ? this.jellyfin.getSessions().catch(() => [])
          : Promise.resolve([]),
      ]);
      const selfName = this.storage.getSecrets().username;
      const groups = enrichSyncPlayGroups(rawGroups, sessions, selfName);
      this.state.availableGroups = groups;
      if (
        this.state.connected &&
        this.engine.shouldAutoRejoin() &&
        this.state.groupId &&
        !this.state.reconnecting &&
        !this.creatingRoom &&
        version === this.roomVersion &&
        !this.loadingQueueItem
      ) {
        const active = groups.find((g) => g.groupId === this.state.groupId);
        if (!active || !this.listedIn(active)) {
          this.telemetry?.log('syncplay', 'syncplay.list_reconcile', {
            outcome: active ? 'not_listed_in_poll' : 'missing_in_poll',
            groupId: this.state.groupId,
            listedCount: groups.length,
            activeParticipants: active?.participants.length ?? 0,
          });
          this.retryRecovery(true);
        }
      }
      this.emitState();
      return groups;
    } catch (err) {
      if (version === this.roomVersion && this.engine.shouldAutoRejoin()) {
        this.telemetry?.log('syncplay', 'syncplay.list_reconcile', {
          outcome: 'poll_error',
          groupId: this.state.groupId,
          error: err instanceof Error ? err.message : String(err),
        });
        this.retryRecovery();
      }
      return this.state.availableGroups;
    }
  }

  private cancelRecovery(): void {
    this.roomVersion++;
    this.clockSync = null;
    this.bufferReport = null;
    if (this.reconnectRecoveryTimer) clearTimeout(this.reconnectRecoveryTimer);
    this.reconnectRecoveryTimer = null;
    this.recoveringReconnect = false;
    this.clearScheduledCommand();
  }

  private markDisconnected(forceJoin = false, showOsd = false): void {
    if (!this.engine.shouldAutoRejoin() || !this.state.groupId) return;
    const wasReconnecting = this.state.reconnecting;
    this.forceJoin ||= forceJoin;
    this.clearScheduledCommand();
    this.state.reconnecting = true;
    this.state.correctionMode = 'none';
    this.state.lastEventMessage = 'Reconnecting to room…';
    void this.mpv.setSpeed(1.0).catch(() => {});
    this.emitState();
    if (showOsd && !wasReconnecting && this.mpv.isRunning()) {
      void this.mpv.showOsd('Watch Together · Reconnecting to room…', 3000);
    }
  }

  private retryRecovery(forceJoin = false): void {
    if (!this.engine.shouldAutoRejoin() || !this.state.groupId) return;
    this.markDisconnected(forceJoin);
    if (!this.state.connected || this.reconnectRecoveryTimer) return;
    const attempt = this.recoveryAttempt;
    const delay = reconnectDelayMs(this.recoveryAttempt++);
    this.telemetry?.log('syncplay', 'syncplay.rejoin_scheduled', {
      groupId: this.state.groupId,
      attempt,
      delayMs: delay,
      forceJoin: this.forceJoin,
    });
    this.reconnectRecoveryTimer = setTimeout(() => {
      this.reconnectRecoveryTimer = null;
      void this.handleReconnectRecovery();
    }, delay);
  }

  private finishRecovery(): void {
    const attempts = this.recoveryAttempt;
    if (this.reconnectRecoveryTimer) clearTimeout(this.reconnectRecoveryTimer);
    this.reconnectRecoveryTimer = null;
    this.recoveryAttempt = 0;
    this.forceJoin = false;
    this.state.reconnecting = false;
    this.state.lastEventMessage = 'Reconnected to room';
    this.telemetry?.log('syncplay', 'syncplay.rejoin_done', {
      groupId: this.state.groupId,
      attempts,
      groupState: this.state.groupState,
    });
    this.emitState();
    void this.mpv.showOsd('Watch Together · Reconnected', 1800);
  }

  private listedIn(group: SyncPlayGroupInfo): boolean {
    const name = this.storage.getSecrets().username?.trim().toLowerCase();
    return Boolean(name && group.participants.some((p) => p.trim().toLowerCase() === name));
  }

  /**
   * Recover an active sticky SyncPlay session after a WebSocket drop, Wi-Fi blip,
   * timeout, or involuntary server drop (NotInGroup / GroupLeft) while !intentionalLeave:
   * 1. Re-sync NTP server clock so offset & RTT are fresh.
   * 2. Check GET /SyncPlay/List — if network fails, retry with exponential backoff (1s->2s->4s->8s).
   * 3. If the room genuinely ended (missing from a valid 200 list), clean up cleanly.
   * 4. If dropped from participants (or item changed while offline), silently re-join without
   *    forcing a room-wide Pause/Buffering stutter.
   * 5. Otherwise align local mpv smoothly to the live server-estimated position BEFORE sending Ready.
   */
  async handleReconnectRecovery(): Promise<void> {
    const gid = this.engine.getStickyGroupId() || this.state.groupId;
    if (!gid || !this.engine.shouldAutoRejoin()) {
      this.state.reconnecting = false;
      this.emitState();
      return;
    }
    if (this.recoveringReconnect || !this.state.connected) return;

    if (this.reconnectRecoveryTimer) {
      clearTimeout(this.reconnectRecoveryTimer);
      this.reconnectRecoveryTimer = null;
    }

    const version = this.roomVersion;
    const isCurrent = () =>
      version === this.roomVersion &&
      this.engine.shouldAutoRejoin() &&
      this.state.groupId === gid;

    this.recoveringReconnect = true;
    this.telemetry?.log('syncplay', 'syncplay.rejoin_start', {
      groupId: gid,
      attempt: this.recoveryAttempt,
      forceJoin: this.forceJoin,
    });
    try {
      const [listed, sessions] = await Promise.all([
        this.jellyfin.syncPlayList(),
        this.jellyfin.getSessions().catch(() => []),
        this.syncClock().catch(() => {}),
      ]);
      if (!isCurrent()) return;

      const groups = enrichSyncPlayGroups(listed, sessions, this.storage.getSecrets().username);
      this.state.availableGroups = groups;
      const match = groups.find((g) => g.groupId === gid);

      if (!match) {
        this.telemetry?.log('syncplay', 'syncplay.list_reconcile', {
          outcome: 'room_ended',
          groupId: gid,
          listedCount: groups.length,
        });
        this.engine.markRoomEnded();
        this.resetRoom('SyncPlay room ended');
        void this.mpv.showOsd('Watch Together · Room ended', 2000);
        return;
      }

      this.state.groupName = match.groupName || this.state.groupName;
      this.state.groupState = match.state;
      this.state.participants = match.participants;

      const itemChangedWhileOffline = Boolean(
        match.currentItemId &&
          this.state.currentItemId &&
          match.currentItemId !== this.state.currentItemId,
      );
      const isListed = this.listedIn(match);

      if (this.forceJoin || !isListed || itemChangedWhileOffline) {
        this.telemetry?.log('syncplay', 'syncplay.list_reconcile', {
          outcome: 'rejoin_join',
          groupId: gid,
          groupState: match.state,
          forceJoin: this.forceJoin,
          isListed,
          itemChangedWhileOffline,
          participants: match.participants.length,
        });
        this.joiningPlaying = match.state === 'Playing';
        this.silentRejoinUntilMs = Date.now() + 12_000;
        await this.jellyfin.syncPlayJoin(gid);
        if (!isCurrent()) return;
        this.smoothRejoinUntilMs = Date.now() + 8_000;
      } else if (this.mpv.isRunning()) {
        this.telemetry?.log('syncplay', 'syncplay.list_reconcile', {
          outcome: 'still_member_align',
          groupId: gid,
          groupState: match.state,
          participants: match.participants.length,
        });
        await this.alignLocalPlayerBeforeReady(match.state, version);
        if (!isCurrent()) return;
      } else {
        this.telemetry?.log('syncplay', 'syncplay.list_reconcile', {
          outcome: 'still_member_idle',
          groupId: gid,
          groupState: match.state,
          participants: match.participants.length,
        });
      }

      void this.jellyfin.syncPlayPing(this.state.rttMs).catch(() => {});
      if (isCurrent()) {
        this.finishRecovery();
      }
    } catch (err) {
      if (isCurrent()) {
        this.telemetry?.log('syncplay', 'syncplay.list_reconcile', {
          outcome: 'error',
          groupId: gid,
          error: err instanceof Error ? err.message : String(err),
        });
        this.retryRecovery();
      }
    } finally {
      if (version === this.roomVersion) {
        this.recoveringReconnect = false;
      }
    }
  }

  private async alignLocalPlayerBeforeReady(
    groupState: SyncPlayState['groupState'],
    version: number,
  ): Promise<void> {
    const commandVersion = this.commandVersion;
    const p = this.mpv.getState();
    const playlistItemId =
      this.state.currentPlaylistItemId || this.engine.getTimeline().playlistItemId;
    const isCurrent = () =>
      this.roomVersion === version &&
      this.commandVersion === commandVersion &&
      this.engine.shouldAutoRejoin() &&
      this.mpv.isRunning();

    if (groupState === 'Paused') {
      if (!p.paused) {
        await this.mpv.setPause(true, true).catch(() => {});
      }
      await this.mpv.setSpeed(1.0).catch(() => {});
    } else if (groupState === 'Playing') {
      const decision = this.engine.checkDrift(p.positionSec, Date.now());
      if (Math.abs(decision.driftSec) > 0.35) {
        this.lastHardSeekMs = Date.now();
        await this.mpv.setSpeed(1.0).catch(() => {});
        if (!isCurrent()) return;
        await this.mpv.seek(decision.targetPositionSec, true).catch(() => {});
      }
      if (!isCurrent()) return;
      if (this.mpv.getState().paused) {
        await this.mpv.setPause(false, true).catch(() => {});
      }
      if (typeof this.mpv.waitForDecode === 'function') {
        await this.mpv.waitForDecode(1500).catch(() => {});
      }
    }

    if (!isCurrent() || !playlistItemId) return;
    const updatedP = this.mpv.getState();
    this.telemetry?.log('syncplay', 'syncplay.out_ready', {
      source: 'reconnect_align',
      posSec: Math.round(updatedP.positionSec * 10) / 10,
      isPlaying: groupState === 'Playing' && !updatedP.paused,
      playlistItemId,
    });
    await this.jellyfin.syncPlayReady(
      this.engine.buildReadyPayload({
        positionSec: updatedP.positionSec,
        isPlaying: groupState === 'Playing' && !updatedP.paused,
        playlistItemId,
        localNowMs: Date.now(),
      }),
    );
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

    // Prefer unsynced local resume position when offline progress is pending,
    // but never resume at the end of a completed/watched item.
    const localResumeTicks =
      local && !local.played && typeof local.resumePositionTicks === 'number'
        ? local.resumePositionTicks
        : 0;
    const resumeTicks =
      local?.resumeDirty && !local.played && typeof local.resumePositionTicks === 'number'
        ? local.resumePositionTicks
        : !item.played && item.playbackPositionTicks && item.playbackPositionTicks > 0
          ? item.playbackPositionTicks
          : localResumeTicks;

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
      const advice = evaluatePlaybackRecommendation({ ...item, measuredMbps: mbps });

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

    if (targetGroup && this.state.groupId !== targetGroup.groupId) {
      await this.joinGroup(targetGroup.groupId, opts.allowStreamFallback);
      if (this.state.reconnecting || this.state.groupId !== targetGroup.groupId) return this.getState();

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
      this.creatingRoom = true;
      const version = this.roomVersion;
      const created = await this.jellyfin.syncPlayNew('Watch Together').finally(() => {
        this.creatingRoom = false;
      });
      if (version !== this.roomVersion) return this.getState();
      this.engine.enterRoom(created.GroupId);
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
    if (this.state.groupId && this.state.groupId !== groupId) {
      await this.leaveGroup();
    }
    this.cancelRecovery();
    const version = this.roomVersion;
    const found = this.state.availableGroups.find((g) => g.groupId === groupId);
    this.engine.enterRoom(groupId);
    this.state.inGroup = true;
    this.state.reconnecting = false;
    this.state.groupId = groupId;
    this.state.groupName = found?.groupName || 'Watch Together';
    this.state.participants = found?.participants || [];
    this.state.groupState = found?.state || 'Idle';
    this.state.lastEventMessage = `Joined ${this.state.groupName}`;
    this.joiningPlaying = found?.state === 'Playing';
    if (allowStreamFallback && found?.currentItemId) {
      this.allowedStreamItemIds.add(found.currentItemId);
    }
    this.emitState();
    void this.syncClock();
    try {
      await this.jellyfin.syncPlayJoin(groupId);
      if (version !== this.roomVersion) return this.getState();
      const groups = await this.refreshGroups();
      const listed = groups.find((g) => g.groupId === groupId);
      if (version === this.roomVersion && listed && !this.state.currentPlaylistItemId) {
        this.state.groupName = listed.groupName;
        this.state.participants = listed.participants;
        this.state.groupState = listed.state;
        this.joiningPlaying ||= listed.state === 'Playing';
        this.emitState();
      }
      void this.jellyfin.syncPlayPing(this.state.rttMs).catch(() => {});
    } catch {
      if (version === this.roomVersion && this.engine.shouldAutoRejoin()) {
        this.retryRecovery(true);
      }
    }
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

  async leaveGroup(message = 'Left Watch Together room'): Promise<void> {
    const joined = this.state.inGroup || Boolean(this.engine.getStickyGroupId());
    this.engine.markIntentionalLeave();
    this.resetRoom(message);
    if (joined) await this.jellyfin.syncPlayLeave().catch(() => {});
    void this.refreshGroups();
  }

  /**
   * Stop the player cleanly and await completion of reportPlaybackStopped
   * so Jellyfin and the renderer receive accurate final playback progress.
   */
  async stopPlayer(): Promise<void> {
    if (this.state.inGroup) {
      await this.leaveGroup();
    }
    await this.mpv.stop();
    if (this.inFlightStopPromise) {
      await this.inFlightStopPromise;
    } else if (this.activePlaySessionId && this.activeMediaItem) {
      await this.stopPlaybackReporting();
    }
  }

  private resetRoom(message: string): void {
    const prevGroupId = this.state.groupId;
    this.cancelRecovery();
    this.creatingRoom = false;
    this.forceJoin = false;
    this.joiningPlaying = false;
    this.silentRejoinUntilMs = 0;
    this.smoothRejoinUntilMs = 0;
    this.recoveryAttempt = 0;
    this.lastDriftAction = 'none';
    this.lastHardSeekMs = 0;
    this.queueVersion++;
    this.localSeekGuardUntilMs = 0;
    if (prevGroupId) {
      this.telemetry?.log('syncplay', 'syncplay.room_reset', {
        prevGroupId,
        message,
      });
    }
    void this.mpv.setSpeed(1.0).catch(() => {});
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
    this.state.lastEventMessage = message;
    this.emitState();
  }

  async pause(): Promise<void> {
    this.telemetry?.log('syncplay', 'syncplay.out_pause', {
      inGroup: this.state.inGroup,
      reconnecting: this.state.reconnecting,
      posSec: Math.round(this.mpv.getState().positionSec * 10) / 10,
    });
    if (this.state.inGroup) {
      await this.jellyfin.syncPlayPause().catch(() => this.retryRecovery());
    } else {
      await this.mpv.setPause(true, false);
    }
  }

  async unpause(): Promise<void> {
    this.telemetry?.log('syncplay', 'syncplay.out_play', {
      inGroup: this.state.inGroup,
      reconnecting: this.state.reconnecting,
      posSec: Math.round(this.mpv.getState().positionSec * 10) / 10,
    });
    if (this.state.inGroup) {
      await this.jellyfin.syncPlayUnpause().catch(() => this.retryRecovery());
    } else {
      await this.mpv.setPause(false, false);
    }
  }

  async seek(positionSec: number): Promise<void> {
    this.telemetry?.log('syncplay', 'syncplay.out_seek', {
      inGroup: this.state.inGroup,
      targetSec: Math.round(positionSec * 10) / 10,
      prevSec: Math.round(this.mpv.getState().positionSec * 10) / 10,
    });
    if (this.state.inGroup) {
      // Prevent runDriftCheck() from snapping mpv back to the old timeline while
      // POST /SyncPlay/Seek is in flight across WAN before Jellyfin echoes Seek back.
      this.localSeekGuardUntilMs = Math.max(this.localSeekGuardUntilMs, Date.now() + 2500);
      await this.jellyfin.syncPlaySeek(secondsToTicks(positionSec)).catch(() => this.retryRecovery());
    } else {
      await this.mpv.seek(positionSec, false);
    }
  }

  private async handleGroupUpdate(evt: JellyfinGroupUpdateEvent): Promise<void> {
    if (this.state.groupId && evt.GroupId && evt.GroupId !== this.state.groupId) return;
    if (!this.state.inGroup && evt.Type !== 'GroupJoined') return;
    this.logIncomingGroupUpdate(evt);
    if (evt.Type === 'GroupJoined') {
      if (this.engine.isIntentionalLeave()) return;
      const info = evt.Data as JellyfinRawGroupInfo;
      this.engine.enterRoom(info.GroupId);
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
      const prevState = this.state.groupState;
      this.state.groupState = upd.State;
      this.state.lastEventMessage = upd.Reason ? `${upd.State} (${upd.Reason})` : upd.State;
      if (upd.State === 'Waiting' || upd.State === 'Paused' || upd.State === 'Idle') {
        // Freeze the timeline while waiting/paused so drift checks cannot extrapolate from a
        // stale pre-buffer anchor, and cancel any pending future Unpause timer on Waiting.
        this.engine.suspendTimeline();
        if (this.pendingCommand === 'Unpause' || upd.State === 'Idle') {
          this.clearScheduledCommand();
        }
        this.state.driftSec = 0;
        this.state.correctionMode = 'none';
        this.lastDriftAction = 'none';
        if (this.mpv.isRunning() && Math.abs(this.mpv.getState().speed - 1.0) > 0.005) {
          void this.mpv.setSpeed(1.0).catch(() => {});
        }
      } else if (
        upd.State === 'Playing' &&
        prevState === 'Waiting' &&
        !this.engine.getTimeline().isPlaying &&
        this.commandTimer === null &&
        this.mpv.isRunning()
      ) {
        const p = this.mpv.getState();
        if (!p.paused) {
          // Jellyfin occasionally transitions Waiting -> Playing (Ready) without sending a
          // separate Unpause command; anchor cleanly at the current position instead of
          // extrapolating against a stale pre-buffer timeline.
          this.engine.resumeTimelineAt(p.positionSec, Date.now());
        }
      }
      this.emitState();
      return;
    }

    if (evt.Type === 'GroupLeft' || evt.Type === 'NotInGroup' || evt.Type === 'GroupDoesNotExist') {
      // Never kick the user out on an involuntary server drop while !intentionalLeave.
      if (this.engine.shouldAutoRejoin() && this.state.groupId) {
        this.markDisconnected(true, true);
        if (this.state.connected) {
          void this.handleReconnectRecovery();
        }
        return;
      }
      this.resetRoom(evt.Type === 'GroupDoesNotExist' ? 'SyncPlay room ended' : 'Left Watch Together room');
      void this.refreshGroups();
      return;
    }

    if (evt.Type === 'PlayQueue') {
      if (this.engine.isIntentionalLeave() || !this.state.inGroup) return;
      const queue = evt.Data as JellyfinPlayQueueUpdate;
      const current = queue.Playlist?.[queue.PlayingItemIndex];
      if (!current) return;

      this.clearScheduledCommand();
      this.state.currentItemId = current.ItemId;
      this.state.currentPlaylistItemId = current.PlaylistItemId;
      this.engine.setTimelineFromQueue({
        playlistItemId: current.PlaylistItemId,
        startPositionTicks: queue.StartPositionTicks || 0,
        isPlaying: Boolean(queue.IsPlaying),
        localNowMs: Date.now(),
      });
      this.emitState();

      await this.loadQueueItemIntoMpv(
        current.ItemId,
        current.PlaylistItemId,
        Boolean(queue.IsPlaying),
      );
    }
  }

  private logIncomingGroupUpdate(evt: JellyfinGroupUpdateEvent): void {
    if (!this.telemetry) return;
    const base: Record<string, unknown> = {
      type: evt.Type,
      groupId: evt.GroupId,
    };
    if (evt.Type === 'GroupJoined' && evt.Data && typeof evt.Data === 'object') {
      const info = evt.Data as JellyfinRawGroupInfo;
      base.groupName = info.GroupName;
      base.state = info.State;
      base.participants = info.Participants;
    } else if (evt.Type === 'UserJoined' || evt.Type === 'UserLeft') {
      base.member = String(evt.Data || '');
    } else if (evt.Type === 'StateUpdate' && evt.Data && typeof evt.Data === 'object') {
      const upd = evt.Data as JellyfinGroupStateUpdate;
      base.state = upd.State;
      base.reason = upd.Reason;
    } else if (evt.Type === 'PlayQueue' && evt.Data && typeof evt.Data === 'object') {
      const q = evt.Data as JellyfinPlayQueueUpdate;
      const cur = q.Playlist?.[q.PlayingItemIndex];
      base.reason = q.Reason;
      base.isPlaying = Boolean(q.IsPlaying);
      base.startSec = Math.round(ticksToSeconds(q.StartPositionTicks || 0) * 10) / 10;
      base.itemId = cur?.ItemId;
      base.playlistItemId = cur?.PlaylistItemId;
    } else if (
      evt.Type === 'NotInGroup' ||
      evt.Type === 'GroupLeft' ||
      evt.Type === 'GroupDoesNotExist'
    ) {
      base.inGroup = this.state.inGroup;
      base.reconnecting = this.state.reconnecting;
      base.shouldAutoRejoin = this.engine.shouldAutoRejoin();
    }
    this.telemetry.log('syncplay', 'syncplay.group_update', base);
  }

  private async loadQueueItemIntoMpv(
    itemId: string,
    playlistItemId: string,
    isPlaying: boolean,
  ): Promise<void> {
    // A newer playlist can arrive while mpv is opening. Serialize opens and skip obsolete loads.
    const version = ++this.queueVersion;
    const room = this.roomVersion;
    const isCurrent = () => version === this.queueVersion && room === this.roomVersion &&
      this.state.inGroup && this.state.currentPlaylistItemId === playlistItemId;
    this.loadingQueueItem = true;
    const load = (this.queueLoad ?? Promise.resolve()).then(async () => {
      if (isCurrent()) await this.prepareQueueItem(itemId, playlistItemId, isPlaying, isCurrent);
    });
    this.queueLoad = load;
    try {
      await load;
    } finally {
      if (this.queueLoad === load) {
        this.queueLoad = null;
        this.loadingQueueItem = false;
      }
    }
  }

  private async prepareQueueItem(
    itemId: string,
    playlistItemId: string,
    isPlaying: boolean,
    isCurrent: () => boolean,
  ): Promise<void> {
    try {
      const local = this.downloads.findCompletedByItemId(itemId);
      const item = await this.jellyfin.getItem(itemId, { mediaSourceId: local?.mediaSourceId });
      if (!isCurrent()) return;
      this.state.currentItemTitle =
        item.type === 'Episode' && item.seriesName
          ? `${item.seriesName} — ${item.name}`
          : item.name;
      this.emitState();

      if (!local && !this.allowedStreamItemIds.has(itemId)) {
        const mbps = await this.jellyfin.measureThroughputMbps(item.id);
        if (!isCurrent()) return;
        const advice = evaluatePlaybackRecommendation({ ...item, measuredMbps: mbps });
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
      const getLiveTargetSec = () =>
        ticksToSeconds(this.engine.estimateServerPositionTicks(Date.now()));
      const isSilentRejoin =
        isPlaying || this.joiningPlaying || Date.now() < this.silentRejoinUntilMs;

      // Never send Buffering when joining/rejoining an already-playing room or playing a local file —
      // sending Buffering tells Jellyfin to Pause the entire room and stutters the partner's playback.
      if (!local && !isSilentRejoin) {
        const bufTargetSec = getLiveTargetSec();
        this.telemetry?.log('syncplay', 'syncplay.out_buffering', {
          source: 'queue_load',
          posSec: Math.round(bufTargetSec * 10) / 10,
          isPlaying,
          playlistItemId,
        });
        await this.jellyfin
          .syncPlayBuffering(
            this.engine.buildReadyPayload({
              positionSec: bufTargetSec,
              isPlaying,
              playlistItemId,
              localNowMs: Date.now(),
            }),
          )
          .catch(() => {});
      } else {
        const silentRemainingMs = Math.max(0, this.silentRejoinUntilMs - Date.now());
        this.telemetry?.log('syncplay', 'syncplay.out_buffering_suppressed', {
          source: 'queue_load',
          reason: local
            ? 'local_source'
            : silentRemainingMs > 0
              ? 'silent_rejoin_window'
              : this.joiningPlaying
                ? 'joining_playing'
                : 'already_playing',
          local: Boolean(local),
          silentRejoinRemainingMs: silentRemainingMs || undefined,
          playlistItemId,
        });
      }

      if (!isCurrent()) return;
      const mpvState = this.mpv.getState();
      if (!mpvState.running || mpvState.itemId !== itemId) {
        const initialSec = getLiveTargetSec();
        await this.openMediaInMpv({
          item,
          localPath: local?.filePath,
          localSubtitles: local?.subtitles,
          transcoded: Boolean(local && local.quality !== 'original'),
          startSec: initialSec,
          startPaused: true,
        });
        if (!isCurrent()) return;
        await this.mpv.waitUntilReady(15_000);
      }

      // Commands may have changed the timeline while metadata or mpv was loading.
      if (!isCurrent()) return;
      const shouldPlay = () => this.engine.getTimeline().isPlaying && this.commandTimer === null;
      if (!shouldPlay() && !this.mpv.getState().paused) {
        await this.mpv.setPause(true, true);
      }
      if (!isCurrent()) return;
      const liveSec = getLiveTargetSec();
      if (Math.abs(this.mpv.getState().positionSec - liveSec) > 0.35) {
        this.lastHardSeekMs = Date.now();
        await this.mpv.seek(liveSec, true);
      }
      if (!isCurrent()) return;
      if (shouldPlay() && this.mpv.getState().paused) {
        await this.mpv.setPause(false, true);
      }
      if (typeof this.mpv.waitForDecode === 'function') {
        await this.mpv.waitForDecode(1500).catch(() => {});
      }
      if (!isCurrent() || !this.mpv.isRunning()) return;
      isPlaying = shouldPlay();

      // Signal Ready ONLY AFTER local player is positioned at the live group timestamp
      const finalPosSec = this.mpv.isRunning() ? this.mpv.getState().positionSec : getLiveTargetSec();
      const readyPayload = this.engine.buildReadyPayload({
        positionSec: finalPosSec,
        isPlaying,
        playlistItemId,
        localNowMs: Date.now(),
      });
      this.telemetry?.log('syncplay', 'syncplay.out_ready', {
        source: 'queue_load',
        posSec: Math.round(finalPosSec * 10) / 10,
        isPlaying,
        playlistItemId,
        local: Boolean(local),
      });
      await this.jellyfin.syncPlayReady(readyPayload).catch(() => {
        if (isCurrent()) this.retryRecovery();
      });
      if (!isCurrent()) return;
      this.joiningPlaying = false;
      if (isSilentRejoin) {
        this.smoothRejoinUntilMs = Date.now() + 8_000;
      }
      await this.mpv.showOsd(
        local ? 'Watch Together · Playing local copy' : 'Watch Together · Streaming',
      );
    } catch (err) {
      if (!isCurrent()) return;
      this.state.lastEventMessage =
        err instanceof Error ? `Playback error: ${err.message}` : String(err);
      this.emitState();

    }
  }

  private handleSyncCommand(cmd: SyncPlayServerCommand): void {
    if (!this.state.inGroup || cmd.GroupId !== this.state.groupId) return;
    if (cmd.PlaylistItemId && this.state.currentPlaylistItemId &&
        cmd.PlaylistItemId !== this.state.currentPlaylistItemId) return;
    this.localSeekGuardUntilMs = 0;
    const plan = this.engine.applyCommand(cmd, Date.now());
    this.clearScheduledCommand();
    const version = this.commandVersion;
    const isCurrent = () => this.commandVersion === version;
    this.pendingCommand = cmd.Command;

    const pNow = this.mpv.getState();
    this.telemetry?.log('syncplay', 'syncplay.command_in', {
      cmd: cmd.Command,
      groupId: cmd.GroupId,
      when: cmd.When,
      targetSec:
        plan.targetPositionSec !== null
          ? Math.round(plan.targetPositionSec * 100) / 100
          : undefined,
      delayMs: Math.round(plan.delayMs),
      curPosSec: Math.round(pNow.positionSec * 100) / 100,
      mpvRunning: pNow.running,
      mpvPaused: pNow.paused,
    });

    const execute = async () => {
      this.commandTimer = null;
      if (!isCurrent()) return;
      if (plan.command === 'Stop') this.queueVersion++;
      if (!this.mpv.isRunning()) return;
      if (this.loadingQueueItem && plan.command !== 'Stop' &&
          this.state.currentItemId !== this.mpv.getState().itemId) return;

      if (plan.command === 'Unpause') {
        if (plan.targetPositionSec !== null) {
          // Timers can fire late when the machine wakes or the event loop was busy.
          plan.targetPositionSec += Math.max(0, Date.now() - plan.executeAtLocalMs) / 1000;
          const pCur = this.mpv.getState();
          const overshootSec = pCur.positionSec - plan.targetPositionSec;
          // On HTTP streams, a tiny backward seek right after buffering risks flushing a
          // fragile cache; let smooth speed-nudge absorb <= 1.0s overshoot instead.
          const absorbViaSpeed =
            pCur.sourceMode === 'stream' && overshootSec > 0 && overshootSec <= 1.0;
          if (Math.abs(overshootSec) > 0.35 && !absorbViaSpeed) {
            await this.mpv.seek(plan.targetPositionSec, true).catch(() => {});
            if (!isCurrent()) return;
          }
        }
        await this.mpv.setSpeed(1.0).catch(() => {});
        if (!isCurrent()) return;
        await this.mpv.setPause(false, true).catch(() => {});
        if (!isCurrent()) return;
        this.state.groupState = 'Playing';
        this.state.lastEventMessage = 'Playing in sync';
        this.emitState();
        void this.mpv.showOsd('Watch Together · Playing', 1500);
      } else if (plan.command === 'Pause') {
        await this.mpv.setPause(true, true).catch(() => {});
        if (!isCurrent()) return;
        await this.mpv.setSpeed(1.0).catch(() => {});
        if (!isCurrent()) return;
        if (plan.targetPositionSec !== null) {
          const cur = this.mpv.getState().positionSec;
          if (Math.abs(cur - plan.targetPositionSec) > 0.35) {
            await this.mpv.seek(plan.targetPositionSec, true).catch(() => {});
            if (!isCurrent()) return;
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
          // Skip redundant echo-seek when mpv is already at the target position (e.g. local
          // user seek echoed back by Jellyfin) to avoid unnecessary HTTP range resets.
          const cur = this.mpv.getState().positionSec;
          if (Math.abs(cur - plan.targetPositionSec) > 0.35) {
            await this.mpv.seek(plan.targetPositionSec, true).catch(() => {});
            if (!isCurrent()) return;
          }
          await this.mpv.setSpeed(1.0).catch(() => {});
          if (!isCurrent()) return;
          const timeline = this.engine.getTimeline();
          if (this.state.currentPlaylistItemId) {
            this.telemetry?.log('syncplay', 'syncplay.out_ready', {
              source: 'seek_ack',
              posSec: Math.round(plan.targetPositionSec * 10) / 10,
              isPlaying: timeline.isPlaying,
              playlistItemId: this.state.currentPlaylistItemId,
            });
            await this.jellyfin
              .syncPlayReady(
                this.engine.buildReadyPayload({
                  positionSec: plan.targetPositionSec,
                  isPlaying: timeline.isPlaying,
                  playlistItemId: this.state.currentPlaylistItemId,
                  localNowMs: Date.now(),
                }),
              )
              .catch(() => {
                if (isCurrent()) this.retryRecovery();
              });
            if (!isCurrent()) return;
          }
          void this.mpv.showOsd('Watch Together · Synced seek', 1200);
        }
      } else if (plan.command === 'Stop') {
        this.mpvTransitionDepth++;
        await this.mpv.stop().catch(() => {});
        this.mpvTransitionDepth--;
        if (!isCurrent()) return;
        this.state.groupState = 'Idle';
        this.state.driftSec = 0;
        this.state.correctionMode = 'none';
        this.emitState();
      }
    };

    const run = () => {
      void execute().finally(() => {
        if (isCurrent()) this.pendingCommand = null;
      });
    };

    if (plan.delayMs <= 15) {
      run();
    } else {
      // If a future-scheduled Unpause arrives while mpv is already playing (e.g. right after
      // paused-for-cache clears), hold playback paused until `When` so mpv doesn't run past
      // targetPositionSec and force a cache-flushing backward seek when the timer fires.
      if (plan.command === 'Unpause' && pNow.running && !pNow.paused) {
        void this.mpv.setPause(true, true).catch(() => {});
        void this.mpv.setSpeed(1.0).catch(() => {});
      }
      this.commandTimer = setTimeout(run, plan.delayMs);
    }
  }

  private async runDriftCheck(): Promise<void> {
    if (!this.state.inGroup || this.state.reconnecting || !this.mpv.isRunning()) return;
    const nowMs = Date.now();
    const version = this.commandVersion;
    if (
      this.loadingQueueItem || this.pendingCommand ||
      nowMs < this.localSeekGuardUntilMs ||
      (typeof this.mpv.hasPendingLocalSeek === 'function' && this.mpv.hasPendingLocalSeek())
    ) {
      return;
    }
    const p = this.mpv.getState();
    if (
      p.paused ||
      p.buffering ||
      this.commandTimer !== null ||
      this.state.groupState !== 'Playing'
    ) {
      if (this.state.correctionMode !== 'none' || this.state.driftSec !== 0) {
        this.state.correctionMode = 'none';
        this.state.driftSec = 0;
        this.lastDriftAction = 'none';
        this.emitState();
      }
      return;
    }

    const smoothRejoin = nowMs < this.smoothRejoinUntilMs;
    const decision = this.engine.checkDrift(p.positionSec, nowMs, smoothRejoin);
    const driftMs = Math.round(decision.driftSec * 1000);
    const expectedSec = Math.round(decision.targetPositionSec * 1000) / 1000;
    const actualSec = Math.round(p.positionSec * 1000) / 1000;

    this.state.driftSec = Math.round(decision.driftSec * 1000) / 1000;
    this.state.correctionMode = decision.action;

    const actionChanged = decision.action !== this.lastDriftAction;
    let seekPerformed = false;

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
        seekPerformed = true;
        await this.mpv.setSpeed(1.0).catch(() => {});
        const current = this.mpv.getState();
        if (version !== this.commandVersion || current.paused || current.buffering ||
            Date.now() < this.localSeekGuardUntilMs || this.state.groupState !== 'Playing') return;
        await this.mpv.seek(decision.targetPositionSec, true).catch(() => {});
      }
    }

    if (version !== this.commandVersion) return;
    if (
      seekPerformed ||
      actionChanged ||
      (decision.action === 'speed' && nowMs - this.lastDriftLogMs >= 5000)
    ) {
      this.lastDriftLogMs = nowMs;
      this.telemetry?.log('syncplay', seekPerformed ? 'syncplay.drift_seek' : 'syncplay.drift', {
        expectedSec,
        actualSec,
        driftMs,
        action: decision.action,
        targetSpeed: decision.targetSpeed,
        smoothRejoin: smoothRejoin || undefined,
      });
    }
    this.lastDriftAction = decision.action;

    this.emitState();
  }

  async handleGeneralCommand(cmd: JellyfinGeneralCommand): Promise<void> {
    const audio = parseStreamIndex(cmd, 'SetAudioStreamIndex');
    if (audio.matched) {
      const p = this.mpv.getState();
      const item = this.activeMediaItem;
      if (!item || !p.running || item.id !== p.itemId || audio.index < 0) return;
      const matches = p.tracks.filter((track) =>
        mapMpvAudioToJellyfinIndex(track, item.streams, p.tracks) === audio.index);
      if (matches.length === 1 && matches[0].id !== p.activeAudioId) {
        await this.mpv.setAudioTrack(matches[0].id).catch(() => {});
      }
      return;
    }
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
      const isStream = this.mpv.getState().sourceMode === 'stream';

      // 1. Embedded tracks already inside a local file (or bitmap tracks that cannot be
      //    extracted as text): select them directly. For HTTP streams, avoid selecting an
      //    embedded text track directly because mpv's `reselect_demux_stream` triggers a
      //    refresh seek that discards the entire forward video cache.
      const embeddedFallback = !stream.isExternal
        ? findEmbeddedMpvSubTrack(stream, item.streams, this.mpv.getState().tracks, {
            transcoded: this.activeSourceTranscoded,
          })
        : undefined;
      if (embeddedFallback && (!isStream || isBitmapSubtitleStream(stream))) {
        await this.mpv.setSubTrack(embeddedFallback.id);
        if (!isCurrent()) return;
        this.markRemoteSubtitleActive(index, label);
        return;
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
      const downloaded =
        canDownloadText && typeof this.downloads.downloadSubtitleForItem === 'function'
          ? await this.downloads
              .downloadSubtitleForItem(item, stream, {
                timeoutMs: 12_000,
                forceRedownload: forceReload,
              })
              .catch(() => null)
          : null;
      if (!isCurrent()) return;
      if (!downloaded) {
        if (embeddedFallback) {
          await this.mpv.setSubTrack(embeddedFallback.id);
          if (!isCurrent()) return;
          this.markRemoteSubtitleActive(index, label);
        }
        return;
      }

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

  /**
   * Switch subtitle track from SyncPlayBar or in-mpv `j`/`J`. On HTTP streams, embedded
   * text tracks are fetched/reused as external files via `sub-add` so mpv never triggers
   * `reselect_demux_stream` -> `initiate_refresh_seek` and flushes the forward video cache.
   */
  async setSubtitleTrack(
    trackId: number | 'no',
    opts: { showOsd?: boolean } = {},
  ): Promise<void> {
    if (!this.mpv.isRunning()) return;
    const seq = ++this.subRequestSeq;
    this.pendingRemoteSubIndex = null;

    if (trackId === 'no') {
      this.pendingCycleSubTarget = null;
      await this.mpv.setSubTrack('no');
      if (opts.showOsd) {
        void this.mpv.showOsd('Subtitles: Off', 1800);
      }
      return;
    }

    const p = this.mpv.getState();
    const track = p.tracks.find((t) => t.type === 'sub' && t.id === trackId);
    const labelForTrack = track?.title || track?.lang?.toUpperCase() || `Track ${trackId}`;

    if (
      p.sourceMode !== 'stream' ||
      !track ||
      track.external ||
      isBitmapSubtitleCodec(track.codec)
    ) {
      this.pendingCycleSubTarget = null;
      await this.mpv.setSubTrack(trackId);
      if (opts.showOsd) {
        void this.mpv.showOsd(`Subtitles: ${labelForTrack}`, 1800);
      }
      return;
    }

    const itemId = this.activeMediaItem?.id || p.itemId;
    if (!itemId || typeof this.downloads.downloadSubtitleForItem !== 'function') {
      this.pendingCycleSubTarget = null;
      await this.mpv.setSubTrack(trackId);
      if (opts.showOsd) {
        void this.mpv.showOsd(`Subtitles: ${labelForTrack}`, 1800);
      }
      return;
    }

    const isCurrent = () => seq === this.subRequestSeq && this.isPlayingItem(itemId);
    try {
      let item = this.activeMediaItem?.id === itemId ? this.activeMediaItem : null;
      if (!item || !item.streams || item.streams.length === 0) {
        const fetched = await this.jellyfin
          .getItem(itemId, { timeoutMs: 8_000, mediaSourceId: item?.mediaSourceId })
          .catch(() => null);
        if (!isCurrent()) return;
        if (fetched) {
          item = fetched;
          if (this.activeMediaItem?.id === itemId) {
            this.activeMediaItem = { ...this.activeMediaItem, streams: fetched.streams };
          }
        }
      }

      const jfIndex = item?.streams
        ? mapEmbeddedMpvSubToJellyfinIndex(track, item.streams, p.tracks, {
            transcoded: this.activeSourceTranscoded,
          })
        : undefined;
      const stream =
        jfIndex !== undefined
          ? item?.streams?.find((s) => s.type === 'Subtitle' && s.index === jfIndex)
          : undefined;

      if (!item || !stream || isBitmapSubtitleStream(stream)) {
        await this.mpv.setSubTrack(trackId);
        if (opts.showOsd) {
          void this.mpv.showOsd(`Subtitles: ${labelForTrack}`, 1800);
        }
        return;
      }

      const label = formatSubtitleTrackTitle(stream);
      const labels = { title: label, lang: stream.language };

      const knownPath = this.injectedSubPathsByIndex.get(stream.index);
      const knownTrack = knownPath ? this.findLoadedExternalSubTrack(knownPath) : undefined;
      if (knownTrack) {
        await this.mpv.setSubTrack(knownTrack.id);
        if (opts.showOsd) {
          void this.mpv.showOsd(`Subtitles: ${label}`, 1800);
        }
        return;
      }

      const downloaded = await this.downloads
        .downloadSubtitleForItem(item, stream, { timeoutMs: 12_000 })
        .catch(() => null);
      if (!isCurrent()) return;

      if (!downloaded) {
        // Fallback to embedded track if server extraction failed
        await this.mpv.setSubTrack(trackId);
        if (opts.showOsd) {
          void this.mpv.showOsd(`Subtitles: ${label}`, 1800);
        }
        return;
      }

      this.injectedSubPathsByIndex.set(stream.index, downloaded.filePath);
      this.injectedSubPaths.add(path.resolve(downloaded.filePath));
      const loadedTrack = this.findLoadedExternalSubTrack(downloaded.filePath);
      if (loadedTrack) {
        await this.mpv.setSubTrack(loadedTrack.id);
      } else {
        await this.mpv.addSubtitle(downloaded.filePath, true, labels);
      }
      if (opts.showOsd) {
        void this.mpv.showOsd(`Subtitles: ${label}`, 1800);
      }
    } finally {
      if (seq === this.subRequestSeq) {
        this.pendingCycleSubTarget = null;
      }
    }
  }

  /**
   * Cycle subtitle tracks in response to mpv `j`/`J` hotkeys while streaming over HTTP,
   * deduplicating embedded tracks that already have an extracted external counterpart.
   */
  async cycleSubtitleTrack(direction: 'next' | 'prev'): Promise<void> {
    if (!this.mpv.isRunning()) return;
    const p = this.mpv.getState();
    const subTracks = p.tracks.filter((t) => t.type === 'sub');
    if (subTracks.length === 0) return;

    const externalByJfIndex = new Map<number, number>();
    for (const [jfIdx, filePath] of this.injectedSubPathsByIndex) {
      const loaded = this.findLoadedExternalSubTrack(filePath);
      if (loaded) externalByJfIndex.set(jfIdx, loaded.id);
    }

    const usedExternalIds = new Set<number>();
    const embeddedToReplacement = new Map<number, number>();
    const cycleList: Array<number | 'no'> = ['no'];

    for (const t of subTracks) {
      if (t.external) continue;
      const jfIdx = mapEmbeddedMpvSubToJellyfinIndex(t, this.activeMediaItem?.streams, p.tracks, {
        transcoded: this.activeSourceTranscoded,
      });
      const replacementId = jfIdx !== undefined ? externalByJfIndex.get(jfIdx) : undefined;
      if (replacementId !== undefined && !usedExternalIds.has(replacementId)) {
        usedExternalIds.add(replacementId);
        embeddedToReplacement.set(t.id, replacementId);
        cycleList.push(replacementId);
      } else {
        cycleList.push(t.id);
      }
    }

    for (const t of subTracks) {
      if (!t.external || usedExternalIds.has(t.id)) continue;
      cycleList.push(t.id);
    }

    const rawCurrent: number | 'no' =
      this.pendingCycleSubTarget !== null
        ? this.pendingCycleSubTarget
        : p.activeSubId !== null
          ? p.activeSubId
          : 'no';
    const normalizedCurrent =
      typeof rawCurrent === 'number' && embeddedToReplacement.has(rawCurrent)
        ? embeddedToReplacement.get(rawCurrent)!
        : rawCurrent;

    let curIdx = cycleList.indexOf(normalizedCurrent);
    if (curIdx < 0) curIdx = 0;

    const delta = direction === 'next' ? 1 : -1;
    const nextIdx = (curIdx + delta + cycleList.length) % cycleList.length;
    const target = cycleList[nextIdx];
    this.pendingCycleSubTarget = target;
    await this.setSubtitleTrack(target, { showOsd: true });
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
    this.pendingCycleSubTarget = null;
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

      if (added.length > 0) {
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
      }

      // When streaming over HTTP, pre-cache up to 2 priority embedded text subtitles on disk
      // so switching to them later via SyncPlayBar / `j` / remote command loads them via
      // external `sub-add` instantaneously without flushing mpv's forward video cache.
      if (
        this.mpv.getState().sourceMode === 'stream' &&
        typeof this.downloads.downloadSubtitleForItem === 'function'
      ) {
        const priority = selectPriorityEmbeddedTextSubtitles(freshItem.streams, 2);
        for (const stream of priority) {
          if (!this.isPlayingItem(item.id)) return;
          if (this.injectedSubPathsByIndex.has(stream.index)) continue;
          await this.downloads
            .downloadSubtitleForItem(freshItem, stream, { timeoutMs: 8_000 })
            .catch(() => null);
        }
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

    // Restarting mpv for a new item/source is internal: its exit must never leave the room.
    this.mpvTransitionDepth++;
    try {
      await this.mpv.open({
        itemId: params.item.id,
        title,
        source,
        sourceMode,
        startSec: params.startSec,
        startPaused: params.startPaused,
        externalSubtitles: localSubtitles.map((s) => s.filePath),
      });
    } finally {
      this.mpvTransitionDepth--;
    }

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
    const sessionId = this.activePlaySessionId;
    const version = ++this.progressVersion;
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

    // A delayed report must never overwrite a newer resume point or another episode.
    if (sessionId !== this.activePlaySessionId || version !== this.progressVersion) return;
    this.downloads.updateLocalProgress(this.activeMediaItem.id, {
      positionTicks,
      runtimeTicks,
      markDirty: !reportedOnline,
    });
  }

  private async reportStopped(
    itemId: string | null,
    positionSec: number,
    exitedDurationSec = 0,
    ended = false,
  ): Promise<void> {
    if (!this.activePlaySessionId || !this.activeMediaItem) return;
    if (itemId && itemId !== this.activeMediaItem.id) return;
    const sid = this.activePlaySessionId;
    const item = this.activeMediaItem;
    const durationSec = exitedDurationSec > 0 ? exitedDurationSec : this.mpv.getState().durationSec;
    this.activePlaySessionId = null;
    this.activeMediaItem = null;

    const runtimeTicks =
      item.runtimeTicks || (durationSec > 0 ? secondsToTicks(durationSec) : undefined);
    const finalPositionTicks = ended
      ? runtimeTicks && runtimeTicks > 0
        ? runtimeTicks
        : secondsToTicks(Math.max(positionSec, durationSec))
      : secondsToTicks(positionSec);
    const reachedWatched = Boolean(
      ended ||
        (runtimeTicks &&
          runtimeTicks > 0 &&
          finalPositionTicks / runtimeTicks >= WATCHED_THRESHOLD_RATIO),
    );

    let reportedOnline = false;
    if (this.jellyfin.getAccessToken()) {
      try {
        await this.jellyfin.reportPlaybackStopped({
          ItemId: item.id,
          MediaSourceId: item.mediaSourceId,
          PositionTicks: finalPositionTicks,
          PlaySessionId: sid,
        });
        if (reachedWatched && typeof this.jellyfin.markItemPlayed === 'function') {
          await this.jellyfin.markItemPlayed(item.id).catch(() => {});
        }
        reportedOnline = true;
      } catch {
        reportedOnline = false;
      }
    }

    this.downloads.updateLocalProgress(item.id, {
      positionTicks: reportedOnline && reachedWatched ? 0 : finalPositionTicks,
      runtimeTicks,
      played: reachedWatched || undefined,
      markDirty: !reportedOnline,
    });

    const stoppedEvent: PlaybackStoppedEvent = {
      itemId: item.id,
      seriesId: item.seriesId,
      itemType: item.type,
      positionTicks: reachedWatched ? 0 : finalPositionTicks,
      runtimeTicks,
      played: reachedWatched,
      ended,
      reportedOnline,
    };
    this.emit('playback-stopped', stoppedEvent);

    if (reportedOnline && reachedWatched && item.type === 'Episode') {
      void this.downloads.runSmartDownloadsPass().catch(() => {});
    }
  }

  private async stopPlaybackReporting(): Promise<void> {
    if (!this.activePlaySessionId || !this.activeMediaItem) return;
    const p = this.mpv.getState();
    await this.reportStopped(this.activeMediaItem.id, p.positionSec, p.durationSec, false);
  }

  private clearScheduledCommand(): void {
    this.commandVersion++;
    this.pendingCommand = null;
    if (this.commandTimer) {
      clearTimeout(this.commandTimer);
      this.commandTimer = null;
    }
  }

  private emitState(): void {
    this.emit('state', this.getState());
  }
}
