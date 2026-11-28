import { gatePassengerWaitSummary, poolPassengerWait } from '../../shared/passenger-wait';
import { HOUR_MS, historyCellKey, mergeHistoryCells, type DurationCell, type HistoryCell } from '../../shared/motion/transit-history';
import type { CollectedBounds, ReportCompleteness, TransitDurationReason, TransitProvenance, TransitReportEnvelope, TransitReportQuery,
  TransitWaitRowReason, ValueBounds } from '../../shared/statistika-v2';
import { publicHistoryQuery, validateHistoryQuery } from './transit-history-store';
import { finishTransitRows, type DraftRow } from './transit-order';

export interface TransitNames {
  platform(id: string): string;
  crossing(id: string): string;
  approach(id: string): string;
}
export function provenanceOf(cell: HistoryCell): TransitProvenance {
  return { measurementVersion: cell.measurementVersion, learningVersion: cell.learningVersion,
    catalogueVersion: cell.catalogueVersion, releaseIds: cell.releaseIds, compatibilityKey: cell.compatibilityKey };
}
export function quantileBounds(cell: Pick<DurationCell, 'samples' | 'histogram'>, q: number): ValueBounds {
  const target = Math.ceil(cell.samples * q);
  if (!target) return { lowerSec: null, upperSec: null };
  const at = (counts: readonly number[]) => {
    let seen = 0;
    for (let i = 0; i < counts.length; i++) if ((seen += counts[i]) >= target) return cell.histogram.boundariesSec[i];
    return null;
  };
  return { lowerSec: at(cell.histogram.lowerCounts), upperSec: at(cell.histogram.upperCounts) };
}
export function buildTransitReport(cells: readonly HistoryCell[], query: TransitReportQuery, nowMs: number,
  collected: CollectedBounds, names: TransitNames): TransitReportEnvelope {
  validateHistoryQuery(query);
  const expectedBuckets = query.windows.reduce((n, w) => n + (w.toMs - w.fromMs) / HOUR_MS, 0);
  const completeness = (group: readonly HistoryCell[]): ReportCompleteness => {
    const known = new Set(group.flatMap(c => c.availableBuckets ?? (c.kind === 'passenger-wait'
      ? c.summary.whole.freshJoinedMs >= c.summary.whole.exposureMs ? [c.bucketStartMs] : []
      : c.coverage && c.coverage.freshJoinedMs >= c.coverage.exposureMs ? [c.bucketStartMs] : [])));
    const observed = new Set(group.flatMap(c => c.observedBuckets ?? [c.bucketStartMs]));
    const provisional = [...observed].filter(start => start + HOUR_MS > nowMs).length;
    const available = [...known].filter(start => start + HOUR_MS <= nowMs).length;
    return { expectedBuckets, availableBuckets: available, provisionalBuckets: provisional,
      unknownBuckets: expectedBuckets - available - provisional, truncated: false };
  };
  const groups = new Map<string, HistoryCell[]>();
  for (const cell of cells) {
    const key = historyCellKey(cell);
    const group = groups.get(key) ?? [];
    group.push(cell);
    groups.set(key, group);
  }
  const rows: DraftRow[] = [];
  for (const [, group] of [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    // Waiting masks grow as hours are pooled. A single pool pass avoids
    // repeatedly validating/copying the accumulated masks for each hour.
    const first = group[0];
    const merged = first.kind === 'passenger-wait' ? (() => {
      if (group.length === 1) return first;
      const result = poolPassengerWait(group.map((c) => {
        if (c.kind !== 'passenger-wait') throw new TypeError('transit history: incompatible cells');
        return c.summary;
      }));
      if (!result.ok) throw new TypeError(`transit history: ${result.reason}`);
      return { ...first, bucketEndMs: Math.max(...group.map((c) => c.bucketEndMs)),
        persistedThroughMs: Math.max(...group.map((c) => c.persistedThroughMs)),
        releaseIds: [...result.summary.releaseIds], summary: result.summary };
    })() : group.reduce(mergeHistoryCells);
    const complete = completeness(group);
    const base = {
      mode: merged.mode, routeId: merged.routeId, direction: merged.direction, provenance: provenanceOf(merged),
      collected: { fromMs: merged.bucketStartMs, toMs: merged.bucketEndMs, persistedThroughMs: merged.persistedThroughMs },
      completeness: complete, provisional: complete.provisionalBuckets > 0,
    };
    const common: ('missing-hourly-evidence' | 'provisional-hourly-evidence')[] = [];
    if (complete.unknownBuckets) common.push('missing-hourly-evidence');
    if (complete.provisionalBuckets) common.push('provisional-hourly-evidence');
    if (merged.kind === 'passenger-wait') {
      const s = merged.summary;
      const publication = gatePassengerWaitSummary(s);
      const missing = complete.unknownBuckets > 0 || complete.provisionalBuckets > 0;
      rows.push({ ...base, kind: 'passenger-wait', status: !missing && publication.status !== 'insufficient' ? 'ready' : 'collecting',
        reasons: [...common, ...publication.reasons] satisfies TransitWaitRowReason[], platformId: s.scope.platformId, name: names.platform(s.scope.platformId), proxy: s.scope.proxy,
        summary: s, publication: missing ? { ...publication, status: 'insufficient' } : publication, coverage: {
          exposureMs: s.whole.exposureMs, freshMs: null, joinedMs: null, freshJoinedMs: s.whole.freshJoinedMs,
          supportedMs: s.supported.exposureMs, unknownMs: s.whole.unknownMs, unboundedMs: s.whole.unboundedMs,
        } });
    } else {
      const p50 = quantileBounds(merged, 0.5);
      const reasons: TransitDurationReason[] = [...common];
      const enough = merged.qualifiedSamples >= 30 && merged.serviceDates.length >= 3;
      if (!enough) reasons.push('insufficient-qualified-episodes');
      if (merged.classification !== 'ordinary-dwell' && merged.classification !== 'crossing-wait') reasons.push(merged.classification);
      rows.push({ ...base, kind: merged.kind, status: enough ? 'ready' : 'collecting', reasons, coverage: merged.coverage ? {
          ...merged.coverage, supportedMs: merged.coverage.freshJoinedMs,
          unknownMs: merged.coverage.exposureMs - merged.coverage.freshJoinedMs,
          unboundedMs: merged.coverage.exposureMs - merged.coverage.freshJoinedMs,
        } : null,
        entityId: merged.entityId, name: merged.kind === 'stop-dwell' ? names.platform(merged.entityId) : names.crossing(merged.entityId),
        approachId: merged.approachId, approachName: merged.approachId === null ? null : names.approach(merged.approachId),
        terminalRole: merged.terminalRole, samples: merged.samples, counts: merged.counts,
        lowerDurationSumSec: merged.lowerDurationSumSec, finiteUpperDurationSumSec: merged.finiteUpperDurationSumSec,
        histogram: merged.histogram, mean: { lowerSec: merged.lowerDurationSumSec / merged.samples,
          upperSec: merged.histogram.unbounded ? null : merged.finiteUpperDurationSumSec / merged.samples },
        p50, p90: quantileBounds(merged, 0.9), publication: {
          ...p50, status: !enough ? 'insufficient' : p50.lowerSec === p50.upperSec ? 'point' : 'range',
          reasons, qualifiedSamples: merged.qualifiedSamples, serviceDates: merged.serviceDates,
          // The published value is the median's outer bounds at histogram boundaries (quantileBounds).
          statistic: 'median', bounds: 'histogram-outer',
        } });
    }
  }
  const overall = completeness(cells);
  return {
    version: 2, status: rows.some((r) => r.status === 'ready') ? 'ready' : 'collecting',
    reasons: rows.length ? overall.unknownBuckets ? ['missing-hourly-evidence'] : [] : ['no-collected-evidence'],
    generatedAtMs: nowMs, requested: publicHistoryQuery(query), activeProvenance: null,
    collected, completeness: overall, rows: finishTransitRows(rows),
  };
}
