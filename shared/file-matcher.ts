import path from 'node:path';
import type { MediaItem } from './types';

export interface ParsedVideoFilename {
  rawStem: string;
  cleanTitle: string;
  tokens: string[];
  year?: number;
  seasonNumber?: number;
  episodeNumber?: number;
}

export interface LibraryMatchResult {
  item: MediaItem | null;
  score: number;
  confidence: 'high' | 'medium' | 'none';
}

const NOISE_TOKENS = new Set([
  '2160p',
  '1080p',
  '720p',
  '540p',
  '576p',
  '480p',
  '4k',
  'uhd',
  'hd',
  'sd',
  'bluray',
  'bdrip',
  'brrip',
  'bd',
  'remux',
  'webrip',
  'webdl',
  'web',
  'hdtv',
  'dvdrip',
  'x264',
  'x265',
  'h264',
  'h265',
  'hevc',
  'av1',
  'avc',
  'xvid',
  '10bit',
  '8bit',
  'hdr',
  'hdr10',
  'hdr10plus',
  'dv',
  'dovi',
  'sdr',
  'aac',
  'aac2',
  'ac3',
  'eac3',
  'ddp',
  'ddp5',
  'dd5',
  'dts',
  'dtshd',
  'truehd',
  'atmos',
  'flac',
  'opus',
  'mp3',
  '51',
  '71',
  '20',
  'dual',
  'audio',
  'multi',
  'subs',
  'sub',
  'esub',
  'eng',
  'english',
  'hindi',
  'jpn',
  'japanese',
  'proper',
  'repack',
  'extended',
  'uncut',
  'unrated',
  'directors',
  'cut',
  'remastered',
  'yify',
  'yts',
  'rarbg',
  'psa',
  'qxr',
  'tigole',
  'amzn',
  'nf',
  'netflix',
  'dsnp',
  'hmax',
  'atvp',
]);

export function normalizeText(input: string): string {
  return input
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function tokenizeTitle(input: string): string[] {
  const norm = normalizeText(input);
  if (!norm) return [];
  return norm.split(/\s+/).filter((t) => t.length > 0);
}

/**
 * Extract structured title, year, and SxxExx metadata from a video file name (and optional parent folder).
 */
export function parseVideoFilename(filePath: string): ParsedVideoFilename {
  const parts = filePath.split(/[/\\]+/).filter(Boolean);
  const base = parts[parts.length - 1] || path.basename(filePath);
  const rawStem = base.replace(/\.[^.]+$/, '');
  const parentName = parts.length >= 2 ? parts[parts.length - 2] : '';
  const grandParentName = parts.length >= 3 ? parts[parts.length - 3] : '';

  // Detect S01E02 or 1x02 patterns
  let seasonNumber: number | undefined;
  let episodeNumber: number | undefined;

  const seMatch = /(?:^|[^a-z0-9])s(\d{1,2})\s*[.\-_ ]?e(\d{1,3})(?:[^a-z0-9]|$)/i.exec(rawStem);
  if (seMatch) {
    seasonNumber = Number(seMatch[1]);
    episodeNumber = Number(seMatch[2]);
  } else {
    const xMatch = /(?:^|[^a-z0-9])(\d{1,2})x(\d{1,3})(?:[^a-z0-9]|$)/i.exec(rawStem);
    if (xMatch) {
      seasonNumber = Number(xMatch[1]);
      episodeNumber = Number(xMatch[2]);
    } else {
      const epOnlyMatch = /(?:^|[\s._-])(?:ep|episode)\s*(\d{1,3})(?:[^0-9]|$)/i.exec(rawStem);
      if (epOnlyMatch) {
        episodeNumber = Number(epOnlyMatch[1]);
        const parentSeason = /season\s*(\d{1,2})/i.exec(parentName);
        if (parentSeason) {
          seasonNumber = Number(parentSeason[1]);
        }
      }
    }
  }

  // Strip [tags] like [Sokudo], [1080p BD AV1], [dual audio]
  let working = rawStem.replace(/\[[^\]]*\]/g, ' ');

  // Extract 4-digit year (1920..2035), prefer last valid year outside resolution
  let year: number | undefined;
  const yearMatches = Array.from(working.matchAll(/(?:^|[^0-9])((?:19|20)\d{2})(?:[^0-9]|$)/g));
  for (const m of yearMatches) {
    const y = Number(m[1]);
    if (y >= 1920 && y <= 2035) {
      year = y;
    }
  }

  // Cut trailing release metadata starting at SxxExx or resolution or year
  const seIdx = working.search(/(?:^|[^a-z0-9])(?:s\d{1,2}\s*[.\-_ ]?e\d{1,3}|\d{1,2}x\d{1,3})(?:[^a-z0-9]|$)/i);
  if (seIdx > 0) {
    working = working.slice(0, seIdx);
  }

  const resIdx = working.search(/(?:^|[^a-z0-9])(2160p|1080p|720p|540p|480p|bluray|web[\s._-]?dl|webrip|bdrip|hdtv|x264|x265|hevc|av1)(?:[^a-z0-9]|$)/i);
  if (resIdx > 0) {
    working = working.slice(0, resIdx);
  }

  if (year) {
    const yearIdx = working.indexOf(String(year));
    if (yearIdx > 0) {
      working = working.slice(0, yearIdx);
    }
  }

  // Normalize separators & strip parentheses
  working = working.replace(/[()]/g, ' ');
  const rawTokens = tokenizeTitle(working);
  const tokens = rawTokens.filter((t) => !NOISE_TOKENS.has(t));

  // If stripping everything left no tokens (e.g. file named "S01E04.mkv"), borrow from parent folder
  let finalTokens = tokens;
  if (finalTokens.length === 0 && parentName) {
    const parentClean = parentName.replace(/season\s*\d+/i, '').trim();
    const source = parentClean || grandParentName;
    finalTokens = tokenizeTitle(source).filter((t) => !NOISE_TOKENS.has(t));
  }

  return {
    rawStem,
    cleanTitle: finalTokens.join(' '),
    tokens: finalTokens,
    year,
    seasonNumber,
    episodeNumber,
  };
}

function tokenSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let overlap = 0;
  for (const t of setA) {
    if (setB.has(t)) overlap++;
  }
  if (overlap === 0) return 0;
  // Blend Dice coefficient and containment so anime suffixes ("III") still match series name
  const dice = (2 * overlap) / (setA.size + setB.size);
  const minSize = Math.min(setA.size, setB.size);
  const containment = overlap / minSize;
  return dice * 0.65 + containment * 0.35;
}

/**
 * Match a local video file against all playable Jellyfin library items (Movies & Episodes).
 */
export function matchFileToLibrary(
  filePath: string,
  libraryItems: MediaItem[],
): LibraryMatchResult {
  const parsed = parseVideoFilename(filePath);
  const localNormStem = normalizeText(parsed.rawStem);

  let bestItem: MediaItem | null = null;
  let bestScore = 0;

  for (const item of libraryItems) {
    if (item.type !== 'Movie' && item.type !== 'Episode') continue;

    // 1. Exact original filename stem match (e.g., previously downloaded from Jellyfin!)
    if (item.originalFileName) {
      const jfStem = normalizeText(item.originalFileName.replace(/\.[^.]+$/, ''));
      if (jfStem && jfStem === localNormStem) {
        return { item, score: 1.0, confidence: 'high' };
      }
    }

    // 2. Episode matching
    if (item.type === 'Episode') {
      const seriesTokens = tokenizeTitle(item.seriesName || '');
      const epTitleTokens = tokenizeTitle(item.name || '');

      const hasEpisodeHint = parsed.episodeNumber !== undefined;
      if (!hasEpisodeHint) {
        // Without episode number, require strong series + episode title match
        const combined = [...seriesTokens, ...epTitleTokens];
        const sim = tokenSimilarity(parsed.tokens, combined);
        if (sim > bestScore && sim >= 0.8) {
          bestScore = sim * 0.85;
          bestItem = item;
        }
        continue;
      }

      if (item.indexNumber !== parsed.episodeNumber) continue;
      if (
        parsed.seasonNumber !== undefined &&
        item.parentIndexNumber !== undefined &&
        item.parentIndexNumber !== parsed.seasonNumber
      ) {
        continue;
      }

      const seriesSim = tokenSimilarity(parsed.tokens, seriesTokens);
      if (seriesSim < 0.35) continue;

      let score = 0.55 + seriesSim * 0.4;
      if (parsed.seasonNumber !== undefined && item.parentIndexNumber === parsed.seasonNumber) {
        score += 0.05;
      }
      if (epTitleTokens.length > 0) {
        const epSim = tokenSimilarity(tokenizeTitle(parsed.rawStem), epTitleTokens);
        score += epSim * 0.05;
      }
      score = Math.min(0.99, score);

      if (score > bestScore) {
        bestScore = score;
        bestItem = item;
      }
      continue;
    }

    // 3. Movie matching
    if (parsed.episodeNumber !== undefined && parsed.seasonNumber !== undefined) {
      // Strongly looks like a TV episode; penalize movies
      continue;
    }

    const movieTokens = tokenizeTitle(item.name || '');
    const sim = tokenSimilarity(parsed.tokens, movieTokens);
    if (sim < 0.45) continue;

    let score = sim;
    if (parsed.year && item.productionYear) {
      if (parsed.year === item.productionYear) {
        score = Math.min(0.99, score + 0.12);
      } else if (Math.abs(parsed.year - item.productionYear) <= 1) {
        score = Math.min(0.98, score + 0.04);
      } else {
        score -= 0.25;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestItem = item;
    }
  }

  if (!bestItem || bestScore < 0.55) {
    return { item: null, score: 0, confidence: 'none' };
  }

  return {
    item: bestItem,
    score: Math.round(bestScore * 1000) / 1000,
    confidence: bestScore >= 0.78 ? 'high' : 'medium',
  };
}
