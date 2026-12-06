// The public report as the /statistika page reads it (lane X3a): every reason a
// producer emits is a code of the contract's closed lists, each dwell/crossing
// row says which statistic it publishes and carries its own method, the
// Worker orders and ranks crossings, and the usage report publishes page
// openings per cohort under the City's rule, completed days only.
import { describe, expect, it } from 'vitest';
import {
  TRANSIT_DURATION_BOUNDARIES_SEC,
  TRANSIT_DURATION_REASONS,
  TRANSIT_REPORT_REASONS,
  TRANSIT_WAIT_ROW_REASONS,
  publicTransitReportProblems,
  publicUsageReportProblems,
  transitCatalogueProblems,
  type DurationReportRow,
  type TransitReportQuery,
} from '../../shared/statistika-v2';
import { HOUR_MS, passengerWaitCell, type DurationCell } from '../../shared/motion/transit-history';
import type { EpisodeClass } from '../../shared/motion/episodes';
import type { BoardingScope } from '../../shared/transit-observations';
import type { MetricsDailyRow } from '../../worker/metrics-rows';
import { buildPublicUsage, foldUsage, publicUsageWindow, unavailablePublicUsage } from '../../worker/stats/engagement';
import { transitCatalogueEnvelope } from '../../worker/stats/transit-catalogue';
import { emptyTransitReport, parseTransitQuery } from '../../worker/stats/transit-query';
import { finishTransitRows, transitMethodId, type DraftDurationRow } from '../../worker/twin/transit-order';
import { buildTransitReport } from '../../worker/twin/transit-report';
import { context } from '../motion/episode-fixture';

const START = Date.parse('2026-11-23T08:00:00Z');
const names = { platform: (id: string) => id, crossing: (id: string) => id, approach: (id: string) => id };
const collected = { fromMs: START, toMs: START + 3 * HOUR_MS, persistedThroughMs: START + 3 * HOUR_MS };
const query = (hours = 3): TransitReportQuery => ({ fromMs: START, toMs: START + hours * HOUR_MS, windows: [{ fromMs: START, toMs: START + hours * HOUR_MS }], resolution: 'day' });
const DATES = ['2026-11-21', '2026-11-22', '2026-11-23'];

interface Spec {
  kind?: 'stop-dwell' | 'crossing-wait';
  entityId: string;
  approachId?: string | null;
  terminalRole?: 'none' | 'outbound' | 'inbound' | null;
  classification?: EpisodeClass;
  /** Every sample's lower and upper duration bound. */
  lowerSec: number;
  upperSec: number | null;
  samples?: number;
  method?: string;
  hour?: number;
}

/** One hourly cell of `samples` identical episodes, binned as durationCell bins them. */
function cell(s: Spec): DurationCell {
  const kind = s.kind ?? 'crossing-wait';
  const n = s.samples ?? 30;
  const B = [...TRANSIT_DURATION_BOUNDARIES_SEC];
  const lowerCounts = B.map(() => 0), upperCounts = B.map(() => 0);
  let lowerBin = 0;
  for (let i = 0; i < B.length; i++) if (B[i] <= s.lowerSec) lowerBin = i;
  lowerCounts[lowerBin] = n;
  const upperBin = s.upperSec === null ? -1 : B.findIndex((b) => b >= s.upperSec!);
  if (upperBin >= 0) upperCounts[upperBin] = n;
  const start = START + (s.hour ?? 0) * HOUR_MS;
  const method = s.method ?? 'transit-episodes-v1';
  return {
    version: 1, bucketStartMs: start, bucketEndMs: start + HOUR_MS, persistedThroughMs: start + HOUR_MS, mode: 'tram', routeId: '3', direction: 0,
    measurementVersion: method, learningVersion: 'learning', catalogueVersion: 'catalogue',
    compatibilityKey: `${method}:${s.entityId}:${s.approachId ?? 'stop'}`, releaseIds: ['release'],
    kind, entityId: s.entityId, approachId: kind === 'crossing-wait' ? (s.approachId ?? 'west') : null,
    terminalRole: kind === 'stop-dwell' ? (s.terminalRole ?? 'none') : null,
    classification: s.classification ?? (kind === 'stop-dwell' ? ((s.terminalRole ?? 'none') === 'none' ? 'ordinary-dwell' : 'terminal-layover') : 'crossing-wait'),
    samples: n, qualifiedSamples: n, serviceDates: DATES, counts: { complete: n, ambiguous: 0, censored: 0 },
    lowerDurationSumSec: s.lowerSec * n, finiteUpperDurationSumSec: (s.upperSec ?? 0) * n,
    histogram: { boundariesSec: B, lowerCounts, upperCounts, upperOverflow: s.upperSec !== null && upperBin < 0 ? n : 0, unbounded: s.upperSec === null ? n : 0 },
  };
}

