import {
  normalizeVoiceDeviceName,
  type VoiceReactionId,
} from './voice';

/**
 * Room channel: a lightweight WebSocket every Watch Together app opens while it is in a SyncPlay
 * room (no microphone needed). It carries room chat and reactions. It lives on the same companion
 * server as voice signaling but is a separate endpoint, so chat-only members never show up in
 * voice presence or receive WebRTC offers.
 */
export const ROOM_CHANNEL_WS_PATH = '/api/room/ws';
export const ROOM_CHAT_MAX_CHARS = 500;
export const ROOM_CHAT_RATE_WINDOW_MS = 10_000;
export const ROOM_CHAT_RATE_MAX = 12;
export const ROOM_CLIENT_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
export const ROOM_CHAT_CLIENT_MSG_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export interface RoomChatMessage {
  /** Server-assigned id */
  id: string;
  peerId: string;
  userId: string;
  userName: string;
  text: string;
  sentAt: string;
  clientMsgId?: string;
}

export type RoomChannelServerMessage =
  | { type: 'welcome'; peerId: string; roomId: string }
  | ({ type: 'chat' } & RoomChatMessage)
  | { type: 'chat-ack'; clientMsgId: string; id: string; sentAt: string }
  | {
      type: 'reaction';
      peerId: string;
      userId: string;
      userName: string;
      reactionId?: VoiceReactionId;
      emoji: string;
      sentAt: string;
    }
  | { type: 'error'; message: string; clientMsgId?: string }
  | { type: 'pong' };

export type RoomChannelClientMessage =
  | { type: 'chat'; text: string; clientMsgId: string }
  | { type: 'reaction'; reactionId?: VoiceReactionId; emoji: string }
  | { type: 'ping' };

/**
 * Collapse whitespace/newlines, drop control characters, trim, and cap at
 * ROOM_CHAT_MAX_CHARS code points. Returns null for empty or non-string input.
 */
export function normalizeRoomChatText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  if (chars.length <= ROOM_CHAT_MAX_CHARS) return cleaned;
  return chars.slice(0, ROOM_CHAT_MAX_CHARS).join('').trimEnd();
}

export function normalizeRoomClientId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return ROOM_CLIENT_ID_REGEX.test(trimmed) ? trimmed : null;
}

export function buildRoomChannelWsUrl(
  transcoderUrl: string,
  roomId: string,
  token: string,
  opts: { deviceName?: string; clientId?: string } = {},
): string {
  const base = transcoderUrl.trim().replace(/\/+$/, '');
  const url = new URL(`${base}${ROOM_CHANNEL_WS_PATH}`);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:') url.protocol = 'ws:';
  url.searchParams.set('roomId', roomId);
  url.searchParams.set('token', token);
  url.searchParams.set('deviceName', normalizeVoiceDeviceName(opts.deviceName));
  if (opts.clientId) url.searchParams.set('clientId', opts.clientId);
  return url.toString();
}

export interface RoomRelayPeer {
  peerId: string;
  /** `${userId}:${clientId}` when the app identified itself, else null */
  clientKey: string | null;
  mode: 'voice' | 'room';
}

/**
 * Pick who receives a reaction so every app instance sees it exactly once: room-channel
 * connections always receive it, while a voice connection is skipped when the same app instance
 * (same clientKey) also has a room-channel connection in the room. The sender's own app is
 * excluded. Voice-only clients (e.g. the PC Control Android app) keep receiving reactions.
 */
export function selectReactionRecipients(
  sender: Pick<RoomRelayPeer, 'peerId' | 'clientKey'>,
  peers: ReadonlyArray<RoomRelayPeer>,
): string[] {
  const roomClientKeys = new Set(
    peers.filter((p) => p.mode === 'room' && p.clientKey).map((p) => p.clientKey as string),
  );
  const out: string[] = [];
  for (const p of peers) {
    if (p.peerId === sender.peerId) continue;
    if (sender.clientKey && p.clientKey === sender.clientKey) continue;
    if (p.mode === 'voice' && p.clientKey && roomClientKeys.has(p.clientKey)) continue;
    out.push(p.peerId);
  }
  return out;
}

/** HH:MM in the user's locale for chat timestamps. */
export function formatRoomChatTime(iso: string, locale?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}
