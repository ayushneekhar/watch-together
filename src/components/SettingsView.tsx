import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  FolderOpen,
  LogOut,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { formatBytes } from '../../shared/format';
import { formatMpvHudShortcutLegend } from '../../shared/mpv-hud';
import type {
  AppSettings,
  AuthSession,
  QualityProfile,
  TranscoderHealth,
  UpdateState,
} from '../../shared/types';

interface SettingsViewProps {
  session: AuthSession;
  settings: AppSettings;
  updateState: UpdateState;
  autoJoinDescription: string;
  onSettingsChanged: (next: AppSettings) => void;
  onLogout: () => Promise<void>;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  session,
  settings,
  updateState,
  autoJoinDescription,
  onSettingsChanged,
  onLogout,
}) => {
  const [health, setHealth] = useState<{
    jellyfin: boolean;
    seerr: boolean;
    transcoder: TranscoderHealth;
    mpv: { available: boolean; path: string | null };
  } | null>(null);
  const [checkingHealth, setCheckingHealth] = useState(false);

  const checkHealth = async () => {
    setCheckingHealth(true);
    try {
      const h = await window.watchTogether.settings.checkHealth();
      setHealth(h);
    } finally {
      setCheckingHealth(false);
    }
  };

  useEffect(() => {
    void checkHealth();
  }, []);

  const updatePatch = async (patch: Partial<AppSettings>) => {
    const next = await window.watchTogether.settings.update(patch);
    onSettingsChanged(next);
  };

  const pickFolder = async () => {
    const dir = await window.watchTogether.settings.pickDownloadDir();
    if (dir) {
      const next = await window.watchTogether.settings.get();
      onSettingsChanged(next);
    }
  };

  return (
    <div className="max-w-3xl space-y-6 pb-10">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-[#F5F5F5]">Settings</h1>
        <p className="text-xs text-[#9A9A9A]">Downloads, SyncPlay, server status, and updates</p>
      </div>

      {/* Account */}
      <section className="rounded-xl border border-[#242424] bg-[#141414] p-5">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm font-medium text-[#F5F5F5]">Signed in as {session.username}</div>
            <div className="mt-0.5 text-xs text-[#888888]">
              {session.serverName} · {session.serverUrl}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void onLogout()}
            className="flex items-center gap-1.5 rounded-lg border border-[#333333] bg-black px-3 py-1.5 text-xs font-medium text-[#F5F5F5] hover:border-[#6B2A2A] hover:text-[#F28B82]"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out
          </button>
        </div>
      </section>

      {/* Download preferences */}
      <section className="space-y-4 rounded-xl border border-[#242424] bg-[#141414] p-5">
        <h2 className="text-sm font-semibold text-[#F5F5F5]">Downloads &amp; Playback</h2>

        <div>
          <label className="mb-1.5 block text-xs text-[#9A9A9A]">Download Folder</label>
          <div className="flex items-center gap-2">
            <div className="flex-1 truncate rounded-lg border border-[#262626] bg-black px-3 py-2 font-mono text-xs text-[#CCCCCC]">
              {settings.downloadDir}
            </div>
            <button
              type="button"
              onClick={() => void pickFolder()}
              className="flex items-center gap-1.5 rounded-lg border border-[#333333] bg-black px-3 py-2 text-xs font-medium text-[#F5F5F5] hover:border-[#3DDC97]"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              Change
            </button>
          </div>
        </div>

        <div>
          <label className="mb-1.5 block text-xs text-[#9A9A9A]">Default Download Quality</label>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {(['1080p', '720p', '540p', 'original'] as QualityProfile[]).map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => void updatePatch({ defaultQuality: q })}
                className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                  settings.defaultQuality === q
                    ? 'border-[#3DDC97] bg-[#0D261B] text-[#3DDC97]'
                    : 'border-[#242424] bg-black text-[#9A9A9A] hover:text-[#F5F5F5]'
                }`}
              >
                {q === '1080p'
                  ? '1080p Smaller'
                  : q === '720p'
                    ? '720p Compact'
                    : q === '540p'
                      ? '540p Data Saver'
                      : 'Original'}
              </button>
            ))}
          </div>
        </div>

        <label className="flex cursor-pointer items-center justify-between rounded-lg border border-[#242424] bg-black px-3.5 py-3">
          <div>
            <div className="text-xs font-medium text-[#F5F5F5]">Auto-join open Watch Together room</div>
            <div className="text-[11px] text-[#777777]">{autoJoinDescription}</div>
          </div>
          <input
            type="checkbox"
            checked={settings.autoJoinGroup}
            onChange={(e) => void updatePatch({ autoJoinGroup: e.target.checked })}
            className="h-4 w-4 accent-[#3DDC97]"
          />
        </label>

        <label className="flex cursor-pointer items-center justify-between rounded-lg border border-[#242424] bg-black px-3.5 py-3">
          <div>
            <div className="text-xs font-medium text-[#F5F5F5]">
              Auto-stream on fast connections
            </div>
            <div className="text-[11px] text-[#777777]">
              Skip the download prompt and stream directly in mpv when your server connection is fast enough
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.autoStreamOnFastConnection}
            onChange={(e) => void updatePatch({ autoStreamOnFastConnection: e.target.checked })}
            className="h-4 w-4 accent-[#3DDC97]"
          />
        </label>

        <label className="flex cursor-pointer items-center justify-between rounded-lg border border-[#242424] bg-black px-3.5 py-3">
          <div>
            <div className="text-xs font-medium text-[#F5F5F5]">
              Auto-connect Tailscale on launch
            </div>
            <div className="text-[11px] text-[#777777]">
              Automatically connect Tailscale when Watch Together opens if your server uses a Tailscale address
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.autoConnectTailscale}
            onChange={(e) => void updatePatch({ autoConnectTailscale: e.target.checked })}
            className="h-4 w-4 accent-[#3DDC97]"
          />
        </label>

        <div className="rounded-lg border border-[#242424] bg-black px-3.5 py-3">
          <label className="flex cursor-pointer items-center justify-between gap-4">
            <div>
              <div className="text-xs font-medium text-[#F5F5F5]">
                Auto-duck movie while speaking
              </div>
              <div className="text-[11px] text-[#777777]">
                Smoothly lowers mpv movie volume (~33%) while your partner speaks in voice chat and restores it automatically
              </div>
            </div>
            <input
              type="checkbox"
              checked={settings.voiceAutoDuck}
              onChange={(e) => void updatePatch({ voiceAutoDuck: e.target.checked })}
              className="h-4 w-4 shrink-0 accent-[#3DDC97]"
            />
          </label>
          <div className="mt-2 border-t border-[#1C1C1C] pt-2 text-[11px] text-[#777777]">
            <span className="font-medium text-[#A8A8A8]">Fullscreen mpv shortcuts:</span>{' '}
            {formatMpvHudShortcutLegend(window.watchTogether.platform)}
          </div>
        </div>

        {/* Smart Downloads */}
        <div className="rounded-lg border border-[#242424] bg-black px-3.5 py-3">
          <label className="flex cursor-pointer items-center justify-between gap-4">
            <div>
              <div className="text-xs font-medium text-[#F5F5F5]">Smart Downloads</div>
              <div className="text-[11px] text-[#777777]">
                Keep the next {settings.smartDownloadsKeepNext} unwatched episode
                {settings.smartDownloadsKeepNext === 1 ? '' : 's'} downloaded, and{' '}
                {settings.smartDownloadsAutoDeleteDays > 0
                  ? `auto-delete watched downloads after ${settings.smartDownloadsAutoDeleteDays} day${settings.smartDownloadsAutoDeleteDays === 1 ? '' : 's'}`
                  : 'keep watched downloads indefinitely'}
                . Externally linked files are never deleted.
              </div>
            </div>
            <input
              type="checkbox"
              checked={settings.smartDownloadsEnabled}
              onChange={(e) => void updatePatch({ smartDownloadsEnabled: e.target.checked })}
              className="h-4 w-4 shrink-0 accent-[#3DDC97]"
            />
          </label>

          {settings.smartDownloadsEnabled && (
            <div className="mt-3 grid grid-cols-1 gap-3 border-t border-[#1C1C1C] pt-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] text-[#888888]">
                  Keep next unwatched episodes
                </label>
                <div className="flex gap-1.5">
                  {[1, 2, 3, 5].map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => void updatePatch({ smartDownloadsKeepNext: n })}
                      className={`flex-1 rounded-md border px-2 py-1 text-xs font-medium tabular-nums transition-colors ${
                        settings.smartDownloadsKeepNext === n
                          ? 'border-[#3DDC97] bg-[#0D261B] text-[#3DDC97]'
                          : 'border-[#242424] bg-[#141414] text-[#9A9A9A] hover:text-[#F5F5F5]'
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="mb-1 block text-[11px] text-[#888888]">
                  Auto-delete watched after
                </label>
                <div className="flex gap-1.5">
                  {[
                    { days: 1, label: '1d' },
                    { days: 3, label: '3d' },
                    { days: 7, label: '7d' },
                    { days: 0, label: 'Off' },
                  ].map((opt) => (
                    <button
                      key={opt.days}
                      type="button"
                      onClick={() =>
                        void updatePatch({ smartDownloadsAutoDeleteDays: opt.days })
                      }
                      className={`flex-1 rounded-md border px-2 py-1 text-xs font-medium tabular-nums transition-colors ${
                        settings.smartDownloadsAutoDeleteDays === opt.days
                          ? 'border-[#3DDC97] bg-[#0D261B] text-[#3DDC97]'
                          : 'border-[#242424] bg-[#141414] text-[#9A9A9A] hover:text-[#F5F5F5]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Connection health */}
      <section className="space-y-3 rounded-xl border border-[#242424] bg-[#141414] p-5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-[#F5F5F5]">System &amp; Server Health</h2>
          <button
            type="button"
            onClick={() => void checkHealth()}
            className="flex items-center gap-1.5 rounded-lg border border-[#2A2A2A] bg-black px-2.5 py-1 text-xs text-[#CCCCCC] hover:border-[#3DDC97]"
          >
            <RefreshCw className={`h-3 w-3 ${checkingHealth ? 'animate-spin' : ''}`} />
            Recheck
          </button>
        </div>

        {health && (
          <div className="space-y-2 text-xs">
            <StatusRow
              label="Jellyfin"
              detail={settings.jellyfinUrl}
              ok={health.jellyfin}
            />
            <StatusRow
              label="Seerr (Requests)"
              detail={settings.seerrUrl}
              ok={health.seerr}
            />
            <StatusRow
              label="NVENC Transcoder"
              detail={
                health.transcoder.ok
                  ? `${settings.transcoderUrl} · ${health.transcoder.nvenc ? 'NVENC' : 'CPU'} · ${health.transcoder.driveEnabled ? 'Google Drive downloads on' : 'Direct downloads only'} · Cache ${formatBytes(health.transcoder.cacheBytes)} / ${formatBytes(health.transcoder.maxCacheBytes)}`
                  : health.transcoder.error || settings.transcoderUrl
              }
              ok={health.transcoder.ok}
            />
            <StatusRow
              label="mpv Player"
              detail={health.mpv.path || 'Not found (install mpv)'}
              ok={health.mpv.available}
            />
          </div>
        )}
      </section>

      {/* Software Updates */}
      <section className="flex items-center justify-between gap-4 rounded-xl border border-[#242424] bg-[#141414] p-5">
        <div>
          <h2 className="text-sm font-semibold text-[#F5F5F5]">Updates</h2>
          <p className="mt-0.5 text-xs text-[#888888]">
            {updateState.status === 'idle' && 'Check GitHub Releases for new versions.'}
            {updateState.status === 'checking' && 'Checking for updates…'}
            {updateState.status === 'not-available' &&
              (updateState.message || `Up to date (${updateState.version || '0.2.2'})`)}
            {updateState.status === 'available' &&
              (updateState.message || `Update v${updateState.version} found, downloading…`)}
            {updateState.status === 'downloading' && `Downloading update (${updateState.progress ?? 0}%)…`}
            {updateState.status === 'downloaded' && `Update v${updateState.version} ready to install.`}
            {updateState.status === 'error' && (updateState.message || 'Update check failed')}
          </p>
        </div>
        {updateState.status === 'downloaded' ? (
          <button
            type="button"
            onClick={() => void window.watchTogether.updates.installNow()}
            className="shrink-0 rounded-lg bg-[#3DDC97] px-3.5 py-2 text-xs font-semibold text-black hover:bg-[#2EC584]"
          >
            Restart &amp; Update
          </button>
        ) : updateState.status === 'available' && updateState.downloadUrl ? (
          <button
            type="button"
            onClick={() =>
              void window.watchTogether.updates.openDownload(updateState.downloadUrl)
            }
            className="shrink-0 rounded-lg bg-[#3DDC97] px-3.5 py-2 text-xs font-semibold text-black hover:bg-[#2EC584]"
          >
            Download v{updateState.version}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void window.watchTogether.updates.check()}
            className="shrink-0 rounded-lg border border-[#333333] bg-black px-3.5 py-2 text-xs font-medium text-[#F5F5F5] hover:border-[#3DDC97]"
          >
            Check for Updates
          </button>
        )}
      </section>
    </div>
  );
};

const StatusRow: React.FC<{ label: string; detail: string; ok: boolean }> = ({
  label,
  detail,
  ok,
}) => (
  <div className="flex items-center justify-between gap-4 rounded-lg border border-[#242424] bg-black px-3 py-2">
    <div className="min-w-0">
      <div className="font-medium text-[#F5F5F5]">{label}</div>
      <div className="truncate font-mono text-[11px] text-[#777777]">{detail}</div>
    </div>
    {ok ? (
      <span className="flex shrink-0 items-center gap-1 text-[#3DDC97]">
        <CheckCircle2 className="h-4 w-4" />
        OK
      </span>
    ) : (
      <span className="flex shrink-0 items-center gap-1 text-[#F28B82]">
        <XCircle className="h-4 w-4" />
        Offline
      </span>
    )}
  </div>
);