const scope: BoardingScope = { mode: 'tram', routeId: '3', direction: 0, platformId: 'platform', proxy: 'arrival' };
function waitCell(hour: number) {
  const e = { ...context().epoch, compatibilityKey: 'wait-key' };
  const q = { fromMs: START + hour * HOUR_MS, toMs: START + (hour + 1) * HOUR_MS };
  return passengerWaitCell({ scope, methodVersion: e.methodVersion, compatibilityKey: 'wait-key', query: q,
    exposure: [{ ...q, epoch: e, serviceSpellId: 'service' }], coverage: [], guaranteed: [], possible: [], schedule: { complete: false, times: [] } },
  { catalogueVersion: 'catalogue', learningVersion: 'learning' }, q.toMs);
}

describe('closed reason vocabularies', () => {
  it('a report mixing every kind of row emits only listed codes and conforms to the runtime checks', () => {
    const report = buildTransitReport([
      waitCell(0),
      cell({ kind: 'stop-dwell', entityId: 'platform', lowerSec: 20, upperSec: 30 }),
      cell({ kind: 'stop-dwell', entityId: 'terminal', terminalRole: 'outbound', lowerSec: 200, upperSec: 260 }),
      cell({ kind: 'stop-dwell', entityId: 'thin', lowerSec: 20, upperSec: 30, samples: 3 }),
      cell({ entityId: 'a', lowerSec: 40, upperSec: 45 }),
      cell({ entityId: 'jam', lowerSec: 400, upperSec: 420, classification: 'blockage' }),
      cell({ entityId: 'open', lowerSec: 60, upperSec: null, classification: 'uncertain-long' }),
    ], query(), START + 4 * HOUR_MS, collected, names);
    expect(publicTransitReportProblems(report)).toEqual([]);
    for (const code of report.reasons) expect(TRANSIT_REPORT_REASONS).toContain(code);
    for (const row of report.rows) {
      const list: readonly string[] = row.kind === 'passenger-wait' ? TRANSIT_WAIT_ROW_REASONS : TRANSIT_DURATION_REASONS;
      for (const code of row.reasons) expect(list, `${row.kind} ${code}`).toContain(code);
    }
    const reasonsOf = (id: string) => (report.rows.find((r) => r.kind !== 'passenger-wait' && r.entityId === id) as DurationReportRow).reasons;
    expect(reasonsOf('terminal')).toEqual(['missing-hourly-evidence', 'terminal-layover']);
    expect(reasonsOf('thin')).toEqual(['missing-hourly-evidence', 'insufficient-qualified-episodes']);
    expect(reasonsOf('jam')).toContain('blockage');
    expect(reasonsOf('open')).toContain('uncertain-long');
  });

  it('a row with an unfinished hour says so, instead of an insufficient verdict without a reason', () => {
    const now = START + 2 * HOUR_MS + 600_000;
    const report = buildTransitReport([waitCell(0), waitCell(1), waitCell(2)], query(), now, collected, names);
    expect(report.rows[0]).toMatchObject({ provisional: true, reasons: expect.arrayContaining(['provisional-hourly-evidence']), publication: { status: 'insufficient' } });
    expect(publicTransitReportProblems(report)).toEqual([]);
  });

  it('the route\'s own envelopes use listed codes only', () => {
    const parsed = parseTransitQuery(new URL('https://stats.test/api/statistika/v2?days=7'), new Date('2026-11-27T12:00:00Z'));
    for (const reason of ['no-collected-evidence', 'history-unavailable'] as const) {
      expect(publicTransitReportProblems(emptyTransitReport(parsed, 0, 'collecting', reason))).toEqual([]);
    }
    expect(publicTransitReportProblems(buildTransitReport([], query(), START, collected, names))).toEqual([]);
    expect(transitCatalogueProblems(transitCatalogueEnvelope({ catalogueVersion: 'c', releaseId: null, platforms: [], routes: [], crossings: [] }, 0))).toEqual([]);
    // The checks themselves refuse what they exist to catch.
    expect(publicTransitReportProblems({ ...emptyTransitReport(parsed, 0, 'collecting', 'no-collected-evidence'), reasons: ['producer-unavailable'] }))
      .toEqual(['report.reasons[0]: unlisted code "producer-unavailable"']);
  });
});

