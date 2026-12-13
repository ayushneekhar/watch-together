import { describe, expect, it, vi } from 'vitest';
import {
  extractTailscaleAuthUrl,
  isAllowedTailscaleAuthUrl,
  isTailscalePermissionError,
  parseTailscaleStatusJson,
  resolveTailscaleBinary,
  resolveTailscaleGuiBinary,
  TailscaleService,
  type ExecFileFn,
} from '../electron/tailscale';

describe('Tailscale status JSON parsing', () => {
  it('parses Running state with DNSName trimmed', () => {
    const raw = JSON.stringify({
      BackendState: 'Running',
      Self: {
        HostName: 'amrita-laptop',
        DNSName: 'amrita-laptop.tail65e4a4.ts.net.',
      },
    });
    expect(parseTailscaleStatusJson(raw)).toEqual({
      installed: true,
      state: 'running',
      selfName: 'amrita-laptop.tail65e4a4.ts.net',
    });
  });

  it('parses Stopped state and falls back to HostName when DNSName is absent', () => {
    const raw = JSON.stringify({
      BackendState: 'Stopped',
      Self: {
        HostName: 'amrita-pc',
      },
    });
    expect(parseTailscaleStatusJson(raw)).toEqual({
      installed: true,
      state: 'stopped',
      selfName: 'amrita-pc',
    });
  });

  it('parses NeedsLogin and NeedsMachineAuth states with validated AuthURL', () => {
    const rawLogin = JSON.stringify({
      BackendState: 'NeedsLogin',
      AuthURL: 'https://login.tailscale.com/a/0123456789abcdef',
    });
    expect(parseTailscaleStatusJson(rawLogin)).toEqual({
      installed: true,
      state: 'needs_login',
      authUrl: 'https://login.tailscale.com/a/0123456789abcdef',
    });

    const rawMachine = JSON.stringify({
      BackendState: 'NeedsMachineAuth',
      AuthURL: 'https://evil.example.com/phish',
    });
    expect(parseTailscaleStatusJson(rawMachine)).toEqual({
      installed: true,
      state: 'needs_login',
    });
  });

  it('parses Starting and unknown states', () => {
    expect(parseTailscaleStatusJson(JSON.stringify({ BackendState: 'Starting' }))).toEqual({
      installed: true,
      state: 'starting',
    });
    expect(parseTailscaleStatusJson(JSON.stringify({ BackendState: 'NoState' }))).toEqual({
      installed: true,
      state: 'unknown',
    });
  });

  it('returns null for empty or invalid JSON', () => {
    expect(parseTailscaleStatusJson('')).toBeNull();
    expect(parseTailscaleStatusJson('not json at all')).toBeNull();
  });
});

describe('Tailscale auth URL validation and extraction', () => {
  it('allows https://login.tailscale.com and https://*.tailscale.com URLs only', () => {
    expect(isAllowedTailscaleAuthUrl('https://login.tailscale.com/a/abc123')).toBe(true);
    expect(isAllowedTailscaleAuthUrl('https://controlplane.tailscale.com/auth/xyz')).toBe(true);
    expect(isAllowedTailscaleAuthUrl('https://tailscale.com/login')).toBe(true);

    expect(isAllowedTailscaleAuthUrl('http://login.tailscale.com/a/abc123')).toBe(false);
    expect(isAllowedTailscaleAuthUrl('https://evil.com/login.tailscale.com')).toBe(false);
    expect(isAllowedTailscaleAuthUrl('https://faketailscale.com/a/abc')).toBe(false);
    expect(isAllowedTailscaleAuthUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedTailscaleAuthUrl('not-a-url')).toBe(false);
  });

  it('extracts auth URL from CLI output and strips trailing punctuation', () => {
    const stderr = `
To authenticate, visit:

\thttps://login.tailscale.com/a/1234567890abcdef.
`;
    expect(extractTailscaleAuthUrl(stderr)).toBe('https://login.tailscale.com/a/1234567890abcdef');
    expect(extractTailscaleAuthUrl('See https://evil.com/login.tailscale.com/a/1')).toBeUndefined();
    expect(extractTailscaleAuthUrl('Connected successfully.')).toBeUndefined();
  });
});

describe('Tailscale permission error detection', () => {
  it('detects Windows, macOS, and Linux permission errors', () => {
    expect(isTailscalePermissionError('Access is denied.')).toBe(true);
    expect(isTailscalePermissionError('error: permission denied connecting to localapi')).toBe(true);
    expect(isTailscalePermissionError('must be run as root or with sudo')).toBe(true);
    expect(isTailscalePermissionError('run `sudo tailscale set --operator=$USER`')).toBe(true);
    expect(isTailscalePermissionError('spawn EACCES')).toBe(true);
    expect(isTailscalePermissionError('EPERM: operation not permitted')).toBe(true);
    expect(isTailscalePermissionError('requires elevated privileges')).toBe(true);
  });

  it('does not flag unrelated network or timeout errors', () => {
    expect(isTailscalePermissionError('failed to connect to local tailscaled')).toBe(false);
    expect(isTailscalePermissionError('context deadline exceeded')).toBe(false);
    expect(isTailscalePermissionError('')).toBe(false);
  });
});

