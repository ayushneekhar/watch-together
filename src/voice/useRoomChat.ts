import { useCallback, useEffect, useRef, useState } from 'react';
import { formatDisplayName } from '../../shared/syncplay-enrichment';
import type { SyncPlayState } from '../../shared/types';
import { getVoiceReactionById, type VoiceReactionId } from '../../shared/voice';
import { getAppClientId } from './client-id';
import { presentIncomingReaction } from './reaction-presenter';
import { RoomChannelClient, type RoomChannelStatus } from './RoomChannelClient';

const MAX_ENTRIES = 200;
const ACK_TIMEOUT_MS = 8_000;

export type RoomChatEntry =
  | {
      kind: 'message';
      key: string;
      userName: string;
      text: string;
      sentAt: string;
      fromSelf: boolean;
      status: 'sending' | 'sent' | 'failed';
      clientMsgId?: string;
    }
  | {
      kind: 'reaction';
      key: string;
      userName: string;
      emoji: string;
      label: string;
      sentAt: string;
      fromSelf: boolean;
    };

export interface RoomChatController {
  /** In a SyncPlay room and online, so chat can be used. */
  available: boolean;
  status: RoomChannelStatus;
  entries: RoomChatEntry[];
  unread: number;
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Returns false when the text is empty or the room channel is not connected. */
  sendMessage: (text: string) => boolean;
  /** Sends a preset reaction over the room channel; false if the channel is down. */
  sendReaction: (id: VoiceReactionId) => boolean;
}

function appendEntry(list: RoomChatEntry[], entry: RoomChatEntry): RoomChatEntry[] {
  const next = list.length >= MAX_ENTRIES ? list.slice(list.length - MAX_ENTRIES + 1) : list.slice();
  next.push(entry);
  return next;
}

