import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TranscodeLruCache } from '../server/src/cache';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-cache-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('TranscodeLruCache', () => {
  it('evicts least-recently-used entries when exceeding maxBytes', () => {
    const dir = makeTempDir();
    const cache = new TranscodeLruCache(dir, 2500);

    const f1 = path.join(dir, 'j1.mkv');
    const f2 = path.join(dir, 'j2.mkv');
    const f3 = path.join(dir, 'j3.mkv');
    fs.writeFileSync(f1, Buffer.alloc(1000, 1));
    fs.writeFileSync(f2, Buffer.alloc(1000, 2));
    fs.writeFileSync(f3, Buffer.alloc(1000, 3));

    cache.put({
      key: 'item1:720p',
      jobId: 'j1',
      itemId: 'item1',
      profile: '720p',
      filePath: f1,
      fileName: 'item1.mkv',
      sizeBytes: 1000,
      durationSeconds: 10,
      createdAt: 100,
      lastAccessedAt: 100,
    });
    cache.put({
      key: 'item2:720p',
      jobId: 'j2',
      itemId: 'item2',
      profile: '720p',
      filePath: f2,
      fileName: 'item2.mkv',
      sizeBytes: 1000,
      durationSeconds: 10,
      createdAt: 200,
      lastAccessedAt: 200,
    });

    // Touch item1 so item2 becomes the least-recently-used
    const hit = cache.getByKey('item1:720p');
    expect(hit?.jobId).toBe('j1');

    // Adding item3 pushes total to 3000 > 2500 => item2 should be evicted
    const evicted = cache.put({
      key: 'item3:720p',
      jobId: 'j3',
      itemId: 'item3',
      profile: '720p',
      filePath: f3,
      fileName: 'item3.mkv',
      sizeBytes: 1000,
      durationSeconds: 10,
      createdAt: 300,
      lastAccessedAt: 300,
    });

    expect(evicted.map((e) => e.jobId)).toEqual(['j2']);
    expect(fs.existsSync(f2)).toBe(false);
    expect(fs.existsSync(f1)).toBe(true);
    expect(fs.existsSync(f3)).toBe(true);
    expect(cache.totalBytes()).toBe(2000);
  });

  it('persists index across restarts and cleans up orphan .tmp files', () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'j1.mkv');
    const orphan = path.join(dir, 'aborted.mkv.tmp');
    fs.writeFileSync(f1, Buffer.alloc(512, 9));
    fs.writeFileSync(orphan, Buffer.alloc(128, 0));

    const c1 = new TranscodeLruCache(dir, 10_000);
    c1.put({
      key: 'item1:1080p',
      jobId: 'j1',
      itemId: 'item1',
      profile: '1080p',
      filePath: f1,
      fileName: 'item1.mkv',
      sizeBytes: 512,
      durationSeconds: 20,
      createdAt: 100,
      lastAccessedAt: 100,
    });

    const c2 = new TranscodeLruCache(dir, 10_000);
    expect(fs.existsSync(orphan)).toBe(false);
    expect(c2.getByJobId('j1')?.sizeBytes).toBe(512);
  });
});
