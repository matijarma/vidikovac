import protocol from './protocol.json';
import { ARRIVAL_QUALIFICATION_HORIZONS, type ArrivalQualificationHorizon } from '../../shared/statistika-v2';

export interface PositionRow {
  key: string; candidate: string; modelVersion: string; day: string; block: string;
  vehicle: string; route: string; releaseId: string; horizon: number;
  movement: 'moving' | 'standing' | 'unknown'; reportAge: number;
  eligible: boolean; issued: boolean; errorM: number | null; signedErrorM: number | null;
  reason: string | null;
  regressions: { wrongRoute: boolean; backward: boolean; duplicateStop: boolean };
}
export const mean = (x: readonly number[]): number | null => x.length ? x.reduce((a, b) => a + b, 0) / x.length : null;
/** Nearest-rank quantiles, fixed before looking at any candidate errors. */
export function quantile(x: readonly number[], q: number): number | null {
  if (!x.length) return null;
  return [...x].sort((a, b) => a - b)[Math.max(0, Math.ceil(q * x.length) - 1)];
}
export function summary(rows: readonly PositionRow[]) {
  const eligible = rows.filter(r => r.eligible), issued = eligible.filter(r => r.issued);
  const graded = eligible.filter(r => r.errorM !== null);
  const signed = graded.filter(r => r.signedErrorM !== null);
  const reasons: Record<string, number> = {};
  for (const r of eligible) if (r.errorM === null) reasons[r.reason ?? 'unknown'] = (reasons[r.reason ?? 'unknown'] ?? 0) + 1;
  return { eligible: eligible.length, issued: issued.length, graded: graded.length,
    ungradable: eligible.length - graded.length, reasons,
    maeM: mean(graded.map(r => r.errorM!)), p95M: quantile(graded.map(r => r.errorM!), .95),
    signedCount: signed.length, meanSignedM: mean(signed.map(r => r.signedErrorM!)),
    aheadShare: mean(signed.map(r => Number(r.signedErrorM! >= protocol.position.aheadBandM))),
    regressions: Object.fromEntries(['wrongRoute', 'backward', 'duplicateStop'].map(k => [k, eligible.filter(r => r.regressions[k as keyof PositionRow['regressions']]).length])) };
}
export interface Pair { key: string; day: string; block: string; route: string; candidate: PositionRow; baseline: PositionRow }
export function pairRows(candidate: readonly PositionRow[], baseline: readonly PositionRow[]): Pair[] {
  const unique = (rows: readonly PositionRow[]) => {
    const map = new Map<string, PositionRow>();
    for (const row of rows) {
      if (map.has(row.key)) throw new Error('duplicate-forecast-key:' + row.key);
      map.set(row.key, row);
    }
    return map;
  };
  const b = unique(baseline), c = unique(candidate), pairs: Pair[] = [];
  for (const [key, row] of c) {
    const other = b.get(key);
    if (!other || !row.eligible || !other.eligible || row.errorM === null || other.errorM === null) continue;
    if (row.day !== other.day || row.block !== other.block || row.route !== other.route || row.releaseId !== other.releaseId) throw new Error('pair-context-mismatch');
    pairs.push({ key, day: row.day, block: row.block, route: row.route, candidate: row, baseline: other });
  }
  return pairs;
}
function rng(seed: number) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
/** Hierarchical paired bootstrap: sample days, then vehicle blocks within each
 * sampled day. Keep each selected block's paired observations together. */
