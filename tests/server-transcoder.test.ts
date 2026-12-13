import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TranscodeLruCache } from '../server/src/cache';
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

describe('TranscoderManager.buildFfmpegArgs', () => {
  it('uses -hwaccel cuda and scale_cuda when both NVENC and CUDA decode are enabled', () => {
    const mgr = makeManager();
    const args = mgr.buildFfmpegArgs(
      { profile: '720p', sourcePath: '/in.mkv', tempPath: '/out.mkv.tmp' },
      { streams: [{ index: 0, codec_type: 'video', codec_name: 'hevc', pix_fmt: 'yuv420p10le' }] },
      true,
      true,
    );

    const hwIdx = args.indexOf('-hwaccel');
    const inIdx = args.indexOf('-i');
    expect(hwIdx).toBeGreaterThan(-1);
    expect(hwIdx).toBeLessThan(inIdx);
    expect(args.slice(hwIdx, hwIdx + 4)).toEqual(['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda']);
    expect(args).toContain("scale_cuda=-2:'min(720,ih)':format=nv12");
    expect(args).toContain('h264_nvenc');
  });

  it('uses CPU decode + scale filter when NVENC is enabled without CUDA decode (AV1/fallback)', () => {
    const mgr = makeManager();
    const args = mgr.buildFfmpegArgs(
      { profile: '1080p', sourcePath: '/av1.mkv', tempPath: '/out.mkv.tmp' },
      { streams: [{ index: 0, codec_type: 'video', codec_name: 'av1', pix_fmt: 'yuv420p10le' }] },
      true,
      false,
    );

    expect(args).not.toContain('-hwaccel');
    expect(args).toContain("scale=-2:'min(1080,ih)',format=yuv420p");
    expect(args).toContain('h264_nvenc');
  });

  it('falls back to libx264 cleanly without CUDA flags', () => {
    const mgr = makeManager();
    const args = mgr.buildFfmpegArgs(
      { profile: '720p', sourcePath: '/in.mkv', tempPath: '/out.mkv.tmp' },
      { streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' }] },
      false,
      true,
    );

    expect(args).not.toContain('-hwaccel');
    expect(args).toContain('libx264');
    expect(args).toContain("scale=-2:'min(720,ih)',format=yuv420p");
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
    cache.put({
      key: 'item-1:720p',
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
    return { mgr, drive, cache, item };
  }

  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('uploads a cached encode once, reports upload progress, then persists Drive links so repeats skip both stages', async () => {
    const { mgr, drive, cache, item } = setup();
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
    expect(cache.getByKey('item-1:720p')?.driveDownloadUrl).toContain('FILEID12345');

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
});
