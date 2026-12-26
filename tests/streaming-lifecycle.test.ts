import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DownloadManager } from '../electron/downloader';
import { JellyfinClient } from '../electron/jellyfin';
import { JellyfinAuthValidator } from '../server/src/auth';
import { createTranscoderServer } from '../server/src/index';
import { TranscodeLruCache } from '../server/src/cache';
import { TranscoderManager } from '../server/src/transcoder';
import type { DownloadEntry } from '../shared/types';

const dirs: string[] = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-stream-test-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('limits a throughput probe even when a proxy ignores Range and sends a full response', async () => {
  let pulls = 0;
  const cancel = vi.fn();
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(65536));
      if (++pulls >= 64) controller.close();
    },
    cancel,
  });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));
  const client = new JellyfinClient();
  expect(await client.measureThroughputMbps('movie')).toBeGreaterThan(0);
  expect(pulls).toBeLessThanOrEqual(17);
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('shares concurrent Jellyfin auth lookups and allows retry after an upstream error', async () => {
  const validator = new JellyfinAuthValidator('http://localhost');
  const fetchUser = vi.fn()
    .mockResolvedValueOnce(new Response('busy', { status: 503 }))
    .mockResolvedValueOnce(Response.json({ Id: 'id', Name: 'User' }));
  vi.stubGlobal('fetch', fetchUser);
  expect(await Promise.all([validator.validateToken('test'), validator.validateToken('test')]))
    .toEqual([null, null]);
  expect(await validator.validateToken('test')).toMatchObject({ userId: 'id' });
  expect(await validator.validateToken('test')).toMatchObject({ userId: 'id' });
  expect(fetchUser).toHaveBeenCalledTimes(2);
});

it('serves Unicode filenames and byte ranges without rewriting the cache index for each request', async () => {
  const dir = tempDir();
  const { server, cache, auth } = createTranscoderServer({ cacheDir: dir, clientLogsDir: dir });
  vi.spyOn(auth, 'validateToken').mockResolvedValue({ userId: '1', username: 'User', canDownload: true });
  const filePath = path.join(dir, 'test.mkv');
  fs.writeFileSync(filePath, '0123456789');
  const fileName = '東京 [720p].mkv';
  cache.put({
    key: 'movie:720p', itemId: 'movie', profile: '720p', jobId: 'test', filePath, fileName,
    sizeBytes: 10, durationSeconds: 1, createdAt: 1, lastAccessedAt: 1,
  });
  const writes = vi.spyOn(fs, 'writeFileSync');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test address');
    const url = `http://127.0.0.1:${address.port}/api/transcode/test/file`;
    const headers = { 'X-Emby-Token': 'test', Range: 'bytes=2-6' };
    const head = await fetch(url, { method: 'HEAD', headers });
    expect(head.status).toBe(206);
    expect(head.headers.get('content-disposition')).toContain(encodeURIComponent(fileName));
    const response = await fetch(url, { headers });
    expect(response.headers.get('content-range')).toBe('bytes 2-6/10');
    expect(await response.text()).toBe('23456');
    const invalid = await fetch(url, { headers: { ...headers, Range: 'bytes=10-' } });
    expect(invalid.status).toBe(416);
    expect(writes.mock.calls.some(([file]) => String(file).endsWith('cache-index.json.tmp'))).toBe(false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('cancels the upstream body if opening the local part file fails', async () => {
  const dir = tempDir();
  const cancel = vi.fn();
  const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(1024)); }, cancel });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));
  const manager = new DownloadManager({ getDownloads: () => [], saveDownloads: vi.fn() } as never, {} as never);
  const entry = { partPath: path.join(dir, 'missing', 'file.part'), filePath: path.join(dir, 'file.mkv') } as DownloadEntry;
  await expect(manager['downloadWithRangeResume'](entry, 'http://localhost', {}, new AbortController().signal))
    .rejects.toMatchObject({ code: 'ENOENT' });
  expect(cancel).toHaveBeenCalled();
});

it('reports failed FFmpeg finalization, removes partial files and runs the next queued job', async () => {
  const dir = tempDir();
  const cache = new TranscodeLruCache(dir, 1024);
  const manager = new TranscoderManager({ cache, ffmpegPath: 'unused', ffprobePath: 'unused' });
  vi.spyOn(manager, 'probeFile' as never).mockResolvedValue({});
  let calls = 0;
  vi.spyOn(manager, 'spawnFfmpeg' as never).mockImplementation(async (...args: unknown[]) => {
    const job = args[0] as { tempPath: string };
    fs.writeFileSync(job.tempPath, ++calls === 1 ? '' : 'video');
    return { ok: true };
  });
  const item = { id: 'a', name: 'Movie', path: dir, type: 'Movie', durationSeconds: 1 };
  const first = manager.startOrGetJob(item, '720p');
  const next = manager.startOrGetJob({ ...item, id: 'b' }, '720p');
  await vi.waitFor(() => expect(manager.getActiveCount()).toBe(0));
  expect(manager.getJob(first.id)).toMatchObject({ status: 'error', error: 'FFmpeg produced an empty file' });
  expect(manager.getJob(next.id)?.status).toBe('ready');
  expect(fs.readdirSync(dir).filter((file) => file.endsWith('.tmp'))).toEqual([]);
});
