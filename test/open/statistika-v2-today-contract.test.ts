import { describe, expect, it } from 'vitest';
import { publicTransitTodayProblems, todayGapBounds, type PublicTransitToday } from '../../shared/statistika-v2-today';

const MIN = 60_000;
const MIDNIGHT = Date.UTC(2026, 10, 27, 23, 0); // 28 Nov 00:00 Zagreb
export function exampleToday(over: Partial<PublicTransitToday> = {}): PublicTransitToday {
  const passages = [0, 9, 17, 26].map((m) => ({ lowerMs: MIDNIGHT + 13 * 60 * MIN + m * MIN, upperMs: MIDNIGHT + 13 * 60 * MIN + m * MIN + 20_000 }));
  return {
    version: 2, status: 'ready', reasons: [], generatedAtMs: MIDNIGHT + 14 * 60 * MIN, serviceDate: '2026-11-28', timeZone: 'Europe/Zagreb', provisional: true,
    selection: { mode: 'tram', platformId: '106_1', routeId: '17', direction: 0, proxy: 'arrival' },
    observedSinceMs: MIDNIGHT + 13 * 60 * MIN + 42 * MIN, observedThroughMs: MIDNIGHT + 14 * 60 * MIN - 30_000,
    window: { fromMs: MIDNIGHT, toMs: MIDNIGHT + 14 * 60 * MIN - 30_000 },
    passages: { observed: 4, scheduled: 4, firstAtMs: passages[0].lowerMs, lastAtMs: passages[3].upperMs, gaps: todayGapBounds(passages) },
    dwell: { samples: 31, medianSec: { lowerSec: 15, upperSec: 25 } },
    crossings: [{ crossingId: 'x-savska-vukovarska', approachId: null, passages: 12, stoppedAtLeast: 7, standingLowerSec: 240 }],
    truncated: false,
    ...over,
  };
}

describe('public today contract', () => {
  it('accepts a well-formed ready view', () => {
    expect(publicTransitTodayProblems(exampleToday())).toEqual([]);
  });
  it('rejects unexpected fields (no ids may leak)', () => {
    const bad = { ...exampleToday(), vehicleIds: ['1234'] } as unknown;
    expect(publicTransitTodayProblems(bad)).toContain('today: unexpected field vehicleIds');
    const crossing = { ...exampleToday().crossings[0], tripId: 't' };
    expect(publicTransitTodayProblems({ ...exampleToday(), crossings: [crossing] })).toContain('today.crossings[0]: unexpected field tripId');
  });
  it('ties truncated to its reason and ready to two passages', () => {
    expect(publicTransitTodayProblems(exampleToday({ truncated: true }))).toContain('today: truncated and read-truncated must agree');
    const one = exampleToday({ passages: { observed: 1, scheduled: 4, firstAtMs: MIDNIGHT + 1, lastAtMs: MIDNIGHT + 2, gaps: null } });
    expect(publicTransitTodayProblems(one)).toContain('today: ready needs at least two passages');
    expect(publicTransitTodayProblems({ ...one, status: 'collecting', reasons: ['single-passage'] })).toEqual([]);
  });
  it('bounds gaps from passage time bounds', () => {
    const g = todayGapBounds([{ lowerMs: 0, upperMs: 10_000 }, { lowerMs: 600_000, upperMs: 610_000 }, { lowerMs: 1_200_000, upperMs: 1_260_000 }])!;
    expect(g.count).toBe(2);
    expect(g.medianSec).toEqual({ lowerSec: 590, upperSec: 635 });
    expect(g.longestSec).toEqual({ lowerSec: 590, upperSec: 660 });
    expect(todayGapBounds([{ lowerMs: 0, upperMs: 1 }])).toBeNull();
  });
});
