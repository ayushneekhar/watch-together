import { describe, expect, it } from 'vitest';
import {
  buildVoiceRoomsUrl,
  buildVoiceWsUrl,
  compareUtf8Lexicographical,
  getVoiceReactionById,
  getVoiceReactionBySlot,
  isLoopbackAddress,
  normalizeVoiceDeviceName,
  normalizeVoiceReactionEmoji,
  normalizeVoiceRoomId,
  PeerIceCandidateQueue,
  resolveVoiceReaction,
  shouldInitiateWebRtcOffer,
  VOICE_DEFAULT_DEVICE_NAME,
  VOICE_ICE_SERVERS,
  VOICE_REACTIONS,
} from '../shared/voice';

describe('WebRTC deterministic initiator & voice helpers', () => {
  it('configures Google STUN server matching Android client', () => {
    expect(VOICE_ICE_SERVERS).toEqual([{ urls: 'stun:stun.l.google.com:19302' }]);
  });

  it('deterministically picks exactly one initiator for any distinct peer pair (anti-glare)', () => {
    const pairs: Array<[string, string]> = [
      ['a1111111-0000-4000-8000-000000000001', 'b2222222-0000-4000-8000-000000000002'],
      ['f9999999-aaaa-4000-8000-000000000000', '00000001-ffff-4000-8000-ffffffffffff'],
      ['peer-2', 'peer-10'],
      ['beta', 'alpha'],
    ];

    for (const [a, b] of pairs) {
      const aInitiates = shouldInitiateWebRtcOffer(a, b);
      const bInitiates = shouldInitiateWebRtcOffer(b, a);
      expect(aInitiates).not.toBe(bInitiates);
      expect(aInitiates).toBe(a > b);
    }

    expect(shouldInitiateWebRtcOffer('same-id', 'same-id')).toBe(false);
    expect(shouldInitiateWebRtcOffer('', 'peer-1')).toBe(false);
  });

  it('compares UTF-8 bytes lexicographically', () => {
    expect(compareUtf8Lexicographical('a', 'b')).toBeLessThan(0);
    expect(compareUtf8Lexicographical('b', 'a')).toBeGreaterThan(0);
    expect(compareUtf8Lexicographical('abc', 'abc')).toBe(0);
    expect(compareUtf8Lexicographical('abc', 'abcd')).toBeLessThan(0);
  });

  it('buffers trickle ICE candidates per peer until remoteDescription is set', () => {
    const queue = new PeerIceCandidateQueue();
    const cand1 = { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 };
    const cand2 = { candidate: 'candidate:2', sdpMid: '0', sdpMLineIndex: 0 };
    const otherCand = { candidate: 'candidate:other', sdpMid: '0', sdpMLineIndex: 0 };

    expect(queue.isRemoteDescriptionReady('peer-a')).toBe(false);
    expect(queue.enqueue('peer-a', cand1)).toBe(true);
    expect(queue.enqueue('peer-a', cand2)).toBe(true);
    expect(queue.enqueue('peer-b', otherCand)).toBe(true);
    expect(queue.pendingCount('peer-a')).toBe(2);
    expect(queue.pendingCount('peer-b')).toBe(1);

    const drainedA = queue.markRemoteDescriptionReady('peer-a');
    expect(drainedA).toEqual([cand1, cand2]);
    expect(queue.isRemoteDescriptionReady('peer-a')).toBe(true);
    expect(queue.pendingCount('peer-a')).toBe(0);

    // Once ready, enqueue returns false so caller adds candidate directly
    expect(queue.enqueue('peer-a', cand1)).toBe(false);
    // Peer B remains untouched
    expect(queue.pendingCount('peer-b')).toBe(1);

    queue.clearPeer('peer-a');
    expect(queue.isRemoteDescriptionReady('peer-a')).toBe(false);

    queue.clearAll();
    expect(queue.pendingCount('peer-b')).toBe(0);
  });

  it('validates and normalizes roomId and deviceName', () => {
    expect(normalizeVoiceRoomId('  abc_123-XYZ  ')).toBe('abc_123-XYZ');
    expect(normalizeVoiceRoomId('')).toBeNull();
    expect(normalizeVoiceRoomId('   ')).toBeNull();
    expect(normalizeVoiceRoomId('bad room')).toBeNull();
    expect(normalizeVoiceRoomId('../escape')).toBeNull();
    expect(normalizeVoiceRoomId('a'.repeat(128))).toHaveLength(128);
    expect(normalizeVoiceRoomId('a'.repeat(129))).toBeNull();

    expect(normalizeVoiceDeviceName(undefined)).toBe(VOICE_DEFAULT_DEVICE_NAME);
    expect(normalizeVoiceDeviceName('   ')).toBe(VOICE_DEFAULT_DEVICE_NAME);
    expect(normalizeVoiceDeviceName('  Amrita MacBook  ')).toBe('Amrita MacBook');
    expect(normalizeVoiceDeviceName('x'.repeat(80))).toHaveLength(64);
  });

  it('builds voice WebSocket and REST presence URLs cleanly', () => {
    expect(
      buildVoiceWsUrl(
        'https://ayushlive-hp-pavilion.tail65e4a4.ts.net:8925/',
        'group-42',
        'secret-tok',
        'Watch Together (Mac)',
      ),
    ).toBe(
      'wss://ayushlive-hp-pavilion.tail65e4a4.ts.net:8925/api/voice/ws?roomId=group-42&token=secret-tok&deviceName=Watch+Together+%28Mac%29',
    );

    expect(buildVoiceWsUrl('http://127.0.0.1:8925', 'room1', 'tok')).toBe(
      'ws://127.0.0.1:8925/api/voice/ws?roomId=room1&token=tok&deviceName=Watch+Together',
    );

    expect(buildVoiceRoomsUrl('https://host:8925///')).toBe('https://host:8925/api/voice/rooms');
  });

  it('identifies loopback addresses accurately', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('100.64.0.5')).toBe(false);
    expect(isLoopbackAddress('192.168.1.10')).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });

  it('resolves and validates emoji reactions cleanly', () => {
    expect(VOICE_REACTIONS).toHaveLength(5);
    expect(getVoiceReactionBySlot(1)?.id).toBe('laugh');
    expect(getVoiceReactionBySlot(5)?.id).toBe('fire');
    expect(getVoiceReactionBySlot(0)).toBeNull();
    expect(getVoiceReactionBySlot(6)).toBeNull();
    expect(getVoiceReactionById('heart')?.emoji).toBe('❤️');
    expect(getVoiceReactionById('unknown')).toBeNull();

    expect(resolveVoiceReaction({ reactionId: 'wow' })).toEqual({
      reactionId: 'wow',
      emoji: '😮',
      label: 'Whoa',
    });
    expect(resolveVoiceReaction({ emoji: '❤' })).toEqual({
      reactionId: 'heart',
      emoji: '❤️',
      label: 'Love',
    });
    expect(resolveVoiceReaction({ emoji: '🎉' })).toEqual({
      emoji: '🎉',
      label: '',
    });

    expect(normalizeVoiceReactionEmoji('   ')).toBeNull();
    expect(normalizeVoiceReactionEmoji('😂\n')).toBeNull();
    expect(normalizeVoiceReactionEmoji('a'.repeat(17))).toBeNull();
    expect(resolveVoiceReaction({ emoji: '\u0007' })).toBeNull();
  });
});
