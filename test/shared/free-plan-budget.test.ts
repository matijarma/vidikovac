import { describe, expect, it } from 'vitest';
import { baselineShare, HEADROOM } from '../../shared/free-plan-budget';

// The no-viewer baseline of every Durable Object class, summed, against the
// Workers Free limits: it must leave HEADROOM for viewers on every limit.
describe('free-plan budget', () => {
  it('keeps every share of the no-viewer baseline within HEADROOM', () => {
    for (const [limit, share] of Object.entries(baselineShare())) expect(share, limit).toBeLessThanOrEqual(HEADROOM);
  });

  it('sums rows written over the classes against 100,000 a day', () => {
    expect(Math.abs(baselineShare().rowsWritten - (9_500 + 13_000 + 2_500 + 150) / 100_000)).toBeLessThan(1e-9);
  });
});
