import { isBitmapSubtitleCodec, isTranscoderKeptSubtitleCodec } from './subtitle-codecs';
import type { MediaStreamInfo, MpvTrack } from './types';

export interface TrackMappingOptions {
  /**
   * The playing file is a Watch Together transcoded download. The transcoder drops bitmap
   * (and unknown) subtitle codecs, so embedded subtitle ordinals shift.
   */
  transcoded?: boolean;
}

/** ISO 639-1 and 639-2/T codes mapped to the 639-2/B codes Jellyfin usually reports. */
const LANGUAGE_ALIASES: Record<string, string> = {
  en: 'eng',
  fr: 'fre',
  fra: 'fre',
  de: 'ger',
  deu: 'ger',
  es: 'spa',
  it: 'ita',
  ja: 'jpn',
  pt: 'por',
  ru: 'rus',
  zh: 'chi',
  zho: 'chi',
  ko: 'kor',
  hi: 'hin',
  ar: 'ara',
  nl: 'dut',
  nld: 'dut',
  sv: 'swe',
  no: 'nor',
  da: 'dan',
  fi: 'fin',
  pl: 'pol',
  tr: 'tur',
  cs: 'cze',
  ces: 'cze',
  el: 'gre',
  ell: 'gre',
  he: 'heb',
  hu: 'hun',
  ro: 'rum',
  ron: 'rum',
  th: 'tha',
  vi: 'vie',
  id: 'ind',
  uk: 'ukr',
  fa: 'per',
  fas: 'per',
  ta: 'tam',
  te: 'tel',
  bn: 'ben',
  ml: 'mal',
  mr: 'mar',
  ur: 'urd',
  // Full names sometimes used in sidecar file names ("Movie.English.srt")
  english: 'eng',
  french: 'fre',
  german: 'ger',
  spanish: 'spa',
  italian: 'ita',
  japanese: 'jpn',
  portuguese: 'por',
  russian: 'rus',
  chinese: 'chi',
  korean: 'kor',
  hindi: 'hin',
  arabic: 'ara',
  dutch: 'dut',
};

export function normalizeLanguage(lang?: string | null): string | undefined {
  const raw = (lang || '').trim().toLowerCase();
  if (!raw || raw === 'und' || raw === 'unk') return undefined;
  // Accept "en-US" / "pt_BR" style tags by their primary subtag
  const primary = raw.split(/[-_]/)[0];
  return LANGUAGE_ALIASES[primary] ?? primary;
}

function normalizeTitle(title?: string | null): string {
  return (title || '').trim().toLowerCase();
}

export function isBitmapSubtitleStream(stream: MediaStreamInfo): boolean {
  if (isBitmapSubtitleCodec(stream.codec)) return true;
  return stream.isTextSubtitleStream === false;
}

/**
 * Jellyfin embedded subtitle streams, in container order, that should exist as embedded
 * tracks inside the file mpv is playing.
 */
export function embeddedSubtitleStreamsForSource(
  streams: MediaStreamInfo[] | undefined,
  opts: TrackMappingOptions = {},
): MediaStreamInfo[] {
  return (streams || [])
    .filter((s) => s.type === 'Subtitle' && !s.isExternal)
    .filter((s) => {
      if (!opts.transcoded) return true;
      if (s.codec) return isTranscoderKeptSubtitleCodec(s.codec);
      return !isBitmapSubtitleStream(s);
    })
    .sort((a, b) => a.index - b.index);
}

function streamMatchesTrack(stream: MediaStreamInfo, track: MpvTrack): boolean {
  if (normalizeLanguage(stream.language) !== normalizeLanguage(track.lang)) return false;
  if (normalizeTitle(stream.title) !== normalizeTitle(track.title)) return false;
  return Boolean(stream.isForced) === Boolean(track.forced);
}

function embeddedMpvSubs(tracks: MpvTrack[]): MpvTrack[] {
  return tracks.filter((t) => t.type === 'sub' && !t.external).sort((a, b) => a.id - b.id);
}

/**
 * Find the embedded mpv subtitle track for a Jellyfin embedded subtitle stream.
 * Matches by language + title + forced flag first (using container order to break ties),
 * then falls back to the ordinal among embedded subtitles, then to language only.
 */
export function findEmbeddedMpvSubTrack(
  stream: MediaStreamInfo,
  streams: MediaStreamInfo[] | undefined,
  tracks: MpvTrack[],
  opts: TrackMappingOptions = {},
): MpvTrack | undefined {
  if (stream.isExternal) return undefined;
  const mpvSubs = embeddedMpvSubs(tracks);
  if (mpvSubs.length === 0) return undefined;
  const jfSubs = embeddedSubtitleStreamsForSource(streams, opts);
  const presentInFile = jfSubs.some((s) => s.index === stream.index);

  const strict = mpvSubs.filter((t) => streamMatchesTrack(stream, t));
  if (strict.length === 1) return strict[0];
  if (strict.length > 1) {
    const twins = jfSubs.filter((s) => {
      return (
        normalizeLanguage(s.language) === normalizeLanguage(stream.language) &&
        normalizeTitle(s.title) === normalizeTitle(stream.title) &&
        Boolean(s.isForced) === Boolean(stream.isForced)
      );
    });
    const rank = twins.findIndex((s) => s.index === stream.index);
    // Track counts disagree when rank is out of range; fall through to ordinal/language
    if (rank >= 0 && strict[rank]) return strict[rank];
  }

  if (presentInFile) {
    const ordinal = jfSubs.findIndex((s) => s.index === stream.index);
    if (ordinal >= 0 && mpvSubs[ordinal]) return mpvSubs[ordinal];
  }

  const lang = normalizeLanguage(stream.language);
  if (lang) {
    return mpvSubs.find((t) => normalizeLanguage(t.lang) === lang);
  }
  return undefined;
}

