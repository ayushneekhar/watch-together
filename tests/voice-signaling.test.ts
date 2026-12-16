import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { VoiceRoomsResponse, VoiceServerMessage } from '../shared/voice';
import { createTranscoderServer } from '../server/src/index';
import { VoiceSignalingServer } from '../server/src/voice';

interface TestHarness {
  baseHttpUrl: string;
  baseWsUrl: string;
  jellyfinCalls: number;
  close: () => Promise<void>;
}

const VALID_USERS: Record<string, { Id: string; Name: string }> = {
  'tok-ayush': { Id: 'user-ayush', Name: 'Ayush' },
  'tok-amrita': { Id: 'user-amrita', Name: 'Amrita' },
  'tok-guest': { Id: 'user-guest', Name: 'Guest' },
};

const activeCleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()!;
    await fn();
  }
});

async function startHarness(): Promise<TestHarness> {
  const tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-voice-test-'));
  let jellyfinCalls = 0;

  // Mock Jellyfin /Users/Me server
  const mockJellyfin = http.createServer((req, res) => {
    jellyfinCalls++;
    const authHeader = req.headers.authorization || '';
    const match = /Token="([^"]+)"/i.exec(authHeader);
    const token = match?.[1] || '';
    const user = VALID_USERS[token];
    if (req.url === '/Users/Me' && user) {
      const body = JSON.stringify({
        Id: user.Id,
        Name: user.Name,
        Policy: { EnableContentDownloading: true },
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
  });

  await new Promise<void>((resolve) => {
    mockJellyfin.listen(0, '127.0.0.1', () => resolve());
  });
  const jfAddr = mockJellyfin.address();
  if (!jfAddr || typeof jfAddr === 'string') throw new Error('Invalid mock Jellyfin address');
  const jellyfinUrl = `http://127.0.0.1:${jfAddr.port}`;

  const { server, voice } = createTranscoderServer({
    jellyfinUrl,
    cacheDir: tempCacheDir,
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Invalid server address');

  const close = async () => {
    await voice.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => mockJellyfin.close(() => resolve()));
    fs.rmSync(tempCacheDir, { recursive: true, force: true });
  };
  activeCleanups.push(close);

  return {
    baseHttpUrl: `http://127.0.0.1:${addr.port}`,
    baseWsUrl: `ws://127.0.0.1:${addr.port}`,
    get jellyfinCalls() {
      return jellyfinCalls;
    },
    close,
  };
}

class MessageQueue {
  private readonly items: VoiceServerMessage[] = [];
  private readonly waiters: Array<{
    predicate: (msg: VoiceServerMessage) => boolean;
    resolve: (msg: VoiceServerMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf-8')) as VoiceServerMessage;
      const idx = this.waiters.findIndex((w) => w.predicate(msg));
      if (idx >= 0) {
        const waiter = this.waiters.splice(idx, 1)[0];
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else {
        this.items.push(msg);
      }
    });
  }

  next(
    predicate: (msg: VoiceServerMessage) => boolean = () => true,
    timeoutMs = 2000,
  ): Promise<VoiceServerMessage> {
    const existingIdx = this.items.findIndex(predicate);
    if (existingIdx >= 0) {
      return Promise.resolve(this.items.splice(existingIdx, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error('Timed out waiting for WebSocket message'));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  send(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
  }

  close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

async function openVoiceSocket(
  url: string,
  headers?: Record<string, string>,
): Promise<{ ws: WebSocket; q: MessageQueue; welcome: Extract<VoiceServerMessage, { type: 'welcome' }> }> {
  const ws = new WebSocket(url, { headers });
  const q = new MessageQueue(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });
  const welcome = (await q.next((m) => m.type === 'welcome')) as Extract<
    VoiceServerMessage,
    { type: 'welcome' }
  >;
  return { ws, q, welcome };
}

function expectUpgradeRejected(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('unexpected-response', (_req, res) => {
      ws.terminate();
      resolve(res.statusCode || 0);
    });
    ws.once('open', () => {
      ws.close();
      reject(new Error('Expected upgrade rejection, but WebSocket opened'));
    });
    ws.once('error', () => {
      // handled by unexpected-response
    });
  });
}

describe('VoiceSignalingServer & /api/voice endpoints', () => {
  it('rejects missing/invalid tokens with 401 and invalid roomId with 400', async () => {
    const h = await startHarness();

    expect(
      await expectUpgradeRejected(`${h.baseWsUrl}/api/voice/ws?roomId=group-1`),
    ).toBe(401);

    expect(
      await expectUpgradeRejected(`${h.baseWsUrl}/api/voice/ws?roomId=group-1&token=bad-token`),
    ).toBe(401);

    expect(
      await expectUpgradeRejected(`${h.baseWsUrl}/api/voice/ws?token=tok-ayush`),
    ).toBe(400);

    expect(
      await expectUpgradeRejected(`${h.baseWsUrl}/api/voice/ws?roomId=bad/room!&token=tok-ayush`),
    ).toBe(400);

    expect(
      await expectUpgradeRejected(
        `${h.baseWsUrl}/api/voice/ws?roomId=${'a'.repeat(129)}&token=tok-ayush`,
      ),
    ).toBe(400);
  });

  it('supports auth via query token, X-Emby-Token, and MediaBrowser Authorization header', async () => {
    const h = await startHarness();

    const c1 = await openVoiceSocket(
      `${h.baseWsUrl}/api/voice/ws?roomId=room-auth&token=tok-ayush&deviceName=${encodeURIComponent('PC Control')}`,
    );
    const c2 = await openVoiceSocket(
      `${h.baseWsUrl}/api/voice/ws?roomId=room-auth`,
      { 'X-Emby-Token': 'tok-amrita' },
    );
    const c3 = await openVoiceSocket(
      `${h.baseWsUrl}/api/voice/ws?roomId=room-auth&deviceName=${'X'.repeat(100)}`,
      { Authorization: 'MediaBrowser Client="Test", Token="tok-guest"' },
    );

    expect(c1.welcome.peers).toHaveLength(0);
    expect(c2.welcome.peers).toHaveLength(1);
    expect(c2.welcome.peers[0].userName).toBe('Ayush');
    expect(c2.welcome.peers[0].deviceName).toBe('PC Control');

    expect(c3.welcome.peers).toHaveLength(2);
    const roomsRes = await fetch(`${h.baseHttpUrl}/api/voice/rooms`);
    const roomsBody = (await roomsRes.json()) as VoiceRoomsResponse;
    const guestPeer = roomsBody.rooms['room-auth'].find((p) => p.userId === 'user-guest');
    const amritaPeer = roomsBody.rooms['room-auth'].find((p) => p.userId === 'user-amrita');
    expect(amritaPeer?.deviceName).toBe('Watch Together');
    expect(guestPeer?.deviceName).toHaveLength(64);

    await c1.q.close();
    await c2.q.close();
    await c3.q.close();
  });

  it('broadcasts peer-joined, peer-state, signal relay, ping/pong, and peer-left', async () => {
    const h = await startHarness();

    const ayush = await openVoiceSocket(
      `${h.baseWsUrl}/api/voice/ws?roomId=movie-night_1&token=tok-ayush&deviceName=Pixel`,
    );
    const amrita = await openVoiceSocket(
      `${h.baseWsUrl}/api/voice/ws?roomId=movie-night_1&token=tok-amrita&deviceName=MacBook`,
    );

    const joinedMsg = (await ayush.q.next((m) => m.type === 'peer-joined')) as Extract<
      VoiceServerMessage,
      { type: 'peer-joined' }
    >;
    expect(joinedMsg.peer.peerId).toBe(amrita.welcome.peerId);
    expect(joinedMsg.peer.userName).toBe('Amrita');
    expect(joinedMsg.peer.deviceName).toBe('MacBook');

    // Client ping -> pong
    ayush.q.send({ type: 'ping' });
    const pongMsg = await ayush.q.next((m) => m.type === 'pong');
    expect(pongMsg).toEqual({ type: 'pong' });

    // State update -> peer-state broadcast + reflected in /api/voice/rooms
    amrita.q.send({ type: 'state', muted: true, speaking: false });
    const stateMsg = (await ayush.q.next((m) => m.type === 'peer-state')) as Extract<
      VoiceServerMessage,
      { type: 'peer-state' }
    >;
    expect(stateMsg).toEqual({
      type: 'peer-state',
      peerId: amrita.welcome.peerId,
      muted: true,
      speaking: false,
    });

    // Signal relay: offer, answer, ice-candidate
    ayush.q.send({
      type: 'signal',
      toPeerId: amrita.welcome.peerId,
      signalType: 'offer',
      sdp: 'v=0\r\no=- offer',
    });
    const relayedOffer = (await amrita.q.next((m) => m.type === 'signal')) as Extract<
      VoiceServerMessage,
      { type: 'signal' }
    >;
    expect(relayedOffer).toEqual({
      type: 'signal',
      fromPeerId: ayush.welcome.peerId,
      signalType: 'offer',
      sdp: 'v=0\r\no=- offer',
    });

    amrita.q.send({
      type: 'signal',
      toPeerId: ayush.welcome.peerId,
      signalType: 'answer',
      sdp: 'v=0\r\no=- answer',
    });
    const relayedAnswer = (await ayush.q.next((m) => m.type === 'signal')) as Extract<
      VoiceServerMessage,
      { type: 'signal' }
    >;
    expect(relayedAnswer).toEqual({
      type: 'signal',
      fromPeerId: amrita.welcome.peerId,
      signalType: 'answer',
      sdp: 'v=0\r\no=- answer',
    });

    ayush.q.send({
      type: 'signal',
      toPeerId: amrita.welcome.peerId,
      signalType: 'ice-candidate',
      candidate: {
        candidate: 'candidate:1 1 UDP 2122252543 100.64.0.1 54321 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
    });
    const relayedIce = (await amrita.q.next((m) => m.type === 'signal')) as Extract<
      VoiceServerMessage,
      { type: 'signal' }
    >;
    expect(relayedIce).toEqual({
      type: 'signal',
      fromPeerId: ayush.welcome.peerId,
      signalType: 'ice-candidate',
      candidate: {
        candidate: 'candidate:1 1 UDP 2122252543 100.64.0.1 54321 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
    });

    // Room isolation: peer in another room cannot receive cross-room signals
    const guest = await openVoiceSocket(
      `${h.baseWsUrl}/api/voice/ws?roomId=other-room&token=tok-guest`,
    );
    ayush.q.send({
      type: 'signal',
      toPeerId: guest.welcome.peerId,
      signalType: 'offer',
      sdp: 'cross-room-attempt',
    });
    const errMsg = (await ayush.q.next((m) => m.type === 'error')) as Extract<
      VoiceServerMessage,
      { type: 'error' }
    >;
    expect(errMsg.message).toMatch(/not found/i);

    // Peer disconnect -> peer-left + empty room pruned from /api/voice/rooms
    await amrita.q.close();
    const leftMsg = (await ayush.q.next((m) => m.type === 'peer-left')) as Extract<
      VoiceServerMessage,
      { type: 'peer-left' }
    >;
    expect(leftMsg.peerId).toBe(amrita.welcome.peerId);

    await ayush.q.close();
    await guest.q.close();

    // Give close handlers a tick to prune empty rooms
    await new Promise((r) => setTimeout(r, 30));
    const emptyRes = await fetch(`${h.baseHttpUrl}/api/voice/rooms`);
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ rooms: {} });
  });

  it('serves GET /api/voice/rooms on loopback without Jellyfin auth, and enforces token on proxied calls', async () => {
    const h = await startHarness();

    // Direct loopback call skips Jellyfin round-trip
    const callsBefore = h.jellyfinCalls;
    const directRes = await fetch(`${h.baseHttpUrl}/api/voice/rooms`);
    expect(directRes.status).toBe(200);
    expect(await directRes.json()).toEqual({ rooms: {} });
    expect(h.jellyfinCalls).toBe(callsBefore);

    // CORS preflight
    const optRes = await fetch(`${h.baseHttpUrl}/api/voice/rooms`, { method: 'OPTIONS' });
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get('access-control-allow-origin')).toBe('*');

    // Simulated reverse-proxied call without token -> 401
    const unauthProxied = await fetch(`${h.baseHttpUrl}/api/voice/rooms`, {
      headers: { 'X-Forwarded-For': '100.64.0.10' },
    });
    expect(unauthProxied.status).toBe(401);

    // Simulated reverse-proxied call with valid token -> 200
    const authProxied = await fetch(`${h.baseHttpUrl}/api/voice/rooms`, {
      headers: {
        'X-Forwarded-For': '100.64.0.10',
        'X-Emby-Token': 'tok-amrita',
      },
    });
    expect(authProxied.status).toBe(200);
    expect(await authProxied.json()).toEqual({ rooms: {} });
  });

  it('terminates dead sockets when heartbeat pong times out', async () => {
    const fakeAuth = {
      extractToken: (_req: http.IncomingMessage, url: URL) => url.searchParams.get('token'),
      validateToken: async (token: string) =>
        token === 'ok' ? { userId: 'u1', username: 'Ayush', canDownload: true } : null,
    };

    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const voice = new VoiceSignalingServer({
      auth: fakeAuth,
      heartbeatIntervalMs: 30,
      heartbeatTimeoutMs: 75,
    });
    voice.attach(server);

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Invalid addr');

    activeCleanups.push(async () => {
      await voice.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    // Connect a client that suppresses automatic pong replies
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/voice/ws?roomId=hb-room&token=ok`, {
      autoPong: false,
    });
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));

    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
    await closed;

    expect(voice.getRoomsSnapshot()).toEqual({});
  });

  it('broadcasts emoji reactions within the same room, validates payloads, and enforces rate limits', async () => {
    const h = await startHarness();

    const ayush = await openVoiceSocket(
      `${h.baseWsUrl}/api/voice/ws?roomId=react-room&token=tok-ayush&deviceName=Mac`,
    );
    const amrita = await openVoiceSocket(
      `${h.baseWsUrl}/api/voice/ws?roomId=react-room&token=tok-amrita&deviceName=Win`,
    );
    const outsider = await openVoiceSocket(
      `${h.baseWsUrl}/api/voice/ws?roomId=other-react-room&token=tok-guest&deviceName=Other`,
    );

    // Drain peer-joined on ayush
    await ayush.q.next((m) => m.type === 'peer-joined');

    // Preset reaction broadcast from Amrita -> Ayush (same room)
    amrita.q.send({ type: 'reaction', reactionId: 'laugh', emoji: '😂' });
    const received = (await ayush.q.next((m) => m.type === 'reaction')) as Extract<
      VoiceServerMessage,
      { type: 'reaction' }
    >;
    expect(received.peerId).toBe(amrita.welcome.peerId);
    expect(received.userId).toBe('user-amrita');
    expect(received.userName).toBe('Amrita');
    expect(received.reactionId).toBe('laugh');
    expect(received.emoji).toBe('😂');
    expect(typeof received.sentAt).toBe('string');

    // reactionId-only message resolves canonical emoji
    ayush.q.send({ type: 'reaction', reactionId: 'fire' });
    const receivedFire = (await amrita.q.next((m) => m.type === 'reaction')) as Extract<
      VoiceServerMessage,
      { type: 'reaction' }
    >;
    expect(receivedFire.reactionId).toBe('fire');
    expect(receivedFire.emoji).toBe('🔥');
    expect(receivedFire.userName).toBe('Ayush');

    // Outsider in another room must NOT receive any reaction (verify via ping round-trip)
    outsider.q.send({ type: 'ping' });
    const outsiderMsg = await outsider.q.next();
    expect(outsiderMsg).toEqual({ type: 'pong' });

    // Invalid reaction payload -> error message
    ayush.q.send({ type: 'reaction', emoji: '' });
    const invalidErr = (await ayush.q.next((m) => m.type === 'error')) as Extract<
      VoiceServerMessage,
      { type: 'error' }
    >;
    expect(invalidErr.message).toMatch(/reaction/i);

    // Rate-limit protection (more than 8 reactions in 3s returns rate limit error)
    for (let i = 0; i < 8; i++) {
      ayush.q.send({ type: 'reaction', reactionId: 'clap', emoji: '👏' });
    }
    const rateErr = (await ayush.q.next((m) => m.type === 'error')) as Extract<
      VoiceServerMessage,
      { type: 'error' }
    >;
    expect(rateErr.message).toMatch(/rate limit/i);

    await ayush.q.close();
    await amrita.q.close();
    await outsider.q.close();
  });
});
