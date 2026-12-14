import { describe, expect, it } from 'vitest';
import { evaluatePlaybackRecommendation } from '../shared/connection-advisor';
import { TICKS_PER_SECOND } from '../shared/types';

describe('evaluatePlaybackRecommendation', () => {
  it('recommends streaming on fast 200 Mbps connection', () => {
    const advice = evaluatePlaybackRecommendation({
      measuredMbps: 185,
      fileSizeBytes: 8 * 1024 * 1024 * 1024, // 8 GB 2-hour movie (~9 Mbps)
      runtimeTicks: 7200 * TICKS_PER_SECOND,
    });
    expect(advice.recommendation).toBe('stream');
    expect(advice.suggestedQuality).toBe('original');
    expect(advice.measuredMbps).toBe(185);
  });

  it('recommends downloading 540p on very slow 2 Mbps connection', () => {
    const advice = evaluatePlaybackRecommendation({
      measuredMbps: 2.1,
      fileSizeBytes: 4 * 1024 * 1024 * 1024,
      runtimeTicks: 7200 * TICKS_PER_SECOND,
    });
    expect(advice.recommendation).toBe('download');
    expect(advice.suggestedQuality).toBe('540p');
  });

  it('recommends downloading 720p on slow 5 Mbps hostel Wi-Fi', () => {
    const advice = evaluatePlaybackRecommendation({
      measuredMbps: 5.4,
      fileSizeBytes: 4 * 1024 * 1024 * 1024,
      runtimeTicks: 7200 * TICKS_PER_SECOND,
    });
    expect(advice.recommendation).toBe('download');
    expect(advice.suggestedQuality).toBe('720p');
  });

  it('recommends downloading 1080p on moderate 14 Mbps connection', () => {
    const advice = evaluatePlaybackRecommendation({
      measuredMbps: 14.2,
      fileSizeBytes: 6 * 1024 * 1024 * 1024,
      runtimeTicks: 7200 * TICKS_PER_SECOND,
    });
    expect(advice.recommendation).toBe('download');
    expect(advice.suggestedQuality).toBe('1080p');
  });

  it('recommends downloading for huge 4K remux even on 40 Mbps connection', () => {
    // 50 GB 2-hour movie = ~58 Mbps bitrate -> needs > 125 Mbps to direct-stream safely
    const advice = evaluatePlaybackRecommendation({
      measuredMbps: 40,
      fileSizeBytes: 50 * 1024 * 1024 * 1024,
      runtimeTicks: 7200 * TICKS_PER_SECOND,
    });
    expect(advice.recommendation).toBe('download');
  });
});
