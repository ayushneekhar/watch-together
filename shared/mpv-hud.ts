import {
  resolveHudReactionIcon,
  segmentHudText,
  stripHudEmoji,
  type HudIconId,
  type HudTextSegment,
} from './hud-text';
import { VOICE_REACTIONS, type VoiceReactionId, type VoiceReactionPreset } from './voice';

export const MPV_HUD_ACTION_MESSAGE = 'wt-hud-action';
export const MPV_HUD_STATE_MESSAGE = 'wt-hud-state';
export const MPV_HUD_TOAST_MESSAGE = 'wt-hud-toast';
export const MPV_HUD_REACTION_MESSAGE = 'wt-hud-reaction';
export const MPV_HUD_CHAT_MESSAGE = 'wt-hud-chat';

export const MPV_HUD_CHAT_MAX_CHARS = 140;
export const MPV_HUD_CHAT_DEFAULT_DURATION_MS = 4500;

export const MPV_HUD_VOLUME_STEP_PCT = 10;
export const MPV_HUD_MIN_VOLUME_DELTA = -50;
export const MPV_HUD_MAX_VOLUME_DELTA = 50;

export type MpvHudToastTone = 'info' | 'accent' | 'warn' | 'muted';

export interface MpvHudVoiceState {
  active: boolean;
  muted: boolean;
  selfSpeaking: boolean;
  pttActive: boolean;
  partnerName: string | null;
  partnerConnected: boolean;
  partnerMuted: boolean;
  partnerSpeaking: boolean;
  partnerCount: number;
  voiceVolumePct: number;
  duckingActive: boolean;
}

export interface MpvHudToast {
  text: string;
  tone?: MpvHudToastTone;
  durationMs?: number;
}

export interface MpvHudReaction {
  /** Preset id; lets the HUD draw the matching vector icon instead of a color emoji glyph. */
  reactionId?: VoiceReactionId;
  emoji: string;
  label: string;
  senderName: string;
  fromSelf: boolean;
  durationMs?: number;
}

export interface MpvHudChat {
  senderName: string;
  text: string;
  fromSelf: boolean;
  durationMs?: number;
}

export interface MpvHudReactionPayload {
  icon: HudIconId;
  emoji: string;
  label: string;
  senderName: string;
  fromSelf: boolean;
  durationMs: number;
}

export interface MpvHudChatPayload {
  senderName: string;
  segments: HudTextSegment[];
  fromSelf: boolean;
  durationMs: number;
}

export type MpvHudAction =
  | { type: 'hud-ready' }
  | { type: 'mic-toggle' }
  | { type: 'ptt-down' }
  | { type: 'ptt-up' }
  | { type: 'voice-vol-delta'; deltaPct: number }
  | { type: 'reaction'; slot: 1 | 2 | 3 | 4 | 5 }
  | { type: 'sub-cycle'; direction: 'next' | 'prev' }
  | { type: 'chat-send'; text: string };

export interface MpvHudShortcutSpec {
  id: 'mic-toggle' | 'ptt' | 'voice-vol' | 'reactions' | 'chat';
  keysWin: string;
  keysMac: string;
  shortLabel: string;
  description: string;
}

/**
 * Audited against mpv's built-in input.conf and Windows/macOS OS shortcuts:
 * - Avoids Space/Arrows/f/s/v/m/j/#/9/0/1-8/z/q/o/i (mpv defaults)
 * - Avoids Ctrl+Up/Down (macOS Mission Control) and Ctrl+Space (IME/Spotlight)
 * - Uses Alt (Option on macOS) consistently across all voice & reaction controls
 */
export const MPV_HUD_SHORTCUTS: ReadonlyArray<MpvHudShortcutSpec> = [
  {
    id: 'mic-toggle',
    keysWin: 'Alt+M',
    keysMac: '⌥M',
    shortLabel: 'Mute',
    description: 'Toggle microphone mute',
  },
  {
    id: 'ptt',
    keysWin: 'Alt+V',
    keysMac: '⌥V',
    shortLabel: 'Hold PTT',
    description: 'Hold for Push-to-Talk',
  },
  {
    id: 'voice-vol',
    keysWin: 'Alt+↑/↓',
    keysMac: '⌥↑/↓',
    shortLabel: 'Partner vol',
    description: 'Adjust partner voice volume (±10%)',
  },
  {
    id: 'reactions',
    keysWin: 'Alt+1–5',
    keysMac: '⌥1–5',
    shortLabel: 'React',
    description: 'Send floating emoji reactions',
  },
  {
    id: 'chat',
    keysWin: 'Alt+C',
    keysMac: '⌥C',
    shortLabel: 'Chat',
    description: 'Type a chat message over the video',
  },
];

