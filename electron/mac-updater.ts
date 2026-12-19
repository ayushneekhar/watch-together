import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UpdateState } from '../shared/types';

export interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
}

export interface GitHubReleasePayload {
  tag_name?: string;
  html_url?: string;
  assets?: GitHubReleaseAsset[];
}

export function isNewerVersion(latest: string, current: string): boolean {
  const a = latest.replace(/^v/i, '').split('.').map((n) => Number(n) || 0);
  const b = current.replace(/^v/i, '').split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

/**
 * Pick the architecture-matched macOS `.zip` (for in-app replacement) and `.dmg`
 * (fallback download link) from GitHub Release assets.
 */
export function selectMacReleaseAssets(
  assets: GitHubReleaseAsset[],
  arch: string,
): { zipAsset?: GitHubReleaseAsset; dmgAsset?: GitHubReleaseAsset } {
  const isArm = arch === 'arm64';

  const zipAsset = isArm
    ? assets.find((a) => /arm64.*-mac\.zip$/i.test(a.name)) ||
      assets.find((a) => /arm64.*\.zip$/i.test(a.name))
    : assets.find((a) => /x64.*-mac\.zip$/i.test(a.name)) ||
      assets.find((a) => /-mac\.zip$/i.test(a.name) && !/arm64/i.test(a.name));

  const dmgSuffix = isArm ? 'arm64.dmg' : 'x64.dmg';
  const dmgAsset = assets.find((a) => a.name.toLowerCase().endsWith(dmgSuffix));

  return { zipAsset, dmgAsset };
}

/**
 * Resolve the `.app` bundle path from `process.execPath` on macOS, returning `null`
 * if running outside a normal writable app bundle (e.g. mounted DMG `/Volumes/...`
 * or App Translocation `/private/var/folders/...`).
 */
export function resolveRunningMacAppBundle(execPath: string): string | null {
  const match = execPath.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/);
  if (!match) return null;
  const bundlePath = match[1];
  if (
    bundlePath.startsWith('/Volumes/') ||
    bundlePath.includes('/AppTranslocation/')
  ) {
    return null;
  }
  return bundlePath;
}

function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Build a detached POSIX shell script that waits for the running Electron PID to exit,
 * atomically swaps the staged `.app` into place (with rollback on error), clears
 * quarantine attributes, cleans up temp staging files, and relaunches the updated app.
 */
export function buildMacSwapScript(params: {
  pid: number;
  targetAppPath: string;
  stagedAppPath: string;
  cleanupDir: string;
}): string {
  const backupPath = `${params.targetAppPath}.wt-backup-${params.pid}`;
  return [
    '#!/bin/sh',
    'set -u',
    `PID=${Math.max(1, Math.floor(params.pid))}`,
    `TARGET=${shSingleQuote(params.targetAppPath)}`,
    `STAGED=${shSingleQuote(params.stagedAppPath)}`,
    `BACKUP=${shSingleQuote(backupPath)}`,
    `CLEANUP_DIR=${shSingleQuote(params.cleanupDir)}`,
    '',
    '# Wait up to 15s for the app to exit cleanly',
    'i=0',
    'while kill -0 "$PID" 2>/dev/null; do',
    '  i=$((i + 1))',
    '  if [ "$i" -ge 30 ]; then break; fi',
    '  sleep 0.5',
    'done',
    '',
    'if [ ! -d "$STAGED" ]; then',
    '  exit 1',
    'fi',
    '',
    'xattr -dr com.apple.quarantine "$STAGED" 2>/dev/null || true',
    'rm -rf "$BACKUP" 2>/dev/null || true',
    '',
    'if ! mv "$TARGET" "$BACKUP"; then',
    '  exit 1',
    'fi',
    '',
    'if ! mv "$STAGED" "$TARGET"; then',
    '  mv "$BACKUP" "$TARGET" 2>/dev/null || true',
    '  exit 1',
    'fi',
    '',
    'rm -rf "$BACKUP" "$CLEANUP_DIR" 2>/dev/null || true',
    'open -n "$TARGET"',
    'rm -f "$0" 2>/dev/null || true',
    '',
  ].join('\n');
}

function execDittoExtract(zipPath: string, destDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/ditto',
      ['-xk', zipPath, destDir],
      { timeout: 120_000 },
      (err) => {
        if (err) reject(err);
        else resolve();
      },
    );
  });
}

