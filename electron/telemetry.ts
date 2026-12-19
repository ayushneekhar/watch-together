import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compactTelemetryData,
  formatTelemetryDateKey,
  isValidTelemetryCategory,
  MAX_TELEMETRY_PAYLOAD_BYTES,
  TELEMETRY_RETENTION_DAYS,
  type TelemetryCategory,
  type TelemetryEvent,
} from '../shared/telemetry';

export interface TelemetryUploadConfig {
  transcoderUrl: string;
  token: string | null;
}

export interface TelemetryLoggerOptions {
  logsDir: string;
  appVersion: string;
  host?: string;
  sessionId?: string;
  user?: string;
  flushIntervalMs?: number;
  maxBatchEvents?: number;
  maxBatchBytes?: number;
  maxQueueEvents?: number;
  maxDailyFileBytes?: number;
  maxTotalLogBytes?: number;
  retentionDays?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  getUploadConfig?: () => TelemetryUploadConfig | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  monoNow?: () => number;
  autoStart?: boolean;
}

export interface FlushOptions {
  force?: boolean;
  timeoutMs?: number;
}

export interface FlushResult {
  uploaded: number;
  remaining: number;
  ok: boolean;
  skipped?: boolean;
}

const DAILY_LOG_FILE_RE = /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl$/;
const QUEUE_FILENAME = 'upload-queue.jsonl';

export class TelemetryLogger {
  readonly sessionId: string;
  readonly appVersion: string;
  readonly host: string;
  readonly logsDir: string;

  private user: string;
  private readonly flushIntervalMs: number;
  private readonly maxBatchEvents: number;
  private readonly maxBatchBytes: number;
  private readonly maxQueueEvents: number;
  private readonly maxDailyFileBytes: number;
  private readonly maxTotalLogBytes: number;
  private readonly retentionDays: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private getUploadConfig: () => TelemetryUploadConfig | null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly monoNow: () => number;
  private readonly startMonoMs: number;

  private queue: TelemetryEvent[] = [];
  private queueDirty = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private inFlightFlush: Promise<FlushResult> | null = null;
  private consecutiveFailures = 0;
  private nextAllowedFlushMs = 0;
  private lastPruneMs = 0;
  private disposed = false;

  constructor(opts: TelemetryLoggerOptions) {
    this.logsDir = opts.logsDir;
    this.appVersion = opts.appVersion;
    this.host = opts.host || `${os.hostname() || 'unknown'}/${process.platform}`;
    this.sessionId = opts.sessionId || crypto.randomUUID();
    this.user = (opts.user || 'anonymous').trim() || 'anonymous';
    this.flushIntervalMs = opts.flushIntervalMs ?? 10_000;
    this.maxBatchEvents = Math.max(1, opts.maxBatchEvents ?? 100);
    this.maxBatchBytes = Math.min(
      MAX_TELEMETRY_PAYLOAD_BYTES - 8192,
      Math.max(4096, opts.maxBatchBytes ?? 180 * 1024),
    );
    this.maxQueueEvents = Math.max(10, opts.maxQueueEvents ?? 2000);
    this.maxDailyFileBytes = Math.max(4096, opts.maxDailyFileBytes ?? 5 * 1024 * 1024);
    this.maxTotalLogBytes = Math.max(
      this.maxDailyFileBytes,
      opts.maxTotalLogBytes ?? 25 * 1024 * 1024,
    );
    this.retentionDays = Math.max(1, opts.retentionDays ?? TELEMETRY_RETENTION_DAYS);
    this.baseBackoffMs = Math.max(100, opts.baseBackoffMs ?? 10_000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, opts.maxBackoffMs ?? 300_000);
    this.getUploadConfig = opts.getUploadConfig || (() => null);
    this.fetchImpl = opts.fetchImpl || fetch;
    this.now = opts.now || (() => Date.now());
    this.monoNow = opts.monoNow || (() => performance.now());
    this.startMonoMs = this.monoNow();

    this.ensureDir();
    this.loadQueueFromDisk();
    this.pruneLocalLogs();

    if (opts.autoStart !== false) {
      this.start();
    }
  }

