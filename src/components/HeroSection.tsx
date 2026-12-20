import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Info, Play, Star } from 'lucide-react';
import { heroBackdropUrl, isInProgress } from '../../shared/home-hero';
import { TICKS_PER_SECOND, type MediaItem } from '../../shared/types';

const AUTO_ADVANCE_MS = 9000;

interface HeroSectionProps {
  items: MediaItem[];
  /** False while the Library tab is hidden; pauses auto-advance. */
  active: boolean;
  /** Ids of Continue Watching items, used for the eyebrow label. */
  resumeIds: Set<string>;
  onOpen: (item: MediaItem) => void;
}

function formatMinutes(ticks: number | undefined): string | null {
  if (!ticks || ticks <= 0) return null;
  const minutes = Math.round(ticks / TICKS_PER_SECOND / 60);
  if (minutes <= 0) return null;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function episodeLabel(item: MediaItem): string | null {
  if (item.type !== 'Episode') return null;
  const s = item.parentIndexNumber != null ? `S${item.parentIndexNumber}` : '';
  const e = item.indexNumber != null ? `E${item.indexNumber}` : '';
  const code = [s, e].filter(Boolean).join(' · ');
  return [code, item.name].filter(Boolean).join('  ');
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

export const HeroSection: React.FC<HeroSectionProps> = ({ items, active, resumeIds, onOpen }) => {
  const [activeId, setActiveId] = useState<string | null>(null);
  const [hovered, setHovered] = useState(false);

  const foundIndex = activeId ? items.findIndex((i) => i.id === activeId) : -1;
  const index = foundIndex >= 0 ? foundIndex : 0;
  const item = items[index];
  const count = items.length;

  const go = (delta: number) => {
    if (count === 0) return;
    setActiveId(items[(index + delta + count) % count].id);
  };

  useEffect(() => {
    if (!active || hovered || count < 2 || prefersReducedMotion()) return;
    const timer = setTimeout(() => {
      setActiveId(items[(index + 1) % count].id);
    }, AUTO_ADVANCE_MS);
    return () => clearTimeout(timer);
  }, [active, hovered, count, index, items]);

  if (!item) return null;

  const resuming = isInProgress(item);
  const title = item.type === 'Episode' && item.seriesName ? item.seriesName : item.name;
  const subline = episodeLabel(item);
  const runtime = formatMinutes(item.runtimeTicks);
  const remaining =
    resuming && item.runtimeTicks
      ? formatMinutes(item.runtimeTicks - (item.playbackPositionTicks ?? 0))
      : null;
  const progressPct =
    resuming && item.runtimeTicks
      ? Math.min(100, Math.max(0, ((item.playbackPositionTicks ?? 0) / item.runtimeTicks) * 100))
      : 0;
  const eyebrow = resumeIds.has(item.id)
    ? 'Continue Watching'
    : item.type === 'Series'
      ? 'TV Show'
      : item.type === 'Episode'
        ? 'New Episode'
        : 'Movie';

  const pills: React.ReactNode[] = [];
  if (item.productionYear) pills.push(String(item.productionYear));
  if (runtime && item.type !== 'Series') pills.push(runtime);
  if (item.officialRating) pills.push(item.officialRating);
  if (item.communityRating) {
    pills.push(
      <span key="rating" className="inline-flex items-center gap-1">
        <Star className="h-2.5 w-2.5 fill-current text-[#3DDC97]" />
        {item.communityRating.toFixed(1)}
      </span>,
    );
  }
  for (const g of (item.genres ?? []).slice(0, 3)) pills.push(g);

  return (
    <section
      className="relative h-[clamp(240px,40vh,380px)] overflow-hidden rounded-xl border border-[#1F1F1F] bg-[#0A0A0A]"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      aria-roledescription="carousel"
      aria-label="Featured"
    >
      {/* Backdrops, cross-faded */}
      {items.map((it, i) => (
        <img
          key={it.id}
          src={heroBackdropUrl(it.backdropUrl!)}
          alt=""
          aria-hidden
          draggable={false}
          loading={i === index ? 'eager' : 'lazy'}
          className={`absolute inset-0 h-full w-full object-cover object-[center_30%] transition-opacity duration-700 ease-out ${
            i === index ? 'opacity-100' : 'opacity-0'
          }`}
        />
      ))}

      {/* Readability scrims: left for the text column, bottom to blend into the page */}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-black/90 via-black/55 to-transparent" />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-2/3 bg-gradient-to-t from-[#0A0A0A] via-[#0A0A0A]/60 to-transparent" />

      <div className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-6 p-6 sm:p-7">
        <div key={item.id} className="min-w-0 max-w-xl">
          <div className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#3DDC97]">
            {eyebrow}
          </div>
          <h2 className="mt-1.5 truncate text-2xl font-semibold tracking-tight text-[#F5F5F5] sm:text-3xl">
            {title}
          </h2>
          {subline && <div className="mt-0.5 truncate text-xs text-[#BBBBBB]">{subline}</div>}

          {pills.length > 0 && (
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              {pills.map((p, i) => (
                <span
                  key={i}
                  className="rounded border border-white/10 bg-black/40 px-1.5 py-0.5 text-[11px] text-[#CCCCCC]"
                >
                  {p}
                </span>
              ))}
            </div>
          )}

          {item.overview && (
            <p className="mt-2.5 line-clamp-2 text-xs leading-relaxed text-[#A8A8A8]">
              {item.overview}
            </p>
          )}

          <div className="mt-4 flex items-center gap-3">
            <button
              type="button"
              onClick={() => onOpen(item)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#3DDC97] px-3.5 py-1.5 text-xs font-semibold text-black transition-colors hover:bg-[#2EC584]"
            >
              {resuming ? (
                <>
                  <Play className="h-3.5 w-3.5 fill-current" />
                  Resume
                </>
              ) : (
                <>
                  <Info className="h-3.5 w-3.5" />
                  Details &amp; Watch Together
                </>
              )}
            </button>
            {resuming && (
              <div className="flex items-center gap-2 text-[11px] text-[#9A9A9A]">
                <div className="h-1 w-24 overflow-hidden rounded-full bg-white/15">
                  <div className="h-full bg-[#3DDC97]" style={{ width: `${progressPct}%` }} />
                </div>
                {remaining && <span className="tabular-nums">{remaining} left</span>}
              </div>
            )}
          </div>
        </div>

        {count > 1 && (
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => go(-1)}
              aria-label="Previous featured title"
              className="rounded-full border border-white/10 bg-black/50 p-1.5 text-[#BBBBBB] transition-colors hover:border-[#3DDC97] hover:text-[#F5F5F5]"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <div className="flex items-center gap-1.5">
              {items.map((it, i) => (
                <button
                  key={it.id}
                  type="button"
                  onClick={() => setActiveId(it.id)}
                  aria-label={`Show featured title ${i + 1} of ${count}`}
                  aria-current={i === index}
                  className={`h-1.5 rounded-full transition-all ${
                    i === index ? 'w-4 bg-[#3DDC97]' : 'w-1.5 bg-white/25 hover:bg-white/50'
                  }`}
                />
              ))}
            </div>
            <button
              type="button"
              onClick={() => go(1)}
              aria-label="Next featured title"
              className="rounded-full border border-white/10 bg-black/50 p-1.5 text-[#BBBBBB] transition-colors hover:border-[#3DDC97] hover:text-[#F5F5F5]"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    </section>
  );
};
