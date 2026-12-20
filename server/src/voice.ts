import crypto from 'node:crypto';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  normalizeRoomChatText,
  normalizeRoomClientId,
  ROOM_CHANNEL_WS_PATH,
  ROOM_CHAT_CLIENT_MSG_ID_REGEX,
  ROOM_CHAT_RATE_MAX,
  ROOM_CHAT_RATE_WINDOW_MS,
  selectReactionRecipients,
  type RoomChannelServerMessage,
} from '../../shared/room-chat';
import {
  normalizeVoiceDeviceName,
  normalizeVoiceRoomId,
  resolveVoiceReaction,
  type VoiceIceCandidatePayload,
  type VoicePeerInfo,
  type VoiceServerMessage,
  type VoiceSignalType,
} from '../../shared/voice';
import type { AuthenticatedUser, JellyfinAuthValidator } from './auth';

const MAX_SIGNAL_MESSAGE_BYTES = 128 * 1024;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;
const REACTION_RATE_WINDOW_MS = 3_000;
const REACTION_RATE_MAX = 8;

export type VoiceAuthProvider = Pick<JellyfinAuthValidator, 'extractToken' | 'validateToken'>;

export interface VoiceSignalingServerOptions {
  auth: VoiceAuthProvider;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
}

type PeerMode = 'voice' | 'room';

interface ConnectedVoicePeer {
  ws: WebSocket;
  roomId: string;
  /** `voice`: WebRTC voice member (presence, signaling). `room`: chat/reactions channel only. */
  mode: PeerMode;
  /** `${userId}:${clientId}` when the app sent a clientId; used to dedupe reaction delivery. */
  clientKey: string | null;
  info: VoicePeerInfo;
  lastPongAt: number;
  reactionTimestamps: number[];
  chatTimestamps: number[];
  cleanedUp: boolean;
}

type OutboundMessage = VoiceServerMessage | RoomChannelServerMessage;

