import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  SpeedTracker,
  buildDownloadFilePath,
  resolveResumeStrategy,
  sanitizeFilename,
} from '../shared/download-utils';
import {
  applyTranscodeJobSnapshot,
  isActiveDownloadStatus,
  type TranscodeJobSnapshot,
} from '../shared/download-phases';
import { isTrustedDriveDownloadUrl, parseDriveConfirmPage } from '../shared/drive';
import { matchFileToLibrary } from '../shared/file-matcher';
import { availableQualities, resolveQuality } from '../shared/quality';
import { normalizeLanguage } from '../shared/subtitle-tracks';
import {
  WATCHED_THRESHOLD_RATIO,
  computeWatchedCleanupSummary,
  selectExpiredWatchedDownloads,
  selectNextEpisodesToDownload,
} from '../shared/smart-downloads';
import type {
  DiskUsageSummary,
  DownloadEntry,
  DownloadedSubtitle,
  LocalFileMatchCandidate,
  MediaItem,
  MediaStreamInfo,
  QualityProfile,
  TranscoderHealth,
  WatchedCleanupSummary,
} from '../shared/types';
import type { JellyfinClient } from './jellyfin';
import type { AppStorage } from './storage';
import type { TelemetryLogger } from './telemetry';

const MAX_RETRIES = 6;
/** How many Drive "virus scan" confirmation pages we follow before giving up on Drive. */
const MAX_DRIVE_CONFIRM_HOPS = 2;

/** Google Drive answered with something other than the file (quota page, error, wrong size). */
class DriveDownloadError extends Error {}

export class DownloadManager extends EventEmitter {
  private entries = new Map<string, DownloadEntry>();
  private activeId: string | null = null;
  private abortController: AbortController | null = null;
  private retryTimers = new Map<string, NodeJS.Timeout>();
  private retryCounts = new Map<string, number>();
  private pumping = false;
  private syncingDirtyProgress = false;
  private runningSmartPass = false;
  private lastEmitMs = 0;
  private telemetry: TelemetryLogger | null = null;

  constructor(
    private readonly storage: AppStorage,
    private readonly jellyfin: JellyfinClient,
  ) {
    super();
    this.loadFromDisk();
  }

  setTelemetry(telemetry: TelemetryLogger | null): void {
    this.telemetry = telemetry;
  }

  private loadFromDisk(): void {
    const saved = this.storage.getDownloads();
    for (const entry of saved) {
      if (entry.status === 'completed' && !fs.existsSync(entry.filePath)) {
        // Local file was deleted externally; skip or mark cancelled
        continue;
      }
      // `transcoding` is the pre-0.3.2 name for `encoding`
      const rawStatus = entry.status as string;
      if (
        rawStatus === 'downloading' ||
        rawStatus === 'transcoding' ||
        rawStatus === 'encoding' ||
        rawStatus === 'uploading'
      ) {
        // Re-queue for automatic resume after app restart
        entry.status = 'queued';
        entry.speedBytesPerSec = 0;
        entry.etaSeconds = undefined;
      }
      if (entry.partPath && fs.existsSync(entry.partPath)) {
        try {
          entry.downloadedBytes = fs.statSync(entry.partPath).size;
        } catch {
          // ignore
        }
      }
      this.entries.set(entry.id, entry);
    }
    this.persist();
  }

  resumePendingOnStartup(): void {
    this.pumpQueue();
  }