function findExtractedAppBundle(extractDir: string): string | null {
  try {
    const entries = fs.readdirSync(extractDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.endsWith('.app')) {
        const candidate = path.join(extractDir, entry.name);
        if (fs.existsSync(path.join(candidate, 'Contents', 'Info.plist'))) {
          return candidate;
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export class MacAutoUpdater {
  private checking = false;
  private stagedUpdate: {
    version: string;
    stagedAppPath: string;
    cleanupDir: string;
  } | null = null;

  hasStagedUpdate(): boolean {
    return Boolean(this.stagedUpdate && fs.existsSync(this.stagedUpdate.stagedAppPath));
  }

  async checkAndDownload(opts: {
    currentVersion: string;
    arch: string;
    execPath: string;
    userDataDir: string;
    onStateChange: (state: UpdateState) => void;
  }): Promise<UpdateState> {
    if (this.checking) {
      return { status: 'checking' };
    }
    this.checking = true;
    const emit = (state: UpdateState): UpdateState => {
      opts.onStateChange(state);
      return state;
    };

    try {
      emit({ status: 'checking' });

      const res = await fetch(
        'https://api.github.com/repos/ayushneekhar/watch-together/releases/latest',
        {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Watch-Together' },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) {
        throw new Error(`GitHub API HTTP ${res.status}`);
      }
      const rel = (await res.json()) as GitHubReleasePayload;
      const latestVer = (rel.tag_name || '').replace(/^v/i, '');
      if (!latestVer || !isNewerVersion(latestVer, opts.currentVersion)) {
        return emit({
          status: 'not-available',
          version: opts.currentVersion,
          message: `Up to date (v${opts.currentVersion})`,
        });
      }

      if (
        this.stagedUpdate &&
        this.stagedUpdate.version === latestVer &&
        fs.existsSync(this.stagedUpdate.stagedAppPath)
      ) {
        return emit({
          status: 'downloaded',
          version: latestVer,
          progress: 100,
        });
      }

      const { zipAsset, dmgAsset } = selectMacReleaseAssets(rel.assets || [], opts.arch);
      const fallbackUrl = dmgAsset?.browser_download_url || rel.html_url;

      const targetApp = resolveRunningMacAppBundle(opts.execPath);
      let canReplaceInPlace = false;
      if (targetApp && zipAsset) {
        try {
          fs.accessSync(path.dirname(targetApp), fs.constants.W_OK);
          canReplaceInPlace = true;
        } catch {
          canReplaceInPlace = false;
        }
      }

      if (!canReplaceInPlace || !zipAsset) {
        return emit({
          status: 'available',
          version: latestVer,
          downloadUrl: fallbackUrl,
          message: targetApp
            ? `Update v${latestVer} is available — download the new .dmg to update.`
            : `Update v${latestVer} is available — move Watch Together to Applications or download the .dmg.`,
        });
      }

      emit({ status: 'downloading', version: latestVer, progress: 0 });

      const stageRoot = path.join(opts.userDataDir, 'pending-mac-update');
      fs.rmSync(stageRoot, { recursive: true, force: true });
      fs.mkdirSync(stageRoot, { recursive: true });

      const zipPath = path.join(stageRoot, `update-${latestVer}.zip`);
      const extractDir = path.join(stageRoot, 'extracted');
      fs.mkdirSync(extractDir, { recursive: true });

      const dlRes = await fetch(zipAsset.browser_download_url, {
        headers: { 'User-Agent': 'Watch-Together' },
        redirect: 'follow',
        signal: AbortSignal.timeout(180_000),
      });
      if (!dlRes.ok || !dlRes.body) {
        throw new Error(`Download failed (HTTP ${dlRes.status})`);
      }

      const totalBytes = Number(dlRes.headers.get('content-length') || 0);
      const writer = fs.createWriteStream(zipPath);
      const reader = dlRes.body.getReader();
      let received = 0;
      let lastPct = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            const ok = writer.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
            if (!ok) {
              await new Promise<void>((resolve) => writer.once('drain', resolve));
            }
            received += value.byteLength;
            if (totalBytes > 0) {
              const pct = Math.min(99, Math.floor((received / totalBytes) * 100));
              if (pct >= lastPct + 2) {
                lastPct = pct;
                emit({ status: 'downloading', version: latestVer, progress: pct });
              }
            }
          }
        }
      } finally {
        reader.releaseLock();
        await new Promise<void>((resolve, reject) => {
          writer.end((err?: Error | null) => (err ? reject(err) : resolve()));
        });
      }

      emit({ status: 'downloading', version: latestVer, progress: 99 });
      await execDittoExtract(zipPath, extractDir);
      fs.rmSync(zipPath, { force: true });

      const stagedAppPath = findExtractedAppBundle(extractDir);
      if (!stagedAppPath) {
        throw new Error('Extracted update archive did not contain an app bundle');
      }

      this.stagedUpdate = {
        version: latestVer,
        stagedAppPath,
        cleanupDir: stageRoot,
      };

      return emit({
        status: 'downloaded',
        version: latestVer,
        progress: 100,
      });
    } catch (err) {
      return emit({
        status: 'error',
        message: err instanceof Error ? err.message : 'Update check failed',
      });
    } finally {
      this.checking = false;
    }
  }

  installAndRestart(opts: {
    pid: number;
    execPath: string;
    quit: () => void;
  }): boolean {
    if (!this.stagedUpdate || !fs.existsSync(this.stagedUpdate.stagedAppPath)) {
      return false;
    }
    const targetAppPath = resolveRunningMacAppBundle(opts.execPath);
    if (!targetAppPath) {
      return false;
    }

    const scriptContent = buildMacSwapScript({
      pid: opts.pid,
      targetAppPath,
      stagedAppPath: this.stagedUpdate.stagedAppPath,
      cleanupDir: this.stagedUpdate.cleanupDir,
    });
    const scriptPath = path.join(os.tmpdir(), `wt-mac-update-${opts.pid}-${Date.now()}.sh`);
    fs.writeFileSync(scriptPath, scriptContent, { mode: 0o700 });

    const child = spawn('/bin/sh', [scriptPath], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    opts.quit();
    return true;
  }
}
