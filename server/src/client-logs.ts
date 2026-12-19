import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compactTelemetryData,
  formatTelemetryDateKey,
  isValidTelemetryCategory,
  MAX_TELEMETRY_BATCH_EVENTS,
  sanitizeTelemetryUser,
  TELEMETRY_RETENTION_DAYS,
  type TelemetryEvent,
} from '../../shared/telemetry';

export const DEFAULT_CLIENT_LOGS_DIR = path.join(
  os.homedir(),
  '.local',
  'share',
  'watch-together',
  'client-logs',
);

const LOG_FILE_RE = /^(\d{4}-\d{2}-\d{2})_([a-z0-9._-]+)\.jsonl$/;
const RELATIVE_SINCE_RE = /^(\d+)([smhd])$/i;

export interface ClientLogQuery {
  user?: string;
  cat?: string;
  since?: string;
  sessionId?: string;
  limit?: number;
}

export interface ClientLogQueryResult {
  count: number;
  totalMatched: number;
  events: TelemetryEvent[];
}

export interface AppendEventsResult {
  accepted: number;
  rejected: number;
}

export function parseSinceParam(raw: string, nowMs = Date.now()): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const rel = RELATIVE_SINCE_RE.exec(trimmed);
  if (rel) {
    const qty = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult =
      unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    return nowMs - qty * mult;
  }

  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    return trimmed.length <= 10 ? num * 1000 : num;
  }

  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export class ClientLogStore {
  readonly logsDir: string;
  private readonly retentionDays: number;
  private readonly now: () => number;
  private lastPruneMs = 0;

  constructor(
    logsDir: string = DEFAULT_CLIENT_LOGS_DIR,
    opts?: { retentionDays?: number; now?: () => number },
  ) {
    this.logsDir = logsDir;
    this.retentionDays = Math.max(1, opts?.retentionDays ?? TELEMETRY_RETENTION_DAYS);
    this.now = opts?.now ?? (() => Date.now());
    fs.mkdirSync(this.logsDir, { recursive: true });
    this.pruneExpired();
  }

  appendEvents(authUsername: string, rawEvents: unknown[]): AppendEventsResult {
    const safeUser = sanitizeTelemetryUser(authUsername);
    const nowMs = this.now();
    const grouped = new Map<string, string[]>();
    let accepted = 0;
    let rejected = 0;

    const maxCount = Math.min(rawEvents.length, MAX_TELEMETRY_BATCH_EVENTS);
    for (let i = 0; i < maxCount; i++) {
      const normalized = this.normalizeEvent(rawEvents[i], authUsername, nowMs);
      if (!normalized) {
        rejected++;
        continue;
      }
      const dateKey = formatTelemetryDateKey(normalized.ts);
      const bucket = grouped.get(dateKey) || [];
      bucket.push(JSON.stringify(normalized));
      grouped.set(dateKey, bucket);
      accepted++;
    }
    if (rawEvents.length > maxCount) {
      rejected += rawEvents.length - maxCount;
    }

    if (accepted > 0) {
      fs.mkdirSync(this.logsDir, { recursive: true });
      for (const [dateKey, lines] of grouped.entries()) {
        const filePath = path.join(this.logsDir, `${dateKey}_${safeUser}.jsonl`);
        fs.appendFileSync(filePath, `${lines.join('\n')}\n`, 'utf-8');
      }
    }

    if (nowMs - this.lastPruneMs >= 60 * 60_000) {
      this.pruneExpired(nowMs);
    }

    return { accepted, rejected };
  }

  pruneExpired(nowMs = this.now()): number {
    this.lastPruneMs = nowMs;
    if (!fs.existsSync(this.logsDir)) return 0;

    const cutoffDateKey = formatTelemetryDateKey(nowMs - this.retentionDays * 86_400_000);
    let deleted = 0;
    for (const name of fs.readdirSync(this.logsDir)) {
      const match = LOG_FILE_RE.exec(name);
      if (!match) continue;
      if (match[1] < cutoffDateKey) {
        try {
          fs.rmSync(path.join(this.logsDir, name), { force: true });
          deleted++;
        } catch {
          // ignore
        }
      }
    }
    return deleted;
  }

  query(params: ClientLogQuery = {}): ClientLogQueryResult {
    if (!fs.existsSync(this.logsDir)) {
      return { count: 0, totalMatched: 0, events: [] };
    }

    const nowMs = this.now();
    const sinceMs = params.since ? parseSinceParam(params.since, nowMs) : null;
    const sinceDateKey = sinceMs !== null ? formatTelemetryDateKey(sinceMs) : null;
    const userFilter = params.user?.trim() ? sanitizeTelemetryUser(params.user) : null;
    const sessionFilter = params.sessionId?.trim() || null;

    let catSet: Set<string> | null = null;
    if (params.cat && params.cat.trim()) {
      const cats = params.cat
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);
      if (cats.length > 0) {
        catSet = new Set(cats);
      }
    }

    const rawLimit = typeof params.limit === 'number' && Number.isFinite(params.limit) ? params.limit : 200;
    const limit = Math.max(1, Math.min(2000, Math.floor(rawLimit)));

    const files = fs
      .readdirSync(this.logsDir)
      .map((name) => {
        const m = LOG_FILE_RE.exec(name);
        if (!m) return null;
        return { name, dateKey: m[1], safeUser: m[2] };
      })
      .filter((f): f is { name: string; dateKey: string; safeUser: string } => {
        if (!f) return false;
        if (userFilter && f.safeUser !== userFilter) return false;
        if (sinceDateKey && f.dateKey < sinceDateKey) return false;
        return true;
      })
      .sort((a, b) => a.dateKey.localeCompare(b.dateKey) || a.name.localeCompare(b.name));

    const matched: TelemetryEvent[] = [];

    for (const file of files) {
      let raw: string;
      try {
        raw = fs.readFileSync(path.join(this.logsDir, file.name), 'utf-8');
      } catch {
        continue;
      }

      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let ev: TelemetryEvent;
        try {
          ev = JSON.parse(trimmed) as TelemetryEvent;
        } catch {
          continue;
        }
        if (!ev || typeof ev.ts !== 'string' || !isValidTelemetryCategory(ev.cat)) continue;

        if (catSet && !catSet.has(ev.cat)) continue;
        if (sessionFilter && ev.sessionId !== sessionFilter) continue;
        if (sinceMs !== null) {
          const evMs = Date.parse(ev.ts);
          if (!Number.isFinite(evMs) || evMs < sinceMs) continue;
        }
        if (userFilter && sanitizeTelemetryUser(ev.user) !== userFilter && file.safeUser !== userFilter) {
          continue;
        }
        matched.push(ev);
      }
    }

    matched.sort((a, b) => {
      const cmp = a.ts.localeCompare(b.ts);
      if (cmp !== 0) return cmp;
      return (a.monoMs || 0) - (b.monoMs || 0);
    });

    const totalMatched = matched.length;
    const events = totalMatched > limit ? matched.slice(totalMatched - limit) : matched;
    return {
      count: events.length,
      totalMatched,
      events,
    };
  }

  private normalizeEvent(
    raw: unknown,
    authUsername: string,
    nowMs: number,
  ): TelemetryEvent | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;

    if (!isValidTelemetryCategory(rec.cat)) return null;
    const evName = typeof rec.ev === 'string' ? rec.ev.trim().slice(0, 80) : '';
    if (!evName) return null;

    let isoTs = new Date(nowMs).toISOString();
    if (typeof rec.ts === 'string') {
      const parsed = Date.parse(rec.ts);
      if (Number.isFinite(parsed)) {
        const year = new Date(parsed).getUTCFullYear();
        if (year >= 2020 && year <= 2099) {
          isoTs = new Date(parsed).toISOString();
        }
      }
    }

    const monoMs =
      typeof rec.monoMs === 'number' && Number.isFinite(rec.monoMs)
        ? Math.max(0, Math.round(rec.monoMs))
        : 0;
    const sessionId =
      typeof rec.sessionId === 'string' && rec.sessionId.trim()
        ? rec.sessionId.trim().slice(0, 64)
        : 'unknown';
    const appVersion =
      typeof rec.appVersion === 'string' && rec.appVersion.trim()
        ? rec.appVersion.trim().slice(0, 32)
        : 'unknown';
    const host =
      typeof rec.host === 'string' && rec.host.trim()
        ? rec.host.trim().slice(0, 80)
        : 'unknown';
    const user =
      typeof rec.user === 'string' && rec.user.trim() && rec.user.trim() !== 'anonymous'
        ? rec.user.trim().slice(0, 64)
        : authUsername.trim().slice(0, 64) || 'unknown';

    const data =
      rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)
        ? compactTelemetryData(rec.data as Record<string, unknown>)
        : undefined;

    return {
      ts: isoTs,
      monoMs,
      sessionId,
      appVersion,
      user,
      host,
      cat: rec.cat,
      ev: evName,
      ...(data ? { data } : {}),
    };
  }
}
