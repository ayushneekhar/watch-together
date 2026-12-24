import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  hudIconForEmoji,
  HUD_ICON_IDS,
  resolveHudReactionIcon,
  segmentHudText,
  stripHudEmoji,
} from '../shared/hud-text';
import {
  buildMpvHudChatCommand,
  buildMpvHudReactionCommand,
  buildMpvHudStateCommand,
  buildMpvHudToastCommand,
  createInactiveMpvHudVoiceState,
  MPV_HUD_CHAT_MESSAGE,
  MPV_HUD_REACTION_MESSAGE,
} from '../shared/mpv-hud';
import { VOICE_REACTIONS } from '../shared/voice';
import { HUD_SCRIPT_PATH, loadHudScript, toAssFile } from './helpers/lua-hud-harness';

// Any 4-byte UTF-8 char (SMP emoji, flags, skin tones) or VS16/ZWJ renders as tofu in libass.
const TOFU_RISK_RE = /[\u{10000}-\u{10FFFF}]|\uFE0F|\u200D/u;

function sendCmd(h: ReturnType<typeof loadHudScript>, cmd: [string, string, string] | null) {
  expect(cmd).not.toBeNull();
  h.send(cmd![1], cmd![2]);
}

describe('HUD emoji segmentation (shared/hud-text)', () => {
  it('maps every reaction preset (with or without VS16) to its own vector icon', () => {
    for (const preset of VOICE_REACTIONS) {
      expect(hudIconForEmoji(preset.emoji)).toBe(preset.id);
      expect(hudIconForEmoji(`${preset.emoji}\uFE0F`)).toBe(preset.id);
      expect(resolveHudReactionIcon({ reactionId: preset.id, emoji: '?' })).toBe(preset.id);
      expect(HUD_ICON_IDS).toContain(preset.id);
    }
    expect(hudIconForEmoji('👏🏽')).toBe('clap'); // skin tone modifier
    expect(hudIconForEmoji('❤️‍🔥')).toBe('heart'); // ZWJ sequence
    expect(resolveHudReactionIcon({ emoji: '🍕' })).toBe('sparkle');
  });

  it('splits chat text into text runs and icons, with sparkle for unknown emoji', () => {
    expect(segmentHudText('lol 😂 that ❤️ scene')).toEqual([
      { t: 'text', v: 'lol ' },
      { t: 'icon', id: 'laugh' },
      { t: 'text', v: ' that ' },
      { t: 'icon', id: 'heart' },
      { t: 'text', v: ' scene' },
    ]);
    // Runs of unknown emoji collapse into a single placeholder; flags and keycaps too
    expect(segmentHudText('snacks 🍕🍿🎬 now')).toEqual([
      { t: 'text', v: 'snacks ' },
      { t: 'icon', id: 'sparkle' },
      { t: 'text', v: ' now' },
    ]);
    expect(segmentHudText('🇮🇳 1️⃣')).toEqual([
      { t: 'icon', id: 'sparkle' },
      { t: 'text', v: ' ' },
      { t: 'icon', id: 'sparkle' },
    ]);
  });

  it('keeps plain symbols, strips stray selectors and control characters, and caps length', () => {
    expect(segmentHudText('Rock™ © ★ ok')).toEqual([{ t: 'text', v: 'Rock™ © ★ ok' }]);
    expect(segmentHudText('a\uFE0F\u200Db\nc\u0007d')).toEqual([{ t: 'text', v: 'ab cd' }]);
    const capped = segmentHudText('x'.repeat(500), 10);
    expect(capped).toEqual([{ t: 'text', v: 'xxxxxxxxxx…' }]);
    expect(stripHudEmoji('  Amrita 💖  ')).toBe('Amrita');
    expect(stripHudEmoji('🔥')).toBe('');
    for (const seg of segmentHudText('👨‍👩‍👧 family 😮‍💨 🏳️‍🌈 🫠')) {
      if (seg.t === 'text') expect(seg.v).not.toMatch(TOFU_RISK_RE);
    }
  });

  it('builds tofu-free HUD payloads for reactions, chat and toasts', () => {
    const reaction = JSON.parse(
      buildMpvHudReactionCommand({
        reactionId: 'wow',
        emoji: '😮',
        label: 'Whoa',
        senderName: 'Ayush 🔥',
        fromSelf: false,
      })[2],
    );
    expect(reaction).toMatchObject({ icon: 'wow', label: 'Whoa', senderName: 'Ayush' });

    const chat = buildMpvHudChatCommand({ senderName: 'Amrita', text: 'hi 👏', fromSelf: false });
    expect(chat![1]).toBe(MPV_HUD_CHAT_MESSAGE);
    expect(JSON.parse(chat![2])).toEqual({
      senderName: 'Amrita',
      segments: [
        { t: 'text', v: 'hi ' },
        { t: 'icon', id: 'clap' },
      ],
      fromSelf: false,
      durationMs: 4500,
    });
    expect(buildMpvHudChatCommand({ senderName: 'A', text: '   ', fromSelf: false })).toBeNull();

    const toast = JSON.parse(buildMpvHudToastCommand({ text: 'Voice connected · Amrita 💖' })[2]);
    expect(toast.text).toBe('Voice connected · Amrita');
  });
});

