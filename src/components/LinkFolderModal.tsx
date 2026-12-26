import React, { useEffect, useState } from 'react';
import { Check, FolderSearch, Link2, Loader2, Search, X } from 'lucide-react';
import { formatBytes } from '../../shared/format';
import type { LocalFileMatchCandidate, MediaItem } from '../../shared/types';

interface LinkFolderModalProps {
  folderPath: string;
  candidates: LocalFileMatchCandidate[];
  onClose: () => void;
  onLinked: (count: number) => void;
}

interface RowState {
  candidate: LocalFileMatchCandidate;
  selectedItem: MediaItem | null;
  checked: boolean;
}

function formatMediaLabel(item: MediaItem): string {
  if (item.type === 'Episode' && item.seriesName) {
    const s = String(item.parentIndexNumber ?? 1).padStart(2, '0');
    const e = String(item.indexNumber ?? 1).padStart(2, '0');
    return `${item.seriesName} · S${s}E${e} · ${item.name}`;
  }
  return item.productionYear ? `${item.name} (${item.productionYear})` : item.name;
}

export const LinkFolderModal: React.FC<LinkFolderModalProps> = ({
  folderPath,
  candidates,
  onClose,
  onLinked,
}) => {
  const [rows, setRows] = useState<RowState[]>(() =>
    candidates.map((c) => ({
      candidate: c,
      selectedItem: c.matchedItem,
      checked: Boolean(c.matchedItem && !c.alreadyLinked),
    })),
  );
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<MediaItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [linking, setLinking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (editingIndex === null) return;
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults([]);
      return;
    }
    const timer = setTimeout(() => {
      setSearching(true);
      void window.watchTogether.library
        .search(q)
        .then((res) => setSearchResults(res.filter((i) => i.type === 'Movie' || i.type === 'Episode')))
        .catch(() => setSearchResults([]))
        .finally(() => setSearching(false));
    }, 240);
    return () => clearTimeout(timer);
  }, [searchQuery, editingIndex]);

  const selectedCount = rows.filter((r) => r.checked && r.selectedItem).length;

  const toggleRow = (idx: number) => {
    setRows((prev) =>
      prev.map((r, i) => (i === idx && r.selectedItem ? { ...r, checked: !r.checked } : r)),
    );
  };

  const assignItem = (idx: number, item: MediaItem) => {
    setRows((prev) =>
      prev.map((r, i) => (i === idx ? { ...r, selectedItem: item, checked: true } : r)),
    );
    setEditingIndex(null);
    setSearchQuery('');
    setSearchResults([]);
  };

  const handleConfirm = async () => {
    const toLink = rows
      .filter((r) => r.checked && r.selectedItem)
      .map((r) => ({ itemId: r.selectedItem!.id, filePath: r.candidate.filePath }));
    if (toLink.length === 0) return;

    setLinking(true);
    setError(null);
    try {
      await window.watchTogether.downloads.linkMultiple(toLink);
      onLinked(toLink.length);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to link files');
    } finally {
      setLinking(false);
    }
  };

  return (
    <div
      role="dialog" aria-modal="true" aria-label="Link folder" className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
      onClick={onClose}
    >
      <div
        className="flex max-h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-[#262626] bg-[#141414]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[#242424] px-6 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <FolderSearch className="h-4 w-4 text-[#3DDC97]" />
              <h2 className="text-base font-semibold text-[#F5F5F5]">
                Link Existing Downloads
              </h2>
            </div>
            <p className="mt-0.5 truncate font-mono text-[11px] text-[#888888]">{folderPath}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[#9A9A9A] hover:bg-[#1E1E1E] hover:text-[#F5F5F5]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6">
          {rows.length === 0 ? (
            <div className="rounded-lg border border-[#242424] bg-black p-10 text-center">
              <p className="text-sm font-medium text-[#CCCCCC]">No video files found in that folder</p>
              <p className="mt-1 text-xs text-[#777777]">
                Looked for .mkv, .mp4, .m4v, .avi, .mov, .webm, .ts, or .wmv files over 5 MB.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              <p className="text-xs text-[#9A9A9A]">
                Your original files stay where they are — Watch Together just links them to your
                Jellyfin library so you don&apos;t have to redownload.
              </p>

              {rows.map((row, idx) => {
                const isEditing = editingIndex === idx;
                const badge = row.candidate.alreadyLinked
                  ? { text: 'Already linked', cls: 'border-[#333333] bg-[#1C1C1C] text-[#9A9A9A]' }
                  : row.selectedItem && row.selectedItem.id !== row.candidate.matchedItem?.id
                    ? { text: 'Picked manually', cls: 'border-[#3DDC97]/50 bg-[#0D261B] text-[#3DDC97]' }
                    : row.candidate.confidence === 'high'
                      ? { text: 'Auto-matched', cls: 'border-[#3DDC97]/50 bg-[#0D261B] text-[#3DDC97]' }
                      : row.candidate.confidence === 'medium'
                        ? { text: 'Check match', cls: 'border-[#524522] bg-[#1F1A0D] text-[#E6C56B]' }
                        : { text: 'No match', cls: 'border-[#2E2E2E] bg-black text-[#777777]' };

                return (
                  <div
                    key={row.candidate.filePath}
                    className="rounded-lg border border-[#242424] bg-black p-3.5"
                  >
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                      <label className="flex cursor-pointer items-center gap-3 min-w-0 flex-1">
                        <input
                          type="checkbox"
                          checked={row.checked}
                          disabled={!row.selectedItem}
                          onChange={() => toggleRow(idx)}
                          className="h-4 w-4 shrink-0 accent-[#3DDC97]"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-[#F5F5F5]">
                            {row.candidate.fileName}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-[#888888]">
                            <span className="tabular-nums">
                              {formatBytes(row.candidate.sizeBytes)}
                            </span>
                            <span>→</span>
                            <span
                              className={
                                row.selectedItem ? 'font-medium text-[#3DDC97]' : 'text-[#666666]'
                              }
                            >
                              {row.selectedItem
                                ? formatMediaLabel(row.selectedItem)
                                : 'Pick a movie or episode…'}
                            </span>
                          </div>
                        </div>
                      </label>

                      <div className="flex shrink-0 items-center gap-2">
                        <span className={`rounded border px-2 py-0.5 text-[10px] font-medium ${badge.cls}`}>
                          {badge.text}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            if (isEditing) {
                              setEditingIndex(null);
                              setSearchQuery('');
                              setSearchResults([]);
                            } else {
                              setEditingIndex(idx);
                              setSearchQuery(row.selectedItem?.name || '');
                            }
                          }}
                          className="rounded-lg border border-[#2E2E2E] bg-[#141414] px-2.5 py-1 text-[11px] text-[#CCCCCC] hover:border-[#3DDC97] hover:text-[#F5F5F5]"
                        >
                          {isEditing ? 'Done' : row.selectedItem ? 'Change' : 'Pick'}
                        </button>
                      </div>
                    </div>

                    {isEditing && (
                      <div className="mt-3 border-t border-[#1F1F1F] pt-3">
                        <div className="relative">
                          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#666666]" />
                          <input
                            type="text"
                            autoFocus
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            placeholder="Search Jellyfin movie or episode title…"
                            className="w-full rounded-lg border border-[#2A2A2A] bg-[#141414] py-1.5 pl-8 pr-3 text-xs text-[#F5F5F5] placeholder-[#666666] outline-none focus:border-[#3DDC97]"
                          />
                        </div>
                        <div className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                          {searching && (
                            <div className="flex items-center gap-1.5 py-2 text-[11px] text-[#888888]">
                              <Loader2 className="h-3 w-3 animate-spin text-[#3DDC97]" />
                              Searching library…
                            </div>
                          )}
                          {!searching && searchQuery.trim() && searchResults.length === 0 && (
                            <div className="py-2 text-[11px] text-[#666666]">
                              No matching movies or episodes in Jellyfin.
                            </div>
                          )}
                          {searchResults.map((item) => (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() => assignItem(idx, item)}
                              className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-xs text-[#CCCCCC] hover:bg-[#1A1A1A] hover:text-[#3DDC97]"
                            >
                              <span className="truncate">{formatMediaLabel(item)}</span>
                              {row.selectedItem?.id === item.id && (
                                <Check className="h-3.5 w-3.5 shrink-0 text-[#3DDC97]" />
                              )}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {error && (
            <div className="mt-4 rounded-lg border border-[#4D1F1F] bg-[#1F0D0D] px-3 py-2 text-xs text-[#F28B82]">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-[#242424] px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[#2E2E2E] bg-black px-4 py-2 text-xs font-medium text-[#CCCCCC] hover:bg-[#1C1C1C]"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={selectedCount === 0 || linking}
            onClick={() => void handleConfirm()}
            className="flex items-center gap-1.5 rounded-lg bg-[#3DDC97] px-4 py-2 text-xs font-semibold text-black hover:bg-[#2EC584] disabled:opacity-40"
          >
            {linking ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Link2 className="h-3.5 w-3.5" />
            )}
            Link Selected ({selectedCount})
          </button>
        </div>
      </div>
    </div>
  );
};
