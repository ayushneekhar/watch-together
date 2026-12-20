import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createTranscoderServer } from '../server/src/index';
import {
  buildRoomChannelWsUrl,
  normalizeRoomChatText,
  ROOM_CHAT_MAX_CHARS,
  ROOM_CHAT_RATE_MAX,
  selectReactionRecipients,
} from '../shared/room-chat';
import { buildVoiceWsUrl, type VoiceRoomsResponse } from '../shared/voice';
import {
  RoomChannelClient,
  type RoomChannelEvent,
  type RoomChannelSocket,
} from '../src/voice/RoomChannelClient';

const VALID_USERS: Record<string, { Id: string; Name: string }> = {
  'tok-ayush': { Id: 'user-ayush', Name: 'Ayush' },
  'tok-amrita': { Id: 'user-amrita', Name: 'Amrita' },
  'tok-guest': { Id: 'user-guest', Name: 'Guest' },
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function startServer(): Promise<{ httpUrl: string }> {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-room-chat-'));
  const jellyfin = http.createServer((req, res) => {
    const token = /Token="([^"]+)"/i.exec(req.headers.authorization || '')?.[1] || '';
    const user = VALID_USERS[token];
    if (req.url === '/Users/Me' && user) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Id: user.Id, Name: user.Name, Policy: {} }));
      return;
    }
    res.writeHead(401);
    res.end('{}');
  });
  await new Promise<void>((r) => jellyfin.listen(0, '127.0.0.1', () => r()));
  const jfAddr = jellyfin.address() as { port: number };
  const { server, voice } = createTranscoderServer({
    jellyfinUrl: `http://127.0.0.1:${jfAddr.port}`,
    cacheDir,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  cleanups.push(async () => {
    await voice.close();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => jellyfin.close(() => r()));
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });
  return { httpUrl: `http://127.0.0.1:${addr.port}` };
}

type AnyMsg = { type: string; [k: string]: unknown };

