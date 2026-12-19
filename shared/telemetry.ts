export const TELEMETRY_CATEGORIES = [
  'net',
  'ws',
  'syncplay',
  'mpv',
  'pc',
  'ui',
  'voice',
] as const;

export type TelemetryCategory = (typeof TELEMETRY_CATEGORIES)[number];

const CATEGORY_SET = new Set<string>(TELEMETRY_CATEGORIES);

export interface TelemetryEvent {
  ts: string;
  monoMs: number;
  sessionId: string;
  appVersion: string;
  user: string;
  host: string;
  cat: TelemetryCategory;
  ev: string;
  data?: Record<string, unknown>;
}

export interface TelemetryBatchPayload {
  events: TelemetryEvent[];
}

export const MAX_TELEMETRY_BATCH_EVENTS = 250;
export const MAX_TELEMETRY_PAYLOAD_BYTES = 256 * 1024; // 256 KiB
export const MAX_TELEMETRY_EVENT_DATA_KEYS = 24;
export const MAX_TELEMETRY_STRING_LENGTH = 280;
export const TELEMETRY_RETENTION_DAYS = 14;

const SENSITIVE_KEY_RE = /(token|password|secret|cookie|authorization|api[_-]?key)/i;

export function isValidTelemetryCategory(value: unknown): value is TelemetryCategory {
  return typeof value === 'string' && CATEGORY_SET.has(value);
}

export function sanitizeTelemetryUser(user: string | null | undefined): string {
  const cleaned = String(user || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || 'unknown';
}

export function formatTelemetryDateKey(tsOrMs: string | number | Date): string {
  const d = tsOrMs instanceof Date ? tsOrMs : new Date(tsOrMs);
  if (!Number.isFinite(d.getTime())) {
    return new Date().toISOString().slice(0, 10);
  }
  return d.toISOString().slice(0, 10);
}

export function sanitizeEndpointPath(endpointOrUrl: string): string {
  try {
    if (/^https?:\/\//i.test(endpointOrUrl)) {
      const parsed = new URL(endpointOrUrl);
      return parsed.pathname.slice(0, 180);
    }
  } catch {
    // fall through
  }
  const qIdx = endpointOrUrl.indexOf('?');
  const bare = qIdx >= 0 ? endpointOrUrl.slice(0, qIdx) : endpointOrUrl;
  return bare.slice(0, 180);
}

function compactValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    // Keep numbers compact (max 3 decimal places for floats)
    return Number.isInteger(value) ? value : Math.round(value * 1000) / 1000;
  }
  if (typeof value === 'string') {
    return value.length > MAX_TELEMETRY_STRING_LENGTH
      ? `${value.slice(0, MAX_TELEMETRY_STRING_LENGTH - 1)}…`
      : value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  if (value instanceof Error) {
    return compactValue(value.message || value.name, depth);
  }
  if (depth >= 2) {
    return String(value).slice(0, 120);
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    const limit = Math.min(value.length, 16);
    for (let i = 0; i < limit; i++) {
      const v = compactValue(value[i], depth + 1);
      if (v !== undefined) out.push(v);
    }
    return out;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, raw] of Object.entries(value as Record<string, unknown>)) {
      if (count >= MAX_TELEMETRY_EVENT_DATA_KEYS) break;
      if (SENSITIVE_KEY_RE.test(k)) continue;
      const v = compactValue(raw, depth + 1);
      if (v !== undefined) {
        out[k.slice(0, 48)] = v;
        count++;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

export function compactTelemetryData(
  data?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const compacted = compactValue(data, 0);
  if (compacted && typeof compacted === 'object' && !Array.isArray(compacted)) {
    const rec = compacted as Record<string, unknown>;
    return Object.keys(rec).length > 0 ? rec : undefined;
  }
  return undefined;
}
