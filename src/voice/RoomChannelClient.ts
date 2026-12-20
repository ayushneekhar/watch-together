import {
  buildRoomChannelWsUrl,
  normalizeRoomChatText,
  type RoomChannelClientMessage,
  type RoomChannelServerMessage,
  type RoomChatMessage,
} from '../../shared/room-chat';
import {
  getVoiceReactionById,
  resolveVoiceReaction,
  type VoiceReactionEvent,
  type VoiceReactionId,
} from '../../shared/voice';

export type RoomChannelStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting';

export interface RoomChannelConnectOptions {
  transcoderUrl: string;
  token: string;
  roomId: string;
  deviceName: string;
  clientId: string;
}

export type RoomChannelEvent =
  | { type: 'status'; status: RoomChannelStatus }
  | { type: 'chat'; message: RoomChatMessage }
  | { type: 'chat-ack'; clientMsgId: string; id: string; sentAt: string }
  | { type: 'chat-error'; clientMsgId: string; message: string }
  | { type: 'reaction'; event: VoiceReactionEvent };

/** Minimal WebSocket surface shared by the browser WebSocket and the `ws` package. */
export interface RoomChannelSocket {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type RoomChannelSocketFactory = (url: string) => RoomChannelSocket;

export interface RoomChannelClientOptions {
  createSocket?: RoomChannelSocketFactory;
  reconnectDelaysMs?: number[];
  pingIntervalMs?: number;
}

const WS_OPEN = 1;
const DEFAULT_RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 15_000];
const DEFAULT_PING_INTERVAL_MS = 25_000;

function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Persistent per-room data channel for chat and reactions. Unlike voice it needs no microphone
 * and reconnects on its own while the app stays in the SyncPlay room.
 */
export class RoomChannelClient {
  private readonly listeners = new Set<(event: RoomChannelEvent) => void>();
  private readonly createSocket: RoomChannelSocketFactory;
  private readonly reconnectDelaysMs: number[];
  private readonly pingIntervalMs: number;

