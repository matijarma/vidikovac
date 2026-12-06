// Fixtures for the v2 /statistika/ page, tests only. Structurally valid by
// construction: every passenger-wait summary is computed by the real kernel
// (shared/passenger-wait.ts summarizePassengerWait) from synthetic boarding
// events, and its publication decision is the real gate's
// (gatePassengerWaitSummary), so a fixture can never hold a combination of
// bounds, coverage and verdict the Worker could not produce. Duration rows are
// built from synthetic (lower, upper) samples with the contract's boundary
// rules. Every report's rows pass through the Worker's own last step
// (worker/twin/transit-order.ts: methods, crossing places, row order), and every
// reason is a code of the contract's closed lists. Deterministic: a small LCG,
// no Math.random, no clock.
import {
  TRANSIT_BAND_HOURS,
  TRANSIT_DURATION_BOUNDARIES_SEC,
  type DurationHistogram,
  type PublicArrivalRow,
  type PublicArrivals,
  type PublicTransitReport,
  type PublicUsageReport,
  type TransitCatalogueEnvelope,
  type TransitDayClass,
  type TransitDurationReason,
  type TransitProvenance,
  type TransitReportDays,
  type TransitTimeBand,
  type ValueBounds,
} from '../shared/statistika-v2';
import { todayGapBounds, type PublicTransitToday, type TodayCrossing, type TransitTodayReason } from '../shared/statistika-v2-today';
import { finishTransitRows, type DraftDurationRow, type DraftWaitRow } from '../worker/twin/transit-order';
import {
  gatePassengerWaitSummary,
  summarizePassengerWait,
  type PossibleOpportunity,
  type ScheduledProxyTime,
  type WaitCoverageSlice,
  type WaitExposureSlice,
} from '../shared/passenger-wait';
import type { BoardingProxy, BoardingProxyKind, BoardingScope, ObservationEpoch, TimeWindow, TransitDirection } from '../shared/transit-observations';
import { ENGAGEMENT_SURFACES } from '../shared/engagement';
import type { MetricsDailyRow } from '../worker/metrics-rows';
import { buildPublicUsage, foldUsage } from '../worker/stats/engagement';

/** The fixtures' "today" in Zagreb: reports cover completed days up to the day before. */
export const FIXTURE_TODAY = '2026-11-27';
/** 27 Nov 2026, 14:00 in Zagreb. */
export const FIXTURE_NOW = Date.parse('2026-11-27T13:00:00Z');
export const CATALOGUE_VERSION = 'katalog-2026-11-27';
export const RELEASE_ID = 'gtfs-000398';

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

// ---- catalogue ------------------------------------------------------------------

export type CatalogueShape = 'ready' | 'empty' | 'unavailable';

export const DEFAULT_PLATFORM = 'p-jelacic-istok';

export function catalogueFixture(shape: CatalogueShape = 'ready'): TransitCatalogueEnvelope {
  const base = { version: 2 as const, generatedAtMs: FIXTURE_NOW - 30_000, catalogueVersion: CATALOGUE_VERSION, releaseId: RELEASE_ID };
  if (shape === 'unavailable') return { ...base, status: 'unavailable', reasons: ['catalogue-unavailable'], catalogueVersion: null, releaseId: null, platforms: [], routes: [], crossings: [] };
  if (shape === 'empty') return { ...base, status: 'collecting', reasons: ['unpinned-timetable'], releaseId: null, platforms: [], routes: [], crossings: [] };
  const rd = (routeId: string, direction: TransitDirection, headsign: string, proxy: BoardingProxyKind = 'arrival', terminalRole: 'none' | 'outbound' | 'inbound' = 'none', pickupAllowed: boolean | null = true) => ({ routeId, direction, headsign, proxy, terminalRole, pickupAllowed, revenue: true });
  return {
    ...base,
    status: 'ready',
    reasons: [],
    routes: [
      { id: '6', name: 'Črnomerec – Sopot', shortName: '6', mode: 'tram' },
      { id: '11', name: 'Črnomerec – Dubec', shortName: '11', mode: 'tram' },
      { id: '12', name: 'Ljubljanica – Dubrava', shortName: '12', mode: 'tram' },
      { id: '13', name: 'Žitnjak – Kvaternikov trg', shortName: '13', mode: 'tram' },
    ],
    platforms: [
      { id: DEFAULT_PLATFORM, name: 'Trg bana J. Jelačića', platformName: 'peron 2', lat: 45.81296, lon: 15.97802, routeDirections: [rd('6', 1, 'Sopot'), rd('11', 1, 'Dubec'), rd('12', 1, 'Dubrava')] },
      { id: 'p-jelacic-zapad', name: 'Trg bana J. Jelačića', platformName: 'peron 1', lat: 45.81312, lon: 15.97712, routeDirections: [rd('6', 0, 'Črnomerec'), rd('11', 0, 'Črnomerec'), rd('12', 0, 'Ljubljanica')] },
      { id: 'p-glavni-kolodvor', name: 'Glavni kolodvor', platformName: null, lat: 45.80493, lon: 15.97848, routeDirections: [rd('6', 1, 'Sopot'), rd('13', 0, 'Žitnjak')] },
      { id: 'p-crnomerec-polazak', name: 'Črnomerec', platformName: 'polazni peron', lat: 45.81546, lon: 15.93522, routeDirections: [rd('6', 1, 'Sopot', 'terminal-departure', 'outbound'), rd('11', 1, 'Dubec', 'terminal-departure', 'outbound')] },
      // The arriving end of 6 and 11: known no-pickup and inbound, so never a boarding option.
      { id: 'p-crnomerec-dolazak', name: 'Črnomerec', platformName: 'dolazni peron', lat: 45.81561, lon: 15.93601, routeDirections: [rd('6', 0, 'Črnomerec', 'arrival', 'inbound', false), rd('11', 0, 'Črnomerec', 'arrival', 'inbound', false)] },
      // Both cohorts at one platform, line and direction: the only place the form offers a choice of passage.
      { id: 'p-dubrava', name: 'Dubrava', platformName: null, lat: 45.82929, lon: 16.05482, routeDirections: [rd('12', 0, 'Ljubljanica', 'terminal-departure', 'outbound'), rd('12', 0, 'Ljubljanica', 'arrival', 'none', null)] },
      { id: 'p-savski-most', name: 'Savski most', platformName: null, lat: 45.78487, lon: 15.95412, routeDirections: [rd('13', 1, 'Kvaternikov trg')] },
    ],
    crossings: [
      { id: 'x-savska-vukovarska', name: 'Savska cesta – Vukovarska ulica', lat: 45.79929, lon: 15.96409, approaches: [{ id: 'sjever', name: 'Savska, sa sjevera' }, { id: 'jug', name: 'Savska, s juga' }] },
      { id: 'x-draskoviceva-jurisiceva', name: 'Draškovićeva – Jurišićeva', lat: 45.81358, lon: 15.98395, approaches: [{ id: 'zapad', name: 'Jurišićeva, sa zapada' }] },
      { id: 'x-frankopanska-ilica', name: 'Frankopanska – Ilica', lat: 45.81284, lon: 15.96921, approaches: [{ id: 'istok', name: 'Ilica, s istoka' }] },
    ],
  };
}

