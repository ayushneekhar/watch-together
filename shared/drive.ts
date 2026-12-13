/**
 * Google Drive helpers shared by the companion transcoder (rclone upload) and the
 * Electron download manager (direct Drive download).
 */

export interface RcloneTransferProgress {
  bytes: number;
  totalBytes: number;
  /** 0..1 */
  progress: number;
  speedBytesPerSec?: number;
  etaSeconds?: number;
}

const SIZE_UNITS: Record<string, number> = {
  b: 1,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
  kb: 1000,
  mb: 1000 ** 2,
  gb: 1000 ** 3,
  tb: 1000 ** 4,
};

function parseSize(value: string, unit: string | undefined): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const mult = SIZE_UNITS[(unit || 'b').toLowerCase()] ?? 1;
  return Math.round(num * mult);
}

function parseRcloneEta(raw: string): number | undefined {
  // e.g. "0s", "1m30s", "2h3m4s", "-"
  const match = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(raw.trim());
  if (!match || raw.trim() === '') return undefined;
  const [, d, h, m, s] = match;
  if (!d && !h && !m && !s) return undefined;
  return (
    Number(d || 0) * 86400 + Number(h || 0) * 3600 + Number(m || 0) * 60 + Math.round(Number(s || 0))
  );
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/**
 * Parse one line of rclone output into transfer progress.
 * Supports `--use-json-log` stats lines (preferred) and the plain-text
 * `Transferred: 2.996 MiB / 5.722 MiB, 52%, 2.996 MiB/s, ETA 0s` / `--stats-one-line` format.
 * Returns null for lines that carry no transfer stats.
 */
export function parseRcloneProgressLine(line: string): RcloneTransferProgress | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        stats?: {
          bytes?: number;
          totalBytes?: number;
          speed?: number;
          eta?: number | null;
        };
      };
      const stats = parsed.stats;
      if (!stats || typeof stats.bytes !== 'number') return null;
      const totalBytes = typeof stats.totalBytes === 'number' ? stats.totalBytes : 0;
      const progress = totalBytes > 0 ? clamp01(stats.bytes / totalBytes) : 0;
      return {
        bytes: stats.bytes,
        totalBytes,
        progress,
        speedBytesPerSec:
          typeof stats.speed === 'number' && stats.speed > 0 ? Math.round(stats.speed) : undefined,
        etaSeconds: typeof stats.eta === 'number' && stats.eta >= 0 ? Math.round(stats.eta) : undefined,
      };
    } catch {
      return null;
    }
  }

  // Plain text: "[Transferred:] 2.996 MiB / 5.722 MiB, 52%, 2.996 MiB/s, ETA 0s"
  const text =
    /(\d+(?:\.\d+)?)\s*([KMGT]i?B|B)?\s*\/\s*(\d+(?:\.\d+)?)\s*([KMGT]i?B|B)?,\s*(\d+)%(?:,\s*(\d+(?:\.\d+)?)\s*([KMGT]i?B|B)\/s)?(?:,\s*ETA\s*(\S+))?/i.exec(
      trimmed,
    );
  if (!text) return null;
  const bytes = parseSize(text[1], text[2]);
  const totalBytes = parseSize(text[3], text[4]);
  const pct = Number(text[5]);
  const progress = totalBytes > 0 ? clamp01(bytes / totalBytes) : clamp01(pct / 100);
  return {
    bytes,
    totalBytes,
    progress,
    speedBytesPerSec: text[6] ? parseSize(text[6], text[7]) || undefined : undefined,
    etaSeconds: text[8] ? parseRcloneEta(text[8]) : undefined,
  };
}

const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,}$/;

/**
 * Extract a Google Drive file ID from any common share URL form, e.g.
 * `https://drive.google.com/open?id=ID`, `https://drive.google.com/file/d/ID/view?usp=sharing`,
 * `https://drive.usercontent.google.com/download?id=ID&export=download`.
 */