  private status: RoomChannelStatus = 'idle';
  private target: RoomChannelConnectOptions | null = null;
  private ws: RoomChannelSocket | null = null;
  private selfPeerId: string | null = null;
  private generation = 0;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: RoomChannelClientOptions = {}) {
    this.createSocket =
      opts.createSocket ?? ((url) => new WebSocket(url) as unknown as RoomChannelSocket);
    this.reconnectDelaysMs =
      opts.reconnectDelaysMs && opts.reconnectDelaysMs.length > 0
        ? opts.reconnectDelaysMs
        : DEFAULT_RECONNECT_DELAYS_MS;
    this.pingIntervalMs = opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
  }

  getStatus(): RoomChannelStatus {
    return this.status;
  }

  getRoomId(): string | null {
    return this.target?.roomId ?? null;
  }

  getSelfPeerId(): string | null {
    return this.selfPeerId;
  }

  isConnected(): boolean {
    return this.status === 'connected' && this.ws?.readyState === WS_OPEN;
  }

  subscribe(listener: (event: RoomChannelEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Connect (or keep the current connection) to `opts.roomId`. Idempotent per room + token. */
  connect(opts: RoomChannelConnectOptions): void {
    const same =
      this.target &&
      this.target.roomId === opts.roomId &&
      this.target.token === opts.token &&
      this.target.transcoderUrl === opts.transcoderUrl;
    if (same && this.status !== 'idle') return;
    this.teardown();
    this.target = { ...opts };
    this.attempt = 0;
    this.open('connecting');
  }

  disconnect(): void {
    this.teardown();
    this.target = null;
    this.setStatus('idle');
  }

  /** Returns the clientMsgId + normalized text, or null if the text is empty / not connected. */
  sendChat(raw: string): { clientMsgId: string; text: string } | null {
    const text = normalizeRoomChatText(raw);
    if (!text || !this.isConnected()) return null;
    const clientMsgId = randomId().slice(0, 32);
    this.send({ type: 'chat', text, clientMsgId });
    return { clientMsgId, text };
  }

  sendReaction(id: VoiceReactionId): boolean {
    const preset = getVoiceReactionById(id);
    if (!preset || !this.isConnected()) return false;
    this.send({ type: 'reaction', reactionId: preset.id, emoji: preset.emoji });
    return true;
  }

  private open(status: 'connecting' | 'reconnecting'): void {
    const target = this.target;
    if (!target) return;
    const gen = ++this.generation;
    this.setStatus(status);

    let ws: RoomChannelSocket;
    try {
      ws = this.createSocket(
        buildRoomChannelWsUrl(target.transcoderUrl, target.roomId, target.token, {
          deviceName: target.deviceName,
          clientId: target.clientId,
        }),
      );
    } catch {
      this.scheduleReconnect(gen);
      return;
    }
    this.ws = ws;

    ws.onmessage = (event) => {
      if (gen !== this.generation) return;
      let msg: RoomChannelServerMessage;
      try {
        msg = JSON.parse(String(event.data)) as RoomChannelServerMessage;
      } catch {
        return;
      }
      this.handleMessage(msg);
    };
    ws.onerror = () => {
      // onclose follows and drives reconnection
    };
    ws.onclose = () => {
      if (gen !== this.generation) return;
      this.stopPing();
      this.ws = null;
      this.selfPeerId = null;
      this.scheduleReconnect(gen);
    };
  }

  private handleMessage(msg: RoomChannelServerMessage): void {
    switch (msg.type) {
      case 'welcome':
        this.selfPeerId = msg.peerId;
        this.attempt = 0;
        this.startPing();
        this.setStatus('connected');
        return;
      case 'chat': {
        const text = normalizeRoomChatText(msg.text);
        if (!text) return;
        this.emitEvent({
          type: 'chat',
          message: {
            id: msg.id,
            peerId: msg.peerId,
            userId: msg.userId,
            userName: msg.userName,
            text,
            sentAt: msg.sentAt,
          },
        });
        return;
      }
      case 'chat-ack':
        this.emitEvent({
          type: 'chat-ack',
          clientMsgId: msg.clientMsgId,
          id: msg.id,
          sentAt: msg.sentAt,
        });
        return;
      case 'reaction': {
        const resolved = resolveVoiceReaction({ reactionId: msg.reactionId, emoji: msg.emoji });
        if (!resolved) return;
        this.emitEvent({
          type: 'reaction',
          event: {
            peerId: msg.peerId,
            userId: msg.userId,
            userName: msg.userName,
            ...(resolved.reactionId ? { reactionId: resolved.reactionId } : {}),
            emoji: resolved.emoji,
            label: resolved.label,
            sentAt: msg.sentAt,
          },
        });
        return;
      }
      case 'error':
        if (msg.clientMsgId) {
          this.emitEvent({ type: 'chat-error', clientMsgId: msg.clientMsgId, message: msg.message });
        }
        return;
      case 'pong':
        return;
    }
  }

  private scheduleReconnect(gen: number): void {
    if (gen !== this.generation || !this.target) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delay = this.reconnectDelaysMs[Math.min(this.attempt, this.reconnectDelaysMs.length - 1)];
    this.attempt++;
    this.setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (gen !== this.generation || !this.target) return;
      this.open('reconnecting');
    }, delay);
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => this.send({ type: 'ping' }), this.pingIntervalMs);
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private send(message: RoomChannelClientMessage): void {
    if (this.ws && this.ws.readyState === WS_OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  private teardown(): void {
    this.generation++;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopPing();
    const ws = this.ws;
    this.ws = null;
    this.selfPeerId = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      // Keep a no-op error handler: closing a still-connecting socket reports an error.
      ws.onerror = () => {};
      ws.onclose = null;
      try {
        ws.close(1000, 'Leaving room');
      } catch {
        // ignore
      }
    }
  }

  private setStatus(status: RoomChannelStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emitEvent({ type: 'status', status });
  }

  private emitEvent(event: RoomChannelEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