// ---- civil windows ------------------------------------------------------------------

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Zagreb's UTC offset in hours on a 2026 civil date (summer time until 25 October). */
function offsetHours(day: string): number {
  return day >= '2026-03-29' && day < '2026-10-25' ? 2 : 1;
}

function isWeekend(day: string): boolean {
  const d = new Date(`${day}T12:00:00Z`).getUTCDay();
  return d === 0 || d === 6;
}

export interface FixtureQuery {
  days: TransitReportDays;
  day: TransitDayClass;
  band: TransitTimeBand;
  platform: string;
  route: string;
  direction: TransitDirection;
  proxy: BoardingProxyKind;
  crossing?: string | null;
}

export const DEFAULT_QUERY: FixtureQuery = { days: 90, day: 'all', band: 'day', platform: DEFAULT_PLATFORM, route: '6', direction: 1, proxy: 'arrival' };

/** The completed civil days of the query and each day's UTC band windows. */
function civilWindows(q: FixtureQuery): { fromDay: string; throughDay: string; dates: string[]; byDate: Map<string, TimeWindow[]> } {
  const throughDay = addDays(FIXTURE_TODAY, -1);
  const fromDay = addDays(throughDay, -(q.days - 1));
  const dates: string[] = [];
  const byDate = new Map<string, TimeWindow[]>();
  for (let i = 0; i < q.days; i++) {
    const day = addDays(fromDay, i);
    if (q.day === 'weekday' && isWeekend(day)) continue;
    if (q.day === 'weekend' && !isWeekend(day)) continue;
    const midnight = Date.parse(`${day}T00:00:00Z`) - offsetHours(day) * 3_600_000;
    dates.push(day);
    byDate.set(day, TRANSIT_BAND_HOURS[q.band].map(([a, b]) => ({ fromMs: midnight + a * 3_600_000, toMs: midnight + b * 3_600_000 })));
  }
  return { fromDay, throughDay, dates, byDate };
}

// ---- passenger wait, through the real kernel and gate ---------------------------------------

export interface WaitScenario {
  /** How many of the query's most recent dates carry observations. */
  observedDates: number;
  headwaySec: number;
  bracketSec: number;
  /** Hours per observed date with a declared source outage (unknown coverage). */
  outageHours: number;
  /** Planned runs per service spell whose outcome is unresolved (possible, unbounded in time). */
  unresolvedPerSpell: number;
  /** Stop observing this many minutes before the last window ends: the tail has no upper bound. */
  blindTailMinutes: number;
  compatibilityKey: string;
  measurementVersion: string;
  seed: number;
  /** An earlier method stopped this many dates before the last one. */
  endedDatesAgo?: number;
}

export const GOOD_WAIT: WaitScenario = { observedDates: 14, headwaySec: 420, bracketSec: 20, outageHours: 0, unresolvedPerSpell: 0, blindTailMinutes: 0, compatibilityKey: 'k-wait-m1-cat-2026-11', measurementVersion: 'wait-m1', seed: 6 };
export const THIN_WAIT: WaitScenario = { ...GOOD_WAIT, observedDates: 2, outageHours: 3, unresolvedPerSpell: 4, seed: 7 };
export const BLIND_WAIT: WaitScenario = { ...GOOD_WAIT, observedDates: 5, blindTailMinutes: 50, seed: 8 };
export const OLD_EPOCH_WAIT: WaitScenario = { ...GOOD_WAIT, observedDates: 4, headwaySec: 540, compatibilityKey: 'k-wait-m0-cat-2026-10', measurementVersion: 'wait-m0', seed: 9, endedDatesAgo: 7 };

