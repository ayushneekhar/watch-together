import React from 'react';
import {
  AudioLines,
  Check,
  Loader2,
  LogOut,
  Pause,
  Play,
  Square,
  Subtitles,
  Users,
} from 'lucide-react';
import { formatDuration } from '../../shared/format';
import { getRoomLocalCopyBadge } from '../../shared/syncplay-enrichment';
import type { DownloadEntry, PlayerState, SyncPlayState } from '../../shared/types';

interface SyncPlayBarProps {
  player: PlayerState;
  syncPlay: SyncPlayState;
  downloads: DownloadEntry[];
}

export const SyncPlayBar: React.FC<SyncPlayBarProps> = ({ player, syncPlay, downloads }) => {
  if (!player.running && !syncPlay.inGroup) return null;

  const audioTracks = player.tracks.filter((t) => t.type === 'audio');
  const subTracks = player.tracks.filter((t) => t.type === 'sub');
  const title = player.itemTitle || syncPlay.currentItemTitle || 'Waiting for media…';
  const localCopyBadge = syncPlay.inGroup
    ? getRoomLocalCopyBadge(syncPlay.currentItemId, downloads)
    : null;

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Number(e.target.value);
    if (Number.isFinite(val)) {
      void window.watchTogether.player.seek(val);
    }
  };

  return (
    <div className="border-t border-[#242424] bg-[#141414] px-5 py-3">
      <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
        {/* Left: Title + SyncPlay room status */}
        <div className="min-w-0 lg:w-72">
          <div className="flex items-center gap-2">
            <span className="truncate text-xs font-semibold text-[#F5F5F5]">{title}</span>
            {player.sourceMode ? (
              <span className="shrink-0 rounded border border-[#2C2C2C] bg-black px-1.5 py-0.5 text-[10px] uppercase text-[#3DDC97]">
                {player.sourceMode === 'local' ? 'Local copy ready' : 'Stream'}
              </span>
            ) : localCopyBadge ? (
              <span
                className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                  localCopyBadge.kind === 'ready'
                    ? 'border-[#3DDC97]/40 bg-[#0D261B] text-[#3DDC97]'
                    : 'border-[#2C2C2C] bg-black text-[#CCCCCC]'
                }`}
              >
                {localCopyBadge.kind === 'ready' ? (
                  <Check className="h-2.5 w-2.5" />
                ) : (
                  <Loader2 className="h-2.5 w-2.5 animate-spin text-[#3DDC97]" />
                )}
                {localCopyBadge.label}
              </span>
            ) : null}
          </div>
          {syncPlay.inGroup ? (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[#9A9A9A]">
              <span className="inline-flex items-center gap-1 text-[#3DDC97]">
                <Users className="h-3 w-3" />
                {syncPlay.participants.length > 0
                  ? syncPlay.participants.join(', ')
                  : syncPlay.groupName || 'Room'}
              </span>
              {syncPlay.reconnecting ? (
                <span className="inline-flex items-center gap-1 text-[#E6C56B]">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Reconnecting…
                </span>
              ) : (
                <span className="tabular-nums text-[#777777]">
                  · {syncPlay.groupState}
                  {Math.abs(syncPlay.driftSec) > 0.01 &&
                    ` · drift ${syncPlay.driftSec > 0 ? '+' : ''}${syncPlay.driftSec.toFixed(2)}s`}
                  {player.speed !== 1.0 && ` (${player.speed.toFixed(2)}x)`}
                </span>
              )}
            </div>
          ) : (
            <div className="mt-1 text-[11px] text-[#777777]">Solo playback in mpv</div>
          )}
        </div>

        {/* Center: Play/Pause + Scrubber */}
        <div className="flex flex-1 items-center gap-3">
          <button
            type="button"
            disabled={!player.running}
            onClick={() => void window.watchTogether.player.togglePause()}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#3DDC97] text-black hover:bg-[#2EC584] disabled:opacity-40"
            title={player.paused ? 'Play' : 'Pause'}
          >
            {player.paused ? (
              <Play className="h-4 w-4 fill-current" />
            ) : (
              <Pause className="h-4 w-4 fill-current" />
            )}
          </button>

          <span className="w-12 text-right text-[11px] tabular-nums text-[#9A9A9A]">
            {formatDuration(player.positionSec)}
          </span>
          <input
            type="range"
            min={0}
            max={Math.max(1, Math.floor(player.durationSec))}
            value={Math.floor(player.positionSec)}
            disabled={!player.running || player.durationSec <= 0}
            onChange={handleSeek}
            className="h-1 flex-1 cursor-pointer accent-[#3DDC97]"
          />
          <span className="w-12 text-[11px] tabular-nums text-[#666666]">
            {formatDuration(player.durationSec)}
          </span>
        </div>

        {/* Right: Audio / Sub track switchers + Leave / Stop */}
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {audioTracks.length > 0 && (
            <label className="flex items-center gap-1 rounded-lg border border-[#262626] bg-black px-2 py-1 text-[11px] text-[#CCCCCC]">
              <AudioLines className="h-3.5 w-3.5 text-[#888888]" />
              <select
                value={player.activeAudioId ?? ''}
                onChange={(e) =>
                  void window.watchTogether.player.setAudioTrack(Number(e.target.value))
                }
                className="bg-black text-[11px] text-[#F5F5F5] outline-none"
              >
                {audioTracks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title || t.lang || `Audio ${t.id}`}
                  </option>
                ))}
              </select>
            </label>
          )}

          {subTracks.length > 0 && (
            <label className="flex items-center gap-1 rounded-lg border border-[#262626] bg-black px-2 py-1 text-[11px] text-[#CCCCCC]">
              <Subtitles className="h-3.5 w-3.5 text-[#888888]" />
              <select
                value={player.activeSubId ?? 'no'}
                onChange={(e) => {
                  const v = e.target.value;
                  void window.watchTogether.player.setSubTrack(v === 'no' ? 'no' : Number(v));
                }}
                className="bg-black text-[11px] text-[#F5F5F5] outline-none"
              >
                <option value="no">Subs Off</option>
                {subTracks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title || t.lang || `Sub ${t.id}`}
                  </option>
                ))}
              </select>
            </label>
          )}

          {syncPlay.inGroup && (
            <button
              type="button"
              onClick={() => void window.watchTogether.syncPlay.leaveGroup()}
              className="flex items-center gap-1 rounded-lg border border-[#2E2E2E] bg-black px-2.5 py-1.5 text-xs text-[#CCCCCC] hover:border-[#6B2A2A] hover:text-[#F28B82]"
            >
              <LogOut className="h-3.5 w-3.5" />
              Leave
            </button>
          )}

          {player.running && (
            <button
              type="button"
              onClick={() => void window.watchTogether.player.stop()}
              className="rounded-lg border border-[#2E2E2E] bg-black p-1.5 text-[#9A9A9A] hover:border-[#6B2A2A] hover:text-[#F28B82]"
              title="Stop player"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