  setUser(username: string | null | undefined): void {
    const clean = (username || '').trim();
    this.user = clean || 'anonymous';
  }

  getUser(): string {
    return this.user;
  }

  setUploadConfigProvider(provider: () => TelemetryUploadConfig | null): void {
    this.getUploadConfig = provider;
  }

  getQueueLength(): number {
    return this.queue.length;
  }

  getNextAllowedFlushMs(): number {
    return this.nextAllowedFlushMs;
  }

  start(): void {
    if (this.disposed || this.flushTimer) return;
    this.flushTimer = setInterval(() => {
      if (this.queue.length > 0) {
        void this.flush().catch(() => {});
      }
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  stop(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  /**
   * Record a structured diagnostic event. Synchronously appends to the daily JSONL file
   * and offline upload queue without throwing or blocking playback.
   */
  log(cat: TelemetryCategory, ev: string, data?: Record<string, unknown>): TelemetryEvent | null {
    if (this.disposed || !isValidTelemetryCategory(cat)) return null;
    const cleanEv = String(ev || '').trim().slice(0, 80);
    if (!cleanEv) return null;

    const nowMs = this.now();
    const monoMs = Math.max(0, Math.round(this.monoNow() - this.startMonoMs));
    const compacted = compactTelemetryData(data);

    const event: TelemetryEvent = {
      ts: new Date(nowMs).toISOString(),
      monoMs,
      sessionId: this.sessionId,
      appVersion: this.appVersion,
      user: this.user,
      host: this.host,
      cat,
      ev: cleanEv,
      ...(compacted ? { data: compacted } : {}),
    };

    const line = `${JSON.stringify(event)}\n`;
    this.appendToDailyLog(nowMs, line);
    this.enqueueEvent(event, line);

    if (nowMs - this.lastPruneMs > 60 * 60_000) {
      this.pruneLocalLogs();
    }

    return event;
  }

  /**
   * Call when connectivity is restored (e.g. WebSocket reconnect or OS online event)
   * to reset backoff and flush buffered offline events immediately.
   */
  notifyOnline(): Promise<FlushResult> {
    this.consecutiveFailures = 0;
    this.nextAllowedFlushMs = 0;
    return this.flush({ force: true });
  }

  async flush(opts: FlushOptions = {}): Promise<FlushResult> {
    if (this.inFlightFlush) {
      return this.inFlightFlush;
    }
    const task = this.flushInternal(opts).finally(() => {
      if (this.inFlightFlush === task) {
        this.inFlightFlush = null;
      }
    });
    this.inFlightFlush = task;
    return task;
  }

  async shutdown(timeoutMs = 2_000): Promise<void> {
    this.stop();
    try {
      await this.flush({ force: true, timeoutMs });
    } catch {
      // ignore flush errors during shutdown
    }
    this.disposed = true;
    this.persistQueueSnapshot();
  }

  private async flushInternal(opts: FlushOptions): Promise<FlushResult> {
    if (this.queue.length === 0) {
      return { uploaded: 0, remaining: 0, ok: true, skipped: true };
    }

    const nowMs = this.now();
    if (!opts.force && nowMs < this.nextAllowedFlushMs) {
      return { uploaded: 0, remaining: this.queue.length, ok: false, skipped: true };
    }

    const cfg = this.getUploadConfig();
    const baseUrl = cfg?.transcoderUrl?.trim().replace(/\/+$/, '');
    const token = cfg?.token?.trim();
    if (!baseUrl || !token) {
      return { uploaded: 0, remaining: this.queue.length, ok: false, skipped: true };
    }

    const endpoint = `${baseUrl}/api/client-logs`;
    const timeoutMs = opts.timeoutMs ?? 8_000;
    let totalUploaded = 0;
    let batchesSent = 0;
    const maxBatchesPerFlush = opts.force ? 10 : 4;

    while (this.queue.length > 0 && batchesSent < maxBatchesPerFlush) {
      const batch = this.selectNextBatch();
      if (batch.length === 0) break;

      const payload = JSON.stringify({ events: batch });
      batchesSent++;

      try {
        const res = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Emby-Token': token,
          },
          body: payload,
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.ok) {
          this.queue.splice(0, batch.length);
          this.queueDirty = true;
          this.consecutiveFailures = 0;
          this.nextAllowedFlushMs = 0;
          totalUploaded += batch.length;
          this.persistQueueSnapshot();
          continue;
        }

        if (res.status === 413 && batch.length > 1) {
          // Batch exceeded server payload cap; drop half or retry smaller next time
          this.queue.splice(0, 1);
          this.queueDirty = true;
          this.persistQueueSnapshot();
          continue;
        }

        if (res.status === 400 || res.status === 413) {
          // Permanently malformed/oversized batch; drop so queue does not wedge forever
          this.queue.splice(0, batch.length);
          this.queueDirty = true;
          this.persistQueueSnapshot();
          continue;
        }

        // Transient failure (401/403/429/5xx): keep events and back off
        this.applyBackoff();
        return { uploaded: totalUploaded, remaining: this.queue.length, ok: false };
      } catch {
        this.applyBackoff();
        return { uploaded: totalUploaded, remaining: this.queue.length, ok: false };
      }
    }

    if (this.queueDirty) {
      this.persistQueueSnapshot();
    }

    return { uploaded: totalUploaded, remaining: this.queue.length, ok: true };
  }

  private selectNextBatch(): TelemetryEvent[] {
    const batch: TelemetryEvent[] = [];
    let bytes = 16; // {"events":[]}
    const limit = Math.min(this.queue.length, this.maxBatchEvents);

    for (let i = 0; i < limit; i++) {
      const ev = this.queue[i];
      const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf-8') + 1;
      if (batch.length > 0 && bytes + evBytes > this.maxBatchBytes) {
        break;
      }
      batch.push(ev);
      bytes += evBytes;
    }
    return batch;
  }

  private applyBackoff(): void {
    const shift = Math.min(this.consecutiveFailures, 6);
    const delay = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, shift));
    this.consecutiveFailures++;
    this.nextAllowedFlushMs = this.now() + delay;
  }