function provenance(s: { compatibilityKey: string; measurementVersion: string }): TransitProvenance {
  return { measurementVersion: s.measurementVersion, learningVersion: 'learn-2', catalogueVersion: CATALOGUE_VERSION, releaseIds: [RELEASE_ID], compatibilityKey: s.compatibilityKey };
}

const waitCache = new Map<string, DraftWaitRow>();

export function waitRow(q: FixtureQuery, s: WaitScenario, name = 'Trg bana J. Jelačića'): DraftWaitRow {
  const cacheKey = JSON.stringify([q.days, q.day, q.band, q.platform, q.route, q.direction, q.proxy, s, name]);
  const hit = waitCache.get(cacheKey);
  if (hit) return hit;
  const { dates, byDate } = civilWindows(q);
  const end = dates.length - (s.endedDatesAgo ?? 0);
  const observed = dates.slice(Math.max(0, end - s.observedDates), end);
  const scope: BoardingScope = { mode: 'tram', platformId: q.platform, routeId: q.route, direction: q.direction, proxy: q.proxy };
  const epoch: ObservationEpoch = { releaseId: RELEASE_ID, methodVersion: s.measurementVersion, compatibilityKey: s.compatibilityKey, continuityId: 'fixture-continuity' };
  const next = rng(s.seed);
  const exposure: WaitExposureSlice[] = [];
  const guaranteed: BoardingProxy[] = [];
  const possible: PossibleOpportunity[] = [];
  const coverage: WaitCoverageSlice[] = [];
  const schedule: ScheduledProxyTime[] = [];
  let inQuery = 0;
  let unresolved = 0;
  const all = observed.flatMap((d) => byDate.get(d)!).sort((a, b) => a.fromMs - b.fromMs);
  const query: TimeWindow = { fromMs: all[0]!.fromMs, toMs: all[all.length - 1]!.toMs };
  // One service spell per run of touching windows (a night band's 22-24 h and the next 00-06 h, or
  // the whole-day band's consecutive dates): spells must not overlap, and touching ones would.
  const chains: TimeWindow[][] = [];
  for (const w of all) {
    const last = chains[chains.length - 1];
    if (last && last[last.length - 1]!.toMs === w.fromMs) last.push(w);
    else chains.push([w]);
  }
  chains.forEach((chain, ci) => {
    const spell = `fixture-spell-${ci}`;
    const day = new Date(chain[0]!.fromMs + 3 * 3_600_000).toISOString().slice(0, 10);
    for (const w of chain) exposure.push({ fromMs: w.fromMs, toMs: w.toMs, serviceSpellId: spell, epoch });
    const from = chain[0]!.fromMs;
    const to = chain[chain.length - 1]!.toMs;
    const lead = s.headwaySec * 1000;
    const stopAt = ci === chains.length - 1 && s.blindTailMinutes > 0 ? to - s.blindTailMinutes * 60_000 : Number.POSITIVE_INFINITY;
    let t = from - lead;
    let k = 0;
    while (t <= to + 2 * lead && t < stopAt) {
      const lowerMs = t;
      const upperMs = t + s.bracketSec * 1000;
      guaranteed.push({
        eventId: `fixture-${ci}-${k}`, scope, epoch, serviceSpellId: spell, serviceDate: day, stopOccurrence: 3,
        time: { lowerMs, upperMs }, evidenceThroughMs: upperMs, qualified: true, qualificationReasons: [], episodeStatus: 'complete',
      });
      schedule.push({ atMs: lowerMs - 30_000, serviceSpellId: spell, epoch });
      if (upperMs >= query.fromMs && upperMs < query.toMs) inQuery += 1;
      k += 1;
      t += (s.headwaySec + Math.round((next() - 0.5) * 180)) * 1000;
    }
    coverage.push({ fromMs: from - 2 * lead, toMs: to + 2 * lead, serviceSpellId: spell, epoch, status: 'qualified', fresh: true, joined: true, reason: 'ok' });
    if (s.outageHours > 0) {
      const mid = from + Math.floor((to - from) / 2);
      coverage.push({ fromMs: mid, toMs: Math.min(to, mid + s.outageHours * 3_600_000), serviceSpellId: spell, epoch, status: 'unknown', fresh: false, joined: false, reason: 'stale-feed' });
    }
    for (let u = 0; u < s.unresolvedPerSpell; u++) {
      possible.push({ opportunityId: `fixture-unresolved-${ci}-${u}`, serviceSpellId: spell, epoch, time: null });
      unresolved += 1;
    }
  });
  const windowsCount = chains.length;
  const summary = summarizePassengerWait({
    scope, methodVersion: s.measurementVersion, compatibilityKey: s.compatibilityKey, query, exposure, guaranteed, possible, coverage,
    schedule: { complete: true, times: schedule },
    accounting: { qualifiedHeadways: Math.max(0, inQuery - windowsCount), serviceDates: observed, relevantExpected: inQuery + unresolved, observed: inQuery, supportedNonOperation: 0 },
  });
  const publication = gatePassengerWaitSummary(summary);
  const expected = dates.reduce((a, d) => a + byDate.get(d)!.reduce((x, w) => x + (w.toMs - w.fromMs) / 3_600_000, 0), 0);
  const outageBuckets = chains.length * s.outageHours;
  const row: DraftWaitRow = {
    kind: 'passenger-wait', mode: 'tram', routeId: q.route, direction: q.direction, platformId: q.platform, name, proxy: q.proxy,
    provenance: provenance(s), status: s.observedDates < dates.length ? 'collecting' : 'ready', reasons: [],
    collected: { fromMs: query.fromMs, toMs: query.toMs, persistedThroughMs: query.toMs },
    completeness: { expectedBuckets: expected, availableBuckets: Math.round(observed.length / dates.length * expected) - outageBuckets, provisionalBuckets: 0, unknownBuckets: outageBuckets, truncated: false },
    coverage: { exposureMs: summary.whole.exposureMs, freshMs: null, joinedMs: null, freshJoinedMs: summary.whole.freshJoinedMs, supportedMs: summary.supported.exposureMs, unknownMs: summary.whole.unknownMs, unboundedMs: summary.whole.unboundedMs },
    provisional: false, summary, publication,
  };
  waitCache.set(cacheKey, row);
  return row;
}

