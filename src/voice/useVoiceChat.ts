import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createInactiveMpvHudVoiceState,
  MPV_HUD_VOLUME_STEP_PCT,
  type MpvHudAction,
  type MpvHudVoiceState,
} from '../../shared/mpv-hud';
import { formatDisplayName } from '../../shared/syncplay-enrichment';
import type { SyncPlayState } from '../../shared/types';
import {
  getVoiceReactionById,
  getVoiceReactionBySlot,
  type VoicePeerInfo,
  type VoiceReactionId,
} from '../../shared/voice';
import { getAppClientId } from './client-id';
import { presentIncomingReaction } from './reaction-presenter';
import {
  fetchVoiceRoomPeers,
  VoiceChatClient,
  type AudioDeviceList,
  type VoiceClientState,
} from './VoiceChatClient';

const PRESENCE_POLL_INTERVAL_MS = 8_000;

export interface VoiceController {
  state: VoiceClientState;
  roomPeers: VoicePeerInfo[];
  devices: AudioDeviceList;
  autoDuckEnabled: boolean;
  setAutoDuckEnabled: (enabled: boolean) => Promise<void>;
  joinVoice: () => Promise<void>;
  leaveVoice: () => void;
  toggleMuted: () => void;
  setVolume: (volume: number) => void;
  sendReaction: (slotOrId: number | VoiceReactionId) => void;
  setInputDevice: (deviceId: string) => Promise<void>;
  setOutputDevice: (deviceId: string) => Promise<void>;
  refreshDevices: () => Promise<void>;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

function buildHudVoiceState(state: VoiceClientState): MpvHudVoiceState {
  if (state.status !== 'connected') {
    return createInactiveMpvHudVoiceState();
  }
  const activeSpeaker = state.peers.find((p) => !p.muted && p.speaking);
  const connectedPeer = state.peers.find((p) => p.connectionState === 'connected');
  const primaryPeer = activeSpeaker ?? connectedPeer ?? state.peers[0];

  return {
    active: true,
    muted: state.muted,
    selfSpeaking: state.speaking,
    pttActive: state.pttActive,
    partnerName: primaryPeer ? formatDisplayName(primaryPeer.userName) || primaryPeer.userName : null,
    partnerConnected: state.peers.some((p) => p.connectionState === 'connected'),
    partnerMuted: primaryPeer ? primaryPeer.muted : false,
    partnerSpeaking: state.peers.some((p) => !p.muted && p.speaking),
    partnerCount: state.peers.length,
    voiceVolumePct: Math.round(state.volume * 100),
    duckingActive: false,
  };
}

export function useVoiceChat(opts: {
  syncPlay: SyncPlayState;
  offline: boolean;
  authenticated: boolean;
  currentUsername?: string;
  autoDuckEnabled: boolean;
  onSetAutoDuckEnabled: (enabled: boolean) => Promise<void> | void;
  onToast?: (message: string) => void;
  /** Sends a reaction over the always-on room channel; returns false when it is down. */
  sendRoomReaction?: (id: VoiceReactionId) => boolean;
}): VoiceController {
  const {
    syncPlay,
    offline,
    authenticated,
    currentUsername,
    autoDuckEnabled,
    onSetAutoDuckEnabled,
    onToast,
    sendRoomReaction,
  } = opts;
  const clientRef = useRef<VoiceChatClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new VoiceChatClient();
  }

  const [state, setState] = useState<VoiceClientState>(() => clientRef.current!.getState());
  const [roomPeers, setRoomPeers] = useState<VoicePeerInfo[]>([]);
  const [devices, setDevices] = useState<AudioDeviceList>({ inputs: [], outputs: [] });

  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const sendRoomReactionRef = useRef(sendRoomReaction);
  sendRoomReactionRef.current = sendRoomReaction;

  const currentUsernameRef = useRef(currentUsername);
  currentUsernameRef.current = currentUsername;

