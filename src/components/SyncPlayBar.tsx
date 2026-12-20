import React, { useEffect, useRef, useState } from 'react';
import {
  AudioLines,
  Check,
  Loader2,
  LogOut,
  MessageCircle,
  Mic,
  MicOff,
  MoreHorizontal,
  Pause,
  PhoneOff,
  Play,
  SlidersHorizontal,
  Square,
  Subtitles,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { formatDuration } from '../../shared/format';
import { formatMpvHudShortcutLegend } from '../../shared/mpv-hud';
import { dedupeStreamSubtitleTracks } from '../../shared/subtitle-tracks';
import { formatDisplayName, getRoomLocalCopyBadge } from '../../shared/syncplay-enrichment';
import type { DownloadEntry, MpvTrack, PlayerState, SyncPlayState } from '../../shared/types';
import { VOICE_REACTIONS } from '../../shared/voice';
import type { RoomChatController } from '../voice/useRoomChat';
import type { VoiceController } from '../voice/useVoiceChat';
import { RoomChatPanel } from './RoomChatPanel';

interface SyncPlayBarProps {
  player: PlayerState;
  syncPlay: SyncPlayState;
  downloads: DownloadEntry[];
  currentUsername?: string;
  offline?: boolean;
  voice: VoiceController;
  chat: RoomChatController;
}

type OpenPopover = 'audio' | 'subs' | 'voice' | 'chat' | 'more' | null;

function formatVoicePresenceLabel(names: string[]): string {
  const formatted = Array.from(
    new Set(names.map((n) => formatDisplayName(n)).filter(Boolean)),
  );
  if (formatted.length === 0) return 'Voice active';
  if (formatted.length === 1) return `${formatted[0]} in voice`;
  if (formatted.length === 2) return `${formatted[0]} & ${formatted[1]} in voice`;
  return `${formatted[0]} +${formatted.length - 1} in voice`;
}

function formatShortTrackCode(track: MpvTrack | undefined, fallback: string): string {
  if (!track) return fallback;
  const lang = (track.lang || '').trim();
  if (lang) {
    return lang.slice(0, 3).toUpperCase();
  }
  const title = (track.title || '').trim();
  if (title) {
    const letters = title.replace(/[^a-zA-Z0-9]/g, '');
    if (letters) return letters.slice(0, 3).toUpperCase();
  }
  return fallback;
}

function getInitial(name?: string | null): string {
  const display = formatDisplayName(name);
  return display ? display.charAt(0).toUpperCase() : '?';
}

export const SyncPlayBar: React.FC<SyncPlayBarProps> = ({
  player,
  syncPlay,
  downloads,
  currentUsername,
  offline = false,
  voice,
  chat,
}) => {
  const [openPopover, setOpenPopover] = useState<OpenPopover>(null);
  const actionsRef = useRef<HTMLDivElement | null>(null);

  const isInVoice = voice.state.status === 'connected';
  const isConnectingVoice = voice.state.status === 'connecting';
  const canUseVoice = syncPlay.inGroup && !offline;

  useEffect(() => {
    if (!isInVoice && openPopover === 'voice') {
      setOpenPopover(null);
    }
  }, [isInVoice, openPopover]);

  const { refreshDevices } = voice;
  const { setOpen: setChatOpen } = chat;
  const chatOpen = openPopover === 'chat';

  // Unread count resets while the chat popover is open
  useEffect(() => {
    setChatOpen(chatOpen);
  }, [chatOpen, setChatOpen]);

  useEffect(() => {
    if (!chat.available && openPopover === 'chat') {
      setOpenPopover(null);
    }
  }, [chat.available, openPopover]);

  useEffect(() => {
    if (!openPopover) return;
    if (openPopover === 'voice') {
      void refreshDevices();
    }

    const onMouseDown = (event: MouseEvent) => {
      if (actionsRef.current && !actionsRef.current.contains(event.target as Node)) {
        setOpenPopover(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenPopover(null);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [openPopover, refreshDevices]);

  if (!player.running && !syncPlay.inGroup) return null;

  const audioTracks = player.tracks.filter((t) => t.type === 'audio');
  const rawSubTracks = player.tracks.filter((t) => t.type === 'sub');
  const subTracks =
    player.sourceMode === 'stream'
      ? dedupeStreamSubtitleTracks(rawSubTracks, player.activeSubId)
      : rawSubTracks;
  const activeAudioTrack =
    audioTracks.find((t) => t.id === player.activeAudioId) ?? audioTracks.find((t) => t.selected);
  const activeSubTrack =
    player.activeSubId != null
      ? rawSubTracks.find((t) => t.id === player.activeSubId)
      : undefined;

  const audioCode = formatShortTrackCode(activeAudioTrack, audioTracks.length > 0 ? 'AUD' : 'Off');
  const subCode = activeSubTrack ? formatShortTrackCode(activeSubTrack, 'SUB') : 'Off';

  const title = player.itemTitle || syncPlay.currentItemTitle || 'Waiting for media…';
  const localCopyBadge = syncPlay.inGroup
    ? getRoomLocalCopyBadge(syncPlay.currentItemId, downloads)
    : null;
  const hasLocalCopy = player.sourceMode === 'local' || localCopyBadge?.kind === 'ready';
  const localCopyTooltip =
    player.sourceMode === 'local'
      ? 'Playing from local copy'
      : localCopyBadge?.label || 'Local copy ready';

  const selfLower = (currentUsername || '').trim().toLowerCase();
  const otherParticipants = Array.from(
    new Set(
      syncPlay.participants
        .filter((p) => p.trim().toLowerCase() !== selfLower)
        .map((p) => formatDisplayName(p))
        .filter(Boolean),
    ),
  );
  const roomPresenceLabel =
    otherParticipants.length > 0
      ? `With ${otherParticipants.join(', ')}`
      : syncPlay.groupName || 'Room';

  const showDrift = !syncPlay.reconnecting && Math.abs(syncPlay.driftSec) >= 0.5;
  const volumePercent = Math.round(voice.state.volume * 100);
  const selfDisplayName = formatDisplayName(currentUsername) || 'You';
  const sinkIdSupported =
    typeof HTMLMediaElement !== 'undefined' &&
    'setSinkId' in HTMLMediaElement.prototype;
  const shortcutLegend = formatMpvHudShortcutLegend(window.watchTogether.platform);
  const isMac = window.watchTogether.platform === 'darwin';

  const roomPeerNames = Array.from(
    new Set(voice.roomPeers.map((p) => formatDisplayName(p.userName)).filter(Boolean)),
  );
  const joinVoiceLabel =
    roomPeerNames.length === 1 ? `Join ${roomPeerNames[0]}` : 'Join voice';

  const hasTrackButtons = audioTracks.length > 0 || subTracks.length > 0;
  const hasMoreMenu = syncPlay.inGroup || player.running;

  const togglePopover = (target: Exclude<OpenPopover, null>) => {
    setOpenPopover((current) => (current === target ? null : target));
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Number(e.target.value);
    if (Number.isFinite(val)) {
      void window.watchTogether.player.seek(val);
    }
  };

  return (
    <div className="border-t border-[#262626] bg-[#141414] px-5 py-2.5 lg:flex lg:h-16 lg:items-center lg:py-0">
      <div className="flex w-full flex-wrap items-center gap-x-4 gap-y-2.5 lg:flex-nowrap lg:gap-6">
        {/* Left: Title + subtle local-copy check + SyncPlay meta */}
        <div className="order-1 min-w-0 flex-1 lg:w-64 lg:flex-none">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13px] font-medium text-[#F5F5F5]">{title}</span>
            {hasLocalCopy ? (
              <span
                title={localCopyTooltip}
                className="inline-flex shrink-0 items-center text-[#A8A8A8]"
              >
                <Check className="h-3.5 w-3.5" />
              </span>
            ) : localCopyBadge ? (
              <span
                title={localCopyBadge.label}
                className="inline-flex shrink-0 items-center text-[#A8A8A8]"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              </span>
            ) : null}
          </div>

          {syncPlay.inGroup ? (
            <div className="mt-0.5 flex items-center gap-1.5 truncate text-[11.5px] text-[#A8A8A8]">
              <span className="truncate">{roomPresenceLabel}</span>
              {syncPlay.reconnecting ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[#F2B544]/35 bg-[#1F1A0D] px-2 py-0.5 text-[10.5px] font-medium text-[#F2B544]">
                  <Loader2 className="h-2.5 w-2.5 animate-spin" />
                  Reconnecting to room…
                </span>
              ) : (
                <>
                  <span className="shrink-0">· {syncPlay.groupState}</span>
                  {showDrift && (
                    <span className="shrink-0 tabular-nums text-[#F2B544]">
                      · drift {syncPlay.driftSec > 0 ? '+' : ''}
                      {syncPlay.driftSec.toFixed(1)}s
                    </span>
                  )}
                  {player.speed !== 1.0 && (
                    <span className="shrink-0 tabular-nums text-[#707070]">
                      ({player.speed.toFixed(2)}x)
                    </span>
                  )}
                </>
              )}
            </div>
          ) : (
            <div className="mt-0.5 truncate text-[11.5px] text-[#707070]">
              Solo playback in mpv
            </div>
          )}
        </div>

        {/* Center: Play/Pause (only mint-filled element) + Scrubber */}
        <div className="order-3 flex w-full basis-full items-center gap-3 lg:order-2 lg:w-auto lg:basis-auto lg:flex-1">
          <button
            type="button"
            disabled={!player.running}
            onClick={() => void window.watchTogether.player.togglePause()}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#3DDC97] text-black transition-colors hover:bg-[#2EC584] disabled:opacity-40"
            title={player.paused ? 'Play' : 'Pause'}
          >
            {player.paused ? (
              <Play className="h-4 w-4 fill-current" />
            ) : (
              <Pause className="h-4 w-4 fill-current" />
            )}
          </button>

          <span className="w-12 text-right text-[11px] tabular-nums text-[#A8A8A8]">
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
          <span className="w-12 text-[11px] tabular-nums text-[#707070]">
            {formatDuration(player.durationSec)}
          </span>
        </div>

        {/* Right: [Audio] [Subs] | [VoiceCluster] | [More ⋯] */}
        <div
          ref={actionsRef}
          className="order-2 flex shrink-0 items-center gap-1 lg:order-3"
        >
          {/* Audio track popover */}
          {audioTracks.length > 0 && (
            <div className="relative">
              <button
                type="button"
                onClick={() => togglePopover('audio')}
                className={`flex h-8 items-center gap-1.5 rounded-lg px-2 transition-colors ${
                  openPopover === 'audio'
                    ? 'bg-[#1F1F1F] text-[#F5F5F5]'
                    : 'text-[#A8A8A8] hover:bg-[#1F1F1F] hover:text-[#F5F5F5]'
                }`}
                title="Audio track"
              >
                <AudioLines className="h-4 w-4 shrink-0" />
                <span className="text-[10.5px] font-medium leading-none">{audioCode}</span>
              </button>

              {openPopover === 'audio' && (
                <div className="absolute bottom-full right-0 z-40 mb-2 max-h-64 min-w-[200px] max-w-[260px] overflow-y-auto rounded-xl border border-[#262626] bg-[#1F1F1F] p-1.5">
                  <div className="px-2.5 py-1 text-[11px] font-medium text-[#707070]">
                    Audio
                  </div>
                  {audioTracks.map((t) => {
                    const selected = t.id === player.activeAudioId;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => {
                          void window.watchTogether.player.setAudioTrack(t.id);
                          setOpenPopover(null);
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[#262626] ${
                          selected ? 'text-[#F5F5F5]' : 'text-[#A8A8A8]'
                        }`}
                      >
                        <span className="truncate">
                          {t.title || t.lang || `Audio ${t.id}`}
                        </span>
                        {selected && <Check className="h-3.5 w-3.5 shrink-0 text-[#3DDC97]" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Subtitle track popover */}
          {subTracks.length > 0 && (
            <div className="relative">
              <button
                type="button"
                onClick={() => togglePopover('subs')}
                className={`flex h-8 items-center gap-1.5 rounded-lg px-2 transition-colors ${
                  openPopover === 'subs'
                    ? 'bg-[#1F1F1F] text-[#F5F5F5]'
                    : 'text-[#A8A8A8] hover:bg-[#1F1F1F] hover:text-[#F5F5F5]'
                }`}
                title="Subtitles"
              >
                <Subtitles className="h-4 w-4 shrink-0" />
                <span className="text-[10.5px] font-medium leading-none">{subCode}</span>
              </button>

              {openPopover === 'subs' && (
                <div className="absolute bottom-full right-0 z-40 mb-2 max-h-64 min-w-[200px] max-w-[260px] overflow-y-auto rounded-xl border border-[#262626] bg-[#1F1F1F] p-1.5">
                  <div className="px-2.5 py-1 text-[11px] font-medium text-[#707070]">
                    Subtitles
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void window.watchTogether.player.setSubTrack('no');
                      setOpenPopover(null);
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[#262626] ${
                      player.activeSubId == null ? 'text-[#F5F5F5]' : 'text-[#A8A8A8]'
                    }`}
                  >
                    <span className="truncate">Off</span>
                    {player.activeSubId == null && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-[#3DDC97]" />
                    )}
                  </button>
                  {subTracks.map((t) => {
                    const selected = t.id === player.activeSubId;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => {
                          void window.watchTogether.player.setSubTrack(t.id);
                          setOpenPopover(null);
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[#262626] ${
                          selected ? 'text-[#F5F5F5]' : 'text-[#A8A8A8]'
                        }`}
                      >
                        <span className="truncate">
                          {t.title || t.lang || `Sub ${t.id}`}
                        </span>
                        {selected && <Check className="h-3.5 w-3.5 shrink-0 text-[#3DDC97]" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {hasTrackButtons && (canUseVoice || hasMoreMenu) && (
            <div className="mx-1 h-4 w-px bg-[#262626]" />
          )}

          {/* Room chat popover (works without joining voice) */}
          {chat.available && (
            <div className="relative">
              <button
                type="button"
                onClick={() => togglePopover('chat')}
                className={`relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
                  chatOpen
                    ? 'bg-[#1F1F1F] text-[#F5F5F5]'
                    : 'text-[#A8A8A8] hover:bg-[#1F1F1F] hover:text-[#F5F5F5]'
                }`}
                title={chat.unread > 0 ? `Room chat · ${chat.unread} unread` : 'Room chat'}
              >
                <MessageCircle className="h-4 w-4" />
                {!chatOpen && chat.unread > 0 && (
                  <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#3DDC97] px-1 text-[9.5px] font-semibold leading-none text-black">
                    {chat.unread > 99 ? '99+' : chat.unread}
                  </span>
                )}
              </button>
              {chatOpen && (
                <RoomChatPanel chat={chat} onReaction={voice.sendReaction} isMac={isMac} />
              )}
            </div>
          )}

          {/* Single-state VoiceCluster */}
          {canUseVoice && (
            <div className="flex items-center gap-1">
              {isInVoice ? (
                <>
                  {/* AvatarStack */}
                  <div className="mr-1 flex items-center -space-x-1.5">
                    {/* Self avatar (first, no "(You)") */}
                    <span
                      title={`${selfDisplayName}${voice.state.muted ? ' · Muted' : ''}`}
                      className={`relative flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border-2 bg-[#1F1F1F] text-[10px] font-medium text-[#F5F5F5] ${
                        voice.state.speaking && !voice.state.muted
                          ? 'border-[#3DDC97]'
                          : 'border-[#141414]'
                      }`}
                    >
                      {getInitial(selfDisplayName)}
                      {voice.state.muted && (
                        <span className="absolute -bottom-0.5 -right-0.5 flex h-3 w-3 items-center justify-center rounded-full bg-[#141414]">
                          <MicOff className="h-[10px] w-[10px] text-[#F2685A]" />
                        </span>
                      )}
                    </span>

                    {/* Remote peer avatars */}
                    {voice.state.peers.map((peer) => {
                      const peerName = formatDisplayName(peer.userName);
                      const connected = peer.connectionState === 'connected';
                      return (
                        <span
                          key={peer.peerId}
                          title={`${peerName} · ${peer.deviceName}${
                            !connected ? ` · ${peer.connectionState}` : ''
                          }`}
                          className={`relative flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border-2 bg-[#1F1F1F] text-[10px] font-medium ${
                            peer.speaking && !peer.muted
                              ? 'border-[#3DDC97]'
                              : 'border-[#141414]'
                          } ${connected ? 'text-[#F5F5F5]' : 'text-[#707070]'}`}
                        >
                          {getInitial(peerName)}
                          {peer.muted && (
                            <span className="absolute -bottom-0.5 -right-0.5 flex h-3 w-3 items-center justify-center rounded-full bg-[#141414]">
                              <MicOff className="h-[10px] w-[10px] text-[#F2685A]" />
                            </span>
                          )}
                        </span>
                      );
                    })}

                    {/* Waiting for partner placeholder when alone in voice */}
                    {voice.state.peers.length === 0 && (
                      <span
                        title="Waiting for partner"
                        className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border border-dashed border-[#262626] bg-[#141414]"
                      />
                    )}
                  </div>

                  {/* Mic toggle (32px ghost) */}
                  <button
                    type="button"
                    onClick={voice.toggleMuted}
                    className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-[#1F1F1F] ${
                      voice.state.muted ? 'text-[#F2685A]' : 'text-[#F5F5F5]'
                    }`}
                    title={voice.state.muted ? 'Unmute microphone' : 'Mute microphone'}
                  >
                    {voice.state.muted ? (
                      <MicOff className="h-4 w-4" />
                    ) : (
                      <Mic className="h-4 w-4" />
                    )}
                  </button>

                  {/* Voice settings popover trigger (32px ghost) */}
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => togglePopover('voice')}
                      className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
                        openPopover === 'voice'
                          ? 'bg-[#1F1F1F] text-[#F5F5F5]'
                          : 'text-[#A8A8A8] hover:bg-[#1F1F1F] hover:text-[#F5F5F5]'
                      }`}
                      title="Voice settings"
                    >
                      <SlidersHorizontal className="h-4 w-4" />
                    </button>

                    {openPopover === 'voice' && (
                      <div className="absolute bottom-full right-0 z-40 mb-2 w-80 rounded-xl border border-[#262626] bg-[#1F1F1F] p-4">
                        <div className="mb-3 flex items-center justify-between">
                          <span className="text-xs font-semibold text-[#F5F5F5]">
                            Voice settings
                          </span>
                          <div className="flex items-center gap-1">
                            {VOICE_REACTIONS.map((reaction) => (
                              <button
                                key={reaction.id}
                                type="button"
                                onClick={() => voice.sendReaction(reaction.id)}
                                className="flex h-6 w-6 items-center justify-center rounded-md text-xs transition-colors hover:bg-[#2A2A2A]"
                                title={`${reaction.label} (${isMac ? `⌥${reaction.slot}` : `Alt+${reaction.slot}`})`}
                              >
                                {reaction.emoji}
                              </button>
                            ))}
                          </div>
                        </div>

                        {/* Voice Volume 0–200% */}
                        <div className="mb-3.5">
                          <div className="mb-1.5 flex items-center justify-between text-[11px]">
                            <span className="flex items-center gap-1.5 text-[#A8A8A8]">
                              {volumePercent === 0 ? (
                                <VolumeX className="h-3.5 w-3.5 text-[#707070]" />
                              ) : (
                                <Volume2 className="h-3.5 w-3.5 text-[#3DDC97]" />
                              )}
                              Voice volume
                            </span>
                            <span
                              className={`tabular-nums font-medium ${
                                volumePercent > 100 ? 'text-[#3DDC97]' : 'text-[#F5F5F5]'
                              }`}
                            >
                              {volumePercent}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={200}
                            step={5}
                            value={volumePercent}
                            onChange={(e) => voice.setVolume(Number(e.target.value) / 100)}
                            className="h-1.5 w-full cursor-pointer accent-[#3DDC97]"
                          />
                          <div className="mt-1 flex justify-end text-[10px] text-[#707070]">
                            <button
                              type="button"
                              onClick={() => voice.setVolume(1)}
                              className="transition-colors hover:text-[#3DDC97]"
                            >
                              Reset to 100%
                            </button>
                          </div>
                        </div>

                        {/* Auto-duck movie audio while partner speaks */}
                        <label className="mb-3.5 flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-[#262626] bg-black px-2.5 py-2">
                          <div className="min-w-0">
                            <div className="text-[11px] font-medium text-[#F5F5F5]">
                              Auto-duck movie while speaking
                            </div>
                            <div className="text-[10px] text-[#707070]">
                              Smoothly lowers mpv volume ~33% when partner talks
                            </div>
                          </div>
                          <input
                            type="checkbox"
                            checked={voice.autoDuckEnabled}
                            onChange={(e) => void voice.setAutoDuckEnabled(e.target.checked)}
                            className="h-3.5 w-3.5 shrink-0 accent-[#3DDC97]"
                          />
                        </label>

                        {/* Microphone Selector */}
                        <div className="mb-3">
                          <label className="mb-1 block text-[11px] text-[#A8A8A8]">
                            Microphone
                          </label>
                          <select
                            value={voice.state.inputDeviceId}
                            onChange={(e) => void voice.setInputDevice(e.target.value)}
                            className="w-full rounded-lg border border-[#262626] bg-black px-2.5 py-1.5 text-xs text-[#F5F5F5] outline-none focus:border-[#3DDC97]"
                          >
                            <option value="">System Default</option>
                            {voice.devices.inputs.map((dev, idx) => (
                              <option key={dev.deviceId || `in-${idx}`} value={dev.deviceId}>
                                {dev.label || `Microphone ${idx + 1}`}
                              </option>
                            ))}
                          </select>
                        </div>

                        {/* Output Device Selector */}
                        <div>
                          <label className="mb-1 block text-[11px] text-[#A8A8A8]">
                            Output device
                          </label>
                          {sinkIdSupported ? (
                            <select
                              value={voice.state.outputDeviceId}
                              onChange={(e) => void voice.setOutputDevice(e.target.value)}
                              className="w-full rounded-lg border border-[#262626] bg-black px-2.5 py-1.5 text-xs text-[#F5F5F5] outline-none focus:border-[#3DDC97]"
                            >
                              <option value="">System Default</option>
                              {voice.devices.outputs.map((dev, idx) => (
                                <option key={dev.deviceId || `out-${idx}`} value={dev.deviceId}>
                                  {dev.label || `Speaker ${idx + 1}`}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <div className="rounded-lg border border-[#262626] bg-black px-2.5 py-1.5 text-[11px] text-[#707070]">
                              Uses system default audio output
                            </div>
                          )}
                        </div>

                        {/* Subtle 1-line in-player shortcut legend */}
                        <div className="mt-3 border-t border-[#262626] pt-2.5 text-[10px] leading-relaxed text-[#707070]">
                          <span className="font-medium text-[#A8A8A8]">In mpv:</span>{' '}
                          {shortcutLegend}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Leave voice (32px ghost) */}
                  <button
                    type="button"
                    onClick={voice.leaveVoice}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-[#A8A8A8] transition-colors hover:bg-[#1F1F1F] hover:text-[#F2685A]"
                    title="Leave voice chat"
                  >
                    <PhoneOff className="h-4 w-4" />
                  </button>
                </>
              ) : isConnectingVoice ? (
                <button
                  type="button"
                  onClick={voice.leaveVoice}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-[#A8A8A8] transition-colors hover:bg-[#1F1F1F] hover:text-[#F5F5F5]"
                  title="Connecting… click to cancel"
                >
                  <Loader2 className="h-4 w-4 animate-spin" />
                </button>
              ) : voice.roomPeers.length > 0 ? (
                <button
                  type="button"
                  onClick={() => void voice.joinVoice()}
                  className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-[#F5F5F5] transition-colors hover:bg-[#1F1F1F]"
                  title={formatVoicePresenceLabel(voice.roomPeers.map((p) => p.userName))}
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#3DDC97]" />
                  <Mic className="h-4 w-4 shrink-0 text-[#A8A8A8]" />
                  <span>{joinVoiceLabel}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void voice.joinVoice()}
                  className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-[#A8A8A8] transition-colors hover:bg-[#1F1F1F] hover:text-[#F5F5F5]"
                  title="Join room voice chat"
                >
                  <Mic className="h-4 w-4 shrink-0" />
                  <span>Voice</span>
                </button>
              )}
            </div>
          )}

          {canUseVoice && hasMoreMenu && <div className="mx-1 h-4 w-px bg-[#262626]" />}

          {/* More ⋯ menu */}
          {hasMoreMenu && (
            <div className="relative">
              <button
                type="button"
                onClick={() => togglePopover('more')}
                className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
                  openPopover === 'more'
                    ? 'bg-[#1F1F1F] text-[#F5F5F5]'
                    : 'text-[#A8A8A8] hover:bg-[#1F1F1F] hover:text-[#F5F5F5]'
                }`}
                title="More actions"
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>

              {openPopover === 'more' && (
                <div className="absolute bottom-full right-0 z-40 mb-2 w-44 rounded-xl border border-[#262626] bg-[#1F1F1F] p-1.5">
                  {syncPlay.inGroup && (
                    <button
                      type="button"
                      onClick={() => {
                        setOpenPopover(null);
                        voice.leaveVoice();
                        void window.watchTogether.syncPlay.leaveGroup();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[#F5F5F5] transition-colors hover:bg-[#262626] hover:text-[#F2685A]"
                    >
                      <LogOut className="h-3.5 w-3.5 shrink-0" />
                      <span>Leave room</span>
                    </button>
                  )}

                  {player.running && (
                    <button
                      type="button"
                      onClick={() => {
                        setOpenPopover(null);
                        void window.watchTogether.player.stop();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[#F5F5F5] transition-colors hover:bg-[#262626] hover:text-[#F2685A]"
                    >
                      <Square className="h-3.5 w-3.5 shrink-0 fill-current" />
                      <span>Stop player</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
