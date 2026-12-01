import React, { useEffect, useMemo, useState } from 'react';
import { Loader2, RefreshCw, Search, X } from 'lucide-react';
import type { DownloadEntry, HomeData, MediaItem } from '../../shared/types';
import { PosterCard } from './PosterCard';

interface HomeViewProps {
  downloads: DownloadEntry[];
  onSelectItem: (item: MediaItem) => void;
}

export const HomeView: React.FC<HomeViewProps> = ({ downloads, onSelectItem }) => {
  const [data, setData] = useState<HomeData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'movies' | 'shows'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<MediaItem[] | null>(null);
  const [searching, setSearching] = useState(false);

  const loadHome = async () => {
    setLoading(true);
    setError(null);
    try {
      const home = await window.watchTogether.library.getHome();
      setData(home);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load library');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadHome();
  }, []);

  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults(null);
      return;
    }
    const timer = setTimeout(() => {
      setSearching(true);
      void window.watchTogether.library
        .search(q)
        .then((res) => setSearchResults(res))
        .catch(() => setSearchResults([]))
        .finally(() => setSearching(false));
    }, 280);
    return () => clearTimeout(timer);
  }, [searchQuery]);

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
          <p className="text-xs text-[#9A9A9A]">
            Download anything to watch locally in sync with Ayush
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#666666]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter library…"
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
        <div className="rounded-lg border border-[#4D1F1F] bg-[#1F0D0D] px-4 py-3 text-xs text-[#F28B82]">
          {error}
        </div>
      )}

      {/* Search mode */}
      {searchResults !== null ? (
        <section>
          <div className="mb-3 flex items-center gap-2">
            <h2 className="text-sm font-semibold text-[#F5F5F5]">
              Results for &ldquo;{searchQuery}&rdquo;
            </h2>
            {searching && <Loader2 className="h-3.5 w-3.5 animate-spin text-[#3DDC97]" />}
          </div>
          {searchResults.length === 0 && !searching ? (
            <p className="text-xs text-[#888888]">
              Nothing in your library matched. Try the Discover tab to request it.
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
      ) : loading && !data ? (
        <div className="flex items-center gap-2 py-20 text-xs text-[#9A9A9A]">
          <Loader2 className="h-4 w-4 animate-spin text-[#3DDC97]" />
          Loading Jellyfin library…
        </div>
      ) : data ? (
        <>
          {/* Continue Watching */}
          {data.continueWatching.length > 0 && (
            <section>
              <h2 className="mb-3 text-sm font-semibold text-[#F5F5F5]">Continue Watching</h2>
              <div className="flex gap-4 overflow-x-auto pb-2">
                {data.continueWatching.map((item) => (
                  <PosterCard
                    key={item.id}
                    item={item}
                    download={downloadMap.get(item.id)}
                    onClick={() => onSelectItem(item)}
                    wide
                  />
                ))}
              </div>
            </section>
          )}

          {/* Recently Added */}
          {data.recentlyAdded.length > 0 && (
            <section>
              <h2 className="mb-3 text-sm font-semibold text-[#F5F5F5]">Recently Added</h2>
              <div className="flex gap-4 overflow-x-auto pb-2">
                {data.recentlyAdded.map((item) => (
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
    </div>
  );
};