describe('watch-together-hud.lua (executed in a Lua VM with a mocked mpv API)', () => {
  it('loads cleanly, registers every HUD message and keeps the Alt hotkeys', () => {
    const h = loadHudScript();
    expect(h.registeredMessages()).toEqual([
      'wt-hud-chat',
      'wt-hud-reaction',
      'wt-hud-state',
      'wt-hud-toast',
    ]);
    expect(h.bindings()).toEqual(
      expect.arrayContaining(['Alt+m', 'Alt+v', 'Alt+UP', 'Alt+DOWN', 'Alt+1', 'Alt+5']),
    );
  });

  it('stays Lua 5.1 / LuaJIT compatible (no 5.3-only operators or stdlib)', () => {
    const src = fs.readFileSync(HUD_SCRIPT_PATH, 'utf-8');
    const code = src
      .split('\n')
      .map((l) => l.replace(/--.*$/, ''))
      .join('\n')
      .replace(/"(?:[^"\\]|\\.)*"/g, '""');
    expect(code).not.toMatch(/\/\/|>>|<<|\bgoto\b|\butf8\./);
    expect(code).not.toMatch(/[^~]&[^H]/);
  });

  it('draws every preset reaction as layered ASS vector shapes without any emoji glyph', () => {
    for (const preset of VOICE_REACTIONS) {
      const h = loadHudScript();
      sendCmd(
        h,
        buildMpvHudReactionCommand({
          reactionId: preset.id,
          emoji: preset.emoji,
          label: preset.label,
          senderName: 'Amrita',
          fromSelf: false,
        }),
      );
      h.setTime(100.5);
      h.send('wt-hud-state', buildMpvHudStateCommand(createInactiveMpvHudVoiceState())[2]);
      const data = h.overlayData();
      expect(data).toContain('\\p2}m ');
      expect(data).toContain(`Amrita · ${preset.label}`);
      expect(data).not.toMatch(TOFU_RISK_RE);
      expect(data).not.toContain(preset.emoji);
    }
  });

  it('falls back to vector icons for legacy emoji-only payloads (incl. unknown emoji)', () => {
    const h = loadHudScript();
    h.send(MPV_HUD_REACTION_MESSAGE, { emoji: '😂', label: '', senderName: 'Old', fromSelf: false });
    h.send(MPV_HUD_REACTION_MESSAGE, { emoji: '🍕', label: '', senderName: 'Pizza', fromSelf: false });
    const data = h.overlayData();
    expect(data.match(/\\p2}m /g)!.length).toBeGreaterThanOrEqual(3); // laugh (2 layers) + sparkle
    expect(data).not.toMatch(TOFU_RISK_RE);
  });

  it('renders chat cards with inline icons, truncation and no tofu-risk characters', () => {
    const h = loadHudScript();
    sendCmd(
      h,
      buildMpvHudChatCommand({
        senderName: 'Amrita',
        text: `lol 😂 that scene ❤️ ${'and it keeps going '.repeat(10)}`,
        fromSelf: false,
      }),
    );
    // A raw emoji sneaking into a text segment is still stripped by the Lua safety net
    h.send(MPV_HUD_CHAT_MESSAGE, {
      senderName: 'Ayush 🔥',
      segments: [{ t: 'text', v: 'raw 🍿 bytes\uFE0F' }, { t: 'icon', id: 'not-an-icon' }],
      fromSelf: true,
      durationMs: 4000,
    });
    const data = h.overlayData();
    expect(data).toContain('Amrita');
    expect(data).toContain('lol ');
    expect(data).toContain('\\pbo');
    expect(data).toContain('…');
    expect(data).toContain('raw bytes');
    expect(data).not.toMatch(TOFU_RISK_RE);
    expect(data).not.toContain('{\\p0}{');
  });

  it('stacks voice pill, toast, chat and reactions top-down without overlap, then fades out', () => {
    const h = loadHudScript();
    sendCmd(h, [
      ...buildMpvHudStateCommand({
        ...createInactiveMpvHudVoiceState(),
        active: true,
        partnerName: 'Amrita',
        partnerCount: 1,
        partnerConnected: true,
      }),
    ] as [string, string, string]);
    sendCmd(h, buildMpvHudToastCommand({ text: 'Amrita joined voice', tone: 'accent' }));
    sendCmd(h, buildMpvHudChatCommand({ senderName: 'Amrita', text: 'hey!', fromSelf: false }));
    sendCmd(h, buildMpvHudChatCommand({ senderName: 'Ayush', text: 'hi 👋', fromSelf: true }));
    sendCmd(
      h,
      buildMpvHudReactionCommand({
        reactionId: 'fire',
        emoji: '🔥',
        label: 'Fire',
        senderName: 'Amrita',
        fromSelf: false,
      }),
    );

    for (const t of [100.0, 100.6, 101.2, 101.9]) {
      h.setTime(t);
      h.send('wt-hud-state', buildMpvHudStateCommand({
        ...createInactiveMpvHudVoiceState(),
        active: true,
        partnerName: 'Amrita',
        partnerCount: 1,
        partnerConnected: true,
      })[2]);
      // Card backgrounds are the bordered rounded-rect drawings, in stacking order
      const cards = h
        .overlayData()
        .split('\n')
        .filter((l) => l.includes('\\bord1.2'))
        .map((l) => {
          const pos = /\\pos\((\d+),(-?\d+)\)/.exec(l)!;
          const path = /\\p1}(.*)\{\\p0}/.exec(l)![1];
          const ys = path.match(/-?\d+/g)!.map(Number).filter((_, i) => i % 2 === 1);
          return { top: Number(pos[2]), bottom: Number(pos[2]) + Math.max(...ys) };
        });
      if (t < 101.5) expect(cards.length).toBe(5);
      for (let i = 1; i < cards.length; i++) {
        expect(cards[i].top).toBeGreaterThanOrEqual(cards[i - 1].bottom);
      }
      expect(cards[0].top).toBeGreaterThan(0);
    }

    // After the chat duration (~4.5s) everything except the voice pill has faded away
    h.setTime(106);
    h.send('wt-hud-state', buildMpvHudStateCommand(createInactiveMpvHudVoiceState())[2]);
    expect(h.overlayData()).toBe('');
  });

  it('types a chat reply inside mpv without triggering playback keys', () => {
    const h = loadHudScript();
    const before = h.bindings();
    h.press('Alt+c');
    expect(h.overlayData()).toContain('Enter to send');
    expect(h.bindings()).toEqual(expect.arrayContaining(['any_unicode', 'LEFT', 'RIGHT']));

    // `j` is normally a forced subtitle hotkey on streams and must be typable here
    h.press(...'jj hé😂x', 'BS');
    expect(h.overlayData()).toContain('jj hé☺');
    expect(h.overlayData()).not.toMatch(TOFU_RISK_RE);
    h.press('ENTER');
    expect(h.commands()).toEqual(['script-message wt-hud-action chat-send jj hé😂']);
    expect(h.overlayData()).toBe('');
    expect(h.bindings().sort()).toEqual(before.sort());

    // Esc cancels and blank messages are not sent
    h.press('Alt+c', 'a', 'ESC', 'Alt+c', ' ', 'ENTER');
    expect(h.commands()).toHaveLength(1);
    h.press('j');
    expect(h.commands()[1]).toBe('script-message wt-hud-action sub-cycle next');

    // Long drafts keep the end visible
    h.press('Alt+c', ...'a'.repeat(200), 'z');
    expect(h.overlayData()).toMatch(/a+z\{/);
    expect(h.overlayData()).not.toContain('a'.repeat(150));
  });

  it('keeps received messages up while a reply is being typed', () => {
    const h = loadHudScript();
    sendCmd(h, buildMpvHudChatCommand({ senderName: 'Amrita', text: 'hey', fromSelf: false }));
    h.setTime(104);
    h.press('Alt+c');
    for (const t of [105, 106, 107]) {
      h.setTime(t);
      h.press('a');
      expect(h.overlayData()).toContain('hey');
    }
    h.press('ESC');
    h.setTime(110);
    h.send('wt-hud-state', buildMpvHudStateCommand(createInactiveMpvHudVoiceState())[2]);
    expect(h.overlayData()).toBe('');
  });

  it('hints how to reply under received messages only', () => {
    const h = loadHudScript();
    sendCmd(h, buildMpvHudChatCommand({ senderName: 'Ayush', text: 'hi', fromSelf: true }));
    expect(h.overlayData()).not.toContain('to reply');
    sendCmd(h, buildMpvHudChatCommand({ senderName: 'Amrita', text: 'hey', fromSelf: false }));
    expect(h.overlayData()).toContain('Alt+C to reply');
  });

  it('optionally dumps a libass-ready .ass preview (WT_HUD_ASS_DUMP=/path.ass)', () => {
    const target = process.env.WT_HUD_ASS_DUMP;
    const h = loadHudScript();
    sendCmd(h, buildMpvHudChatCommand({ senderName: 'Amrita', text: 'lol 😂 ❤️', fromSelf: false }));
    for (const preset of VOICE_REACTIONS.slice(0, 4)) {
      sendCmd(
        h,
        buildMpvHudReactionCommand({
          reactionId: preset.id,
          emoji: preset.emoji,
          label: preset.label,
          senderName: 'Ayush',
          fromSelf: true,
        }),
      );
    }
    const ass = toAssFile(h.overlayData(), h.overlayResX());
    expect(ass).toContain('PlayResX: 1280');
    if (target) fs.writeFileSync(target, ass);
  });
});
