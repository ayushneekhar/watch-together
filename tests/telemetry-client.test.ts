import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PcHealthMonitor, TelemetryLogger } from '../electron/telemetry';
import { compactTelemetryData, sanitizeTelemetryUser, type TelemetryEvent } from '../shared/telemetry';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-telemetry-client-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('TelemetryLogger (client-side structured logger & offline queue)', () => {
  it('writes structured JSONL events to daily files and redacts sensitive fields', () => {
    const dir = makeTempDir();
    let clockMs = Date.parse('2026-12-19T10:00:00.000Z');
    let mono = 1000;

    const logger = new TelemetryLogger({
      logsDir: dir,
      appVersion: '0.3.7',
      host: 'amrita-pc/win32',
      sessionId: 'sess-123',
      user: 'Amrita',
      now: () => clockMs,
      monoNow: () => mono,
      autoStart: false,
    });

    mono = 1250;
    const ev = logger.log('ws', 'ws.open', {
      handshakeMs: 42.4567,
      accessToken: 'should-be-stripped',
      password: 'secret',
      longText: 'x'.repeat(400),
    });

    expect(ev).not.toBeNull();
    expect(ev?.ts).toBe('2026-12-19T10:00:00.000Z');
    expect(ev?.monoMs).toBe(250);
    expect(ev?.sessionId).toBe('sess-123');
    expect(ev?.appVersion).toBe('0.3.7');
    expect(ev?.user).toBe('Amrita');
    expect(ev?.host).toBe('amrita-pc/win32');
    expect(ev?.data?.handshakeMs).toBe(42.457);
    expect(ev?.data?.accessToken).toBeUndefined();
    expect(ev?.data?.password).toBeUndefined();
    expect(String(ev?.data?.longText).length).toBeLessThanOrEqual(280);

    // Roll over to next day -> writes a second daily JSONL file
    clockMs = Date.parse('2026-12-20T01:00:00.000Z');
    mono = 2000;
    logger.log('syncplay', 'syncplay.drift_seek', {
      expectedSec: 120.5,
      actualSec: 118.0,
      driftMs: -2500,
      action: 'seek',
    });

    const day1 = path.join(dir, '2026-12-19.jsonl');
    const day2 = path.join(dir, '2026-12-20.jsonl');
    expect(fs.existsSync(day1)).toBe(true);
    expect(fs.existsSync(day2)).toBe(true);

    const parsed1 = JSON.parse(fs.readFileSync(day1, 'utf-8').trim()) as TelemetryEvent;
    const parsed2 = JSON.parse(fs.readFileSync(day2, 'utf-8').trim()) as TelemetryEvent;
    expect(parsed1.ev).toBe('ws.open');
    expect(parsed2.ev).toBe('syncplay.drift_seek');
    expect(parsed2.data?.driftMs).toBe(-2500);
  });

  it('persists offline queue across restarts and flushes in bounded batches with backoff recovery', async () => {
    const dir = makeTempDir();
    const clockMs = Date.parse('2026-12-19T12:00:00.000Z');

    // First run: offline (fetch throws)
    const failingFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error('network down'));
    const logger1 = new TelemetryLogger({
      logsDir: dir,
      appVersion: '0.3.7',
      user: 'Amrita',
      maxBatchEvents: 2,
      baseBackoffMs: 5_000,
      now: () => clockMs,
      fetchImpl: failingFetch,
      getUploadConfig: () => ({ transcoderUrl: 'https://server.test:8925', token: 'tok-amrita' }),
      autoStart: false,
    });

    logger1.log('ws', 'ws.close', { code: 1006, wasConnected: true });
    logger1.log('ws', 'ws.pong_timeout', { pingAgeMs: 5000 });
    logger1.log('syncplay', 'syncplay.rejoin_start', { groupId: 'g-1', attempt: 0 });

    const failRes = await logger1.flush();
    expect(failRes.ok).toBe(false);
    expect(failRes.remaining).toBe(3);
    expect(logger1.getNextAllowedFlushMs()).toBe(clockMs + 5_000);

    // Subsequent non-forced flush during backoff window is skipped
    const skipped = await logger1.flush();
    expect(skipped.skipped).toBe(true);
    expect(failingFetch).toHaveBeenCalledTimes(1);

    // Simulate app restart — new logger reloads all 3 queued events from upload-queue.jsonl
    const uploadedBatches: TelemetryEvent[][] = [];
    const okFetch = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      expect(String(input)).toBe('https://server.test:8925/api/client-logs');
      const headers = init?.headers as Record<string, string>;
      expect(headers['X-Emby-Token']).toBe('tok-amrita');
      const parsed = JSON.parse(String(init?.body)) as { events: TelemetryEvent[] };
      uploadedBatches.push(parsed.events);
      return new Response(JSON.stringify({ ok: true, accepted: parsed.events.length }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const logger2 = new TelemetryLogger({
      logsDir: dir,
      appVersion: '0.3.7',
      user: 'Amrita',
      maxBatchEvents: 2,
      now: () => clockMs,
      fetchImpl: okFetch,
      getUploadConfig: () => ({ transcoderUrl: 'https://server.test:8925', token: 'tok-amrita' }),
      autoStart: false,
    });

    expect(logger2.getQueueLength()).toBe(3);

    // notifyOnline resets backoff and drains both batches (2 + 1)
    const okRes = await logger2.notifyOnline();
    expect(okRes.ok).toBe(true);
    expect(okRes.uploaded).toBe(3);
    expect(okRes.remaining).toBe(0);
    expect(uploadedBatches.map((b) => b.length)).toEqual([2, 1]);
    expect(uploadedBatches.flat().map((e) => e.ev)).toEqual([
      'ws.close',
      'ws.pong_timeout',
      'syncplay.rejoin_start',
    ]);

    // Queue file on disk is now empty
    const queueRaw = fs.readFileSync(path.join(dir, 'upload-queue.jsonl'), 'utf-8');
    expect(queueRaw.trim()).toBe('');
  });

  it('caps in-memory/disk queue length and prunes expired daily logs', () => {
    const dir = makeTempDir();
    const nowMs = Date.parse('2026-12-19T12:00:00.000Z');
    // Seed an expired file (20 days old) and a recent file (3 days old)
    fs.writeFileSync(path.join(dir, '2026-11-29.jsonl'), '{"ts":"2026-11-29T00:00:00Z"}\n');
    fs.writeFileSync(path.join(dir, '2026-12-16.jsonl'), '{"ts":"2026-12-16T00:00:00Z"}\n');

    const logger = new TelemetryLogger({
      logsDir: dir,
      appVersion: '0.3.7',
      maxQueueEvents: 10,
      retentionDays: 14,
      now: () => nowMs,
      autoStart: false,
    });

    expect(fs.existsSync(path.join(dir, '2026-11-29.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '2026-12-16.jsonl'))).toBe(true);

    for (let i = 0; i < 15; i++) {
      logger.log('ui', `ui.action_${i}`);
    }
    expect(logger.getQueueLength()).toBe(10);

    // Disk queue should only contain the latest 10 events
    const lines = fs
      .readFileSync(path.join(dir, 'upload-queue.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => (JSON.parse(l) as TelemetryEvent).ev);
    expect(lines).toHaveLength(10);
    expect(lines[0]).toBe('ui.action_5');
    expect(lines[9]).toBe('ui.action_14');
  });

  it('captures PC health snapshots only while playback is active', () => {
    const dir = makeTempDir();
    const logger = new TelemetryLogger({
      logsDir: dir,
      appVersion: '0.3.7',
      user: 'Amrita',
      autoStart: false,
    });

    let active = true;
    const monitor = new PcHealthMonitor(
      logger,
      () =>
        active
          ? {
              posSec: 42.5,
              paused: false,
              buffering: false,
              sourceMode: 'local',
              demuxerCacheSec: 12.3,
              cacheBufferingPct: 100,
              frameDropCount: 3,
              voDelayedFrameCount: 7,
            }
          : null,
      60_000,
    );

    expect(monitor.isActive()).toBe(false);
    monitor.start();
    expect(monitor.isActive()).toBe(true);
    monitor.captureSnapshot();

    expect(logger.getQueueLength()).toBe(1);
    const saved = JSON.parse(
      fs.readFileSync(path.join(dir, 'upload-queue.jsonl'), 'utf-8').trim(),
    ) as TelemetryEvent;
    expect(saved.cat).toBe('pc');
    expect(saved.ev).toBe('pc.snapshot');
    expect(typeof saved.data?.rssMb).toBe('number');
    expect(typeof saved.data?.sysFreeMb).toBe('number');
    expect(typeof saved.data?.sysTotalMb).toBe('number');
    expect(saved.data?.frameDrops).toBe(3);

    // When mpv stops returning a snapshot, monitor automatically stops itself
    active = false;
    monitor.captureSnapshot();
    expect(monitor.isActive()).toBe(false);
    expect(logger.getQueueLength()).toBe(1);
  });

  it('sanitizes usernames and compacts nested payloads safely', () => {
    expect(sanitizeTelemetryUser('../Amrita PC!!')).toBe('amrita_pc');
    expect(sanitizeTelemetryUser('   ')).toBe('unknown');
    expect(
      compactTelemetryData({
        ok: true,
        token: 'secret',
        nested: { cookie: 'bad', val: 1.23456 },
      }),
    ).toEqual({
      ok: true,
      nested: { val: 1.235 },
    });
  });
});