export function useRoomChat(opts: {
  syncPlay: SyncPlayState;
  offline: boolean;
  authenticated: boolean;
  currentUsername?: string;
  onToast?: (message: string) => void;
}): RoomChatController {
  const { syncPlay, offline, authenticated, currentUsername, onToast } = opts;
  const clientRef = useRef<RoomChannelClient | null>(null);
  if (!clientRef.current) clientRef.current = new RoomChannelClient();

  const [status, setStatus] = useState<RoomChannelStatus>('idle');
  const [entries, setEntries] = useState<RoomChatEntry[]>([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpenState] = useState(false);

  const openRef = useRef(open);
  openRef.current = open;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const usernameRef = useRef(currentUsername);
  usernameRef.current = currentUsername;
  const ackTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  /** Own messages awaiting their ack, shown on the mpv HUD once delivered. */
  const pendingTexts = useRef(new Map<string, string>());

  const available = authenticated && !offline && syncPlay.inGroup && Boolean(syncPlay.groupId);

  const markMessage = useCallback((clientMsgId: string, status: 'sent' | 'failed') => {
    const timer = ackTimers.current.get(clientMsgId);
    if (timer) clearTimeout(timer);
    ackTimers.current.delete(clientMsgId);
    const text = pendingTexts.current.get(clientMsgId);
    pendingTexts.current.delete(clientMsgId);
    if (status === 'sent' && text !== undefined) {
      void window.watchTogether.voice.pushHudChat({
        senderName: formatDisplayName(usernameRef.current) || 'You',
        text,
        fromSelf: true,
      });
    } else if (text !== undefined) {
      void window.watchTogether.voice.pushHudToast({ text: 'Message not sent', tone: 'warn' });
    }
    setEntries((list) =>
      list.map((e) =>
        e.kind === 'message' && e.clientMsgId === clientMsgId && e.status === 'sending'
          ? { ...e, status }
          : e,
      ),
    );
  }, []);

  useEffect(() => {
    const client = clientRef.current!;
    const timers = ackTimers.current;
    const texts = pendingTexts.current;
    const unsubscribe = client.subscribe((event) => {
      switch (event.type) {
        case 'status':
          setStatus(event.status);
          return;
        case 'chat': {
          const { message } = event;
          const senderName = formatDisplayName(message.userName) || message.userName;
          // The server never echoes a message to the app that sent it, so anything received is
          // from another app (even when two people share one Jellyfin account).
          setEntries((list) =>
            appendEntry(list, {
              kind: 'message',
              key: message.id,
              userName: senderName,
              text: message.text,
              sentAt: message.sentAt,
              fromSelf: false,
              status: 'sent',
            }),
          );
          if (!openRef.current) setUnread((n) => n + 1);
          void window.watchTogether.voice.pushHudChat({
            senderName,
            text: message.text,
            fromSelf: false,
          });
          return;
        }
        case 'chat-ack':
          markMessage(event.clientMsgId, 'sent');
          return;
        case 'chat-error':
          markMessage(event.clientMsgId, 'failed');
          onToastRef.current?.(event.message);
          return;
        case 'reaction': {
          const evt = event.event;
          presentIncomingReaction(evt, onToastRef.current);
          setEntries((list) =>
            appendEntry(list, {
              kind: 'reaction',
              key: `r-${evt.peerId}-${evt.sentAt}-${Math.random().toString(36).slice(2, 6)}`,
              userName: formatDisplayName(evt.userName) || evt.userName,
              emoji: evt.emoji,
              label: evt.label,
              sentAt: evt.sentAt,
              fromSelf: false,
            }),
          );
          return;
        }
      }
    });
    const handleBeforeUnload = () => client.disconnect();
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      unsubscribe();
      client.disconnect();
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      texts.clear();
    };
  }, [markMessage]);

  // Connect the room channel whenever we're in a SyncPlay room (mic or not); drop it on leave.
  const groupId = syncPlay.inGroup ? syncPlay.groupId : null;
  useEffect(() => {
    const client = clientRef.current!;
    if (!authenticated || offline || !groupId) {
      client.disconnect();
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const cfg = await window.watchTogether.voice.getConfig();
        if (cancelled || !cfg.jellyfinToken || !cfg.transcoderUrl) return;
        client.connect({
          transcoderUrl: cfg.transcoderUrl,
          token: cfg.jellyfinToken,
          roomId: groupId,
          deviceName: cfg.deviceName,
          clientId: getAppClientId(),
        });
      } catch {
        // config unavailable; stay idle until the next room change
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authenticated, offline, groupId]);

  // A different room starts a fresh conversation
  useEffect(() => {
    setEntries([]);
    setUnread(0);
  }, [groupId]);

  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    if (next) setUnread(0);
  }, []);

  const sendMessage = useCallback(
    (text: string): boolean => {
      const sent = clientRef.current!.sendChat(text);
      if (!sent) return false;
      setEntries((list) =>
        appendEntry(list, {
          kind: 'message',
          key: `c-${sent.clientMsgId}`,
          clientMsgId: sent.clientMsgId,
          userName: formatDisplayName(usernameRef.current) || 'You',
          text: sent.text,
          sentAt: new Date().toISOString(),
          fromSelf: true,
          status: 'sending',
        }),
      );
      pendingTexts.current.set(sent.clientMsgId, sent.text);
      ackTimers.current.set(
        sent.clientMsgId,
        setTimeout(() => markMessage(sent.clientMsgId, 'failed'), ACK_TIMEOUT_MS),
      );
      return true;
    },
    [markMessage],
  );

  // Messages typed inside mpv (Alt+C)
  useEffect(() => {
    return window.watchTogether.voice.onHudAction((action) => {
      if (action.type !== 'chat-send' || sendMessage(action.text)) return;
      void window.watchTogether.voice.pushHudToast({
        text: available
          ? 'Not sent: room chat is reconnecting'
          : 'Not sent: join a room to chat',
        tone: 'warn',
      });
    });
  }, [available, sendMessage]);

  const sendReaction = useCallback((id: VoiceReactionId): boolean => {
    const preset = getVoiceReactionById(id);
    if (!preset || !clientRef.current!.sendReaction(id)) return false;
    setEntries((list) =>
      appendEntry(list, {
        kind: 'reaction',
        key: `r-self-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        userName: formatDisplayName(usernameRef.current) || 'You',
        emoji: preset.emoji,
        label: preset.label,
        sentAt: new Date().toISOString(),
        fromSelf: true,
      }),
    );
    return true;
  }, []);

  return { available, status, entries, unread, open, setOpen, sendMessage, sendReaction };
}