// ---- dwell and crossing rows ------------------------------------------------------------------

interface DurationSpec {
  kind: 'stop-dwell' | 'crossing-wait';
  entityId: string;
  name: string;
  approachId?: string | null;
  approachName?: string | null;
  terminalRole?: 'none' | 'outbound' | 'inbound' | null;
  samples: number;
  baseSec: number;
  spreadSec: number;
  bracketSec: number;
  unboundedEvery?: number;
  overflowEvery?: number;
  serviceDates: number;
  seed: number;
  epoch?: { compatibilityKey: string; measurementVersion: string };
  /** A long stand the Worker keeps apart from ordinary waits. */
  classified?: 'blockage' | 'uncertain-long';
  /** First-days rows: hours with a cell so far (the rest are unknown), and the span collected. */
  availableBuckets?: number;
  firstMs?: number;
  lastMs?: number;
}

/** As the Worker reads a quantile off the histogram: outer bounds at boundaries (lower floored, finite upper ceiled). */
function quantileBounds(h: DurationHistogram, samples: number, q: number): ValueBounds {
  const target = Math.ceil(samples * q);
  const at = (counts: readonly number[]): number | null => {
    let seen = 0;
    for (let i = 0; i < counts.length; i++) if ((seen += counts[i]!) >= target) return h.boundariesSec[i]!;
    return null;
  };
  return { lowerSec: at(h.lowerCounts), upperSec: at(h.upperCounts) };
}

function durationRow(q: FixtureQuery, d: DurationSpec): DraftDurationRow {
  const next = rng(d.seed);
  const B = TRANSIT_DURATION_BOUNDARIES_SEC;
  const lowers: number[] = [];
  const uppers: (number | null)[] = [];
  const lowerCounts = B.map(() => 0);
  const upperCounts = B.map(() => 0);
  let upperOverflow = 0;
  let unboundedCount = 0;
  for (let i = 0; i < d.samples; i++) {
    const lower = Math.max(0, Math.round(d.baseSec + (next() - 0.3) * d.spreadSec));
    const unbounded = d.unboundedEvery !== undefined && i % d.unboundedEvery === d.unboundedEvery - 1;
    const overflow = d.overflowEvery !== undefined && i % d.overflowEvery === d.overflowEvery - 1;
    const upper = unbounded ? null : overflow ? B[B.length - 1]! + 120 : lower + Math.round(next() * d.bracketSec);
    lowers.push(lower);
    uppers.push(upper);
    let li = 0;
    for (let k = 0; k < B.length; k++) if (B[k]! <= lower) li = k;
    lowerCounts[li]! += 1;
    if (upper === null) unboundedCount += 1;
    else if (upper > B[B.length - 1]!) upperOverflow += 1;
    else upperCounts[B.findIndex((b) => b >= upper)]! += 1;
  }
  const h: DurationHistogram = { boundariesSec: B, lowerCounts, upperCounts, upperOverflow, unbounded: unboundedCount };
  const finiteUppers = uppers.filter((u): u is number => u !== null);
  const p50 = quantileBounds(h, d.samples, 0.5);
  const p90 = quantileBounds(h, d.samples, 0.9);
  const mean: ValueBounds = { lowerSec: lowers.reduce((a, b) => a + b, 0) / d.samples, upperSec: finiteUppers.length === d.samples ? finiteUppers.reduce((a, b) => a + b, 0) / d.samples : null };
  const enough = d.samples >= 30 && d.serviceDates >= 3 && p50.upperSec !== null;
  const ep = d.epoch ?? { compatibilityKey: `k-dur-m1-${d.entityId}-${d.approachId ?? 'stop'}`, measurementVersion: 'dur-m1' };
  const { dates } = civilWindows(q);
  const serviceDates = dates.slice(Math.max(0, dates.length - d.serviceDates));
  const complete = Math.round(d.samples * 0.9);
  const lastMs = d.lastMs ?? FIXTURE_NOW - 14 * 3_600_000;
  const available = d.availableBuckets ?? d.serviceDates * 16;
  // As the Worker words them: hours without a cell, a thin row, a terminal stand, a long one.
  const reasons: TransitDurationReason[] = [
    ...(available < q.days * 16 ? ['missing-hourly-evidence' as const] : []),
    ...(enough ? [] : ['insufficient-qualified-episodes' as const]),
    ...(d.kind === 'stop-dwell' && (d.terminalRole ?? 'none') !== 'none' ? ['terminal-layover' as const] : []),
    ...(d.classified ? [d.classified] : []),
  ];
  return {
    kind: d.kind, mode: 'tram', routeId: q.route, direction: q.direction, entityId: d.entityId, name: d.name,
    approachId: d.approachId ?? null, approachName: d.approachName ?? null, terminalRole: d.kind === 'stop-dwell' ? (d.terminalRole ?? 'none') : null,
    provenance: provenance(ep), status: enough ? 'ready' : 'collecting', reasons,
    collected: { fromMs: d.firstMs ?? Date.parse(`${serviceDates[0] ?? FIXTURE_TODAY}T05:00:00Z`), toMs: lastMs, persistedThroughMs: lastMs },
    completeness: { expectedBuckets: q.days * 16, availableBuckets: available, provisionalBuckets: 0, unknownBuckets: q.days * 16 - available, truncated: false },
    coverage: null, provisional: false,
    samples: d.samples, counts: { complete, ambiguous: d.samples - complete, censored: 0 },
    lowerDurationSumSec: lowers.reduce((a, b) => a + b, 0), finiteUpperDurationSumSec: finiteUppers.reduce((a, b) => a + b, 0),
    histogram: h, mean, p50, p90,
    publication: {
      status: enough ? (p50.lowerSec === p50.upperSec ? 'point' : 'range') : 'insufficient',
      reasons,
      lowerSec: p50.lowerSec, upperSec: p50.upperSec, qualifiedSamples: complete, serviceDates,
      statistic: 'median', bounds: 'histogram-outer',
    },
  };
}

