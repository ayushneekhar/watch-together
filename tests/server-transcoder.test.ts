import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TranscodeLruCache, TRANSCODE_CACHE_VERSION, buildTranscodeCacheKey } from '../server/src/cache';
import { DriveUploader, type DriveUploadResult } from '../server/src/drive';
import { TranscoderManager, canUseCudaDecode } from '../server/src/transcoder';
import type { RcloneTransferProgress } from '../shared/drive';

const tempDirs: string[] = [];

function makeManager(): TranscoderManager {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-transcoder-test-'));
  tempDirs.push(dir);
  const cache = new TranscodeLruCache(dir, 1024 * 1024);
  return new TranscoderManager({
    ffmpegPath: 'ffmpeg',
    ffprobePath: 'ffprobe',
    cache,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('canUseCudaDecode', () => {
  it('enables CUDA NVDEC for h264 8-bit, hevc 8/10-bit, and vp9 8/10-bit', () => {
    expect(canUseCudaDecode({ index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' })).toBe(true);
    expect(canUseCudaDecode({ index: 0, codec_type: 'video', codec_name: 'hevc', pix_fmt: 'yuv420p10le' })).toBe(true);
    expect(canUseCudaDecode({ index: 0, codec_type: 'video', codec_name: 'vp9', pix_fmt: 'yuv420p10le' })).toBe(true);
  });

  it('disables CUDA NVDEC for AV1, H.264 10-bit (Hi10P), and unknown codecs', () => {
    expect(canUseCudaDecode({ index: 0, codec_type: 'video', codec_name: 'av1', pix_fmt: 'yuv420p10le' })).toBe(false);
    expect(canUseCudaDecode({ index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p10le' })).toBe(false);
    expect(canUseCudaDecode(undefined)).toBe(false);
  });
});

describe('TranscoderManager.getEncoderAttempts', () => {
  it('uses CUDA hevc_nvenc -> CPU hevc_nvenc -> libx265 when hevc_nvenc and libx265 are available', () => {
    const mgr = makeManager();
    mgr.hevcNvencSupported = true;
    mgr.h264NvencSupported = true;
    mgr.nvencSupported = true;
    mgr.libx265Supported = true;

    expect(mgr.getEncoderAttempts(true)).toEqual([
      { encoder: 'hevc_nvenc', useCudaDecode: true },
      { encoder: 'hevc_nvenc', useCudaDecode: false },
      { encoder: 'libx265', useCudaDecode: false },
    ]);
    expect(mgr.getEncoderAttempts(false)).toEqual([
      { encoder: 'hevc_nvenc', useCudaDecode: false },
      { encoder: 'libx265', useCudaDecode: false },
    ]);
  });

  it('falls back to libx264 when libx265 is unavailable', () => {
    const mgr = makeManager();
    mgr.hevcNvencSupported = true;
    mgr.nvencSupported = true;
    mgr.libx265Supported = false;

    expect(mgr.getEncoderAttempts(false)).toEqual([
      { encoder: 'hevc_nvenc', useCudaDecode: false },
      { encoder: 'libx264', useCudaDecode: false },
    ]);
  });

  it('uses h264_nvenc fallback when only h264_nvenc is available', () => {
    const mgr = makeManager();
    mgr.hevcNvencSupported = false;
    mgr.h264NvencSupported = true;
    mgr.nvencSupported = true;
    mgr.libx265Supported = false;

    expect(mgr.getEncoderAttempts(true)).toEqual([
      { encoder: 'h264_nvenc', useCudaDecode: true },
      { encoder: 'h264_nvenc', useCudaDecode: false },
      { encoder: 'libx264', useCudaDecode: false },
    ]);
  });

  it('uses CPU-only fallback when NVENC is unavailable', () => {
    const mgr = makeManager();
    mgr.libx265Supported = true;
    expect(mgr.getEncoderAttempts(true)).toEqual([{ encoder: 'libx265', useCudaDecode: false }]);

    mgr.libx265Supported = false;
    expect(mgr.getEncoderAttempts(true)).toEqual([{ encoder: 'libx264', useCudaDecode: false }]);
  });
});

describe('TranscoderManager.buildFfmpegArgs', () => {
  it('uses hevc_nvenc pure CQ VBR + CUDA decode + stereo Opus for 720p without B-frames', () => {
    const mgr = makeManager();
    const args = mgr.buildFfmpegArgs(
      { profile: '720p', sourcePath: '/in.mkv', tempPath: '/out.mkv.tmp' },
      { streams: [{ index: 0, codec_type: 'video', codec_name: 'hevc', pix_fmt: 'yuv420p10le' }] },
      'hevc_nvenc',
      true,
    );

    const hwIdx = args.indexOf('-hwaccel');
    const inIdx = args.indexOf('-i');
    expect(hwIdx).toBeGreaterThan(-1);
    expect(hwIdx).toBeLessThan(inIdx);
    expect(args.slice(hwIdx, hwIdx + 4)).toEqual(['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda']);
    expect(args).toContain("scale_cuda=-2:'min(720,ih)':format=nv12");
    expect(args).toContain('hevc_nvenc');
    expect(args).not.toContain('-bf');
    expect(args.slice(args.indexOf('-c:v'), args.indexOf('-vf'))).toEqual([
      '-c:v', 'hevc_nvenc',
      '-preset', 'p6',
      '-rc', 'vbr',
      '-b:v', '0',
      '-cq', '28',
      '-maxrate', '1500k',
      '-bufsize', '3000k',
      '-spatial-aq', '1',
    ]);
    expect(args).toContain('0:a?');
    expect(args.slice(args.indexOf('-c:a'), args.indexOf('-c:a') + 6)).toEqual([
      '-c:a', 'libopus', '-ac', '2', '-b:a', '96k',
    ]);
  });

  it('uses CPU decode + scale filter when hevc_nvenc is enabled without CUDA decode (1080p AV1)', () => {
    const mgr = makeManager();
    const args = mgr.buildFfmpegArgs(
      { profile: '1080p', sourcePath: '/av1.mkv', tempPath: '/out.mkv.tmp' },
      { streams: [{ index: 0, codec_type: 'video', codec_name: 'av1', pix_fmt: 'yuv420p10le' }] },
      'hevc_nvenc',
      false,
    );

    expect(args).not.toContain('-hwaccel');
    expect(args).toContain("scale=-2:'min(1080,ih)',format=yuv420p");
    expect(args).toContain('hevc_nvenc');
    expect(args.slice(args.indexOf('-cq'), args.indexOf('-cq') + 6)).toEqual([
      '-cq', '26', '-maxrate', '3000k', '-bufsize', '6000k',
    ]);
    expect(args.slice(args.indexOf('-c:a'), args.indexOf('-c:a') + 6)).toEqual([
      '-c:a', 'libopus', '-ac', '2', '-b:a', '128k',
    ]);
  });

  it('builds compact 540p profile args for hevc_nvenc and libx265', () => {
    const mgr = makeManager();
    const nvencArgs = mgr.buildFfmpegArgs(
      { profile: '540p', sourcePath: '/in.mkv', tempPath: '/out.mkv.tmp' },
      { streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' }] },
      'hevc_nvenc',
      true,
    );
    expect(nvencArgs).toContain("scale_cuda=-2:'min(540,ih)':format=nv12");
    expect(nvencArgs.slice(nvencArgs.indexOf('-cq'), nvencArgs.indexOf('-cq') + 6)).toEqual([
      '-cq', '30', '-maxrate', '950k', '-bufsize', '1900k',
    ]);
    expect(nvencArgs.slice(nvencArgs.indexOf('-c:a'), nvencArgs.indexOf('-c:a') + 6)).toEqual([
      '-c:a', 'libopus', '-ac', '2', '-b:a', '80k',
    ]);

    const cpuArgs = mgr.buildFfmpegArgs(
      { profile: '540p', sourcePath: '/in.mkv', tempPath: '/out.mkv.tmp' },
      { streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' }] },
      'libx265',
      true,
    );
    expect(cpuArgs).not.toContain('-hwaccel');
    expect(cpuArgs.slice(cpuArgs.indexOf('-c:v'), cpuArgs.indexOf('-vf'))).toEqual([
      '-c:v', 'libx265', '-preset', 'fast', '-crf', '28', '-maxrate', '950k', '-bufsize', '1900k',
    ]);
    expect(cpuArgs).toContain("scale=-2:'min(540,ih)',format=yuv420p");
  });

  it('falls back to libx264 cleanly without CUDA flags', () => {
    const mgr = makeManager();
    const args = mgr.buildFfmpegArgs(
      { profile: '720p', sourcePath: '/in.mkv', tempPath: '/out.mkv.tmp' },
      { streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' }] },
      'libx264',
      true,
    );

    expect(args).not.toContain('-hwaccel');
    expect(args).toContain('libx264');
    expect(args).toContain("scale=-2:'min(720,ih)',format=yuv420p");
    expect(args).toContain('libopus');
  });
});

describe('TranscoderManager Drive upload stage', () => {
  class FakeDrive extends DriveUploader {
    calls: Array<{ localPath: string; objectName: string }> = [];
    resolveUpload?: (r: DriveUploadResult) => void;
    rejectUpload?: (e: Error) => void;
    progress?: (p: RcloneTransferProgress) => void;

    constructor() {
      super({ rclonePath: 'rclone', remote: 'gdrive-test:WT' });
    }

    override upload(localPath: string, objectName: string, onProgress: (p: RcloneTransferProgress) => void) {
      this.calls.push({ localPath, objectName });
      this.progress = onProgress;
      const promise = new Promise<DriveUploadResult>((resolve, reject) => {
        this.resolveUpload = resolve;
        this.rejectUpload = reject;
      });
      return { promise, cancel: () => this.rejectUpload?.(new Error('Upload cancelled')) };
    }

    override async deleteRemote(): Promise<void> {}
  }

  function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-drive-test-'));
    tempDirs.push(dir);
    const cache = new TranscodeLruCache(dir, 1024 * 1024);
    const drive = new FakeDrive();
    const mgr = new TranscoderManager({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', cache, drive });
    const filePath = path.join(dir, 'job-1.mkv');
    fs.writeFileSync(filePath, Buffer.alloc(2048));
    const versionedKey = buildTranscodeCacheKey('item-1', '720p');
    cache.put({
      key: versionedKey,
      jobId: 'job-1',
      itemId: 'item-1',
      profile: '720p',
      filePath,
      fileName: 'Some Movie (2020) [720p].mkv',
      sizeBytes: 2048,
      durationSeconds: 100,
      createdAt: 1,
      lastAccessedAt: 1,
    });
    const item = { id: 'item-1', name: 'Some Movie', type: 'Movie', path: '/src.mkv', durationSeconds: 100 };
    return { mgr, drive, cache, item, versionedKey };
  }

  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('uploads a cached encode once, reports upload progress, then persists Drive links so repeats skip both stages', async () => {
    const { mgr, drive, cache, item, versionedKey } = setup();
    expect(mgr.driveEnabled).toBe(true);

    const first = mgr.startOrGetJob(item, '720p');
    expect(first.status).toBe('uploading');
    expect(first.progress).toBe(1);
    expect(drive.calls).toHaveLength(1);
    expect(drive.calls[0].objectName).toBe('item-1_Some_Movie_2020_720p.mkv');

    drive.progress!({ bytes: 1024, totalBytes: 2048, progress: 0.5, speedBytesPerSec: 4096 });
    expect(mgr.getJob('job-1')).toMatchObject({ status: 'uploading', uploadProgress: 0.5, uploadSpeedBytesPerSec: 4096 });

    drive.resolveUpload!({
      remotePath: 'gdrive-test:WT/item-1_Some_Movie_2020_720p.mkv',
      fileId: 'FILEID12345',
      shareUrl: 'https://drive.google.com/open?id=FILEID12345',
      downloadUrl: 'https://drive.usercontent.google.com/download?id=FILEID12345&export=download&confirm=t',
    });
    await flush();

    expect(mgr.getJob('job-1')).toMatchObject({ status: 'ready', uploadProgress: 1, driveFileId: 'FILEID12345' });
    expect(cache.getByKey(versionedKey)?.driveDownloadUrl).toContain('FILEID12345');

    const repeat = mgr.startOrGetJob(item, '720p');
    expect(repeat.status).toBe('ready');
    expect(repeat.driveDownloadUrl).toContain('FILEID12345');
    expect(drive.calls).toHaveLength(1);
  });

  it('falls back to the local file (job ready, no Drive URL) when the upload fails', async () => {
    const { mgr, drive, item } = setup();
    mgr.startOrGetJob(item, '720p');
    drive.rejectUpload!(new Error('quota exceeded'));
    await flush();

    const job = mgr.getJob('job-1');
    expect(job).toMatchObject({ status: 'ready', driveError: 'quota exceeded' });
    expect(job?.driveDownloadUrl).toBeUndefined();
    expect(mgr.getCompletedFile('job-1')?.sizeBytes).toBe(2048);

    // Within the cooldown we don't hammer Drive again
    expect(mgr.startOrGetJob(item, '720p').status).toBe('ready');
    expect(drive.calls).toHaveLength(1);
  });

  it('ignores legacy unversioned cache entries and strips [540p] when naming Drive uploads', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-cache-ver-test-'));
    tempDirs.push(dir);
    const cache = new TranscodeLruCache(dir, 1024 * 1024);
    const drive = new FakeDrive();
    const mgr = new TranscoderManager({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', cache, drive });

    // Legacy H.264 cache entry (no codec version suffix)
    const legacyPath = path.join(dir, 'legacy.mkv');
    fs.writeFileSync(legacyPath, Buffer.alloc(1024));
    cache.put({
      key: 'item-legacy:720p',
      jobId: 'legacy-job',
      itemId: 'item-legacy',
      profile: '720p',
      filePath: legacyPath,
      fileName: 'Legacy Movie (2020) [720p].mkv',
      sizeBytes: 1024,
      durationSeconds: 100,
      createdAt: 1,
      lastAccessedAt: 1,
    });
    // Requesting 720p for item-legacy should miss the legacy cache key and fail on missing source file
    expect(() =>
      mgr.startOrGetJob(
        { id: 'item-legacy', name: 'Legacy Movie', type: 'Movie', path: '/does-not-exist.mkv', durationSeconds: 100 },
        '720p',
      ),
    ).toThrow(/Source file not found/);

    // Versioned 540p cache entry should hit and produce clean Drive object name
    const p540 = path.join(dir, 'job-540.mkv');
    fs.writeFileSync(p540, Buffer.alloc(1024));
    cache.put({
      key: `item-2:540p:${TRANSCODE_CACHE_VERSION}`,
      jobId: 'job-540',
      itemId: 'item-2',
      profile: '540p',
      filePath: p540,
      fileName: 'Compact Film (2024) [540p].mkv',
      sizeBytes: 1024,
      durationSeconds: 100,
      createdAt: 1,
      lastAccessedAt: 1,
    });
    const job540 = mgr.startOrGetJob(
      { id: 'item-2', name: 'Compact Film', type: 'Movie', path: '/src.mkv', durationSeconds: 100 },
      '540p',
    );
    expect(job540.status).toBe('uploading');
    expect(drive.calls[0].objectName).toBe('item-2_Compact_Film_2024_540p.mkv');
  });
});
