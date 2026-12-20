import { describe, expect, it } from 'vitest';
import {
  dedupeContinueWatching,
  dedupeHomeData,
  dedupeLibraryItems,
  dedupeRecentlyAdded,
  normalizeTitle,
} from '../shared/home-dedupe';
import { hasWideBackdrop, heroBackdropUrl, pickHeroItems } from '../shared/home-hero';
import type { HomeData, MediaItem } from '../shared/types';

const backdrop = (id: string) => `http://jf/Items/${id}/Images/Backdrop?maxWidth=1280&quality=88`;

function movie(id: string, name: string, year?: number, extra: Partial<MediaItem> = {}): MediaItem {
  return { id, name, type: 'Movie', productionYear: year, ...extra };
}

function series(id: string, name: string, year?: number, extra: Partial<MediaItem> = {}): MediaItem {
  return { id, name, type: 'Series', productionYear: year, ...extra };
}

function episode(
  id: string,
  seriesId: string,
  seriesName: string,
  season: number,
  ep: number,
  extra: Partial<MediaItem> = {},
): MediaItem {
  return {
    id,
    name: `Episode ${ep}`,
    type: 'Episode',
    seriesId,
    seriesName,
    parentIndexNumber: season,
    indexNumber: ep,
    ...extra,
  };
}

const ids = (items: MediaItem[]) => items.map((i) => i.id);

describe('normalizeTitle', () => {
  it('ignores case, punctuation, diacritics and ampersands', () => {
    expect(normalizeTitle('The Sound of Magic')).toBe(normalizeTitle('the sound of magic!'));
    expect(normalizeTitle('Brothérs')).toBe('brothers');
    expect(normalizeTitle('Fast & Furious')).toBe(normalizeTitle('Fast and Furious'));
    expect(normalizeTitle(undefined)).toBe('');
  });
});

describe('dedupeContinueWatching', () => {
  it('keeps one entry per series, the first (most recently played) one', () => {
    const items = [
      episode('e8', 'fool', 'Fool Night', 1, 8),
      episode('e7', 'fool', 'Fool Night', 1, 7),
      movie('m1', 'Brothers', 2024),
      episode('e6', 'fool', 'Fool Night', 1, 6),
      episode('e5', 'fool', 'Fool Night', 1, 5),
    ];
    expect(ids(dedupeContinueWatching(items))).toEqual(['e8', 'm1']);
  });

  it('collapses the same show from two libraries with different series ids', () => {
    const items = [
      episode('local-e2', 'local-fool', 'Fool Night', 1, 2),
      episode('cloud-e3', 'cloud-fool', 'Fool Night', 1, 3),
    ];
    expect(ids(dedupeContinueWatching(items))).toEqual(['local-e2']);
  });

  it('does not reorder or swap entries for a "better" copy', () => {
    const items = [
      movie('sd', 'Brothers', 2024, { height: 480, playbackPositionTicks: 10 }),
      movie('hd', 'Brothers', 2024, { height: 2160, playbackPositionTicks: 10 }),
    ];
    expect(ids(dedupeContinueWatching(items))).toEqual(['sd']);
  });

  it('applies the limit after deduping', () => {
    const items = [
      episode('a1', 'a', 'A', 1, 1),
      episode('a2', 'a', 'A', 1, 2),
      episode('b1', 'b', 'B', 1, 1),
      episode('c1', 'c', 'C', 1, 1),
    ];
    expect(ids(dedupeContinueWatching(items, 2))).toEqual(['a1', 'b1']);
  });
});

describe('dedupeRecentlyAdded', () => {
  it('drops exact id duplicates', () => {
    const items = [series('s1', 'Grand Blue Dreaming', 2018), series('s1', 'Grand Blue Dreaming', 2018)];
    expect(ids(dedupeRecentlyAdded(items))).toEqual(['s1']);
  });

  it('collapses the same series from two libraries by title and year', () => {
    const items = [
      series('local', 'The Sound of Magic', 2022),
      movie('m', 'Brothers', 2024),
      series('cloud', 'The Sound of Magic', 2022),
    ];
    expect(ids(dedupeRecentlyAdded(items))).toEqual(['local', 'm']);
  });

  it('keeps titles that only share a name but differ in year', () => {
    const items = [movie('a', 'Brothers', 2009), movie('b', 'Brothers', 2024)];
    expect(ids(dedupeRecentlyAdded(items))).toEqual(['a', 'b']);
  });

  it('prefers the Series card over a loose episode of the same show, in the episode slot', () => {
    const items = [
      episode('e1', 'gbd', 'Grand Blue Dreaming', 1, 1),
      movie('m', 'Brothers', 2024),
      series('gbd', 'Grand Blue Dreaming', 2018),
    ];
    const out = dedupeRecentlyAdded(items);
    expect(ids(out)).toEqual(['gbd', 'm']);
    expect(out[0].type).toBe('Series');
  });

  it('promotes episodes to their known Series entry', () => {
    const show = series('fool', 'Fool Night', 2025);
    const items = [episode('e5', 'fool', 'Fool Night', 1, 5), episode('e6', 'fool', 'Fool Night', 1, 6)];
    const out = dedupeRecentlyAdded(items, { seriesById: new Map([['fool', show]]) });
    expect(out).toEqual([show]);
  });

  it('keeps a single representative episode when the series is unknown', () => {
    const items = [
      episode('e5', 'fool', 'Fool Night', 1, 5),
      episode('e6', 'fool', 'Fool Night', 1, 6),
      episode('x1', 'other', 'Other Show', 1, 1),
    ];
    expect(ids(dedupeRecentlyAdded(items))).toEqual(['e5', 'x1']);
  });

  it('prefers the higher-quality copy of a duplicated movie', () => {
    const items = [
      movie('sd', 'Brothers', 2024, { height: 720, fileSizeBytes: 1e9 }),
      movie('uhd', 'Brothers', 2024, { height: 2160, fileSizeBytes: 2e10 }),
    ];
    expect(ids(dedupeRecentlyAdded(items))).toEqual(['uhd']);
  });

  it('applies the limit after deduping', () => {
    const items = [movie('a', 'A'), movie('a2', 'A'), movie('b', 'B'), movie('c', 'C')];
    expect(ids(dedupeRecentlyAdded(items, { limit: 2 }))).toEqual(['a', 'b']);
  });
});

