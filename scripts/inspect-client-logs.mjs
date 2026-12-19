#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_LOGS_DIR =
  process.env.CLIENT_LOGS_DIR ||
  path.join(os.homedir(), '.local', 'share', 'watch-together', 'client-logs');

const LOG_FILE_RE = /^(\d{4}-\d{2}-\d{2})_([a-z0-9._-]+)\.jsonl$/;
const REL_SINCE_RE = /^(\d+)([smhd])$/i;

function printHelp() {
  console.log(`Usage: node scripts/inspect-client-logs.mjs [options]

Options:
  --dir <path>      Logs directory (default: ${DEFAULT_LOGS_DIR})
  --file <path>     Inspect a specific .jsonl file directly
  --user <name>     Filter by username (case-insensitive)
  --cat <list>      Filter by categories, comma-separated (net,ws,syncplay,mpv,pc,ui,voice)
  --since <val>     ISO timestamp, epoch ms, or relative duration (e.g. 30m, 2h, 7d)
  --session <id>    Filter by sessionId (exact or prefix match)
  --limit <n>       Max timeline events to print (default: 200; 0 = unlimited)
  --summary-only    Print only the summary counts without timeline lines
  --json            Output summary + events as JSON
  --no-color        Disable ANSI colors
  -h, --help        Show this help
`);
}

function parseArgs(argv) {
  const opts = {
    dir: DEFAULT_LOGS_DIR,
    file: null,
    user: null,
    cat: null,
    since: null,
    session: null,
    limit: 200,
    summaryOnly: false,
    json: false,
    color: Boolean(process.stdout.isTTY),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    } else if (arg === '--dir' && argv[i + 1]) {
      opts.dir = argv[++i];
    } else if (arg === '--file' && argv[i + 1]) {
      opts.file = argv[++i];
    } else if (arg === '--user' && argv[i + 1]) {
      opts.user = argv[++i];
    } else if (arg === '--cat' && argv[i + 1]) {
      opts.cat = argv[++i];
    } else if (arg === '--since' && argv[i + 1]) {
      opts.since = argv[++i];
    } else if (arg === '--session' && argv[i + 1]) {
      opts.session = argv[++i];
    } else if (arg === '--limit' && argv[i + 1]) {
      opts.limit = Number(argv[++i]);
    } else if (arg === '--summary-only') {
      opts.summaryOnly = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--no-color') {
      opts.color = false;
    }
  }
  return opts;
}

