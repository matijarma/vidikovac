// Exact streaming statistics: retain float64 errors and cluster sums, never
import { forecastAgeBand } from "../../shared/forecast-measurement";
// millions of full forecast objects. Quantiles sort typed arrays off the heap.
import protocol from './protocol.json';
import type { PositionRow } from './metrics';
const CHUNK = 1024;

class Numbers {
  private chunks: Float64Array[] = [];
  n = 0; total = 0;
  add(value: number) {
    const i = this.n % CHUNK;
    if (!i) this.chunks.push(new Float64Array(CHUNK));
    this.chunks[this.chunks.length - 1][i] = value; this.n++; this.total += value;
  }
  mean() { return this.n ? this.total / this.n : null; }
  percentile(q: number) {
    if (!this.n) return null;
    const sorted = new Float64Array(this.n);
    for (let i = 0; i < this.chunks.length; i++) sorted.set(this.chunks[i].subarray(0, Math.min(CHUNK, this.n - i * CHUNK)), i * CHUNK);
    sorted.sort(); return sorted[Math.max(0, Math.ceil(this.n * q) - 1)];
  }
}
class Stats {
  eligible = 0; issued = 0; errors = new Numbers(); signed = 0; signedTotal = 0; ahead = 0;
  reasons: Record<string, number> = {};
  regressions = { wrongRoute: 0, backward: 0, duplicateStop: 0 };
  add(r: PositionRow) {
    if (!r.eligible) return;
    this.eligible++; this.issued += Number(r.issued);
    if (r.errorM === null) this.reasons[r.reason ?? 'unknown'] = (this.reasons[r.reason ?? 'unknown'] ?? 0) + 1;
    else this.errors.add(r.errorM);
    if (r.errorM !== null && r.signedErrorM !== null) { this.signed++; this.signedTotal += r.signedErrorM; this.ahead += Number(r.signedErrorM >= protocol.position.aheadBandM); }
    for (const k of ['wrongRoute', 'backward', 'duplicateStop'] as const) this.regressions[k] += Number(r.regressions[k]);
  }
  report() { return { eligible: this.eligible, issued: this.issued, graded: this.errors.n, ungradable: this.eligible - this.errors.n,
    reasons: this.reasons, maeM: this.errors.mean(), p95M: this.errors.percentile(.95), signedCount: this.signed,
    meanSignedM: this.signed ? this.signedTotal / this.signed : null, aheadShare: this.signed ? this.ahead / this.signed : null, regressions: this.regressions }; }
}
interface Cluster { c: number; b: number; n: number }
const REGRESSIONS = ['wrongRoute', 'backward', 'duplicateStop'] as const;
type RegressionCounts = Record<typeof REGRESSIONS[number], number>;
class PairStats {
  candidate = new Stats(); baseline = new Stats(); covered = 0; baselineIssued = 0; baselineGraded = 0;
  signed = 0; ca = 0; ba = 0;
  routes = new Map<string, Cluster>(); clusters = new Map<string, Map<string, Cluster>>();
  add(c: PositionRow, b: PositionRow) {
    this.baselineIssued += Number(b.issued); this.baselineGraded += Number(b.errorM !== null); this.covered += Number(b.issued && c.issued);
    if (c.errorM === null || b.errorM === null) return;
    this.candidate.add(c); this.baseline.add(b);
    if (c.signedErrorM !== null && b.signedErrorM !== null) {
      this.signed++; this.ca += Number(c.signedErrorM >= protocol.position.aheadBandM); this.ba += Number(b.signedErrorM >= protocol.position.aheadBandM);
    }
    const add = (old: Cluster | undefined) => ({ c: (old?.c ?? 0) + c.errorM!, b: (old?.b ?? 0) + b.errorM!, n: (old?.n ?? 0) + 1 });
    this.routes.set(c.route, add(this.routes.get(c.route)));
    const day = this.clusters.get(c.day) ?? new Map<string, Cluster>(); day.set(c.block, add(day.get(c.block))); this.clusters.set(c.day, day);
  }
  bootstrap() {
    const days = [...this.clusters.values()].map(d => [...d.values()]), t = protocol.position;
    if (!days.length) return { days: 0, blocks: 0, replicates: t.bootstrapReplicates, lower: null, upper: null };
    let seed = t.bootstrapSeed >>> 0;
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const draws = new Numbers();
    for (let i = 0; i < t.bootstrapReplicates; i++) {
      let c = 0, b = 0;
      for (let d = 0; d < days.length; d++) {
        const blocks = days[Math.floor(random() * days.length)];
        for (let k = 0; k < blocks.length; k++) { const x = blocks[Math.floor(random() * blocks.length)]; c += x.c; b += x.b; }
      }
      if (b > 0) draws.add(1 - c / b);
    }
    const tail = (1 - t.bootstrapConfidence) / 2;
    return { days: days.length, blocks: days.reduce((n, d) => n + d.length, 0), replicates: t.bootstrapReplicates, lower: draws.percentile(tail), upper: draws.percentile(1 - tail) };
  }
}
/** Report-only distribution (C-11 tables at every horizon): exact counts in
 * 0.1 m bins to 5 km plus an overflow count. Quantiles are the bin's upper
 * edge, never below the exact value and at most 0.1 m above it. The 30 s
 * promotion gate keeps its exact float64 arithmetic (PairStats). */
