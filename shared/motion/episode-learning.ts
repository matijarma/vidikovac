// Planner-only proxies, isolated from source bounds and from restored learning.
import { validateTransitEpisode, type TransitEpisode } from '../transit-observations';
import { zagrebBands } from './bands';
import { sampleQuantile, type DwellPlanner } from './dwell';
import { EPISODE_METHOD, classifyEpisode, type CrossingTraversalLookup } from './episodes';

export const DWELL_CANDIDATES = ['q50-history', 'q75-history', 'q50-recent', 'q75-recent'] as const;
export type EpisodeCandidate = (typeof DWELL_CANDIDATES)[number];
export type PlannerExperiment = 'restored' | EpisodeCandidate;
export interface EpisodeLearningEpoch {
  /** Lane A baseline number + this NEW method namespace. */
  baselineEpoch: number;
  method: typeof EPISODE_METHOD;
  activatedAtMs: number;
  catalogueVersion: string;
}
export interface PlannerCell {
  kind: 'stop' | 'crossing';
  entityId: string;
  approachId: string | null;
  mode: string;
  /** null for route-pooled platform history; recent and crossing cells keep scope. */
  routeId: string | null;
  direction: number | null;
  compatibilityKey: string;
  latestAtMs: number;
  hourBand: number;
  dayType: number;
  /** Civil date at completion (not service date), preserving complete days. */
  days: Record<string, { passages: number; stopped: number; histogram: Record<string, number> }>;
  /** Only planner midpoints; no source or processing identities. */
  recent: [atMs: number, midpointSec: number][];
}
export interface EpisodeLearning {
  epoch: EpisodeLearningEpoch;
  cells: Record<string, PlannerCell>;
  loadCell?: (key: string) => PlannerCell | undefined;
  recentCells?: (scopePrefix: string, nowMs: number) => PlannerCell[];
}
const DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Zagreb',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
export function zagrebDate(atMs: number): string {
  const parts = Object.fromEntries(DATE.formatToParts(atMs).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
function daysBefore(date: string, n: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
}
export function emptyEpisodeLearning(epoch: EpisodeLearningEpoch): EpisodeLearning {
  if (
    epoch.method !== EPISODE_METHOD ||
    !Number.isSafeInteger(epoch.baselineEpoch) ||
    epoch.baselineEpoch < 1 ||
    !Number.isSafeInteger(epoch.activatedAtMs) ||
    epoch.activatedAtMs <= 0 ||
    !epoch.catalogueVersion
  )
    throw new TypeError('episode learning: invalid epoch');
  return { epoch: { ...epoch }, cells: {} };
}
export function episodeLearningKey(e: TransitEpisode, recent = false): string {
  const bands = zagrebBands(e.evidenceThroughMs / 1000);
  return JSON.stringify([
    e.kind,
    e.kind === 'stop' ? e.platformId : e.canonicalCrossingId,
    e.kind === 'crossing' ? e.approachId : null,
    e.mode,
    e.kind === 'stop' && !recent ? null : e.routeId,
    e.kind === 'stop' && !recent ? null : e.direction,
    e.epoch.compatibilityKey,
    bands.hourBand,
    bands.dayType,
  ]);
}
/** The historical platform pool and the independently scoped recent window. */
export function episodeLearningKeys(e: TransitEpisode): string[] {
  return e.kind === 'stop' ? [episodeLearningKey(e), episodeLearningKey(e, true)] : [episodeLearningKey(e)];
}
/** The owner calls this once for each FINAL episode inside its checkpoint
 * transaction. Repeat protection is in the source cursor, not a public ID. */
export function learnEpisode(state: EpisodeLearning, raw: TransitEpisode): void {
  const e = validateTransitEpisode(raw);
  if (
    state.epoch.method !== EPISODE_METHOD ||
    e.epoch.methodVersion !== EPISODE_METHOD ||
    e.evidenceThroughMs < state.epoch.activatedAtMs ||
    !e.serviceMatched ||
    e.mode === null ||
    e.direction === null ||
    e.serviceDate === null ||
    e.epoch.compatibilityKey === null ||
    e.observations < 2
  )
    return;
  const duration = e.kind === 'stop' ? e.dwell : e.wait;
  const entry = e.kind === 'stop' ? e.arrival : e.enter;
  const exit = e.kind === 'stop' ? e.departure : e.exit;
  if (
    entry === null ||
    exit === null ||
    duration.upperSec === null
  )
    return;
  const classification = classifyEpisode(e);
  if (e.kind === 'stop' && (classification !== 'ordinary-dwell' || e.revenue !== true || e.pickupAllowed !== true))
    return;
  if (e.kind === 'crossing' && e.stopped === null) return;
  if (e.kind === 'crossing' && (e.maxObservationGapMs > 60_000 ||
    entry.upperMs - entry.lowerMs > 60_000 || exit.upperMs - exit.lowerMs > 60_000)) return;
  const key = episodeLearningKey(e);
  const bands = zagrebBands(e.evidenceThroughMs / 1000);
  const cell = (state.cells[key] ??= {
    kind: e.kind,
    entityId: e.kind === 'stop' ? e.platformId : e.canonicalCrossingId,
    approachId: e.kind === 'crossing' ? e.approachId : null,
    mode: e.mode,
    routeId: e.kind === 'stop' ? null : e.routeId,
    direction: e.kind === 'stop' ? null : e.direction,
    compatibilityKey: e.epoch.compatibilityKey,
    latestAtMs: e.evidenceThroughMs,
    ...bands,
    days: {},
    recent: [],
  });
  cell.latestAtMs = Math.max(cell.latestAtMs, e.evidenceThroughMs);
  const date = zagrebDate(e.evidenceThroughMs);
  const day = (cell.days[date] ??= { passages: 0, stopped: 0, histogram: {} });
  day.passages++;
  // A long/ambiguous-long crossing remains in the denominator, but is never
  // taught as an ordinary signal stop. This makes stop-share conservative.
  const signal = e.kind === 'crossing' && classification === 'crossing-wait' && e.stopped === true;
  if (signal) day.stopped++;
  if (e.kind === 'stop' || signal) {
    const midpoint = (duration.lowerSec + duration.upperSec) / 2;
    const bin = Math.min(300, Math.round(midpoint));
    day.histogram[bin] = (day.histogram[bin] ?? 0) + 1;
    if (e.kind === 'stop') {
      const recent = (state.cells[episodeLearningKey(e, true)] ??= {
        ...cell, routeId: e.routeId, direction: e.direction, days: {}, recent: [],
      });
      recent.latestAtMs = Math.max(recent.latestAtMs, e.evidenceThroughMs);
      recent.recent.push([e.evidenceThroughMs, midpoint]);
      recent.recent.sort((a, b) => a[0] - b[0]);
      recent.recent = recent.recent.slice(-30);
    }
  }
}

/** Wilson 95% lower confidence bound, over known-status passages only. */
export function stopShareLower(stopped: number, passages: number): number {
  if (passages <= 0) return 0;
  const z2 = 1.96 ** 2;
  const p = stopped / passages;
  return (
    (p + z2 / (2 * passages) - 1.96 * Math.sqrt((p * (1 - p)) / passages + z2 / (4 * passages ** 2))) /
    (1 + z2 / passages)
  );
}
function histogramQuantile(histogram: readonly number[], q: number): number | null {
  const count = histogram.reduce((sum, n) => sum + n, 0);
  if (!count) return null;
  const threshold = Math.ceil(count * q);
  let seen = 0;
  for (let i = 0; i < histogram.length; i++) if ((seen += histogram[i]) >= threshold) return i;
  return null;
}
function historical(cell: PlannerCell, nowMs: number, includeToday = false) {
  const today = zagrebDate(nowMs);
  const from = daysBefore(today, 28);
  const total = { passages: 0, stopped: 0, histogram: Array<number>(301).fill(0) };
  for (const [date, day] of Object.entries(cell.days)) {
    if (date < from || date > today || (!includeToday && date === today)) continue;
    total.passages += day.passages;
    total.stopped += day.stopped;
    for (const [bin, n] of Object.entries(day.histogram)) total.histogram[Number(bin)] += n;
  }
  return total;
}
export function learnedEpisodeDwell(
  cell: PlannerCell | undefined,
  nowMs: number,
  candidate: EpisodeCandidate,
): number | null {
  if (!cell || cell.kind !== 'stop' || cell.latestAtMs > nowMs) return null;
  const q = candidate.startsWith('q50') ? 0.5 : 0.75;
  const recent = cell.recent.filter(([at]) => at <= nowMs && at > nowMs - 90 * 60_000).slice(-30);
  if (candidate.endsWith('recent') && recent.length >= 10)
    return sampleQuantile(
      recent.map(([, s]) => s),
      q,
    );
  const history = historical(cell, nowMs);
  return history.passages >= 30 ? histogramQuantile(history.histogram, q) : null;
}
export function learnedCrossingWait(cell: PlannerCell | undefined, nowMs: number): number | null {
  if (!cell || cell.kind !== 'crossing' || cell.latestAtMs > nowMs) return null;
  const history = historical(cell, nowMs);
  if (history.passages < 30 || stopShareLower(history.stopped, history.passages) < 0.4) return null;
  return histogramQuantile(history.histogram, 0.5);
}
export function trimEpisodeLearning(state: EpisodeLearning, nowMs: number): void {
  const oldest = daysBefore(zagrebDate(nowMs), 28);
  for (const [key, cell] of Object.entries(state.cells)) {
    for (const date of Object.keys(cell.days)) if (date < oldest) delete cell.days[date];
    cell.recent = cell.recent.filter(([at]) => at > nowMs - 90 * 60_000 && at <= nowMs).slice(-30);
    if (!Object.keys(cell.days).length && !cell.recent.length) delete state.cells[key];
  }
}
export interface EpisodePlannerScope {
  mode: string;
  routeId: string;
  direction: number;
  /** Physical scope compatibility, not merely release equality. */
  compatibilityKey(kind: 'stop' | 'crossing', entityId: string, approachId: string | null): string | null;
}
/** Per-tick memo: all tracks see the same committed cells until the tick ends. */
export function episodePlannerCache(nowMs: number) {
  return { bands: zagrebBands(nowMs / 1000), seconds: new Map<string, number | null>() };
}
/** Per-track context for buildPlan. The restored branch returns precisely its
 * old providers. Corrected candidates fall back to timetable/owner defaults,
 * never the old dwell/node histograms. */
export function episodePlannerProviders(input: {
  experiment: PlannerExperiment;
  learning: EpisodeLearning;
  nowMs: number;
  scope: EpisodePlannerScope;
  crossings: CrossingTraversalLookup;
  restoredDwell: DwellPlanner;
  restoredJunctions: { aheadOf(pathIdx: number, s: number): { s: number; waitSec: number }[] };
  defaultDwell: DwellPlanner;
  cache?: ReturnType<typeof episodePlannerCache>;
}) {
  if (input.experiment === 'restored') return { dwell: input.restoredDwell, junctions: input.restoredJunctions };
  const candidate = input.experiment;
  if (!(DWELL_CANDIDATES as readonly string[]).includes(candidate))
    throw new TypeError('episode learning: unknown candidate');
  const cache = input.cache ?? episodePlannerCache(input.nowMs);
  const { bands } = cache;
  const estimate = (kind: 'stop' | 'crossing', id: string, approach: string | null) => {
    const compatibility = input.scope.compatibilityKey(kind, id, approach);
    if (!compatibility) return null;
    const prefix = [kind, id, approach, input.scope.mode, input.scope.routeId, input.scope.direction, compatibility];
    const historyPrefix = kind === 'stop' ? [kind, id, approach, input.scope.mode, null, null, compatibility] : prefix;
    const historyKey = JSON.stringify([...historyPrefix, bands.hourBand, bands.dayType]);
    // Recent estimates stay route/direction-specific even though their fallback pools routes.
    const key = JSON.stringify([candidate, ...prefix, bands.hourBand, bands.dayType]);
    if (cache.seconds.has(key)) return cache.seconds.get(key)!;
    const historicalCell = input.learning.loadCell ? input.learning.loadCell(historyKey) : input.learning.cells[historyKey];
    if (kind === 'crossing' || !candidate.endsWith('recent')) {
      const seconds = kind === 'crossing' ? learnedCrossingWait(historicalCell, input.nowMs)
        : learnedEpisodeDwell(historicalCell, input.nowMs, candidate);
      cache.seconds.set(key, seconds);
      return seconds;
    }
    // Recent precedence crosses civil hour/day boundaries. Historical cells
    // retain their matching band/day; the recent thirty share physical scope.
    const scoped = (
      input.learning.recentCells?.(JSON.stringify(prefix), input.nowMs) ?? Object.values(input.learning.cells)
    ).filter(
      (c) =>
        c.kind === kind &&
        c.entityId === id &&
        c.mode === input.scope.mode &&
        c.routeId === input.scope.routeId &&
        c.direction === input.scope.direction &&
        c.compatibilityKey === compatibility &&
        c.latestAtMs <= input.nowMs,
    );
    const first = historicalCell ?? scoped[0];
    const cell = first ? {
      ...first,
      days: historicalCell?.days ?? {},
      recent: scoped
        .flatMap((c) => c.recent)
        .sort((a, b) => a[0] - b[0])
        .slice(-30),
    } : undefined;
    const seconds = learnedEpisodeDwell(cell, input.nowMs, candidate);
    cache.seconds.set(key, seconds);
    return seconds;
  };
  return {
    dwell: {
      plannedSec: (stopId: string) =>
        estimate('stop', stopId, null) ??
        input.defaultDwell.plannedSec(stopId),
    },
    junctions: {
      aheadOf(pathIdx: number, s: number) {
        const out: { s: number; waitSec: number }[] = [];
        const seen = new Set<string>();
        for (const crossing of input.crossings.traversalsOnPath(pathIdx)) {
          if (crossing.terminal || crossing.approachId === null || crossing.stopLineS <= s + 0.5) continue;
          const key = JSON.stringify([crossing.crossingId, crossing.approachId, crossing.entryS]);
          if (seen.has(key)) continue;
          seen.add(key);
          const waitSec = estimate('crossing', crossing.crossingId, crossing.approachId);
          if (waitSec !== null && waitSec > 0) out.push({ s: crossing.stopLineS, waitSec });
        }
        return out;
      },
    },
  };
}