  const prevStatusRef = useRef(state.status);
  const prevPeersRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    const client = clientRef.current!;
    const unsubscribe = client.subscribe(setState);

    // Only fires for reactions relayed over the voice socket (older companion servers, or while
    // the room channel is down); the server otherwise delivers them on the room channel.
    const unsubscribeReactions = client.subscribeReactions((evt) => {
      presentIncomingReaction(evt, onToastRef.current);
    });

    const unsubscribePartnerAudio = client.subscribePartnerAudio((sample) => {
      void window.watchTogether.voice.reportPartnerAudio(sample);
    });

    const handleBeforeUnload = () => {
      client.leave();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      unsubscribe();
      unsubscribeReactions();
      unsubscribePartnerAudio();
      client.leave();
    };
  }, []);

  // Push voice HUD pill state & peer join/leave toasts to mpv
  useEffect(() => {
    void window.watchTogether.voice.syncHudState(buildHudVoiceState(state));

    const prevStatus = prevStatusRef.current;
    prevStatusRef.current = state.status;

    if (state.status !== 'connected') {
      prevPeersRef.current = new Map();
      return;
    }

    const nextPeers = new Map<string, string>();
    for (const p of state.peers) {
      nextPeers.set(p.peerId, formatDisplayName(p.userName) || p.userName);
    }

    if (prevStatus !== 'connected') {
      const names = Array.from(new Set(nextPeers.values()));
      void window.watchTogether.voice.pushHudToast({
        text: names.length > 0 ? `Voice connected · ${names.join(', ')}` : 'Voice connected',
        tone: 'accent',
      });
      prevPeersRef.current = nextPeers;
      return;
    }

    const prevPeers = prevPeersRef.current;
    for (const [peerId, name] of nextPeers.entries()) {
      if (!prevPeers.has(peerId)) {
        void window.watchTogether.voice.pushHudToast({
          text: `${name} joined voice`,
          tone: 'accent',
        });
      }
    }
    for (const [peerId, name] of prevPeers.entries()) {
      if (!nextPeers.has(peerId)) {
        void window.watchTogether.voice.pushHudToast({
          text: `${name} left voice`,
          tone: 'info',
        });
      }
    }
    prevPeersRef.current = nextPeers;
  }, [state]);

  // Automatically leave voice if user leaves SyncPlay room, logs out, goes offline, or switches rooms
  useEffect(() => {
    const client = clientRef.current!;
    const current = client.getState();
    const shouldBeDetached =
      !authenticated ||
      offline ||
      !syncPlay.inGroup ||
      !syncPlay.groupId ||
      (current.roomId !== null && current.roomId !== syncPlay.groupId);

    if (shouldBeDetached && (current.status === 'connected' || current.status === 'connecting')) {
      client.leave();
    }
    if (!syncPlay.inGroup || !syncPlay.groupId || offline || !authenticated) {
      setRoomPeers([]);
    }
  }, [authenticated, offline, syncPlay.inGroup, syncPlay.groupId]);

  // Poll GET /api/voice/rooms every 8s when in a SyncPlay group and not currently in voice
  useEffect(() => {
    if (
      !authenticated ||
      offline ||
      !syncPlay.inGroup ||
      !syncPlay.groupId ||
      state.status === 'connected' ||
      state.status === 'connecting'
    ) {
      return;
    }

    let cancelled = false;
    const roomId = syncPlay.groupId;

    const poll = async () => {
      try {
        const cfg = await window.watchTogether.voice.getConfig();
        if (cancelled || !cfg.jellyfinToken || !cfg.transcoderUrl) return;
        const peers = await fetchVoiceRoomPeers(cfg.transcoderUrl, cfg.jellyfinToken, roomId);
        if (!cancelled && peers !== null) {
          setRoomPeers(peers);
        }
      } catch {
        // Ignore transient poll failures
      }
    };

    void poll();
    const timer = setInterval(() => {
      void poll();
    }, PRESENCE_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [authenticated, offline, syncPlay.inGroup, syncPlay.groupId, state.status]);

  const refreshDevices = useCallback(async () => {
    try {
      const list = await VoiceChatClient.listAudioDevices();
      setDevices(list);
    } catch {
      // ignore enumeration errors
    }
  }, []);

  // Keep device list synced when devices are plugged/unplugged (e.g. earphones)
  useEffect(() => {
    if (!navigator.mediaDevices?.addEventListener) return;
    const onDeviceChange = () => {
      void refreshDevices();
    };
    navigator.mediaDevices.addEventListener('devicechange', onDeviceChange);
    return () => {
      navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange);
    };
  }, [refreshDevices]);

  const sendReaction = useCallback((slotOrId: number | VoiceReactionId) => {
    const client = clientRef.current!;
    const current = client.getState();
    const preset =
      typeof slotOrId === 'number'
        ? getVoiceReactionBySlot(slotOrId)
        : getVoiceReactionById(slotOrId);
    if (!preset) return;

    // Prefer the room channel (works without the mic); fall back to the voice socket.
    const sentViaRoom = sendRoomReactionRef.current?.(preset.id) ?? false;
    if (!sentViaRoom) {
      if (current.status !== 'connected') {
        const text = 'Room chat is reconnecting — try again';
        void window.watchTogether.voice.pushHudToast({ text, tone: 'warn' });
        onToastRef.current?.(text);
        return;
      }
      client.sendReaction(preset.id);
    }
    const selfLabel = formatDisplayName(currentUsernameRef.current) || 'You';
    void window.watchTogether.voice.pushHudReaction({
      reactionId: preset.id,
      emoji: preset.emoji,
      label: preset.label,
      senderName: selfLabel,
      fromSelf: true,
    });
  }, []);

  const handleHudAction = useCallback(
    (action: MpvHudAction) => {
      const client = clientRef.current!;
      const current = client.getState();

      switch (action.type) {
        case 'mic-toggle': {
          if (current.status !== 'connected') {
            void window.watchTogether.voice.pushHudToast({
              text: 'Join voice chat first',
              tone: 'warn',
            });
            return;
          }
          const nextMuted = !current.muted;
          client.setMuted(nextMuted);
          void window.watchTogether.voice.pushHudToast({
            text: nextMuted ? 'Mic muted' : 'Mic live',
            tone: nextMuted ? 'muted' : 'accent',
          });
          return;
        }

        case 'ptt-down': {
          if (current.status !== 'connected') {
            void window.watchTogether.voice.pushHudToast({
              text: 'Join voice chat first',
              tone: 'warn',
            });
            return;
          }
          client.startPushToTalk();
          return;
        }

        case 'ptt-up': {
          client.endPushToTalk();
          return;
        }

        case 'voice-vol-delta': {
          const currentPct = Math.round(current.volume * 100);
          const nextPct = Math.max(0, Math.min(200, currentPct + action.deltaPct));
          client.setVolume(nextPct / 100);
          void window.watchTogether.voice.pushHudToast({
            text: `Partner volume ${nextPct}%`,
            tone: 'info',
          });
          return;
        }

        case 'reaction': {
          sendReaction(action.slot);
          return;
        }

        case 'hud-ready':
          return;
      }
    },
    [sendReaction],
  );

  // Subscribe to in-mpv hotkeys emitted from the bundled Lua HUD script
  useEffect(() => {
    return window.watchTogether.voice.onHudAction(handleHudAction);
  }, [handleHudAction]);

  // Also support the exact same Alt shortcuts when Watch Together window has focus
  useEffect(() => {
    if (state.status !== 'connected') return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (isEditableTarget(event.target)) return;

      const code = event.code;
      if (code === 'KeyM') {
        event.preventDefault();
        if (!event.repeat) handleHudAction({ type: 'mic-toggle' });
        return;
      }
      if (code === 'KeyV') {
        event.preventDefault();
        if (!event.repeat) handleHudAction({ type: 'ptt-down' });
        return;
      }
      if (code === 'ArrowUp') {
        event.preventDefault();
        handleHudAction({ type: 'voice-vol-delta', deltaPct: MPV_HUD_VOLUME_STEP_PCT });
        return;
      }
      if (code === 'ArrowDown') {
        event.preventDefault();
        handleHudAction({ type: 'voice-vol-delta', deltaPct: -MPV_HUD_VOLUME_STEP_PCT });
        return;
      }
      if (
        code === 'Digit1' ||
        code === 'Digit2' ||
        code === 'Digit3' ||
        code === 'Digit4' ||
        code === 'Digit5'
      ) {
        event.preventDefault();
        if (!event.repeat) {
          handleHudAction({
            type: 'reaction',
            slot: Number(code.slice(5)) as 1 | 2 | 3 | 4 | 5,
          });
        }
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'KeyV' || event.key === 'Alt') {
        if (clientRef.current?.getState().pttActive) {
          handleHudAction({ type: 'ptt-up' });
        }
      }
    };

    const onBlur = () => {
      if (clientRef.current?.getState().pttActive) {
        handleHudAction({ type: 'ptt-up' });
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [state.status, handleHudAction]);

  const joinVoice = useCallback(async () => {
    if (!syncPlay.inGroup || !syncPlay.groupId) return;
    try {
      const cfg = await window.watchTogether.voice.getConfig();
      if (!cfg.jellyfinToken) {
        onToastRef.current?.('Sign in to join voice chat');
        return;
      }
      if (!cfg.transcoderUrl) {
        onToastRef.current?.('Companion server URL is not configured');
        return;
      }
      await clientRef.current!.join({
        transcoderUrl: cfg.transcoderUrl,
        token: cfg.jellyfinToken,
        roomId: syncPlay.groupId,
        deviceName: cfg.deviceName,
        clientId: getAppClientId(),
      });
      setRoomPeers([]);
      void refreshDevices();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not join voice chat';
      onToastRef.current?.(message);
    }
  }, [syncPlay.inGroup, syncPlay.groupId, refreshDevices]);

  const leaveVoice = useCallback(() => {
    clientRef.current!.leave();
  }, []);

  const toggleMuted = useCallback(() => {
    const nextMuted = !clientRef.current!.getState().muted;
    clientRef.current!.setMuted(nextMuted);
    void window.watchTogether.voice.pushHudToast({
      text: nextMuted ? 'Mic muted' : 'Mic live',
      tone: nextMuted ? 'muted' : 'accent',
    });
  }, []);

  const setVolume = useCallback((volume: number) => {
    clientRef.current!.setVolume(volume);
  }, []);

  const setAutoDuckEnabled = useCallback(
    async (enabled: boolean) => {
      await onSetAutoDuckEnabled(enabled);
      if (clientRef.current!.getState().status === 'connected') {
        void window.watchTogether.voice.pushHudToast({
          text: enabled ? 'Auto-ducking on' : 'Auto-ducking off',
          tone: enabled ? 'accent' : 'info',
        });
      }
    },
    [onSetAutoDuckEnabled],
  );

  const setInputDevice = useCallback(async (deviceId: string) => {
    try {
      await clientRef.current!.setInputDevice(deviceId);
    } catch (err) {
      onToastRef.current?.(
        err instanceof Error ? err.message : 'Could not switch microphone',
      );
    }
  }, []);

  const setOutputDevice = useCallback(async (deviceId: string) => {
    try {
      await clientRef.current!.setOutputDevice(deviceId);
    } catch (err) {
      onToastRef.current?.(
        err instanceof Error ? err.message : 'Could not switch output device',
      );
    }
  }, []);

  return {
    state,
    roomPeers,
    devices,
    autoDuckEnabled,
    setAutoDuckEnabled,
    joinVoice,
    leaveVoice,
    toggleMuted,
    setVolume,
    sendReaction,
    setInputDevice,
    setOutputDevice,
    refreshDevices,
  };
}