describe('Tailscale binary resolution', () => {
  it('prefers PATH before platform fallbacks on Windows', () => {
    const existing = new Set([
      'C:\\CustomBin\\tailscale.exe',
      'C:\\Program Files\\Tailscale\\tailscale.exe',
    ]);
    const bin = resolveTailscaleBinary({
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32;C:\\CustomBin' },
      existsSync: (p) => existing.has(p),
    });
    expect(bin).toBe('C:\\CustomBin\\tailscale.exe');
  });

  it('falls back to Program Files and Program Files (x86) on Windows', () => {
    const existing = new Set(['C:\\Program Files (x86)\\Tailscale\\tailscale.exe']);
    const bin = resolveTailscaleBinary({
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32' },
      existsSync: (p) => existing.has(p),
    });
    expect(bin).toBe('C:\\Program Files (x86)\\Tailscale\\tailscale.exe');
  });

  it('falls back to Tailscale.app on macOS', () => {
    const existing = new Set(['/Applications/Tailscale.app/Contents/MacOS/Tailscale']);
    const bin = resolveTailscaleBinary({
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      existsSync: (p) => existing.has(p),
    });
    expect(bin).toBe('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
  });

  it('falls back to /usr/bin/tailscale on Linux and returns null when missing', () => {
    const bin = resolveTailscaleBinary({
      platform: 'linux',
      env: { PATH: '/bin' },
      existsSync: (p) => p === '/usr/bin/tailscale',
    });
    expect(bin).toBe('/usr/bin/tailscale');

    const missing = resolveTailscaleBinary({
      platform: 'linux',
      env: { PATH: '/usr/bin:/bin' },
      existsSync: () => false,
    });
    expect(missing).toBeNull();
  });

  it('resolves Windows Tailscale GUI binary', () => {
    const gui = resolveTailscaleGuiBinary({
      platform: 'win32',
      env: {},
      existsSync: (p) => p === 'C:\\Program Files\\Tailscale\\tailscale-ipn.exe',
    });
    expect(gui).toBe('C:\\Program Files\\Tailscale\\tailscale-ipn.exe');
  });
});

describe('TailscaleService workflows', () => {
  it('returns installed: false gracefully when binary is not found', async () => {
    const service = new TailscaleService({
      resolveOpts: { platform: 'linux', env: { PATH: '' }, existsSync: () => false },
    });
    expect(await service.getStatus()).toEqual({ installed: false, state: 'unknown' });
    expect(await service.connect()).toEqual({ ok: false, error: 'Tailscale is not installed.' });
  });

  it('parses status JSON even when CLI exits non-zero (e.g. stopped)', async () => {
    const execFn = vi.fn<ExecFileFn>().mockResolvedValue({
      stdout: JSON.stringify({ BackendState: 'Stopped', Self: { HostName: 'amrita-win' } }),
      stderr: 'Tailscale is stopped.',
      error: Object.assign(new Error('exit 1'), { code: 1 }),
    });
    const service = new TailscaleService({
      execFn,
      resolveOpts: { platform: 'linux', env: { PATH: '' }, existsSync: (p) => p === '/usr/bin/tailscale' },
    });
    expect(await service.getStatus()).toEqual({
      installed: true,
      state: 'stopped',
      selfName: 'amrita-win',
    });
  });

  it('returns needsLogin and authUrl when `tailscale up` prints a login URL', async () => {
    const execFn = vi
      .fn<ExecFileFn>()
      // pre-status check
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ BackendState: 'Stopped' }),
        stderr: '',
      })
      // tailscale up
      .mockResolvedValueOnce({
        stdout: '',
        stderr: 'To authenticate, visit:\n\thttps://login.tailscale.com/a/feedface1234',
        error: Object.assign(new Error('timeout'), { killed: true }),
      });

    const service = new TailscaleService({
      execFn,
      resolveOpts: { platform: 'linux', env: { PATH: '' }, existsSync: (p) => p === '/usr/bin/tailscale' },
    });

    const res = await service.connect();
    expect(res).toEqual({
      ok: false,
      needsLogin: true,
      authUrl: 'https://login.tailscale.com/a/feedface1234',
    });
  });

  it('detects permissionDenied cleanly without leaking raw stderr', async () => {
    const execFn = vi
      .fn<ExecFileFn>()
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ BackendState: 'Stopped' }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: '',
        stderr: 'Access is denied. raw internal stack trace 0x80070005',
        error: Object.assign(new Error('exit 1'), { code: 1 }),
      });

    const service = new TailscaleService({
      execFn,
      resolveOpts: { platform: 'win32', env: { PATH: '' }, existsSync: (p) => p === 'C:\\Program Files\\Tailscale\\tailscale.exe' },
    });

    const res = await service.connect();
    expect(res.ok).toBe(false);
    expect(res.permissionDenied).toBe(true);
    expect(res.error).not.toContain('0x80070005');
  });

  it('runs down then up on reconnect()', async () => {
    const execFn = vi
      .fn<ExecFileFn>()
      // down
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
      // pre-status in connect()
      .mockResolvedValueOnce({ stdout: JSON.stringify({ BackendState: 'Stopped' }), stderr: '' })
      // up
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
      // post-status in connect()
      .mockResolvedValueOnce({ stdout: JSON.stringify({ BackendState: 'Running' }), stderr: '' });

    const service = new TailscaleService({
      execFn,
      resolveOpts: { platform: 'linux', env: { PATH: '' }, existsSync: (p) => p === '/usr/bin/tailscale' },
    });

    const res = await service.reconnect();
    expect(res.ok).toBe(true);
    expect(res.status?.state).toBe('running');
    expect(execFn.mock.calls.map((c) => c[1])).toEqual([
      ['down'],
      ['status', '--json'],
      ['up'],
      ['status', '--json'],
    ]);
  });
});
