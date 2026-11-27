import { describe, expect, it } from 'vitest';
import { Distribution, PositionAccumulator } from '../../scripts/qualification/accumulator';
import { CohortTally } from '../../scripts/qualification/cohort';
import { quantile, type PositionRow } from '../../scripts/qualification/metrics';
import { recordPassage, type Passage } from '../../scripts/qualification/arrivals';
import { bindingLines, cohortTable, horizonTable, type HorizonRow } from '../../scripts/qualification/report-tables';
import { extract, lookupOf, report, START, stopContext } from '../motion/episode-fixture';
import type { FinalEpisode } from '../../shared/motion/episodes';

const ROLES = [{ id: 'restored-planner', role: 'fixed baseline' }, { id: 'constant-speed', role: 'fixed baseline' },
  { id: 'defaults-only', role: 'reported' }, { id: 'candidate', role: 'candidate' }];
/** One forecast key at one horizon, every comparator, common truth. */
function group(i: number, horizon: number, errors: Record<string, number | null>, signed: Record<string, number> = {}, movement: PositionRow['movement'] = 'moving'): PositionRow[] {
  return Object.entries(errors).map(([candidate, errorM]) => ({ key: `k${i}|${horizon}`, candidate, modelVersion: 'test', day: '2026-11-27', block: 'B' + (i % 4),
    vehicle: 'v' + (i % 4), route: '1', releaseId: 'r', horizon, movement, reportAge: 3, eligible: true, issued: errorM !== null,
    errorM, signedErrorM: errorM === null ? null : signed[candidate] ?? 0, reason: errorM === null ? 'candidate-did-not-issue' : null,
    regressions: { wrongRoute: false, backward: false, duplicateStop: false } }));
}

describe('report-only distributions', () => {
  it('quantiles are never below the exact nearest rank and at most 0.1 m above it', () => {
    const values = Array.from({ length: 1001 }, (_, i) => (i * 7.31) % 913.7), d = new Distribution();
    for (const v of values) d.add(v);
    for (const q of [.5, .9, .95]) {
      const exact = quantile(values, q)!, approx = d.quantile(q)!;
      expect(approx).toBeGreaterThanOrEqual(exact);
      expect(approx - exact).toBeLessThanOrEqual(0.1 + 1e-9);
    }
    expect(new Distribution().quantile(.95)).toBeNull();
  });
});

describe('C-11 horizon tables', () => {
  const acc = new PositionAccumulator(['restored-planner', 'constant-speed']);
  for (let i = 0; i < 40; i++) {
    for (const h of [10, 30]) {
      acc.add(group(i, h, { 'restored-planner': 100, 'constant-speed': 200, 'defaults-only': 95, candidate: i < 36 ? 80 : null },
        { 'restored-planner': i < 4 ? 60 : 0, candidate: i < 8 ? 60 : 0 }));
    }
    // Standing trams are outside the gate population and these tables.
    acc.add(group(100 + i, 10, { 'restored-planner': 1, 'constant-speed': 1, 'defaults-only': 1, candidate: 1 }, {}, 'standing'));
  }
  it('reports every comparator on moving trams, with paired deltas against the strongest fixed baseline', () => {
    const rows = acc.horizonReport(10, ROLES, 'smoke');
    const candidate = rows.find(r => r.candidate === 'candidate')!;
    // p95 is the upper edge of its 0.1 m bin.
    expect(candidate.metrics).toMatchObject({ eligible: 40, issued: 36, graded: 36, maeM: 80, p95M: 80.1 });
    expect(candidate.delta).toMatchObject({ baseline: 'restored-planner', exact: false, pairs: 36, candidateMAE: 80, baselineMAE: 100,
      coverage: 36 / 40, gradedRatio: 36 / 40, bootstrapLower: null });
    expect(candidate.delta!.improvement).toBeCloseTo(0.2, 12);
    expect(candidate.delta!.aheadDelta).toBeCloseTo(8 / 36 - 4 / 36, 12);
    expect(candidate.delta!.failing).toEqual(['eligible', 'ahead', 'coverage']);
    // The fixed baseline is itself compared with the next strongest one.
    expect(rows.find(r => r.candidate === 'restored-planner')!.delta!.baseline).toBe('constant-speed');
    expect(rows.find(r => r.candidate === 'defaults-only')!.delta!.improvement).toBeCloseTo(0.05, 12);
  });
  it('uses the gate\'s own verdict at 30 s, never a recomputation', () => {
    const row = acc.horizonReport(30, ROLES, 'smoke').find(r => r.candidate === 'candidate')!;
    const gate = acc.gate('candidate', 'smoke');
    expect(row.delta).toMatchObject({ exact: true, baseline: gate.baseline, improvement: gate.improvement, coverage: gate.coverage });
    expect(gate.reasons).toContain('not-holdout');
    expect(row.delta!.failing).not.toContain('not-holdout');
    expect(row.delta!.failing).toContain('bootstrap');
  });
  it('prints a table per horizon and names the binding gates', () => {
    const rows = acc.horizonReport(30, ROLES, 'smoke') as HorizonRow[];
    const table = horizonTable(30, rows).join('\n');
    expect(table).toContain('| restored-planner | fixed baseline, strongest |');
    expect(table).toContain('| defaults-only | reported |');
    expect(table).toContain('20.0 %');
    const lines = bindingLines(rows).join('\n');
    expect(lines).toContain('candidate vs restored-planner: ');
    expect(lines).toContain('ahead share +11.11 pp (needs <= +0.5)');
    expect(lines).toContain('defaults-only (reported only, never promoted)');
    expect(lines).toContain('bootstrap over 1 service day(s)');
    const regressed = bindingLines([{ ...rows[3], delta: { ...rows[3].delta!, failing: ['duplicate-stop'],
      newRegressions: { wrongRoute: 0, backward: 0, duplicateStop: 7 } } }]).join('\n');
    expect(regressed).toContain('7 new duplicate-stop plans');
  });
});

