import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  TailscaleActionResult,
  TailscaleConnectionState,
  TailscaleStatus,
} from '../shared/types';

export interface ResolveTailscaleOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
  isFile?: (p: string) => boolean;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  error?: Error & { killed?: boolean; signal?: NodeJS.Signals | string | null; code?: string | number | null };
}

export type ExecFileFn = (
  file: string,
  args: string[],
  timeoutMs: number,
) => Promise<ExecResult>;

const STATUS_TIMEOUT_MS = 5_000;
const CONNECT_TIMEOUT_MS = 15_000;
const DISCONNECT_TIMEOUT_MS = 10_000;

function defaultIsFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Validate that a Tailscale auth URL uses HTTPS and points to login.tailscale.com
 * or a *.tailscale.com host before passing it to shell.openExternal.
 */
export function isAllowedTailscaleAuthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'login.tailscale.com' ||
      host === 'tailscale.com' ||
      host.endsWith('.tailscale.com')
    );
  } catch {
    return false;
  }
}

/**
 * Extract the first valid Tailscale auth URL from CLI stdout/stderr output.
 */
export function extractTailscaleAuthUrl(text: string): string | undefined {
  if (!text) return undefined;
  const matches = text.match(/https:\/\/[a-zA-Z0-9.-]*tailscale\.com\/[^\s"'<>)]+/g);
  if (!matches) return undefined;
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, '');
    if (isAllowedTailscaleAuthUrl(cleaned)) {
      return cleaned;
    }
  }
  return undefined;
}

/**
 * Detect whether CLI stderr/error indicates a permissions or elevation issue.
 */
export function isTailscalePermissionError(text: string): boolean {
  if (!text) return false;
  return (
    /access\s+is\s+denied/i.test(text) ||
    /access\s+denied/i.test(text) ||
    /permission\s+denied/i.test(text) ||
    /operation\s+not\s+permitted/i.test(text) ||
    /must\s+be\s+run\s+as\s+root/i.test(text) ||
    /requires?\s+elevated/i.test(text) ||
    /elevation\s+required/i.test(text) ||
    /run\s+as\s+administrator/i.test(text) ||
    /tailscale\s+set\s+--operator/i.test(text) ||
    /\b(EACCES|EPERM)\b/.test(text)
  );
}

/**
 * Resolve the `tailscale` CLI binary: check PATH first, then standard platform fallbacks.
 */