function sanitizeUser(u) {
  return String(u || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function parseSince(raw) {
  if (!raw) return null;
  const trimmed = raw.trim();
  const rel = REL_SINCE_RE.exec(trimmed);
  if (rel) {
    const qty = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult =
      unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    return Date.now() - qty * mult;
  }
  if (/^\d{10,13}$/.test(trimmed)) {
    const n = Number(trimmed);
    return trimmed.length <= 10 ? n * 1000 : n;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid --since value: ${raw}`);
  }
  return ms;
}

function loadEvents(opts) {
  const sinceMs = parseSince(opts.since);
  const sinceDateKey = sinceMs !== null ? new Date(sinceMs).toISOString().slice(0, 10) : null;
  const userFilter = opts.user ? sanitizeUser(opts.user) : null;
  const catSet = opts.cat
    ? new Set(
        opts.cat
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean),
      )
    : null;

  const targetFiles = [];
  if (opts.file) {
    targetFiles.push(path.resolve(opts.file));
  } else if (fs.existsSync(opts.dir)) {
    const names = fs.readdirSync(opts.dir).sort();
    for (const name of names) {
      const m = LOG_FILE_RE.exec(name);
      if (m) {
        if (userFilter && m[2] !== userFilter) continue;
        if (sinceDateKey && m[1] < sinceDateKey) continue;
        targetFiles.push(path.join(opts.dir, name));
      } else if (name.endsWith('.jsonl') && !userFilter) {
        targetFiles.push(path.join(opts.dir, name));
      }
    }
  }

  const events = [];
  for (const filePath of targetFiles) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf-8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!ev || typeof ev.ts !== 'string' || typeof ev.cat !== 'string') continue;
      if (userFilter && sanitizeUser(ev.user) !== userFilter) continue;
      if (catSet && !catSet.has(ev.cat)) continue;
      if (opts.session && !(ev.sessionId || '').startsWith(opts.session)) continue;
      if (sinceMs !== null) {
        const ms = Date.parse(ev.ts);
        if (!Number.isFinite(ms) || ms < sinceMs) continue;
      }
      events.push(ev);
    }
  }

  events.sort((a, b) => {
    const cmp = a.ts.localeCompare(b.ts);
    if (cmp !== 0) return cmp;
    return (a.monoMs || 0) - (b.monoMs || 0);
  });

  return events;
}

function summarize(events) {
  const users = new Set();
  const sessions = new Set();
  const byCat = {};
  const stats = {
    totalEvents: events.length,
    wsDrops: 0,
    wsErrors: 0,
    pongTimeouts: 0,
    maxRttMs: null,
    httpErrors: 0,
    httpSlow: 0,
    osOffline: 0,
    powerEvents: 0,
    syncPlayRejoins: 0,
    syncPlayRejoinCompleted: 0,
    syncPlayNotInGroup: 0,
    syncPlayUserLeft: 0,
    syncPlayDriftSeeks: 0,
    maxAbsDriftMs: null,
    mpvCacheStalls: 0,
    mpvMaxFrameDrops: 0,
    mpvMaxVoDelayed: 0,
    mpvErrors: 0,
    pcMaxCpuPct: null,
    pcMinFreeRamMb: null,
    pcMaxRssMb: null,
    voiceDrops: 0,
    voiceIceIssues: 0,
  };

  for (const e of events) {
    if (e.user) users.add(e.user);
    if (e.sessionId) sessions.add(e.sessionId);
    byCat[e.cat] = (byCat[e.cat] || 0) + 1;
    const d = e.data || {};

    if (e.cat === 'ws') {
      if (e.ev === 'ws.close' && (d.wasConnected || (typeof d.code === 'number' && d.code !== 1000))) {
        stats.wsDrops++;
      } else if (e.ev === 'ws.error') {
        stats.wsErrors++;
      } else if (e.ev === 'ws.pong_timeout') {
        stats.pongTimeouts++;
      } else if (e.ev === 'ws.pong') {
        const rtt = typeof d.maxRttMs === 'number' ? d.maxRttMs : d.rttMs;
        if (typeof rtt === 'number') {
          stats.maxRttMs = stats.maxRttMs === null ? rtt : Math.max(stats.maxRttMs, rtt);
        }
      }
    } else if (e.cat === 'net') {
      if (e.ev === 'http.error') stats.httpErrors++;
      else if (e.ev === 'http.slow') stats.httpSlow++;
      else if (e.ev === 'os.offline') stats.osOffline++;
      else if (e.ev.startsWith('power.')) stats.powerEvents++;
    } else if (e.cat === 'syncplay') {
      if (e.ev === 'syncplay.rejoin_start') stats.syncPlayRejoins++;
      else if (e.ev === 'syncplay.rejoin_done') stats.syncPlayRejoinCompleted++;
      else if (e.ev === 'syncplay.group_update' && d.type === 'NotInGroup') stats.syncPlayNotInGroup++;
      else if (e.ev === 'syncplay.group_update' && d.type === 'UserLeft') stats.syncPlayUserLeft++;
      else if (e.ev === 'syncplay.drift_seek') stats.syncPlayDriftSeeks++;
      else if (e.ev === 'syncplay.clock_sync' && typeof d.rttMs === 'number') {
        stats.maxRttMs = stats.maxRttMs === null ? d.rttMs : Math.max(stats.maxRttMs, d.rttMs);
      }
      if ((e.ev === 'syncplay.drift' || e.ev === 'syncplay.drift_seek') && typeof d.driftMs === 'number') {
        const absDrift = Math.abs(d.driftMs);
        stats.maxAbsDriftMs =
          stats.maxAbsDriftMs === null ? absDrift : Math.max(stats.maxAbsDriftMs, absDrift);
      }
    } else if (e.cat === 'mpv') {
      if (e.ev === 'mpv.paused_for_cache' && d.buffering === true) stats.mpvCacheStalls++;
      else if (e.ev === 'mpv.error') stats.mpvErrors++;
      else if (e.ev === 'mpv.exit' && typeof d.code === 'number' && d.code !== 0) stats.mpvErrors++;
      if (typeof d.frameDrops === 'number') {
        stats.mpvMaxFrameDrops = Math.max(stats.mpvMaxFrameDrops, d.frameDrops);
      }
      if (typeof d.voDelayed === 'number') {
        stats.mpvMaxVoDelayed = Math.max(stats.mpvMaxVoDelayed, d.voDelayed);
      }
    } else if (e.cat === 'pc' && e.ev === 'pc.snapshot') {
      if (typeof d.cpuPct === 'number') {
        stats.pcMaxCpuPct = stats.pcMaxCpuPct === null ? d.cpuPct : Math.max(stats.pcMaxCpuPct, d.cpuPct);
      }
      if (typeof d.sysFreeMb === 'number') {
        stats.pcMinFreeRamMb =
          stats.pcMinFreeRamMb === null ? d.sysFreeMb : Math.min(stats.pcMinFreeRamMb, d.sysFreeMb);
      }
      if (typeof d.rssMb === 'number') {
        stats.pcMaxRssMb = stats.pcMaxRssMb === null ? d.rssMb : Math.max(stats.pcMaxRssMb, d.rssMb);
      }
      if (typeof d.frameDrops === 'number') {
        stats.mpvMaxFrameDrops = Math.max(stats.mpvMaxFrameDrops, d.frameDrops);
      }
      if (typeof d.voDelayed === 'number') {
        stats.mpvMaxVoDelayed = Math.max(stats.mpvMaxVoDelayed, d.voDelayed);
      }
    } else if (e.cat === 'voice') {
      if (e.ev === 'voice.ws_close' && d.wasConnected) stats.voiceDrops++;
      if (e.ev === 'voice.ice_state' && (d.iceState === 'disconnected' || d.iceState === 'failed')) {
        stats.voiceIceIssues++;
      }
    }
  }

  return {
    ...stats,
    users: Array.from(users),
    sessions: Array.from(sessions),
    firstTs: events[0]?.ts ?? null,
    lastTs: events[events.length - 1]?.ts ?? null,
    byCat,
  };
}

function formatData(data) {
  if (!data || typeof data !== 'object') return '';
  return Object.entries(data)
    .map(([k, v]) => {
      if (Array.isArray(v)) return `${k}=[${v.join(',')}]`;
      if (typeof v === 'object' && v !== null) return `${k}=${JSON.stringify(v)}`;
      return `${k}=${v}`;
    })
    .join(' ');
}

function colorize(text, code, enabled) {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function eventColor(ev) {
  if (
    ev.ev.includes('error') ||
    ev.ev.includes('timeout') ||
    ev.ev.includes('fail') ||
    ev.ev === 'os.offline' ||
    (ev.ev === 'ws.close' && ev.data?.wasConnected) ||
    (ev.ev === 'mpv.paused_for_cache' && ev.data?.buffering) ||
    (ev.ev === 'syncplay.group_update' && ev.data?.type === 'NotInGroup')
  ) {
    return '31'; // red
  }
  if (
    ev.ev.includes('slow') ||
    ev.ev.includes('rejoin') ||
    ev.ev.includes('drift_seek') ||
    ev.ev.includes('frame_drops') ||
    ev.ev.includes('cache_low') ||
    ev.ev.includes('suppressed') ||
    ev.ev.startsWith('power.')
  ) {
    return '33'; // yellow
  }
  if (ev.cat === 'syncplay') return '36'; // cyan
  if (ev.cat === 'mpv') return '35'; // magenta
  if (ev.cat === 'voice') return '34'; // blue
  if (ev.cat === 'pc') return '90'; // gray
  return '32'; // green
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const events = loadEvents(opts);
  const summary = summarize(events);

  if (opts.json) {
    const outEvents =
      opts.limit > 0 && events.length > opts.limit ? events.slice(events.length - opts.limit) : events;
    console.log(JSON.stringify({ summary, events: outEvents }, null, 2));
    return;
  }

  const c = opts.color;
  console.log(colorize('=== Watch Together Client Diagnostics Summary ===', '1', c));
  console.log(`Source:   ${opts.file ? path.resolve(opts.file) : opts.dir}`);
  console.log(`Events:   ${summary.totalEvents}  (users: ${summary.users.join(', ') || '-'} | sessions: ${summary.sessions.length})`);
  if (summary.firstTs && summary.lastTs) {
    console.log(`Window:   ${summary.firstTs}  ->  ${summary.lastTs}`);
  }
  console.log(
    `WS/Net:   drops=${summary.wsDrops}  errors=${summary.wsErrors}  pongTimeouts=${summary.pongTimeouts}  maxRTT=${summary.maxRttMs ?? '-'}ms  httpErr=${summary.httpErrors}  httpSlow=${summary.httpSlow}  offline=${summary.osOffline}  power=${summary.powerEvents}`,
  );
  console.log(
    `SyncPlay: rejoins=${summary.syncPlayRejoins} (ok=${summary.syncPlayRejoinCompleted})  NotInGroup=${summary.syncPlayNotInGroup}  UserLeft=${summary.syncPlayUserLeft}  driftSeeks=${summary.syncPlayDriftSeeks}  maxDrift=${summary.maxAbsDriftMs ?? '-'}ms`,
  );
  console.log(
    `mpv/PC:   cacheStalls=${summary.mpvCacheStalls}  maxFrameDrops=${summary.mpvMaxFrameDrops}  maxVoDelayed=${summary.mpvMaxVoDelayed}  mpvErr=${summary.mpvErrors}  maxCPU=${summary.pcMaxCpuPct ?? '-'}%  minFreeRAM=${summary.pcMinFreeRamMb ?? '-'}MB  maxRSS=${summary.pcMaxRssMb ?? '-'}MB`,
  );
  console.log(`Voice:    wsDrops=${summary.voiceDrops}  iceIssues=${summary.voiceIceIssues}`);

  if (opts.summaryOnly || events.length === 0) return;

  const shown =
    opts.limit > 0 && events.length > opts.limit ? events.slice(events.length - opts.limit) : events;
  console.log(
    colorize(
      `\n--- Timeline (showing ${shown.length} of ${events.length} events) ---`,
      '1',
      c,
    ),
  );
  for (const e of shown) {
    const timeStr = e.ts.replace('T', ' ').replace('Z', '');
    const userTag = (e.user || '?').slice(0, 10).padEnd(10);
    const catTag = e.cat.padEnd(8);
    const evTag = e.ev.padEnd(28);
    const details = formatData(e.data);
    const line = `${timeStr} [${userTag}] [${catTag}] ${evTag} ${details}`.trimEnd();
    console.log(colorize(line, eventColor(e), c));
  }
}

main();
