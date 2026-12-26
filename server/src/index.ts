import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseClientRangeHeader } from '../../shared/download-utils';
import {
  MAX_TELEMETRY_BATCH_EVENTS,
  MAX_TELEMETRY_PAYLOAD_BYTES,
} from '../../shared/telemetry';
import { isLoopbackAddress } from '../../shared/voice';
import { JellyfinAuthValidator } from './auth';
import { TranscodeLruCache, type TranscodeProfile } from './cache';
import {
  ClientLogStore,
  DEFAULT_CLIENT_LOGS_DIR,
  parseSinceParam,
} from './client-logs';
import { DriveUploader } from './drive';
import { TranscoderManager } from './transcoder';
import { VoiceSignalingServer } from './voice';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8925);
const JELLYFIN_URL = process.env.JELLYFIN_URL || 'http://127.0.0.1:8096';
const FFMPEG_PATH =
  process.env.FFMPEG_PATH || '/home/ayushlive/tools/jellyfin-ffmpeg/ffmpeg';
const FFPROBE_PATH =
  process.env.FFPROBE_PATH || '/home/ayushlive/tools/jellyfin-ffmpeg/ffprobe';
const CACHE_DIR =
  process.env.CACHE_DIR || path.join(os.homedir(), '.cache', 'watch-together-transcoder');
const MAX_CACHE_BYTES = Number(
  process.env.MAX_CACHE_BYTES || 20 * 1024 * 1024 * 1024, // 20 GiB
);
const RCLONE_PATH = process.env.RCLONE_PATH || 'rclone';
// e.g. `gdrive-lisa:WatchTogether/Transcodes`; unset = direct server downloads only
const DRIVE_REMOTE = (process.env.DRIVE_REMOTE || '').trim();
const CLIENT_LOGS_DIR = process.env.CLIENT_LOGS_DIR || DEFAULT_CLIENT_LOGS_DIR;

class HttpBodyError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpBodyError';
  }
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: http.OutgoingHttpHeaders,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

const VOICE_CORS_HEADERS: http.OutgoingHttpHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Emby-Token, X-Jellyfin-Token',
};

function isDirectLoopbackRequest(req: http.IncomingMessage): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  // Reverse-proxied Tailscale/HTTP requests arrive over 127.0.0.1 with forwarding headers;
  // require Jellyfin auth for those while allowing direct same-host callers like pc-api.
  if (req.headers['x-forwarded-for'] || req.headers.forwarded) return false;
  return true;
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = 1024 * 64,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpBodyError(413, 'Request body too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpBodyError(400, 'Expected JSON object body');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpBodyError) throw err;
    throw new HttpBodyError(400, 'Invalid JSON body');
  }
}

