import { describe, expect, it } from 'vitest';
import { baselineShare, DAILY_CEILING, HEADROOM } from '../../shared/free-plan-budget';

// The no-viewer baseline of every Durable Object class, summed, against the
// Workers Free limits: it must leave HEADROOM for viewers on every limit.
describe('free-plan budget', () => {
  it('keeps every share of the no-viewer baseline within HEADROOM', () => {
    for (const [limit, share] of Object.entries(baselineShare())) expect(share, limit).toBeLessThanOrEqual(HEADROOM);
  });

  it('has room for the twin: its alarms, the cron and the timetable keeper', () => {
    expect(DAILY_CEILING.twin.doRequests).toBeGreaterThanOrEqual(8_640 + 144 + 144);
  });

  it('sums rows written over the classes against 100,000 a day', () => {
    expect(Math.abs(baselineShare().rowsWritten - (9_500 + 13_000 + 2_500 + 600 + 800) / 100_000)).toBeLessThan(1e-9);
  });

  it('gives the twin 1,500 R2 class A a day: two puts every 2 minutes', () => {
    expect(DAILY_CEILING.twin.r2ClassA).toBe(1_500);
    expect(DAILY_CEILING.twin.r2ClassA).toBeGreaterThanOrEqual(2 * (86_400_000 / 120_000));
    // Summed over the classes against a thirtieth of the 1 million a month.
    expect(Math.abs(baselineShare().r2ClassA - (1_500 + 5 + 0 + 200 + 60) / (1_000_000 / 30))).toBeLessThan(1e-9);
  });
});
