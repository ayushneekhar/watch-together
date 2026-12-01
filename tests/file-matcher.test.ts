import { describe, expect, it } from 'vitest';
import { matchFileToLibrary, parseVideoFilename } from '../shared/file-matcher';
import type { MediaItem } from '../shared/types';

const SAMPLE_LIBRARY: MediaItem[] = [
  {
    id: 'mov-dune2',
    name: 'Dune: Part Two',
    type: 'Movie',
    productionYear: 2024,
    originalFileName: 'Dune.Part.Two.2024.2160p.WEB-DL.mkv',
  },
  {
    id: 'mov-dune1',
    name: 'Dune',
    type: 'Movie',
    productionYear: 2021,
  },
  {
    id: 'mov-inception',
    name: 'Inception',
    type: 'Movie',
    productionYear: 2010,
  },
  {
    id: 'ep-mob-s3e4',
    name: 'Divine Tree 1 ~The Founder Appears~',
    type: 'Episode',
    seriesName: 'Mob Psycho 100',
    parentIndexNumber: 3,
    indexNumber: 4,
    originalFileName: '[Sokudo] Mob Psycho 100 III S03E04 [1080p BD AV1][dual audio].mkv',
  },
  {
    id: 'ep-mob-s3e5',
    name: 'Divine Tree 2 ~Peace~',
    type: 'Episode',
    seriesName: 'Mob Psycho 100',
    parentIndexNumber: 3,
    indexNumber: 5,
  },
];

describe('parseVideoFilename', () => {
  it('parses scene movie filenames with year and codec noise', () => {
    const p = parseVideoFilename('/Downloads/Dune.Part.Two.2024.1080p.BluRay.x265.10bit-PSA.mkv');
    expect(p.cleanTitle).toBe('dune part two');
    expect(p.year).toBe(2024);
    expect(p.seasonNumber).toBeUndefined();
    expect(p.episodeNumber).toBeUndefined();
  });

  it('parses anime episode filenames with bracket tags and SxxExx', () => {
    const p = parseVideoFilename(
      '/Videos/[Sokudo] Mob Psycho 100 III S03E04 [1080p BD AV1][dual audio].mkv',
    );
    expect(p.cleanTitle).toBe('mob psycho 100 iii');
    expect(p.seasonNumber).toBe(3);
    expect(p.episodeNumber).toBe(4);
  });

  it('parses 1x02 episode format', () => {
    const p = parseVideoFilename('/Shows/Mob.Psycho.100.3x05.720p.mkv');
    expect(p.seasonNumber).toBe(3);
    expect(p.episodeNumber).toBe(5);
  });
});

describe('matchFileToLibrary', () => {
  it('matches exact original Jellyfin filename with 1.0 confidence', () => {
    const res = matchFileToLibrary(
      'C:\\Users\\Amrita\\Downloads\\[Sokudo] Mob Psycho 100 III S03E04 [1080p BD AV1][dual audio].mkv',
      SAMPLE_LIBRARY,
    );
    expect(res.item?.id).toBe('ep-mob-s3e4');
    expect(res.confidence).toBe('high');
    expect(res.score).toBe(1.0);
  });

  it('matches differently encoded movie files by title + year', () => {
    const res = matchFileToLibrary(
      'C:\\Users\\Amrita\\Videos\\Dune.Part.Two.2024.720p.YIFY.mp4',
      SAMPLE_LIBRARY,
    );
    expect(res.item?.id).toBe('mov-dune2');
    expect(res.confidence).toBe('high');
  });

  it('distinguishes Dune (2021) from Dune: Part Two (2024)', () => {
    const res = matchFileToLibrary('/Movies/Dune (2021) 1080p.mkv', SAMPLE_LIBRARY);
    expect(res.item?.id).toBe('mov-dune1');
    expect(res.confidence).toBe('high');
  });

  it('matches anime episode with different release group by series + season + episode', () => {
    const res = matchFileToLibrary(
      '/Downloads/[SubsPlease] Mob Psycho 100 S03E05 (1080p).mkv',
      SAMPLE_LIBRARY,
    );
    expect(res.item?.id).toBe('ep-mob-s3e5');
    expect(res.confidence).toBe('high');
  });

  it('returns none for unrelated files', () => {
    const res = matchFileToLibrary('/Downloads/Random_Holiday_Vlog_2025.mp4', SAMPLE_LIBRARY);
    expect(res.item).toBeNull();
    expect(res.confidence).toBe('none');
  });
});
