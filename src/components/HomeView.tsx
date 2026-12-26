import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Film, Loader2, Plus, RefreshCw, Search, Tv, X } from 'lucide-react';
import { pickHeroItems } from '../../shared/home-hero';
import { isLikelyTailscaleUrl } from '../../shared/offline-mode';
import type {
  DownloadEntry,
  HomeData,
  MediaItem,
  SeerrDetail,
  SeerrItem,
} from '../../shared/types';
import { DragScrollRow } from './DragScrollRow';
import { HeroSection } from './HeroSection';
import { PosterCard } from './PosterCard';
import { SeerrRequestModal } from './SeerrRequestModal';
import {
  TailscaleRecoveryButton,
  type TailscaleControlProps,
} from './TailscaleRecoveryButton';

interface HomeViewProps {
  downloads: DownloadEntry[];
  serverUrl: string;
  subtitle: string;
  seerrConnected: boolean;
  refreshKey?: number;
  /** False while another tab is showing; the view stays mounted so switching back is instant. */
  active?: boolean;
  tailscale: TailscaleControlProps;
  onSelectItem: (item: MediaItem) => void;
}

function seerrBadgeLabel(status?: number): { label: string; cls: string } {
  if (status === 5) {
    return { label: 'Available', cls: 'border-[#3DDC97]/50 bg-[#0D261B] text-[#3DDC97]' };
  }
  if (status === 3) {
    return { label: 'Downloading', cls: 'border-[#524522] bg-[#1F1A0D] text-[#E6C56B]' };
  }
  if (status === 2 || status === 4) {
    return { label: 'Requested', cls: 'border-[#333333] bg-[#1C1C1C] text-[#CCCCCC]' };
  }
  return { label: 'Request', cls: 'border-[#3DDC97]/40 bg-black/85 text-[#3DDC97]' };
}

