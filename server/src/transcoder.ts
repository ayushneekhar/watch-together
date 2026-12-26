import { spawn, execFile, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { sanitizeFilename } from '../../shared/download-utils';
import type { ResolvedMediaItem } from './auth';
import {
  TranscodeLruCache,
  buildTranscodeCacheKey,
  type CacheEntry,
  type TranscodeProfile,
} from './cache';
import { buildDriveObjectName } from '../../shared/drive';
import { TEXT_SUB_CONVERT_CODECS, TEXT_SUB_COPY_CODECS } from '../../shared/subtitle-codecs';
import type { DriveUploader, DriveUploadHandle } from './drive';

const execFileAsync = promisify(execFile);

/**
 * Job lifecycle: queued → encoding → (uploading, when Drive is enabled) → ready.
 * Drive upload failures never fail the job; it becomes `ready` with the local
 * `/api/transcode/:jobId/file` fallback and `driveError` set.
 */
export type TranscodeJobStatus = 'queued' | 'encoding' | 'uploading' | 'ready' | 'error' | 'cancelled';

/** Don't retry a failed Drive upload of the same cached encode more often than this. */
const DRIVE_RETRY_COOLDOWN_MS = 30 * 60 * 1000;

export type TranscodeEncoder = 'hevc_nvenc' | 'libx265' | 'h264_nvenc' | 'libx264';

interface ProfileEncodingConfig {
  maxHeight: number;
  hevcNvencCq: string;
  libx265Crf: string;
  h264NvencCq: string;
  libx264Crf: string;
  maxRate: string;
  bufSize: string;
  audioBitrate: string;
}

const PROFILE_CONFIG: Record<TranscodeProfile, ProfileEncodingConfig> = {
  '1080p': {
    maxHeight: 1080,
    hevcNvencCq: '26',
    libx265Crf: '24',
    h264NvencCq: '23',
    libx264Crf: '22',
    maxRate: '3000k',
    bufSize: '6000k',
    audioBitrate: '128k',
  },
  '720p': {
    maxHeight: 720,
    hevcNvencCq: '28',
    libx265Crf: '26',
    h264NvencCq: '25',
    libx264Crf: '24',
    maxRate: '1500k',
    bufSize: '3000k',
    audioBitrate: '96k',
  },
  '540p': {
    maxHeight: 540,
    hevcNvencCq: '30',
    libx265Crf: '28',
    h264NvencCq: '27',
    libx264Crf: '26',
    maxRate: '950k',
    bufSize: '1900k',
    audioBitrate: '80k',
  },
};

export interface TranscodeJobInfo {
  id: string;
  itemId: string;
  profile: TranscodeProfile;
  status: TranscodeJobStatus;
  progress: number; // encode progress 0..1
  speed?: string;
  etaSeconds?: number;
  /** Whether this server uploads finished encodes to Google Drive. */
  driveEnabled: boolean;
  uploadProgress?: number; // Drive upload progress 0..1
  uploadSpeedBytesPerSec?: number;
  uploadEtaSeconds?: number;
  driveFileId?: string;
  driveShareUrl?: string;
  driveDownloadUrl?: string;
  driveError?: string;
  sizeBytes: number;
  durationSeconds: number;
  fileName: string;
  encoder?: TranscodeEncoder;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

interface InternalJob extends TranscodeJobInfo {
  key: string;
  sourcePath: string;
  outputPath: string;
  tempPath: string;
  proc?: ChildProcess;
  probe?: AbortController;
  upload?: DriveUploadHandle;
  cancelled?: boolean;
}

export interface ProbeStream {
  index: number;
  codec_type?: string;
  codec_name?: string;
  pix_fmt?: string;
  avg_frame_rate?: string;
}

export interface ProbeOutput {
  streams?: ProbeStream[];
  format?: { duration?: string };
}

const CUDA_DECODE_CODECS = new Set(['h264', 'hevc', 'vp9']);

export function canUseCudaDecode(videoStream?: ProbeStream): boolean {
  const codec = (videoStream?.codec_name || '').toLowerCase();
  if (!CUDA_DECODE_CODECS.has(codec)) return false;
  // NVDEC does not support 10-bit H.264 (Hi10P); 10-bit HEVC & VP9 are supported.
  if (codec === 'h264' && (videoStream?.pix_fmt || '').toLowerCase().includes('10')) {
    return false;
  }
  return true;
}

function parseFrameRate(rate?: string): number {
  if (!rate) return 24;
  const parts = rate.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      const val = num / den;
      if (val >= 10 && val <= 120) return val;
    }
  }
  const f = Number(rate);
  return Number.isFinite(f) && f >= 10 && f <= 120 ? f : 24;
}

