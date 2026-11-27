import { describe, expect, it } from 'vitest';
import { ArrivalAccumulator, conservativeArrivalError, horizonOf, type ArrivalRow, type Selection } from '../../scripts/qualification/arrivals';
import { bootstrap, pairRows, positionGate, quantile, summary, type PositionRow } from '../../scripts/qualification/metrics';

function row(key: string, errorM: number | null, candidate = 'candidate', day = '2026-12-05', block = 'A'): PositionRow {
  return { key, candidate, modelVersion: 'test', day, block, vehicle: block, route: '1', releaseId: 'release', horizon: 30,
    movement: 'moving', reportAge: 2, eligible: true, issued: true, errorM, signedErrorM: errorM === null ? null : 0,
    reason: errorM === null ? 'missing-truth' : null, regressions: { wrongRoute: false, backward: false, duplicateStop: false } };
}
const arrival: ArrivalRow = { occurrence: 'one', day: '2026-12-05', source: 'model', modelVersion: 'test', platformId: '106_1', routeId: '17', direction: 0,
  proxy: 'arrival', compatibilityKey: 'old', issuedAtMs: 0, predictedAtMs: 100_000, sourceObservedAtMs: 0, vehicleObservedAtMs: 0 };
const bounds = { lowerMs: 80_000, upperMs: 130_000 };
function arrivalReport(rows: ArrivalRow[], selections: Selection[], phase: string, activeGeometry = new Map([['17', 'old']])) {
  const acc = new ArrivalAccumulator(selections);
  for (const row of rows) acc.add(row);
  Array.from(acc.finishDay(new Map(rows.map(r => [r.occurrence, bounds]))));
  return acc.report(phase, activeGeometry, 'test');
}

describe('paired math', () => {
  it('pairs identities, excludes missing truth, and refuses duplicates/context changes', () => {
    const c = [row('a', 5), row('b', null), row('c', 20)], b = [row('c', 40, 'baseline'), row('a', 10, 'baseline')];
    expect(pairRows(c, b).map(p => [p.key, p.candidate.errorM, p.baseline.errorM])).toEqual([['a', 5, 10], ['c', 20, 40]]);
    expect(() => pairRows([...c, c[0]], b)).toThrow('duplicate');
    expect(() => pairRows(c, [{ ...b[1], day: 'other' }])).toThrow('context');
  });
  it('matches hand-computed mean, nearest-rank tails, and missing counts', () => {
    expect(summary([row('a', 10), row('b', 20), row('c', 60), row('d', null)])).toMatchObject({ eligible: 4, graded: 3, ungradable: 1, maeM: 30, p95M: 60 });
    expect(quantile([4, 1, 2, 3], .5)).toBe(2);
    expect(summary([]).maeM).toBeNull();
  });
  it('resamples whole paired day/block clusters and reproduces an exact 50% effect', () => {
    const c = [row('a', 5), row('b', 10), row('c', 25, 'candidate', '2026-12-06', 'B')];
    const b = c.map(r => ({ ...r, candidate: 'baseline', errorM: r.errorM! * 2 }));
    const result = bootstrap(pairRows(c, b), 100, 123);
    expect(result).toMatchObject({ days: 2, blocks: 2, lower: .5, upper: .5 });
    expect(bootstrap(pairRows(c, b), 100, 123)).toEqual(result);
  });
  it('requires all promotion conditions on the same pairs and cannot promote smoke', () => {
    const c = Array.from({ length: 10010 }, (_, i) => row(String(i), 90, 'candidate', `2026-12-${String(5 + i % 7).padStart(2, '0')}`, 'B' + i % 3));
    const b = c.map(r => ({ ...r, candidate: 'baseline', errorM: 100 }));
    expect(positionGate([...c, ...b], 'candidate', ['baseline'], 'holdout').pass).toBe(true);
    expect(positionGate([...c, ...b], 'candidate', ['baseline'], 'smoke').pass).toBe(false);
    c[0].regressions = { ...c[0].regressions, wrongRoute: true };
    expect(positionGate([...c, ...b], 'candidate', ['baseline'], 'holdout').reasons).toContain('new-wrongRoute-regression');
  });
  it('selects the strongest fixed baseline on common support, not the easiest comparator', () => {
    const c = [row('a', 10), row('b', 10)], weak = c.map(r => ({ ...r, candidate: 'weak', errorM: 100 })), strong = c.map(r => ({ ...r, candidate: 'strong', errorM: 5 }));
    const result = positionGate([...c, ...weak, ...strong], 'candidate', ['weak', 'strong'], 'holdout');
    expect(result.baseline).toBe('strong');
    expect(result.reasons).toContain('paired-mae-improvement-below-10-percent');
  });
});