class Socket {
  readonly received: AnyMsg[] = [];
  private waiters: Array<{ pred: (m: AnyMsg) => boolean; resolve: (m: AnyMsg) => void }> = [];
  constructor(readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf-8')) as AnyMsg;
      const idx = this.waiters.findIndex((w) => w.pred(msg));
      if (idx >= 0) this.waiters.splice(idx, 1)[0].resolve(msg);
      else this.received.push(msg);
    });
  }
  next(pred: (m: AnyMsg) => boolean, timeoutMs = 2000): Promise<AnyMsg> {
    const idx = this.received.findIndex(pred);
    if (idx >= 0) return Promise.resolve(this.received.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for message')), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }
  count(type: string): number {
    return this.received.filter((m) => m.type === type).length;
  }
  send(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
  }
}

async function open(url: string): Promise<Socket> {
  const ws = new WebSocket(url);
  const s = new Socket(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  await s.next((m) => m.type === 'welcome');
  cleanups.push(async () => {
    if (ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((r) => {
        ws.once('close', () => r());
        ws.close();
      });
    }
  });
  return s;
}

const roomUrl = (base: string, token: string, roomId: string, clientId?: string) =>
  buildRoomChannelWsUrl(base, roomId, token, { deviceName: 'Test', clientId });
const voiceUrl = (base: string, token: string, roomId: string, clientId?: string) =>
  buildVoiceWsUrl(base, roomId, token, 'Test', clientId);

describe('room chat protocol helpers', () => {
  it('normalizes chat text: whitespace, controls, empties and length cap', () => {
    expect(normalizeRoomChatText('  hey\n\nthere\t you \u0007 ')).toBe('hey there you');
    expect(normalizeRoomChatText('   ')).toBeNull();
    expect(normalizeRoomChatText(42)).toBeNull();
    const long = normalizeRoomChatText('😂'.repeat(ROOM_CHAT_MAX_CHARS + 50))!;
    expect(Array.from(long)).toHaveLength(ROOM_CHAT_MAX_CHARS);
  });

  it('builds ws/wss room channel URLs with clientId', () => {
    const url = new URL(roomUrl('https://pc.tailnet.ts.net/', 'tok', 'room-1', 'client-abc123'));
    expect(url.protocol).toBe('wss:');
    expect(url.pathname).toBe('/api/room/ws');
    expect(url.searchParams.get('roomId')).toBe('room-1');
    expect(url.searchParams.get('clientId')).toBe('client-abc123');
  });

  it('delivers reactions once per app instance and never back to the sender app', () => {
    const peers = [
      { peerId: 'ayush-room', clientKey: 'u1:a', mode: 'room' as const },
      { peerId: 'ayush-voice', clientKey: 'u1:a', mode: 'voice' as const },
      { peerId: 'amrita-room', clientKey: 'u2:b', mode: 'room' as const },
      { peerId: 'amrita-voice', clientKey: 'u2:b', mode: 'voice' as const },
      { peerId: 'android-voice', clientKey: null, mode: 'voice' as const },
    ];
    expect(selectReactionRecipients({ peerId: 'amrita-room', clientKey: 'u2:b' }, peers)).toEqual([
      'ayush-room',
      'android-voice',
    ]);
    expect(selectReactionRecipients({ peerId: 'android-voice', clientKey: null }, peers)).toEqual([
      'ayush-room',
      'amrita-room',
    ]);
  });
});

describe('companion server room channel (/api/room/ws)', () => {
  it('relays chat within the room only, stamps server identity, and acks the sender', async () => {
    const { httpUrl } = await startServer();
    const ayush = await open(roomUrl(httpUrl, 'tok-ayush', 'room-1', 'client-ayush-1'));
    const amrita = await open(roomUrl(httpUrl, 'tok-amrita', 'room-1', 'client-amrita-1'));
    const other = await open(roomUrl(httpUrl, 'tok-guest', 'room-2', 'client-guest-1'));

    amrita.send({ type: 'chat', text: '  that twist 😮\nwow ', clientMsgId: 'm1', userName: 'Spoof' });
    const ack = await amrita.next((m) => m.type === 'chat-ack');
    const chat = await ayush.next((m) => m.type === 'chat');
    expect(ack).toMatchObject({ clientMsgId: 'm1', id: chat.id, sentAt: chat.sentAt });
    expect(chat).toMatchObject({
      userId: 'user-amrita',
      userName: 'Amrita',
      text: 'that twist 😮 wow',
      clientMsgId: 'm1',
    });

    await new Promise((r) => setTimeout(r, 50));
    expect(amrita.count('chat')).toBe(0); // no echo to the sender
    expect(other.count('chat')).toBe(0); // other rooms never see it
  });

  it('keeps chat-only members out of voice presence and voice peer events', async () => {
    const { httpUrl } = await startServer();
    const voiceAyush = await open(voiceUrl(httpUrl, 'tok-ayush', 'room-1'));
    await open(roomUrl(httpUrl, 'tok-amrita', 'room-1', 'client-amrita-1'));

    const res = await fetch(`${httpUrl}/api/voice/rooms`);
    const body = (await res.json()) as VoiceRoomsResponse;
    expect(body.rooms['room-1']?.map((p) => p.userName)).toEqual(['Ayush']);
    await new Promise((r) => setTimeout(r, 50));
    expect(voiceAyush.count('peer-joined')).toBe(0);
  });

  it('validates chat payloads and rate-limits bursts', async () => {
    const { httpUrl } = await startServer();
    const ayush = await open(roomUrl(httpUrl, 'tok-ayush', 'room-1', 'client-ayush-1'));
    await open(roomUrl(httpUrl, 'tok-amrita', 'room-1', 'client-amrita-1'));

    ayush.send({ type: 'chat', text: '   ', clientMsgId: 'empty' });
    expect(await ayush.next((m) => m.type === 'error')).toMatchObject({ clientMsgId: 'empty' });

    ayush.send({ type: 'signal', toPeerId: 'x', signalType: 'offer', sdp: 'x' });
    expect(await ayush.next((m) => m.type === 'error')).toMatchObject({
      message: expect.stringContaining('Unsupported room channel message type'),
    });

    for (let i = 0; i < ROOM_CHAT_RATE_MAX + 2; i++) {
      ayush.send({ type: 'chat', text: `msg ${i}`, clientMsgId: `r${i}` });
    }
    const limited = await ayush.next(
      (m) => m.type === 'error' && String(m.message).includes('rate limit'),
    );
    expect(limited.clientMsgId).toBe(`r${ROOM_CHAT_RATE_MAX}`);
  });

  it('delivers each reaction once per app across voice + room connections', async () => {
    const { httpUrl } = await startServer();
    const ayushRoom = await open(roomUrl(httpUrl, 'tok-ayush', 'room-1', 'client-ayush-1'));
    const ayushVoice = await open(voiceUrl(httpUrl, 'tok-ayush', 'room-1', 'client-ayush-1'));
    const amritaRoom = await open(roomUrl(httpUrl, 'tok-amrita', 'room-1', 'client-amrita-1'));
    const amritaVoice = await open(voiceUrl(httpUrl, 'tok-amrita', 'room-1', 'client-amrita-1'));
    const androidVoice = await open(voiceUrl(httpUrl, 'tok-guest', 'room-1'));

    amritaRoom.send({ type: 'reaction', reactionId: 'fire', emoji: '🔥' });
    await ayushRoom.next((m) => m.type === 'reaction');
    await androidVoice.next((m) => m.type === 'reaction');

    androidVoice.send({ type: 'reaction', reactionId: 'clap', emoji: '👏' });
    await ayushRoom.next((m) => m.type === 'reaction' && m.reactionId === 'clap');
    await amritaRoom.next((m) => m.type === 'reaction' && m.reactionId === 'clap');

    await new Promise((r) => setTimeout(r, 60));
    expect(ayushVoice.count('reaction')).toBe(0);
    expect(amritaVoice.count('reaction')).toBe(0);
    expect(amritaRoom.count('reaction')).toBe(0);
    expect(ayushRoom.count('reaction')).toBe(0);
    expect(androidVoice.count('reaction')).toBe(0);
  });
});

describe('RoomChannelClient', () => {
  function makeClient(sockets: WebSocket[] = []) {
    const client = new RoomChannelClient({
      createSocket: (url) => {
        const ws = new WebSocket(url);
        sockets.push(ws);
        return ws as unknown as RoomChannelSocket;
      },
      reconnectDelaysMs: [30],
    });
    const events: RoomChannelEvent[] = [];
    client.subscribe((e) => events.push(e));
    cleanups.push(async () => client.disconnect());
    return { client, events, sockets };
  }

  it('exchanges chat and reactions, acks sends, and reconnects after a drop', async () => {
    const { httpUrl } = await startServer();
    const a = makeClient();
    const b = makeClient();
    a.client.connect({
      transcoderUrl: httpUrl,
      token: 'tok-ayush',
      roomId: 'room-1',
      deviceName: 'PC',
      clientId: 'client-ayush-1',
    });
    b.client.connect({
      transcoderUrl: httpUrl,
      token: 'tok-amrita',
      roomId: 'room-1',
      deviceName: 'Laptop',
      clientId: 'client-amrita-1',
    });
    await vi.waitFor(() => {
      expect(a.client.isConnected()).toBe(true);
      expect(b.client.isConnected()).toBe(true);
    });
    expect(a.client.sendChat('   ')).toBeNull();

    const sent = a.client.sendChat('popcorn ready? 🍿')!;
    expect(sent.text).toBe('popcorn ready? 🍿');
    await vi.waitFor(() => {
      expect(b.events.some((e) => e.type === 'chat' && e.message.text === sent.text)).toBe(true);
      expect(a.events.some((e) => e.type === 'chat-ack' && e.clientMsgId === sent.clientMsgId)).toBe(
        true,
      );
    });
    const received = b.events.find((e) => e.type === 'chat');
    expect(received).toMatchObject({ message: { userName: 'Ayush' } });

    expect(b.client.sendReaction('laugh')).toBe(true);
    await vi.waitFor(() =>
      expect(
        a.events.some(
          (e) => e.type === 'reaction' && e.event.reactionId === 'laugh' && e.event.label === 'Haha',
        ),
      ).toBe(true),
    );

    // Server-side drop -> client reconnects on its own
    a.sockets[0].terminate();
    await vi.waitFor(() =>
      expect(a.events.some((e) => e.type === 'status' && e.status === 'reconnecting')).toBe(true),
    );
    await vi.waitFor(() => {
      expect(a.client.isConnected()).toBe(true);
      expect(a.sockets.length).toBe(2);
    });

    a.client.disconnect();
    expect(a.client.getStatus()).toBe('idle');
    expect(a.client.sendChat('gone')).toBeNull();
  });
});
