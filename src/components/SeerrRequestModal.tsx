import React, { useEffect, useState } from 'react';
import { Check, Clock, Loader2, Plus, X } from 'lucide-react';
import type { SeerrDetail } from '../../shared/types';

interface SeerrRequestModalProps {
  detail: SeerrDetail;
  onClose: () => void;
  onRequested?: () => void;
}

export const SeerrRequestModal: React.FC<SeerrRequestModalProps> = ({
  detail,
  onClose,
  onRequested,
}) => {
  const [selectedSeasons, setSelectedSeasons] = useState<number[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    if (detail.mediaType === 'tv' && detail.seasons) {
      setSelectedSeasons(detail.seasons.map((s) => s.seasonNumber));
    } else {
      setSelectedSeasons([]);
    }
    setFeedback(null);
  }, [detail]);

  const toggleSeason = (num: number) => {
    setSelectedSeasons((prev) =>
      prev.includes(num) ? prev.filter((n) => n !== num) : [...prev, num].sort((a, b) => a - b),
    );
  };

  const submitRequest = async () => {
    setSubmitting(true);
    setFeedback(null);
    try {
      await window.watchTogether.seerr.createRequest({
        mediaType: detail.mediaType,
        mediaId: detail.id,
        seasons:
          detail.mediaType === 'tv'
            ? selectedSeasons.length > 0
              ? selectedSeasons
              : 'all'
            : undefined,
      });
      setFeedback('Request sent to server. It will appear in your Library once downloaded.');
      onRequested?.();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog" aria-modal="true" aria-label="Request media" className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[#262626] bg-[#141414]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[#242424] px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-[#F5F5F5]">{detail.title}</h2>
            <p className="text-xs text-[#9A9A9A]">
              {detail.mediaType === 'tv' ? 'TV Show' : 'Movie'}
              {detail.releaseDate ? ` · ${detail.releaseDate.slice(0, 4)}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[#9A9A9A] hover:bg-[#1E1E1E] hover:text-[#F5F5F5]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-6">
          <div className="flex gap-5">
            {detail.posterUrl && (
              <img
                src={detail.posterUrl}
                alt={detail.title}
                className="h-48 w-32 shrink-0 rounded-lg border border-[#242424] object-cover"
              />
            )}
            <div className="space-y-3">
              <p className="text-sm leading-relaxed text-[#CCCCCC]">
                {detail.overview || 'No description available.'}
              </p>
              {detail.mediaInfo?.status === 5 && (
                <div className="inline-flex items-center gap-1.5 rounded border border-[#3DDC97]/50 bg-[#0D261B] px-2.5 py-1 text-xs font-medium text-[#3DDC97]">
                  <Check className="h-3.5 w-3.5" />
                  Already available in Jellyfin Library
                </div>
              )}
              {detail.mediaInfo?.status === 3 && (
                <div className="inline-flex items-center gap-1.5 rounded border border-[#524522] bg-[#1F1A0D] px-2.5 py-1 text-xs font-medium text-[#E6C56B]">
                  <Clock className="h-3.5 w-3.5" />
                  Server is currently downloading this title
                </div>
              )}
            </div>
          </div>

          {detail.mediaType === 'tv' && detail.seasons && detail.seasons.length > 0 && (
            <div>
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-medium text-[#9A9A9A]">Select Seasons</span>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedSeasons(
                      selectedSeasons.length === detail.seasons!.length
                        ? []
                        : detail.seasons!.map((s) => s.seasonNumber),
                    )
                  }
                  className="text-xs text-[#3DDC97] hover:underline"
                >
                  {selectedSeasons.length === detail.seasons.length ? 'Clear all' : 'Select all'}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {detail.seasons.map((s) => {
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
                      <span className="ml-2 text-[10px] text-[#777777]">{s.episodeCount} ep</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {feedback && (
            <div className="rounded-lg border border-[#2A2A2A] bg-black px-3.5 py-2.5 text-xs text-[#3DDC97]">
              {feedback}
            </div>
          )}

          {detail.mediaInfo?.status !== 5 && (
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-[#2A2A2A] px-4 py-2 text-xs font-medium text-[#CCCCCC] hover:bg-[#1E1E1E]"
              >
                Close
              </button>
              <button
                type="button"
                disabled={
                  submitting || (detail.mediaType === 'tv' && selectedSeasons.length === 0)
                }
                onClick={() => void submitRequest()}
                className="flex items-center gap-1.5 rounded-lg bg-[#3DDC97] px-4 py-2 text-xs font-semibold text-black hover:bg-[#2EC584] disabled:opacity-50"
              >
                {submitting ? (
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
  );
};