  list(): DownloadEntry[] {
    return Array.from(this.entries.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  findCompletedByItemId(itemId: string): DownloadEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.itemId === itemId && entry.status === 'completed' && fs.existsSync(entry.filePath)) {
        return entry;
      }
    }
    return undefined;
  }

  countCompletedLocalFiles(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.status === 'completed' && fs.existsSync(entry.filePath)) {
        count++;
      }
    }
    return count;
  }

  /**
   * Update local resume position / watched status on a downloaded or linked entry.
   * When offline (or Jellyfin reporting fails), pass `markDirty: true` so the update is
   * queued and automatically synced back to Jellyfin on reconnect.
   */
  updateLocalProgress(
    itemId: string,
    params: {
      positionTicks: number;
      runtimeTicks?: number;
      played?: boolean;
      markDirty: boolean;
      nowMs?: number;
    },
  ): DownloadEntry | null {
    const entry = this.findCompletedByItemId(itemId);
    if (!entry) return null;

    const now = params.nowMs ?? Date.now();
    const safeTicks = Math.max(0, Math.round(params.positionTicks));
    const effRuntime =
      params.runtimeTicks && params.runtimeTicks > 0
        ? params.runtimeTicks
        : (entry.runtimeTicks ?? 0);

    if (effRuntime > 0 && !entry.runtimeTicks) {
      entry.runtimeTicks = effRuntime;
    }

    const reachedEnd =
      params.played === true ||
      (effRuntime > 0 && safeTicks / effRuntime >= WATCHED_THRESHOLD_RATIO);

    entry.resumePositionTicks = safeTicks;
    if (reachedEnd) {
      entry.played = true;
      entry.watchedAt = entry.watchedAt ?? now;
    }
    entry.resumeDirty = params.markDirty;
    entry.updatedAt = now;
    this.persistAndEmit(true);
    return entry;
  }

  getDirtyProgressEntries(): DownloadEntry[] {
    return Array.from(this.entries.values()).filter(
      (e) => e.resumeDirty === true && typeof e.resumePositionTicks === 'number',
    );
  }

  /**
   * Flush queued offline watch progress (`resumeDirty`) back to Jellyfin.
   */
  async syncDirtyProgress(): Promise<{ synced: number; failed: number }> {
    if (this.syncingDirtyProgress || !this.jellyfin.getAccessToken()) {
      return { synced: 0, failed: 0 };
    }
    const dirty = this.getDirtyProgressEntries();
    if (dirty.length === 0) return { synced: 0, failed: 0 };

    this.syncingDirtyProgress = true;
    let synced = 0;
    let failed = 0;

    try {
      for (const entry of dirty) {
        const snapshotTicks = entry.resumePositionTicks ?? 0;
        const snapshotPlayed = Boolean(entry.played);
        try {
          await this.jellyfin.syncOfflineProgress({
            itemId: entry.itemId,
            mediaSourceId: entry.mediaSourceId,
            positionTicks: snapshotTicks,
            played: snapshotPlayed,
          });
          // Only clear dirty flag if playback hasn't advanced further during the sync request
          const current = this.entries.get(entry.id);
          if (current && current.resumePositionTicks === snapshotTicks) {
            current.resumeDirty = false;
            current.updatedAt = Date.now();
          }
          synced++;
        } catch {
          failed++;
          // Likely still offline; stop early and retry on next reconnect
          break;
        }
      }
      if (synced > 0) {
        this.persistAndEmit(true);
      }
    } finally {
      this.syncingDirtyProgress = false;
    }

    return { synced, failed };
  }

  getWatchedCleanupSummary(): WatchedCleanupSummary {
    const entries = this.list();
    const base = computeWatchedCleanupSummary(entries);
    // Use actual on-disk sizes when available for accurate GB reporting
    let reclaimableBytes = 0;
    for (const id of base.entryIds) {
      const entry = this.entries.get(id);
      if (!entry || entry.isLinked) continue;
      reclaimableBytes += this.measureEntryDiskBytes(entry);
    }
    return {
      ...base,
      reclaimableBytes,
    };
  }

  /**
   * 1-click "Free up watched" cleanup. Strictly skips externally linked files (`isLinked: true`).
   */
  freeUpWatched(): { deletedCount: number; freedBytes: number } {
    const summary = computeWatchedCleanupSummary(this.list());
    let deletedCount = 0;
    let freedBytes = 0;

    for (const id of summary.entryIds) {
      const entry = this.entries.get(id);
      if (!entry || entry.isLinked === true) continue;
      freedBytes += this.measureEntryDiskBytes(entry);
      this.deleteLocal(id);
      deletedCount++;
    }

    return { deletedCount, freedBytes };
  }

  /**
   * Pull latest watched flags & seriesId from Jellyfin for local copies
   * (without overwriting unsynced local `resumeDirty` progress).
   */
  async syncWatchedStatusFromJellyfin(nowMs = Date.now()): Promise<boolean> {
    if (!this.jellyfin.getAccessToken()) return false;
    const completed = Array.from(this.entries.values()).filter((e) => e.status === 'completed');
    if (completed.length === 0) return false;

    const itemIds = completed.map((e) => e.itemId);
    let remoteItems: MediaItem[];
    try {
      remoteItems = await this.jellyfin.getItemsByIds(itemIds);
    } catch {
      return false;
    }

    const remoteById = new Map(remoteItems.map((i) => [i.id, i]));
    let changed = false;

    for (const entry of completed) {
      const remote = remoteById.get(entry.itemId);
      if (!remote) continue;

      if (remote.seriesId && !entry.seriesId) {
        entry.seriesId = remote.seriesId;
        changed = true;
      }
      if (remote.runtimeTicks && !entry.runtimeTicks) {
        entry.runtimeTicks = remote.runtimeTicks;
        changed = true;
      }
      if (entry.resumeDirty) {
        // Keep local offline progress until it has been pushed to Jellyfin
        continue;
      }
      if (remote.played && !entry.played) {
        entry.played = true;
        entry.watchedAt = entry.watchedAt ?? nowMs;
        changed = true;
      } else if (remote.played === false && entry.played) {
        entry.played = false;
        entry.watchedAt = undefined;
        changed = true;
      }
      if (
        typeof remote.playbackPositionTicks === 'number' &&
        remote.playbackPositionTicks !== entry.resumePositionTicks
      ) {
        entry.resumePositionTicks = remote.playbackPositionTicks;
        changed = true;
      }
    }

    if (changed) {
      this.persistAndEmit(true);
    }
    return changed;
  }

  /**
   * Smart Downloads pass:
   * 1. Sync watched state from Jellyfin (when online).
   * 2. Auto-delete watched app-managed downloads older than `smartDownloadsAutoDeleteDays`
   *    (strictly skipping externally linked files `isLinked: true`).
   * 3. Queue the next N (`smartDownloadsKeepNext`) unwatched episodes for series with local episodes.
   */
  async runSmartDownloadsPass(
    nowMs = Date.now(),
  ): Promise<{ queuedCount: number; deletedCount: number; freedBytes: number }> {
    if (this.runningSmartPass) {
      return { queuedCount: 0, deletedCount: 0, freedBytes: 0 };
    }
    this.runningSmartPass = true;
    let queuedCount = 0;
    let deletedCount = 0;
    let freedBytes = 0;

    try {
      await this.syncWatchedStatusFromJellyfin(nowMs).catch(() => {});

      const settings = this.storage.getSettings();
      if (!settings.smartDownloadsEnabled) {
        return { queuedCount: 0, deletedCount: 0, freedBytes: 0 };
      }

      // 1. Auto-delete expired watched downloads (NEVER deleting isLinked: true)
      const expired = selectExpiredWatchedDownloads(
        this.list(),
        settings.smartDownloadsAutoDeleteDays,
        nowMs,
      );
      for (const entry of expired) {
        if (entry.isLinked === true) continue;
        freedBytes += this.measureEntryDiskBytes(entry);
        this.deleteLocal(entry.id);
        deletedCount++;
      }

      // 2. Keep next N unwatched episodes downloaded for series the user has local episodes of
      if (this.jellyfin.getAccessToken() && settings.smartDownloadsKeepNext > 0) {
        const seriesIds = new Set<string>();
        for (const entry of this.entries.values()) {
          if (entry.itemType === 'Episode' && entry.seriesId && entry.status === 'completed') {
            seriesIds.add(entry.seriesId);
          }
        }

        for (const seriesId of seriesIds) {
          let seriesEpisodes: MediaItem[];
          try {
            seriesEpisodes = await this.jellyfin.getEpisodes(seriesId);
          } catch {
            continue;
          }
          const toQueue = selectNextEpisodesToDownload({
            seriesEpisodes,
            existingEntries: this.list(),
            keepNextCount: settings.smartDownloadsKeepNext,
          });
          for (const ep of toQueue) {
            try {
              await this.startDownload(ep.id, settings.defaultQuality);
              queuedCount++;
            } catch {
              // skip individual failure
            }
          }
        }
      }
    } finally {
      this.runningSmartPass = false;
    }

    return { queuedCount, deletedCount, freedBytes };
  }

  private measureEntryDiskBytes(entry: DownloadEntry): number {
    let bytes = 0;
    if (entry.filePath && fs.existsSync(entry.filePath)) {
      try {
        bytes += fs.statSync(entry.filePath).size;
      } catch {
        bytes += entry.totalBytes || 0;
      }
    } else {
      bytes += entry.totalBytes || 0;
    }
    for (const sub of entry.subtitles || []) {
      if (sub.filePath && fs.existsSync(sub.filePath)) {
        try {
          bytes += fs.statSync(sub.filePath).size;
        } catch {
          // ignore
        }
      }
    }
    return bytes;
  }

  getDiskUsage(): DiskUsageSummary {
    const downloadDir = this.storage.getSettings().downloadDir;
    let totalFiles = 0;
    let usedBytes = 0;
    for (const entry of this.entries.values()) {
      if (entry.status === 'completed' && fs.existsSync(entry.filePath)) {
        totalFiles++;
        try {
          usedBytes += fs.statSync(entry.filePath).size;
        } catch {
          usedBytes += entry.totalBytes;
        }
        for (const sub of entry.subtitles || []) {
          try {
            if (fs.existsSync(sub.filePath)) {
              usedBytes += fs.statSync(sub.filePath).size;
            }
          } catch {
            // ignore
          }
        }
      } else if (entry.partPath && fs.existsSync(entry.partPath)) {
        try {
          usedBytes += fs.statSync(entry.partPath).size;
        } catch {
          // ignore
        }
      }
    }
    return { downloadDir, totalFiles, usedBytes };
  }

  async checkTranscoderHealth(): Promise<TranscoderHealth> {
    const url = this.storage.getSettings().transcoderUrl;
    if (!url) {
      return { ok: false, nvenc: false, cacheBytes: 0, maxCacheBytes: 0, activeJobs: 0, error: 'Not configured' };
    }
    try {
      const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) {
        return {
          ok: false,
          nvenc: false,
          cacheBytes: 0,
          maxCacheBytes: 0,
          activeJobs: 0,
          error: `HTTP ${res.status}`,
        };
      }
      return (await res.json()) as TranscoderHealth;
    } catch (err) {
      return {
        ok: false,
        nvenc: false,
        cacheBytes: 0,
        maxCacheBytes: 0,
        activeJobs: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async startDownload(itemId: string, requested: QualityProfile): Promise<DownloadEntry> {
    const item = await this.jellyfin.getItem(itemId);
    const quality = resolveQuality(requested, availableQualities(item));

    // Deduplicate active or already-completed same item + quality
    for (const existing of this.entries.values()) {
      if (existing.itemId === itemId && existing.quality === quality) {
        if (existing.status === 'completed' && fs.existsSync(existing.filePath)) {
          return existing;
        }
        if (existing.status === 'paused' || existing.status === 'error') {
          existing.status = 'queued';
          existing.error = undefined;
          existing.updatedAt = Date.now();
          this.retryCounts.delete(existing.id);
          this.persistAndEmit(true);
          this.pumpQueue();
          return existing;
        }
        if (isActiveDownloadStatus(existing.status)) {
          return existing;
        }
      }
    }

    const settings = this.storage.getSettings();
    const ext = quality === 'original' ? (item.container?.split(',')[0] || 'mkv') : 'mkv';
    const filePath = buildDownloadFilePath({
      downloadDir: settings.downloadDir,
      itemType: item.type,
      title: item.name,
      year: item.productionYear,
      seriesName: item.seriesName,
      seasonNumber: item.parentIndexNumber,
      episodeNumber: item.indexNumber,
      quality,
      extension: ext,
    });

    const subtitle =
      item.type === 'Episode' && item.seriesName
        ? `${item.seriesName} · S${String(item.parentIndexNumber ?? 1).padStart(2, '0')}E${String(item.indexNumber ?? 1).padStart(2, '0')}`
        : item.productionYear
          ? String(item.productionYear)
          : undefined;

    const now = Date.now();
    const entry: DownloadEntry = {
      id: crypto.randomUUID(),
      itemId: item.id,
      mediaSourceId: item.mediaSourceId,
      title: item.name,
      subtitle,
      itemType: item.type,
      seriesId: item.seriesId,
      seriesName: item.seriesName,
      seasonNumber: item.parentIndexNumber,
      episodeNumber: item.indexNumber,
      posterUrl: item.posterUrl,
      runtimeTicks: item.runtimeTicks,
      resumePositionTicks: item.playbackPositionTicks ?? 0,
      resumeDirty: false,
      played: item.played ?? false,
      watchedAt: item.played ? now : undefined,
      quality,
      status: 'queued',
      downloadedBytes: 0,
      totalBytes: quality === 'original' ? (item.fileSizeBytes || 0) : 0,
      speedBytesPerSec: 0,
      filePath,
      partPath: `${filePath}.part`,
      subtitles: [],
      createdAt: now,
      updatedAt: now,
    };

    this.entries.set(entry.id, entry);
    this.telemetry?.log('ui', 'ui.download_start', {
      itemId: entry.itemId,
      title: entry.title,
      quality: entry.quality,
    });
    this.persistAndEmit(true);
    this.pumpQueue();
    return entry;
  }

  pause(downloadId: string): void {
    const entry = this.entries.get(downloadId);
    if (!entry) return;
    this.clearRetryTimer(downloadId);
    if (this.activeId === downloadId) {
      entry.status = 'paused';
      entry.speedBytesPerSec = 0;
      entry.etaSeconds = undefined;
      entry.updatedAt = Date.now();
      this.abortController?.abort();
    } else if (isActiveDownloadStatus(entry.status)) {
      entry.status = 'paused';
      entry.speedBytesPerSec = 0;
      entry.etaSeconds = undefined;
      entry.updatedAt = Date.now();
    }
    this.persistAndEmit(true);
  }

  resume(downloadId: string): void {
    const entry = this.entries.get(downloadId);
    if (!entry) return;
    if (entry.status === 'paused' || entry.status === 'error') {
      this.clearRetryTimer(downloadId);
      this.retryCounts.delete(downloadId);
      entry.status = 'queued';
      entry.error = undefined;
      entry.updatedAt = Date.now();
      this.persistAndEmit(true);
      this.pumpQueue();
    }
  }

  cancel(downloadId: string): void {
    const entry = this.entries.get(downloadId);
    if (!entry) return;
    this.clearRetryTimer(downloadId);
    this.retryCounts.delete(downloadId);
    entry.status = 'cancelled';
    if (this.activeId === downloadId) {
      this.abortController?.abort();
    }
    try {
      if (entry.partPath && fs.existsSync(entry.partPath)) {
        fs.rmSync(entry.partPath, { force: true });
      }
    } catch {
      // ignore
    }
    this.entries.delete(downloadId);
    this.persistAndEmit(true);
  }

  deleteLocal(downloadId: string): void {
    const entry = this.entries.get(downloadId);
    if (!entry) return;
    // Safety: NEVER delete external linked files from the user's disk — only unlink!
    if (entry.isLinked) {
      this.unlink(downloadId);
      return;
    }
    this.clearRetryTimer(downloadId);
    if (this.activeId === downloadId) {
      entry.status = 'cancelled';
      this.abortController?.abort();
    }
    const paths = [entry.filePath, entry.partPath, ...(entry.subtitles || []).map((s) => s.filePath)];
    for (const p of paths) {
      if (!p) continue;
      try {
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      } catch {
        // ignore
      }
    }
    this.entries.delete(downloadId);
    this.persistAndEmit(true);
  }

  unlink(downloadId: string): void {
    const entry = this.entries.get(downloadId);
    if (!entry) return;
    this.clearRetryTimer(downloadId);
    if (this.activeId === downloadId) {
      entry.status = 'cancelled';
      this.abortController?.abort();
    }
    this.entries.delete(downloadId);
    this.persistAndEmit(true);
  }

  async linkExistingFile(itemId: string, filePath: string): Promise<DownloadEntry> {
    const resolvedPath = path.resolve(filePath);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`File not found: ${resolvedPath}`);
    }
    const st = fs.statSync(resolvedPath);
    if (!st.isFile()) {
      throw new Error('Selected path is not a file');
    }

    const item = await this.jellyfin.getItem(itemId);

    // Replace any existing completed or paused entry for the same itemId (without deleting existing linked files)
    for (const [existingId, existing] of Array.from(this.entries.entries())) {
      if (existing.itemId === itemId) {
        if (this.activeId === existingId) {
          existing.status = 'cancelled';
          this.abortController?.abort();
        }
        this.entries.delete(existingId);
      }
    }

    const subtitle =
      item.type === 'Episode' && item.seriesName
        ? `${item.seriesName} · S${String(item.parentIndexNumber ?? 1).padStart(2, '0')}E${String(item.indexNumber ?? 1).padStart(2, '0')}`
        : item.productionYear
          ? String(item.productionYear)
          : undefined;

    const sidecarSubs = this.discoverSidecarSubtitles(resolvedPath);
    const now = Date.now();
    const entry: DownloadEntry = {
      id: crypto.randomUUID(),
      itemId: item.id,
      mediaSourceId: item.mediaSourceId,
      title: item.name,
      subtitle,
      itemType: item.type,
      seriesId: item.seriesId,
      seriesName: item.seriesName,
      seasonNumber: item.parentIndexNumber,
      episodeNumber: item.indexNumber,
      posterUrl: item.posterUrl,
      runtimeTicks: item.runtimeTicks,
      resumePositionTicks: item.playbackPositionTicks ?? 0,
      resumeDirty: false,
      played: item.played ?? false,
      watchedAt: item.played ? now : undefined,
      quality: 'original',
      status: 'completed',
      downloadedBytes: st.size,
      totalBytes: st.size,
      speedBytesPerSec: 0,
      filePath: resolvedPath,
      partPath: '',
      isLinked: true,
      subtitles: sidecarSubs,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    };

    this.entries.set(entry.id, entry);
    this.persistAndEmit(true);
    return entry;
  }

  async linkMultipleFiles(
    links: Array<{ itemId: string; filePath: string }>,
  ): Promise<DownloadEntry[]> {
    const created: DownloadEntry[] = [];
    for (const link of links) {
      if (!link.itemId || !link.filePath) continue;
      const entry = await this.linkExistingFile(link.itemId, link.filePath);
      created.push(entry);
    }
    return created;
  }

  async scanFolderForMatches(folderPath: string): Promise<LocalFileMatchCandidate[]> {
    const videoFiles = this.collectVideoFiles(folderPath, 4);
    if (videoFiles.length === 0) return [];

    const libraryItems = await this.jellyfin.getAllPlayableItems();
    const linkedPaths = new Set(
      Array.from(this.entries.values())
        .filter((e) => e.status === 'completed')
        .map((e) => path.resolve(e.filePath).toLowerCase()),
    );

    const candidates: LocalFileMatchCandidate[] = [];
    for (const vf of videoFiles) {
      const match = matchFileToLibrary(vf.filePath, libraryItems);
      candidates.push({
        filePath: vf.filePath,
        fileName: path.basename(vf.filePath),
        sizeBytes: vf.sizeBytes,
        matchedItem: match.item,
        confidence: match.confidence,
        alreadyLinked: linkedPaths.has(path.resolve(vf.filePath).toLowerCase()),
      });
    }

    // Sort high confidence matches first, then medium, then unmatched
    const rank = { high: 0, medium: 1, none: 2 } as const;
    return candidates.sort((a, b) => rank[a.confidence] - rank[b.confidence] || a.fileName.localeCompare(b.fileName));
  }

  private collectVideoFiles(
    dir: string,
    maxDepth: number,
  ): Array<{ filePath: string; sizeBytes: number }> {
    const VIDEO_EXTS = new Set(['.mkv', '.mp4', '.m4v', '.avi', '.mov', '.webm', '.ts', '.wmv']);
    const MIN_SIZE_BYTES = 5 * 1024 * 1024; // Ignore tiny sample clips < 5 MB
    const results: Array<{ filePath: string; sizeBytes: number }> = [];

    const walk = (currentDir: string, depth: number) => {
      if (depth > maxDepth) return;
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of dirents) {
        if (d.name.startsWith('.')) continue;
        const full = path.join(currentDir, d.name);
        if (d.isDirectory()) {
          if (d.name.toLowerCase() === 'sample' || d.name.toLowerCase() === 'extras') continue;
          walk(full, depth + 1);
        } else if (d.isFile()) {
          const ext = path.extname(d.name).toLowerCase();
          if (!VIDEO_EXTS.has(ext)) continue;
          try {
            const st = fs.statSync(full);
            if (st.size >= MIN_SIZE_BYTES) {
              results.push({ filePath: full, sizeBytes: st.size });
            }
          } catch {
            // ignore
          }
        }
      }
    };

    walk(dir, 0);
    return results;
  }

  private discoverSidecarSubtitles(videoPath: string): DownloadedSubtitle[] {
    const SUB_EXTS = new Set(['.srt', '.ass', '.ssa', '.vtt']);
    const parsed = path.parse(videoPath);
    const stemLower = parsed.name.toLowerCase();
    const found: DownloadedSubtitle[] = [];
    try {
      const files = fs.readdirSync(parsed.dir);
      for (const name of files) {
        const ext = path.extname(name).toLowerCase();
        if (!SUB_EXTS.has(ext)) continue;
        const baseNoExt = name.slice(0, -ext.length);
        if (
          baseNoExt.toLowerCase() === stemLower ||
          baseNoExt.toLowerCase().startsWith(`${stemLower}.`)
        ) {
          const langSuffix = baseNoExt.slice(parsed.name.length).replace(/^\./, '') || 'und';
          found.push({
            language: langSuffix,
            title: langSuffix === 'und' ? 'External' : langSuffix,
            codec: ext.slice(1),
            filePath: path.join(parsed.dir, name),
          });
        }
      }
    } catch {
      // ignore
    }
    return found;
  }

  shutdown(): void {
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    if (this.abortController) {
      this.abortController.abort();
    }
  }

  private clearRetryTimer(downloadId: string): void {
    const t = this.retryTimers.get(downloadId);
    if (t) {
      clearTimeout(t);
      this.retryTimers.delete(downloadId);
    }
  }

  private pumpQueue(): void {
    if (this.pumping || this.activeId) return;
    const next = Array.from(this.entries.values())
      .filter((e) => e.status === 'queued')
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!next) return;

    this.pumping = true;
    this.activeId = next.id;
    void this.processEntry(next).finally(() => {
      this.activeId = null;
      this.abortController = null;
      this.pumping = false;
      this.pumpQueue();
    });
  }

  private isPausedOrCancelled(entry: DownloadEntry): boolean {
    return entry.status === 'paused' || entry.status === 'cancelled';
  }

  private async processEntry(entry: DownloadEntry): Promise<void> {
    const controller = new AbortController();
    this.abortController = controller;

    try {
      const authHeaders: Record<string, string> = {
        Authorization: this.jellyfin.buildAuthHeader(true),
      };

      if (entry.quality === 'original') {
        entry.downloadSource = 'jellyfin';
        await this.downloadWithRangeResume(
          entry,
          this.jellyfin.getDownloadUrl(entry.itemId),
          authHeaders,
          controller.signal,
        );
      } else {
        const job = await this.ensureTranscodeReady(entry, controller.signal);
        if (!job) return; // paused or cancelled during encode/upload
        if (controller.signal.aborted || this.isPausedOrCancelled(entry)) {
          return;
        }
        const transcoderUrl = this.storage.getSettings().transcoderUrl;
        const serverUrl = `${transcoderUrl}/api/transcode/${encodeURIComponent(job.id)}/file`;

        // Prefer Google Drive unless this entry already fell back to the server.
        const driveUrl =
          job.driveDownloadUrl && isTrustedDriveDownloadUrl(job.driveDownloadUrl)
            ? job.driveDownloadUrl
            : undefined;
        if (driveUrl && entry.downloadSource !== 'server') {
          entry.downloadSource = 'drive';
          entry.driveFallbackReason = undefined;
          try {
            // Never send the Jellyfin token to Google.
            await this.downloadWithRangeResume(entry, driveUrl, {}, controller.signal, {
              drive: true,
              expectedBytes: job.sizeBytes,
            });
          } catch (err) {
            if (controller.signal.aborted || this.isPausedOrCancelled(entry)) throw err;
            const reason = err instanceof Error ? err.message : String(err);
            console.warn(`[downloads] Google Drive download failed, falling back to server: ${reason}`);
            entry.downloadSource = 'server';
            entry.driveFallbackReason = reason.slice(0, 140);
            entry.speedBytesPerSec = 0;
            entry.etaSeconds = undefined;
            this.persistAndEmit(true);
            await this.downloadWithRangeResume(entry, serverUrl, authHeaders, controller.signal);
          }
        } else {
          entry.downloadSource = 'server';
          await this.downloadWithRangeResume(entry, serverUrl, authHeaders, controller.signal);
        }
      }

      if (controller.signal.aborted || this.isPausedOrCancelled(entry)) {
        return;
      }

      // Fetch external text subtitles alongside the video
      try {
        const item = await this.jellyfin.getItem(entry.itemId, {
          mediaSourceId: entry.mediaSourceId,
        });
        entry.subtitles = await this.fetchExternalSubtitles(entry, item);
      } catch {
        // Non-fatal: embedded subtitles are still inside MKV
      }

      entry.status = 'completed';
      entry.speedBytesPerSec = 0;
      entry.etaSeconds = 0;
      entry.completedAt = Date.now();
      entry.updatedAt = Date.now();
      entry.error = undefined;
      this.retryCounts.delete(entry.id);
      this.telemetry?.log('ui', 'ui.download_done', {
        itemId: entry.itemId,
        title: entry.title,
        quality: entry.quality,
        source: entry.downloadSource,
        sizeBytes: entry.totalBytes || entry.downloadedBytes,
        durationSec: Math.round((entry.completedAt - entry.createdAt) / 1000),
      });
      this.persistAndEmit(true);
    } catch (err) {
      if (entry.status === 'paused' || entry.status === 'cancelled' || controller.signal.aborted) {
        entry.speedBytesPerSec = 0;
        entry.etaSeconds = undefined;
        this.persistAndEmit(true);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const attempt = (this.retryCounts.get(entry.id) || 0) + 1;
      this.telemetry?.log('ui', 'ui.download_fail', {
        itemId: entry.itemId,
        title: entry.title,
        quality: entry.quality,
        source: entry.downloadSource,
        attempt,
        willRetry: attempt <= MAX_RETRIES,
        error: message,
      });
      if (attempt <= MAX_RETRIES) {
        this.retryCounts.set(entry.id, attempt);
        const delayMs = Math.min(30_000, 2000 * Math.pow(2, attempt - 1));
        entry.status = 'error';
        entry.speedBytesPerSec = 0;
        entry.etaSeconds = undefined;
        entry.error = `Connection interrupted (${message}). Retrying in ${Math.round(delayMs / 1000)}s…`;
        entry.updatedAt = Date.now();
        this.persistAndEmit(true);

        const timer = setTimeout(() => {
          this.retryTimers.delete(entry.id);
          const current = this.entries.get(entry.id);
          if (current && current.status === 'error') {
            current.status = 'queued';
            current.updatedAt = Date.now();
            this.persistAndEmit(true);
            this.pumpQueue();
          }
        }, delayMs);
        this.retryTimers.set(entry.id, timer);
      } else {
        entry.status = 'error';
        entry.speedBytesPerSec = 0;
        entry.etaSeconds = undefined;
        entry.error = message;
        entry.updatedAt = Date.now();
        this.persistAndEmit(true);
      }
    }
  }

  private async ensureTranscodeReady(
    entry: DownloadEntry,
    signal: AbortSignal,
  ): Promise<TranscodeJobSnapshot | null> {
    const transcoderUrl = this.storage.getSettings().transcoderUrl;
    if (!transcoderUrl) {
      throw new Error('Transcoder service URL is not configured in Settings');
    }

    entry.status = 'encoding';
    entry.updatedAt = Date.now();
    this.persistAndEmit(true);

    const authHeaders = {
      Authorization: this.jellyfin.buildAuthHeader(true),
      'Content-Type': 'application/json',
    };

    let jobId = entry.transcodeJobId;
    if (!jobId) {
      const createRes = await fetch(`${transcoderUrl}/api/transcode`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ itemId: entry.itemId, profile: entry.quality }),
        signal,
      });
      if (!createRes.ok) {
        const text = await createRes.text().catch(() => '');
        throw new Error(`Transcoder error (${createRes.status}): ${text.slice(0, 160)}`);
      }
      const created = (await createRes.json()) as TranscodeJobSnapshot;
      jobId = created.id;
      const outcome = applyTranscodeJobSnapshot(entry, created);
      this.persistAndEmit(true);
      if (outcome === 'ready') return created;
      if (outcome === 'failed') {
        entry.transcodeJobId = undefined;
        throw new Error(created.error || `Server transcode ${created.status}`);
      }
    }

    while (!signal.aborted) {
      const statusRes = await fetch(`${transcoderUrl}/api/transcode/${encodeURIComponent(jobId)}`, {
        headers: { Authorization: this.jellyfin.buildAuthHeader(true) },
        signal,
      });
      if (statusRes.status === 404) {
        // Job was evicted or server restarted; re-create once
        entry.transcodeJobId = undefined;
        return this.ensureTranscodeReady(entry, signal);
      }
      if (!statusRes.ok) {
        throw new Error(`Transcode status check failed (HTTP ${statusRes.status})`);
      }
      const job = (await statusRes.json()) as TranscodeJobSnapshot;
      const prevStatus = entry.status;
      const outcome = applyTranscodeJobSnapshot(entry, job);
      // Emit phase changes immediately so the UI never shows a stale stage.
      this.persistAndEmit(outcome !== 'pending' || prevStatus !== entry.status);

      if (outcome === 'ready') {
        return job;
      }
      if (outcome === 'failed') {
        entry.transcodeJobId = undefined;
        throw new Error(job.error || `Server transcode ${job.status}`);
      }

      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 1200);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            reject(new Error('Aborted'));
          },
          { once: true },
        );
      });
    }
    return null;
  }

  private async downloadWithRangeResume(
    entry: DownloadEntry,
    url: string,
    baseHeaders: Record<string, string>,
    signal: AbortSignal,
    opts: { drive?: boolean; expectedBytes?: number } = {},
  ): Promise<void> {
    fs.mkdirSync(path.dirname(entry.filePath), { recursive: true });

    let existingBytes = 0;
    if (fs.existsSync(entry.partPath)) {
      existingBytes = fs.statSync(entry.partPath).size;
    }
    entry.downloadedBytes = existingBytes;
    entry.status = 'downloading';
    entry.updatedAt = Date.now();
    this.persistAndEmit(true);

    const headers: Record<string, string> = { ...baseHeaders };
    if (existingBytes > 0) {
      headers.Range = `bytes=${existingBytes}-`;
    }

    let res = await fetch(url, { headers, signal, redirect: 'follow' });
    if (opts.drive) {
      res = await this.resolveDriveResponse(res, headers, signal);
    }
    const strategy = resolveResumeStrategy({
      existingBytes,
      statusCode: res.status,
      contentRange: res.headers.get('content-range'),
      contentLength: res.headers.get('content-length'),
    });

    if (strategy.mode === 'error') {
      const message = strategy.error || `Download failed (HTTP ${res.status})`;
      throw opts.drive ? new DriveDownloadError(`HTTP ${res.status}: ${message}`) : new Error(message);
    }

    if (
      opts.drive &&
      opts.expectedBytes &&
      opts.expectedBytes > 0 &&
      strategy.totalBytes > 0 &&
      strategy.totalBytes !== opts.expectedBytes
    ) {
      void res.body?.cancel().catch(() => {});
      throw new DriveDownloadError(
        `size mismatch (${strategy.totalBytes} vs ${opts.expectedBytes} bytes)`,
      );
    }

    if (strategy.mode === 'already-complete') {
      entry.downloadedBytes = strategy.totalBytes;
      entry.totalBytes = strategy.totalBytes;
      fs.renameSync(entry.partPath, entry.filePath);
      return;
    }

    if (strategy.totalBytes > 0) {
      entry.totalBytes = strategy.totalBytes;
    }

    const writeMode = strategy.mode === 'append' ? 'a' : 'w';
    if (writeMode === 'w') {
      existingBytes = 0;
      entry.downloadedBytes = 0;
    }

    if (!res.body) {
      throw new Error('Empty response body from server');
    }

    const writer = fs.createWriteStream(entry.partPath, { flags: writeMode });
    const tracker = new SpeedTracker(0.3);
    tracker.reset(existingBytes, Date.now());

    const reader = res.body.getReader();
    let written = existingBytes;
    let lastSampleMs = Date.now();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const ok = writer.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          if (!ok) {
            await new Promise<void>((resolve) => writer.once('drain', resolve));
          }
          written += value.byteLength;
          entry.downloadedBytes = written;

          const now = Date.now();
          if (now - lastSampleMs >= 400) {
            const metrics = tracker.sample(written, entry.totalBytes, now);
            entry.speedBytesPerSec = metrics.speedBytesPerSec;
            entry.etaSeconds = metrics.etaSeconds;
            entry.updatedAt = now;
            lastSampleMs = now;
            this.persistAndEmit(false);
          }
        }
      }
    } finally {
      reader.releaseLock();
      await new Promise<void>((resolve, reject) => {
        writer.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
    }

    if (signal.aborted) return;

    const finalStat = fs.statSync(entry.partPath);
    if (entry.totalBytes > 0 && finalStat.size < entry.totalBytes) {
      throw new Error(`Incomplete download (${finalStat.size}/${entry.totalBytes} bytes)`);
    }

    entry.downloadedBytes = finalStat.size;
    if (entry.totalBytes <= 0) {
      entry.totalBytes = finalStat.size;
    }
    fs.renameSync(entry.partPath, entry.filePath);
  }

  /**
   * Google Drive returns an HTML page instead of the file for large files ("can't scan for
   * viruses") or when the download quota is exceeded. Follow the confirmation form, and treat
   * anything else that isn't binary as a Drive failure so the caller falls back to the server.
   */
  private async resolveDriveResponse(
    res: Response,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<Response> {
    let current = res;
    for (let hop = 0; ; hop++) {
      const contentType = (current.headers.get('content-type') || '').toLowerCase();
      if (!contentType.includes('text/html')) {
        if (current.status >= 400) {
          void current.body?.cancel().catch(() => {});
          throw new DriveDownloadError(`HTTP ${current.status}`);
        }
        return current;
      }

      const html = await current.text();
      const confirmUrl = hop < MAX_DRIVE_CONFIRM_HOPS ? parseDriveConfirmPage(html, current.url) : null;
      if (!confirmUrl) {
        const quota = /quota|too many users/i.test(html);
        throw new DriveDownloadError(
          quota ? 'download quota exceeded' : `unexpected HTML page (HTTP ${current.status})`,
        );
      }
      current = await fetch(confirmUrl, { headers, signal, redirect: 'follow' });
    }
  }

  private buildSubtitleTarget(
    item: MediaItem,
    stream: MediaStreamInfo,
    entry?: DownloadEntry,
  ): { targetDir: string; subPath: string; ext: string } {
    const ext = this.jellyfin.subtitleExtensionForCodec(stream.codec);
    const langTag = sanitizeFilename(stream.language || `track${stream.index}`, `sub${stream.index}`);
    if (entry && !entry.isLinked && entry.filePath) {
      const parsed = path.parse(entry.filePath);
      return {
        targetDir: parsed.dir,
        subPath: path.join(parsed.dir, `${parsed.name}.${langTag}.${stream.index}.${ext}`),
        ext,
      };
    }
    const targetDir = path.join(
      this.storage.getSettings().downloadDir,
      'subtitles',
      sanitizeFilename(item.id, 'item'),
    );
    const baseName = sanitizeFilename(item.name || item.id, 'subtitle');
    return {
      targetDir,
      subPath: path.join(targetDir, `${baseName}.${langTag}.${stream.index}.${ext}`),
      ext,
    };
  }

  private hasNonEmptyFile(filePath: string): boolean {
    try {
      return fs.existsSync(filePath) && fs.statSync(filePath).size > 0;
    } catch {
      return false;
    }
  }

  private upsertEntrySubtitle(entry: DownloadEntry, sub: DownloadedSubtitle): void {
    const idx = entry.subtitles.findIndex(
      (existing) =>
        existing.filePath === sub.filePath ||
        (sub.streamIndex !== undefined && existing.streamIndex === sub.streamIndex),
    );
    if (idx >= 0) {
      entry.subtitles[idx] = sub;
    } else {
      entry.subtitles.push(sub);
    }
    entry.updatedAt = Date.now();
    this.persistAndEmit(true);
  }

  private isAppManagedSubtitlePath(filePath: string): boolean {
    const managedRoot = path.resolve(this.storage.getSettings().downloadDir, 'subtitles');
    const rel = path.relative(managedRoot, path.resolve(filePath));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  /**
   * For linked (user-owned) files, find a subtitle sidecar next to the video that is the
   * same file as a Jellyfin external subtitle stream, so we don't download a duplicate copy.
   * Matches the exact sidecar filename first, then a unique language (+ forced) match.
   */
  private findLinkedSidecarForStream(
    entry: DownloadEntry,
    stream: MediaStreamInfo,
  ): DownloadedSubtitle | undefined {
    if (!entry.isLinked || !stream.isExternal) return undefined;

    const byPath = new Map<string, DownloadedSubtitle>();
    for (const sub of [...entry.subtitles, ...this.discoverSidecarSubtitles(entry.filePath)]) {
      const key = path.resolve(sub.filePath).toLowerCase();
      if (!byPath.has(key)) byPath.set(key, sub);
    }
    const candidates = Array.from(byPath.values()).filter(
      (sub) =>
        (sub.streamIndex === undefined || sub.streamIndex === stream.index) &&
        !this.isAppManagedSubtitlePath(sub.filePath) &&
        this.hasNonEmptyFile(sub.filePath),
    );
    if (candidates.length === 0) return undefined;

    const alreadyMatched = candidates.find((sub) => sub.streamIndex === stream.index);
    if (alreadyMatched) return alreadyMatched;

    if (stream.path) {
      const wanted = path.basename(stream.path.replace(/\\/g, '/')).toLowerCase();
      const exact = candidates.find((sub) => path.basename(sub.filePath).toLowerCase() === wanted);
      if (exact) return exact;
    }

    const lang = normalizeLanguage(stream.language);
    if (!lang) return undefined;
    const videoStem = path.parse(entry.filePath).name.toLowerCase();
    const matches = candidates.filter((sub) => {
      const parsed = path.parse(sub.filePath);
      const name = parsed.name.toLowerCase();
      const suffix = name.startsWith(videoStem) ? name.slice(videoStem.length) : name;
      const tokens = suffix.split('.').filter(Boolean);
      const forced = tokens.includes('forced');
      return (
        tokens.some((t) => normalizeLanguage(t) === lang) &&
        forced === Boolean(stream.isForced)
      );
    });
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const ext = this.jellyfin.subtitleExtensionForCodec(stream.codec);
      const sameExt = matches.filter((sub) => path.extname(sub.filePath).slice(1).toLowerCase() === ext);
      if (sameExt.length === 1) return sameExt[0];
    }
    return undefined;
  }

  /**
   * Download a specific Jellyfin subtitle stream for an item (external or text-extractable).
   * Reuses an existing non-empty local copy (or, for linked files, a matching sidecar next
   * to the video) unless `forceRedownload` is set, and persists the result onto the tracked
   * DownloadEntry when one exists. `forceRedownload` overwrites the cached copy so a
   * re-synced/overwritten subtitle on the server replaces the stale local file; it never
   * writes over a linked file's own sidecars.
   */
  async downloadSubtitleForItem(
    item: MediaItem,
    stream: MediaStreamInfo,
    opts?: { timeoutMs?: number; forceRedownload?: boolean },
  ): Promise<DownloadedSubtitle | null> {
    const entry = this.findCompletedByItemId(item.id);
    const mediaSourceId = item.mediaSourceId || entry?.mediaSourceId || item.id;
    const { targetDir, subPath, ext } = this.buildSubtitleTarget(item, stream, entry);
    const forceRedownload = opts?.forceRedownload === true;

    if (!forceRedownload) {
      const existing = entry?.subtitles.find(
        (s) => s.streamIndex === stream.index || s.filePath === subPath,
      );
      if (existing && this.hasNonEmptyFile(existing.filePath)) {
        if (existing.streamIndex === undefined) {
          existing.streamIndex = stream.index;
          this.persistAndEmit(true);
        }
        return existing;
      }

      if (entry?.isLinked) {
        const sidecar = this.findLinkedSidecarForStream(entry, stream);
        if (sidecar) {
          const matched: DownloadedSubtitle = { ...sidecar, streamIndex: stream.index };
          this.upsertEntrySubtitle(entry, matched);
          return matched;
        }
      }

      if (this.hasNonEmptyFile(subPath)) {
        const cached = this.describeDownloadedSubtitle(stream, ext, subPath);
        if (entry) this.upsertEntrySubtitle(entry, cached);
        return cached;
      }
    }

    const url = this.jellyfin.getSubtitleDownloadUrl(item.id, mediaSourceId, stream);
    const res = await fetch(url, {
      headers: { Authorization: this.jellyfin.buildAuthHeader(true) },
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 12_000),
    });
    if (!res.ok) return null;

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) return null;

    fs.mkdirSync(targetDir, { recursive: true });
    // Write then rename so mpv never reads a half-written file when we overwrite in place
    const tmpPath = `${subPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, subPath);

    const downloaded = this.describeDownloadedSubtitle(stream, ext, subPath);
    if (entry) {
      this.upsertEntrySubtitle(entry, downloaded);
    }
    return downloaded;
  }

  private describeDownloadedSubtitle(
    stream: MediaStreamInfo,
    ext: string,
    filePath: string,
  ): DownloadedSubtitle {
    return {
      language: stream.language || 'und',
      title: stream.displayTitle || stream.title || stream.language || `Subtitle ${stream.index}`,
      codec: ext,
      filePath,
      streamIndex: stream.index,
    };
  }

  /**
   * Check an item's Jellyfin external text subtitles and make sure each one is available
   * locally (reusing tracked copies, linked sidecars or cached files, else downloading).
   * Returns the subtitles that were not already tracked on the item's DownloadEntry before
   * this call. With no DownloadEntry (streaming), that is every available subtitle, since
   * nothing else passes them to mpv.
   */
  async syncNewExternalSubtitles(
    item: MediaItem,
    opts?: { timeoutMs?: number },
  ): Promise<DownloadedSubtitle[]> {
    const externalSubs = (item.streams || []).filter(
      (s) => s.type === 'Subtitle' && s.isExternal && s.isTextSubtitleStream !== false,
    );
    if (externalSubs.length === 0) return [];

    const entry = this.findCompletedByItemId(item.id);
    const trackedBefore = new Set(
      (entry?.subtitles || [])
        .filter((s) => this.hasNonEmptyFile(s.filePath))
        .map((s) => path.resolve(s.filePath)),
    );
    const available: DownloadedSubtitle[] = [];

    for (const sub of externalSubs) {
      try {
        const downloaded = await this.downloadSubtitleForItem(item, sub, {
          timeoutMs: opts?.timeoutMs ?? 3_000,
        });
        if (downloaded && !trackedBefore.has(path.resolve(downloaded.filePath))) {
          available.push(downloaded);
        }
      } catch {
        // Best-effort: skip individual failed subtitle
      }
    }

    return available;
  }

  private async fetchExternalSubtitles(
    entry: DownloadEntry,
    item: MediaItem,
  ): Promise<DownloadedSubtitle[]> {
    const mediaSourceId = item.mediaSourceId || entry.mediaSourceId;
    if (!mediaSourceId || !item.streams) return [];

    const externalSubs = item.streams.filter(
      (s) => s.type === 'Subtitle' && s.isExternal && s.isTextSubtitleStream !== false,
    );
    if (externalSubs.length === 0) return [];

    const parsed = path.parse(entry.filePath);
    const saved: DownloadedSubtitle[] = [];

    for (const sub of externalSubs) {
      try {
        const ext = this.jellyfin.subtitleExtensionForCodec(sub.codec);
        const langTag = sanitizeFilename(sub.language || `track${sub.index}`, `sub${sub.index}`);
        const subPath = path.join(parsed.dir, `${parsed.name}.${langTag}.${sub.index}.${ext}`);
        const url = this.jellyfin.getSubtitleDownloadUrl(item.id, mediaSourceId, sub);
        const res = await fetch(url, {
          headers: { Authorization: this.jellyfin.buildAuthHeader(true) },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length === 0) continue;
        fs.writeFileSync(subPath, buf);
        saved.push({
          language: sub.language || 'und',
          title: sub.displayTitle || sub.title || sub.language || `Subtitle ${sub.index}`,
          codec: ext,
          filePath: subPath,
          streamIndex: sub.index,
        });
      } catch {
        // skip individual failed subtitle
      }
    }
    return saved;
  }

  private persist(): void {
    this.storage.saveDownloads(this.list());
  }

  private persistAndEmit(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastEmitMs < 350) return;
    this.lastEmitMs = now;
    this.persist();
    this.emit('updated', this.list());
  }
}