export function bootstrap(pairs: readonly Pair[], replicates = protocol.position.bootstrapReplicates, seed = protocol.position.bootstrapSeed) {
  const groups = new Map<string, Map<string, { c: number; b: number; n: number }>>();
  for (const p of pairs) {
    let day = groups.get(p.day); if (!day) groups.set(p.day, day = new Map());
    const block = day.get(p.block) ?? { c: 0, b: 0, n: 0 };
    block.c += p.candidate.errorM!; block.b += p.baseline.errorM!; block.n++;
    day.set(p.block, block);
  }
  const days = [...groups.values()].map(d => [...d.values()]);
  if (!days.length) return { days: 0, blocks: 0, replicates, lower: null, upper: null };
  const random = rng(seed), draws: number[] = [];
  for (let r = 0; r < replicates; r++) {
    let c = 0, b = 0;
    for (let d = 0; d < days.length; d++) {
      const blocks = days[Math.floor(random() * days.length)];
      for (let k = 0; k < blocks.length; k++) {
        const picked = blocks[Math.floor(random() * blocks.length)]; c += picked.c; b += picked.b;
      }
    }
    if (b > 0) draws.push(1 - c / b);
  }
  const tail = (1 - protocol.position.bootstrapConfidence) / 2;
  return { days: days.length, blocks: days.reduce((n, d) => n + d.length, 0), replicates,
    lower: quantile(draws, tail), upper: quantile(draws, 1 - tail) };
}
export function positionGate(rows: readonly PositionRow[], candidateId: string, baselineIds: readonly string[], phase: string) {
  const filter = (id: string) => rows.filter(r => r.candidate === id && r.horizon === 30 && r.movement === 'moving' && r.eligible);
  const candidate = filter(candidateId), candidates = baselineIds.filter(id => id !== candidateId).map(id => ({ id, rows: filter(id) }));
  // Select the strongest fixed baseline on the same common eligible/graded
  // observations; candidate omissions cannot make the baseline look weaker.
  const common = candidates.length ? candidates[0].rows.filter(r => r.errorM !== null).map(r => r.key) : [];
  const baselineMaps = candidates.map(b => new Map(b.rows.map(r => [r.key, r])));
  const commonKeys = new Set(common.filter(k => baselineMaps.every(m => m.get(k)?.errorM != null)));
  const ranked = candidates.map(b => ({ ...b, score: mean(b.rows.filter(r => commonKeys.has(r.key)).map(r => r.errorM!)) }))
    .filter(b => b.score !== null).sort((a, b) => a.score! - b.score! || a.id.localeCompare(b.id));
  const strongest = ranked[0];
  if (!strongest) return { pass: false, reasons: ['no-common-baseline-evidence'], candidate: candidateId, baseline: null };
  const pairs = pairRows(candidate, strongest.rows), c = summary(pairs.map(p => p.candidate)), b = summary(pairs.map(p => p.baseline));
  const ci = bootstrap(pairs), t = protocol.position;
  const improvement = c.maeM !== null && b.maeM !== null && b.maeM > 0 ? 1 - c.maeM / b.maeM : null;
  const baselineIssued = strongest.rows.filter(r => r.issued).length;
  const candidateMap = new Map(candidate.map(r => [r.key, r]));
  const coverage = baselineIssued ? strongest.rows.filter(r => r.issued && candidateMap.get(r.key)?.issued).length / baselineIssued : null;
  const routeResults = [...new Set(pairs.map(p => p.route))].sort().map(route => {
    const own = pairs.filter(p => p.route === route), cm = mean(own.map(p => p.candidate.errorM!))!, bm = mean(own.map(p => p.baseline.errorM!))!;
    return { route, pairs: own.length, adequatelySampled: own.length >= t.routeMinPairs, candidateMAE: cm, baselineMAE: bm, pass: own.length < t.routeMinPairs || cm <= bm * t.maxRouteMAERatio };
  });
  const reasons: string[] = [];
  if (phase !== 'holdout') reasons.push('not-holdout');
  if (candidate.length < t.minEligible) reasons.push('fewer-than-10000-eligible-moving-tram-30s-forecasts');
  if (improvement === null || c.maeM! > b.maeM! * (1 - t.minRelativeMAEImprovement)) reasons.push('paired-mae-improvement-below-10-percent');
  // Support means CI excludes no improvement; the 10% effect gate is separate.
  if (ci.days < t.minBootstrapDays || ci.lower === null || ci.lower <= 0) reasons.push('clustered-bootstrap-does-not-support-improvement');
  if (c.p95M === null || b.p95M === null || c.p95M > b.p95M * t.maxP95Ratio) reasons.push('p95-more-than-5-percent-worse');
  const signedPairs = pairs.filter(p => p.candidate.signedErrorM !== null && p.baseline.signedErrorM !== null);
  const ca = mean(signedPairs.map(p => Number(p.candidate.signedErrorM! >= t.aheadBandM)));
  const ba = mean(signedPairs.map(p => Number(p.baseline.signedErrorM! >= t.aheadBandM)));
  if (ca === null || ba === null || ca > ba + t.maxAheadShareIncrease) reasons.push('ahead-share-more-than-0.5-percentage-points-worse-or-unmeasured');
  if (coverage === null || coverage < t.minCoverageRatio || pairs.length < strongest.rows.filter(r => r.errorM !== null).length * t.minCoverageRatio) reasons.push('baseline-coverage-below-95-percent');
  if (routeResults.some(r => !r.pass)) reasons.push('route-mae-more-than-10-percent-worse');
  const planRows = rows.filter(r => r.horizon === 30 && r.eligible);
  const strongestMap = new Map(planRows.filter(r => r.candidate === strongest.id).map(r => [r.key, r]));
  for (const key of ['wrongRoute', 'backward', 'duplicateStop'] as const) {
    if (planRows.some(r => r.candidate === candidateId && r.regressions[key] && !strongestMap.get(r.key)?.regressions[key])) reasons.push('new-' + key + '-regression');
  }
  return { pass: !reasons.length, reasons, candidate: candidateId, baseline: strongest.id, baselineRanking: ranked.map(r => ({ id: r.id, maeM: r.score })),
    eligible: candidate.length, pairs: pairs.length, candidateMetrics: c, baselineMetrics: b, improvement, bootstrap: ci, coverage, ahead: { pairs: signedPairs.length, candidate: ca, baseline: ba }, routes: routeResults };
}
export interface Selection { platformId: string; routeId: string; direction: number; headsign?: string }
export interface ArrivalRow extends Selection {
  occurrence: string; day: string; source: 'operator' | 'model'; modelVersion: string;
  compatibilityKey?: string;
  issuedAtMs: number; predictedAtMs: number; sourceObservedAtMs: number;
  lowerMs: number | null; upperMs: number | null;
}
export function horizonOf(seconds: number): ArrivalQualificationHorizon | null {
  for (const [key, [a, b]] of Object.entries(ARRIVAL_QUALIFICATION_HORIZONS)) if (seconds >= a && seconds < b) return key as ArrivalQualificationHorizon;
  return null;
}
export function conservativeArrivalError(row: ArrivalRow): number | null {
  if (row.lowerMs === null || row.upperMs === null || row.lowerMs > row.upperMs || row.issuedAtMs > row.lowerMs
    || row.sourceObservedAtMs > row.issuedAtMs || row.issuedAtMs - row.sourceObservedAtMs > protocol.arrival.maxSourceAgeSeconds * 1000) return null;
  return Math.max(Math.abs(row.predictedAtMs - row.lowerMs), Math.abs(row.predictedAtMs - row.upperMs)) / 1000;
}
export function arrivalReport(rows: readonly ArrivalRow[], selections: readonly Selection[], phase: string,
  activeGeometry?: ReadonlyMap<string, string>) {
  const keyOf = (s: Selection) => `${s.platformId}|${s.routeId}|${s.direction}|${s.headsign ?? ''}`;
  const launch = new Set(selections.map(keyOf)), groups = new Map<string, { key: string; values: ArrivalRow[]; modelVersion: string | null; compatibilityKey: string | null; launchSelection: boolean }>();
  const active = new Set(rows.map(row => `${keyOf(row)}|${row.source}|${horizonOf((row.predictedAtMs - row.issuedAtMs) / 1000)}`));
  // Always expose all ten frozen selections and each unsupported source/horizon.
  for (const s of selections) for (const source of ['operator', 'model']) for (const h of Object.keys(ARRIVAL_QUALIFICATION_HORIZONS)) {
    const key = `${keyOf(s)}|${source}|${h}`;
    if (!active.has(key)) groups.set(key, { key, values: [], modelVersion: null, compatibilityKey: null, launchSelection: true });
  }
  for (const row of rows) {
    const horizon = horizonOf((row.predictedAtMs - row.issuedAtMs) / 1000);
    if (!horizon) continue;
    const key = `${keyOf(row)}|${row.source}|${horizon}`;
    const versionKey = `${key}|${row.modelVersion}|${row.compatibilityKey ?? ''}`;
    const group = groups.get(versionKey) ?? { key, values: [], modelVersion: row.modelVersion, compatibilityKey: row.compatibilityKey ?? null, launchSelection: launch.has(keyOf(row)) };
    group.values.push(row); groups.set(versionKey, group);
  }
  const cohorts = [...groups.values()].map(({ key, values, modelVersion, compatibilityKey, launchSelection }) => {
    // A repeatedly issued prediction is ONE paired arrival per source/horizon;
    // choose the earliest issuance without inspecting its error or passage.
    const unique = new Map<string, ArrivalRow>();
    for (const row of [...values].sort((a, b) => a.issuedAtMs - b.issuedAtMs)) if (!unique.has(row.occurrence)) unique.set(row.occurrence, row);
    const errors = [...unique.values()].map(conservativeArrivalError).filter((x): x is number => x !== null);
    const median = quantile(errors, .5), p90 = quantile(errors, .9), t = protocol.arrival;
    const pass = phase === 'holdout' && errors.length >= t.minPairs && median !== null && median <= t.maxMedianAbsoluteErrorSeconds && p90 !== null && p90 <= t.maxP90AbsoluteErrorSeconds;
    return { key, launchSelection, modelVersion, compatibilityKey, eligible: unique.size, paired: errors.length, ungradable: unique.size - errors.length,
      medianAbsoluteErrorSeconds: median, p90AbsoluteErrorSeconds: p90, pass, fallback: pass ? null : 'timetable' };
  });
  return { launch: cohorts.filter(c => c.launchSelection), other: cohorts.filter(c => !c.launchSelection),
    launchSelectionsWithQualifiedETA: selections.filter(s => cohorts.some(c => c.launchSelection && c.pass &&
      c.key.startsWith(keyOf(s) + '|') && (!activeGeometry || c.compatibilityKey === activeGeometry.get(s.routeId)))).map(keyOf) };
}
