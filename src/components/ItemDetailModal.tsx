import React, { useEffect, useState } from 'react';
import {
  Check,
  Download,
  Film,
  Link2,
  Loader2,
  Play,
  Users,
  X,
} from 'lucide-react';
import { estimateQualitySizeBytes, formatBytes, formatDuration } from '../../shared/format';
import { ticksToSeconds } from '../../shared/syncplay-engine';
import type { DownloadEntry, MediaItem, QualityProfile } from '../../shared/types';

interface ItemDetailModalProps {
  item: MediaItem;
  downloads: DownloadEntry[];
  defaultQuality: QualityProfile;
  watchButtonLabel: string;
  onClose: () => void;
  onStartDownload: (itemId: string, quality: QualityProfile) => Promise<void>;
  onLinkFile: (itemId: string) => Promise<void>;
  onPlaySolo: (itemId: string, allowStreamFallback?: boolean) => Promise<void>;
  onWatchTogether: (itemId: string) => Promise<void>;
}

const QUALITY_OPTIONS: Array<{ value: QualityProfile; label: string; hint: string }> = [
  { value: '1080p', label: '1080p Smaller', hint: '~4–6 Mbps · fast on hostel Wi-Fi' },
  { value: '720p', label: '720p Compact', hint: '~2–3 Mbps · smallest file' },
  { value: 'original', label: 'Original', hint: 'Full Jellyfin source file' },
];