export function formatMpvHudShortcutLegend(platform: string): string {
  const isMac = platform === 'darwin';
  return MPV_HUD_SHORTCUTS.map(
    (s) => `${isMac ? s.keysMac : s.keysWin} ${s.shortLabel}`,
  ).join(' · ');
}

export function createInactiveMpvHudVoiceState(): MpvHudVoiceState {
  return {
    active: false,
    muted: false,
    selfSpeaking: false,
    pttActive: false,
    partnerName: null,
    partnerConnected: false,
    partnerMuted: false,
    partnerSpeaking: false,
    partnerCount: 0,
    voiceVolumePct: 100,
    duckingActive: false,
  };
}

/**
 * Parse a raw mpv `client-message` event's `args` array emitted by `watch-together-hud.lua`.
 * Expected wire format from Lua:
 *   mp.commandv("script-message", "wt-hud-action", <action>, [<arg>])
 */
export function parseMpvHudClientMessage(args: unknown): MpvHudAction | null {
  if (!Array.isArray(args) || args.length < 2) return null;
  if (args[0] !== MPV_HUD_ACTION_MESSAGE) return null;

  const action = args[1];
  if (typeof action !== 'string') return null;

  switch (action) {
    case 'hud-ready':
      return { type: 'hud-ready' };
    case 'mic-toggle':
      return { type: 'mic-toggle' };
    case 'ptt-down':
      return { type: 'ptt-down' };
    case 'ptt-up':
      return { type: 'ptt-up' };
    case 'voice-vol-delta': {
      const raw = args[2];
      const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
      if (!Number.isFinite(parsed) || parsed === 0) return null;
      const clamped = Math.max(
        MPV_HUD_MIN_VOLUME_DELTA,
        Math.min(MPV_HUD_MAX_VOLUME_DELTA, Math.round(parsed)),
      );
      if (clamped === 0) return null;
      return { type: 'voice-vol-delta', deltaPct: clamped };
    }
    case 'reaction': {
      const raw = args[2];
      const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > VOICE_REACTIONS.length) {
        return null;
      }
      return { type: 'reaction', slot: parsed as VoiceReactionPreset['slot'] };
    }
    case 'sub-cycle': {
      const dir = args[2];
      if (dir !== 'next' && dir !== 'prev') return null;
      return { type: 'sub-cycle', direction: dir };
    }
    case 'chat-send': {
      const text = args[2];
      if (typeof text !== 'string' || !text.trim()) return null;
      return { type: 'chat-send', text };
    }
    default:
      return null;
  }
}

export function buildMpvHudStateCommand(state: MpvHudVoiceState): [string, string, string] {
  return ['script-message', MPV_HUD_STATE_MESSAGE, JSON.stringify(state)];
}

export function buildMpvHudToastCommand(toast: MpvHudToast): [string, string, string] {
  const payload: Required<MpvHudToast> = {
    text: stripHudEmoji(toast.text).slice(0, 120),
    tone: toast.tone ?? 'info',
    durationMs: Math.max(500, Math.min(8000, Math.round(toast.durationMs ?? 2000))),
  };
  return ['script-message', MPV_HUD_TOAST_MESSAGE, JSON.stringify(payload)];
}

export function buildMpvHudReactionCommand(reaction: MpvHudReaction): [string, string, string] {
  const payload: MpvHudReactionPayload = {
    icon: resolveHudReactionIcon({ reactionId: reaction.reactionId, emoji: reaction.emoji }),
    emoji: reaction.emoji.slice(0, 16),
    label: stripHudEmoji(reaction.label).slice(0, 24),
    senderName: stripHudEmoji(reaction.senderName).slice(0, 32),
    fromSelf: Boolean(reaction.fromSelf),
    durationMs: Math.max(800, Math.min(6000, Math.round(reaction.durationMs ?? 2400))),
  };
  return ['script-message', MPV_HUD_REACTION_MESSAGE, JSON.stringify(payload)];
}

export function buildMpvHudChatCommand(chat: MpvHudChat): [string, string, string] | null {
  const segments = segmentHudText(chat.text, MPV_HUD_CHAT_MAX_CHARS);
  if (segments.length === 0) return null;
  const payload: MpvHudChatPayload = {
    senderName: stripHudEmoji(chat.senderName).slice(0, 32) || 'Partner',
    segments,
    fromSelf: Boolean(chat.fromSelf),
    durationMs: Math.max(
      1500,
      Math.min(8000, Math.round(chat.durationMs ?? MPV_HUD_CHAT_DEFAULT_DURATION_MS)),
    ),
  };
  return ['script-message', MPV_HUD_CHAT_MESSAGE, JSON.stringify(payload)];
}