/** Reverse of {@link findEmbeddedMpvSubTrack}: Jellyfin stream index for an embedded mpv track. */
export function mapEmbeddedMpvSubToJellyfinIndex(
  track: MpvTrack,
  streams: MediaStreamInfo[] | undefined,
  tracks: MpvTrack[],
  opts: TrackMappingOptions = {},
): number | undefined {
  if (track.type !== 'sub' || track.external) return undefined;
  const jfSubs = embeddedSubtitleStreamsForSource(streams, opts);
  if (jfSubs.length === 0) return undefined;
  const mpvSubs = embeddedMpvSubs(tracks);

  const strict = jfSubs.filter((s) => streamMatchesTrack(s, track));
  if (strict.length === 1) return strict[0].index;
  if (strict.length > 1) {
    const twins = mpvSubs.filter((t) => {
      return (
        normalizeLanguage(t.lang) === normalizeLanguage(track.lang) &&
        normalizeTitle(t.title) === normalizeTitle(track.title) &&
        Boolean(t.forced) === Boolean(track.forced)
      );
    });
    const rank = twins.findIndex((t) => t.id === track.id);
    if (rank >= 0 && strict[rank]) return strict[rank].index;
  }

  const ordinal = mpvSubs.findIndex((t) => t.id === track.id);
  return ordinal >= 0 ? jfSubs[ordinal]?.index : undefined;
}

/** Jellyfin audio stream index for an mpv audio track (embedded audio ordinal, then language). */
export function mapMpvAudioToJellyfinIndex(
  track: MpvTrack,
  streams: MediaStreamInfo[] | undefined,
  tracks: MpvTrack[],
): number | undefined {
  if (track.type !== 'audio' || track.external) return undefined;
  const jfAudio = (streams || [])
    .filter((s) => s.type === 'Audio' && !s.isExternal)
    .sort((a, b) => a.index - b.index);
  if (jfAudio.length === 0) return undefined;
  const mpvAudio = tracks
    .filter((t) => t.type === 'audio' && !t.external)
    .sort((a, b) => a.id - b.id);
  const ordinal = mpvAudio.findIndex((t) => t.id === track.id);
  if (ordinal >= 0 && jfAudio[ordinal] && mpvAudio.length === jfAudio.length) {
    return jfAudio[ordinal].index;
  }
  const lang = normalizeLanguage(track.lang);
  const byLang = lang ? jfAudio.filter((s) => normalizeLanguage(s.language) === lang) : [];
  if (byLang.length === 1) return byLang[0].index;
  return ordinal >= 0 ? jfAudio[ordinal]?.index : undefined;
}

/** Clean mpv track label for a subtitle loaded from Jellyfin, e.g. "English · External". */
export function formatSubtitleTrackTitle(stream: MediaStreamInfo): string {
  // Jellyfin display titles look like "English - SUBRIP - External"; keep the first segment.
  const displayHead = stream.displayTitle?.split(' - ')[0]?.trim();
  const base =
    stream.title?.trim() ||
    displayHead ||
    (stream.language ? stream.language.toUpperCase() : `Track ${stream.index}`);
  const parts = [base];
  if (stream.isForced && !/forced/i.test(base)) parts.push('Forced');
  if (stream.isExternal && !/external/i.test(base)) parts.push('External');
  return parts.join(' · ');
}

/**
 * Pick a small priority set of embedded text subtitles to pre-cache on disk when
 * streaming over HTTP (default track first, then English, then first remaining),
 * so common subtitle switches happen instantly without hammering Jellyfin.
 */
export function selectPriorityEmbeddedTextSubtitles(
  streams: MediaStreamInfo[] | undefined,
  maxCount = 2,
): MediaStreamInfo[] {
  if (maxCount <= 0) return [];
  const embeddedText = (streams || [])
    .filter((s) => s.type === 'Subtitle' && !s.isExternal && !isBitmapSubtitleStream(s))
    .sort((a, b) => a.index - b.index);
  if (embeddedText.length <= maxCount) return embeddedText;

  const picked: MediaStreamInfo[] = [];
  const seen = new Set<number>();
  const add = (stream: MediaStreamInfo | undefined) => {
    if (!stream || seen.has(stream.index) || picked.length >= maxCount) return;
    seen.add(stream.index);
    picked.push(stream);
  };

  add(embeddedText.find((s) => s.isDefault));
  add(embeddedText.find((s) => normalizeLanguage(s.language) === 'eng' && !s.isForced));
  add(embeddedText.find((s) => normalizeLanguage(s.language) === 'eng'));
  for (const s of embeddedText) {
    if (picked.length >= maxCount) break;
    add(s);
  }
  return picked;
}

/**
 * Deduplicate subtitle tracks in stream mode when an embedded track has already been
 * extracted and loaded as an external track with matching language and title.
 */
export function dedupeStreamSubtitleTracks(
  subTracks: MpvTrack[],
  activeSubId: number | null,
): MpvTrack[] {
  const externalKeys = new Set<string>();
  for (const t of subTracks) {
    if (!t.external) continue;
    const key = `${normalizeLanguage(t.lang) ?? ''}|${normalizeTitle(t.title)}`;
    if (key !== '|') externalKeys.add(key);
  }
  if (externalKeys.size === 0) return subTracks;

  return subTracks.filter((t) => {
    if (t.external || t.id === activeSubId) return true;
    const key = `${normalizeLanguage(t.lang) ?? ''}|${normalizeTitle(t.title)}`;
    return !externalKeys.has(key);
  });
}
