import { describe, expect, it } from 'vitest';
import { qualifyHeadway, summarizePassengerWait, type WaitPartitionInput } from '../../shared/passenger-wait';
import { projectBoardingProxy, type BoardingProxy, type BoardingScope, type ObservationEpoch } from '../../shared/transit-observations';

// Independent exact-timeline oracle: no bound-envelope logic, source masking,
// suffix indices or publication code is reused from the estimator.
const BASE = 1_790_000_000_000;
const scope: BoardingScope = { mode: 'tram', platformId: 'p', routeId: '6', direction: 0, proxy: 'arrival' };
const epoch: ObservationEpoch = { releaseId: 'r', methodVersion: 'm', compatibilityKey: 'k', continuityId: 'private-continuity' };
const ms = (s: number) => BASE + s * 1000;
const window = ([a, b]: readonly number[]) => ({ fromMs: ms(a), toMs: ms(b) });
function event([a, b]: readonly number[], i: number): BoardingProxy {
  return { eventId: `private-event-${i}`, scope, epoch, serviceSpellId: 'private-spell', serviceDate: '2026-11-27',
    stopOccurrence: 0, time: { lowerMs: ms(a), upperMs: ms(b) }, evidenceThroughMs: ms(b), qualified: true,
    qualificationReasons: [], episodeStatus: 'complete' };
}
function input(brackets: number[][], windows: number[][], coverage = [[0, 50]]): WaitPartitionInput {
  return { scope, methodVersion: 'm', compatibilityKey: 'k', query: window([0, 50]),
    exposure: windows.map(w => ({ ...window(w), epoch, serviceSpellId: 'private-spell' })),
    guaranteed: brackets.map(event), possible: [], schedule: { complete: false, times: [] },
    coverage: coverage.map(w => ({ ...window(w), epoch, serviceSpellId: 'private-spell', status: 'qualified', fresh: true, joined: true, reason: 'complete' })) };
}
function exactMean(events: number[], windows: number[][]): number | null {
  const times = [...events].sort((a, b) => a - b);
  let area = 0, exposure = 0;
  for (const [start, end] of windows) {
    exposure += end - start;
    let cursor = start;
    for (const at of times) {
      if (at <= cursor) continue;
      const right = Math.min(end, at);
      if (right > cursor) area += ((at - cursor) ** 2 - (at - right) ** 2) / 2;
      cursor = right;
      if (cursor >= end) break;
    }
    if (cursor < end) return null;
  }
  return exposure ? area / exposure : null;
}
function timelines(choices: (number | null)[][], visit: (times: number[]) => void): void {
  const walk = (i: number, times: number[]) => {
    if (i === choices.length) return visit(times);
    for (const t of choices[i]) walk(i + 1, t === null ? times : [...times, t]);
  };
  walk(0, []);
}
function encloses(caseInput: WaitPartitionInput, windows: number[][], choices: (number | null)[][]): number {
  const result = summarizePassengerWait(caseInput);
  let checked = 0;
  timelines(choices, actual => {
    const truth = exactMean(actual, windows);
    if (truth === null) expect(result.whole.meanUpperSec).toBeNull();
    else {
      expect(result.whole.meanLowerSec!).toBeLessThanOrEqual(truth + 1e-8);
      if (result.whole.meanUpperSec !== null) expect(result.whole.meanUpperSec).toBeGreaterThanOrEqual(truth - 1e-8);
    }
    checked++;
  });
  return checked;
}

