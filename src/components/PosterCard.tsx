import React from 'react';
import { Check, Film, Loader2, Tv } from 'lucide-react';
import type { DownloadEntry, MediaItem } from '../../shared/types';
import { formatDuration } from '../../shared/format';
import { ticksToSeconds } from '../../shared/syncplay-engine';

interface PosterCardProps {
  item: MediaItem;
  download?: DownloadEntry;
  onClick: () => void;
  wide?: boolean;
}

export const PosterCard: React.FC<PosterCardProps> = ({ item, download, onClick, wide }) => {
  const imageUrl = wide ? item.thumbUrl || item.backdropUrl || item.posterUrl : item.posterUrl;
  const isDownloaded = download?.status === 'completed';
  const isActiveDownload =
    download &&
    (download.status === 'downloading' ||
      download.status === 'transcoding' ||
      download.status === 'queued');

  const progressPct =
    item.runtimeTicks && item.playbackPositionTicks && item.runtimeTicks > 0
      ? Math.min(100, Math.round((item.playbackPositionTicks / item.runtimeTicks) * 100))
      : 0;

  const subtitle =
    item.type === 'Episode' && item.seriesName
      ? `${item.seriesName} · S${String(item.parentIndexNumber ?? 1).padStart(2, '0')}E${String(item.indexNumber ?? 1).padStart(2, '0')}`
      : item.productionYear
        ? String(item.productionYear)
        : item.type;

  return (
    <button
      type="button"
      onClick={onClick}
      className={`group flex shrink-0 flex-col text-left outline-none ${wide ? 'w-64' : 'w-40'}`}
    >
      <div
        className={`relative w-full overflow-hidden rounded-lg border border-[#242424] bg-[#141414] transition-colors group-hover:border-[#3DDC97] ${
          wide ? 'aspect-video' : 'aspect-[2/3]'
        }`}
      >
        {imageUrl ? (
          <img
            src={imageUrl}
            alt={item.name}
            loading="lazy"
            className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-[#444444]">
            {item.type === 'Series' ? <Tv className="h-8 w-8" /> : <Film className="h-8 w-8" />}
          </div>
        )}

        {isDownloaded && (
          <div className="absolute right-2 top-2 flex items-center gap-1 rounded bg-black/85 px-1.5 py-0.5 text-[10px] font-medium text-[#3DDC97] border border-[#3DDC97]/40">
            <Check className="h-3 w-3" />
            Local
          </div>
        )}

        {isActiveDownload && (
          <div className="absolute right-2 top-2 flex items-center gap-1 rounded bg-black/85 px-1.5 py-0.5 text-[10px] font-medium text-[#F5F5F5] border border-[#333333]">
            <Loader2 className="h-3 w-3 animate-spin text-[#3DDC97]" />
            {download.status === 'transcoding'
              ? `${Math.round((download.transcodeProgress || 0) * 100)}%`
              : download.totalBytes > 0
                ? `${Math.round((download.downloadedBytes / download.totalBytes) * 100)}%`
                : '…'}
          </div>
        )}

        {progressPct > 0 && (
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-black/80">
            <div className="h-full bg-[#3DDC97]" style={{ width: `${progressPct}%` }} />
          </div>
        )}
      </div>

      <div className="mt-2 px-0.5">
        <div className="truncate text-xs font-medium text-[#F5F5F5] group-hover:text-[#3DDC97]">
          {item.name}
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-[#9A9A9A]">
          <span className="truncate">{subtitle}</span>
          {wide && item.runtimeTicks ? (
            <span className="shrink-0 tabular-nums text-[#666666]">
              {formatDuration(ticksToSeconds(item.runtimeTicks))}
            </span>
          ) : null}
        </div>
      </div>
    </button>
  );
};