describe('dedupeLibraryItems', () => {
  it('dedupes movies by id and by (title, year), preferring the copy with progress', () => {
    const items = [
      movie('a', 'Brothers', 2024),
      movie('a', 'Brothers', 2024),
      movie('b', 'Dune', 2021),
      movie('c', 'brothers', 2024, { playbackPositionTicks: 1000 }),
    ];
    const out = dedupeLibraryItems(items);
    expect(ids(out)).toEqual(['c', 'b']);
  });

  it('does not merge a movie and a series with the same title', () => {
    const items = [movie('m', 'Fargo', 1996), series('s', 'Fargo', 1996)];
    expect(ids(dedupeLibraryItems(items))).toEqual(['m', 's']);
  });
});

describe('dedupeHomeData', () => {
  it('cleans every row and promotes recently added episodes using the shows list', () => {
    const fool = series('fool', 'Fool Night', 2025);
    const raw: HomeData = {
      continueWatching: [
        episode('e8', 'fool', 'Fool Night', 1, 8),
        episode('e7', 'fool', 'Fool Night', 1, 7),
      ],
      recentlyAdded: [
        episode('e8', 'fool', 'Fool Night', 1, 8),
        episode('e7', 'fool', 'Fool Night', 1, 7),
        movie('m1', 'Brothers', 2024),
        movie('m2', 'Brothers', 2024),
      ],
      movies: [movie('m1', 'Brothers', 2024), movie('m2', 'Brothers', 2024)],
      shows: [fool, series('fool-cloud', 'Fool Night', 2025)],
    };
    const out = dedupeHomeData(raw);
    expect(ids(out.continueWatching)).toEqual(['e8']);
    expect(ids(out.recentlyAdded)).toEqual(['fool', 'm1']);
    expect(ids(out.movies)).toEqual(['m1']);
    expect(ids(out.shows)).toEqual(['fool']);
  });
});

describe('pickHeroItems', () => {
  const empty: HomeData = { continueWatching: [], recentlyAdded: [], movies: [], shows: [] };

  it('only uses real backdrops, not poster fallbacks', () => {
    expect(hasWideBackdrop(movie('a', 'A', 2020, { backdropUrl: backdrop('a') }))).toBe(true);
    expect(
      hasWideBackdrop(
        movie('b', 'B', 2020, { backdropUrl: 'http://jf/Items/b/Images/Primary?maxWidth=960' }),
      ),
    ).toBe(false);
    expect(hasWideBackdrop(movie('c', 'C'))).toBe(false);
  });

  it('leads with Continue Watching, then Recently Added, one entry per show, capped', () => {
    const data: HomeData = {
      ...empty,
      continueWatching: [
        episode('e8', 'fool', 'Fool Night', 1, 8, { backdropUrl: backdrop('fool') }),
        movie('cw2', 'Dune', 2021, { backdropUrl: backdrop('cw2') }),
      ],
      recentlyAdded: [
        series('fool', 'Fool Night', 2025, { backdropUrl: backdrop('fool') }),
        movie('noart', 'No Art', 2020),
        movie('r1', 'Brothers', 2024, { backdropUrl: backdrop('r1') }),
        movie('r2', 'Grand Blue', 2018, { backdropUrl: backdrop('r2') }),
      ],
      movies: [movie('lib', 'Library Pick', 2010, { backdropUrl: backdrop('lib') })],
    };
    expect(ids(pickHeroItems(data, 4))).toEqual(['e8', 'r1', 'r2', 'cw2']);
    expect(ids(pickHeroItems(data))).toEqual(['e8', 'r1', 'r2', 'cw2', 'lib']);
  });

  it('returns nothing without data', () => {
    expect(pickHeroItems(null)).toEqual([]);
    expect(pickHeroItems(empty)).toEqual([]);
  });

  it('requests a larger backdrop rendition', () => {
    expect(heroBackdropUrl(backdrop('a'))).toContain('maxWidth=1920');
    expect(heroBackdropUrl('http://jf/x.jpg')).toBe('http://jf/x.jpg');
  });
});
