import React, { useEffect, useRef, useState } from 'react';
import {
  AudioLines,
  Check,
  Headphones,
  Loader2,
  LogOut,
  Mic,
  MicOff,
  Pause,
  PhoneOff,
  Play,
  SlidersHorizontal,
  Square,
  Subtitles,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { formatDuration } from '../../shared/format';
import { formatDisplayName, getRoomLocalCopyBadge } from '../../shared/syncplay-enrichment';
import type { DownloadEntry, PlayerState, SyncPlayState } from '../../shared/types';
import type { VoiceController } from '../voice/useVoiceChat';

interface SyncPlayBarProps {
  player: PlayerState;
  syncPlay: SyncPlayState;
  downloads: DownloadEntry[];
  currentUsername?: string;
  offline?: boolean;
  voice: VoiceController;
}

function formatVoicePresenceLabel(names: string[]): string {
  const formatted = Array.from(
    new Set(names.map((n) => formatDisplayName(n)).filter(Boolean)),
  );
  if (formatted.length === 0) return 'Voice active';
  if (formatted.length === 1) return `${formatted[0]} in voice`;
  if (formatted.length === 2) return `${formatted[0]} & ${formatted[1]} in voice`;
  return `${formatted[0]} +${formatted.length - 1} in voice`;
}

export const SyncPlayBar: React.FC<SyncPlayBarProps> = ({
  player,
  syncPlay,
  downloads,
  currentUsername,
  offline = false,
  voice,
}) => {
  const [voiceSettingsOpen, setVoiceSettingsOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const isInVoice = voice.state.status === 'connected';
  const isConnectingVoice = voice.state.status === 'connecting';
  const canUseVoice = syncPlay.inGroup && !offline;

  useEffect(() => {
    if (!isInVoice) {
      setVoiceSettingsOpen(false);
    }
  }, [isInVoice]);

  const { refreshDevices } = voice;

  useEffect(() => {
    if (!voiceSettingsOpen) return;
    void refreshDevices();

    const onMouseDown = (event: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        setVoiceSettingsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setVoiceSettingsOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [voiceSettingsOpen, refreshDevices]);

  if (!player.running && !syncPlay.inGroup) return null;

  const audioTracks = player.tracks.filter((t) => t.type === 'audio');
  const subTracks = player.tracks.filter((t) => t.type === 'sub');
  const title = player.itemTitle || syncPlay.currentItemTitle || 'Waiting for media…';
  const localCopyBadge = syncPlay.inGroup
    ? getRoomLocalCopyBadge(syncPlay.currentItemId, downloads)
    : null;

  const showVoiceStrip =
    canUseVoice && (isInVoice || isConnectingVoice || voice.roomPeers.length > 0);
  const volumePercent = Math.round(voice.state.volume * 100);
  const selfDisplayName = formatDisplayName(currentUsername) || 'You';
  const sinkIdSupported =
    typeof HTMLMediaElement !== 'undefined' &&
    'setSinkId' in HTMLMediaElement.prototype;

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Number(e.target.value);
    if (Number.isFinite(val)) {
      void window.watchTogether.player.seek(val);
    }
  };

  return (
    <div className="border-t border-[#242424] bg-[#141414] px-5 py-3">
      {/* Slim Voice Chat Strip (shown when in voice, connecting, or when someone else is in voice) */}
      {showVoiceStrip && (
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-[#222222] pb-2.5">
          {isInVoice ? (
            <>
              {/* Peer chips with live speaking & mute indicators */}
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#3DDC97]">
                  <Headphones className="h-3.5 w-3.5" />
                  Voice
                </span>

                {/* Self chip */}
                <span
                  title="You"
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                    voice.state.muted
                      ? 'border-[#3D2424] bg-black text-[#9A9A9A]'
                      : voice.state.speaking
                        ? 'border-[#3DDC97] bg-[#0D261B] text-[#F5F5F5] ring-1 ring-[#3DDC97]/40'
                        : 'border-[#2A2A2A] bg-black text-[#CCCCCC]'
                  }`}
                >
                  {voice.state.muted ? (
                    <MicOff className="h-3 w-3 text-[#F28B82]" />
                  ) : (
                    <span
                      className={`h-2 w-2 rounded-full ${
                        voice.state.speaking
                          ? 'bg-[#3DDC97] ring-2 ring-[#3DDC97]/30'
                          : 'bg-[#444444]'
                      }`}
                    />
                  )}
                  <span className="max-w-[120px] truncate font-medium">{selfDisplayName}</span>
                  <span className="text-[10px] text-[#777777]">(You)</span>
                </span>

                {/* Remote peer chips */}
                {voice.state.peers.map((peer) => (
                  <span
                    key={peer.peerId}
                    title={`${peer.deviceName}${peer.connectionState !== 'connected' ? ` · ${peer.connectionState}` : ''}`}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                      peer.muted
                        ? 'border-[#3D2424] bg-black text-[#9A9A9A]'
                        : peer.speaking
                          ? 'border-[#3DDC97] bg-[#0D261B] text-[#F5F5F5] ring-1 ring-[#3DDC97]/40'
                          : 'border-[#2A2A2A] bg-black text-[#CCCCCC]'
                    }`}
                  >
                    {peer.muted ? (
                      <MicOff className="h-3 w-3 text-[#F28B82]" />
                    ) : (
                      <span
                        className={`h-2 w-2 rounded-full ${
                          peer.speaking
                            ? 'bg-[#3DDC97] ring-2 ring-[#3DDC97]/30'
                            : peer.connectionState === 'connected'
                              ? 'bg-[#555555]'
                              : 'bg-[#E6C56B]'
                        }`}
                      />
                    )}
                    <span className="max-w-[120px] truncate font-medium">
                      {formatDisplayName(peer.userName)}
                    </span>
                  </span>
                ))}

                {voice.state.peers.length === 0 && (
                  <span className="text-[11px] text-[#777777]">
                    Waiting for partner to join voice…
                  </span>
                )}
              </div>

              {/* Voice Controls: Mute/Unmute, Voice Settings Popover, Leave Voice */}
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={voice.toggleMuted}
                  className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                    voice.state.muted
                      ? 'border-[#6B2A2A] bg-[#1F1010] text-[#F28B82] hover:border-[#8C3636]'
                      : 'border-[#2E2E2E] bg-black text-[#F5F5F5] hover:border-[#3DDC97]'
                  }`}
                  title={voice.state.muted ? 'Unmute microphone' : 'Mute microphone'}
                >
                  {voice.state.muted ? (
                    <>
                      <MicOff className="h-3.5 w-3.5" />
                      Unmute
                    </>
                  ) : (
                    <>
                      <Mic className="h-3.5 w-3.5 text-[#3DDC97]" />
                      Mute
                    </>
                  )}
                </button>

                {/* Voice Settings Popover */}
                <div className="relative" ref={popoverRef}>
                  <button
                    type="button"
                    onClick={() => setVoiceSettingsOpen((open) => !open)}
                    className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-xs transition-colors ${
                      voiceSettingsOpen
                        ? 'border-[#3DDC97] bg-[#0D261B] text-[#3DDC97]'
                        : 'border-[#2E2E2E] bg-black text-[#CCCCCC] hover:border-[#3DDC97] hover:text-[#F5F5F5]'
                    }`}
                    title="Voice settings"
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                  </button>

                  {voiceSettingsOpen && (
                    <div className="absolute bottom-full right-0 z-40 mb-2 w-72 rounded-xl border border-[#2A2A2A] bg-[#141414] p-4 shadow-2xl">
                      <div className="mb-3 flex items-center justify-between">
                        <span className="text-xs font-semibold text-[#F5F5F5]">
                          Voice Settings
                        </span>
                        <span className="text-[10px] text-[#777777]">WebRTC Audio</span>
                      </div>

                      {/* Voice Volume 0–200% */}
                      <div className="mb-3.5">
                        <div className="mb-1.5 flex items-center justify-between text-[11px]">
                          <span className="flex items-center gap-1.5 text-[#CCCCCC]">
                            {volumePercent === 0 ? (
                              <VolumeX className="h-3.5 w-3.5 text-[#777777]" />
                            ) : (
                              <Volume2 className="h-3.5 w-3.5 text-[#3DDC97]" />
                            )}
                            Voice Volume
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
                        <div className="mt-1 flex items-center justify-between text-[10px] text-[#666666]">
                          <span>0%</span>
                          <button
                            type="button"
                            onClick={() => voice.setVolume(1)}
                            className="hover:text-[#3DDC97]"
                          >
                            100%
                          </button>
                          <span>200%</span>
                        </div>
                      </div>

                      {/* Microphone Selector */}
                      <div className="mb-3">
                        <label className="mb-1 block text-[11px] text-[#9A9A9A]">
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
                        <label className="mb-1 block text-[11px] text-[#9A9A9A]">
                          Output Device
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
                          <div className="rounded-lg border border-[#242424] bg-black px-2.5 py-1.5 text-[11px] text-[#777777]">
                            Uses system default audio output
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={voice.leaveVoice}
                  className="flex items-center gap-1 rounded-lg border border-[#2E2E2E] bg-black px-2.5 py-1 text-xs text-[#CCCCCC] hover:border-[#6B2A2A] hover:text-[#F28B82]"
                  title="Leave voice chat"
                >
                  <PhoneOff className="h-3.5 w-3.5" />
                  Leave Voice
                </button>
              </div>
            </>
          ) : isConnectingVoice ? (
            <>
              <div className="flex items-center gap-2 text-xs text-[#CCCCCC]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#3DDC97]" />
                <span>Connecting to voice…</span>
              </div>
              <button
                type="button"
                onClick={voice.leaveVoice}
                className="flex items-center gap-1 rounded-lg border border-[#2E2E2E] bg-black px-2.5 py-1 text-xs text-[#CCCCCC] hover:border-[#6B2A2A] hover:text-[#F28B82]"
              >
                <PhoneOff className="h-3.5 w-3.5" />
                Cancel
              </button>
            </>
          ) : (
            <>
              {/* Subtle presence banner when partner is already in voice */}
              <div className="flex items-center gap-2 text-xs">
                <span className="h-2 w-2 rounded-full bg-[#3DDC97]" />
                <span className="font-medium text-[#3DDC97]">
                  {formatVoicePresenceLabel(voice.roomPeers.map((p) => p.userName))}
                </span>
                {voice.roomPeers[0]?.deviceName && (
                  <span className="text-[11px] text-[#777777]">
                    · {voice.roomPeers[0].deviceName}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => void voice.joinVoice()}
                className="flex items-center gap-1.5 rounded-lg bg-[#3DDC97] px-3 py-1 text-xs font-semibold text-black hover:bg-[#2EC584]"
              >
                <Headphones className="h-3.5 w-3.5" />
                Join Voice
              </button>
            </>
          )}
        </div>
      )}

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

        {/* Right: Audio / Sub track switchers + Voice Join (idle) + Leave / Stop */}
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

          {canUseVoice && !showVoiceStrip && (
            <button
              type="button"
              onClick={() => void voice.joinVoice()}
              className="flex items-center gap-1.5 rounded-lg border border-[#2E2E2E] bg-black px-2.5 py-1.5 text-xs text-[#CCCCCC] hover:border-[#3DDC97] hover:text-[#3DDC97]"
              title="Join room voice chat"
            >
              <Headphones className="h-3.5 w-3.5" />
              Join Voice
            </button>
          )}

          {syncPlay.inGroup && (
            <button
              type="button"
              onClick={() => {
                voice.leaveVoice();
                void window.watchTogether.syncPlay.leaveGroup();
              }}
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
