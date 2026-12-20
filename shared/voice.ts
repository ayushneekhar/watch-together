export const VOICE_ROOM_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
export const VOICE_DEFAULT_DEVICE_NAME = 'Watch Together';
export const VOICE_MAX_DEVICE_NAME_LENGTH = 64;
export const VOICE_MAX_REACTION_EMOJI_BYTES = 16;

export const VOICE_ICE_SERVERS: ReadonlyArray<{ urls: string }> = [
  { urls: 'stun:stun.l.google.com:19302' },
];

export type VoiceSignalType = 'offer' | 'answer' | 'ice-candidate';

export type VoiceReactionId = 'laugh' | 'heart' | 'wow' | 'clap' | 'fire';

export interface VoiceReactionPreset {
  slot: 1 | 2 | 3 | 4 | 5;
  id: VoiceReactionId;
  emoji: string;
  label: string;
}

export const VOICE_REACTIONS: ReadonlyArray<VoiceReactionPreset> = [
  { slot: 1, id: 'laugh', emoji: '😂', label: 'Haha' },
  { slot: 2, id: 'heart', emoji: '❤️', label: 'Love' },
  { slot: 3, id: 'wow', emoji: '😮', label: 'Whoa' },
  { slot: 4, id: 'clap', emoji: '👏', label: 'Nice' },
  { slot: 5, id: 'fire', emoji: '🔥', label: 'Fire' },
];

export interface VoiceReactionEvent {
  peerId: string;
  userId: string;
  userName: string;
  reactionId?: VoiceReactionId;
  emoji: string;
  label: string;
  sentAt: string;
}

export interface VoicePeerInfo {
  peerId: string;
  userId: string;
  userName: string;
  deviceName: string;
  muted: boolean;
  speaking: boolean;
  joinedAt: string;
}

export interface VoiceIceCandidatePayload {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
}

export type VoiceServerMessage =
  | {
      type: 'welcome';
      peerId: string;
      roomId: string;
      peers: VoicePeerInfo[];
    }
  | {
      type: 'peer-joined';
      peer: VoicePeerInfo;
    }
  | {
      type: 'peer-left';
      peerId: string;
    }
  | {
      type: 'peer-state';
      peerId: string;
      muted: boolean;
      speaking: boolean;
    }
  | {
      type: 'reaction';
      peerId: string;
      userId: string;
      userName: string;
      reactionId?: VoiceReactionId;
      emoji: string;
      sentAt: string;
    }
  | {
      type: 'signal';
      fromPeerId: string;
      signalType: VoiceSignalType;
      sdp?: string;
      candidate?: VoiceIceCandidatePayload;
    }
  | {
      type: 'error';
      message: string;
    }
  | {
      type: 'pong';
    };

export type VoiceClientMessage =
  | {
      type: 'state';
      muted: boolean;
      speaking: boolean;
    }
  | {
      type: 'reaction';
      reactionId?: VoiceReactionId;
      emoji: string;
    }
  | {
      type: 'signal';
      toPeerId: string;
      signalType: VoiceSignalType;
      sdp?: string;
      candidate?: VoiceIceCandidatePayload;
    }
  | {
      type: 'ping';
    };

export interface VoiceRoomsResponse {
  rooms: Record<string, VoicePeerInfo[]>;
}

export interface VoiceConnectionConfig {
  transcoderUrl: string;
  jellyfinToken: string | null;
  deviceName: string;
}

export function isVoiceReactionId(value: unknown): value is VoiceReactionId {
  return (
    value === 'laugh' ||
    value === 'heart' ||
    value === 'wow' ||
    value === 'clap' ||
    value === 'fire'
  );
}

export function getVoiceReactionBySlot(slot: number): VoiceReactionPreset | null {
  if (!Number.isInteger(slot)) return null;
  return VOICE_REACTIONS.find((r) => r.slot === slot) ?? null;
}

export function getVoiceReactionById(id: unknown): VoiceReactionPreset | null {
  if (!isVoiceReactionId(id)) return null;
  return VOICE_REACTIONS.find((r) => r.id === id) ?? null;
}

export function normalizeVoiceReactionEmoji(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // Reject control characters or newlines anywhere in raw payload so ASS / OSD / logs stay safe
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bytes = new TextEncoder().encode(trimmed).length;
  if (bytes > VOICE_MAX_REACTION_EMOJI_BYTES) return null;
  return trimmed;
}