describe('C-3 launch cohort tally', () => {
  const selection = { place: 'Test', platformId: 'platform', routeId: '3', direction: 0, headsign: 'Kraj' };
  const visit = (reports: Array<[number, number]>, expectedKey: string | undefined): FinalEpisode =>
    ({ ...extract(reports.map(([t, s]) => report(t, s, stopContext())), lookupOf([]))[0], expectedKey });
  it('counts visits, qualified passages and ETA truth from the evaluator\'s own visits, with the reasons for the rest', () => {
    const tally = new CohortTally([selection]);
    const passages = new Map<string, Passage>();
    const finals = [
      visit([[0, 80], [10, 140], [20, 220]], 'a'),       // qualified, 10 s bracket: ETA truth
      visit([[0, 80], [10, 140], [20, 220]], undefined), // qualified, but no expected occurrence
      visit([[0, 80], [50, 140], [60, 220]], 'c'),       // arrival bracket 50 s: qualified, wider than the ETA rule
      visit([[0, 80], [70, 140], [80, 220]], 'd'),       // bracket and gap over 60 s: not qualified
    ];
    for (const final of finals) { recordPassage(final, passages); tally.add('2026-11-27', final); }
    tally.add('2026-11-27', { ...finals[0], episode: { ...finals[0].episode, routeId: 'other' } as FinalEpisode['episode'] });
    tally.finishDay('2026-11-27', passages);
    const [row] = tally.report().days[0].selections;
    expect(row).toMatchObject({ visits: 4, qualified: 3, etaTruth: 1, proxies: { arrival: 4 } });
    // The contract's own reasons pass through (D7 decides whether a gap
    // outside the endpoint bracket also counts), plus the ETA-rule ones.
    expect(row.removed).toMatchObject({ 'no-expected-occurrence': 1, 'bracket-over-eta-rule': 1, 'bracket-wide': 1 });
    expect(Object.keys(row.removed).every(k => ['no-expected-occurrence', 'bracket-over-eta-rule', 'bracket-wide', 'observation-gap-wide'].includes(k))).toBe(true);
    const table = cohortTable('2026-11-27', [row]).join('\n');
    expect(table).toContain('| Test platform, 3 to Kraj | arrival | 4 | 3 (75.0 %) | 1 (25.0 %) |');
  });
  it('makes a competing passage for one occurrence ungradable, as ETA truth does', () => {
    const tally = new CohortTally([selection]), passages = new Map<string, Passage>();
    const a = visit([[0, 80], [10, 140], [20, 220]], 'same'), b = visit([[0, 80], [5, 140], [20, 220]], 'same');
    for (const final of [a, b]) { recordPassage(final, passages); tally.add('d', final); }
    tally.finishDay('d', passages);
    expect(tally.report().days[0].selections[0]).toMatchObject({ visits: 2, etaTruth: 0, removed: { 'ambiguous-occurrence': 2 } });
    expect(START).toBeGreaterThan(0);
  });
});
