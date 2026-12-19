import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClientLogStore } from '../server/src/client-logs';
import { createTranscoderServer } from '../server/src/index';
import type { TelemetryEvent } from '../shared/telemetry';

const VALID_USERS: Record<string, { Id: string; Name: string }> = {
  'tok-ayush': { Id: 'user-ayush', Name: 'Ayush' },
  'tok-amrita': { Id: 'user-amrita', Name: 'Amrita' },
};

const activeCleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()!;
    await fn();
  }
});

async function startHarness() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-client-logs-test-'));
  const cacheDir = path.join(tempRoot, 'cache');
  const clientLogsDir = path.join(tempRoot, 'client-logs');

  const mockJellyfin = http.createServer((req, res) => {
    const authHeader = req.headers.authorization || '';
    const match = /Token="([^"]+)"/i.exec(authHeader);
    const token = match?.[1] || '';
    const user = VALID_USERS[token];
    if (req.url === '/Users/Me' && user) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          Id: user.Id,
          Name: user.Name,
          Policy: { EnableContentDownloading: true },
        }),
      );
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
  });

  await new Promise<void>((resolve) => mockJellyfin.listen(0, '127.0.0.1', () => resolve()));
  const jfAddr = mockJellyfin.address();
  if (!jfAddr || typeof jfAddr === 'string') throw new Error('Invalid mock Jellyfin address');

  const { server, voice, clientLogs } = createTranscoderServer({
    jellyfinUrl: `http://127.0.0.1:${jfAddr.port}`,
    cacheDir,
    clientLogsDir,
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Invalid server address');

  const close = async () => {
    await voice.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => mockJellyfin.close(() => resolve()));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  };
  activeCleanups.push(close);

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    clientLogsDir,
    clientLogs,
    close,
  };
}