function durationRows(q: FixtureQuery, withOldEpoch: boolean): DraftDurationRow[] {
  const rows = [
    durationRow(q, { kind: 'stop-dwell', entityId: 'p-glavni-kolodvor', name: 'Glavni kolodvor', samples: 412, baseSec: 28, spreadSec: 30, bracketSec: 10, serviceDates: 14, seed: 21 }),
    durationRow(q, { kind: 'stop-dwell', entityId: DEFAULT_PLATFORM, name: 'Trg bana J. Jelačića (peron 2)', samples: 455, baseSec: 34, spreadSec: 40, bracketSec: 10, serviceDates: 14, seed: 22 }),
    durationRow(q, { kind: 'stop-dwell', entityId: 'p-sopot', name: 'Sopot', samples: 12, baseSec: 20, spreadSec: 20, bracketSec: 15, serviceDates: 2, seed: 23 }),
    durationRow(q, { kind: 'stop-dwell', entityId: 'p-crnomerec-polazak', name: 'Črnomerec (polazni peron)', terminalRole: 'outbound', samples: 220, baseSec: 240, spreadSec: 300, bracketSec: 20, serviceDates: 14, seed: 24 }),
    durationRow(q, { kind: 'stop-dwell', entityId: 'p-sopot-okretiste', name: 'Sopot (okretište)', terminalRole: 'inbound', samples: 198, baseSec: 180, spreadSec: 240, bracketSec: 20, serviceDates: 14, seed: 25 }),
    durationRow(q, { kind: 'crossing-wait', entityId: 'x-draskoviceva-jurisiceva', name: 'Draškovićeva – Jurišićeva', approachId: 'zapad', approachName: 'Jurišićeva, sa zapada', samples: 380, baseSec: 22, spreadSec: 50, bracketSec: 10, overflowEvery: 190, serviceDates: 14, seed: 31 }),
    durationRow(q, { kind: 'crossing-wait', entityId: 'x-savska-vukovarska', name: 'Savska cesta – Vukovarska ulica', approachId: 'sjever', approachName: 'Savska, sa sjevera', samples: 340, baseSec: 48, spreadSec: 70, bracketSec: 15, unboundedEvery: 85, serviceDates: 14, seed: 32 }),
    durationRow(q, { kind: 'crossing-wait', entityId: 'x-savska-vukovarska', name: 'Savska cesta – Vukovarska ulica', approachId: 'jug', approachName: 'Savska, s juga', samples: 300, baseSec: 15, spreadSec: 25, bracketSec: 10, serviceDates: 14, seed: 33 }),
    durationRow(q, { kind: 'crossing-wait', entityId: 'x-frankopanska-ilica', name: 'Frankopanska – Ilica', approachId: 'istok', approachName: 'Ilica, s istoka', samples: 18, baseSec: 30, spreadSec: 40, bracketSec: 10, serviceDates: 2, seed: 34 }),
  ];
  if (withOldEpoch) {
    // An earlier method whose collection ended a week ago.
    rows.push(durationRow(q, { kind: 'crossing-wait', entityId: 'x-savska-vukovarska', name: 'Savska cesta – Vukovarska ulica', approachId: 'sjever', approachName: 'Savska, sa sjevera', samples: 150, baseSec: 60, spreadSec: 60, bracketSec: 30, serviceDates: 5, seed: 35, epoch: { compatibilityKey: 'k-dur-m0-savska-sjever', measurementVersion: 'dur-m0' }, lastMs: FIXTURE_NOW - 7 * 86_400_000 }));
  }
  return rows;
}

