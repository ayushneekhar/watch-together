import { getVoiceReactionById } from './voice';

/**
 * mpv draws its OSD with libass, which cannot render color emoji fonts (CBDT "Noto Color Emoji"
 * on Linux, COLR "Segoe UI Emoji" on Windows) and draws tofu boxes instead. Everything sent to
 * the HUD is therefore split into plain text plus references to the vector icons that
 * `watch-together-hud.lua` draws with ASS `{\p2}` shapes.
 */
export type HudIconId = 'laugh' | 'heart' | 'wow' | 'clap' | 'fire' | 'sparkle';

export const HUD_ICON_IDS: ReadonlyArray<HudIconId> = [
  'laugh',
  'heart',
  'wow',
  'clap',
  'fire',
  'sparkle',
];

export type HudTextSegment = { t: 'text'; v: string } | { t: 'icon'; id: HudIconId };

const EMOJI_ICON_MAP: ReadonlyMap<string, HudIconId> = new Map<string, HudIconId>([
  ['😂', 'laugh'],
  ['🤣', 'laugh'],
  ['😆', 'laugh'],
  ['😹', 'laugh'],
  ['❤', 'heart'],
  ['♥', 'heart'],
  ['💖', 'heart'],
  ['💕', 'heart'],
  ['💗', 'heart'],
  ['😍', 'heart'],
  ['🥰', 'heart'],
  ['😮', 'wow'],
  ['😯', 'wow'],
  ['😲', 'wow'],
  ['😱', 'wow'],
  ['🤯', 'wow'],
  ['👏', 'clap'],
  ['🙌', 'clap'],
  ['🔥', 'fire'],
]);

// Variation selectors, ZWJ, skin-tone modifiers, keycap combiner and emoji tag characters.
const EMOJI_JOINERS_RE = /\uFE0E|\uFE0F|\u200D|\u20E3|\uD83C[\uDFFB-\uDFFF]|\uDB40[\uDC20-\uDC7F]/g;
const PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const REGIONAL_INDICATOR_RE = /[\u{1F1E6}-\u{1F1FF}]/u;
// Any remaining C0/C1 controls or line separators would break ASS lines.
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;

function splitGraphemes(text: string): string[] {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return Array.from(seg.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

function isEmojiGrapheme(g: string): boolean {
  if (REGIONAL_INDICATOR_RE.test(g)) return true;
  if (g.includes('\u20E3')) return true; // keycap 1️⃣
  if (!PICTOGRAPHIC_RE.test(g) && !EMOJI_PRESENTATION_RE.test(g)) return false;
  if (EMOJI_PRESENTATION_RE.test(g)) return true;
  if (g.includes('\uFE0F') || g.includes('\u200D')) return true;
  // Text-presentation pictographs outside the BMP have no monochrome glyph in common OSD fonts
  const cp = g.codePointAt(0) ?? 0;
  return cp >= 0x1f000;
}

/** Map an emoji (with or without VS16 / skin tone) to one of the HUD's vector icons. */
export function hudIconForEmoji(emoji: string): HudIconId | null {
  const base = emoji.replace(EMOJI_JOINERS_RE, '');
  const direct = EMOJI_ICON_MAP.get(base);
  if (direct) return direct;
  // ZWJ sequences such as ❤️‍🔥: use the first mapped component
  for (const ch of Array.from(base)) {
    const mapped = EMOJI_ICON_MAP.get(ch);
    if (mapped) return mapped;
  }
  return null;
}

/**
 * Split text into HUD-safe text runs and vector icon references. Known emoji map to their icon,
 * other emoji become a single `sparkle` placeholder (never a tofu box), and stray variation
 * selectors / joiners / control characters are removed.
 */
export function segmentHudText(raw: string, maxChars = 200): HudTextSegment[] {
  if (typeof raw !== 'string' || !raw) return [];
  const text = raw.replace(/[\r\n\t]+/g, ' ').replace(CONTROL_RE, '');
  const out: HudTextSegment[] = [];
  let budget = Math.max(1, maxChars);

  const pushText = (s: string) => {
    if (!s) return;
    const last = out[out.length - 1];
    if (last && last.t === 'text') last.v += s;
    else out.push({ t: 'text', v: s });
  };

  for (const g of splitGraphemes(text)) {
    if (budget <= 0) {
      pushText('…');
      break;
    }
    if (isEmojiGrapheme(g)) {
      const id = hudIconForEmoji(g) ?? 'sparkle';
      const last = out[out.length - 1];
      // Collapse runs of unknown emoji (e.g. 🍕🍿🎬) into one placeholder
      if (!(id === 'sparkle' && last && last.t === 'icon' && last.id === 'sparkle')) {
        out.push({ t: 'icon', id });
      }
      budget -= 1;
      continue;
    }
    const cleaned = g.replace(EMOJI_JOINERS_RE, '');
    if (cleaned) {
      pushText(cleaned);
      budget -= 1;
    }
  }

  // Trim outer whitespace and collapse internal runs
  for (const seg of out) {
    if (seg.t === 'text') seg.v = seg.v.replace(/ {2,}/g, ' ');
  }
  const first = out[0];
  if (first && first.t === 'text') first.v = first.v.replace(/^\s+/, '');
  const last = out[out.length - 1];
  if (last && last.t === 'text') last.v = last.v.replace(/\s+$/, '');
  return out.filter((s) => s.t === 'icon' || s.v.length > 0);
}

/** Plain HUD-safe text: emoji are dropped (used for names, labels and status toasts). */
export function stripHudEmoji(raw: string): string {
  return segmentHudText(raw, 10_000)
    .map((s) => (s.t === 'text' ? s.v : ' '))
    .join('')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** Pick the vector icon for a reaction: preset id first, then the emoji itself, else sparkle. */
export function resolveHudReactionIcon(input: { reactionId?: unknown; emoji?: unknown }): HudIconId {
  const preset = getVoiceReactionById(input.reactionId);
  if (preset) return preset.id;
  if (typeof input.emoji === 'string') {
    const mapped = hudIconForEmoji(input.emoji);
    if (mapped) return mapped;
  }
  return 'sparkle';
}