describe('Companion server POST & GET /api/client-logs', () => {
  it('enforces Jellyfin token auth on POST and GET /api/client-logs', async () => {
    const h = await startHarness();

    const postNoAuth = await fetch(`${h.baseUrl}/api/client-logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ ts: '2026-12-19T12:00:00Z', cat: 'ws', ev: 'ws.open' }] }),
    });
    expect(postNoAuth.status).toBe(401);

    const getNoAuth = await fetch(`${h.baseUrl}/api/client-logs`);
    expect(getNoAuth.status).toBe(401);

    const badToken = await fetch(`${h.baseUrl}/api/client-logs`, {
      headers: { 'X-Emby-Token': 'invalid-tok' },
    });
    expect(badToken.status).toBe(401);
  });

  it('validates payloads and rejects oversized batches with 413', async () => {
    const h = await startHarness();

    const emptyRes = await fetch(`${h.baseUrl}/api/client-logs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Emby-Token': 'tok-amrita',
      },
      body: JSON.stringify({ events: [] }),
    });
    expect(emptyRes.status).toBe(400);

    // Oversized payload (> 256 KiB)
    const hugeRes = await fetch(`${h.baseUrl}/api/client-logs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Emby-Token': 'tok-amrita',
      },
      body: JSON.stringify({
        events: [{ ts: '2026-12-19T12:00:00Z', cat: 'ui', ev: 'big', data: { pad: 'a'.repeat(300_000) } }],
      }),
    });
    expect(hugeRes.status).toBe(413);
  });

  it('appends per-day per-user JSONL and supports filtering via GET /api/client-logs', async () => {
    const h = await startHarness();

    const amritaEvents: TelemetryEvent[] = [
      {
        ts: '2026-12-19T17:00:00.000Z',
        monoMs: 100,
        sessionId: 'sess-amrita-1',
        appVersion: '0.3.7',
        user: 'Amrita',
        host: 'AMRITA-PC/win32',
        cat: 'ws',
        ev: 'ws.pong',
        data: { rttMs: 38, maxRttMs: 210 },
      },
      {
        ts: '2026-12-19T17:00:05.000Z',
        monoMs: 5100,
        sessionId: 'sess-amrita-1',
        appVersion: '0.3.7',
        user: 'Amrita',
        host: 'AMRITA-PC/win32',
        cat: 'ws',
        ev: 'ws.pong_timeout',
        data: { pingAgeMs: 5002 },
      },
      {
        ts: '2026-12-19T17:00:06.000Z',
        monoMs: 6100,
        sessionId: 'sess-amrita-1',
        appVersion: '0.3.7',
        user: 'Amrita',
        host: 'AMRITA-PC/win32',
        cat: 'ws',
        ev: 'ws.close',
        data: { code: 1006, wasConnected: true },
      },
      {
        ts: '2026-12-19T17:00:09.000Z',
        monoMs: 9100,
        sessionId: 'sess-amrita-1',
        appVersion: '0.3.7',
        user: 'Amrita',
        host: 'AMRITA-PC/win32',
        cat: 'syncplay',
        ev: 'syncplay.rejoin_start',
        data: { groupId: 'g-1', attempt: 0 },
      },
      {
        ts: '2026-12-19T17:00:12.000Z',
        monoMs: 12100,
        sessionId: 'sess-amrita-1',
        appVersion: '0.3.7',
        user: 'Amrita',
        host: 'AMRITA-PC/win32',
        cat: 'mpv',
        ev: 'mpv.paused_for_cache',
        data: { buffering: true, frameDrops: 14 },
      },
    ];

    const ayushEvents: TelemetryEvent[] = [
      {
        ts: '2026-12-19T17:00:07.000Z',
        monoMs: 700,
        sessionId: 'sess-ayush-1',
        appVersion: '0.3.7',
        user: 'Ayush',
        host: 'ayush-linux/linux',
        cat: 'syncplay',
        ev: 'syncplay.group_update',
        data: { type: 'UserLeft', member: 'Amrita' },
      },
    ];

    const res1 = await fetch(`${h.baseUrl}/api/client-logs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Emby-Token': 'tok-amrita',
      },
      body: JSON.stringify({ events: amritaEvents }),
    });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ ok: true, accepted: 5, rejected: 0 });

    const res2 = await fetch(`${h.baseUrl}/api/client-logs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Emby-Token': 'tok-ayush',
      },
      body: JSON.stringify({ events: ayushEvents }),
    });
    expect(res2.status).toBe(200);

    // Verify per-day per-user JSONL filenames on disk
    expect(fs.existsSync(path.join(h.clientLogsDir, '2026-12-19_amrita.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(h.clientLogsDir, '2026-12-19_ayush.jsonl'))).toBe(true);

    // Filter by user + cat
    const q1 = await fetch(
      `${h.baseUrl}/api/client-logs?user=Amrita&cat=ws,syncplay&since=2026-12-19T17:00:04Z`,
      { headers: { 'X-Emby-Token': 'tok-ayush' } },
    );
    expect(q1.status).toBe(200);
    const body1 = (await q1.json()) as { count: number; totalMatched: number; events: TelemetryEvent[] };
    expect(body1.count).toBe(3);
    expect(body1.events.map((e) => e.ev)).toEqual([
      'ws.pong_timeout',
      'ws.close',
      'syncplay.rejoin_start',
    ]);

    // Filter by sessionId + limit
    const q2 = await fetch(
      `${h.baseUrl}/api/client-logs?sessionId=sess-amrita-1&limit=2`,
      { headers: { 'X-Emby-Token': 'tok-ayush' } },
    );
    const body2 = (await q2.json()) as { count: number; totalMatched: number; events: TelemetryEvent[] };
    expect(body2.totalMatched).toBe(5);
    expect(body2.count).toBe(2);
    expect(body2.events.map((e) => e.ev)).toEqual([
      'syncplay.rejoin_start',
      'mpv.paused_for_cache',
    ]);

    // Verify CLI inspection script parses these logs and prints accurate summary counts
    const cliScript = path.resolve(__dirname, '..', 'scripts', 'inspect-client-logs.mjs');
    const cliOut = execFileSync(
      process.execPath,
      [cliScript, '--dir', h.clientLogsDir, '--json'],
      { encoding: 'utf-8' },
    );
    const parsedCli = JSON.parse(cliOut) as {
      summary: {
        totalEvents: number;
        wsDrops: number;
        pongTimeouts: number;
        maxRttMs: number;
        syncPlayRejoins: number;
        syncPlayUserLeft: number;
        mpvCacheStalls: number;
        mpvMaxFrameDrops: number;
      };
    };
    expect(parsedCli.summary.totalEvents).toBe(6);
    expect(parsedCli.summary.wsDrops).toBe(1);
    expect(parsedCli.summary.pongTimeouts).toBe(1);
    expect(parsedCli.summary.maxRttMs).toBe(210);
    expect(parsedCli.summary.syncPlayRejoins).toBe(1);
    expect(parsedCli.summary.syncPlayUserLeft).toBe(1);
    expect(parsedCli.summary.mpvCacheStalls).toBe(1);
    expect(parsedCli.summary.mpvMaxFrameDrops).toBe(14);
  });

  it('auto-prunes log files older than 14 days', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-client-logs-prune-'));
    activeCleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));

    fs.writeFileSync(path.join(dir, '2026-12-01_amrita.jsonl'), '{"ts":"2026-12-01T00:00:00Z"}\n');
    fs.writeFileSync(path.join(dir, '2026-12-10_amrita.jsonl'), '{"ts":"2026-12-10T00:00:00Z"}\n');
    fs.writeFileSync(path.join(dir, '2026-12-19_amrita.jsonl'), '{"ts":"2026-12-19T00:00:00Z"}\n');

    const store = new ClientLogStore(dir, {
      retentionDays: 14,
      now: () => Date.parse('2026-12-19T12:00:00.000Z'),
    });

    expect(fs.existsSync(path.join(dir, '2026-12-01_amrita.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '2026-12-10_amrita.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(dir, '2026-12-19_amrita.jsonl'))).toBe(true);
    expect(store.pruneExpired(Date.parse('2026-12-30T12:00:00.000Z'))).toBe(1);
    expect(fs.existsSync(path.join(dir, '2026-12-10_amrita.jsonl'))).toBe(false);
  });
});