describe('duration statistic and per-row method', () => {
  it('names the published statistic and how its bounds are drawn, and the bounds are the median\'s outer histogram bounds', () => {
    const report = buildTransitReport([cell({ entityId: 'a', lowerSec: 41, upperSec: 52 })], query(), START + 4 * HOUR_MS, collected, names);
    const row = report.rows[0] as DurationReportRow;
    expect(row.publication).toMatchObject({ statistic: 'median', bounds: 'histogram-outer', lowerSec: 40, upperSec: 55, status: 'range' });
    expect([row.publication.lowerSec, row.publication.upperSec]).toEqual([row.p50.lowerSec, row.p50.upperSec]);
  });

  it('gives dwell, crossing and passenger-wait rows their own method, comparable across cohorts, and marks the current one per kind', () => {
    const report = buildTransitReport([
      waitCell(0),
      cell({ kind: 'stop-dwell', entityId: 'platform', lowerSec: 20, upperSec: 30, hour: 2 }),
      cell({ entityId: 'a', lowerSec: 40, upperSec: 45, hour: 2 }),
      cell({ entityId: 'b', lowerSec: 30, upperSec: 35, hour: 1 }),
      cell({ entityId: 'a', lowerSec: 50, upperSec: 55, method: 'transit-episodes-v0', hour: 0 }),
    ], query(), START + 4 * HOUR_MS, collected, names);
    const methods = report.rows.map((r) => [r.kind, r.kind === 'passenger-wait' ? r.platformId : r.entityId, r.provenance.measurementVersion, r.method.current]);
    expect(methods).toEqual([
      ['passenger-wait', 'platform', context().epoch.methodVersion, true],
      ['stop-dwell', 'platform', 'transit-episodes-v1', true],
      ['crossing-wait', 'a', 'transit-episodes-v1', true],
      ['crossing-wait', 'b', 'transit-episodes-v1', true],
      ['crossing-wait', 'a', 'transit-episodes-v0', false],
    ]);
    // Two crossings of different cohorts (different compatibility keys) share one method.
    const [a, b] = report.rows.filter((r) => r.kind === 'crossing-wait');
    expect(a!.provenance.compatibilityKey).not.toBe(b!.provenance.compatibilityKey);
    expect(a!.method.id).toBe(b!.method.id);
    expect(a!.method.id).toBe(transitMethodId('crossing-wait', a!.provenance));
    // The same versions in another kind of row are another method.
    expect(report.rows[1]!.method.id).not.toBe(a!.method.id);
  });
});

describe('crossing order and places', () => {
  it('ranks within one method by the lower bound, longest first; separately classified next; insufficient last', () => {
    const report = buildTransitReport([
      cell({ entityId: 'thin', lowerSec: 90, upperSec: 95, samples: 4, hour: 2 }),
      cell({ entityId: 'jam', lowerSec: 400, upperSec: 420, classification: 'blockage', hour: 2 }),
      cell({ entityId: 'short', lowerSec: 20, upperSec: 25, hour: 2 }),
      cell({ entityId: 'long', lowerSec: 60, upperSec: 70, hour: 2 }),
      cell({ entityId: 'old', lowerSec: 100, upperSec: 110, method: 'transit-episodes-v0', hour: 0 }),
      cell({ entityId: 'mid', lowerSec: 40, upperSec: 50, hour: 1 }),
      cell({ entityId: 'mid-open', lowerSec: 40, upperSec: null, hour: 1 }),
    ], query(), START + 4 * HOUR_MS, collected, names);
    const rows = report.rows as DurationReportRow[];
    expect(rows.map((r) => [r.entityId, r.rank, r.method.current])).toEqual([
      ['long', 1, true],
      // Equal lower bounds: the open (unbounded) upper first.
      ['mid-open', 2, true],
      ['mid', 3, true],
      ['short', 4, true],
      // The earlier method is ranked on its own.
      ['old', 1, false],
      ['jam', null, true],
      ['thin', null, true],
    ]);
    expect(publicTransitReportProblems(report)).toEqual([]);
  });

  it('keeps stop-dwell rows unranked and finishes drafts the same way the fixtures use', () => {
    const report = buildTransitReport([cell({ kind: 'stop-dwell', entityId: 'platform', lowerSec: 20, upperSec: 30 })], query(), START + 4 * HOUR_MS, collected, names);
    expect((report.rows[0] as DurationReportRow).rank).toBeNull();
    // Methods that reach the same latest hour are both current; each still ranks on its own.
    const draft = (report.rows[0] as DurationReportRow);
    const crossing = (id: string, method: string, lowerSec: number): DraftDurationRow => {
      const { rank: _rank, method: _method, ...rest } = { ...draft, kind: 'crossing-wait' as const, entityId: id, terminalRole: null, approachId: 'west',
        provenance: { ...draft.provenance, measurementVersion: method }, publication: { ...draft.publication, lowerSec, upperSec: lowerSec + 5 } };
      return rest;
    };
    const finished = finishTransitRows([crossing('x', 'm1', 10), crossing('y', 'm2', 50), crossing('z', 'm1', 30)]) as DurationReportRow[];
    expect(finished.map((r) => [r.entityId, r.rank, r.method.current])).toEqual([['z', 1, true], ['x', 2, true], ['y', 1, true]]);
  });
});