export function resolveTailscaleBinary(opts: ResolveTailscaleOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const existsSync = opts.existsSync ?? fs.existsSync;
  const isFile = opts.isFile ?? (opts.existsSync ? opts.existsSync : defaultIsFile);

  const pathVar = env.PATH || env.Path || '';
  const delimiter = platform === 'win32' ? ';' : ':';
  const pathJoin = platform === 'win32' ? path.win32.join : path.posix.join;
  const binNames = platform === 'win32' ? ['tailscale.exe', 'tailscale.cmd', 'tailscale'] : ['tailscale'];

  for (const rawDir of pathVar.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const binName of binNames) {
      const candidate = pathJoin(dir, binName);
      if (existsSync(candidate) && isFile(candidate)) {
        return candidate;
      }
    }
  }

  const fallbacks: string[] = [];
  if (platform === 'win32') {
    if (env.ProgramFiles) {
      fallbacks.push(path.win32.join(env.ProgramFiles, 'Tailscale', 'tailscale.exe'));
    }
    if (env['ProgramFiles(x86)']) {
      fallbacks.push(path.win32.join(env['ProgramFiles(x86)'], 'Tailscale', 'tailscale.exe'));
    }
    fallbacks.push(
      'C:\\Program Files\\Tailscale\\tailscale.exe',
      'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
    );
  } else if (platform === 'darwin') {
    fallbacks.push(
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/usr/local/bin/tailscale',
      '/opt/homebrew/bin/tailscale',
    );
  } else {
    fallbacks.push('/usr/bin/tailscale', '/usr/local/bin/tailscale');
  }

  const seen = new Set<string>();
  for (const candidate of fallbacks) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (existsSync(candidate) && isFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Resolve the Tailscale GUI binary on Windows.
 */
export function resolveTailscaleGuiBinary(opts: ResolveTailscaleOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return null;

  const env = opts.env ?? process.env;
  const existsSync = opts.existsSync ?? fs.existsSync;
  const isFile = opts.isFile ?? (opts.existsSync ? opts.existsSync : defaultIsFile);

  const candidates: string[] = [];
  if (env.ProgramFiles) {
    candidates.push(path.win32.join(env.ProgramFiles, 'Tailscale', 'tailscale-ipn.exe'));
  }
  if (env['ProgramFiles(x86)']) {
    candidates.push(path.win32.join(env['ProgramFiles(x86)'], 'Tailscale', 'tailscale-ipn.exe'));
  }
  candidates.push(
    'C:\\Program Files\\Tailscale\\tailscale-ipn.exe',
    'C:\\Program Files (x86)\\Tailscale\\tailscale-ipn.exe',
  );

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (existsSync(candidate) && isFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

interface RawTailscaleStatusJson {
  BackendState?: string;
  AuthURL?: string;
  Self?: {
    DNSName?: string;
    HostName?: string;
  };
}

function mapBackendState(backendState?: string, hasAuthUrl?: boolean): TailscaleConnectionState {
  switch (backendState) {
    case 'Running':
      return 'running';
    case 'Stopped':
      return 'stopped';
    case 'NeedsLogin':
    case 'NeedsMachineAuth':
      return 'needs_login';
    case 'Starting':
      return 'starting';
    default:
      return hasAuthUrl ? 'needs_login' : 'unknown';
  }
}

/**
 * Parse `tailscale status --json` output into a normalized TailscaleStatus.
 */
export function parseTailscaleStatusJson(rawStdout: string): TailscaleStatus | null {
  const trimmed = rawStdout.trim();
  if (!trimmed) return null;

  let parsed: RawTailscaleStatusJson;
  try {
    parsed = JSON.parse(trimmed) as RawTailscaleStatusJson;
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object') return null;

  const authUrl =
    typeof parsed.AuthURL === 'string' && isAllowedTailscaleAuthUrl(parsed.AuthURL)
      ? parsed.AuthURL
      : undefined;

  const state = mapBackendState(parsed.BackendState, Boolean(authUrl));

  const rawName = parsed.Self?.DNSName || parsed.Self?.HostName;
  const selfName =
    typeof rawName === 'string' && rawName.trim()
      ? rawName.trim().replace(/\.$/, '')
      : undefined;

  return {
    installed: true,
    state,
    ...(authUrl ? { authUrl } : {}),
    ...(selfName ? { selfName } : {}),
  };
}

/**
 * Build the child-process environment for invoking the Tailscale CLI.
 * On macOS, `/Applications/Tailscale.app/Contents/MacOS/Tailscale` is a dual-mode
 * GUI + CLI binary that inspects `TERM` / `SHLVL` to decide whether it was invoked
 * from a CLI. Packaged macOS `.app` bundles launch with neither set, causing the
 * binary to fail with `Tailscale.CLIError error 3`.
 */
export function buildTailscaleExecEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== 'darwin') {
    return baseEnv;
  }
  return {
    ...baseEnv,
    TERM: baseEnv.TERM || 'dumb',
    SHLVL: baseEnv.SHLVL || '1',
  };
}

function defaultExecFile(file: string, args: string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        env: buildTailscaleExecEnv(process.env, process.platform),
      },
      (error, stdout, stderr) => {
        resolve({
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          error: error ?? undefined,
        });
      },
    );
  });
}

function formatCleanError(result: ExecResult, fallback: string): string {
  if (result.error?.killed) {
    return 'Tailscale timed out while responding.';
  }
  const combined = `${result.stderr}\n${result.stdout}`.trim();
  if (isTailscalePermissionError(combined)) {
    return 'Tailscale needs elevated permissions to change state.';
  }
  if (/failed to connect to local tailscaled|daemon.*not running|not connected to tailscaled/i.test(combined)) {
    return 'Tailscale service is not running.';
  }
  if (/logged out|needs login|not logged in/i.test(combined)) {
    return 'Tailscale requires signing in.';
  }
  return fallback;
}

export class TailscaleService {
  private readonly execFn: ExecFileFn;
  private readonly resolveOpts: ResolveTailscaleOptions;

  constructor(deps?: { execFn?: ExecFileFn; resolveOpts?: ResolveTailscaleOptions }) {
    this.execFn = deps?.execFn ?? defaultExecFile;
    this.resolveOpts = deps?.resolveOpts ?? {};
  }

  private getBinary(): string | null {
    return resolveTailscaleBinary(this.resolveOpts);
  }