describe('arrival evidence', () => {
  it('grades the worst endpoint, never the midpoint', () => {
    expect(conservativeArrivalError(arrival, bounds)).toBe(30);
    expect(conservativeArrivalError(arrival, undefined)).toBeNull();
    expect(conservativeArrivalError({ ...arrival, issuedAtMs: 90_000 }, bounds)).toBeNull();
  });
  it('uses the shared non-overlapping horizon boundaries', () => {
    expect([0, 119, 120, 299, 300, 599, 600].map(horizonOf)).toEqual(['0-2m', '0-2m', '2-5m', '2-5m', '5-10m', '5-10m', null]);
  });
  it('counts an arrival once per source/horizon and separates other selections', () => {
    const rows = [arrival, { ...arrival, issuedAtMs: 1000 }, { ...arrival, platformId: 'other', occurrence: 'other' }];
    const report = arrivalReport(rows, [arrival], 'holdout');
    expect(report.launch).toHaveLength(6);
    expect(report.launch.find(c => c.key.endsWith('|model|0-2m'))).toMatchObject({ eligible: 1, paired: 1, pass: false });
    expect(report.other).toHaveLength(1);
  });
  it('requires 500 distinct paired arrivals and independently gates each source/horizon', () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ ...arrival, occurrence: String(i) }));
    expect(arrivalReport(rows, [arrival], 'holdout').launch.filter(c => c.pass)).toHaveLength(1);
    expect(arrivalReport(rows, [arrival], 'calibration').launch.some(c => c.pass)).toBe(false);
  });
  it('reports all ages but qualifies only an independently selected live-fresh issuance', () => {
    const stale = { ...arrival, sourceObservedAtMs: -2000, vehicleObservedAtMs: -30_001 };
    const onBoundary = { ...arrival, issuedAtMs: 10_000, sourceObservedAtMs: -20_000, vehicleObservedAtMs: -20_000 };
    const report = arrivalReport([onBoundary, stale], [arrival], 'holdout');
    const cohort = report.launch.find(c => c.key.endsWith('|model|0-2m'));
    expect(cohort).toMatchObject({ eligible: 1, paired: 1, live: { eligible: 1, paired: 1 },
      freshness: { issued: 2, liveEligible: 1, liveEligibleShare: .5, vehicleAgeSeconds: { histogram: { 30: 2 } },
        sourceAgeSeconds: { histogram: { 2: 1, 30: 1 } } } });
  });
  it('does not transfer ETA support to a different headsign or changed route geometry', () => {
    const selection = { ...arrival, headsign: 'frozen' };
    const rows = Array.from({ length: 500 }, (_, i) => ({ ...selection, occurrence: String(i), compatibilityKey: 'old' }));
    const other = { ...rows[0], occurrence: 'other', headsign: 'other' };
    const report = arrivalReport([...rows, other], [selection], 'holdout', new Map([['17', 'new']]));
    expect(report.launch.filter(c => c.pass)).toHaveLength(1);
    expect(report.other).toHaveLength(1);
    expect(report.launchSelectionsWithQualifiedETA).toHaveLength(0);
  });
});

describe('bounded streaming aggregation', () => {
  it('matches the reference pair/bootstrap/gate math exactly with omissions and strata', async () => {
    const { PositionAccumulator } = await import('../../scripts/qualification/accumulator');
    const accumulator = new PositionAccumulator(['baseline', 'hold']);
    const all: PositionRow[] = [];
    for (let i = 0; i < 140; i++) {
      const c = { ...row(String(i), i % 11 ? 20 : null, 'candidate', '2026-12-' + (5 + i % 7), 'B' + i % 2), route: String(i % 2), signedErrorM: i % 3 ? -10 : 60 };
      const batch = [c, { ...c, candidate: 'baseline', errorM: 40, signedErrorM: -10 }, { ...c, candidate: 'hold', errorM: 80, signedErrorM: -70 }];
      all.push(...batch); accumulator.add(batch);
    }
    expect(accumulator.gate('candidate', 'holdout')).toEqual(positionGate(all, 'candidate', ['baseline', 'hold'], 'holdout'));
    expect(accumulator.positions().find(p => p.candidate === 'candidate')).toEqual({ candidate: 'candidate', horizon: 30, ...summary(all.filter(r => r.candidate === 'candidate')) });
  });
});
