import fs from 'node:fs';
import path from 'node:path';

export type TranscodeProfile = '1080p' | '720p' | '540p';

export const TRANSCODE_CACHE_VERSION = 'hevc-v1';

export function buildTranscodeCacheKey(itemId: string, profile: TranscodeProfile): string {
  return `${itemId}:${profile}:${TRANSCODE_CACHE_VERSION}`;
}

export interface CacheEntry {
  key: string; // `${itemId}:${profile}:${TRANSCODE_CACHE_VERSION}`
  jobId: string;
  itemId: string;
  profile: TranscodeProfile;
  filePath: string;
  fileName: string;
  sizeBytes: number;
  durationSeconds: number;
  createdAt: number;
  lastAccessedAt: number;
  // Google Drive copy (set once the rclone upload finished) so repeat downloads skip
  // both encoding and uploading.
  driveRemotePath?: string;
  driveFileId?: string;
  driveShareUrl?: string;
  driveDownloadUrl?: string;
  driveUploadedAt?: number;
}

export interface CacheDriveInfo {
  driveRemotePath: string;
  driveFileId: string;
  driveShareUrl: string;
  driveDownloadUrl: string;
}

export class TranscodeLruCache {
  private entries = new Map<string, CacheEntry>();
  private indexPath: string;
  private lastSaveMs = 0;
  public readonly cacheDir: string;
  public readonly maxBytes: number;

  constructor(cacheDir: string, maxBytes: number) {
    this.cacheDir = cacheDir;
    this.maxBytes = maxBytes;
    this.indexPath = path.join(cacheDir, 'cache-index.json');
    fs.mkdirSync(cacheDir, { recursive: true });
    this.load();
    this.cleanupOrphanTemps();
  }

  private load(): void {
    if (!fs.existsSync(this.indexPath)) return;
    try {
      const raw = fs.readFileSync(this.indexPath, 'utf-8');
      const parsed = JSON.parse(raw) as CacheEntry[];
      if (!Array.isArray(parsed)) return;
      for (const entry of parsed) {
        if (entry?.key && entry?.filePath && fs.existsSync(entry.filePath)) {
          const st = fs.statSync(entry.filePath);
          this.entries.set(entry.key, { ...entry, sizeBytes: st.size });
        }
      }
      this.save();
    } catch {
      this.entries.clear();
    }
  }

  private cleanupOrphanTemps(): void {
    try {
      for (const file of fs.readdirSync(this.cacheDir)) {
        if (file.endsWith('.tmp')) {
          fs.rmSync(path.join(this.cacheDir, file), { force: true });
        }
      }
    } catch {
      // ignore
    }
  }

  private save(): void {
    const tmp = `${this.indexPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Array.from(this.entries.values()), null, 2));
    fs.renameSync(tmp, this.indexPath);
    this.lastSaveMs = Date.now();
  }

  getByKey(key: string): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (!fs.existsSync(entry.filePath)) {
      this.entries.delete(key);
      this.save();
      return undefined;
    }
    entry.lastAccessedAt = Date.now();
    // Keep exact LRU order in memory without rewriting the index on every range request.
    if (entry.lastAccessedAt - this.lastSaveMs >= 30_000) this.save();
    return entry;
  }

  getByJobId(jobId: string): CacheEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.jobId === jobId) {
        return this.getByKey(entry.key);
      }
    }
    return undefined;
  }

  put(entry: CacheEntry, protectedKeys: Set<string> = new Set()): CacheEntry[] {
    this.entries.set(entry.key, entry);
    const evicted = this.evictIfNeeded(new Set([...protectedKeys, entry.key]));
    this.save();
    return evicted;
  }

  setDriveInfo(key: string, info: CacheDriveInfo): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    Object.assign(entry, info, { driveUploadedAt: Date.now() });
    this.save();
    return entry;
  }

  /** Remove an entry (and its local file). Returns the removed entry, if any. */
  removeByJobId(jobId: string): CacheEntry | undefined {
    for (const [key, entry] of this.entries.entries()) {
      if (entry.jobId === jobId) {
        this.entries.delete(key);
        try {
          fs.rmSync(entry.filePath, { force: true });
        } catch {
          // ignore
        }
        this.save();
        return entry;
      }
    }
    return undefined;
  }

  deleteByJobId(jobId: string): boolean {
    return this.removeByJobId(jobId) !== undefined;
  }

  totalBytes(): number {
    let sum = 0;
    for (const entry of this.entries.values()) {
      sum += entry.sizeBytes;
    }
    return sum;
  }

  list(): CacheEntry[] {
    return Array.from(this.entries.values()).sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
  }

  evictIfNeeded(protectedKeys: Set<string> = new Set()): CacheEntry[] {
    const evicted: CacheEntry[] = [];
    let current = this.totalBytes();
    if (current <= this.maxBytes) return evicted;

    const candidates = Array.from(this.entries.values())
      .filter((e) => !protectedKeys.has(e.key))
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

    for (const entry of candidates) {
      if (current <= this.maxBytes) break;
      this.entries.delete(entry.key);
      try {
        fs.rmSync(entry.filePath, { force: true });
      } catch {
        // ignore
      }
      current -= entry.sizeBytes;
      evicted.push(entry);
    }

    return evicted;
  }
}