/** The first days of collection: a few hours, every row still short of a publishable value. */
function firstDaysRows(q: FixtureQuery, firstMs: number, lastMs: number, hours: number): DraftDurationRow[] {
  const thin = { serviceDates: 2, availableBuckets: hours, firstMs, lastMs };
  return [
    durationRow(q, { kind: 'stop-dwell', entityId: q.platform, name: 'Trg bana J. Jelačića (peron 2)', samples: 14, baseSec: 30, spreadSec: 30, bracketSec: 10, seed: 41, ...thin }),
    durationRow(q, { kind: 'crossing-wait', entityId: 'x-draskoviceva-jurisiceva', name: 'Draškovićeva – Jurišićeva', approachId: 'zapad', approachName: 'Jurišićeva, sa zapada', samples: 11, baseSec: 20, spreadSec: 40, bracketSec: 10, seed: 42, ...thin }),
    durationRow(q, { kind: 'crossing-wait', entityId: 'x-savska-vukovarska', name: 'Savska cesta – Vukovarska ulica', approachId: 'sjever', approachName: 'Savska, sa sjevera', samples: 9, baseSec: 45, spreadSec: 60, bracketSec: 15, seed: 43, ...thin }),
  ];
}

// ---- reports ----------------------------------------------------------------------------------

export type ReportShape = 'ready' | 'collecting' | 'insufficient' | 'unbounded' | 'epochs' | 'unavailable' | 'day-one';

/** The day-one report's collected start: hour buckets filled from the timetable from 12:00 on (not an observation). */
export const DAY_ONE_BACKFILL_MS = Date.parse(`${FIXTURE_TODAY}T11:00:00Z`);
/** The day-one observation start: 13:42 in Zagreb on the fixtures' today. */
export const DAY_ONE_SINCE_MS = Date.parse(`${FIXTURE_TODAY}T12:42:00Z`);
/** The ready report's fourteen measured days begin on 13 November (06:00 in Zagreb). */
export const READY_SINCE_MS = Date.parse('2026-11-13T05:00:00Z');
/** The collecting report's measurement began at 06:00 on the 25th. */
export const COLLECTING_SINCE_MS = Date.parse('2026-11-25T05:00:00Z');

export function reportFixture(shape: ReportShape, q: FixtureQuery = DEFAULT_QUERY): PublicTransitReport {
  const { fromDay, throughDay, dates, byDate } = civilWindows(q);
  const windows = dates.flatMap((d) => byDate.get(d)!);
  const active = provenance(GOOD_WAIT);
  const requested = { fromMs: windows[0]?.fromMs ?? 0, toMs: windows[windows.length - 1]?.toMs ?? 0, windows, resolution: 'day' as const, mode: 'tram' as const, platformId: q.platform, routeId: q.route, direction: q.direction, proxy: q.proxy, ...(q.crossing ? { crossingId: q.crossing } : {}) };
  const expected = windows.reduce((a, w) => a + (w.toMs - w.fromMs) / 3_600_000, 0);
  const base = {
    version: 2 as const,
    generatedAtMs: FIXTURE_NOW - 120_000,
    requested,
    activeProvenance: active,
    window: { days: q.days, fromDay, throughDay, timeZone: 'Europe/Zagreb' as const, dayClass: q.day, timeBand: q.band, fromMs: requested.fromMs, toMs: requested.toMs, windows, resolution: 'day' as const, completedDaysOnly: true as const },
    selection: { mode: 'tram' as const, platformId: q.platform, routeId: q.route, direction: q.direction, proxy: q.proxy, ...(q.crossing ? { crossingId: q.crossing } : {}) },
  };
  if (shape === 'day-one') {
    // The first day of the repaired measurement: nothing completed yet, and the store's only hours are timetable backfill.
    return { ...base, activeProvenance: null, status: 'collecting', reasons: ['no-collected-evidence'], collected: { fromMs: DAY_ONE_BACKFILL_MS, toMs: null, persistedThroughMs: null }, completeness: { expectedBuckets: expected, availableBuckets: 0, provisionalBuckets: 0, unknownBuckets: expected, truncated: false }, rows: [] };
  }
  if (shape === 'unavailable') {
    return { ...base, status: 'unavailable', reasons: ['history-unavailable'], activeProvenance: null, collected: { fromMs: null, toMs: null, persistedThroughMs: null }, completeness: { expectedBuckets: expected, availableBuckets: 0, provisionalBuckets: 0, unknownBuckets: expected, truncated: false }, rows: [] };
  }
  // The Worker reports no active provenance across kinds: each row carries its own method.
  if (shape === 'collecting') {
    // Collection began at 06:00 on the 25th: 32 hours with cells so far, no passenger-wait row yet.
    const since = Date.parse('2026-11-25T05:00:00Z');
    const through = Date.parse('2026-11-26T21:00:00Z');
    return { ...base, activeProvenance: null, status: 'collecting', reasons: ['missing-hourly-evidence'], collected: { fromMs: since, toMs: through, persistedThroughMs: through }, completeness: { expectedBuckets: expected, availableBuckets: 32, provisionalBuckets: 0, unknownBuckets: expected - 32, truncated: false }, rows: finishTransitRows(firstDaysRows(q, since, through, 32)) };
  }
  const scenario = shape === 'insufficient' ? THIN_WAIT : shape === 'unbounded' ? BLIND_WAIT : GOOD_WAIT;
  const headline = waitRow(q, scenario);
  const rows = finishTransitRows([headline, ...(shape === 'epochs' ? [waitRow(q, OLD_EPOCH_WAIT)] : []), ...durationRows(q, shape === 'epochs')]);
  const status = shape === 'ready' || shape === 'epochs' ? 'ready' : 'collecting';
  return { ...base, activeProvenance: null, status, reasons: headline.completeness.unknownBuckets > 0 ? ['missing-hourly-evidence'] : [], collected: headline.collected, completeness: headline.completeness, rows };
}

