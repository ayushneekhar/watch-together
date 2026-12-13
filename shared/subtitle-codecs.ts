/**
 * Subtitle codec classification shared by the transcoder server and the desktop client.
 *
 * The transcoder only maps text subtitle streams into its MKV output (bitmap PGS/VobSub/DVB
 * streams are dropped), so the client must apply the exact same rule when it maps Jellyfin
 * stream indices onto the embedded tracks of a transcoded download.
 */

/** Text subtitle codecs the transcoder stream-copies into the output MKV (ffprobe names). */
export const TEXT_SUB_COPY_CODECS: ReadonlySet<string> = new Set([
  'ass',
  'ssa',
  'subrip',
  'srt',
  'webvtt',
]);

/** Text subtitle codecs the transcoder converts to SRT in the output MKV (ffprobe names). */
export const TEXT_SUB_CONVERT_CODECS: ReadonlySet<string> = new Set(['mov_text', 'text', 'ttml']);

/** Bitmap subtitle codecs, using both ffprobe and Jellyfin-normalized names. */
export const BITMAP_SUB_CODECS: ReadonlySet<string> = new Set([
  'pgssub',
  'pgs',
  'hdmv_pgs_subtitle',
  'dvd_subtitle',
  'dvdsub',
  'vobsub',
  'dvb_subtitle',
  'dvbsub',
  'xsub',
]);

/** Extra Jellyfin codec aliases for text codecs the transcoder keeps. */
const JELLYFIN_TEXT_ALIASES: Record<string, string> = {
  vtt: 'webvtt',
  mov_text: 'mov_text',
  tx3g: 'mov_text',
};

export function isBitmapSubtitleCodec(codec?: string | null): boolean {
  return BITMAP_SUB_CODECS.has((codec || '').trim().toLowerCase());
}

/** True when the transcoder keeps a subtitle stream with this codec in its MKV output. */
export function isTranscoderKeptSubtitleCodec(codec?: string | null): boolean {
  const raw = (codec || '').trim().toLowerCase();
  const c = JELLYFIN_TEXT_ALIASES[raw] ?? raw;
  return TEXT_SUB_COPY_CODECS.has(c) || TEXT_SUB_CONVERT_CODECS.has(c);
}
