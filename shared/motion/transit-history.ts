// Persistable measurement cells: explicitly projected public dimensions only.
import {
  poolPassengerWait,
  summarizePassengerWait,
  type PassengerWaitSummary,
  type WaitPartitionInput,
} from '../passenger-wait';
import { TRANSIT_DURATION_BOUNDARIES_SEC, type DurationHistogram, type TerminalRole } from '../statistika-v2';
import type { EpisodeCounts, TransitDirection, TransitEpisode, TransitMode } from '../transit-observations';
import { EPISODE_METHOD, classifyEpisode, type EpisodeClass } from './episodes';

export const TRANSIT_HISTORY_VERSION = 1;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export interface HistoryBase {
  version: 1;
  bucketStartMs: number;
  bucketEndMs: number;
  persistedThroughMs: number;
  mode: TransitMode;
  routeId: string;
  direction: TransitDirection;
  measurementVersion: string;
  learningVersion: string;
  catalogueVersion: string;
  compatibilityKey: string;
  releaseIds: string[];
  /** Private read compaction: exact UTC hours represented, including DST folds. */
  observedBuckets?: number[];
  availableBuckets?: number[];
  coverage?: { exposureMs: number; freshMs: number; joinedMs: number; freshJoinedMs: number };
}
export interface DurationCell extends HistoryBase {
  kind: 'stop-dwell' | 'crossing-wait';
  entityId: string;
  approachId: string | null;
  terminalRole: TerminalRole | null;
  classification: EpisodeClass;
  samples: number;
  qualifiedSamples: number;
  serviceDates: string[];
  counts: EpisodeCounts;
  lowerDurationSumSec: number;
  finiteUpperDurationSumSec: number;
  histogram: DurationHistogram;
}
export interface WaitCell extends HistoryBase {
  kind: 'passenger-wait';
  summary: PassengerWaitSummary;
}
export type HistoryCell = DurationCell | WaitCell;
export interface HistoryVersions {
  learningVersion: string;
  catalogueVersion: string;
  /** Supplied by the runtime release adapter. Null must not become a made-up ID. */
  releaseId?: string | null;
}

export function historyCellKey(cell: HistoryCell): string {
  const dimensions =
    cell.kind === 'passenger-wait'
      ? [cell.summary.scope.platformId, cell.summary.scope.proxy]
      : [cell.entityId, cell.approachId, cell.terminalRole, cell.classification];
  return JSON.stringify([
    cell.kind,
    cell.mode,
    cell.routeId,
    cell.direction,
    ...dimensions,
    cell.measurementVersion,
    cell.compatibilityKey,
  ]);
}
export function durationCell(
  e: TransitEpisode,
  versions: HistoryVersions,
  classification = classifyEpisode(e),
): DurationCell | null {
  if (
    e.mode === null ||
    e.direction === null ||
    e.epoch.compatibilityKey === null ||
    (e.kind === 'stop' && e.revenue === false)
  )
    return null;
  const duration = e.kind === 'stop' ? e.dwell : e.wait;
  const boundariesSec = [...TRANSIT_DURATION_BOUNDARIES_SEC];
  const lowerCounts = boundariesSec.map(() => 0);
  const upperCounts = boundariesSec.map(() => 0);
  let lowerBin = 0;
  for (let i = 0; i < boundariesSec.length; i++) if (boundariesSec[i] <= duration.lowerSec) lowerBin = i;
  lowerCounts[lowerBin]++;
  const upperBin = duration.upperSec === null ? -1 : boundariesSec.findIndex((b) => b >= duration.upperSec!);
  if (upperBin >= 0) upperCounts[upperBin]++;
  const start = Math.floor(e.evidenceThroughMs / HOUR_MS) * HOUR_MS;
  const counts = { complete: 0, ambiguous: 0, censored: 0 };
  counts[e.status]++;
  return {
    version: 1,
    bucketStartMs: start,
    bucketEndMs: start + HOUR_MS,
    persistedThroughMs: e.evidenceThroughMs,
    mode: e.mode,
    routeId: e.routeId,
    direction: e.direction,
    measurementVersion: EPISODE_METHOD,
    learningVersion: versions.learningVersion,
    catalogueVersion: versions.catalogueVersion,
    compatibilityKey: e.epoch.compatibilityKey,
    releaseIds: versions.releaseId === null ? [] : [versions.releaseId ?? e.epoch.releaseId],
    kind: e.kind === 'stop' ? 'stop-dwell' : 'crossing-wait',
    entityId: e.kind === 'stop' ? e.platformId : e.canonicalCrossingId,
    approachId: e.kind === 'crossing' ? e.approachId : null,
    terminalRole: e.kind === 'stop' ? e.terminal : null,
    classification,
    samples: 1,
    qualifiedSamples:
      e.serviceMatched &&
      e.serviceDate !== null &&
      e.observations >= 2 &&
      e.maxObservationGapMs <= 60_000 &&
      duration.upperSec !== null
        ? 1
        : 0,
    serviceDates: e.serviceDate === null ? [] : [e.serviceDate],
    counts,
    lowerDurationSumSec: duration.lowerSec,
    finiteUpperDurationSumSec: duration.upperSec ?? 0,
    histogram: {
      boundariesSec,
      lowerCounts,
      upperCounts,
      upperOverflow: duration.upperSec !== null && upperBin < 0 ? 1 : 0,
      unbounded: duration.upperSec === null ? 1 : 0,
    },
  };
}
export function passengerWaitCell(
  input: WaitPartitionInput,
  versions: HistoryVersions,
  persistedThroughMs: number,
): WaitCell {
  if (input.query.fromMs % HOUR_MS || input.query.toMs !== input.query.fromMs + HOUR_MS)
    throw new TypeError('transit history: whole hour required');
  const summary = summarizePassengerWait(input);
  return {
    version: 1,
    bucketStartMs: input.query.fromMs,
    bucketEndMs: input.query.toMs,
    persistedThroughMs,
    mode: summary.scope.mode,
    routeId: summary.scope.routeId,
    direction: summary.scope.direction,
    measurementVersion: summary.methodVersion,
    learningVersion: versions.learningVersion,
    catalogueVersion: versions.catalogueVersion,
    compatibilityKey: summary.compatibilityKey,
    releaseIds: versions.releaseId === null ? [] : [...summary.releaseIds],
    kind: 'passenger-wait',
    summary: versions.releaseId === null ? { ...summary, releaseIds: [] } : summary,
  };
}
export function mergeDurationHistograms(a: DurationHistogram, b: DurationHistogram): DurationHistogram {
  return {
    boundariesSec: a.boundariesSec,
    lowerCounts: a.lowerCounts.map((n, i) => n + b.lowerCounts[i]),
    upperCounts: a.upperCounts.map((n, i) => n + b.upperCounts[i]),
    upperOverflow: a.upperOverflow + b.upperOverflow,
    unbounded: a.unbounded + b.unbounded,
  };
}

