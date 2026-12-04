import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TranscodeLruCache } from '../server/src/cache';
import { TranscoderManager, canUseCudaDecode } from '../server/src/transcoder';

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
