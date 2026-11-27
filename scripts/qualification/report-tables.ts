// Markdown for the calibration report's comparison and cohort tables (C-11,
// C-3). Pure formatting of numbers the accumulators computed.
import type { GateDelta } from './accumulator';
import type { CohortRow } from './cohort';
import protocol from './protocol.json';

export interface HorizonRow {
  candidate: string; role: string;
  metrics: { eligible: number; issuedShare: number | null; gradedShare: number | null; maeM: number | null; p95M: number | null; aheadShare: number | null } | null;
  delta: GateDelta | null;
}
const t = protocol.position;
const num = (x: number | null | undefined, digits = 1) => x === null || x === undefined || !Number.isFinite(x) ? 'unknown' : x.toFixed(digits);
const pct = (x: number | null | undefined, digits = 1) => x === null || x === undefined || !Number.isFinite(x) ? 'unknown' : `${(100 * x).toFixed(digits)} %`;
const signedPp = (x: number | null | undefined) => x === null || x === undefined ? 'unknown' : `${x >= 0 ? '+' : ''}${(100 * x).toFixed(2)}`;
const mark = (failing: readonly string[], gate: string) => failing.includes(gate) ? ' FAIL' : '';

/** The fixed baseline the corrected candidates are measured against. */
export function strongestBaseline(rows: readonly HorizonRow[]): string | null {
  return rows.find(r => r.role === 'candidate')?.delta?.baseline ?? null;
}

export function horizonTable(horizon: number, rows: readonly HorizonRow[]): string[] {
  const strongest = strongestBaseline(rows);
  const gate = horizon === 30;
  return [
    `### ${horizon} s${gate ? ' (promotion gate horizon)' : ' (informational; gates apply at 30 s)'}`, '',
    `Eligible moving-tram forecasts. Paired deltas against each comparator's strongest fixed baseline${gate ? '; exact gate arithmetic' : '; p95 to 0.1 m'}. ` +
      `Thresholds: MAE gain >= ${100 * t.minRelativeMAEImprovement} %, p95 ratio <= ${t.maxP95Ratio}, ahead delta <= +${100 * t.maxAheadShareIncrease} pp, coverage >= ${100 * t.minCoverageRatio} %.`, '',
    '| Comparator | Role | Eligible | Issued | Graded | MAE m | p95 m | Ahead >= 50 m | Baseline | Pairs | MAE gain | p95 ratio | Ahead delta pp | Coverage | Failing |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |',
    ...rows.map(r => {
      const m = r.metrics, d = r.delta, failing = d?.failing ?? [];
      const role = r.candidate === strongest ? `${r.role}, strongest` : r.role;
      return `| ${r.candidate} | ${role} | ${m?.eligible ?? 0} | ${pct(m?.issuedShare)} | ${pct(m?.gradedShare)} | ${num(m?.maeM)} | ${num(m?.p95M)} | ${pct(m?.aheadShare, 2)} | ` +
        `${d?.baseline ?? 'none'} | ${d?.pairs ?? 0} | ${pct(d?.improvement)}${mark(failing, 'mae')} | ${num(d?.p95Ratio, 3)}${mark(failing, 'p95')} | ` +
        `${signedPp(d?.aheadDelta)}${mark(failing, 'ahead')} | ${pct(d?.coverage)}${mark(failing, 'coverage')} | ${failing.length ? failing.join(', ') : 'none'} |`;
    }), ''];
}

const REGRESSION_OF: Record<string, 'wrongRoute' | 'backward' | 'duplicateStop'> = { 'wrong-route': 'wrongRoute', backward: 'backward', 'duplicate-stop': 'duplicateStop' };
/** One line per promotable candidate: the gates its 30 s numbers fail, with distances. */
export function bindingLines(rows: readonly HorizonRow[]): string[] {
  return rows.filter(r => r.role === 'candidate' || r.role === 'reported').map(r => {
    const d = r.delta;
    if (!d) return `- ${r.candidate}: no common baseline evidence.`;
    const parts = d.failing.map(g => g === 'mae' ? `MAE gain ${pct(d.improvement)} (needs >= ${100 * t.minRelativeMAEImprovement} %)`
      : g === 'p95' ? `p95 ratio ${num(d.p95Ratio, 3)} (needs <= ${t.maxP95Ratio})`
      : g === 'ahead' ? `ahead share ${signedPp(d.aheadDelta)} pp (needs <= +${100 * t.maxAheadShareIncrease})`
      : g === 'coverage' ? `coverage ${pct(d.coverage)}, graded ${pct(d.gradedRatio)} (needs >= ${100 * t.minCoverageRatio} %)`
      : g === 'eligible' ? `${d.eligible} eligible (needs >= ${t.minEligible})`
      : g === 'bootstrap' ? `bootstrap over ${d.bootstrapDays ?? 0} service day(s), lower bound ${pct(d.bootstrapLower)} (needs > 0 over >= ${t.minBootstrapDays} days)`
      : g === 'routes' ? 'an adequately sampled route more than 10 % worse'
      : REGRESSION_OF[g] ? `${d.newRegressions?.[REGRESSION_OF[g]] ?? 'some'} new ${g} plans` : g);
    return `- ${r.candidate}${r.role === 'reported' ? ' (reported only, never promoted)' : ''} vs ${d.baseline}: ${parts.length ? parts.join('; ') : 'passes every measured gate'}.`;
  });
}

const REASON_LABELS: Record<string, string> = {
  'endpoint-missing': 'endpoint not witnessed', 'observation-gap-wide': 'gap > 60 s', 'bracket-wide': 'bracket > 60 s',
  'bracket-over-eta-rule': `bracket ${protocol.arrival.maxPassageBracketSeconds + 1}-60 s`, 'insufficient-witnesses': 'too few reports',
  'endpoint-insufficient-witnesses': 'too few reports', 'service-unmatched': 'service unmatched', 'occurrence-unknown': 'occurrence unknown',
  'no-expected-occurrence': 'no expected occurrence', 'ambiguous-occurrence': 'ambiguous occurrence',
};
export function cohortTable(title: string, rows: readonly CohortRow[]): string[] {
  return [`### ${title}`, '',
    `| Selection | Proxy | Visits | Qualified | ETA truth (bracket <= ${protocol.arrival.maxPassageBracketSeconds} s) | What removes the rest (share of visits) |`,
    '| --- | --- | ---: | ---: | ---: | --- |',
    ...rows.map(r => {
      const s = r.selection, share = (n: number) => r.visits ? ` (${(100 * n / r.visits).toFixed(1)} %)` : '';
      const proxies = Object.entries(r.proxies).sort((a, b) => b[1] - a[1]);
      const proxy = !proxies.length ? 'unknown' : proxies.length === 1 ? proxies[0][0]
        : proxies.map(([k, n]) => `${k} ${(100 * n / r.visits).toFixed(0)} %`).join(', ');
      const removed = Object.entries(r.removed).sort((a, b) => b[1] - a[1]).slice(0, 3)
        .map(([k, n]) => `${REASON_LABELS[k] ?? k} ${(100 * n / r.visits).toFixed(1)} %`).join(', ');
      return `| ${s.place ? s.place + ' ' : ''}${s.platformId}, ${s.routeId}${s.headsign ? ' to ' + s.headsign : ''} | ${proxy} | ${r.visits} | ` +
        `${r.qualified}${share(r.qualified)} | ${r.etaTruth}${share(r.etaTruth)} | ${removed || '—'} |`;
    }), ''];
}