export function extractDriveFileId(link: string | null | undefined): string | null {
  if (!link) return null;
  const trimmed = link.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return DRIVE_ID_RE.test(trimmed) ? trimmed : null;
  }
  const idParam = url.searchParams.get('id');
  if (idParam && DRIVE_ID_RE.test(idParam)) return idParam;
  const pathMatch = /\/(?:file\/)?d\/([A-Za-z0-9_-]{10,})/.exec(url.pathname);
  if (pathMatch) return pathMatch[1];
  return null;
}

export function buildDriveDownloadUrl(fileId: string): string {
  return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;
}

export function buildDriveShareUrl(fileId: string): string {
  return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;
}

const DRIVE_DOWNLOAD_HOSTS = new Set([
  'drive.usercontent.google.com',
  'drive.google.com',
  'docs.google.com',
]);

export function isTrustedDriveDownloadUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && DRIVE_DOWNLOAD_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function readAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(tag);
  if (!m) return undefined;
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '');
}

/**
 * Google Drive serves an HTML "can't scan this file for viruses" page for large files.
 * Parse its download form (action URL + hidden inputs such as id/export/confirm/uuid) and
 * return the URL that actually streams the file. Returns null when the page is not a
 * confirmation page (e.g. quota exceeded / access denied).
 */
export function parseDriveConfirmPage(html: string, pageUrl?: string): string | null {
  const formMatch = /<form\b[^>]*>([\s\S]*?)<\/form>/gi;
  let match: RegExpExecArray | null;
  while ((match = formMatch.exec(html)) !== null) {
    const openTag = /<form\b[^>]*>/i.exec(match[0])?.[0] || '';
    const action = readAttr(openTag, 'action');
    const formId = readAttr(openTag, 'id');
    if (!action) continue;

    let actionUrl: URL;
    try {
      actionUrl = new URL(action, pageUrl || 'https://drive.usercontent.google.com/');
    } catch {
      continue;
    }
    if (!isTrustedDriveDownloadUrl(actionUrl.toString())) continue;
    if (formId !== 'download-form' && !/\/(download|uc)\b/.test(actionUrl.pathname)) continue;

    const inputRe = /<input\b[^>]*>/gi;
    let input: RegExpExecArray | null;
    while ((input = inputRe.exec(match[1])) !== null) {
      const name = readAttr(input[0], 'name');
      const value = readAttr(input[0], 'value') ?? '';
      if (name) actionUrl.searchParams.set(name, value);
    }
    if (!actionUrl.searchParams.get('id')) continue;
    return actionUrl.toString();
  }

  // Legacy page: <a id="uc-download-link" href="/uc?export=download&amp;confirm=XXXX&amp;id=ID">
  const hrefMatch = /href\s*=\s*"([^"]*(?:\/uc|\/download)\?[^"]*confirm=[^"]*)"/i.exec(html);
  if (hrefMatch) {
    try {
      const url = new URL(decodeHtmlEntities(hrefMatch[1]), pageUrl || 'https://drive.google.com/');
      if (isTrustedDriveDownloadUrl(url.toString()) && url.searchParams.get('id')) {
        return url.toString();
      }
    } catch {
      // fall through
    }
  }
  return null;
}

/**
 * Build a deterministic, Drive-safe object name for a cached encode.
 */
export function buildDriveObjectName(params: {
  itemId: string;
  title: string;
  profile: string;
  extension?: string;
}): string {
  const safe = (s: string) =>
    s
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^[_.]+|[_.]+$/g, '');
  const ext = (params.extension || 'mkv').replace(/^\./, '');
  const title = safe(params.title).slice(0, 80) || 'video';
  const itemId = safe(params.itemId) || 'item';
  return `${itemId}_${title}_${safe(params.profile)}.${ext}`;
}

export function joinRclonePath(remote: string, name: string): string {
  const base = remote.trim();
  if (base.endsWith(':') || base.endsWith('/')) return `${base}${name}`;
  return `${base}/${name}`;
}