export function mergeHistoryCells(a: HistoryCell, b: HistoryCell): HistoryCell {
  if (historyCellKey(a) !== historyCellKey(b)) throw new TypeError('transit history: incompatible cells');
  const base = {
    ...a,
    observedBuckets: [
      ...new Set([...(a.observedBuckets ?? [a.bucketStartMs]), ...(b.observedBuckets ?? [b.bucketStartMs])]),
    ],
    availableBuckets: [...new Set([...(a.availableBuckets ?? []), ...(b.availableBuckets ?? [])])],
    bucketStartMs: Math.min(a.bucketStartMs, b.bucketStartMs),
    bucketEndMs: Math.max(a.bucketEndMs, b.bucketEndMs),
    persistedThroughMs: Math.max(a.persistedThroughMs, b.persistedThroughMs),
    releaseIds: [...new Set([...a.releaseIds, ...b.releaseIds])].sort(),
    ...(a.coverage && b.coverage
      ? {
          coverage: {
            exposureMs: a.coverage.exposureMs + b.coverage.exposureMs,
            freshMs: a.coverage.freshMs + b.coverage.freshMs,
            joinedMs: a.coverage.joinedMs + b.coverage.joinedMs,
            freshJoinedMs: a.coverage.freshJoinedMs + b.coverage.freshJoinedMs,
          },
        }
      : {}),
  };
  if (a.kind === 'passenger-wait' && b.kind === 'passenger-wait') {
    const pooled = poolPassengerWait([a.summary, b.summary]);
    if (!pooled.ok) throw new TypeError(`transit history: ${pooled.reason}`);
    return { ...base, kind: 'passenger-wait', summary: pooled.summary } as WaitCell;
  }
  if (a.kind === 'passenger-wait' || b.kind === 'passenger-wait')
    throw new TypeError('transit history: incompatible kind');
  return {
    ...base,
    kind: a.kind,
    samples: a.samples + b.samples,
    qualifiedSamples: a.qualifiedSamples + b.qualifiedSamples,
    counts: {
      complete: a.counts.complete + b.counts.complete,
      ambiguous: a.counts.ambiguous + b.counts.ambiguous,
      censored: a.counts.censored + b.counts.censored,
    },
    serviceDates: [...new Set([...a.serviceDates, ...b.serviceDates])].sort(),
    lowerDurationSumSec: a.lowerDurationSumSec + b.lowerDurationSumSec,
    finiteUpperDurationSumSec: a.finiteUpperDurationSumSec + b.finiteUpperDurationSumSec,
    histogram: mergeDurationHistograms(a.histogram, b.histogram),
  } as DurationCell;
}