export const HomeView: React.FC<HomeViewProps> = ({
  downloads,
  serverUrl,
  subtitle,
  seerrConnected,
  refreshKey = 0,
  active = true,
  tailscale,
  onSelectItem,
}) => {
  const [data, setData] = useState<HomeData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'movies' | 'shows'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<MediaItem[] | null>(null);
  const [seerrResults, setSeerrResults] = useState<SeerrItem[] | null>(null);
  const [searching, setSearching] = useState(false);

  const [selectedSeerrDetail, setSelectedSeerrDetail] = useState<SeerrDetail | null>(null);
  const [loadingSeerrDetail, setLoadingSeerrDetail] = useState(false);

  const loadSeqRef = useRef(0);

  /**
   * Fetch home rows. Once data is loaded this is a silent background refresh: the current
   * rows stay on screen and only the refresh icon spins. Stale responses are dropped.
   */
  const loadHome = async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const home = await window.watchTogether.library.getHome();
      if (seq !== loadSeqRef.current) return;
      setData(home);
      setError(null);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to load library');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    void loadHome();
  }, [refreshKey]);

  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults(null);
      setSeerrResults(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setSearching(true);
      const libPromise = window.watchTogether.library.search(q).catch(() => [] as MediaItem[]);
      const seerrPromise = seerrConnected
        ? window.watchTogether.seerr.search(q).catch(() => [] as SeerrItem[])
        : Promise.resolve([] as SeerrItem[]);

      void Promise.all([libPromise, seerrPromise])
        .then(([libItems, sItems]) => {
          if (cancelled) return;
          setSearchResults(libItems);
          // Prioritize items not already fully available in Jellyfin, still keeping partial/requested visible
          setSeerrResults(sItems.filter((s) => s.mediaInfo?.status !== 5));
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 280);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery, seerrConnected]);

  const openSeerrItem = async (item: SeerrItem) => {
    setLoadingSeerrDetail(true);
    try {
      const detail = await window.watchTogether.seerr.getDetail(item.mediaType, item.id);
      setSelectedSeerrDetail(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load request details');
    } finally {
      setLoadingSeerrDetail(false);
    }
  };

  const heroItems = useMemo(() => pickHeroItems(data), [data]);
  const resumeIds = useMemo(
    () => new Set((data?.continueWatching ?? []).map((i) => i.id)),
    [data],
  );

  const downloadMap = useMemo(() => {
    const map = new Map<string, DownloadEntry>();
    for (const d of downloads) {
      const prev = map.get(d.itemId);
      if (!prev || d.status === 'completed') {
        map.set(d.itemId, d);
      }
    }
    return map;
  }, [downloads]);

  return (
    <div className="space-y-8 pb-10">
      {/* Header & Search */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#F5F5F5]">Library</h1>
          <p className="text-xs text-[#9A9A9A]">{subtitle}</p>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#666666]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={
                seerrConnected ? 'Search library or request new…' : 'Search library…'
              }
              className="w-full rounded-lg border border-[#242424] bg-[#141414] py-1.5 pl-8 pr-7 text-xs text-[#F5F5F5] placeholder-[#666666] outline-none focus:border-[#3DDC97]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[#666666] hover:text-[#F5F5F5]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => void loadHome()}
            className="rounded-lg border border-[#242424] bg-[#141414] p-2 text-[#9A9A9A] hover:border-[#3DDC97] hover:text-[#F5F5F5]"
            title="Refresh library"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="flex flex-col gap-3 rounded-xl border border-[#4D1F1F] bg-[#1F0D0D] px-4 py-3 text-xs text-[#F28B82] sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="font-medium">{error}</div>
            {isLikelyTailscaleUrl(serverUrl) && tailscale.status?.installed !== false && (
              <div className="mt-0.5 text-[11px] text-[#D99B95]">
                Your server uses Tailscale. Connect or reconnect Tailscale to reload your library.
              </div>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {isLikelyTailscaleUrl(serverUrl) && (
              <TailscaleRecoveryButton
                {...tailscale}
                compact
                onAfterRecovered={loadHome}
              />
            )}
            <button
              type="button"
              onClick={() => void loadHome()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#4D1F1F] bg-black/50 px-3 py-1.5 text-xs font-medium text-[#F5F5F5] hover:border-[#3DDC97]"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
              Retry
            </button>
          </div>
        </div>
      )}

      {/* Search mode (Library + Seerr Request results) */}
      {searchResults !== null ? (
        <div className="space-y-8">
          <section>
            <div className="mb-3 flex items-center gap-2">
              <h2 className="text-sm font-semibold text-[#F5F5F5]">
                In Your Library ({searchResults.length})
              </h2>
              {searching && <Loader2 className="h-3.5 w-3.5 animate-spin text-[#3DDC97]" />}
            </div>
            {searchResults.length === 0 && !searching ? (
              <p className="text-xs text-[#888888]">
                Not in your Jellyfin library yet.
                {seerrConnected ? ' You can request it below.' : ''}
              </p>
            ) : (
              <div className="flex flex-wrap gap-4">
                {searchResults.map((item) => (
                  <PosterCard
                    key={item.id}
                    item={item}
                    download={downloadMap.get(item.id)}
                    onClick={() => onSelectItem(item)}
                  />
                ))}
              </div>
            )}
          </section>

          {seerrConnected && seerrResults && (
            <section className="border-t border-[#1F1F1F] pt-6">
              <div className="mb-3 flex items-center gap-2">
                <Plus className="h-4 w-4 text-[#3DDC97]" />
                <h2 className="text-sm font-semibold text-[#F5F5F5]">
                  Request via Seerr ({seerrResults.length})
                </h2>
              </div>
              {seerrResults.length === 0 && !searching ? (
                <p className="text-xs text-[#888888]">No additional titles found to request.</p>
              ) : (
                <div className="flex flex-wrap gap-4">
                  {seerrResults.map((item) => {
                    const badge = seerrBadgeLabel(item.mediaInfo?.status);
                    return (
                      <button
                        key={`${item.mediaType}-${item.id}`}
                        type="button"
                        onClick={() => void openSeerrItem(item)}
                        className="group flex w-40 shrink-0 flex-col text-left outline-none"
                      >
                        <div className="relative aspect-[2/3] w-full overflow-hidden rounded-lg border border-[#242424] bg-[#141414] transition-colors group-hover:border-[#3DDC97]">
                          {item.posterUrl ? (
                            <img
                              src={item.posterUrl}
                              alt={item.title}
                              loading="lazy"
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center text-[#444444]">
                              {item.mediaType === 'tv' ? (
                                <Tv className="h-8 w-8" />
                              ) : (
                                <Film className="h-8 w-8" />
                              )}
                            </div>
                          )}
                          <span
                            className={`absolute right-2 top-2 rounded border px-1.5 py-0.5 text-[10px] font-medium ${badge.cls}`}
                          >
                            {badge.label}
                          </span>
                        </div>
                        <div className="mt-2 px-0.5">
                          <div className="truncate text-xs font-medium text-[#F5F5F5] group-hover:text-[#3DDC97]">
                            {item.title}
                          </div>
                          <div className="mt-0.5 flex items-center justify-between text-[11px] text-[#9A9A9A]">
                            <span>
                              {item.releaseDate
                                ? item.releaseDate.slice(0, 4)
                                : item.mediaType.toUpperCase()}
                            </span>
                            {item.voteAverage ? (
                              <span className="tabular-nums text-[#666666]">
                                {item.voteAverage.toFixed(1)}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </div>
      ) : loading && !data ? (
        <div className="flex items-center gap-2 py-20 text-xs text-[#9A9A9A]">
          <Loader2 className="h-4 w-4 animate-spin text-[#3DDC97]" />
          Loading Jellyfin library…
        </div>
      ) : data ? (
        <>
          {heroItems.length > 0 && (
            <HeroSection
              items={heroItems}
              active={active}
              resumeIds={resumeIds}
              onOpen={onSelectItem}
            />
          )}

          {/* Continue Watching */}
          {data.continueWatching.length > 0 && (
            <section>
              <h2 className="mb-3 text-sm font-semibold text-[#F5F5F5]">Continue Watching</h2>
              <DragScrollRow>
                {data.continueWatching.map((item) => (
                  <PosterCard
                    key={item.id}
                    item={item}
                    download={downloadMap.get(item.id)}
                    onClick={() => onSelectItem(item)}
                    wide
                  />
                ))}
              </DragScrollRow>
            </section>
          )}

          {/* Recently Added */}
          {data.recentlyAdded.length > 0 && (
            <section>
              <h2 className="mb-3 text-sm font-semibold text-[#F5F5F5]">Recently Added</h2>
              <DragScrollRow>
                {data.recentlyAdded.map((item) => (
                  <PosterCard
                    key={item.id}
                    item={item}
                    download={downloadMap.get(item.id)}
                    onClick={() => onSelectItem(item)}
                  />
                ))}
              </DragScrollRow>
            </section>
          )}

          {/* Filter pills for Movies / Shows */}
          <div className="flex items-center gap-2 border-b border-[#1F1F1F] pb-3">
            {(['all', 'movies', 'shows'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={`rounded-lg border px-3 py-1 text-xs font-medium capitalize transition-colors ${
                  filter === tab
                    ? 'border-[#3DDC97] bg-[#0D261B] text-[#3DDC97]'
                    : 'border-[#242424] bg-[#141414] text-[#9A9A9A] hover:text-[#F5F5F5]'
                }`}
              >
                {tab === 'all'
                  ? 'All'
                  : tab === 'movies'
                    ? `Movies (${data.movies.length})`
                    : `Shows (${data.shows.length})`}
              </button>
            ))}
          </div>

          {(filter === 'all' || filter === 'movies') && data.movies.length > 0 && (
            <section>
              <h2 className="mb-3 text-sm font-semibold text-[#F5F5F5]">Movies</h2>
              <div className="flex flex-wrap gap-4">
                {data.movies.map((item) => (
                  <PosterCard
                    key={item.id}
                    item={item}
                    download={downloadMap.get(item.id)}
                    onClick={() => onSelectItem(item)}
                  />
                ))}
              </div>
            </section>
          )}

          {(filter === 'all' || filter === 'shows') && data.shows.length > 0 && (
            <section>
              <h2 className="mb-3 text-sm font-semibold text-[#F5F5F5]">TV Shows</h2>
              <div className="flex flex-wrap gap-4">
                {data.shows.map((item) => (
                  <PosterCard
                    key={item.id}
                    item={item}
                    download={downloadMap.get(item.id)}
                    onClick={() => onSelectItem(item)}
                  />
                ))}
              </div>
            </section>
          )}
        </>
      ) : null}

      {loadingSeerrDetail && (
        <div role="dialog" aria-modal="true" aria-label="Loading details" className="fixed inset-0 z-50 flex items-center justify-center bg-black/75">
          <div className="flex items-center gap-2 rounded-lg border border-[#242424] bg-[#141414] px-4 py-3 text-xs text-[#F5F5F5]">
            <Loader2 className="h-4 w-4 animate-spin text-[#3DDC97]" />
            Loading request details…
          </div>
        </div>
      )}

      {selectedSeerrDetail && (
        <SeerrRequestModal
          detail={selectedSeerrDetail}
          onClose={() => setSelectedSeerrDetail(null)}
        />
      )}
    </div>
  );
};
