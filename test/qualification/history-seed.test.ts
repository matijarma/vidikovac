import { describe, expect, it } from 'vitest';
import { assertHistorySeedDate, emptyHistorySeed, HISTORY_SEED_AS_OF_MS, sealHistorySeed, teachHistorySeed } from '../../scripts/qualification/history-seed';
import { episodeLearningKey, learnedEpisodeDwell } from '../../shared/motion/episode-learning';
import { extract, lookupOf, report, START, stopContext } from '../motion/episode-fixture';

function visit(day: number, serviceMatched = true) {
  const ctx = stopContext({ serviceDate: `2026-11-${day}`, serviceMatched });
  const offset = Date.parse(`2026-11-${day}T08:00:00Z`) - START;
  return extract([report(0, 80, ctx), report(10, 140, ctx), report(50, 140, ctx), report(60, 220, ctx)]
    .map(r => ({ ...r, sourceAtMs: r.sourceAtMs + offset, receivedAtMs: r.receivedAtMs + offset })), lookupOf([]))[0];
}
describe('approved warm-up history', () => {
  it.each(['2026-11-20', '2026-11-25', '2026-11-28', '2026-12-05'])('rejects %s before any replay', day => {
    expect(() => assertHistorySeedDate(day)).toThrow('outside approved');
  });
  it('seeds only matched 26–27 November history, with no calibration, scoring or recent data', () => {
    const learning = emptyHistorySeed('physical');
    for (let i = 0; i < 15; i++) {
      teachHistorySeed(learning, visit(26));
      teachHistorySeed(learning, visit(27));
    }
    for (const e of [visit(25), visit(28), visit(26, false)]) teachHistorySeed(learning, e);
    const seed = sealHistorySeed(learning);
    expect(seed).toMatchObject({ purpose: 'warm-up-only', scored: false, asOfMs: HISTORY_SEED_AS_OF_MS });
    expect(Object.values(seed.learning.cells)).toHaveLength(1);
    const cell = seed.learning.cells[episodeLearningKey(visit(26).episode)];
    expect(cell.days['2026-11-26'].passages).toBe(15);
    expect(cell.days['2026-11-27'].passages).toBe(15);
    expect(cell.recent).toEqual([]);
    expect(learnedEpisodeDwell(cell, Date.parse('2026-11-30T08:00:00Z'), 'q50-history')).toBe(50);
  });
});
