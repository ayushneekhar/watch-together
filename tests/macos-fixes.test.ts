import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildMacSwapScript,
  isNewerVersion,
  resolveRunningMacAppBundle,
  selectMacReleaseAssets,
} from '../electron/mac-updater';
import { buildMpvOpenArgs, locateMacVulkanIcd } from '../electron/mpv';
import { buildTailscaleExecEnv } from '../electron/tailscale';

describe('macOS Tailscale CLI environment fix', () => {
  it('injects TERM and SHLVL on darwin when launched from a GUI .app bundle without them', () => {
    const guiEnv: NodeJS.ProcessEnv = {
      USER: 'ayushneekhar',
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: '/Users/ayushneekhar',
    };
    const next = buildTailscaleExecEnv(guiEnv, 'darwin');
    expect(next.TERM).toBe('dumb');
    expect(next.SHLVL).toBe('1');
    expect(next.USER).toBe('ayushneekhar');
  });

  it('preserves existing TERM/SHLVL on darwin and leaves non-darwin env untouched', () => {
    const shellEnv: NodeJS.ProcessEnv = { TERM: 'xterm-256color', SHLVL: '2' };
    expect(buildTailscaleExecEnv(shellEnv, 'darwin')).toEqual({
      TERM: 'xterm-256color',
      SHLVL: '2',
    });

    const winEnv: NodeJS.ProcessEnv = { PATH: 'C:\\Windows\\System32' };
    expect(buildTailscaleExecEnv(winEnv, 'win32')).toBe(winEnv);
  });
});

describe('macOS MoltenVK ICD lookup & Vulkan GPU backend flags', () => {
  it('prefers the bundled MoltenVK ICD inside mpv.app over Homebrew', () => {
    const bundledIcd = path.resolve(
      '/Applications/Watch Together.app/Contents/Resources/mpv/mpv.app/Contents/Resources/vulkan/MoltenVK_icd.json',
    );
    const found = locateMacVulkanIcd(
      '/Applications/Watch Together.app/Contents/Resources',
      '/Applications/Watch Together.app/Contents/Resources/mpv/mpv.app/Contents/MacOS/mpv',
      (p) => path.resolve(p) === bundledIcd,
    );
    expect(found).toBe(bundledIcd);
  });

  it('enables Vulkan/gpu-next and dark titlebar on darwin when MoltenVK ICD is present', () => {
    const withIcd = buildMpvOpenArgs(
      {
        itemId: 'ep-1',
        title: 'Episode 1',
        source: '/tmp/ep1.mkv',
        sourceMode: 'local',
      },
      {
        ipcPath: '/tmp/wt.sock',
        platform: 'darwin',
        macVulkanIcd: '/Applications/Watch Together.app/Contents/Resources/mpv/mpv.app/Contents/Resources/vulkan/MoltenVK_icd.json',
      },
    ).args;

    expect(withIcd).toContain('--macos-title-bar-appearance=darkAqua');
    expect(withIcd).toContain('--vo=gpu-next,gpu');
    expect(withIcd).toContain('--gpu-api=vulkan');
    expect(withIcd.some((a) => a.startsWith('--script-opts-append=osc-layout=bottombar'))).toBe(true);

    const withoutIcd = buildMpvOpenArgs(
      {
        itemId: 'ep-1',
        title: 'Episode 1',
        source: '/tmp/ep1.mkv',
        sourceMode: 'local',
      },
      {
        ipcPath: '/tmp/wt.sock',
        platform: 'darwin',
        macVulkanIcd: null,
      },
    ).args;

    expect(withoutIcd).toContain('--macos-title-bar-appearance=darkAqua');
    expect(withoutIcd).not.toContain('--gpu-api=vulkan');
  });
});

describe('macOS in-app auto-updater helpers', () => {
  const releaseAssets = [
    { name: 'Watch-Together-0.3.8-arm64-mac.zip', browser_download_url: 'https://example/arm64.zip' },
    { name: 'Watch-Together-0.3.8-arm64.dmg', browser_download_url: 'https://example/arm64.dmg' },
    { name: 'Watch-Together-0.3.8-mac.zip', browser_download_url: 'https://example/x64.zip' },
    { name: 'Watch-Together-0.3.8-x64.dmg', browser_download_url: 'https://example/x64.dmg' },
    { name: 'Watch-Together-Setup-0.3.8.exe', browser_download_url: 'https://example/setup.exe' },
  ];

  it('selects matching zip and dmg assets for arm64 and x64', () => {
    expect(selectMacReleaseAssets(releaseAssets, 'arm64')).toEqual({
      zipAsset: releaseAssets[0],
      dmgAsset: releaseAssets[1],
    });
    expect(selectMacReleaseAssets(releaseAssets, 'x64')).toEqual({
      zipAsset: releaseAssets[2],
      dmgAsset: releaseAssets[3],
    });
  });

  it('resolves writable .app bundle paths and rejects mounted DMGs / App Translocation', () => {
    expect(
      resolveRunningMacAppBundle('/Applications/Watch Together.app/Contents/MacOS/Watch Together'),
    ).toBe('/Applications/Watch Together.app');
    expect(
      resolveRunningMacAppBundle('/Volumes/Watch Together 0.3.8/Watch Together.app/Contents/MacOS/Watch Together'),
    ).toBeNull();
    expect(
      resolveRunningMacAppBundle('/private/var/folders/xx/AppTranslocation/abc/d/Watch Together.app/Contents/MacOS/Watch Together'),
    ).toBeNull();
    expect(resolveRunningMacAppBundle('/usr/local/bin/electron')).toBeNull();
  });

  it('compares semver versions accurately and builds an atomic rollback swap script', () => {
    expect(isNewerVersion('0.3.9', '0.3.8')).toBe(true);
    expect(isNewerVersion('v0.3.8', '0.3.8')).toBe(false);
    expect(isNewerVersion('0.3.7', '0.3.8')).toBe(false);

    const script = buildMacSwapScript({
      pid: 12345,
      targetAppPath: '/Applications/Watch Together.app',
      stagedAppPath: '/Users/ayush/Library/Application Support/watch-together/pending-mac-update/extracted/Watch Together.app',
      cleanupDir: '/Users/ayush/Library/Application Support/watch-together/pending-mac-update',
    });
    expect(script).toContain('PID=12345');
    expect(script).toContain("TARGET='/Applications/Watch Together.app'");
    expect(script).toContain('xattr -dr com.apple.quarantine "$STAGED"');
    expect(script).toContain('mv "$BACKUP" "$TARGET"');
    expect(script).toContain('open -n "$TARGET"');
  });
});