describe('independent exact-timeline enclosure oracle', () => {
  it.each(['none', 'outbound'] as const)('qualifies the %s endpoint after a long stand without inventing coverage', terminal => {
    const guaranteed = [[0, 10], [50, 60]].map(([a, b], i) => {
      const proxy = projectBoardingProxy({ version: 1, kind: 'stop', eventId: `endpoint-${i}`, mode: 'tram',
        platformId: 'p', routeId: '6', direction: 0, serviceDate: '2026-11-27', stopOccurrence: 0,
        serviceSpellId: 'private-spell', epoch, serviceMatched: true, observations: 4, maxObservationGapMs: 200000,
        evidenceThroughMs: ms(terminal === 'outbound' ? b : b + 210), status: 'ambiguous', terminal,
        revenue: true, pickupAllowed: true,
        arrival: { lowerMs: ms(terminal === 'outbound' ? a - 210 : a), upperMs: ms(terminal === 'outbound' ? a - 200 : b) },
        departure: { lowerMs: ms(terminal === 'outbound' ? a : b + 200), upperMs: ms(terminal === 'outbound' ? b : b + 210) },
        dwell: { lowerSec: 120, upperSec: b - a + 210 },
      });
      expect(proxy.kind).toBe('guaranteed');
      if (proxy.kind !== 'guaranteed') throw new Error('missing witnessed endpoint');
      expect(proxy.value.qualified).toBe(true);
      return proxy.value;
    });
    const windows = [[0, 50]], v = input([], windows, [[0, 20], [30, 70]]);
    v.scope = guaranteed[0].scope;
    v.guaranteed = guaranteed;
    expect(encloses(v, windows, [[0, 5, 10], [50, 55, 60], [null, 20, 25, 30]])).toBe(36);
    const summary = summarizePassengerWait(v);
    expect(summary.whole.exposureMs).toBe(50000);
    expect(summary.whole.freshJoinedMs).toBe(40000);
    expect(qualifyHeadway(guaranteed[0], guaranteed[1], v).reasons).toContain('coverage-gap');
  });
  it('encloses overlapping/uncertain arrivals and unserved tails on disjoint masks', () => {
    let checked = 0;
    for (let a = 0; a <= 6; a += 2) for (let b = a; b <= a + 4; b += 2) {
      for (let c = 4; c <= 12; c += 2) for (let d = c; d <= c + 4; d += 2) {
        for (const start of [0.25, 3.25, 7.25, 11.25]) {
          const windows = [[start, start + 0.5], [start + 1, start + 1.5]];
          checked += encloses(input([[a, b], [c, d]], windows), windows, [[a, (a + b) / 2, b], [c, (c + d) / 2, d]]);
        }
      }
    }
    expect(checked).toBe(6480);
  });

  it('encloses finite and unconstrained optional service without turning schedule into evidence', () => {
    for (const unresolved of [{ lowerMs: ms(2), upperMs: ms(8) }, null]) {
      const windows = [[0, 10], [12, 14]];
      const v = input([[10, 10], [15, 15]], windows);
      v.possible = [{ time: unresolved, epoch, serviceSpellId: 'private-spell' }];
      encloses(v, windows, [[10], [15], [null, ...(unresolved ? [2, 5, 8] : [0, 5, 9, 13, 14])]]);
    }
  });

  it('encloses unobserved additional service in a blind gap and keeps all declared exposure', () => {
    const windows = [[0, 10]];
    const v = input([[0, 0], [10, 10]], windows, [[0, 3], [5, 50]]);
    encloses(v, windows, [[0], [10], [null, 3, 4, 5]]);
    const summary = summarizePassengerWait(v);
    expect(summary.whole.exposureMs).toBe(10_000);
    expect(summary.whole.unknownMs).toBeGreaterThan(0);
    expect(summary.whole.upperAreaSec2).toBe(50);
  });

  it('handles many disjoint masks with exact analytic areas', () => {
    const n = 10_000;
    const windows = Array.from({ length: n }, (_, i) => [2 * i, 2 * i + 1]);
    const brackets = windows.map(([, to]) => [to, to]);
    const v = input(brackets, windows, [[0, 2 * n]]);
    v.query = window([0, 2 * n]);
    const summary = summarizePassengerWait(v);
    expect(summary.whole.mask).toHaveLength(n);
    expect(summary.whole.exposureMs).toBe(n * 1000);
    expect(summary.whole.lowerAreaSec2).toBe(n / 2);
    expect(summary.whole.meanLowerSec).toBe(0.5);
    expect(summary.whole.meanUpperSec).toBe(0.5);
  });
});