export class Distribution {
  static readonly BIN_M = 0.1;
  static readonly BINS = 50_000;
  private readonly bins = new Uint32Array(Distribution.BINS);
  n = 0; overflow = 0;
  add(value: number) {
    const i = Math.floor(value / Distribution.BIN_M);
    if (i >= Distribution.BINS) this.overflow++; else this.bins[Math.max(0, i)]++;
    this.n++;
  }
  quantile(q: number): number | null {
    if (!this.n) return null;
    const target = Math.max(1, Math.ceil(this.n * q));
    let seen = 0;
    for (let i = 0; i < this.bins.length; i++) if ((seen += this.bins[i]) >= target) return Math.round((i + 1) * Distribution.BIN_M * 10) / 10;
    return null;
  }
}
/** Eligible moving-tram forecasts of one comparator at one horizon. */
class MovingStats {
  eligible = 0; issued = 0; graded = 0; sum = 0; dist = new Distribution(); signed = 0; signedSum = 0; ahead = 0;
  add(r: PositionRow) {
    this.eligible++; this.issued += Number(r.issued);
    if (r.errorM === null) return;
    this.graded++; this.sum += r.errorM; this.dist.add(r.errorM);
    if (r.signedErrorM !== null) { this.signed++; this.signedSum += r.signedErrorM; this.ahead += Number(r.signedErrorM >= protocol.position.aheadBandM); }
  }
  report() {
    return { eligible: this.eligible, issued: this.issued, graded: this.graded,
      issuedShare: this.eligible ? this.issued / this.eligible : null, gradedShare: this.eligible ? this.graded / this.eligible : null,
      maeM: this.graded ? this.sum / this.graded : null, p95M: this.dist.quantile(.95),
      aheadShare: this.signed ? this.ahead / this.signed : null, meanSignedM: this.signed ? this.signedSum / this.signed : null };
  }
}
/** Paired comparison at a non-gate horizon: same pairing and coverage rules as PairStats. */
class PairSums {
  n = 0; c = 0; b = 0; cDist = new Distribution(); bDist = new Distribution();
  signed = 0; ca = 0; ba = 0; covered = 0; baselineIssued = 0; baselineGraded = 0;
  add(c: PositionRow, b: PositionRow) {
    this.baselineIssued += Number(b.issued); this.baselineGraded += Number(b.errorM !== null); this.covered += Number(b.issued && c.issued);
    if (c.errorM === null || b.errorM === null) return;
    this.n++; this.c += c.errorM; this.b += b.errorM; this.cDist.add(c.errorM); this.bDist.add(b.errorM);
    if (c.signedErrorM !== null && b.signedErrorM !== null) {
      this.signed++; this.ca += Number(c.signedErrorM >= protocol.position.aheadBandM); this.ba += Number(b.signedErrorM >= protocol.position.aheadBandM);
    }
  }
}
/** The numbers every position gate reads, against one fixed baseline. */
export interface GateDelta {
  baseline: string; exact: boolean; eligible: number; pairs: number;
  candidateMAE: number | null; baselineMAE: number | null; improvement: number | null;
  candidateP95: number | null; baselineP95: number | null; p95Ratio: number | null;
  aheadPairs: number; candidateAhead: number | null; baselineAhead: number | null; aheadDelta: number | null;
  coverage: number | null; gradedRatio: number | null; bootstrapLower: number | null; bootstrapDays: number | null;
  /** 30 s plans with a regression the baseline's plan for the same report lacks. */
  newRegressions: RegressionCounts | null;
  /** Gate names these numbers fail, with the protocol thresholds. */
  failing: string[];
}
const GATE_NAMES: ReadonlyArray<readonly [string, string]> = [['fewer-than-', 'eligible'], ['paired-mae-', 'mae'], ['clustered-bootstrap-', 'bootstrap'],
  ['p95-', 'p95'], ['ahead-share-', 'ahead'], ['baseline-coverage-', 'coverage'], ['route-mae-', 'routes'], ['new-wrongRoute-', 'wrong-route'],
  ['new-backward-', 'backward'], ['new-duplicateStop-', 'duplicate-stop']];