describe('public usage: page openings', () => {
  const row = (day: string, hour: number, event: string, dim1: string, dim2: string, count: number): MetricsDailyRow => ({ day, hour, event, dim1, dim2, count });

  it('publishes public openings under the threshold and rounding, completed days only, null where nothing passed', () => {
    const window = publicUsageWindow(new URL('https://stats.test/api/statistika/v2/usage?days=7'), new Date('2026-11-27T12:00:00Z'))!;
    expect(window).toEqual({ days: 7, fromDay: '2026-11-20', throughDay: '2026-11-26', timeZone: 'Europe/Zagreb', completedDaysOnly: true });
    const cells = foldUsage([
      row('2026-11-20', 9, 'page_visible', 'statistika', 'public', 12),
      row('2026-11-20', 9, 'page_engaged', 'statistika', 'public', 10),
      row('2026-11-20', 10, 'page_visible', 'sources', 'public', 3),
      row('2026-11-21', 9, 'page_visible', 'sources', 'public', 14),
      row('2026-11-21', 9, 'page_engaged', 'sources', 'public', 11),
      // Enough openings, too few interactions: the page's day folds as a pair (F6).
      row('2026-11-21', 9, 'page_visible', 'privacy', 'public', 12),
      row('2026-11-21', 9, 'page_engaged', 'privacy', 'public', 2),
      // Rows of the retired session cohorts and the retired landing surface: never published.
      row('2026-11-22', 18, 'page_visible', 'dashboard', 'session-venue', 30),
      row('2026-11-22', 18, 'page_visible', 'dashboard', 'session-evaluation', 4),
      row('2026-11-22', 18, 'page_visible', 'landing', 'public', 50),
      // Today: never published.
      row('2026-11-27', 9, 'page_visible', 'statistika', 'public', 40),
    ]);
    const report = buildPublicUsage({ cells, pausedDay: null }, window, 0);
    expect(publicUsageReportProblems(report)).toEqual([]);
    expect(report.days).toHaveLength(7);
    expect(report.cohorts.map((c) => c.cohort)).toEqual(['public']);
    const [pub] = report.cohorts;
    // 20th: statistika 12 -> 10, sources' 3 cannot be protected. 21st: sources 14 -> 15, privacy's 12 openings in ostalo -> 10.
    expect(pub!.qualified.daily.slice(0, 3)).toEqual([10, 25, null]);
    expect(pub!.qualified.total).toBe(35);
    expect(pub!.interacted.daily.slice(0, 3)).toEqual([10, 10, null]);
    // Nothing on the 22nd passed: no publishable count, never zero.
    expect(pub!.qualified.daily[2]).toBeNull();
    const statistika = report.surfaces.find((r) => r.surface === 'statistika')!;
    expect(statistika.qualified.daily.slice(0, 3)).toEqual([10, null, null]);
    expect(report.surfaces.find((r) => r.surface === 'sources')!.interacted.daily.slice(0, 3)).toEqual([null, 10, null]);
    const privacy = report.surfaces.find((r) => r.surface === 'privacy')!;
    expect([privacy.qualified.total, privacy.interacted.total]).toEqual([null, null]);
    const ostalo = report.surfaces.find((r) => r.surface === 'ostalo')!;
    expect([ostalo.qualified.daily[1], ostalo.interacted.daily[1]]).toEqual([10, null]);
    expect(JSON.stringify(report)).not.toMatch(/"total":0|nonce/);
  });

  it('accepts only days=7|30|90 and nothing else, and words an outage with a listed code', () => {
    const at = (q: string) => publicUsageWindow(new URL('https://stats.test/api/statistika/v2/usage' + q), new Date('2026-11-27T12:00:00Z'));
    expect(at('')?.days).toBe(90);
    expect(at('?days=90')?.fromDay).toBe('2026-08-29');
    for (const q of ['?days=14', '?days=365', '?dani=30', '?days=7&days=30', '?days=7&cohort=public']) expect(at(q), q).toBeNull();
    const down = unavailablePublicUsage(at('')!, 0);
    expect(down).toMatchObject({ status: 'unavailable', reasons: ['usage-unavailable'], cohorts: [], surfaces: [], pausedDay: null });
    expect(publicUsageReportProblems(down)).toEqual([]);
  });
});