export function resolveVoiceReaction(input: {
  reactionId?: unknown;
  emoji?: unknown;
}): { reactionId?: VoiceReactionId; emoji: string; label: string } | null {
  const byId = getVoiceReactionById(input.reactionId);
  if (byId) {
    return {
      reactionId: byId.id,
      emoji: byId.emoji,
      label: byId.label,
    };
  }
  const emoji = normalizeVoiceReactionEmoji(input.emoji);
  if (!emoji) return null;
  const byEmoji = VOICE_REACTIONS.find(
    (r) => r.emoji === emoji || r.emoji.replace(/\uFE0F/g, '') === emoji.replace(/\uFE0F/g, ''),
  );
  if (byEmoji) {
    return {
      reactionId: byEmoji.id,
      emoji: byEmoji.emoji,
      label: byEmoji.label,
    };
  }
  return {
    emoji,
    label: '',
  };
}

export function normalizeVoiceRoomId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !VOICE_ROOM_ID_REGEX.test(trimmed)) return null;
  return trimmed;
}

export function normalizeVoiceDeviceName(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return VOICE_DEFAULT_DEVICE_NAME;
  const trimmed = raw.trim();
  if (!trimmed) return VOICE_DEFAULT_DEVICE_NAME;
  return trimmed.slice(0, VOICE_MAX_DEVICE_NAME_LENGTH);
}

/**
 * Standard UTF-8 lexicographical comparison so Watch Together and PC Control Android
 * agree identically on which peer creates the WebRTC offer (prevents SDP glare).
 */
export function compareUtf8Lexicographical(a: string, b: string): number {
  const enc = new TextEncoder();
  const bytesA = enc.encode(a);
  const bytesB = enc.encode(b);
  const len = Math.min(bytesA.length, bytesB.length);
  for (let i = 0; i < len; i++) {
    if (bytesA[i] !== bytesB[i]) {
      return bytesA[i] - bytesB[i];
    }
  }
  return bytesA.length - bytesB.length;
}

/**
 * Deterministic WebRTC initiator rule: the peer with `myPeerId > remotePeerId`
 * creates and sends the SDP offer; the other waits for the offer and replies with an answer.
 */
export function shouldInitiateWebRtcOffer(myPeerId: string, remotePeerId: string): boolean {
  if (!myPeerId || !remotePeerId || myPeerId === remotePeerId) return false;
  return compareUtf8Lexicographical(myPeerId, remotePeerId) > 0;
}

export function isLoopbackAddress(remoteAddress: string | undefined | null): boolean {
  if (!remoteAddress) return false;
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  );
}

export function buildVoiceWsUrl(
  transcoderUrl: string,
  roomId: string,
  token: string,
  deviceName?: string,
  clientId?: string,
): string {
  const base = transcoderUrl.trim().replace(/\/+$/, '');
  const url = new URL(`${base}/api/voice/ws`);
  if (url.protocol === 'https:') {
    url.protocol = 'wss:';
  } else if (url.protocol === 'http:') {
    url.protocol = 'ws:';
  }
  url.searchParams.set('roomId', roomId);
  url.searchParams.set('token', token);
  url.searchParams.set('deviceName', normalizeVoiceDeviceName(deviceName));
  // Identifies this app instance so the server can deliver reactions once per app
  // (via the room channel) instead of once per socket.
  if (clientId) url.searchParams.set('clientId', clientId);
  return url.toString();
}

export function buildVoiceRoomsUrl(transcoderUrl: string): string {
  const base = transcoderUrl.trim().replace(/\/+$/, '');
  return `${base}/api/voice/rooms`;
}

/**
 * Per-peer trickle ICE candidate queue that buffers incoming candidates until
 * `setRemoteDescription` has completed on that peer's RTCPeerConnection.
 */
export class PeerIceCandidateQueue {
  private readonly queues = new Map<string, VoiceIceCandidatePayload[]>();
  private readonly readyPeers = new Set<string>();

  isRemoteDescriptionReady(peerId: string): boolean {
    return this.readyPeers.has(peerId);
  }

  enqueue(peerId: string, candidate: VoiceIceCandidatePayload): boolean {
    if (this.readyPeers.has(peerId)) {
      return false;
    }
    const existing = this.queues.get(peerId);
    if (existing) {
      existing.push(candidate);
    } else {
      this.queues.set(peerId, [candidate]);
    }
    return true;
  }

  markRemoteDescriptionReady(peerId: string): VoiceIceCandidatePayload[] {
    this.readyPeers.add(peerId);
    const pending = this.queues.get(peerId) ?? [];
    this.queues.delete(peerId);
    return pending;
  }

  pendingCount(peerId: string): number {
    return this.queues.get(peerId)?.length ?? 0;
  }

  clearPeer(peerId: string): void {
    this.readyPeers.delete(peerId);
    this.queues.delete(peerId);
  }

  clearAll(): void {
    this.readyPeers.clear();
    this.queues.clear();
  }
}