function writeUpgradeHttpError(
  socket: Duplex,
  statusCode: number,
  statusText: string,
  errorMessage: string,
): void {
  if (socket.destroyed) return;
  const body = JSON.stringify({ error: errorMessage });
  const response = [
    `HTTP/1.1 ${statusCode} ${statusText}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    '',
    body,
  ].join('\r\n');
  socket.write(response);
  socket.destroy();
}

function isValidSignalType(value: unknown): value is VoiceSignalType {
  return value === 'offer' || value === 'answer' || value === 'ice-candidate';
}

function parseCandidatePayload(raw: unknown): VoiceIceCandidatePayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.candidate !== 'string') return null;
  const payload: VoiceIceCandidatePayload = {
    candidate: obj.candidate,
  };
  if (typeof obj.sdpMid === 'string' || obj.sdpMid === null) {
    payload.sdpMid = obj.sdpMid;
  }
  if (typeof obj.sdpMLineIndex === 'number' || obj.sdpMLineIndex === null) {
    payload.sdpMLineIndex = obj.sdpMLineIndex;
  }
  return payload;
}

function clonePeerInfo(info: VoicePeerInfo): VoicePeerInfo {
  return { ...info };
}

export class VoiceSignalingServer {
  private readonly auth: VoiceAuthProvider;
  private readonly wss: WebSocketServer;
  /** Voice members per room (drives presence, signaling and peer events). */
  private readonly rooms = new Map<string, Map<string, ConnectedVoicePeer>>();
  /** Room-channel (chat + reactions) connections per room. */
  private readonly channelRooms = new Map<string, Map<string, ConnectedVoicePeer>>();
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private attachedServer: http.Server | null = null;
  private closed = false;

  constructor(opts: VoiceSignalingServerOptions) {
    this.auth = opts.auth;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_SIGNAL_MESSAGE_BYTES,
    });
    this.startHeartbeat();
  }

  private readonly onHttpUpgrade = (
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void => {
    void this.handleUpgrade(req, socket, head);
  };

  attach(server: http.Server): void {
    if (this.attachedServer) {
      this.attachedServer.off('upgrade', this.onHttpUpgrade);
    }
    this.attachedServer = server;
    server.on('upgrade', this.onHttpUpgrade);
  }

  async handleUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    if (this.closed) {
      writeUpgradeHttpError(socket, 503, 'Service Unavailable', 'Voice signaling server closed');
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      writeUpgradeHttpError(socket, 400, 'Bad Request', 'Malformed URL');
      return;
    }

    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const mode: PeerMode | null =
      pathname === '/api/voice/ws' ? 'voice' : pathname === ROOM_CHANNEL_WS_PATH ? 'room' : null;
    if (!mode) {
      writeUpgradeHttpError(socket, 404, 'Not Found', 'WebSocket endpoint not found');
      return;
    }

    const token = this.auth.extractToken(req, url);
    if (!token) {
      writeUpgradeHttpError(socket, 401, 'Unauthorized', 'Missing Jellyfin token');
      return;
    }

    let user: AuthenticatedUser | null;
    try {
      user = await this.auth.validateToken(token);
    } catch {
      user = null;
    }
    if (socket.destroyed) return;
    if (!user) {
      writeUpgradeHttpError(socket, 401, 'Unauthorized', 'Invalid Jellyfin token');
      return;
    }

    const roomId = normalizeVoiceRoomId(url.searchParams.get('roomId'));
    if (!roomId) {
      writeUpgradeHttpError(socket, 400, 'Bad Request', 'Invalid or missing roomId');
      return;
    }

    const deviceName = normalizeVoiceDeviceName(url.searchParams.get('deviceName'));
    const clientId = normalizeRoomClientId(url.searchParams.get('clientId'));
    const clientKey = clientId ? `${user.userId}:${clientId}` : null;

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.registerPeer(ws, roomId, user!, deviceName, mode, clientKey);
    });
  }

  getRoomsSnapshot(): Record<string, VoicePeerInfo[]> {
    const result: Record<string, VoicePeerInfo[]> = {};
    for (const [roomId, roomPeers] of this.rooms.entries()) {
      if (roomPeers.size === 0) continue;
      result[roomId] = Array.from(roomPeers.values()).map((peer) => clonePeerInfo(peer.info));
    }
    return result;
  }

  private registerPeer(
    ws: WebSocket,
    roomId: string,
    user: AuthenticatedUser,
    deviceName: string,
    mode: PeerMode,
    clientKey: string | null,
  ): void {
    const peerId = crypto.randomUUID();
    const info: VoicePeerInfo = {
      peerId,
      userId: user.userId,
      userName: user.username,
      deviceName,
      muted: false,
      speaking: false,
      joinedAt: new Date().toISOString(),
    };

    const peer: ConnectedVoicePeer = {
      ws,
      roomId,
      mode,
      clientKey,
      info,
      lastPongAt: Date.now(),
      reactionTimestamps: [],
      chatTimestamps: [],
      cleanedUp: false,
    };

    ws.on('pong', () => {
      peer.lastPongAt = Date.now();
    });
    ws.on('message', (data) => {
      this.handleMessage(peer, data);
    });
    ws.on('close', () => {
      this.cleanupPeer(peer);
    });
    ws.on('error', () => {
      this.cleanupPeer(peer);
    });

    const roomsForMode = mode === 'voice' ? this.rooms : this.channelRooms;
    let room = roomsForMode.get(roomId);
    if (!room) {
      room = new Map();
      roomsForMode.set(roomId, room);
    }

    if (mode === 'room') {
      room.set(peerId, peer);
      this.sendJson(ws, { type: 'welcome', peerId, roomId });
      return;
    }

    const existingPeers = Array.from(room.values()).map((existing) => clonePeerInfo(existing.info));
    room.set(peerId, peer);

    this.sendJson(ws, {
      type: 'welcome',
      peerId,
      roomId,
      peers: existingPeers,
    });

    this.broadcastToOthers(roomId, peerId, {
      type: 'peer-joined',
      peer: clonePeerInfo(info),
    });
  }

  private handleMessage(peer: ConnectedVoicePeer, data: RawData): void {
    if (peer.cleanedUp) return;

    let rawText: string;
    if (typeof data === 'string') {
      rawText = data;
    } else if (Buffer.isBuffer(data)) {
      rawText = data.toString('utf-8');
    } else if (Array.isArray(data)) {
      rawText = Buffer.concat(data).toString('utf-8');
    } else {
      rawText = Buffer.from(data).toString('utf-8');
    }

    if (Buffer.byteLength(rawText, 'utf-8') > MAX_SIGNAL_MESSAGE_BYTES) {
      this.sendJson(peer.ws, { type: 'error', message: 'Message exceeds size limit' });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      this.sendJson(peer.ws, { type: 'error', message: 'Invalid JSON payload' });
      return;
    }

    if (!parsed || typeof parsed !== 'object') {
      this.sendJson(peer.ws, { type: 'error', message: 'Message must be a JSON object' });
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const msgType = msg.type;

    if (msgType === 'ping') {
      peer.lastPongAt = Date.now();
      this.sendJson(peer.ws, { type: 'pong' });
      return;
    }

    if (msgType === 'chat') {
      this.handleChat(peer, msg);
      return;
    }

    if (peer.mode === 'room' && msgType !== 'reaction') {
      this.sendJson(peer.ws, {
        type: 'error',
        message: `Unsupported room channel message type: ${String(msgType)}`,
      });
      return;
    }

    if (msgType === 'state') {
      if (typeof msg.muted !== 'boolean' || typeof msg.speaking !== 'boolean') {
        this.sendJson(peer.ws, {
          type: 'error',
          message: 'state message requires boolean muted and speaking fields',
        });
        return;
      }
      peer.info.muted = msg.muted;
      peer.info.speaking = msg.speaking;
      this.broadcastToOthers(peer.roomId, peer.info.peerId, {
        type: 'peer-state',
        peerId: peer.info.peerId,
        muted: peer.info.muted,
        speaking: peer.info.speaking,
      });
      return;
    }

    if (msgType === 'reaction') {
      const resolved = resolveVoiceReaction({
        reactionId: msg.reactionId,
        emoji: msg.emoji,
      });
      if (!resolved) {
        this.sendJson(peer.ws, {
          type: 'error',
          message: 'reaction message requires a valid reactionId or emoji',
        });
        return;
      }

      const now = Date.now();
      peer.reactionTimestamps = peer.reactionTimestamps.filter(
        (ts) => now - ts < REACTION_RATE_WINDOW_MS,
      );
      if (peer.reactionTimestamps.length >= REACTION_RATE_MAX) {
        this.sendJson(peer.ws, {
          type: 'error',
          message: 'Reaction rate limit exceeded',
        });
        return;
      }
      peer.reactionTimestamps.push(now);

      this.relayReaction(peer, {
        type: 'reaction',
        peerId: peer.info.peerId,
        userId: peer.info.userId,
        userName: peer.info.userName,
        ...(resolved.reactionId ? { reactionId: resolved.reactionId } : {}),
        emoji: resolved.emoji,
        sentAt: new Date(now).toISOString(),
      });
      return;
    }

    if (msgType === 'signal') {
      const toPeerId = typeof msg.toPeerId === 'string' ? msg.toPeerId.trim() : '';
      const signalType = msg.signalType;
      if (!toPeerId || !isValidSignalType(signalType)) {
        this.sendJson(peer.ws, {
          type: 'error',
          message: 'signal message requires valid toPeerId and signalType',
        });
        return;
      }

      const room = this.rooms.get(peer.roomId);
      const target = room?.get(toPeerId);
      if (!target || toPeerId === peer.info.peerId) {
        this.sendJson(peer.ws, {
          type: 'error',
          message: 'Target peer not found in room',
        });
        return;
      }

      if (signalType === 'offer' || signalType === 'answer') {
        if (typeof msg.sdp !== 'string' || !msg.sdp) {
          this.sendJson(peer.ws, {
            type: 'error',
            message: `${signalType} signal requires non-empty sdp string`,
          });
          return;
        }
        this.sendJson(target.ws, {
          type: 'signal',
          fromPeerId: peer.info.peerId,
          signalType,
          sdp: msg.sdp,
        });
        return;
      }

      const candidate = parseCandidatePayload(msg.candidate);
      if (!candidate) {
        this.sendJson(peer.ws, {
          type: 'error',
          message: 'ice-candidate signal requires valid candidate object',
        });
        return;
      }
      this.sendJson(target.ws, {
        type: 'signal',
        fromPeerId: peer.info.peerId,
        signalType: 'ice-candidate',
        candidate,
      });
      return;
    }

    this.sendJson(peer.ws, {
      type: 'error',
      message: `Unsupported message type: ${String(msgType)}`,
    });
  }

  private handleChat(peer: ConnectedVoicePeer, msg: Record<string, unknown>): void {
    const clientMsgId =
      typeof msg.clientMsgId === 'string' && ROOM_CHAT_CLIENT_MSG_ID_REGEX.test(msg.clientMsgId)
        ? msg.clientMsgId
        : undefined;
    const text = normalizeRoomChatText(msg.text);
    if (!text) {
      this.sendJson(peer.ws, {
        type: 'error',
        message: 'chat message requires non-empty text',
        ...(clientMsgId ? { clientMsgId } : {}),
      });
      return;
    }

    const now = Date.now();
    peer.chatTimestamps = peer.chatTimestamps.filter((ts) => now - ts < ROOM_CHAT_RATE_WINDOW_MS);
    if (peer.chatTimestamps.length >= ROOM_CHAT_RATE_MAX) {
      this.sendJson(peer.ws, {
        type: 'error',
        message: 'Chat rate limit exceeded',
        ...(clientMsgId ? { clientMsgId } : {}),
      });
      return;
    }
    peer.chatTimestamps.push(now);

    const id = crypto.randomUUID();
    const sentAt = new Date(now).toISOString();
    const serialized = JSON.stringify({
      type: 'chat',
      id,
      peerId: peer.info.peerId,
      userId: peer.info.userId,
      userName: peer.info.userName,
      text,
      sentAt,
      ...(clientMsgId ? { clientMsgId } : {}),
    } satisfies RoomChannelServerMessage);

    // Chat goes to room-channel connections only (voice-only clients don't speak this type),
    // skipping the sender's own app instance.
    const channel = this.channelRooms.get(peer.roomId);
    if (channel) {
      for (const target of channel.values()) {
        if (target === peer) continue;
        if (peer.clientKey && target.clientKey === peer.clientKey) continue;
        if (target.ws.readyState === WebSocket.OPEN) target.ws.send(serialized);
      }
    }
    if (clientMsgId) {
      this.sendJson(peer.ws, { type: 'chat-ack', clientMsgId, id, sentAt });
    }
  }

  /** Deliver a reaction once per app instance across voice and room-channel connections. */
  private relayReaction(sender: ConnectedVoicePeer, message: OutboundMessage): void {
    const voicePeers = this.rooms.get(sender.roomId);
    const channelPeers = this.channelRooms.get(sender.roomId);
    const all = [
      ...(voicePeers ? Array.from(voicePeers.values()) : []),
      ...(channelPeers ? Array.from(channelPeers.values()) : []),
    ];
    const byId = new Map(all.map((p) => [p.info.peerId, p]));
    const recipients = selectReactionRecipients(
      { peerId: sender.info.peerId, clientKey: sender.clientKey },
      all.map((p) => ({ peerId: p.info.peerId, clientKey: p.clientKey, mode: p.mode })),
    );
    const serialized = JSON.stringify(message);
    for (const peerId of recipients) {
      const target = byId.get(peerId);
      if (target && target.ws.readyState === WebSocket.OPEN) target.ws.send(serialized);
    }
  }

  private cleanupPeer(peer: ConnectedVoicePeer): void {
    if (peer.cleanedUp) return;
    peer.cleanedUp = true;

    const roomsForMode = peer.mode === 'voice' ? this.rooms : this.channelRooms;
    const room = roomsForMode.get(peer.roomId);
    if (!room) return;

    room.delete(peer.info.peerId);
    if (room.size === 0) {
      roomsForMode.delete(peer.roomId);
      return;
    }
    if (peer.mode === 'room') return;

    this.broadcastToOthers(peer.roomId, peer.info.peerId, {
      type: 'peer-left',
      peerId: peer.info.peerId,
    });
  }

  private broadcastToOthers(
    roomId: string,
    excludePeerId: string,
    message: VoiceServerMessage,
  ): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const serialized = JSON.stringify(message);
    for (const [peerId, peer] of room.entries()) {
      if (peerId === excludePeerId) continue;
      if (peer.ws.readyState === WebSocket.OPEN) {
        peer.ws.send(serialized);
      }
    }
  }

  private sendJson(ws: WebSocket, message: OutboundMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const room of [...this.rooms.values(), ...this.channelRooms.values()]) {
        for (const peer of Array.from(room.values())) {
          if (now - peer.lastPongAt > this.heartbeatTimeoutMs) {
            peer.ws.terminate();
            this.cleanupPeer(peer);
            continue;
          }
          if (peer.ws.readyState === WebSocket.OPEN) {
            try {
              peer.ws.ping();
            } catch {
              peer.ws.terminate();
              this.cleanupPeer(peer);
            }
          }
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (this.attachedServer) {
      this.attachedServer.off('upgrade', this.onHttpUpgrade);
      this.attachedServer = null;
    }

    for (const room of [...this.rooms.values(), ...this.channelRooms.values()]) {
      for (const peer of room.values()) {
        peer.cleanedUp = true;
        try {
          peer.ws.terminate();
        } catch {
          // ignore close errors
        }
      }
    }
    this.rooms.clear();
    this.channelRooms.clear();

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