  async getStatus(): Promise<TailscaleStatus> {
    const bin = this.getBinary();
    if (!bin) {
      return { installed: false, state: 'unknown' };
    }

    const res = await this.execFn(bin, ['status', '--json'], STATUS_TIMEOUT_MS);

    // `tailscale status --json` often exits non-zero when stopped or logged out while still emitting valid JSON.
    const parsed = parseTailscaleStatusJson(res.stdout);
    if (parsed) {
      return parsed;
    }

    if (res.error?.code === 'ENOENT') {
      return { installed: false, state: 'unknown' };
    }

    const combined = `${res.stderr}\n${res.stdout}\n${res.error?.message || ''}`;
    if (isTailscalePermissionError(combined)) {
      return {
        installed: true,
        state: 'unknown',
        permissionDenied: true,
        error: 'Tailscale needs elevated permissions to check status.',
      };
    }

    const authUrl = extractTailscaleAuthUrl(combined);
    if (authUrl || /logged out|needs login|not logged in/i.test(combined)) {
      return {
        installed: true,
        state: 'needs_login',
        ...(authUrl ? { authUrl } : {}),
      };
    }

    if (/tailscale is stopped|failed to connect to local tailscaled|not running/i.test(combined)) {
      return {
        installed: true,
        state: 'stopped',
      };
    }

    return {
      installed: true,
      state: 'unknown',
      error: formatCleanError(res, 'Could not determine Tailscale status.'),
    };
  }

  async connect(): Promise<TailscaleActionResult> {
    const bin = this.getBinary();
    if (!bin) {
      return { ok: false, error: 'Tailscale is not installed.' };
    }

    // Fast path: if already needs_login with an authUrl, return immediately without waiting on `tailscale up` timeout
    const preStatus = await this.getStatus();
    if (preStatus.state === 'needs_login' && preStatus.authUrl) {
      return {
        ok: false,
        needsLogin: true,
        authUrl: preStatus.authUrl,
        status: preStatus,
      };
    }

    const res = await this.execFn(bin, ['up'], CONNECT_TIMEOUT_MS);
    const combined = `${res.stdout}\n${res.stderr}\n${res.error?.message || ''}`;

    if (isTailscalePermissionError(combined)) {
      return {
        ok: false,
        permissionDenied: true,
        error: 'Tailscale needs elevated permissions to connect.',
      };
    }

    const authUrlFromOutput = extractTailscaleAuthUrl(combined);
    if (authUrlFromOutput) {
      return {
        ok: false,
        needsLogin: true,
        authUrl: authUrlFromOutput,
      };
    }

    const postStatus = await this.getStatus();
    if (postStatus.state === 'needs_login') {
      return {
        ok: false,
        needsLogin: true,
        authUrl: postStatus.authUrl,
        status: postStatus,
      };
    }

    if (!res.error || postStatus.state === 'running') {
      return {
        ok: true,
        status: postStatus,
      };
    }

    return {
      ok: false,
      error: formatCleanError(res, 'Could not connect Tailscale.'),
      status: postStatus,
    };
  }

  async disconnect(): Promise<TailscaleActionResult> {
    const bin = this.getBinary();
    if (!bin) {
      return { ok: false, error: 'Tailscale is not installed.' };
    }

    const res = await this.execFn(bin, ['down'], DISCONNECT_TIMEOUT_MS);
    const combined = `${res.stdout}\n${res.stderr}\n${res.error?.message || ''}`;

    if (isTailscalePermissionError(combined)) {
      return {
        ok: false,
        permissionDenied: true,
        error: 'Tailscale needs elevated permissions to disconnect.',
      };
    }

    const postStatus = await this.getStatus();
    if (!res.error || postStatus.state === 'stopped') {
      return {
        ok: true,
        status: postStatus,
      };
    }

    return {
      ok: false,
      error: formatCleanError(res, 'Could not disconnect Tailscale.'),
      status: postStatus,
    };
  }

  async reconnect(): Promise<TailscaleActionResult> {
    const bin = this.getBinary();
    if (!bin) {
      return { ok: false, error: 'Tailscale is not installed.' };
    }

    const downRes = await this.execFn(bin, ['down'], DISCONNECT_TIMEOUT_MS);
    const downCombined = `${downRes.stdout}\n${downRes.stderr}\n${downRes.error?.message || ''}`;
    if (isTailscalePermissionError(downCombined)) {
      return {
        ok: false,
        permissionDenied: true,
        error: 'Tailscale needs elevated permissions to reconnect.',
      };
    }

    return this.connect();
  }

  async openGui(): Promise<{ ok: boolean; error?: string }> {
    const platform = this.resolveOpts.platform ?? process.platform;
    if (platform === 'win32') {
      const guiBin = resolveTailscaleGuiBinary(this.resolveOpts);
      if (!guiBin) {
        return { ok: false, error: 'Tailscale app not found.' };
      }
      try {
        const child = spawn(guiBin, [], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
        return { ok: true };
      } catch {
        return { ok: false, error: 'Could not open Tailscale app.' };
      }
    }

    if (platform === 'darwin') {
      const res = await this.execFn('open', ['-a', 'Tailscale'], 5_000);
      if (res.error) {
        return { ok: false, error: 'Could not open Tailscale app.' };
      }
      return { ok: true };
    }

    return { ok: false, error: 'Tailscale GUI is not available on this platform.' };
  }
}
