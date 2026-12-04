import { spawn, execFile, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { sanitizeFilename } from '../../shared/download-utils';
import type { ResolvedMediaItem } from './auth';
import { TranscodeLruCache, type TranscodeProfile } from './cache';

const execFileAsync = promisify(execFile);

export type TranscodeJobStatus = 'queued' | 'transcoding' | 'ready' | 'error' | 'cancelled';

export interface TranscodeJobInfo {
  id: string;
  itemId: string;
  profile: TranscodeProfile;
  status: TranscodeJobStatus;
  progress: number; // 0..1
  speed?: string;
  etaSeconds?: number;
  sizeBytes: number;
  durationSeconds: number;
  fileName: string;
  encoder?: 'h264_nvenc' | 'libx264';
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

const TEXT_SUB_COPY_CODECS = new Set(['ass', 'ssa', 'subrip', 'srt', 'webvtt']);
const TEXT_SUB_CONVERT_CODECS = new Set(['mov_text', 'text', 'ttml']);

export interface TranscoderOptions {
  ffmpegPath: string;
  ffprobePath: string;
  cache: TranscodeLruCache;
  maxConcurrent?: number;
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
  public nvencSupported = false;

  constructor(opts: TranscoderOptions) {
    this.ffmpegPath = opts.ffmpegPath;
    this.ffprobePath = opts.ffprobePath;
    this.cache = opts.cache;
    this.maxConcurrent = opts.maxConcurrent ?? 1;
  }

  async detectNvenc(): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync(this.ffmpegPath, ['-hide_banner', '-encoders'], {
        timeout: 8000,
      });
      this.nvencSupported = stdout.includes('h264_nvenc');
    } catch {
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
      list.push({
        id: entry.jobId,
        itemId: entry.itemId,
        profile: entry.profile,
        status: 'ready',
        progress: 1,
        sizeBytes: entry.sizeBytes,
        durationSeconds: entry.durationSeconds,
        fileName: entry.fileName,
        createdAt: entry.createdAt,
        updatedAt: entry.lastAccessedAt,
      });
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getJob(jobId: string): TranscodeJobInfo | null {
    const job = this.jobs.get(jobId);
    if (job) return this.toPublic(job);

    const cached = this.cache.getByJobId(jobId);
    if (cached) {
      return {
        id: cached.jobId,
        itemId: cached.itemId,
        profile: cached.profile,
        status: 'ready',
        progress: 1,
        sizeBytes: cached.sizeBytes,
        durationSeconds: cached.durationSeconds,
        fileName: cached.fileName,
        createdAt: cached.createdAt,
        updatedAt: cached.lastAccessedAt,
      };
    }
    return null;
  }

  getCompletedFile(jobId: string): { filePath: string; fileName: string; sizeBytes: number } | null {
    const cached = this.cache.getByJobId(jobId);
    if (cached && fs.existsSync(cached.filePath)) {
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
    const key = `${item.id}:${profile}`;

    // 1. Check LRU cache
    const cached = this.cache.getByKey(key);
    if (cached) {
      return {
        id: cached.jobId,
        itemId: cached.itemId,
        profile: cached.profile,
        status: 'ready',
        progress: 1,
        sizeBytes: cached.sizeBytes,
        durationSeconds: cached.durationSeconds,
        fileName: cached.fileName,
        createdAt: cached.createdAt,
        updatedAt: cached.lastAccessedAt,
      };
    }

    // 2. Check existing active/queued job
    const existingId = this.keyToJobId.get(key);
    if (existingId) {
      const existing = this.jobs.get(existingId);
      if (existing && (existing.status === 'queued' || existing.status === 'transcoding' || existing.status === 'ready')) {
        return this.toPublic(existing);
      }
    }

    if (!fs.existsSync(item.path)) {
      throw new Error(`Source file not found on server: ${item.path}`);
    }

    const jobId = crypto.createHash('sha1').update(`${key}:${Date.now()}`).digest('hex').slice(0, 16);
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
      if (job.proc && !job.proc.killed) {
        job.proc.kill('SIGTERM');
      }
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
      this.cache.deleteByJobId(jobId);
      return true;
    }
    return this.cache.deleteByJobId(jobId);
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
      void this.runJob(job).finally(() => {
        this.activeCount = Math.max(0, this.activeCount - 1);
        this.pumpQueue();
      });
    }
  }

  private async probeFile(filePath: string): Promise<ProbeOutput> {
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
          filePath,
        ],
        { timeout: 15_000 },
      );
      return JSON.parse(stdout) as ProbeOutput;
    } catch {
      return {};
    }
  }

  buildFfmpegArgs(
    job: Pick<InternalJob, 'profile' | 'sourcePath' | 'tempPath'>,
    probe: ProbeOutput,
    useNvenc: boolean,
    useCudaDecode = false,
  ): string[] {
    const is1080 = job.profile === '1080p';
    const maxHeight = is1080 ? 1080 : 720;
    const targetBitrate = is1080 ? '4500k' : '2200k';
    const maxRate = is1080 ? '6000k' : '3000k';
    const bufSize = is1080 ? '9000k' : '4500k';
    const cudaPipeline = useNvenc && useCudaDecode;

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

    // Map text subtitle streams explicitly so bitmap subs never break MKV remux or bloat size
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

    // Video encoding: CUDA NVDEC + scale_cuda + NVENC for h264/hevc/vp9, CPU decode + NVENC for AV1/fallback, or libx264
    if (useNvenc) {
      args.push(
        '-c:v',
        'h264_nvenc',
        '-preset',
        'p4',
        '-rc',
        'vbr',
        '-cq',
        is1080 ? '23' : '24',
        '-b:v',
        targetBitrate,
        '-maxrate',
        maxRate,
        '-bufsize',
        bufSize,
        '-vf',
        cudaPipeline
          ? `scale_cuda=-2:'min(${maxHeight},ih)':format=nv12`
          : `scale=-2:'min(${maxHeight},ih)',format=yuv420p`,
      );
    } else {
      args.push(
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        is1080 ? '22' : '23',
        '-maxrate',
        maxRate,
        '-bufsize',
        bufSize,
        '-vf',
        `scale=-2:'min(${maxHeight},ih)',format=yuv420p`,
      );
    }

    // Keep all audio tracks untouched
    args.push('-c:a', 'copy', ...subCodecArgs, '-f', 'matroska', job.tempPath);
    return args;
  }

  private async runJob(job: InternalJob): Promise<void> {
    job.status = 'transcoding';
    job.updatedAt = Date.now();

    const probe = await this.probeFile(job.sourcePath);
    const probedDuration = probe.format?.duration ? Number(probe.format.duration) : 0;
    if (probedDuration > 0 && Number.isFinite(probedDuration)) {
      job.durationSeconds = probedDuration;
    }

    const videoStream = (probe.streams || []).find((s) => s.codec_type === 'video');
    const sourceFps = parseFrameRate(videoStream?.avg_frame_rate);
    const cudaDecodeEligible = canUseCudaDecode(videoStream);

    const attempts: Array<{ useNvenc: boolean; useCudaDecode: boolean; label: 'h264_nvenc' | 'libx264' }> =
      this.nvencSupported
        ? cudaDecodeEligible
          ? [
              { useNvenc: true, useCudaDecode: true, label: 'h264_nvenc' },
              { useNvenc: true, useCudaDecode: false, label: 'h264_nvenc' },
              { useNvenc: false, useCudaDecode: false, label: 'libx264' },
            ]
          : [
              { useNvenc: true, useCudaDecode: false, label: 'h264_nvenc' },
              { useNvenc: false, useCudaDecode: false, label: 'libx264' },
            ]
        : [{ useNvenc: false, useCudaDecode: false, label: 'libx264' }];

    let lastError = 'Transcode failed';

    for (const attempt of attempts) {
      if (job.cancelled) return;
      job.encoder = attempt.label;
      job.progress = 0;
      job.updatedAt = Date.now();

      const args = this.buildFfmpegArgs(job, probe, attempt.useNvenc, attempt.useCudaDecode);
      const result = await this.spawnFfmpeg(job, args, sourceFps);

      if (job.cancelled) return;

      if (result.ok) {
        fs.renameSync(job.tempPath, job.outputPath);
        const st = fs.statSync(job.outputPath);
        job.sizeBytes = st.size;
        job.progress = 1;
        job.etaSeconds = 0;
        job.status = 'ready';
        job.updatedAt = Date.now();

        const protectedKeys = new Set<string>();
        for (const j of this.jobs.values()) {
          if (j.status === 'queued' || j.status === 'transcoding') {
            protectedKeys.add(j.key);
          }
        }
        this.cache.put(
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
        stdoutLineBuf = lines.pop() || '';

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
