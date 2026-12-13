import React, { useMemo, useState } from 'react';
import {
  Check,
  Clock,
  FolderOpen,
  HardDrive,
  Link2,
  Loader2,
  Play,
  RefreshCw,
  Search,
  WifiOff,
  X,
} from 'lucide-react';
import { formatBytes, formatDuration } from '../../shared/format';
import { isLikelyTailscaleUrl } from '../../shared/offline-mode';
import { isEntryWatched } from '../../shared/smart-downloads';
import { ticksToSeconds } from '../../shared/syncplay-engine';
import type { DownloadEntry } from '../../shared/types';
import {
  TailscaleRecoveryButton,
  type TailscaleControlProps,
} from './TailscaleRecoveryButton';

interface OfflineLibraryViewProps {
  downloads: DownloadEntry[];
  serverUrl: string;
  serverName: string;
  reconnecting: boolean;
  tailscale: TailscaleControlProps;
  onReconnect: () => Promise<void>;
  onPlaySolo: (itemId: string) => Promise<void>;
}

export const OfflineLibraryView: React.FC<OfflineLibraryViewProps> = ({
  downloads,
  serverUrl,
  serverName,
  reconnecting,
  tailscale,
  onReconnect,
  onPlaySolo,
}) => {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'movies' | 'episodes'>('all');

  const completed = useMemo(
    () => downloads.filter((d) => d.status === 'completed'),
    [downloads],
  );

  const dirtyCount = useMemo(
    () => completed.filter((d) => d.resumeDirty).length,
    [completed],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return completed.filter((entry) => {
      if (filter === 'movies' && entry.itemType === 'Episode') return false;
      if (filter === 'episodes' && entry.itemType !== 'Episode') return false;
      if (!q) return true;
      const haystack = `${entry.title} ${entry.subtitle || ''} ${entry.seriesName || ''}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [completed, filter, query]);

  const moviesCount = completed.filter((d) => d.itemType !== 'Episode').length;
  const episodesCount = completed.filter((d) => d.itemType === 'Episode').length;
  const isTailscale = isLikelyTailscaleUrl(serverUrl);

  return (
    <div className="space-y-6 pb-10">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight text-[#F5F5F5]">
              Offline Library
            </h1>
            <span className="inline-flex items-center gap-1 rounded border border-[#333333] bg-[#141414] px-2 py-0.5 text-[10px] font-medium text-[#9A9A9A]">
              <WifiOff className="h-3 w-3" />
              Offline
            </span>
          </div>
          <p className="mt-0.5 text-xs text-[#9A9A9A]">
            Your downloaded and linked local files play smoothly offline
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#666666]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search local files…"
              className="w-full rounded-lg border border-[#242424] bg-[#141414] py-1.5 pl-8 pr-7 text-xs text-[#F5F5F5] placeholder-[#666666] outline-none focus:border-[#3DDC97]"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[#666666] hover:text-[#F5F5F5]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <button
            type="button"
            disabled={reconnecting}
            onClick={() => void onReconnect()}
            className="flex items-center gap-1.5 rounded-lg bg-[#3DDC97] px-3.5 py-1.5 text-xs font-semibold text-black hover:bg-[#2EC584] disabled:opacity-60"
          >
            {reconnecting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {reconnecting ? 'Connecting…' : 'Reconnect'}
          </button>
        </div>
      </div>

      {/* Friendly Connection Notice */}
      <div className="flex flex-col gap-3 rounded-xl border border-[#242424] bg-[#141414] px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-xs leading-relaxed text-[#CCCCCC]">
          <span>
            Can&apos;t reach <span className="font-medium text-[#F5F5F5]">{serverName}</span> right
            now.{' '}
            {isTailscale
              ? 'Make sure Wi-Fi and Tailscale are on, then reconnect.'
              : 'Check your connection and click Reconnect.'}
          </span>
          <span className="text-[#888888]">
            {' '}
            Watch progress saves locally and syncs automatically once back online.
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {isTailscale && (
            <TailscaleRecoveryButton
              {...tailscale}
              compact
              onAfterRecovered={onReconnect}
            />
          )}
          {dirtyCount > 0 && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[#3DDC97]/40 bg-[#0D261B] px-2.5 py-1 text-[11px] font-medium text-[#3DDC97]">
              <Clock className="h-3 w-3" />
              {dirtyCount} update{dirtyCount === 1 ? '' : 's'} queued to sync
            </span>
          )}
        </div>
      </div>

      {/* Filter pills */}
      {completed.length > 0 && (
        <div className="flex items-center gap-2 border-b border-[#1F1F1F] pb-3">
          {(['all', 'movies', 'episodes'] as const).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`rounded-lg border px-3 py-1 text-xs font-medium transition-colors ${
                filter === key
                  ? 'border-[#3DDC97] bg-[#0D261B] text-[#3DDC97]'
                  : 'border-[#242424] bg-[#141414] text-[#9A9A9A] hover:text-[#F5F5F5]'
              }`}
            >
              {key === 'all'
                ? `All (${completed.length})`
                : key === 'movies'
                  ? `Movies (${moviesCount})`
                  : `Episodes (${episodesCount})`}
            </button>
          ))}
        </div>
      )}

      {/* Local Items */}
      {completed.length === 0 ? (
        <div className="rounded-xl border border-[#242424] bg-[#141414] p-10 text-center">
          <HardDrive className="mx-auto h-7 w-7 text-[#555555]" />
          <p className="mt-3 text-sm font-medium text-[#CCCCCC]">No local copies saved yet</p>
          <p className="mt-1 text-xs text-[#777777]">
            Reconnect to browse your Jellyfin library and download movies or episodes for offline
            viewing.
          </p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-xl border border-[#242424] bg-[#141414] p-8 text-center text-xs text-[#888888]">
          No local files match &ldquo;{query}&rdquo;.
        </div>
      ) : (
        <div className="space-y-2.5">
          {filtered.map((entry) => {
            const watched = isEntryWatched(entry);
            const progressPct =
              !watched &&
              entry.runtimeTicks &&
              entry.runtimeTicks > 0 &&
              entry.resumePositionTicks &&
              entry.resumePositionTicks > 0
                ? Math.min(99, Math.round((entry.resumePositionTicks / entry.runtimeTicks) * 100))
                : 0;

            return (
              <div
                key={entry.id}
                className="flex flex-col gap-3 rounded-xl border border-[#242424] bg-[#141414] p-3.5 sm:flex-row sm:items-center"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium text-[#F5F5F5]">
                      {entry.title}
                    </span>
                    {entry.isLinked ? (
                      <span className="inline-flex items-center gap-1 rounded border border-[#3DDC97]/40 bg-[#0D261B] px-1.5 py-0.5 text-[10px] font-medium text-[#3DDC97]">
                        <Link2 className="h-2.5 w-2.5" />
                        Linked
                      </span>
                    ) : (
                      <span className="rounded border border-[#2A2A2A] bg-black px-1.5 py-0.5 text-[10px] uppercase text-[#9A9A9A]">
                        {entry.quality}
                      </span>
                    )}
                    {watched && (
                      <span className="inline-flex items-center gap-1 rounded border border-[#2A2A2A] bg-black px-1.5 py-0.5 text-[10px] text-[#9A9A9A]">
                        <Check className="h-2.5 w-2.5 text-[#3DDC97]" />
                        Watched
                      </span>
                    )}
                    {entry.resumeDirty && (
                      <span className="rounded border border-[#3DDC97]/30 bg-[#0D261B] px-1.5 py-0.5 text-[10px] text-[#3DDC97]">
                        Sync pending
                      </span>
                    )}
                  </div>

                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs tabular-nums text-[#888888]">
                    {entry.subtitle && <span>{entry.subtitle}</span>}
                    <span>{formatBytes(entry.totalBytes)}</span>
                    {entry.runtimeTicks ? (
                      <span>· {formatDuration(ticksToSeconds(entry.runtimeTicks))}</span>
                    ) : null}
                    {progressPct > 0 && (
                      <span className="text-[#3DDC97]">· Resume at {progressPct}%</span>
                    )}
                  </div>

                  {progressPct > 0 && (
                    <div className="mt-2 h-1 w-48 overflow-hidden rounded-full bg-black">
                      <div
                        className="h-full bg-[#3DDC97]"
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void onPlaySolo(entry.itemId)}
                    className="flex items-center gap-1.5 rounded-lg bg-[#3DDC97] px-3.5 py-2 text-xs font-semibold text-black hover:bg-[#2EC584]"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    {progressPct > 0 ? 'Resume' : 'Play'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void window.watchTogether.downloads.openFolder(entry.id)}
                    className="rounded-lg border border-[#2E2E2E] bg-black p-2 text-[#9A9A9A] hover:border-[#3DDC97] hover:text-[#F5F5F5]"
                    title="Show in folder"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
