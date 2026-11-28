import { describe, expect, it } from 'vitest';
import { publicTransitTodayProblems, TRANSIT_TODAY_STALE_MS } from '../../shared/statistika-v2-today';
import { buildTransitToday, transitTodayCivilWindow } from '../../worker/stats/transit-today';
import { todayCrossings, todayDwell, todayPassageBounds } from '../../worker/twin/history-today';
import { crossingWait, selection, stopDwell, visit } from './history-today-fixture';

const now = Date.parse('2026-11-28T12:00:00Z');
const at = now - 3_600_000;

describe('today history projections', () => {
  it('projects only the witnessed proxy, including a witnessed endpoint on a censored visit', () => {
    const stop = visit(at, 'first');
    expect(todayPassageBounds(stop, 'arrival')).toEqual({ lowerMs: at, upperMs: at + 10_000 });
    expect(todayPassageBounds(stop, 'terminal-departure')).toEqual({ lowerMs: at + 20_000, upperMs: at + 30_000 });
    const censored = { ...stop, status: 'censored' as const, departure: null };
    expect(todayPassageBounds(censored, 'arrival')).toEqual(stop.arrival);
    expect(todayPassageBounds(censored, 'terminal-departure')).toBeNull();
    expect(todayPassageBounds({ ...stop, arrival: null }, 'arrival')).toBeNull();
    expect(todayPassageBounds({ ...stop, arrival: { lowerMs: at, upperMs: Infinity } }, 'arrival')).toBeNull();
  });

  it('pools the platform histogram across routes and leaves an unbounded median null', () => {
    const a = stopDwell(at, 11, 18, '3'), b = stopDwell(at, 21, 24, '17');
    expect(todayDwell([a, b])).toEqual({ samples: 2, medianSec: { lowerSec: 10, upperSec: 20 } });
    expect(todayDwell([a, stopDwell(at, 20, null), stopDwell(at, 22, null)])).toEqual({ samples: 3, medianSec: null });
    expect(todayDwell([])).toBeNull();
  });

  it('groups approaches, counts only stands of at least five seconds, and ranks the top five', () => {
    const row = (crossing: string, approach: string, lower: number) => crossingWait(at, crossing, approach, lower);
    const cells = [row('z', 'east', 5), row('a', 'west', 4.999), row('b', 'west', 15), row('a', 'west', 10),
      row('a', 'north', 6), row('c', 'south', 8), row('d', 'west', 7), row('e', 'west', 5)];
    expect(todayCrossings(cells)).toEqual([
      { crossingId: 'a', approachId: null, passages: 3, stoppedAtLeast: 2, standingLowerSec: 20.999 },
      { crossingId: 'b', approachId: 'west', passages: 1, stoppedAtLeast: 1, standingLowerSec: 15 },
      { crossingId: 'c', approachId: 'south', passages: 1, stoppedAtLeast: 1, standingLowerSec: 8 },
      { crossingId: 'd', approachId: 'west', passages: 1, stoppedAtLeast: 1, standingLowerSec: 7 },
      { crossingId: 'e', approachId: 'west', passages: 1, stoppedAtLeast: 1, standingLowerSec: 5 },
    ]);
  });
});

describe('today response', () => {
  const blank = {
    toMs: now, observedSinceMs: at, observedThroughMs: now, passageBounds: [], scheduled: null,
    dwell: null, crossings: [], truncated: false,
  };
  const passageBounds = [0, 600_000].map((offset) => todayPassageBounds(visit(at + offset, String(offset)), selection.proxy)!);

  it.each([
    ['before the first visit', { ...blank, observedSinceMs: null, observedThroughMs: null, toMs: transitTodayCivilWindow(now).fromMs },
      'collecting', ['no-observation-yet', 'no-passages-today']],
    ['no passages of this selection', blank, 'collecting', ['no-passages-today']],
    ['one passage', { ...blank, passageBounds: passageBounds.slice(0, 1) }, 'collecting', ['single-passage']],
    ['two passages', { ...blank, passageBounds }, 'ready', []],
    ['exactly at the freshness threshold', { ...blank, passageBounds, observedThroughMs: now - TRANSIT_TODAY_STALE_MS },
      'ready', []],
    ['stale and truncated', { ...blank, passageBounds, observedThroughMs: now - TRANSIT_TODAY_STALE_MS - 1, truncated: true },
      'ready', ['observation-stale', 'read-truncated']],
    ['history unavailable', 'history-unavailable', 'unavailable', ['history-unavailable']],
    ['selection unknown', 'selection-unknown', 'unavailable', ['selection-unknown']],
  ] as const)('reports %s', (_name, evidence, status, reasons) => {
    const body = buildTransitToday(selection, now, evidence);
    expect(body).toMatchObject({ status, reasons });
    expect(publicTransitTodayProblems(body)).toEqual([]);
    expect(body.passages.gaps !== null).toBe(body.passages.observed >= 2);
  });

  it.each([
    ['2026-11-27T22:59:59.999Z', '2026-11-27', '2026-11-26T23:00:00Z', null],
    ['2026-11-27T23:00:00Z', '2026-11-28', '2026-11-27T23:00:00Z', null],
    ['2026-03-29T21:59:59.999Z', '2026-03-29', '2026-03-28T23:00:00Z', null],
    ['2026-03-29T22:00:00Z', '2026-03-30', '2026-03-29T22:00:00Z', null],
    ['2026-10-25T22:59:59.999Z', '2026-10-25', '2026-10-24T22:00:00Z', null],
    ['2026-11-30T23:00:00Z', '2026-12-01', '2026-11-30T23:00:00Z', '2026-11'],
  ])('uses Zagreb midnight at %s', (instant, serviceDate, midnight, previousMonth) => {
    expect(transitTodayCivilWindow(Date.parse(instant))).toEqual({
      serviceDate, fromMs: Date.parse(midnight), month: serviceDate.slice(0, 7), previousMonth,
    });
  });
});
