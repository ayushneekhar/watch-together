import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronRight,
  FolderOpen,
  FolderSearch,
  HardDrive,
  Info,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  Trash2,
  Unlink2,
  Users,
  X,
} from 'lucide-react';
import { estimateQualitySizeBytes, formatBytes } from '../../shared/format';
import { getDownloadProgressView, type DownloadStep } from '../../shared/download-phases';
import { computeWatchedCleanupSummary, isEntryWatched } from '../../shared/smart-downloads';
import type {
  DiskUsageSummary,
  DownloadEntry,
  LocalFileMatchCandidate,
  WatchedCleanupSummary,
} from '../../shared/types';
import { LinkFolderModal } from './LinkFolderModal';

interface DownloadsViewProps {
  downloads: DownloadEntry[];
  subtitle: string;
  watchButtonLabel: string;
  offline?: boolean;
  onPlaySolo: (itemId: string) => Promise<void>;
  onWatchTogether: (itemId: string) => Promise<void>;
  onToast?: (msg: string) => void;
}

/** Compact `1 Encode → 2 Upload → 3 Download` indicator for re-encoded downloads. */
const DownloadSteps: React.FC<{ steps: DownloadStep[] }> = ({ steps }) => (
  <ol className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px]" aria-label="Download steps">
    {steps.map((step, idx) => {
      const circle =
        step.state === 'done'
          ? 'border-[#3DDC97] bg-[#3DDC97] text-black'
          : step.state === 'active'
            ? 'border-[#3DDC97] text-[#3DDC97]'
            : 'border-[#333333] text-[#666666]';
      const text =
        step.state === 'active'
          ? 'font-medium text-[#F5F5F5]'
          : step.state === 'done'
            ? 'text-[#BBBBBB]'
            : step.state === 'skipped'
              ? 'text-[#777777]'
              : 'text-[#666666]';
      return (
        <li
          key={step.key}
          className="flex items-center gap-1.5"
          aria-current={step.state === 'active' ? 'step' : undefined}
        >
          {idx > 0 && <ChevronRight className="h-3 w-3 text-[#444444]" aria-hidden />}
          <span
            className={`flex h-4 w-4 items-center justify-center rounded-full border text-[9px] font-semibold tabular-nums ${circle}`}
          >
            {step.state === 'done' ? <Check className="h-2.5 w-2.5" /> : idx + 1}
          </span>
          <span className={text}>
            {step.label}
            {step.state === 'skipped' ? ' (skipped)' : ''}
          </span>
        </li>
      );
    })}
  </ol>
);

