import React, { useEffect, useState } from 'react';
import { Check, Clock, Film, Loader2, Plus, RefreshCw, Search, Tv, X } from 'lucide-react';
import type { SeerrDetail, SeerrItem, SeerrRequestEntry } from '../../shared/types';

function statusBadge(status?: number): { label: string; className: string } | null {
  if (!status || status <= 1) return null;
  if (status === 5) {
    return {
      label: 'Available',
      className: 'border-[#3DDC97]/50 bg-[#0D261B] text-[#3DDC97]',
    };
  }
  if (status === 4) {
    return {
      label: 'Partial',
      className: 'border-[#3DDC97]/30 bg-[#141414] text-[#3DDC97]',
    };
  }
  if (status === 3) {
    return {
      label: 'Downloading',
      className: 'border-[#524522] bg-[#1F1A0D] text-[#E6C56B]',
    };
  }
  return {
    label: 'Requested',
    className: 'border-[#333333] bg-[#1C1C1C] text-[#CCCCCC]',
  };
}

interface DiscoverViewProps {
  seerrConnected: boolean;
}

export const DiscoverView: React.FC<DiscoverViewProps> = ({ seerrConnected }) => {
  const [discover, setDiscover] = useState<{
    trending: SeerrItem[];
    popularMovies: SeerrItem[];
    popularTv: SeerrItem[];
  } | null>(null);
  const [requests, setRequests] = useState<SeerrRequestEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SeerrItem[] | null>(null);
  const [searching, setSearching] = useState(false);

  const [selectedDetail, setSelectedDetail] = useState<SeerrDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [selectedSeasons, setSelectedSeasons] = useState<number[]>([]);
  const [submittingReq, setSubmittingReq] = useState(false);
  const [reqFeedback, setReqFeedback] = useState<string | null>(null);

  const loadAll = async () => {
    if (!seerrConnected) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [disc, reqs] = await Promise.all([
        window.watchTogether.seerr.getDiscover(),
        window.watchTogether.seerr.getRequests(),
      ]);
      setDiscover(disc);
      setRequests(reqs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Discover from Seerr');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, [seerrConnected]);

  useEffect(() => {
    if (!seerrConnected) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchResults(null);
      return;
    }
    const timer = setTimeout(() => {
      setSearching(true);
      void window.watchTogether.seerr
        .search(trimmed)
        .then((res) => setSearchResults(res))
        .catch(() => setSearchResults([]))
        .finally(() => setSearching(false));
    }, 320);
    return () => clearTimeout(timer);
  }, [query, seerrConnected]);

  const openDetail = async (item: SeerrItem) => {
    setLoadingDetail(true);
    setReqFeedback(null);
    try {
      const detail = await window.watchTogether.seerr.getDetail(item.mediaType, item.id);
      setSelectedDetail(detail);
      if (detail.mediaType === 'tv' && detail.seasons) {
        setSelectedSeasons(detail.seasons.map((s) => s.seasonNumber));
      } else {
        setSelectedSeasons([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load item details');
    } finally {
      setLoadingDetail(false);
    }
  };

  const submitRequest = async () => {
    if (!selectedDetail) return;
    setSubmittingReq(true);
    setReqFeedback(null);
    try {
      await window.watchTogether.seerr.createRequest({
        mediaType: selectedDetail.mediaType,
        mediaId: selectedDetail.id,
        seasons:
          selectedDetail.mediaType === 'tv'
            ? selectedSeasons.length > 0
              ? selectedSeasons
              : 'all'
            : undefined,
      });
      setReqFeedback('Request sent to server. It will appear in your Library once downloaded.');
      void loadAll();
    } catch (err) {
      setReqFeedback(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setSubmittingReq(false);
    }
  };

  const toggleSeason = (num: number) => {
    setSelectedSeasons((prev) =>
      prev.includes(num) ? prev.filter((n) => n !== num) : [...prev, num].sort((a, b) => a - b),
    );
  };

  if (!seerrConnected) {
    return (
      <div className="rounded-xl border border-[#242424] bg-[#141414] p-8 text-center">
        <p className="text-sm font-medium text-[#F5F5F5]">Seerr is not connected</p>
        <p className="mt-1 text-xs text-[#9A9A9A]">
          Sign out and sign back in with your Jellyfin credentials (with Tailscale connected) to
          browse and request movies or shows.
        </p>
      </div>
    );
  }

  const renderCard = (item: SeerrItem) => {
    const badge = statusBadge(item.mediaInfo?.status);
    return (
      <button
        key={`${item.mediaType}-${item.id}`}
        type="button"
        onClick={() => void openDetail(item)}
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
              {item.mediaType === 'tv' ? <Tv className="h-8 w-8" /> : <Film className="h-8 w-8" />}
            </div>
          )}
          {badge && (
            <span
              className={`absolute right-2 top-2 rounded border px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}
            >
              {badge.label}
            </span>
          )}
        </div>
        <div className="mt-2 px-0.5">
          <div className="truncate text-xs font-medium text-[#F5F5F5] group-hover:text-[#3DDC97]">
            {item.title}
          </div>
          <div className="mt-0.5 flex items-center justify-between text-[11px] text-[#9A9A9A]">
            <span>{item.releaseDate ? item.releaseDate.slice(0, 4) : item.mediaType.toUpperCase()}</span>
            {item.voteAverage ? (
              <span className="tabular-nums text-[#666666]">{item.voteAverage.toFixed(1)}</span>
            ) : null}
          </div>
        </div>
      </button>
    );
  };

  return (
    <div className="space-y-8 pb-10">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#F5F5F5]">Discover &amp; Request</h1>
          <p className="text-xs text-[#9A9A9A]">
            Search movies or shows and request them straight to the server
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#666666]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search movies or shows to request…"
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
            onClick={() => void loadAll()}
            className="rounded-lg border border-[#242424] bg-[#141414] p-2 text-[#9A9A9A] hover:border-[#3DDC97] hover:text-[#F5F5F5]"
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

      {searchResults !== null ? (
        <section>
          <div className="mb-3 flex items-center gap-2">
            <h2 className="text-sm font-semibold text-[#F5F5F5]">
              Search Results for &ldquo;{query}&rdquo;
            </h2>
            {searching && <Loader2 className="h-3.5 w-3.5 animate-spin text-[#3DDC97]" />}
          </div>
          {searchResults.length === 0 && !searching ? (
            <p className="text-xs text-[#888888]">No movies or shows found.</p>
          ) : (
            <div className="flex flex-wrap gap-4">{searchResults.map(renderCard)}</div>
          )}
        </section>
      ) : loading && !discover ? (
        <div className="flex items-center gap-2 py-20 text-xs text-[#9A9A9A]">
          <Loader2 className="h-4 w-4 animate-spin text-[#3DDC97]" />
          Loading Discover…
        </div>
      ) : (
        <>
          {/* Recent Requests with live download progress */}
          {requests.length > 0 && (
            <section>
              <h2 className="mb-3 text-sm font-semibold text-[#F5F5F5]">Recent Requests</h2>
              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                {requests.slice(0, 8).map((r) => {
                  const badge = statusBadge(r.mediaStatus);
                  return (
                    <div
                      key={r.id}
                      className="flex items-center gap-3 rounded-lg border border-[#242424] bg-[#141414] p-3"
                    >
                      <div className="h-14 w-10 shrink-0 overflow-hidden rounded border border-[#242424] bg-black">
                        {r.posterUrl ? (
                          <img src={r.posterUrl} alt={r.title} className="h-full w-full object-cover" />
                        ) : null}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-xs font-medium text-[#F5F5F5]">
                            {r.title}
                          </span>
                          {badge && (
                            <span
                              className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}
                            >
                              {badge.label}
                            </span>
                          )}
                        </div>
                        <div className="mt-1 flex items-center gap-2 text-[11px] text-[#888888]">
                          <span className="uppercase">{r.type}</span>
                          {r.seasons && r.seasons.length > 0 && (
                            <span>S{r.seasons.join(', S')}</span>
                          )}
                          {r.requestedBy && <span>by {r.requestedBy}</span>}
                        </div>
                        {typeof r.downloadProgress === 'number' && (
                          <div className="mt-2">
                            <div className="flex items-center justify-between text-[10px] tabular-nums text-[#9A9A9A]">
                              <span>Server downloading {r.downloadProgress}%</span>
                              {r.downloadTimeLeft && <span>{r.downloadTimeLeft}</span>}
                            </div>
                            <div className="mt-1 h-1 w-full overflow-hidden rounded bg-black">
                              <div
                                className="h-full bg-[#3DDC97]"
                                style={{ width: `${r.downloadProgress}%` }}
                              />
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {discover && (
            <>
              <section>
                <h2 className="mb-3 text-sm font-semibold text-[#F5F5F5]">Trending</h2>
                <div className="flex gap-4 overflow-x-auto pb-2">
                  {discover.trending.map(renderCard)}
                </div>
              </section>
              <section>
                <h2 className="mb-3 text-sm font-semibold text-[#F5F5F5]">Popular Movies</h2>
                <div className="flex gap-4 overflow-x-auto pb-2">
                  {discover.popularMovies.map(renderCard)}
                </div>
              </section>
              <section>
                <h2 className="mb-3 text-sm font-semibold text-[#F5F5F5]">Popular TV</h2>
                <div className="flex gap-4 overflow-x-auto pb-2">
                  {discover.popularTv.map(renderCard)}
                </div>
              </section>
            </>
          )}
        </>
      )}

      {/* Loading detail overlay */}
      {loadingDetail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75">
          <div className="flex items-center gap-2 rounded-lg border border-[#242424] bg-[#141414] px-4 py-3 text-xs text-[#F5F5F5]">
            <Loader2 className="h-4 w-4 animate-spin text-[#3DDC97]" />
            Loading details…
          </div>
        </div>
      )}

      {/* Request Modal */}
      {selectedDetail && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
          onClick={() => setSelectedDetail(null)}
        >
          <div
            className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[#262626] bg-[#141414]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[#242424] px-6 py-4">
              <div>
                <h2 className="text-base font-semibold text-[#F5F5F5]">{selectedDetail.title}</h2>
                <p className="text-xs text-[#9A9A9A]">
                  {selectedDetail.mediaType === 'tv' ? 'TV Show' : 'Movie'}
                  {selectedDetail.releaseDate ? ` · ${selectedDetail.releaseDate.slice(0, 4)}` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedDetail(null)}
                className="rounded-lg p-1.5 text-[#9A9A9A] hover:bg-[#1E1E1E] hover:text-[#F5F5F5]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 space-y-5 overflow-y-auto p-6">
              <div className="flex gap-5">
                {selectedDetail.posterUrl && (
                  <img
                    src={selectedDetail.posterUrl}
                    alt={selectedDetail.title}
                    className="h-48 w-32 shrink-0 rounded-lg border border-[#242424] object-cover"
                  />
                )}
                <div className="space-y-3">
                  <p className="text-sm leading-relaxed text-[#CCCCCC]">
                    {selectedDetail.overview || 'No description available.'}
                  </p>
                  {selectedDetail.mediaInfo?.status === 5 && (
                    <div className="inline-flex items-center gap-1.5 rounded border border-[#3DDC97]/50 bg-[#0D261B] px-2.5 py-1 text-xs font-medium text-[#3DDC97]">
                      <Check className="h-3.5 w-3.5" />
                      Already available in Jellyfin Library
                    </div>
                  )}
                  {selectedDetail.mediaInfo?.status === 3 && (
                    <div className="inline-flex items-center gap-1.5 rounded border border-[#524522] bg-[#1F1A0D] px-2.5 py-1 text-xs font-medium text-[#E6C56B]">
                      <Clock className="h-3.5 w-3.5" />
                      Server is currently downloading this title
                    </div>
                  )}
                </div>
              </div>

              {selectedDetail.mediaType === 'tv' &&
                selectedDetail.seasons &&
                selectedDetail.seasons.length > 0 && (
                  <div>
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-xs font-medium text-[#9A9A9A]">Select Seasons</span>
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedSeasons(
                            selectedSeasons.length === selectedDetail.seasons!.length
                              ? []
                              : selectedDetail.seasons!.map((s) => s.seasonNumber),
                          )
                        }
                        className="text-xs text-[#3DDC97] hover:underline"
                      >
                        {selectedSeasons.length === selectedDetail.seasons.length
                          ? 'Clear all'
                          : 'Select all'}
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      {selectedDetail.seasons.map((s) => {
                        const checked = selectedSeasons.includes(s.seasonNumber);
                        return (
                          <button
                            key={s.id}
                            type="button"
                            onClick={() => toggleSeason(s.seasonNumber)}
                            className={`flex items-center justify-between rounded-lg border px-3 py-2 text-left text-xs ${
                              checked
                                ? 'border-[#3DDC97] bg-[#0D261B] text-[#F5F5F5]'
                                : 'border-[#242424] bg-black text-[#9A9A9A]'
                            }`}
                          >
                            <span className="truncate">{s.name}</span>
                            <span className="ml-2 text-[10px] text-[#777777]">
                              {s.episodeCount} ep
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

              {reqFeedback && (
                <div className="rounded-lg border border-[#2A2A2A] bg-black px-3.5 py-2.5 text-xs text-[#3DDC97]">
                  {reqFeedback}
                </div>
              )}

              {selectedDetail.mediaInfo?.status !== 5 && (
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setSelectedDetail(null)}
                    className="rounded-lg border border-[#2A2A2A] px-4 py-2 text-xs font-medium text-[#CCCCCC] hover:bg-[#1E1E1E]"
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    disabled={
                      submittingReq ||
                      (selectedDetail.mediaType === 'tv' && selectedSeasons.length === 0)
                    }
                    onClick={() => void submitRequest()}
                    className="flex items-center gap-1.5 rounded-lg bg-[#3DDC97] px-4 py-2 text-xs font-semibold text-black hover:bg-[#2EC584] disabled:opacity-50"
                  >
                    {submittingReq ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" />
                    )}
                    Request
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
