import { expect, it } from 'vitest';
import { foldCrossings } from '../../shared/stats/crossing-facts';
import { DayFactsBuilder, type DayFacts } from '../../shared/stats/day-facts';

const HOUR = 3_600_000;
function day(i: number, whole = true): DayFacts {
  const facts = new DayFactsBuilder(`2026-12-${String(i).padStart(2, '0')}`, (ms) => Math.floor(ms / HOUR) % 24, new Set(['x']));
  const cell = (approachId: string, routeId: string, hour: number, complete: number, low: number, high: number) => facts.cell({ kind: 'crossing-wait', entityId: 'x', approachId, routeId, bucketStartMs: hour * HOUR, samples: complete + 1, counts: { complete, ambiguous: 0 }, lowerDurationSumSec: low, finiteUpperDurationSumSec: high });
  cell('x:SW', '5', 8, 60, 2400, 5400); cell('x:N', '4', 8, 50, 1000, 3000); cell('x:N', '4', 23, 2, 20, 60);
  return { ...facts.finish(), complete: whole };
}
it('keeps each crossing’s waits by hour, side and line', () => {
  expect(day(1).waits).toEqual({ x: { hours: { 8: [110, 3400, 8400], 23: [2, 20, 60] }, from: { SW: [60, 2400, 5400], N: [52, 1020, 3060] }, lines: { 5: [60, 2400, 5400], 4: [52, 1020, 3060] } } });
});
it('averages whole days, the longest wait first, and leaves out what too few trams stand behind', () => {
  const facts = foldCrossings([...Array.from({ length: 8 }, (_, i) => day(i + 1)), day(9, false)], 'now');
  expect(facts).toMatchObject({ days: 8, crossings: [{ id: 'x', from: [['SW', 60, 40, 90], ['N', 52, 20, 59]], lines: [['5', 60, 40, 90], ['4', 52, 20, 59]] }] });
  expect(facts.crossings[0].hours[8]).toEqual([110, 31, 76]);
  expect(facts.crossings[0].hours[23]).toBeNull();
  expect(foldCrossings([day(1), day(2)], 'now').crossings).toEqual([]);
});