export function createTranscoderServer(opts?: {
  jellyfinUrl?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  cacheDir?: string;
  maxCacheBytes?: number;
  rclonePath?: string;
  driveRemote?: string;
  clientLogsDir?: string;
}) {
  const auth = new JellyfinAuthValidator(opts?.jellyfinUrl || JELLYFIN_URL);
  const cache = new TranscodeLruCache(
    opts?.cacheDir || CACHE_DIR,
    opts?.maxCacheBytes || MAX_CACHE_BYTES,
  );
  const clientLogs = new ClientLogStore(opts?.clientLogsDir || CLIENT_LOGS_DIR);
  const transcoder = new TranscoderManager({
    ffmpegPath: opts?.ffmpegPath || FFMPEG_PATH,
    ffprobePath: opts?.ffprobePath || FFPROBE_PATH,
    cache,
    drive: new DriveUploader({
      rclonePath: opts?.rclonePath || RCLONE_PATH,
      remote: opts?.driveRemote ?? DRIVE_REMOTE,
    }),
  });
  const voice = new VoiceSignalingServer({ auth });

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname.replace(/\/+$/, '') || '/';

      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          nvenc: transcoder.nvencSupported,
          hevcNvenc: transcoder.hevcNvencSupported,
          driveEnabled: transcoder.driveEnabled,
          cacheBytes: cache.totalBytes(),
          maxCacheBytes: cache.maxBytes,
          activeJobs: transcoder.getActiveCount(),
        });
        return;
      }

      // CORS preflight for voice presence endpoint
      if (method === 'OPTIONS' && pathname === '/api/voice/rooms') {
        res.writeHead(204, VOICE_CORS_HEADERS);
        res.end();
        return;
      }

      // GET /api/voice/rooms — allow direct loopback OR valid Jellyfin token
      if (method === 'GET' && pathname === '/api/voice/rooms') {
        if (!isDirectLoopbackRequest(req)) {
          const token = auth.extractToken(req, url);
          if (!token) {
            sendJson(res, 401, { error: 'Missing Jellyfin token' }, VOICE_CORS_HEADERS);
            return;
          }
          const user = await auth.validateToken(token);
          if (!user) {
            sendJson(res, 401, { error: 'Invalid Jellyfin token' }, VOICE_CORS_HEADERS);
            return;
          }
        }
        sendJson(res, 200, { rooms: voice.getRoomsSnapshot() }, VOICE_CORS_HEADERS);
        return;
      }

      // Every other endpoint requires a valid Jellyfin token
      const token = auth.extractToken(req, url);
      if (!token) {
        sendJson(res, 401, { error: 'Missing Jellyfin token' });
        return;
      }
      const user = await auth.validateToken(token);
      if (res.destroyed) return;
      if (!user) {
        sendJson(res, 401, { error: 'Invalid Jellyfin token' });
        return;
      }

      // POST /api/client-logs
      if (method === 'POST' && pathname === '/api/client-logs') {
        const body = await readJsonBody(req, MAX_TELEMETRY_PAYLOAD_BYTES);
        if (!Array.isArray(body.events) || body.events.length === 0) {
          sendJson(res, 400, { error: 'events must be a non-empty array' });
          return;
        }
        if (body.events.length > MAX_TELEMETRY_BATCH_EVENTS) {
          sendJson(res, 413, {
            error: `Too many events in batch (max ${MAX_TELEMETRY_BATCH_EVENTS})`,
          });
          return;
        }
        const result = clientLogs.appendEvents(user.username, body.events);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      // GET /api/client-logs?user=&cat=&since=&sessionId=&limit=
      if (method === 'GET' && pathname === '/api/client-logs') {
        const sinceRaw = url.searchParams.get('since') || undefined;
        if (sinceRaw && parseSinceParam(sinceRaw) === null) {
          sendJson(res, 400, { error: 'Invalid since parameter' });
          return;
        }
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Number(limitRaw) : undefined;
        if (limitRaw !== null && (!Number.isFinite(limit) || (limit as number) <= 0)) {
          sendJson(res, 400, { error: 'Invalid limit parameter' });
          return;
        }
        const result = clientLogs.query({
          user: url.searchParams.get('user') || undefined,
          cat: url.searchParams.get('cat') || undefined,
          since: sinceRaw,
          sessionId: url.searchParams.get('sessionId') || undefined,
          limit,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      // POST /api/transcode
      if (method === 'POST' && pathname === '/api/transcode') {
        if (!user.canDownload) {
          sendJson(res, 403, { error: 'User does not have download permission' });
          return;
        }
        const body = await readJsonBody(req);
        const itemId = typeof body.itemId === 'string' ? body.itemId.trim() : '';
        const profile =
          body.profile === '1080p' || body.profile === '720p' || body.profile === '540p'
            ? (body.profile as TranscodeProfile)
            : null;
        if (!itemId || !profile) {
          sendJson(res, 400, { error: 'itemId and profile (1080p|720p|540p) are required' });
          return;
        }
        const item = await auth.resolveItem(token, user.userId, itemId);
        if (!item) {
          sendJson(res, 404, { error: 'Item not found or inaccessible' });
          return;
        }
        const job = transcoder.startOrGetJob(item, profile);
        sendJson(res, 200, job);
        return;
      }

      // GET /api/transcode
      if (method === 'GET' && pathname === '/api/transcode') {
        sendJson(res, 200, {
          jobs: transcoder.listJobs(),
          cacheBytes: cache.totalBytes(),
          maxCacheBytes: cache.maxBytes,
        });
        return;
      }

      // GET /api/transcode/:jobId/file (or HEAD)
      const fileMatch = /^\/api\/transcode\/([a-zA-Z0-9_-]+)\/file$/.exec(pathname);
      if (fileMatch && (method === 'GET' || method === 'HEAD')) {
        const jobId = fileMatch[1];
        const file = transcoder.getCompletedFile(jobId);
        if (!file) {
          sendJson(res, 404, { error: 'Transcoded file not ready or not found' });
          return;
        }

        const range = parseClientRangeHeader(req.headers.range, file.sizeBytes);
        const safeDispositionName = file.fileName.replace(/[^ -~]|["\\]/g, '_');
        const etag = `"${jobId}-${file.sizeBytes}"`;

        if (!range.valid) {
          res.writeHead(416, {
            'Content-Range': `bytes */${file.sizeBytes}`,
            'Accept-Ranges': 'bytes',
          });
          res.end();
          return;
        }

        const chunkLen = range.end - range.start + 1;
        const headers: http.OutgoingHttpHeaders = {
          'Content-Type': 'video/x-matroska',
          'Accept-Ranges': 'bytes',
          'Content-Length': chunkLen,
          'Content-Disposition': `attachment; filename="${safeDispositionName}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
          ETag: etag,
          'Cache-Control': 'private, max-age=86400',
        };
        if (range.statusCode === 206) {
          headers['Content-Range'] = `bytes ${range.start}-${range.end}/${file.sizeBytes}`;
        }

        res.writeHead(range.statusCode, headers);
        if (method === 'HEAD') {
          res.end();
          return;
        }

        const stream = fs.createReadStream(file.filePath, {
          start: range.start,
          end: range.end,
        });
        // The request can be complete long before the response. Pipeline owns the
        // file descriptor until the response finishes, errors or disconnects.
        await pipeline(stream, res);
        return;
      }

      // GET /api/transcode/:jobId
      const jobMatch = /^\/api\/transcode\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (jobMatch && method === 'GET') {
        const job = transcoder.getJob(jobMatch[1]);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }
        sendJson(res, 200, job);
        return;
      }

      // DELETE /api/transcode/:jobId
      if (jobMatch && method === 'DELETE') {
        const deleted = transcoder.cancelOrDelete(jobMatch[1]);
        sendJson(res, deleted ? 200 : 404, { deleted });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpBodyError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: message });
    }
  });

  voice.attach(server);
  server.on('close', () => {
    void voice.close();
  });

  return { server, transcoder, cache, auth, voice, clientLogs };
}

if (require.main === module) {
  const { server, transcoder } = createTranscoderServer();
  void transcoder.detectNvenc().then((nvenc) => {
    server.listen(PORT, HOST, () => {
      console.log(
        `[watch-together-transcoder] listening on http://${HOST}:${PORT} (nvenc=${nvenc}, hevcNvenc=${transcoder.hevcNvencSupported}, h264Nvenc=${transcoder.h264NvencSupported}, libx265=${transcoder.libx265Supported}, drive=${DRIVE_REMOTE || 'disabled'}, jellyfin=${JELLYFIN_URL}, cacheDir=${CACHE_DIR})`,
      );
    });
  });
}
