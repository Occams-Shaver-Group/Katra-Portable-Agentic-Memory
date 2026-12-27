/**
 * Security regression: future-dated timestamps must not inflate recency
 * beyond [0,1] (FINDING 588d5ec3).
 */
import { describe, it, expect } from 'vitest';
import {
  blendedScore,
  timeDecay,
  RECENCY_FLOOR,
} from '../../src/services/memory/vector-ranking.js';

const DAY = 86_400_000;

describe('vector ranking — future-dated timestamps are clamped', () => {
  it('keeps recency in [0,1] for future dates at any horizon', () => {
    for (const aheadDays of [1, 30, 100, 1000, 100_000]) {
      const decay = timeDecay(new Date(Date.now() + aheadDays * DAY));
      expect(Number.isFinite(decay)).toBe(true);
      expect(decay).toBeGreaterThanOrEqual(0);
      expect(decay).toBeLessThanOrEqual(1);
    }
  });

  it('never lets a future timestamp raise a document above its raw cosine', () => {
    const future = new Date(Date.now() + 1000 * DAY);
    const score = blendedScore(0.1, future);
    expect(score).toBeLessThanOrEqual(0.1);
    expect(score).toBeCloseTo(0.1, 6);
    expect(blendedScore(0.5, future)).toBeLessThanOrEqual(0.5);
  });

  it('still discounts genuinely old documents', () => {
    expect(blendedScore(0.5, new Date(Date.now() - 400 * DAY))).toBeCloseTo(
      0.5 * RECENCY_FLOOR,
      5,
    );
  });
});
