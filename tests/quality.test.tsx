import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { evaluatePlaybackRecommendation } from '../shared/connection-advisor';
import { availableQualities, resolveQuality } from '../shared/quality';
import type { MediaItem, QualityProfile } from '../shared/types';
import { ItemDetailModal } from '../src/components/ItemDetailModal';
import { MissingDownloadModal } from '../src/components/MissingDownloadModal';

describe('source quality tiers', () => {
  const all = ['540p', '720p', '1080p', 'original'];
  const hd = ['540p', '720p', 'original'];
  const sd = ['540p', 'original'];

  it.each([
    [3840, 2160, all],
    [1920, 800, all],
    [1600, 640, all],
    [1440, 900, all],
    [1280, 720, hd],
    [1280, 536, hd],
    [1100, 450, hd],
    [1024, 600, hd],
    [800, 400, sd],
    [720, 480, sd],
    [640, 360, ['original']],
    [1280, undefined, hd],
    [undefined, 480, sd],
    [undefined, undefined, all],
    [0, 0, all],
    [NaN, -1, all],
  ] as const)('offers valid profiles for %s × %s', (width, height, expected) => {
    expect(availableQualities({ width, height })).toEqual(expected);
  });

  it('falls back to original for unavailable or invalid settings', () => {
    const options = availableQualities({ width: 720, height: 480 });
    expect(resolveQuality('1080p', options)).toBe('original');
    expect(resolveQuality('720p', options)).toBe('original');
    expect(resolveQuality('540p', options)).toBe('540p');
    expect(resolveQuality('unknown' as QualityProfile, options)).toBe('original');
  });
});

const episode: MediaItem = {
  id: 'ep-1',
  name: 'Episode 1',
  type: 'Episode',
  width: 1920,
  height: 800,
};

function renderPrompt(item: MediaItem, defaultQuality: QualityProfile) {
  return renderToStaticMarkup(
    <MissingDownloadModal
      item={item}
      defaultQuality={defaultQuality}
      advice={evaluatePlaybackRecommendation({ measuredMbps: null })}
      description=""
      onDownloadFirst={vi.fn()}
      onLinkExisting={vi.fn()}
      onStreamFallback={vi.fn()}
      onDismiss={vi.fn()}
    />,
  );
}

function renderDetail(item: MediaItem, defaultQuality: QualityProfile) {
  return renderToStaticMarkup(
    <ItemDetailModal
      item={item}
      downloads={[]}
      defaultQuality={defaultQuality}
      watchButtonLabel="Watch Together"
      onClose={vi.fn()}
      onStartDownload={vi.fn()}
      onLinkFile={vi.fn()}
      onPlaySolo={vi.fn()}
      onWatchTogether={vi.fn()}
    />,
  );
}

describe('download quality pickers', () => {
  it.each(['original', '720p', '540p'] as const)(
    'selects the %s setting even when the advisor suggests 1080p',
    (quality) => {
      const prompt = renderPrompt(episode, quality);
      expect(prompt).toContain(`Download First (${quality})`);
      expect(prompt).toContain('1080p');
      expect(renderDetail(episode, quality)).toContain(`<option value="${quality}" selected="">`);
    },
  );

  it.each([renderDetail, renderPrompt])('%s hides higher profiles and selects original', (render) => {
    const hd = render({ ...episode, width: 1280, height: 536 }, '1080p');
    expect(hd).not.toContain('1080p');
    expect(hd).toContain('720p');
    expect(hd).toMatch(/\(original\)|value="original" selected/);

    const sd = render({ ...episode, width: 720, height: 480 }, '720p');
    expect(sd).not.toContain('1080p');
    expect(sd).not.toContain('720p');
    expect(sd).toContain('540p');
    expect(sd).toMatch(/\(original\)|value="original" selected/);
  });
});

describe('play now', () => {
  it('is offered next to Watch Together even without a local copy', () => {
    const html = renderDetail(episode, 'original');
    expect(html).toContain('Play Now');
    expect(html).toContain('Stream from the server without a room');
    expect(html).toContain('Already have the file?');
  });
});