export interface TranscoderOptions {
  ffmpegPath: string;
  ffprobePath: string;
  cache: TranscodeLruCache;
  maxConcurrent?: number;
  drive?: DriveUploader;
}

export class TranscoderManager {
  private ffmpegPath: string;
  private ffprobePath: string;
  private cache: TranscodeLruCache;
  private maxConcurrent: number;
  private jobs = new Map<string, InternalJob>();
  private keyToJobId = new Map<string, string>();
  private queue: string[] = [];
  private activeCount = 0;
  private drive?: DriveUploader;
  private driveFailedAt = new Map<string, number>();
  public nvencSupported = false;
  public hevcNvencSupported = false;
  public h264NvencSupported = false;
  public libx265Supported = false;

  constructor(opts: TranscoderOptions) {
    this.ffmpegPath = opts.ffmpegPath;
    this.ffprobePath = opts.ffprobePath;
    this.cache = opts.cache;
    this.maxConcurrent = opts.maxConcurrent ?? 1;
    this.drive = opts.drive?.enabled ? opts.drive : undefined;
  }

  get driveEnabled(): boolean {
    return Boolean(this.drive);
  }

  private fromCache(entry: CacheEntry): TranscodeJobInfo {
    return {
      id: entry.jobId,
      itemId: entry.itemId,
      profile: entry.profile,
      status: 'ready',
      progress: 1,
      driveEnabled: this.driveEnabled,
      uploadProgress: entry.driveDownloadUrl ? 1 : undefined,
      sizeBytes: entry.sizeBytes,
      durationSeconds: entry.durationSeconds,
      fileName: entry.fileName,
      driveFileId: entry.driveFileId,
      driveShareUrl: entry.driveShareUrl,
      driveDownloadUrl: entry.driveDownloadUrl,
      createdAt: entry.createdAt,
      updatedAt: entry.lastAccessedAt,
    };
  }

