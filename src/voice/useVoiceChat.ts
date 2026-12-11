import { useCallback, useEffect, useRef, useState } from 'react';
import type { SyncPlayState } from '../../shared/types';
import type { VoicePeerInfo } from '../../shared/voice';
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
  joinVoice: () => Promise<void>;
  leaveVoice: () => void;
  toggleMuted: () => void;
  setVolume: (volume: number) => void;
  setInputDevice: (deviceId: string) => Promise<void>;
  setOutputDevice: (deviceId: string) => Promise<void>;
  refreshDevices: () => Promise<void>;
}

export function useVoiceChat(opts: {
  syncPlay: SyncPlayState;
  offline: boolean;
  authenticated: boolean;
  onToast?: (message: string) => void;
}): VoiceController {
  const { syncPlay, offline, authenticated, onToast } = opts;
  const clientRef = useRef<VoiceChatClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new VoiceChatClient();
  }

  const [state, setState] = useState<VoiceClientState>(() => clientRef.current!.getState());
  const [roomPeers, setRoomPeers] = useState<VoicePeerInfo[]>([]);
  const [devices, setDevices] = useState<AudioDeviceList>({ inputs: [], outputs: [] });

  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  useEffect(() => {
    const client = clientRef.current!;
    const unsubscribe = client.subscribe(setState);

    const handleBeforeUnload = () => {
      client.leave();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      unsubscribe();
      client.leave();
    };
  }, []);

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
    clientRef.current!.toggleMuted();
  }, []);

  const setVolume = useCallback((volume: number) => {
    clientRef.current!.setVolume(volume);
  }, []);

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
    joinVoice,
    leaveVoice,
    toggleMuted,
    setVolume,
    setInputDevice,
    setOutputDevice,
    refreshDevices,
  };
}