export const DownloadsView: React.FC<DownloadsViewProps> = ({
  downloads,
  subtitle,
  watchButtonLabel,
  offline = false,
  onPlaySolo,
  onWatchTogether,
  onToast,
}) => {
  const [usage, setUsage] = useState<DiskUsageSummary | null>(null);
  const [cleanupSummary, setCleanupSummary] = useState<WatchedCleanupSummary | null>(null);
  const [freeingWatched, setFreeingWatched] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<{
    folderPath: string;
    candidates: LocalFileMatchCandidate[];
  } | null>(null);

  const fallbackCleanup = useMemo(() => computeWatchedCleanupSummary(downloads), [downloads]);
  const effectiveCleanup = cleanupSummary ?? fallbackCleanup;

  const refreshUsage = () => {
    void window.watchTogether.downloads.getDiskUsage().then(setUsage).catch(() => {});
    void window.watchTogether.downloads
      .getWatchedCleanupSummary()
      .then(setCleanupSummary)
      .catch(() => {});
  };

  useEffect(() => {
    refreshUsage();
  }, [downloads]);

  const handleFreeUpWatched = async () => {
    setFreeingWatched(true);
    try {
      const res = await window.watchTogether.downloads.freeUpWatched();
      if (res.deletedCount > 0) {
        onToast?.(
          `Freed ${formatBytes(res.freedBytes)} (${res.deletedCount} watched download${res.deletedCount === 1 ? '' : 's'} removed)`,
        );
      } else {
        onToast?.('No watched downloads to free up');
      }
      refreshUsage();
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : 'Could not free up watched downloads');
    } finally {
      setFreeingWatched(false);
    }
  };

  const handleScanFolder = async () => {
    setScanning(true);
    try {
      const res = await window.watchTogether.downloads.scanFolderForMatches();
      if (res) {
        setScanResult(res);
      }
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : 'Could not scan folder');
    } finally {
      setScanning(false);
    }
  };

  const active = downloads.filter((d) => d.status !== 'completed' && d.status !== 'cancelled');
  const completed = downloads.filter((d) => d.status === 'completed');

  return (
    <div className="space-y-8 pb-10">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#F5F5F5]">Downloads</h1>
          <p className="text-xs text-[#9A9A9A]">{subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {effectiveCleanup.count > 0 && (
            <button
              type="button"
              disabled={freeingWatched}
              onClick={() => void handleFreeUpWatched()}
              title="Delete watched downloads to free up disk space (externally linked files are never deleted)"
              className="flex items-center gap-1.5 rounded-lg border border-[#2E2E2E] bg-[#141414] px-3.5 py-2 text-xs font-medium text-[#F5F5F5] hover:border-[#3DDC97] hover:text-[#3DDC97] disabled:opacity-50"
            >
              {freeingWatched ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#3DDC97]" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 text-[#3DDC97]" />
              )}
              Free up watched ({formatBytes(effectiveCleanup.reclaimableBytes)})
            </button>
          )}

          <button
            type="button"
            disabled={scanning || offline}
            onClick={() => void handleScanFolder()}
            title={offline ? 'Connect to server to match folder files' : undefined}
            className="flex items-center gap-1.5 rounded-lg border border-[#3DDC97]/60 bg-[#0D261B] px-3.5 py-2 text-xs font-medium text-[#3DDC97] hover:bg-[#133526] disabled:opacity-50"
          >
            {scanning ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FolderSearch className="h-3.5 w-3.5" />
            )}
            {scanning ? 'Scanning…' : 'Link Existing Folder'}
          </button>

          {usage && (
            <div className="flex items-center gap-3 rounded-lg border border-[#242424] bg-[#141414] px-3.5 py-2">
              <HardDrive className="h-4 w-4 text-[#3DDC97]" />
              <div className="text-xs">
                <span className="font-medium tabular-nums text-[#F5F5F5]">
                  {formatBytes(usage.usedBytes)}
                </span>
                <span className="text-[#888888]"> · {usage.totalFiles} local files</span>
              </div>
              <button
                type="button"
                onClick={() => void window.watchTogether.downloads.openFolder()}
                className="ml-2 rounded border border-[#2C2C2C] bg-black px-2 py-1 text-[11px] text-[#CCCCCC] hover:border-[#3DDC97]"
              >
                Open Folder
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Active Queue */}
      {active.length > 0 && (
        <section className="space-y-2.5">
          <h2 className="text-sm font-semibold text-[#F5F5F5]">Active Queue</h2>
          {active.map((entry) => {
            const view = getDownloadProgressView(entry);
            const pct = view.percent;
            const sizeEstimate =
              entry.status === 'encoding' && !entry.transcodeQueued
                ? entry.totalBytes > 0
                  ? entry.totalBytes
                  : estimateQualitySizeBytes(entry.quality, entry.runtimeTicks)
                : null;
            const detail = [view.detail, sizeEstimate ? `~${formatBytes(sizeEstimate)}` : null]
              .filter(Boolean)
              .join(' · ');

            return (
              <div
                key={entry.id}
                className="rounded-xl border border-[#242424] bg-[#141414] p-4"
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-[#F5F5F5]">
                        {entry.title}
                      </span>
                      <span className="rounded border border-[#2A2A2A] bg-black px-1.5 py-0.5 text-[10px] uppercase text-[#9A9A9A]">
                        {entry.quality}
                      </span>
                    </div>
                    {entry.subtitle && (
                      <div className="mt-0.5 text-xs text-[#888888]">{entry.subtitle}</div>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {entry.status === 'paused' || entry.status === 'error' ? (
                      <button
                        type="button"
                        onClick={() => void window.watchTogether.downloads.resume(entry.id)}
                        className="flex items-center gap-1 rounded-lg border border-[#3DDC97] bg-[#0D261B] px-2.5 py-1.5 text-xs font-medium text-[#3DDC97]"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        Resume
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void window.watchTogether.downloads.pause(entry.id)}
                        className="flex items-center gap-1 rounded-lg border border-[#2E2E2E] bg-black px-2.5 py-1.5 text-xs text-[#CCCCCC] hover:border-[#3DDC97]"
                      >
                        <Pause className="h-3.5 w-3.5" />
                        Pause
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void window.watchTogether.downloads.cancel(entry.id)}
                      className="rounded-lg border border-[#2E2E2E] bg-black p-1.5 text-[#888888] hover:border-[#6B2A2A] hover:text-[#F28B82]"
                      title="Cancel download"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {view.steps && <DownloadSteps steps={view.steps} />}

                {/* Progress for the current phase */}
                <div className="mt-3">
                  <div className="mb-1.5 flex items-center justify-between gap-3 text-[11px] tabular-nums">
                    <span
                      className={
                        view.tone === 'error'
                          ? 'text-[#F28B82]'
                          : view.tone === 'paused'
                            ? 'text-[#9A9A9A]'
                            : 'font-medium text-[#E5E5E5]'
                      }
                    >
                      {view.label}
                    </span>
                    {detail && <span className="shrink-0 text-[#888888]">{detail}</span>}
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-black">
                    <div
                      className={`h-full transition-all duration-300 ${
                        view.tone === 'error'
                          ? 'bg-[#C94A4A]'
                          : view.tone === 'paused'
                            ? 'bg-[#555555]'
                            : 'bg-[#3DDC97]'
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  {view.note && (
                    <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-[#C9B06B]">
                      <Info className="h-3 w-3 shrink-0" />
                      <span>{view.note}</span>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </section>
      )}

      {/* Completed Local Library */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-[#F5F5F5]">
          Ready to Watch ({completed.length})
        </h2>

        {completed.length === 0 ? (
          <div className="rounded-xl border border-[#242424] bg-[#141414] p-10 text-center">
            <p className="text-sm font-medium text-[#CCCCCC]">No local copies yet</p>
            <p className="mt-1 text-xs text-[#777777]">
              Pick a movie or episode in Library and hit Download so it plays smoothly without
              buffering.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {completed.map((entry) => (
              <div
                key={entry.id}
                className="flex flex-col gap-3 rounded-xl border border-[#242424] bg-[#141414] p-3.5 sm:flex-row sm:items-center"
              >
                <div className="h-16 w-11 shrink-0 overflow-hidden rounded border border-[#242424] bg-black">
                  {entry.posterUrl ? (
                    <img
                      src={entry.posterUrl}
                      alt={entry.title}
                      className="h-full w-full object-cover"
                    />
                  ) : null}
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium text-[#F5F5F5]">
                      {entry.title}
                    </span>
                    {entry.isLinked ? (
                      <span className="rounded border border-[#3DDC97]/40 bg-[#0D261B] px-1.5 py-0.5 text-[10px] font-medium text-[#3DDC97]">
                        Linked
                      </span>
                    ) : (
                      <span className="rounded border border-[#2A2A2A] bg-black px-1.5 py-0.5 text-[10px] uppercase text-[#9A9A9A]">
                        {entry.quality}
                      </span>
                    )}
                    {isEntryWatched(entry) && (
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
                    {entry.subtitles.length > 0 && (
                      <span>· {entry.subtitles.length} external sub(s)</span>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {!offline && (
                    <button
                      type="button"
                      onClick={() => void onWatchTogether(entry.itemId)}
                      className="flex items-center gap-1.5 rounded-lg bg-[#3DDC97] px-3.5 py-2 text-xs font-semibold text-black hover:bg-[#2EC584]"
                    >
                      <Users className="h-3.5 w-3.5" />
                      {watchButtonLabel}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void onPlaySolo(entry.itemId)}
                    className={
                      offline
                        ? 'flex items-center gap-1.5 rounded-lg bg-[#3DDC97] px-3.5 py-2 text-xs font-semibold text-black hover:bg-[#2EC584]'
                        : 'flex items-center gap-1.5 rounded-lg border border-[#2E2E2E] bg-black px-3 py-2 text-xs font-medium text-[#F5F5F5] hover:border-[#3DDC97]'
                    }
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    Play Now
                  </button>
                  <button
                    type="button"
                    onClick={() => void window.watchTogether.downloads.openFolder(entry.id)}
                    className="rounded-lg border border-[#2E2E2E] bg-black p-2 text-[#9A9A9A] hover:border-[#3DDC97] hover:text-[#F5F5F5]"
                    title="Show in folder"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                  </button>
                  {entry.isLinked ? (
                    <button
                      type="button"
                      onClick={() => void window.watchTogether.downloads.unlinkLocal(entry.id)}
                      className="rounded-lg border border-[#2E2E2E] bg-black p-2 text-[#9A9A9A] hover:border-[#6B2A2A] hover:text-[#F28B82]"
                      title="Unlink from Watch Together (keeps your file on disk)"
                    >
                      <Unlink2 className="h-3.5 w-3.5" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void window.watchTogether.downloads.deleteLocal(entry.id)}
                      className="rounded-lg border border-[#2E2E2E] bg-black p-2 text-[#9A9A9A] hover:border-[#6B2A2A] hover:text-[#F28B82]"
                      title="Delete local copy"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {scanResult && (
        <LinkFolderModal
          folderPath={scanResult.folderPath}
          candidates={scanResult.candidates}
          onClose={() => setScanResult(null)}
          onLinked={(count) => onToast?.(`Linked ${count} existing file${count === 1 ? '' : 's'}`)}
        />
      )}
    </div>
  );
};