/** Informational horizons apply the 30 s thresholds to the same paired numbers. */
export function deltaChecks(d: Omit<GateDelta, 'failing'>): string[] {
  const t = protocol.position, failing: string[] = [];
  if (d.eligible < t.minEligible) failing.push('eligible');
  if (d.improvement === null || d.improvement < t.minRelativeMAEImprovement) failing.push('mae');
  if (d.p95Ratio === null || d.p95Ratio > t.maxP95Ratio) failing.push('p95');
  if (d.aheadDelta === null || d.aheadDelta > t.maxAheadShareIncrease) failing.push('ahead');
  if (d.coverage === null || d.coverage < t.minCoverageRatio || d.gradedRatio === null || d.gradedRatio < t.minCoverageRatio) failing.push('coverage');
  return failing;
}

export class PositionAccumulator {
  private totals = new Map<string, Stats>(); private slices = new Map<string, Stats>();
  private eligible = new Map<string, number>(); private pairs = new Map<string, PairStats>();
  private regressions = new Map<string, RegressionCounts>();
  private ranking = new Map<string, Map<string, { n: number; sum: number }>>();
  private moving = new Map<string, MovingStats>();
  private sums = new Map<string, PairSums>();
  constructor(private readonly baselines: readonly string[]) {}
  /** One identical forecast key, all available candidates, with common truth. */
  add(rows: readonly PositionRow[]) {
    if (!rows.length) return;
    if (new Set(rows.map(r => r.key)).size !== 1 || new Set(rows.map(r => r.candidate)).size !== rows.length) throw new Error('stream-pair-identity-mismatch');
    for (const r of rows) {
      const key = `${r.candidate}|${r.horizon}`, all = this.totals.get(key) ?? new Stats(); all.add(r); this.totals.set(key, all);
      const age = forecastAgeBand(r.reportAge * 1000);
      const sliceKey = `${key}|${r.route}|${r.movement}|${age}|${r.modelVersion}`, slice = this.slices.get(sliceKey) ?? new Stats(); slice.add(r); this.slices.set(sliceKey, slice);
    }
    // Plan regressions apply to all eligible issuances, even standing trams
    // and frames without later GPS. One 30s row represents the whole plan.
    const plans = rows.filter(r => r.eligible && r.horizon === 30);
    const fixed = plans.filter(r => this.baselines.includes(r.candidate));
    for (const c of plans) for (const b of fixed) if (c.candidate !== b.candidate) {
      if (!REGRESSIONS.some(k => c.regressions[k] && !b.regressions[k])) continue;
      const key = `${c.candidate}|${b.candidate}`;
      const counts = this.regressions.get(key) ?? { wrongRoute: 0, backward: 0, duplicateStop: 0 };
      for (const k of REGRESSIONS) counts[k] += Number(c.regressions[k] && !b.regressions[k]);
      this.regressions.set(key, counts);
    }
    // Gate population: eligible moving trams. Rows of one key share a horizon.
    const horizon = rows[0].horizon;
    const primary = rows.filter(r => r.eligible && r.movement === 'moving');
    for (const r of primary) {
      const key = `${r.candidate}|${horizon}`, stats = this.moving.get(key) ?? new MovingStats(); stats.add(r); this.moving.set(key, stats);
    }
    for (const c of primary) {
      const hk = `${c.candidate}|${horizon}`;
      this.eligible.set(hk, (this.eligible.get(hk) ?? 0) + 1);
      const baselineIds = this.baselines.filter(id => id !== c.candidate), baseline = primary.filter(r => baselineIds.includes(r.candidate));
      const ranking = this.ranking.get(hk) ?? new Map<string, { n: number; sum: number }>();
      if (baseline.length === baselineIds.length && baseline.every(r => r.errorM !== null)) for (const b of baseline) {
        const old = ranking.get(b.candidate) ?? { n: 0, sum: 0 }; old.n++; old.sum += b.errorM!; ranking.set(b.candidate, old);
      }
      this.ranking.set(hk, ranking);
      for (const b of baseline) {
        if (horizon === 30) {
          const key = `${c.candidate}|${b.candidate}`, pair = this.pairs.get(key) ?? new PairStats(); pair.add(c, b); this.pairs.set(key, pair);
        } else {
          const key = `${c.candidate}|${b.candidate}|${horizon}`, pair = this.sums.get(key) ?? new PairSums(); pair.add(c, b); this.sums.set(key, pair);
        }
      }
    }
  }
  positions() { return [...this.totals].map(([key, s]) => { const [candidate, horizon] = key.split('|'); return { candidate, horizon: Number(horizon), ...s.report() }; }); }
  positionSlices() { return [...this.slices].map(([key, s]) => ({ key, ...s.report() })); }
  gate(candidateId: string, phase: string) {
    const ranked = this.ranked(candidateId, 30);
    const strongest = ranked[0];
    if (!strongest) return { pass: false, reasons: ['no-common-baseline-evidence'], candidate: candidateId, baseline: null };
    const pair = this.pairs.get(`${candidateId}|${strongest.id}`)!, c = pair.candidate.report(), b = pair.baseline.report(), t = protocol.position;
    const ci = pair.bootstrap(), improvement = c.maeM !== null && b.maeM !== null && b.maeM > 0 ? 1 - c.maeM / b.maeM : null;
    const coverage = pair.baselineIssued ? pair.covered / pair.baselineIssued : null;
    const ca = pair.signed ? pair.ca / pair.signed : null, ba = pair.signed ? pair.ba / pair.signed : null;
    const routeResults = [...pair.routes].sort(([a], [b]) => a.localeCompare(b)).map(([route, r]) => ({ route, pairs: r.n, adequatelySampled: r.n >= t.routeMinPairs,
      candidateMAE: r.c / r.n, baselineMAE: r.b / r.n, pass: r.n < t.routeMinPairs || r.c <= r.b * t.maxRouteMAERatio }));
    const reasons: string[] = [];
    if (phase !== 'holdout') reasons.push('not-holdout');
    if ((this.eligible.get(`${candidateId}|30`) ?? 0) < t.minEligible) reasons.push('fewer-than-10000-eligible-moving-tram-30s-forecasts');
    if (improvement === null || c.maeM! > b.maeM! * (1 - t.minRelativeMAEImprovement)) reasons.push('paired-mae-improvement-below-10-percent');
    if (ci.days < t.minBootstrapDays || ci.lower === null || ci.lower <= 0) reasons.push('clustered-bootstrap-does-not-support-improvement');
    if (c.p95M === null || b.p95M === null || c.p95M > b.p95M * t.maxP95Ratio) reasons.push('p95-more-than-5-percent-worse');
    if (ca === null || ba === null || ca > ba + t.maxAheadShareIncrease) reasons.push('ahead-share-more-than-0.5-percentage-points-worse-or-unmeasured');
    if (coverage === null || coverage < t.minCoverageRatio || c.graded < pair.baselineGraded * t.minCoverageRatio) reasons.push('baseline-coverage-below-95-percent');
    if (routeResults.some(r => !r.pass)) reasons.push('route-mae-more-than-10-percent-worse');
    const regressions = this.regressions.get(`${candidateId}|${strongest.id}`);
    for (const k of REGRESSIONS) if (regressions?.[k]) reasons.push('new-' + k + '-regression');
    return { pass: !reasons.length, reasons, candidate: candidateId, baseline: strongest.id, baselineRanking: ranked,
      eligible: this.eligible.get(`${candidateId}|30`) ?? 0, pairs: c.graded, candidateMetrics: c, baselineMetrics: b, improvement,
      bootstrap: ci, coverage, ahead: { pairs: pair.signed, candidate: ca, baseline: ba }, routes: routeResults };
  }
  /** Fixed baselines on the forecasts where all of them were graded, best first. */
  private ranked(candidateId: string, horizon: number) {
    return [...(this.ranking.get(`${candidateId}|${horizon}`) ?? [])].map(([id, x]) => ({ id, maeM: x.sum / x.n }))
      .sort((a, b) => a.maeM - b.maeM || a.id.localeCompare(b.id));
  }
  /** Paired deltas against the strongest fixed baseline at one horizon. At
   * 30 s they are the gate's own exact numbers; elsewhere the same pairing
   * with p95 to 0.1 m. A reader sees at once which gate binds. */
  delta(candidateId: string, horizon: number, phase: string): GateDelta | null {
    const ranked = this.ranked(candidateId, horizon), strongest = ranked[0];
    if (!strongest) return null;
    const eligible = this.eligible.get(`${candidateId}|${horizon}`) ?? 0;
    let d: Omit<GateDelta, 'failing'>;
    if (horizon === 30) {
      const g = this.gate(candidateId, phase);
      if (!g.candidateMetrics || !g.baselineMetrics || !g.ahead || !g.bootstrap) return null;
      // The binding gates are the gate's own verdict, never a recomputation.
      const failing = g.reasons.flatMap(reason => reason === 'not-holdout' ? [] : [GATE_NAMES.find(([prefix]) => reason.startsWith(prefix))?.[1] ?? reason]);
      const c = g.candidateMetrics, b = g.baselineMetrics, pair = this.pairs.get(`${candidateId}|${strongest.id}`)!;
      d = { baseline: strongest.id, exact: true, eligible, pairs: c.graded, candidateMAE: c.maeM, baselineMAE: b.maeM, improvement: g.improvement ?? null,
        candidateP95: c.p95M, baselineP95: b.p95M, p95Ratio: c.p95M !== null && b.p95M ? c.p95M / b.p95M : null,
        aheadPairs: g.ahead.pairs, candidateAhead: g.ahead.candidate, baselineAhead: g.ahead.baseline,
        aheadDelta: g.ahead.candidate !== null && g.ahead.baseline !== null ? g.ahead.candidate - g.ahead.baseline : null,
        coverage: g.coverage ?? null, gradedRatio: pair.baselineGraded ? c.graded / pair.baselineGraded : null, bootstrapLower: g.bootstrap.lower,
        bootstrapDays: g.bootstrap.days, newRegressions: this.regressions.get(`${candidateId}|${strongest.id}`) ?? { wrongRoute: 0, backward: 0, duplicateStop: 0 } };
      return { ...d, failing };
    } else {
      const p = this.sums.get(`${candidateId}|${strongest.id}|${horizon}`);
      if (!p) return null;
      const cm = p.n ? p.c / p.n : null, bm = p.n ? p.b / p.n : null, cp = p.cDist.quantile(.95), bp = p.bDist.quantile(.95);
      const ca = p.signed ? p.ca / p.signed : null, ba = p.signed ? p.ba / p.signed : null;
      d = { baseline: strongest.id, exact: false, eligible, pairs: p.n, candidateMAE: cm, baselineMAE: bm,
        improvement: cm !== null && bm ? 1 - cm / bm : null, candidateP95: cp, baselineP95: bp, p95Ratio: cp !== null && bp ? cp / bp : null,
        aheadPairs: p.signed, candidateAhead: ca, baselineAhead: ba, aheadDelta: ca !== null && ba !== null ? ca - ba : null,
        coverage: p.baselineIssued ? p.covered / p.baselineIssued : null, gradedRatio: p.baselineGraded ? p.n / p.baselineGraded : null, bootstrapLower: null,
        bootstrapDays: null, newRegressions: null };
    }
    return { ...d, failing: deltaChecks(d) };
  }
  /** C-11: every comparator on eligible moving trams at one horizon, with its
   * strongest fixed baseline and the paired gate deltas against it. */
  horizonReport(horizon: number, comparators: readonly { id: string; role: string }[], phase: string) {
    return comparators.map(({ id, role }) => ({ candidate: id, role, metrics: this.moving.get(`${id}|${horizon}`)?.report() ?? null,
      baselineRanking: this.ranked(id, horizon), delta: this.delta(id, horizon, phase) }));
  }
}