  async detectNvenc(): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync(this.ffmpegPath, ['-hide_banner', '-encoders'], {
        timeout: 8000,
      });
      this.hevcNvencSupported = stdout.includes('hevc_nvenc');
      this.h264NvencSupported = stdout.includes('h264_nvenc');
      this.libx265Supported = stdout.includes('libx265');
      this.nvencSupported = this.hevcNvencSupported || this.h264NvencSupported;
    } catch {
      this.hevcNvencSupported = false;
      this.h264NvencSupported = false;
      this.libx265Supported = false;
      this.nvencSupported = false;
    }
    return this.nvencSupported;
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  listJobs(): TranscodeJobInfo[] {
    const list: TranscodeJobInfo[] = [];
    const seen = new Set<string>();

    for (const job of this.jobs.values()) {
      seen.add(job.id);
      list.push(this.toPublic(job));
    }
    for (const entry of this.cache.list()) {
      if (seen.has(entry.jobId)) continue;
      list.push(this.fromCache(entry));
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getJob(jobId: string): TranscodeJobInfo | null {
    const job = this.jobs.get(jobId);
    if (job) return this.toPublic(job);

    const cached = this.cache.getByJobId(jobId);
    if (cached) return this.fromCache(cached);
    return null;
  }

  getCompletedFile(jobId: string): { filePath: string; fileName: string; sizeBytes: number } | null {
    const cached = this.cache.getByJobId(jobId);
    if (cached) {
      return {
        filePath: cached.filePath,
        fileName: cached.fileName,
        sizeBytes: cached.sizeBytes,
      };
    }
    const job = this.jobs.get(jobId);
    if (job && job.status === 'ready' && fs.existsSync(job.outputPath)) {
      const st = fs.statSync(job.outputPath);
      return {
        filePath: job.outputPath,
        fileName: job.fileName,
        sizeBytes: st.size,
      };
    }
    return null;
  }

  startOrGetJob(item: ResolvedMediaItem, profile: TranscodeProfile): TranscodeJobInfo {
    const key = buildTranscodeCacheKey(item.id, profile);

    // 1. Existing in-flight job (queued / encoding / uploading)
    const existingId = this.keyToJobId.get(key);
    if (existingId) {
      const existing = this.jobs.get(existingId);
      if (
        existing &&
        (existing.status === 'queued' || existing.status === 'encoding' || existing.status === 'uploading')
      ) {
        return this.toPublic(existing);
      }
      // Finished/failed jobs: the LRU cache below is the source of truth
      if (existing) {
        this.jobs.delete(existingId);
        this.keyToJobId.delete(key);
      }
    }

    // 2. LRU cache hit: skip encoding (and uploading too when the Drive copy already exists)
    const cached = this.cache.getByKey(key);
    if (cached) {
      if (this.drive && !cached.driveDownloadUrl && !this.inDriveCooldown(key)) {
        return this.startUploadOnlyJob(cached);
      }
      return this.fromCache(cached);
    }

    if (!fs.existsSync(item.path)) {
      throw new Error(`Source file not found on server: ${item.path}`);
    }

    const jobId = crypto.randomBytes(8).toString('hex');
    const baseName = this.buildFileName(item, profile);
    const outputPath = path.join(this.cache.cacheDir, `${jobId}.mkv`);
    const tempPath = `${outputPath}.tmp`;

    const now = Date.now();
    const job: InternalJob = {
      id: jobId,
      key,
      itemId: item.id,
      profile,
      status: 'queued',
      progress: 0,
      driveEnabled: this.driveEnabled,
      sizeBytes: 0,
      durationSeconds: item.durationSeconds,
      fileName: baseName,
      sourcePath: item.path,
      outputPath,
      tempPath,
      createdAt: now,
      updatedAt: now,
    };

    this.jobs.set(jobId, job);
    this.keyToJobId.set(key, jobId);
    this.queue.push(jobId);
    this.pumpQueue();

    return this.toPublic(job);
  }

  cancelOrDelete(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (job) {
      job.cancelled = true;
      job.probe?.abort();
      const proc = job.proc;
      if (proc && !proc.killed) {
        proc.kill('SIGTERM');
        const forceStop = setTimeout(() => proc.kill('SIGKILL'), 5000);
        forceStop.unref();
        proc.once('close', () => clearTimeout(forceStop));
      }
      job.upload?.cancel();
      job.status = 'cancelled';
      job.updatedAt = Date.now();
      this.queue = this.queue.filter((id) => id !== jobId);
      try {
        fs.rmSync(job.tempPath, { force: true });
      } catch {
        // ignore
      }
      this.jobs.delete(jobId);
      this.keyToJobId.delete(job.key);
      const removed = this.cache.removeByJobId(jobId);
      this.forgetEntries(removed ? [removed] : []);
      return true;
    }
    const removed = this.cache.removeByJobId(jobId);
    if (!removed) return false;
    this.forgetEntries([removed]);
    return true;
  }

  private forgetEntries(entries: CacheEntry[]): void {
    for (const entry of entries) {
      this.jobs.delete(entry.jobId);
      if (this.keyToJobId.get(entry.key) === entry.jobId) this.keyToJobId.delete(entry.key);
      this.driveFailedAt.delete(entry.key);
      if (entry.driveRemotePath) void this.drive?.deleteRemote(entry.driveRemotePath);
    }
  }

  private inDriveCooldown(key: string): boolean {
    const failedAt = this.driveFailedAt.get(key);
    return failedAt !== undefined && Date.now() - failedAt < DRIVE_RETRY_COOLDOWN_MS;
  }

  private startUploadOnlyJob(cached: CacheEntry): TranscodeJobInfo {
    const now = Date.now();
    const job: InternalJob = {
      id: cached.jobId,
      key: cached.key,
      itemId: cached.itemId,
      profile: cached.profile,
      status: 'uploading',
      progress: 1,
      driveEnabled: true,
      uploadProgress: 0,
      sizeBytes: cached.sizeBytes,
      durationSeconds: cached.durationSeconds,
      fileName: cached.fileName,
      sourcePath: '',
      outputPath: cached.filePath,
      tempPath: `${cached.filePath}.tmp`,
      createdAt: cached.createdAt,
      updatedAt: now,
    };
    this.jobs.set(job.id, job);
    this.keyToJobId.set(job.key, job.id);
    void this.runUpload(job);
    return this.toPublic(job);
  }

  /**
   * Stage 2: upload the finished encode to Google Drive. Runs outside the encoder slot so the
   * GPU can start the next queued encode. Never fails the job: on error it falls back to the
   * local file endpoint.
   */
  private async runUpload(job: InternalJob): Promise<void> {
    const drive = this.drive;
    if (!drive) return;
    job.status = 'uploading';
    job.uploadProgress = 0;
    job.updatedAt = Date.now();

    const objectName = buildDriveObjectName({
      itemId: job.itemId,
      title: job.fileName.replace(/\.[^.]+$/, '').replace(/\s*\[(1080p|720p|540p)\]$/, ''),
      profile: job.profile,
      extension: path.extname(job.outputPath).slice(1) || 'mkv',
    });

    const startedAt = Date.now();
    try {
      const handle = drive.upload(job.outputPath, objectName, (p) => {
        job.uploadProgress = Math.min(0.999, p.progress);
        job.uploadSpeedBytesPerSec = p.speedBytesPerSec;
        job.uploadEtaSeconds = p.etaSeconds;
        job.updatedAt = Date.now();
      });
      job.upload = handle;
      const result = await handle.promise;
      if (job.cancelled) return;

      this.cache.setDriveInfo(job.key, {
        driveRemotePath: result.remotePath,
        driveFileId: result.fileId,
        driveShareUrl: result.shareUrl,
        driveDownloadUrl: result.downloadUrl,
      });
      this.driveFailedAt.delete(job.key);
      job.driveFileId = result.fileId;
      job.driveShareUrl = result.shareUrl;
      job.driveDownloadUrl = result.downloadUrl;
      job.uploadProgress = 1;
      job.uploadEtaSeconds = 0;
      console.log(
        `[watch-together-transcoder] Drive upload done for ${job.id} (${objectName}) in ${Math.round((Date.now() - startedAt) / 1000)}s`,
      );
    } catch (err) {
      if (job.cancelled) return;
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[watch-together-transcoder] Drive upload failed for ${job.id} (${objectName}); serving from server instead: ${message}`,
      );
      this.driveFailedAt.set(job.key, Date.now());
      job.driveError = message;
    } finally {
      job.upload = undefined;
    }

    job.status = 'ready';
    job.uploadSpeedBytesPerSec = undefined;
    job.updatedAt = Date.now();
  }

  private buildFileName(item: ResolvedMediaItem, profile: TranscodeProfile): string {
    if (item.type === 'Episode' && item.seriesName) {
      const s = String(item.seasonNumber ?? 1).padStart(2, '0');
      const e = String(item.episodeNumber ?? 1).padStart(2, '0');
      return `${sanitizeFilename(item.seriesName)} - S${s}E${e} - ${sanitizeFilename(item.name)} [${profile}].mkv`;
    }
    const yearPart = item.year ? ` (${item.year})` : '';
    return `${sanitizeFilename(item.name)}${yearPart} [${profile}].mkv`;
  }

  private pumpQueue(): void {
    while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      const nextId = this.queue.shift()!;
      const job = this.jobs.get(nextId);
      if (!job || job.cancelled) continue;
      this.activeCount++;
      void this.runJob(job).catch((err: unknown) => {
        if (job.cancelled) return;
        job.status = 'error';
        job.error = err instanceof Error ? err.message : String(err);
        job.updatedAt = Date.now();
      }).finally(() => {
        // FFmpeg may still have created a partial file after the cancellation request.
        if (job.cancelled || job.status === 'error') {
          try {
            fs.rmSync(job.tempPath, { force: true });
          } catch {
            // Startup cleanup retries leftover temp files.
          }
        }
        this.pruneFailedJobs();
        this.activeCount = Math.max(0, this.activeCount - 1);
        this.pumpQueue();
      });
    }
  }

  private pruneFailedJobs(): void {
    const failures = [...this.jobs.values()].filter((job) => job.status === 'error');
    for (const job of failures.slice(0, -100)) {
      this.jobs.delete(job.id);
      this.keyToJobId.delete(job.key);
    }
  }

  private async probeFile(job: InternalJob): Promise<ProbeOutput> {
    job.probe = new AbortController();
    try {
      const { stdout } = await execFileAsync(
        this.ffprobePath,
        [
          '-v',
          'error',
          '-show_entries',
          'stream=index,codec_type,codec_name,pix_fmt,avg_frame_rate:format=duration',
          '-of',
          'json',
          job.sourcePath,
        ],
        { timeout: 15_000, signal: job.probe.signal },
      );
      return JSON.parse(stdout) as ProbeOutput;
    } catch {
      return {};
    } finally {
      job.probe = undefined;
    }
  }

  getEncoderAttempts(
    cudaDecodeEligible: boolean,
  ): Array<{ encoder: TranscodeEncoder; useCudaDecode: boolean }> {
    const cpuFallback: TranscodeEncoder = this.libx265Supported ? 'libx265' : 'libx264';

    if (this.hevcNvencSupported) {
      return cudaDecodeEligible
        ? [
            { encoder: 'hevc_nvenc', useCudaDecode: true },
            { encoder: 'hevc_nvenc', useCudaDecode: false },
            { encoder: cpuFallback, useCudaDecode: false },
          ]
        : [
            { encoder: 'hevc_nvenc', useCudaDecode: false },
            { encoder: cpuFallback, useCudaDecode: false },
          ];
    }

    if (this.h264NvencSupported || this.nvencSupported) {
      return cudaDecodeEligible
        ? [
            { encoder: 'h264_nvenc', useCudaDecode: true },
            { encoder: 'h264_nvenc', useCudaDecode: false },
            { encoder: cpuFallback, useCudaDecode: false },
          ]
        : [
            { encoder: 'h264_nvenc', useCudaDecode: false },
            { encoder: cpuFallback, useCudaDecode: false },
          ];
    }

    return [{ encoder: cpuFallback, useCudaDecode: false }];
  }

  buildFfmpegArgs(
    job: Pick<InternalJob, 'profile' | 'sourcePath' | 'tempPath'>,
    probe: ProbeOutput,
    encoder: TranscodeEncoder,
    useCudaDecode = false,
  ): string[] {
    const cfg = PROFILE_CONFIG[job.profile];
    const isNvenc = encoder === 'hevc_nvenc' || encoder === 'h264_nvenc';
    const cudaPipeline = isNvenc && useCudaDecode;

    const args: string[] = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-progress',
      'pipe:1',
      '-nostats',
    ];

    if (cudaPipeline) {
      args.push('-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda');
    }

    args.push(
      '-i',
      job.sourcePath,
      '-map',
      '0:v:0',
      '-map',
      '0:a?',
    );

    // Map text subtitle streams explicitly so bitmap subs never break MKV remux or bloat size.
    // Clients apply the same codec rule (shared/subtitle-codecs.ts) to map Jellyfin subtitle
    // indices onto this output, and match by the language/title/forced metadata ffmpeg keeps.
    const streams = probe.streams || [];
    const subCodecArgs: string[] = [];
    let outSubIdx = 0;
    let hasAssSub = false;

    for (const s of streams) {
      if (s.codec_type !== 'subtitle') continue;
      const codec = (s.codec_name || '').toLowerCase();
      if (TEXT_SUB_COPY_CODECS.has(codec)) {
        args.push('-map', `0:${s.index}`);
        subCodecArgs.push(`-c:s:${outSubIdx}`, 'copy');
        if (codec === 'ass' || codec === 'ssa') hasAssSub = true;
        outSubIdx++;
      } else if (TEXT_SUB_CONVERT_CODECS.has(codec)) {
        args.push('-map', `0:${s.index}`);
        subCodecArgs.push(`-c:s:${outSubIdx}`, 'srt');
        outSubIdx++;
      }
    }

    if (hasAssSub) {
      args.push('-map', '0:t?', '-c:t', 'copy');
    }

    const scaleFilter = cudaPipeline
      ? `scale_cuda=-2:'min(${cfg.maxHeight},ih)':format=nv12`
      : `scale=-2:'min(${cfg.maxHeight},ih)',format=yuv420p`;

    // Video encoding: pure CQ VBR (-b:v 0) with NVENC (no -bf > 0 for Volta GTX 1650 HEVC compatibility)
    if (encoder === 'hevc_nvenc') {
      args.push(
        '-c:v',
        'hevc_nvenc',
        '-preset',
        'p6',
        '-rc',
        'vbr',
        '-b:v',
        '0',
        '-cq',
        cfg.hevcNvencCq,
        '-maxrate',
        cfg.maxRate,
        '-bufsize',
        cfg.bufSize,
        '-spatial-aq',
        '1',
        '-vf',
        scaleFilter,
      );
    } else if (encoder === 'h264_nvenc') {
      args.push(
        '-c:v',
        'h264_nvenc',
        '-preset',
        'p6',
        '-rc',
        'vbr',
        '-b:v',
        '0',
        '-cq',
        cfg.h264NvencCq,
        '-maxrate',
        cfg.maxRate,
        '-bufsize',
        cfg.bufSize,
        '-spatial-aq',
        '1',
        '-vf',
        scaleFilter,
      );
    } else if (encoder === 'libx265') {
      args.push(
        '-c:v',
        'libx265',
        '-preset',
        'fast',
        '-crf',
        cfg.libx265Crf,
        '-maxrate',
        cfg.maxRate,
        '-bufsize',
        cfg.bufSize,
        '-vf',
        scaleFilter,
      );
    } else {
      args.push(
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        cfg.libx264Crf,
        '-maxrate',
        cfg.maxRate,
        '-bufsize',
        cfg.bufSize,
        '-vf',
        scaleFilter,
      );
    }

    // Re-encode all mapped audio tracks to compact stereo Opus (preserving track order for SyncPlay)
    args.push(
      '-c:a',
      'libopus',
      '-ac',
      '2',
      '-b:a',
      cfg.audioBitrate,
      ...subCodecArgs,
      '-f',
      'matroska',
      job.tempPath,
    );
    return args;
  }

  private async runJob(job: InternalJob): Promise<void> {
    job.status = 'encoding';
    job.updatedAt = Date.now();

    const probe = await this.probeFile(job);
    const probedDuration = probe.format?.duration ? Number(probe.format.duration) : 0;
    if (probedDuration > 0 && Number.isFinite(probedDuration)) {
      job.durationSeconds = probedDuration;
    }

    const videoStream = (probe.streams || []).find((s) => s.codec_type === 'video');
    const sourceFps = parseFrameRate(videoStream?.avg_frame_rate);
    const cudaDecodeEligible = canUseCudaDecode(videoStream);

    const attempts = this.getEncoderAttempts(cudaDecodeEligible);

    let lastError = 'Transcode failed';

    for (const attempt of attempts) {
      if (job.cancelled) return;
      job.encoder = attempt.encoder;
      job.progress = 0;
      job.updatedAt = Date.now();

      const args = this.buildFfmpegArgs(job, probe, attempt.encoder, attempt.useCudaDecode);
      const result = await this.spawnFfmpeg(job, args, sourceFps);

      if (job.cancelled) return;

      if (result.ok) {
        const st = fs.statSync(job.tempPath);
        if (st.size === 0) throw new Error('FFmpeg produced an empty file');
        fs.renameSync(job.tempPath, job.outputPath);
        job.sizeBytes = st.size;
        job.progress = 1;
        job.etaSeconds = 0;
        job.updatedAt = Date.now();

        const protectedKeys = new Set<string>();
        for (const j of this.jobs.values()) {
          if (j.status === 'queued' || j.status === 'encoding' || j.status === 'uploading') {
            protectedKeys.add(j.key);
          }
        }
        const evicted = this.cache.put(
          {
            key: job.key,
            jobId: job.id,
            itemId: job.itemId,
            profile: job.profile,
            filePath: job.outputPath,
            fileName: job.fileName,
            sizeBytes: st.size,
            durationSeconds: job.durationSeconds,
            createdAt: job.createdAt,
            lastAccessedAt: Date.now(),
          },
          protectedKeys,
        );
        this.forgetEntries(evicted);

        if (this.drive) {
          // Stage 2 runs outside the encoder slot (see runUpload)
          job.status = 'uploading';
          job.uploadProgress = 0;
          void this.runUpload(job);
        } else {
          job.status = 'ready';
        }
        return;
      }

      lastError = result.error || lastError;
      try {
        fs.rmSync(job.tempPath, { force: true });
      } catch {
        // ignore
      }
    }

    job.status = 'error';
    job.error = lastError;
    job.updatedAt = Date.now();
  }

  private spawnFfmpeg(
    job: InternalJob,
    args: string[],
    sourceFps: number,
  ): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve) => {
      const proc = spawn(this.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      job.proc = proc;

      const startedAt = Date.now();
      let stderrBuf = '';
      let stdoutLineBuf = '';
      let lastSpeedFloat = 0;
      let sawValidOutTime = false;

      const updateProgressFromSec = (currentSec: number) => {
        if (job.durationSeconds <= 0 || currentSec < 0) return;
        job.progress = Math.max(0, Math.min(0.995, currentSec / job.durationSeconds));
        const elapsedSec = (Date.now() - startedAt) / 1000;
        let effectiveSpeed = lastSpeedFloat;
        if (effectiveSpeed <= 0 && elapsedSec >= 0.5 && currentSec > 0) {
          effectiveSpeed = currentSec / elapsedSec;
          job.speed = `${effectiveSpeed.toFixed(1)}x`;
        }
        if (effectiveSpeed > 0) {
          const remainingMediaSec = Math.max(0, job.durationSeconds - currentSec);
          job.etaSeconds = Math.ceil(remainingMediaSec / effectiveSpeed);
        }
        job.updatedAt = Date.now();
      };

      proc.stderr.on('data', (chunk: Buffer) => {
        stderrBuf = (stderrBuf + chunk.toString('utf-8')).slice(-2000);
      });

      proc.stdout.on('data', (chunk: Buffer) => {
        stdoutLineBuf += chunk.toString('utf-8');
        const lines = stdoutLineBuf.split(/\r?\n/);
        stdoutLineBuf = (lines.pop() || '').slice(-4096);

        for (const line of lines) {
          const eq = line.indexOf('=');
          if (eq === -1) continue;
          const k = line.slice(0, eq).trim();
          const v = line.slice(eq + 1).trim();

          if (k === 'speed') {
            const parsedSpeed = parseFloat(v.replace(/x$/i, ''));
            if (Number.isFinite(parsedSpeed) && parsedSpeed > 0) {
              lastSpeedFloat = parsedSpeed;
              job.speed = v;
            }
          } else if (k === 'out_time_us' || k === 'out_time_ms') {
            const us = Number(v);
            if (Number.isFinite(us) && us >= 0) {
              sawValidOutTime = true;
              updateProgressFromSec(us / 1_000_000);
            }
          } else if (k === 'frame' && !sawValidOutTime) {
            const frames = Number(v);
            if (Number.isFinite(frames) && frames > 0 && sourceFps > 0) {
              updateProgressFromSec(frames / sourceFps);
            }
          }
        }
      });

      proc.on('error', (err) => {
        job.proc = undefined;
        resolve({ ok: false, error: err.message });
      });

      proc.on('close', (code) => {
        job.proc = undefined;
        if (code === 0) {
          resolve({ ok: true });
        } else {
          resolve({ ok: false, error: stderrBuf.trim() || `ffmpeg exited with code ${code}` });
        }
      });
    });
  }

  private toPublic(job: InternalJob): TranscodeJobInfo {
    return {
      id: job.id,
      itemId: job.itemId,
      profile: job.profile,
      status: job.status,
      progress: job.progress,
      speed: job.speed,
      etaSeconds: job.etaSeconds,
      driveEnabled: this.driveEnabled,
      uploadProgress: job.uploadProgress,
      uploadSpeedBytesPerSec: job.uploadSpeedBytesPerSec,
      uploadEtaSeconds: job.uploadEtaSeconds,
      driveFileId: job.driveFileId,
      driveShareUrl: job.driveShareUrl,
      driveDownloadUrl: job.driveDownloadUrl,
      driveError: job.driveError,
      sizeBytes: job.sizeBytes,
      durationSeconds: job.durationSeconds,
      fileName: job.fileName,
      encoder: job.encoder,
      error: job.error,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
  }
}