export const ItemDetailModal: React.FC<ItemDetailModalProps> = ({
  item,
  downloads,
  defaultQuality,
  watchButtonLabel,
  onClose,
  onStartDownload,
  onLinkFile,
  onPlaySolo,
  onWatchTogether,
}) => {
  const [detail, setDetail] = useState<MediaItem>(item);
  const [quality, setQuality] = useState<QualityProfile>(defaultQuality);
  const [seasons, setSeasons] = useState<MediaItem[]>([]);
  const [selectedSeasonId, setSelectedSeasonId] = useState<string>('');
  const [episodes, setEpisodes] = useState<MediaItem[]>([]);
  const [loadingEpisodes, setLoadingEpisodes] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void window.watchTogether.library
      .getItem(item.id)
      .then((full) => {
        if (active) setDetail(full);
      })
      .catch(() => {});

    if (item.type === 'Series') {
      void window.watchTogether.library
        .getSeasons(item.id)
        .then((list) => {
          if (!active) return;
          setSeasons(list);
          if (list[0]) setSelectedSeasonId(list[0].id);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [item.id, item.type]);

  useEffect(() => {
    if (item.type !== 'Series' || !selectedSeasonId) return;
    let active = true;
    setLoadingEpisodes(true);
    void window.watchTogether.library
      .getEpisodes(item.id, selectedSeasonId)
      .then((eps) => {
        if (active) setEpisodes(eps);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingEpisodes(false);
      });
    return () => {
      active = false;
    };
  }, [item.id, item.type, selectedSeasonId]);

  const getDownloadForItem = (id: string) =>
    downloads.find((d) => d.itemId === id && d.status === 'completed') ||
    downloads.find((d) => d.itemId === id && d.status !== 'cancelled');

  const currentDownload = getDownloadForItem(detail.id);
  const isPlayable = detail.type !== 'Series' && detail.type !== 'Season';

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
      onClick={onClose}
    >
      <div
        className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-[#262626] bg-[#141414]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top bar */}
        <div className="flex items-center justify-between border-b border-[#242424] px-6 py-4">
          <div className="min-w-0">
            <h2 className="truncate text-base font-semibold text-[#F5F5F5]">{detail.name}</h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-[#9A9A9A]">
              {detail.seriesName && <span>{detail.seriesName}</span>}
              {detail.productionYear && <span>{detail.productionYear}</span>}
              {detail.officialRating && (
                <span className="rounded border border-[#2E2E2E] px-1.5 py-0.5 text-[10px]">
                  {detail.officialRating}
                </span>
              )}
              {detail.runtimeTicks ? (
                <span className="tabular-nums">
                  {formatDuration(ticksToSeconds(detail.runtimeTicks))}
                </span>
              ) : null}
              {detail.fileSizeBytes ? (
                <span className="tabular-nums text-[#666666]">
                  Source {formatBytes(detail.fileSizeBytes)}
                </span>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[#9A9A9A] hover:bg-[#1E1E1E] hover:text-[#F5F5F5]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          <div className="flex flex-col gap-6 sm:flex-row">
            {/* Poster */}
            <div className="w-40 shrink-0">
              <div className="aspect-[2/3] overflow-hidden rounded-lg border border-[#242424] bg-black">
                {detail.posterUrl ? (
                  <img
                    src={detail.posterUrl}
                    alt={detail.name}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-[#444444]">
                    <Film className="h-10 w-10" />
                  </div>
                )}
              </div>
            </div>

            {/* Info & Actions */}
            <div className="min-w-0 flex-1 space-y-4">
              {detail.overview && (
                <p className="text-sm leading-relaxed text-[#CCCCCC]">{detail.overview}</p>
              )}

              {detail.genres && detail.genres.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {detail.genres.map((g) => (
                    <span
                      key={g}
                      className="rounded border border-[#242424] bg-black px-2 py-0.5 text-[11px] text-[#9A9A9A]"
                    >
                      {g}
                    </span>
                  ))}
                </div>
              )}

              {/* Quality selector */}
              <div className="rounded-lg border border-[#242424] bg-black p-3">
                <div className="mb-2 text-[11px] font-medium uppercase tracking-wider text-[#888888]">
                  Download Quality
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {QUALITY_OPTIONS.map((opt) => {
                    const selected = quality === opt.value;
                    const estBytes = estimateQualitySizeBytes(
                      opt.value,
                      detail.runtimeTicks,
                      detail.fileSizeBytes,
                    );
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setQuality(opt.value)}
                        className={`rounded-lg border px-3 py-2 text-left transition-colors ${
                          selected
                            ? 'border-[#3DDC97] bg-[#0D261B] text-[#F5F5F5]'
                            : 'border-[#242424] bg-[#141414] text-[#9A9A9A] hover:border-[#3A3A3A]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium">{opt.label}</span>
                          {estBytes ? (
                            <span className="text-[11px] font-medium tabular-nums text-[#3DDC97]">
                              {opt.value === 'original' ? '' : '~'}
                              {formatBytes(estBytes)}
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-0.5 text-[10px] text-[#888888]">{opt.hint}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Action buttons for playable items (Movie / Episode) */}
              {isPlayable && (
                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      runAction('sync', async () => {
                        await onWatchTogether(detail.id);
                        onClose();
                      })
                    }
                    className="flex items-center gap-2 rounded-lg bg-[#3DDC97] px-4 py-2.5 text-sm font-semibold text-black hover:bg-[#2EC584] disabled:opacity-50"
                  >
                    {busyAction === 'sync' ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Users className="h-4 w-4" />
                    )}
                    {watchButtonLabel}
                  </button>

                  {currentDownload?.status === 'completed' ? (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() =>
                        runAction('solo', async () => {
                          await onPlaySolo(detail.id, false);
                          onClose();
                        })
                      }
                      className="flex items-center gap-2 rounded-lg border border-[#333333] bg-[#1C1C1C] px-4 py-2.5 text-sm font-medium text-[#F5F5F5] hover:border-[#3DDC97]"
                    >
                      <Play className="h-4 w-4 fill-current" />
                      Play Local ({formatBytes(currentDownload.totalBytes)})
                    </button>
                  ) : currentDownload &&
                    (currentDownload.status === 'downloading' ||
                      currentDownload.status === 'transcoding' ||
                      currentDownload.status === 'queued') ? (
                    <div className="flex items-center gap-2 rounded-lg border border-[#2A2A2A] bg-black px-3.5 py-2 text-xs text-[#CCCCCC]">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[#3DDC97]" />
                      {currentDownload.status === 'transcoding'
                        ? `Preparing ${currentDownload.quality} (${Math.round((currentDownload.transcodeProgress || 0) * 100)}%)`
                        : currentDownload.totalBytes > 0
                          ? `Downloading ${Math.round((currentDownload.downloadedBytes / currentDownload.totalBytes) * 100)}%`
                          : 'Queued…'}
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() =>
                          runAction('download', async () => {
                            await onStartDownload(detail.id, quality);
                          })
                        }
                        className="flex items-center gap-2 rounded-lg border border-[#333333] bg-[#1C1C1C] px-4 py-2.5 text-sm font-medium text-[#F5F5F5] hover:border-[#3DDC97]"
                      >
                        {busyAction === 'download' ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Download className="h-4 w-4" />
                        )}
                        {(() => {
                          const est = estimateQualitySizeBytes(
                            quality,
                            detail.runtimeTicks,
                            detail.fileSizeBytes,
                          );
                          return est
                            ? `Download (${quality} · ${quality === 'original' ? '' : '~'}${formatBytes(est)})`
                            : `Download (${quality})`;
                        })()}
                      </button>

                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() =>
                          runAction('link', async () => {
                            await onLinkFile(detail.id);
                          })
                        }
                        className="flex items-center gap-2 rounded-lg border border-[#2C2C2C] bg-black px-3.5 py-2.5 text-xs font-medium text-[#CCCCCC] hover:border-[#3DDC97] hover:text-[#F5F5F5]"
                        title="Already downloaded this movie? Link your existing file instead of downloading again."
                      >
                        {busyAction === 'link' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Link2 className="h-3.5 w-3.5 text-[#3DDC97]" />
                        )}
                        I Already Have This File
                      </button>
                    </>
                  )}
                </div>
              )}

              {error && (
                <div className="rounded-lg border border-[#4D1F1F] bg-[#1F0D0D] px-3 py-2 text-xs text-[#F28B82]">
                  {error}
                </div>
              )}
            </div>
          </div>

          {/* Series Seasons & Episodes */}
          {detail.type === 'Series' && (
            <div className="mt-6 border-t border-[#242424] pt-5">
              <div className="mb-4 flex flex-wrap items-center gap-2">
                {seasons.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setSelectedSeasonId(s.id)}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                      selectedSeasonId === s.id
                        ? 'border-[#3DDC97] bg-[#0D261B] text-[#3DDC97]'
                        : 'border-[#242424] bg-black text-[#9A9A9A] hover:text-[#F5F5F5]'
                    }`}
                  >
                    {s.name}
                  </button>
                ))}
              </div>

              {loadingEpisodes ? (
                <div className="flex items-center gap-2 py-8 text-xs text-[#9A9A9A]">
                  <Loader2 className="h-4 w-4 animate-spin text-[#3DDC97]" />
                  Loading episodes…
                </div>
              ) : (
                <div className="space-y-2">
                  {episodes.map((ep) => {
                    const epDl = getDownloadForItem(ep.id);
                    const epDone = epDl?.status === 'completed';
                    const epBusy =
                      epDl &&
                      (epDl.status === 'queued' ||
                        epDl.status === 'transcoding' ||
                        epDl.status === 'downloading');

                    return (
                      <div
                        key={ep.id}
                        className="flex flex-col gap-3 rounded-lg border border-[#242424] bg-black p-3 sm:flex-row sm:items-center"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="shrink-0 font-mono text-xs text-[#3DDC97]">
                              E{String(ep.indexNumber ?? 0).padStart(2, '0')}
                            </span>
                            <span className="truncate text-sm font-medium text-[#F5F5F5]">
                              {ep.name}
                            </span>
                            {epDone && (
                              <span className="flex shrink-0 items-center gap-1 rounded bg-[#0D261B] px-1.5 py-0.5 text-[10px] font-medium text-[#3DDC97]">
                                <Check className="h-3 w-3" />
                                Local
                              </span>
                            )}
                          </div>
                          {ep.overview && (
                            <p className="mt-1 line-clamp-2 text-xs text-[#888888]">{ep.overview}</p>
                          )}
                          <div className="mt-1 flex items-center gap-3 text-[11px] tabular-nums text-[#666666]">
                            {ep.runtimeTicks ? (
                              <span>{formatDuration(ticksToSeconds(ep.runtimeTicks))}</span>
                            ) : null}
                            {ep.fileSizeBytes ? (
                              <span>Source {formatBytes(ep.fileSizeBytes)}</span>
                            ) : null}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          {epDone ? (
                            <button
                              type="button"
                              onClick={() =>
                                runAction(`solo-${ep.id}`, async () => {
                                  await onPlaySolo(ep.id, false);
                                  onClose();
                                })
                              }
                              className="rounded-lg border border-[#2E2E2E] bg-[#141414] px-3 py-1.5 text-xs font-medium text-[#F5F5F5] hover:border-[#3DDC97]"
                            >
                              Play Local
                            </button>
                          ) : epBusy ? (
                            <span className="flex items-center gap-1.5 rounded-lg border border-[#242424] px-3 py-1.5 text-xs text-[#9A9A9A]">
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#3DDC97]" />
                              {epDl.status === 'transcoding'
                                ? `${Math.round((epDl.transcodeProgress || 0) * 100)}%`
                                : epDl.totalBytes > 0
                                  ? `${Math.round((epDl.downloadedBytes / epDl.totalBytes) * 100)}%`
                                  : 'Queued'}
                            </span>
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() =>
                                  runAction(`dl-${ep.id}`, async () => {
                                    await onStartDownload(ep.id, quality);
                                  })
                                }
                                className="flex items-center gap-1.5 rounded-lg border border-[#2E2E2E] bg-[#141414] px-3 py-1.5 text-xs font-medium text-[#F5F5F5] hover:border-[#3DDC97]"
                              >
                                <Download className="h-3.5 w-3.5" />
                                Download
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  runAction(`link-${ep.id}`, async () => {
                                    await onLinkFile(ep.id);
                                  })
                                }
                                className="flex items-center gap-1 rounded-lg border border-[#262626] bg-black px-2.5 py-1.5 text-xs text-[#CCCCCC] hover:border-[#3DDC97] hover:text-[#F5F5F5]"
                                title="Link existing local file for this episode"
                              >
                                <Link2 className="h-3.5 w-3.5 text-[#3DDC97]" />
                                Link
                              </button>
                            </>
                          )}

                          <button
                            type="button"
                            onClick={() =>
                              runAction(`sync-${ep.id}`, async () => {
                                await onWatchTogether(ep.id);
                                onClose();
                              })
                            }
                            className="flex items-center gap-1.5 rounded-lg bg-[#3DDC97] px-3 py-1.5 text-xs font-semibold text-black hover:bg-[#2EC584]"
                          >
                            <Users className="h-3.5 w-3.5" />
                            Watch Together
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