  private ensureDir(): void {
    try {
      fs.mkdirSync(this.logsDir, { recursive: true });
    } catch {
      // ignore disk errors
    }
  }

  private queueFilePath(): string {
    return path.join(this.logsDir, QUEUE_FILENAME);
  }

  private loadQueueFromDisk(): void {
    try {
      const qPath = this.queueFilePath();
      if (!fs.existsSync(qPath)) return;
      const raw = fs.readFileSync(qPath, 'utf-8');
      if (!raw.trim()) return;

      const parsed: TelemetryEvent[] = [];
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed) as TelemetryEvent;
          if (obj && typeof obj.ts === 'string' && isValidTelemetryCategory(obj.cat) && typeof obj.ev === 'string') {
            parsed.push(obj);
          }
        } catch {
          // skip corrupted partial line
        }
      }

      if (parsed.length > this.maxQueueEvents) {
        this.queue = parsed.slice(parsed.length - this.maxQueueEvents);
        this.queueDirty = true;
        this.persistQueueSnapshot();
      } else {
        this.queue = parsed;
      }
    } catch {
      this.queue = [];
    }
  }

  private enqueueEvent(event: TelemetryEvent, line: string): void {
    this.queue.push(event);
    if (this.queue.length > this.maxQueueEvents) {
      const overflow = this.queue.length - this.maxQueueEvents;
      this.queue.splice(0, overflow);
      this.queueDirty = true;
      this.persistQueueSnapshot();
      return;
    }

    try {
      fs.appendFileSync(this.queueFilePath(), line, 'utf-8');
    } catch {
      this.queueDirty = true;
    }
  }

  private persistQueueSnapshot(): void {
    try {
      this.ensureDir();
      const qPath = this.queueFilePath();
      if (this.queue.length === 0) {
        if (fs.existsSync(qPath)) {
          fs.writeFileSync(qPath, '', 'utf-8');
        }
        this.queueDirty = false;
        return;
      }
      const content = this.queue.map((ev) => JSON.stringify(ev)).join('\n') + '\n';
      const tmpPath = `${qPath}.tmp`;
      fs.writeFileSync(tmpPath, content, 'utf-8');
      fs.renameSync(tmpPath, qPath);
      this.queueDirty = false;
    } catch {
      // ignore disk errors
    }
  }

  private appendToDailyLog(nowMs: number, line: string): void {
    try {
      this.ensureDir();
      const dateKey = formatTelemetryDateKey(nowMs);
      const basePath = path.join(this.logsDir, `${dateKey}.jsonl`);
      let targetPath = basePath;

      if (fs.existsSync(basePath)) {
        const stat = fs.statSync(basePath);
        if (stat.size + Buffer.byteLength(line, 'utf-8') > this.maxDailyFileBytes) {
          // Rotate daily file cleanly (YYYY-MM-DD.jsonl -> YYYY-MM-DD.1.jsonl, up to 3 parts)
          this.rotateDailyFile(dateKey);
          targetPath = basePath;
        }
      }

      fs.appendFileSync(targetPath, line, 'utf-8');
    } catch {
      // never fail playback because of disk logging
    }
  }

  private rotateDailyFile(dateKey: string): void {
    const maxParts = 3;
    try {
      for (let i = maxParts; i >= 1; i--) {
        const src =
          i === 1
            ? path.join(this.logsDir, `${dateKey}.jsonl`)
            : path.join(this.logsDir, `${dateKey}.${i - 1}.jsonl`);
        const dst = path.join(this.logsDir, `${dateKey}.${i}.jsonl`);
        if (i === maxParts && fs.existsSync(dst)) {
          fs.rmSync(dst, { force: true });
        }
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      }
    } catch {
      // ignore rotation errors
    }
  }

  pruneLocalLogs(): void {
    const nowMs = this.now();
    this.lastPruneMs = nowMs;
    try {
      if (!fs.existsSync(this.logsDir)) return;
      const cutoffDateKey = formatTelemetryDateKey(nowMs - this.retentionDays * 86_400_000);
      const entries = fs.readdirSync(this.logsDir);

      const retainedFiles: Array<{ fullPath: string; size: number; mtimeMs: number; name: string }> = [];
      let totalSize = 0;

      for (const name of entries) {
        const match = DAILY_LOG_FILE_RE.exec(name);
        if (!match) continue;
        const fullPath = path.join(this.logsDir, name);
        const dateKey = match[1];
        if (dateKey < cutoffDateKey) {
          try {
            fs.rmSync(fullPath, { force: true });
          } catch {
            // ignore
          }
          continue;
        }
        try {
          const st = fs.statSync(fullPath);
          totalSize += st.size;
          retainedFiles.push({ fullPath, size: st.size, mtimeMs: st.mtimeMs, name });
        } catch {
          // ignore
        }
      }

      if (totalSize > this.maxTotalLogBytes) {
        // Delete oldest log files first until within total cap
        retainedFiles.sort((a, b) => a.name.localeCompare(b.name) || a.mtimeMs - b.mtimeMs);
        for (const file of retainedFiles) {
          if (totalSize <= this.maxTotalLogBytes) break;
          try {
            fs.rmSync(file.fullPath, { force: true });
            totalSize -= file.size;
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore prune errors
    }
  }
}

export interface MpvHealthSnapshot {
  posSec: number;
  paused: boolean;
  buffering: boolean;
  sourceMode: 'local' | 'stream' | null;
  demuxerCacheSec: number | null;
  cacheBufferingPct: number | null;
  frameDropCount: number;
  voDelayedFrameCount: number;
}

interface CpuTotals {
  idle: number;
  total: number;
}

function sampleSystemCpuTotals(): CpuTotals {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/**
 * Emits a lightweight PC + mpv health snapshot every 15s ONLY while playback is active.
 */
export class PcHealthMonitor {
  private timer: NodeJS.Timeout | null = null;
  private prevCpu: CpuTotals | null = null;
  private prevProcCpu: NodeJS.CpuUsage | null = null;
  private prevSampleMs = 0;
  private prevFrameDrops = 0;
  private prevVoDelayed = 0;

  constructor(
    private readonly telemetry: TelemetryLogger,
    private readonly getMpvStats: () => MpvHealthSnapshot | null,
    private readonly intervalMs = 15_000,
  ) {}

  isActive(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer) return;
    this.prevCpu = sampleSystemCpuTotals();
    this.prevProcCpu = process.cpuUsage();
    this.prevSampleMs = Date.now();
    const initMpv = this.getMpvStats();
    this.prevFrameDrops = initMpv?.frameDropCount ?? 0;
    this.prevVoDelayed = initMpv?.voDelayedFrameCount ?? 0;

    this.timer = setInterval(() => {
      this.captureSnapshot();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.prevCpu = null;
    this.prevProcCpu = null;
  }

  captureSnapshot(): void {
    const mpv = this.getMpvStats();
    if (!mpv) {
      this.stop();
      return;
    }

    const nowMs = Date.now();
    const dtMs = Math.max(1, nowMs - this.prevSampleMs);
    const curCpu = sampleSystemCpuTotals();
    let cpuPct: number | undefined;
    if (this.prevCpu) {
      const totalDelta = curCpu.total - this.prevCpu.total;
      const idleDelta = curCpu.idle - this.prevCpu.idle;
      if (totalDelta > 0) {
        cpuPct = Math.round(((totalDelta - idleDelta) / totalDelta) * 1000) / 10;
      }
    }
    this.prevCpu = curCpu;

    let procCpuPct: number | undefined;
    if (this.prevProcCpu) {
      const delta = process.cpuUsage(this.prevProcCpu);
      const usedMs = (delta.user + delta.system) / 1000;
      procCpuPct = Math.round((usedMs / dtMs) * 1000) / 10;
    }
    this.prevProcCpu = process.cpuUsage();
    this.prevSampleMs = nowMs;

    const mem = process.memoryUsage();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const rssMb = Math.round(mem.rss / (1024 * 1024));
    const heapMb = Math.round(mem.heapUsed / (1024 * 1024));
    const sysFreeMb = Math.round(freeMem / (1024 * 1024));
    const sysTotalMb = Math.round(totalMem / (1024 * 1024));
    const sysUsedPct =
      totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 1000) / 10 : undefined;
    const load1m = Math.round(os.loadavg()[0] * 100) / 100;

    const frameDropDelta = Math.max(0, mpv.frameDropCount - this.prevFrameDrops);
    const voDelayedDelta = Math.max(0, mpv.voDelayedFrameCount - this.prevVoDelayed);
    this.prevFrameDrops = mpv.frameDropCount;
    this.prevVoDelayed = mpv.voDelayedFrameCount;

    this.telemetry.log('pc', 'pc.snapshot', {
      rssMb,
      heapMb,
      sysFreeMb,
      sysTotalMb,
      sysUsedPct,
      cpuPct,
      procCpuPct,
      load1m,
      posSec: Math.round(mpv.posSec * 10) / 10,
      paused: mpv.paused,
      buffering: mpv.buffering,
      sourceMode: mpv.sourceMode,
      cacheSec: mpv.demuxerCacheSec !== null ? Math.round(mpv.demuxerCacheSec * 10) / 10 : undefined,
      cacheBufPct: mpv.cacheBufferingPct ?? undefined,
      frameDrops: mpv.frameDropCount,
      frameDropDelta,
      voDelayed: mpv.voDelayedFrameCount,
      voDelayedDelta,
    });
  }
}