// ---- today so far --------------------------------------------------------------------------------

/**
 * 'ready' four or more passages; 'single' one; 'none' nothing yet today; 'no-observation' the measurement
 * has seen nothing anywhere; 'late' the vehicle data stopped 25 minutes ago (observation-stale);
 * 'truncated' a bounded read hit its limit; 'unavailable' the history store could not be read.
 */
export type TodayShape = 'ready' | 'single' | 'none' | 'no-observation' | 'late' | 'truncated' | 'unavailable';

export interface TodayOptions {
  /** The page's clock (epoch ms); the view describes the Zagreb day around it. */
  now?: number;
  /** First observation of the repaired measurement (null: none). Default: READY_SINCE_MS. */
  observedSinceMs?: number | null;
  /** When the Worker generated the answer. Default: 20 s before now. */
  generatedAtMs?: number;
  q?: Pick<FixtureQuery, 'platform' | 'route' | 'direction' | 'proxy'>;
}

/** Zagreb's civil date and its midnight for an instant (2026 offsets). */
function zagrebDayOf(now: number): { day: string; midnight: number } {
  const winter = new Date(now + 3_600_000).toISOString().slice(0, 10);
  const day = offsetHours(winter) === 2 ? new Date(now + 2 * 3_600_000).toISOString().slice(0, 10) : winter;
  return { day, midnight: Date.parse(`${day}T00:00:00Z`) - offsetHours(day) * 3_600_000 };
}

/**
 * A /today answer as the contract describes it (passage bounds of 20 s, gaps through the contract's own
 * todayGapBounds), for the selected platform, line and direction. Times run up to the page's clock, so a
 * test that reads it with the real clock sees a fresh answer. Every shape passes publicTransitTodayProblems.
 */
export function todayFixture(shape: TodayShape = 'ready', o: TodayOptions = {}): PublicTransitToday {
  const MIN = 60_000;
  const now = o.now ?? FIXTURE_NOW;
  const q = o.q ?? DEFAULT_QUERY;
  const { day, midnight } = zagrebDayOf(now);
  const since = shape === 'no-observation' ? null : o.observedSinceMs === undefined ? READY_SINCE_MS : o.observedSinceMs;
  const through = shape === 'late' ? now - 25 * MIN : now - 40_000;
  const toMs = Math.max(midnight, Math.min(now, through));
  const firstScheduled = midnight + 270 * MIN;
  const next = rng(61);
  const all: { lowerMs: number; upperMs: number }[] = [];
  const start = Math.max(firstScheduled, since ?? toMs);
  for (let t = start + 3 * MIN; t + 20_000 <= toMs; t += 8 * MIN + Math.round((next() - 0.5) * 240) * 1000) all.push({ lowerMs: t, upperMs: t + 20_000 });
  const passages = shape === 'single' ? all.slice(0, 1) : shape === 'none' || shape === 'no-observation' || shape === 'unavailable' ? [] : all;
  const scheduled = shape === 'unavailable' ? null : toMs <= firstScheduled ? 0 : Math.floor((toMs - firstScheduled) / (8 * MIN)) + 1;
  const reasons: TransitTodayReason[] = shape === 'unavailable' ? ['history-unavailable']
    : shape === 'no-observation' ? ['no-observation-yet', 'no-passages-today']
    : passages.length === 0 ? ['no-passages-today']
    : passages.length === 1 ? ['single-passage'] : [];
  if (shape === 'late') reasons.push('observation-stale');
  if (shape === 'truncated') reasons.push('read-truncated');
  const crossings: TodayCrossing[] = passages.length < 2 ? [] : [
    { crossingId: 'x-savska-vukovarska', approachId: 'sjever', passages: passages.length, stoppedAtLeast: Math.ceil(passages.length * 0.6), standingLowerSec: passages.length * 31 },
    { crossingId: 'x-draskoviceva-jurisiceva', approachId: 'zapad', passages: passages.length, stoppedAtLeast: Math.ceil(passages.length * 0.3), standingLowerSec: passages.length * 9 },
    { crossingId: 'x-frankopanska-ilica', approachId: null, passages: passages.length - 1, stoppedAtLeast: 0, standingLowerSec: 0 },
  ];
  return {
    version: 2,
    status: shape === 'unavailable' ? 'unavailable' : passages.length >= 2 ? 'ready' : 'collecting',
    reasons,
    generatedAtMs: o.generatedAtMs ?? now - 20_000,
    serviceDate: day,
    timeZone: 'Europe/Zagreb',
    provisional: true,
    selection: { mode: 'tram', platformId: q.platform, routeId: q.route, direction: q.direction, proxy: q.proxy },
    observedSinceMs: since,
    observedThroughMs: since === null ? null : through,
    window: { fromMs: midnight, toMs },
    passages: {
      observed: passages.length,
      scheduled,
      firstAtMs: passages[0]?.lowerMs ?? null,
      lastAtMs: passages.at(-1)?.upperMs ?? null,
      gaps: todayGapBounds(passages),
    },
    dwell: shape === 'unavailable' || shape === 'no-observation' ? null : passages.length === 0 ? { samples: 0, medianSec: null } : passages.length === 1 ? { samples: 3, medianSec: null } : { samples: passages.length * 3 + 4, medianSec: { lowerSec: 15, upperSec: 25 } },
    crossings,
    truncated: shape === 'truncated',
  };
}

// ---- next departures --------------------------------------------------------------------------

export type ArrivalsShape = 'ready' | 'timetable' | 'unavailable' | 'expiring';

/**
 * Rows as the Worker projects them, with two private fields smuggled in (tripId,
 * vehicleId) the page must never read or show. `expiring`: every forecast has
 * validUntilMs one minute after now.
 */
export function arrivalsFixture(shape: ArrivalsShape, now = FIXTURE_NOW, q: Pick<FixtureQuery, 'platform' | 'route' | 'direction'> = DEFAULT_QUERY): PublicArrivals {
  const at = (min: number): number => now + min * 60_000;
  const base = { version: 2 as const, generatedAtMs: now - 3_000, platformId: q.platform, catalogueVersion: CATALOGUE_VERSION, releaseId: RELEASE_ID };
  if (shape === 'unavailable') return { ...base, status: 'unavailable', reasons: ['arrivals-unavailable'], rows: [] };
  const row = (min: number, source: PublicArrivalRow['source'], minutes: number | null, validMin: number | null, extra: Partial<PublicArrivalRow> = {}): PublicArrivalRow => ({
    platformId: q.platform, routeId: q.route, routeName: q.route, direction: q.direction, headsign: 'Sopot', proxy: 'arrival',
    atMs: at(min), scheduledAtMs: at(min) - 60_000, source,
    issuedAtMs: source === 'timetable' ? null : now - 20_000, sourceObservedAtMs: source === 'timetable' ? null : now - 25_000,
    validUntilMs: validMin === null ? null : now + validMin * 60_000, minutes, reasons: [], serviceDate: FIXTURE_TODAY, stopSequence: 7, ...extra,
  });
  const smuggle = (r: PublicArrivalRow): PublicArrivalRow => ({ ...r, tripId: 'TRIP-SECRET-0612', vehicleId: 'VEH-SECRET-2214' } as PublicArrivalRow);
  if (shape === 'timetable') return { ...base, status: 'timetable', reasons: ['no-qualified-forecast'], rows: [row(5, 'timetable', null, null), row(12, 'timetable', null, null), row(19, 'timetable', null, null)].map(smuggle) };
  const valid = shape === 'expiring' ? 1 : 3;
  return {
    ...base,
    status: 'ready',
    reasons: [],
    rows: [
      row(3, 'operator', 3, valid),
      row(9, 'model', 9, valid),
      row(16, 'model', null, valid, { reasons: ['horizon-not-qualified'] }),
      row(24, 'timetable', null, null),
    ].map(smuggle),
  };
}

// ---- page openings (v2 usage report) ---------------------------------------------------------------

/**
 * Ninety completed days of public page openings, built by the real fold and
 * builder (worker/stats/engagement.ts) from synthetic hourly rows, so a fixture
 * can never hold a number the publication rule would not publish. `sparse`: the
 * app and /statistika/ publish on some days, the quieter pages fold into
 * "ostalo" or are dropped; `busy`: most pages publish every day; `empty`:
 * nothing passed the rule anywhere.
 */
export function usageV2Fixture(shape: 'sparse' | 'empty' | 'busy' = 'sparse'): PublicUsageReport {
  const throughDay = addDays(FIXTURE_TODAY, -1);
  const fromDay = addDays(FIXTURE_TODAY, -90);
  const next = rng(shape === 'busy' ? 51 : 52);
  // Openings per day per surface, in the order of ENGAGEMENT_SURFACES.
  const scale: Record<typeof shape, readonly number[]> = {
    busy: [140, 30, 60, 25, 12, 14, 6, 4],
    // sparse: the app and /statistika/ pass the pair rule on some days (openings and interactions both at 10), the rest folds.
    sparse: [13, 2, 13, 1, 2, 1, 0, 0],
    empty: [1, 0, 1, 0, 0, 0, 0, 0],
  };
  const rows: MetricsDailyRow[] = [];
  for (let d = 0; d < 90; d++) {
    const day = addDays(fromDay, d);
    ENGAGEMENT_SURFACES.forEach((surface, i) => {
      const daily = Math.floor(scale[shape][i]! * (0.4 + 1.2 * next()) * (shape === 'sparse' && d % 3 !== 0 ? 0.3 : 1));
      if (daily === 0) return;
      // Spread over the afternoon hours, as the fold sums them back into the day.
      const engaged = Math.floor(daily * (0.3 + 0.4 * next()));
      rows.push({ day, hour: 13 + (d % 5), event: 'page_visible', dim1: surface, dim2: 'public', count: daily });
      if (engaged > 0) rows.push({ day, hour: 14 + (d % 5), event: 'page_engaged', dim1: surface, dim2: 'public', count: engaged });
    });
  }
  return buildPublicUsage(
    { cells: foldUsage(rows), pausedDay: null },
    { days: 90, fromDay, throughDay, timeZone: 'Europe/Zagreb', completedDaysOnly: true },
    FIXTURE_NOW - 60_000,
  );
}
