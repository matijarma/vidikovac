// TwinDO: the one observer of ZET's realtime feed and the one place the
// motion engine runs. A singleton that wakes on its own alarm every 10 s in
// step with the feed's republish (or every ZET_POLL_INTERVAL_MS, the free-plan
// valve of spikes S1 and S2: worker/twin/poll.ts pollIntervalMs), fetches the frame once with a conditional
// GET, hands it to the engine's tick (worker/twin/tick.ts: match, speed,
// plan, laws, hindsight), measures its own forecasts, extracts episodes for
// /statistika, and publishes one payload the feed pipeline serves from its
// per-colo cache (worker/feed/modules/zet-rt.ts asks `publish()`). Owner
// decision D1: the engine lives here, on the server, so every viewer sees one
// world and the first frame of a fresh page already moves.
//
// Storage on the free plan (rework L5): the twin works in memory. An ordinary
// tick writes nothing but its alarm:
// - every 2 minutes one R2 object of the period's recordings
//   (worker/twin/recording-batch.ts) and one checkpoint of everything held in
//   memory (worker/twin/checkpoint.ts), from which a fresh object resumes;
// - every 15 minutes one history delivery (worker/twin/delivery.ts);
// - every hour one counter batch to MetricsDO (worker/twin/hour-counters.ts),
//   the learned partitions the hour touched (worker/twin/learned-store.ts) and
//   the forecast rollups that moved (worker/twin/forecast-store.ts), with a
//   flush mark in `meta` in the same transaction: a checkpoint written before
//   that flush must not bring the same hour back (see `adoptCheckpoint`).
//
// Alarm discipline (the reviewer's A6): alarms are at-least-once and may run
// late, and the object may be evicted between two of them. So `alarm()` arms
// the next alarm before it does anything (once; only a backoff deadline
// earlier than that re-arms), never throws, keys a tick by the feed's header
// time (a repeat is "no new evidence", but still a re-plan), refuses to fetch
// twice within the floor, and rebuilds its memory from the checkpoint on a
// cold start. When the free plan's daily write limit is spent, arming fails:
// the twin keeps what it has, publishes it marked stale instead of ageing it
// into an empty map, and the cron watchdog (`ensureRunning`) arms it again
// once writes work after 00:00 UTC.

import { modelFacts, type ModelFacts } from '../../shared/stats/model-facts';
import { DurableObject } from 'cloudflare:workers';
import type { OrderReport } from '../../shared/motion/order';
import { emptyPlanCountsByKind, FUTURE_TOLERANCE_S, PLAN_EVENTS, type PlanCountsByKind } from '../../shared/motion/plan';
import type { ExpectIndex } from '../../shared/motion/expect';
import type { GraphNetwork } from '../../shared/motion/network';
import type { TripIndex } from '../../shared/motion/trips';
import type { Env } from '../env';
import { producersEnabled } from '../launch-state';
import { acquisitionSource, readDirectFrame, storedAcquisitionEnabled, type AcquisitionSource, type ProductionAcquisitionSource } from '../twin/acquisition-source';
import type { ServerEvent, TwinTickDim } from '../../shared/metric-events';
import type { FeedPayload } from '../feed/payload';
import { type ZetRoutes } from '../feed/modules/zet-routes';
import { describeError, logError, logInfo } from '../log';
import { isStorageLimit, STORAGE_RETRY_MS } from '../storage-limit';
import { metricsStub } from '../metrics';
import { createEngine, type Engine } from '../twin/engine';
import { shapeLive } from '../stats/public';
import type { LiveTables } from '../../shared/statistika';
import { zagrebBands } from '../../shared/motion/times';
import { decodeFeed } from '../twin/feed-decode';
import { BUCKETS, horizonKey, type HindsightCounts, type HindsightSignCounts, HORIZONS_S, SIGN_BUCKETS } from '../../shared/motion/hindsight';
import { emptyAggregates, emptyHistogram, histogramMedian, isEmptyAggregates, mergeAggregates, mergeHistograms, parseHistogram, parseKey, recordEvidence, type LearnedAggregates } from '../../shared/motion/learn';
import { pushDwellRecent, trimDwellRecent, type DwellOverride, type DwellRecent, type DwellRow } from '../../shared/motion/dwell';
import type { JunctionRow } from '../../shared/motion/junction';
import { INDEX_RECHECK_MS, deserializeState, ensureSchema, learnedGraphHash, metaGet, metaSet, serializeState } from '../twin/persist';
import { dropGraphPartitions, loadLearnedPartitions, touchedPartitions, writePartitions, allPartitions } from '../twin/learned-store';
import { buildPayload, type TripJoin } from '../twin/publish';
import { legacyFrameKey, processingFile, receiptFile, type AcquisitionReceipt } from '../twin/record';
import { RECORDING_PUT_TIMEOUT_MS, RecordingBatch } from '../twin/recording-batch';
import { UpstreamError, makeFetchContext, parseRetryAfter } from '../feed/http';
import { moduleSpec } from '../feed/registry';
import type { ModuleSnapshot } from '../feed/schema';
import { beginPoll, nextCollectorWakeAt, phaseAlignUp, pollDue, pollFailed, pollIntervalMs, pollPhaseMs, pollSucceeded } from '../twin/poll';
import { collectorHealth, emptyCollectorState, parseCollectorState, type CollectorState, type ProcessingOutcome } from '../twin/collector-state';
import type { CollectorHealth } from '../../shared/collector-health';
import { FEED_VERSION } from '../../app/src/motion/network-meta';
import { twinExpectSource, twinIndexSource, twinNetworkSource, twinOverridesSource, twinUpstream, twinRoutes, twinTransitRelease } from '../twin/seams';
import { twinTransitIdentity, vehicleReleaseId, type TwinTransitIdentity } from '../twin/transit-identity';
import type { TransitReleaseState } from '../city/transit-release';
import { emptyState, type TwinState } from '../twin/state';
import { runTick } from '../twin/tick';
import { ForecastStore } from '../twin/forecast-store';
import type { ForecastAccuracy, ForecastMode } from '../../shared/forecast-measurement';
import { transitReleaseId } from '../twin/transit-release';
import { wireProductionObservations } from '../twin/transit-production';
import { randomSalt, TransitHistoryStore, type ObservationSalts, type ObservationSnapshot } from '../twin/transit-history-store';
import { historyStub } from './history-do';
import type { HistoryDelivery, HistoryDeliveryAck } from '../twin/history-delivery';
import { HourCounters, type HourCounterRow } from '../twin/hour-counters';
import { CHECKPOINT_MAX_AGE_MS, CHECKPOINT_MS, CHECKPOINT_OVERSIZE_GZ_BYTES, checkpointCopyKey, readCheckpointAtAnyAge, writeCheckpoint, type CheckpointWrite, type TwinCheckpoint } from '../twin/checkpoint';
import { importLearnedBlob, type LearnedImportResult } from '../twin/learned-import';
import { TWIN_DO_NAME } from '../twin/twin-name';
import { newTrack, pushFix } from '../../shared/motion/track';

export { TWIN_DO_NAME };

/** Above this share of tracked vehicles whose trip the index does not know,
 *  the static feed has moved on (ZET published a new timetable and the
 *  built index is behind): the tick reports `stale_index` so /stats shows
 *  it. Half, because a handful of unknown trips (an unscheduled extra, a
 *  depot move with a placeholder id) is normal on any day. */
export const STALE_INDEX_SHARE = 0.5;

/** The outcomes a tick reports: ok, unchanged, error, stale_index, and the
 *  two headers that are not a new frame (`regressed`: older than the last
 *  one; `future`: more than FUTURE_TOLERANCE_S ahead of the clock). The
 *  other dim the twin writes under `twin_tick`, `overrides_unreadable`, is a
 *  fault of the object and not of a tick, so it is not one of these; all
 *  live in shared/metric-events.ts's TWIN_TICK_DIMS. */
export type TickOutcome = Exclude<TwinTickDim, 'overrides_unreadable'>;

/** The live F11 tables, as /stats asks for them over RPC. */
export interface TwinTables {
  /** The instant the rows were read at, epoch seconds. */
  at: number;
  dwell: DwellRow[];
  junctions: JunctionRow[];
  /** Entries the owner's file carries. */
  overrides: number;
  /** Why the owner's file could not be read, when it could not be (I3).
   *  Null when it parsed, and null when it is simply not there: both of
   *  those are an honest empty table. Set, every owner default is missing
   *  and /stats says so in bold. */
  overridesError: string | null;
  /** Entries that matched no platform of the loaded network: a renamed stop,
   *  a typo. Shown rather than thrown, so a rebuilt artefact cannot take the
   *  twin down over one stale line of a hand-edited file. */
  unmatched: { stop: string; route: string | null }[];
  collector?: CollectorHealth;
}

export interface TickReport {
  outcome: TickOutcome;
  headerTs: number | null;
  newFixes: number;
  evicted: number;
  unknownTrips: number;
  vehicles: number;
  /** True when this tick started with no state in memory (a fresh or evicted object). */
  cold: boolean;
  indexLoaded: boolean;
  networkLoaded: boolean;
  /** Whether this tick's acquisition joined the current recording batch. */
  recorded: 'batched' | 'skipped' | 'unchanged';
  order: OrderReport | null;
  /** Graded fixes this tick, summed over horizons. */
  hindsightSamples: number;
  /** Bytes of the serialized state at the last checkpoint. */
  stateBytes: number;
  /** Evidence mined this tick (C1, F11): cruise samples per edge, standing
   *  samples per stop, junction waits and the node passes beside them. */
  learned: { edges: number; dwells: number; waits: number; passes: number };
  /** True when this tick flushed the hour's learned partitions into SQLite. */
  learnedFlushed: boolean;
  /** What the planner had to intervene about this tick, by kind (F11). */
  plan: PlanCountsByKind;
}

/** What the cold start cost: decoding the two static assets, in milliseconds. */
export interface ColdLoad {
  networkMs: number;
  indexMs: number;
}

/** Why the twin's own durable writes fail, while they do. */
export interface StorageHealth {
  failing: boolean;
  sinceMs: number | null;
  /** `alarm` when the next alarm could not be armed, `sql` when a flush failed. */
  reason: 'alarm' | 'sql' | null;
  lastError: string | null;
}

/** What the on-demand checkpoint route answers. */
export interface CheckpointReceipt {
  key: string;
  sha256: string;
  releaseId: string | null;
}

/** The singleton in production; a test names its own object so no state
 *  or alarm leaks from one test into the next within a file. */
export function twinStub(env: Env, name: string = TWIN_DO_NAME): DurableObjectStub<TwinDO> {
  const namespace = env.TWIN_DO as DurableObjectNamespace<TwinDO>;
  return namespace.get(namespace.idFromName(name));
}

const HOUR_MS = 3_600_000;
const ACQUISITION_KEY = 'acquisition';
const ROOT_SALT_KEY = 'processing-root-salt';
const SALT_KEY = 'processing-salt';
const DEPLOYMENT_KEY = 'processing-deployment';
const IMPORT_KEY = 'learned-import';
/** How long a checkpoint read may hold up a cold start; one read past it is tried once more, then the twin starts afresh. */
const CHECKPOINT_READ_TIMEOUT_MS = 5_000;
/** The `meta` row of the last hourly flush (FlushMark). */
const FLUSH_MARK_KEY = 'hour-flush';

/** What the hourly flushes have made durable, by when: a checkpoint saved
 *  before `learnedAtMs` holds pending learned evidence the partitions already
 *  have, one saved before `forecastAtMs` forecast rollups SQLite already has,
 *  and every counter row of an hour at or before `counters` (hour-counters.ts
 *  hourKey) has reached MetricsDO. */
export interface FlushMark {
  learnedAtMs: number;
  forecastAtMs: number;
  counters: string | null;
}

function readFlushMark(sql: SqlStorage): FlushMark {
  const none: FlushMark = { learnedAtMs: 0, forecastAtMs: 0, counters: null };
  try {
    const value = JSON.parse(metaGet(sql, FLUSH_MARK_KEY) ?? 'null') as Partial<FlushMark> | null;
    if (!value) return none;
    return {
      learnedAtMs: typeof value.learnedAtMs === 'number' ? value.learnedAtMs : 0,
      forecastAtMs: typeof value.forecastAtMs === 'number' ? value.forecastAtMs : 0,
      counters: typeof value.counters === 'string' ? value.counters : null,
    };
  } catch {
    return none;
  }
}

/** MetricsDO as the hourly send sees it: `recordBatch` (lane L9) files each
 *  row at its own Zagreb day and hour; `recordMany` stamps the hour it arrives. */
/** How the twin names itself to MetricsDO.recordBatch: a repeated hour from this source is not counted again. */
const METRICS_SOURCE = 'twin';

interface MetricsSink {
  recordBatch?: (rows: HourCounterRow[], source?: string) => Promise<unknown>;
  recordMany(entries: { event: ServerEvent; dim1: string; dim2: string; count: number }[]): Promise<void>;
}

/** An RPC to a method the receiver does not have (a MetricsDO before lane L9). */
function isMissingMethod(error: unknown): boolean {
  return error instanceof Error && /does not implement|is not a function/i.test(error.message);
}

type MetricCell = { event: ServerEvent; dim1: string; dim2: string; count: number };

/** The histogram as counter cells: one per (horizon, bucket) with its count. */
function hindsightEntries(counts: HindsightCounts): MetricCell[] {
  const entries: MetricCell[] = [];
  for (const horizon of HORIZONS_S) {
    for (const bucket of BUCKETS) {
      const count = counts[horizon][bucket];
      if (count > 0) entries.push({ event: 'twin_hindsight', dim1: horizonKey(horizon), dim2: bucket, count });
    }
  }
  return entries;
}

/** The signed histogram (F7), counted beside the unsigned one. */
function hindsightSignEntries(counts: HindsightSignCounts): MetricCell[] {
  const entries: MetricCell[] = [];
  for (const horizon of HORIZONS_S) {
    for (const bucket of SIGN_BUCKETS) {
      const count = counts[horizon][bucket];
      if (count > 0) entries.push({ event: 'twin_hindsight_sign', dim1: horizonKey(horizon), dim2: bucket, count });
    }
  }
  return entries;
}

/** The planner's own interventions this tick (F11) as counter cells: the
 *  published floor under a noisy anchor, a junction wait booked, a stand the
 *  D8 fix kept at its platform, and an ETA bound the planner refused to
 *  believe. Counters like the register's -- a tick's events, which MetricsDO
 *  sums over the hour. */
function planEntries(counts: PlanCountsByKind | null): MetricCell[] {
  if (!counts) return [];
  const entries: MetricCell[] = [];
  for (const kind of ['tram', 'bus'] as const) {
    for (const event of PLAN_EVENTS) {
      if (counts[kind][event] > 0) entries.push({ event: 'twin_plan', dim1: event, dim2: kind, count: counts[kind][event] });
    }
  }
  return entries;
}

/** The ordering register's pass as counter cells (E3): one per counter that
 *  moved. `report.relations` is deliberately NOT among them: it is a gauge,
 *  and MetricsDO sums what it is given over the hour; the deltas
 *  (`established` and `dropped`) are what a counter can honestly carry. */
function orderEntries(report: OrderReport | null): MetricCell[] {
  if (!report) return [];
  const counts: [string, number][] = [
    ['established', report.established],
    ['dropped', report.dropped],
    ['hold', report.holds],
    ['push', report.pushes],
    ['concession', report.concessions],
    ['swap', report.swaps],
  ];
  return counts.filter(([, count]) => count > 0).map(([dim1, count]) => ({ event: 'twin_order' as const, dim1, dim2: 'tram', count }));
}

export class TwinDO extends DurableObject<Env> {
  private state: TwinState | null = null;
  /** The fleet the checkpoint brought, until the first restore adopts it. */
  private savedState: TwinState | null = null;
  private payload: FeedPayload | null = null;
  private warm = false;
  private collector: CollectorState = emptyCollectorState();
  private checkpointRead: Promise<void> | null = null;
  private tickInFlight: Promise<TickReport> | null = null;
  private requestActive = false;
  private restoreInFlight: Promise<void> | null = null;
  private ageInFlight: Promise<ReturnType<TwinDO['advance']> | null> | null = null;
  private lastReport: TickReport | null = null;
  private assetsReady: Promise<void> | null = null;
  private assetsCheckedMs = 0;
  private index: TripIndex | null = null;
  private net: GraphNetwork | null = null;
  private engine: Engine | null = null;
  /** The declared expectation the service state judges against (upgrade
   *  U2), read once per life and retried with the hourly asset check;
   *  independent of the engine, so a twin without geometry still judges. */
  private expect: ExpectIndex | null = null;
  private coldLoad: ColdLoad | null = null;
  /** Everything learned so far: the partitions plus what the hour added; the engine's times read it live (C1). */
  private learned: LearnedAggregates = emptyAggregates();
  private learnedLoaded = false;
  /** The rolling window of measured dwells, by reference: the engine's dwell
   *  table reads THIS object, and every tick appends to it (F11). */
  private dwellRecent: DwellRecent = {};
  /** The owner's hand-edited dwell defaults, read once per life. */
  private dwellOverrides: DwellOverride[] = [];
  /** The parser's complaint about that file, when it had one (I3). */
  private dwellOverridesError: string | null = null;
  /** This life loaded a rail graph other than the one the stored rows were
   *  learned under, so nothing keyed by an edge index survives from before. */
  private graphChanged = false;
  /** The deployed transit release, read with the assets (Wave 2): its id rides
   *  on every published vehicle while the loaded artefacts are its own. */
  private transitRelease: TransitReleaseState | null = null;
  private forecast: ForecastStore;
  private observation: TransitHistoryStore | null = null;
  private savedObservation: ObservationSnapshot | null = null;
  private counters = new HourCounters();
  private recording = new RecordingBatch();
  /** This tick's acquisition, recorded once processing has said what it made of it. */
  private pendingRecord: { receipt: AcquisitionReceipt; bytes: Uint8Array | undefined; base: Record<string, unknown> } | null = null;
  /** The 2-minute slot of the last checkpoint; null before the first tick of a life. */
  private checkpointSlot: number | null = null;
  /** The hour of the last hourly flush; null before the first tick of a life. */
  private flushedHour: number | null = null;
  private lastStateBytes = 0;
  /** The last checkpoint's size, gzipped and raw, for the hourly size line. */
  private lastCheckpoint: { gzBytes: number; rawBytes: number } | null = null;
  /** The last tick's vehicles held off the map and ZET's own statement counts, for the hourly size line. */
  private lastShape: { hidden: { depot: number; parked: number; bed: number }; operator: Record<string, number> } | null = null;
  /** The old graph's edge and node partitions could not be dropped: never load them. */
  private graphDropPending = false;
  /** This life has read its tables, its acquisition switch and its flush mark. */
  private storageOpen = false;
  /** Something this life reads once was refused (worker/storage-limit.ts); asked for again once a minute. */
  private storageBehind = false;
  private catchUpAtMs = 0;
  private graphAdopted = false;
  private storageFailure: { sinceMs: number; reason: 'alarm' | 'sql'; error: string } | null = null;
  private lastAlarmAtMs = 0;
  private armedAtMs: number | null = null;
  private authorizedSource: AcquisitionSource = 'off';
  // A checkpoint may come from the other source. The first request in a
  // production isolate cannot use its validator until this life has fetched one.
  private validatorSource: ProductionAcquisitionSource | null = null;
  private acquisitionDrain: Promise<{ on: false; recordingKey?: string }> | null = null;
  private recordingFlushInFlight: Promise<string | null> | null = null;

  private get acquisitionOn(): boolean {
    const source = acquisitionSource(this.env);
    return producersEnabled(this.env) && source !== 'off' && source === this.authorizedSource;
  }
  /** First permitted poll of this enabled/cold life; checkpoint restoration cannot move it earlier. */
  private acquisitionNotBeforeMs = 0;
  /** The last hourly flush, as `meta` holds it. */
  private flushMark: FlushMark = { learnedAtMs: 0, forecastAtMs: 0, counters: null };
  /** Whether MetricsDO takes `recordBatch`: unknown until the first send of a life. */
  private metricsBatch: boolean | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.forecast = new ForecastStore(ctx.storage.sql);
    ctx.blockConcurrencyWhile(async () => { this.openStorage(); });
  }

  /** The tables, the acquisition switch and the flush mark. A storage that refuses for the rest of the day must not
   *  keep the vehicles off the map: the twin then runs on its R2 checkpoint, and asks again (catchUp). */
  private openStorage(): boolean {
    if (this.storageOpen) return true;
    const sql = this.ctx.storage.sql;
    try {
      ensureSchema(sql);
      const source = acquisitionSource(this.env);
      this.authorise(storedAcquisitionEnabled(metaGet(sql, ACQUISITION_KEY), source) ? source : 'off');
      this.flushMark = readFlushMark(sql);
      this.storageOpen = true;
    } catch (error) {
      this.readRefused(error);
    }
    return this.storageOpen;
  }

  private authorise(source: AcquisitionSource): void {
    const was = this.acquisitionOn;
    this.authorizedSource = source;
    if (this.acquisitionOn && !was) this.acquisitionNotBeforeMs = phaseAlignUp(this.now(), this.phaseMs, this.intervalMs);
  }

  private readRefused(error: unknown): void {
    this.storageBehind = true;
    this.noteStorageFailure('sql', error);
  }

  /** What this life could not read at its start, once the storage answers again: the learned partitions join what it
   *  has learned meanwhile, and the next asset check sets the episode history up. */
  private catchUp(): void {
    const now = this.now();
    if (!this.storageBehind || now - this.catchUpAtMs < STORAGE_RETRY_MS) return;
    this.catchUpAtMs = now;
    try {
      metaGet(this.ctx.storage.sql, 'schema');
    } catch {
      return;
    }
    this.storageBehind = false;
    if (this.openStorage() && this.engine) this.loadLearnedOnce();
    if (this.storageBehind) return;
    this.assetsCheckedMs = 0;
    if (this.storageFailure?.reason === 'sql') this.noteStorageWorks();
  }

  /** Where on its poll grid this twin polls (ZET_POLL_PHASE_MS, default 5000): epoch % intervalMs === phaseMs % intervalMs. */
  private get phaseMs(): number {
    return pollPhaseMs(this.env.ZET_POLL_PHASE_MS);
  }

  /** Whether this object already logged a rejected ZET_POLL_INTERVAL_MS. */
  private intervalRejectionLogged = false;

  /** How often this twin polls ZET and wakes (ZET_POLL_INTERVAL_MS, default 10 000): every alarm, fetch, ageing
   *  and validUntil follows it. A value outside 10 000 to 30 000 in steps of 5 000 runs at 10 000, logged once. */
  private get intervalMs(): number {
    const { intervalMs, rejected } = pollIntervalMs(this.env.ZET_POLL_INTERVAL_MS);
    if (rejected && !this.intervalRejectionLogged) {
      this.intervalRejectionLogged = true;
      logInfo('twin_poll_interval_rejected', { raw: String(this.env.ZET_POLL_INTERVAL_MS).slice(0, 32), intervalMs });
    }
    return intervalMs;
  }

  /** Wall clock; a method so tests can pin it with vi.spyOn. */
  now(): number {
    return Date.now();
  }

  // ---- durable writes ---------------------------------------------------------

  private noteStorageFailure(reason: 'alarm' | 'sql', error: unknown): void {
    if (!this.storageFailure) {
      this.storageFailure = { sinceMs: this.now(), reason, error: describeError(error) };
      logError('twin_storage_failing', error, { reason });
    } else this.storageFailure = { ...this.storageFailure, reason, error: describeError(error) };
  }

  private noteStorageWorks(): void {
    if (this.storageFailure) logInfo('twin_storage_recovered', { sinceMs: this.storageFailure.sinceMs, reason: this.storageFailure.reason });
    this.storageFailure = null;
  }

  private async arm(atMs: number): Promise<boolean> {
    try {
      await this.ctx.storage.setAlarm(atMs);
      this.armedAtMs = atMs;
      if (this.storageFailure?.reason === 'alarm') this.noteStorageWorks();
      return true;
    } catch (error) {
      this.noteStorageFailure('alarm', error);
      return false;
    }
  }

  /** The durable identity of the processing: the root salt for good, the
   *  deployment salt rotated with each deployment. Written only when it changes. */
  private observationSalts(): ObservationSalts {
    const sql = this.ctx.storage.sql;
    const deployment = this.env.CF_VERSION_METADATA?.id;
    let rootSalt = metaGet(sql, ROOT_SALT_KEY);
    let salt = metaGet(sql, SALT_KEY);
    const rotate = deployment !== undefined && metaGet(sql, DEPLOYMENT_KEY) !== deployment;
    const writes: [string, string][] = [];
    if (!rootSalt) writes.push([ROOT_SALT_KEY, rootSalt = randomSalt()]);
    if (rotate || !salt) {
      writes.push([SALT_KEY, salt = randomSalt()]);
      if (deployment !== undefined) writes.push([DEPLOYMENT_KEY, deployment]);
    }
    // A day whose writes are spent still collects, on salts this life keeps in memory.
    try {
      for (const [key, value] of writes) metaSet(sql, key, value);
    } catch (error) {
      this.noteStorageFailure('sql', error);
    }
    return { rootSalt, salt };
  }

  // ---- the checkpoint ---------------------------------------------------------

  /** Once per life: the checkpoint becomes memory (adoptCheckpoint). A read
   *  slower than CHECKPOINT_READ_TIMEOUT_MS is tried once more before the twin
   *  starts afresh. Never throws. */
  private loadCheckpointOnce(): Promise<void> {
    return this.checkpointRead ??= (async () => {
      try {
        let read = await this.readCheckpointBounded();
        if (read === 'timeout') {
          logInfo('twin_checkpoint_read_slow', { timeoutMs: CHECKPOINT_READ_TIMEOUT_MS });
          read = await this.readCheckpointBounded();
        }
        if (read === 'timeout') {
          logError('twin_checkpoint_read_failed', new Error('checkpoint-read-timeout'));
          return;
        }
        if (read) this.adoptCheckpoint(read.checkpoint, read.fresh);
      } catch (error) {
        logError('twin_checkpoint_restore_failed', error);
      }
    })();
  }

  private async readCheckpointBounded(): Promise<{ checkpoint: TwinCheckpoint; fresh: boolean } | null | 'timeout'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        readCheckpointAtAnyAge(this.env, this.now()),
        new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), CHECKPOINT_READ_TIMEOUT_MS); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** The checkpoint as memory. A fresh one (at most 15 minutes old) is resumed
   *  from whole. An older one describes a fleet that has gone: only what it
   *  owed others comes back (its closed history deliveries and open window,
   *  its unsent counters, its unflushed learned evidence and forecast
   *  rollups), never the fleet, the collector, the episode cursors or the
   *  forecasts being graded. Either way, an accumulator an hourly flush made
   *  durable after the checkpoint was written (the flush mark) is not taken a
   *  second time. */
  private adoptCheckpoint(saved: TwinCheckpoint, fresh: boolean): void {
    const mark = this.flushMark;
    const learnedFlushed = saved.savedAtMs < mark.learnedAtMs;
    const forecastFlushed = saved.savedAtMs < mark.forecastAtMs;
    if (fresh) {
      const collector = parseCollectorState(saved.collector);
      if (collector) this.collector = collector;
      // The switch could not be read: a twin that heard from ZET within this checkpoint's quarter of an hour was switched on.
      const heardAt = this.collector.lastReceivedAtMs;
      if (!this.storageOpen && heardAt !== null && this.now() - heardAt <= CHECKPOINT_MAX_AGE_MS) this.authorise(acquisitionSource(this.env));
    }
    if (saved.state !== null) {
      try {
        const state = deserializeState(saved.state);
        const pendingLearned = learnedFlushed ? emptyAggregates() : state.pendingLearned;
        // The life before mined every vehicle's fixes past this checkpoint and
        // flushed them: the first pair a restored vehicle forms, across that
        // gap, is evidence the partitions already hold, so it is skipped
        // (shared/motion/learn.ts extractEvidence mines pairs past `sinceSec`,
        // and moves the cursor to the newest fix whatever it mined).
        if (fresh && learnedFlushed) for (const id of Object.keys(state.tracks)) state.learnedUpTo[id] = Number.MAX_SAFE_INTEGER;
        if (fresh) this.savedState = { ...state, pendingLearned };
        else if (!isEmptyAggregates(pendingLearned)) {
          // Not the fleet: the unflushed hour, under the graph it was learned on.
          const graph = (state as TwinState & { motionNetwork?: string | null }).motionNetwork ?? null;
          this.savedState = Object.assign(emptyState(), { pendingLearned, motionNetwork: graph });
        }
      } catch (error) {
        logError('twin_checkpoint_state_unreadable', error);
      }
    }
    const forecast = saved.forecast && {
      ...saved.forecast,
      ...(fresh ? {} : { truth: [], issues: [], graded: [], latest: null }),
      ...(forecastFlushed ? { daily: [] } : {}),
    };
    this.forecast = ForecastStore.fromJSON(this.ctx.storage.sql, forecast);
    this.savedObservation = fresh || !saved.observation ? saved.observation : TransitHistoryStore.closedOnly(saved.observation);
    const counters = HourCounters.fromJSON(saved.counters);
    counters.dropThrough(mark.counters);
    this.counters = counters;
    logInfo('twin_checkpoint_restored', { savedAtMs: saved.savedAtMs, ageMs: this.now() - saved.savedAtMs, fresh, learnedFlushed, forecastFlushed });
  }

  private snapshot(): TwinCheckpoint {
    const state = this.state ?? this.savedState;
    const serialized = state ? serializeState(state) : null;
    this.lastStateBytes = serialized?.length ?? 0;
    return {
      version: 1,
      savedAtMs: this.now(),
      deploymentId: this.env.CF_VERSION_METADATA?.id ?? null,
      releaseId: transitReleaseId(this.transitRelease, this.index, this.net),
      collector: this.collector,
      state: serialized,
      forecast: this.forecast.toJSON(),
      observation: this.observation ? this.observation.toJSON() : this.savedObservation,
      counters: this.counters.toJSON(),
    };
  }

  /** A checkpoint put that never settles must not hold the alarm: past the bound it is a failed write. */
  private async writeCheckpointBounded(snapshot: TwinCheckpoint, key?: string): Promise<CheckpointWrite> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        writeCheckpoint(this.env, snapshot, key),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('checkpoint-timeout')), RECORDING_PUT_TIMEOUT_MS); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** The 2-minute boundary's two R2 objects: the recordings of the period, then the checkpoint. */
  private async persistBoundary(nowMs: number): Promise<void> {
    const slot = Math.floor(nowMs / CHECKPOINT_MS);
    if (this.checkpointSlot === null) {
      this.checkpointSlot = slot;
      return;
    }
    if (slot === this.checkpointSlot) return;
    this.checkpointSlot = slot;
    try {
      const snapshot = this.snapshot();
      const written = await this.writeCheckpointBounded(snapshot);
      this.observation?.markCheckpointed(snapshot.savedAtMs);
      this.noteCheckpoint(written);
    } catch (error) {
      logError('twin_checkpoint_failed', error);
    }
  }

  /** A checkpoint past CHECKPOINT_OVERSIZE_GZ_BYTES is counted: the twin is heading for its isolate's 128 MB (F9). */
  private noteCheckpoint(written: CheckpointWrite): void {
    this.lastCheckpoint = { gzBytes: written.gzBytes, rawBytes: written.rawBytes };
    if (written.gzBytes > CHECKPOINT_OVERSIZE_GZ_BYTES) this.count('twin_measurement', 'checkpoint', 'oversize');
  }

  private async flushRecording(nowMs: number, force = false): Promise<string | null> {
    if (this.recordingFlushInFlight) return this.recordingFlushInFlight;
    if (!this.recording.size || (!force && !this.recording.due(nowMs))) return null;
    const work = this.recording.flush(this.env);
    this.recordingFlushInFlight = work;
    try {
      const key = await work;
      this.collector.rawRecording = this.recording.last.outcome;
      this.collector.receiptRecording = this.recording.last.outcome;
      this.collector.recordingIssue = this.recording.last.issue;
      return key;
    } finally { if (this.recordingFlushInFlight === work) this.recordingFlushInFlight = null; }
  }

  /** The hour's writes, on the first tick of the next hour: counters to
   *  MetricsDO, the learned partitions the hour touched, the forecast rollups that moved. */
  private async hourly(nowMs: number): Promise<boolean> {
    // The counters keep their own hour (a restored checkpoint's included).
    // The hourly send names its source, so a repeat after a lost answer is not counted twice (MetricsDO.recordBatch).
    const sentThrough = await this.counters.flushIfHourChanged(nowMs, (rows) => this.sendCounters(rows, METRICS_SOURCE));
    const hour = Math.floor(nowMs / HOUR_MS);
    if (this.flushedHour === null || hour === this.flushedHour) {
      this.flushedHour ??= hour;
      // The first tick of a life sends a restored hour without flushing storage: its mark stands alone.
      if (sentThrough !== null) this.writeFlushMark({ ...this.flushMark, counters: sentThrough });
      return false;
    }
    this.flushedHour = hour;
    return this.flushStorage(nowMs, sentThrough);
  }

  private writeFlushMark(mark: FlushMark): void {
    try {
      metaSet(this.ctx.storage.sql, FLUSH_MARK_KEY, JSON.stringify(mark));
      this.flushMark = mark;
    } catch (error) {
      this.noteStorageFailure('sql', error);
    }
  }

  /** The hour's counters to MetricsDO in one call, bounded like the R2 puts:
   *  past the bound it is a failed send, and the rows wait for the next hour. */
  private async sendCounters(rows: HourCounterRow[], source?: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.sendCounterRows(rows, source),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('metrics-timeout')), RECORDING_PUT_TIMEOUT_MS); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Each row whole to `recordBatch`, which files it at its own Zagreb day and
   *  hour; to a MetricsDO without it, `recordMany`, which files the batch at
   *  the hour it arrives (the hour after, for an hourly send). */
  private async sendCounterRows(rows: HourCounterRow[], source?: string): Promise<void> {
    const sink = metricsStub(this.env) as unknown as MetricsSink;
    if (this.metricsBatch !== false && typeof sink.recordBatch === 'function') {
      try {
        await sink.recordBatch(rows.map((row) => ({ ...row })), source);
        this.metricsBatch = true;
        return;
      } catch (error) {
        if (this.metricsBatch === true || !isMissingMethod(error)) throw error;
        this.metricsBatch = false;
        logInfo('twin_metrics_batch_unavailable', { fallback: 'recordMany' });
      }
    }
    this.metricsBatch = false;
    await sink.recordMany(rows.map((row) => ({ event: row.event, dim1: row.dim1, dim2: row.dim2, count: row.count })));
  }

  /** Writes the learned partitions the pending evidence touched, the flush
   *  mark and the forecast rollups that moved, in one transaction: either the
   *  hour is durable and marked so, or none of it is. */
  private flushStorage(nowMs: number, countersThrough: string | null = null): boolean {
    let learnedFlushed = false;
    try {
      const state = this.state;
      const learn = state !== null && !isEmptyAggregates(state.pendingLearned) && this.learnedLoaded;
      const mark: FlushMark = {
        learnedAtMs: learn ? nowMs : this.flushMark.learnedAtMs,
        forecastAtMs: nowMs,
        counters: countersThrough ?? this.flushMark.counters,
      };
      this.ctx.storage.transactionSync(() => {
        if (learn) writePartitions(this.ctx.storage, this.learned, touchedPartitions(state.pendingLearned));
        metaSet(this.ctx.storage.sql, FLUSH_MARK_KEY, JSON.stringify(mark));
        // Last: the forecast store marks its rows clean in memory once its statements ran.
        this.forecast.flush(this.ctx.storage, nowMs);
      });
      this.flushMark = mark;
      if (learn) {
        state.pendingLearned = emptyAggregates();
        learnedFlushed = true;
      }
      if (this.storageFailure?.reason === 'sql') this.noteStorageWorks();
    } catch (error) {
      this.noteStorageFailure('sql', error);
    }
    // Once an hour, with the flush: how big the serialized fleet was at the
    // last checkpoint, against the ~2 MB a state row once had to fit (I5), how
    // many vehicles are on the map and how many held off it (in a depot,
    // parked, in bed), and ZET's own statements (U1). logInfo takes scalars,
    // so the operator's counts are spread, not nested.
    if (learnedFlushed && this.state) {
      const pins = this.payload?.items.filter((item) => item.id.startsWith('vehicle:')).length ?? 0;
      const { depot, parked, bed } = this.lastShape?.hidden ?? { depot: 0, parked: 0, bed: 0 };
      logInfo('twin_state_size', { bytes: this.lastStateBytes, checkpointGz: this.lastCheckpoint?.gzBytes, checkpointRaw: this.lastCheckpoint?.rawBytes,
        vehicles: Object.keys(this.state.tracks).length, pins,
        hidden: depot + parked + bed, depot, parked, bed, ...(this.lastShape?.operator ?? {}) });
    }
    return learnedFlushed;
  }

  // ---- RPC ------------------------------------------------------------------

  /** The current payload for the feed pipeline. The first reader ever pays
   *  for one inline tick; every later reader gets what the alarm produced.
   *  While the twin cannot write, it keeps its last vehicles, marked stale. */
  async publish(): Promise<FeedPayload> {
    if (!producersEnabled(this.env)) {
      this.emptyPayload();
      return this.decoratePayload(this.payload!);
    }
    await this.ensureRunning();
    if (!this.payload) await this.tick();
    else if (!this.storageFailure && this.now() - (this.collector.lastPublishedAtMs ?? 0) >= this.intervalMs) await this.ageSafely();
    if (!this.payload) this.emptyPayload();
    return this.decoratePayload(this.payload!);
  }

  /** The published wire for /api/data/zet-rt, from memory: the zet-rt
   *  module's snapshot exactly as the feed cache builds it around `publish()`
   *  (never partial: the module does not degrade on its sources), and the
   *  instant it stops being valid. */
  async publishBytes(): Promise<{ body: Uint8Array; validUntilMs: number }> {
    const fresh = await moduleSpec('zet-rt').fetcher(makeFetchContext(() => new Date(this.now()), () => this.publish()));
    const snapshot: ModuleSnapshot = { ...fresh, status: 'live' };
    const validUntilMs = Date.parse(snapshot.validUntil ?? '') || this.now() + this.intervalMs;
    return { body: new TextEncoder().encode(JSON.stringify(snapshot)), validUntilMs };
  }

  /** The transit release this deployment serves and what the twin loaded, for
   *  the readiness contract. Read-only: reads ASSETS, never the upstream. */
  async transitIdentity(): Promise<TwinTransitIdentity> {
    const state = await twinTransitRelease(this.env);
    return twinTransitIdentity(this.env.CF_VERSION_METADATA?.id ?? null, state, this.index, this.net);
  }

  /** Recent position accuracy, for one mode. Does not load planner assets or fetch ZET. */
  forecastAccuracy(mode: ForecastMode, sinceDay: string, untilDay: string): ForecastAccuracy {
    return this.forecast.readAccuracy(mode, sinceDay, untilDay, this.now());
  }

  /** Read-only: no source request, alarm write or model execution. */
  async health(): Promise<CollectorHealth & { acquisitionSource: AcquisitionSource; acquisitionEnabled: boolean }> {
    await this.loadCheckpointOnce();
    return { ...collectorHealth(this.collector, this.now(), this.requestActive, this.env.CF_VERSION_METADATA?.id ?? null, this.intervalMs),
      acquisitionSource: acquisitionSource(this.env), acquisitionEnabled: this.acquisitionOn };
  }

  /** The twin's own durable writes: failing since when, and why. */
  storageHealth(): StorageHealth {
    const failure = this.storageFailure;
    return { failing: failure !== null, sinceMs: failure?.sinceMs ?? null, reason: failure?.reason ?? null, lastError: failure?.error ?? null };
  }

  /** POST /api/admin/twin/checkpoint: a checkpoint now, also kept as a dated copy the twin never reads back. */
  async checkpointNow(): Promise<CheckpointReceipt> {
    await this.loadCheckpointOnce();
    const snapshot = this.snapshot();
    this.noteCheckpoint(await this.writeCheckpointBounded(snapshot));
    this.observation?.markCheckpointed(snapshot.savedAtMs);
    const copy = await this.writeCheckpointBounded(snapshot, checkpointCopyKey(snapshot.savedAtMs));
    return { key: copy.key, sha256: copy.sha256, releaseId: snapshot.releaseId };
  }

  /** POST /api/admin/twin/acquisition: stop or resume polling ZET. The alarm keeps ageing what the twin holds. */
  setAcquisition(on: boolean, expectedSource?: ProductionAcquisitionSource): { on: boolean } {
    const source = acquisitionSource(this.env);
    // A failed enable is not queued for a later configuration or deployment.
    const enabled = on && !this.acquisitionDrain && producersEnabled(this.env) && (source === 'fixture'
      || (source === 'direct-zet' && expectedSource === source));
    if (on && !enabled) return { on: this.acquisitionOn };
    metaSet(this.ctx.storage.sql, ACQUISITION_KEY, enabled ? `on:${source}` : 'off');
    this.authorizedSource = enabled ? source : 'off';
    this.acquisitionNotBeforeMs = enabled ? phaseAlignUp(this.now(), this.phaseMs, this.intervalMs) : 0;
    logInfo('twin_acquisition', { on: enabled, source });
    return { on: enabled };
  }

  /** Disable durably first; acknowledge once the last acquisition tick has drained. */
  async stopAcquisition(): Promise<{ on: false; recordingKey?: string }> {
    if (this.acquisitionDrain) return this.acquisitionDrain;
    this.setAcquisition(false);
    const pending = this.tickInFlight;
    const drain = (async (): Promise<{ on: false; recordingKey?: string }> => {
      await pending;
      const previousFlush = await this.recordingFlushInFlight;
      const hadRecords = this.recording.size > 0;
      const key = await this.flushRecording(this.now(), true);
      if ((hadRecords && !key) || (previousFlush === null && this.recording.last.outcome === 'failed')) {
        throw new Error('final recording batch was not stored');
      }
      const recordingKey = key ?? previousFlush;
      return recordingKey ? { on: false, recordingKey } : { on: false };
    })();
    this.acquisitionDrain = drain;
    try { return await drain; }
    finally { if (this.acquisitionDrain === drain) this.acquisitionDrain = null; }
  }

  /** POST /api/admin/twin/import: the learned state of the old twin, once. */
  async importLearned(blob: Uint8Array): Promise<{ ok: true; value: LearnedImportResult } | { ok: false; error: string }> {
    try {
      const sql = this.ctx.storage.sql;
      await this.loadCheckpointOnce();
      const prior = metaGet(sql, IMPORT_KEY);
      if (prior) return { ok: false, error: 'already-imported' };
      // The rail graph decides whether edge and node cells carry over; the
      // partitions the import merges into must be in memory first.
      await this.ensureAssets(this.now(), !this.warm);
      this.loadLearnedOnce();
      const graph = this.net?.graphHash ?? learnedGraphHash(sql);
      const result = importLearnedBlob(blob, graph);
      mergeAggregates(this.learned, result.learned);
      // Every partition is rewritten from memory, the hour's pending evidence included: marked durable with it.
      const mark: FlushMark = { ...this.flushMark, learnedAtMs: this.now() };
      this.ctx.storage.transactionSync(() => {
        writePartitions(this.ctx.storage, this.learned, allPartitions(this.learned));
        for (const row of result.forecastDaily) {
          sql.exec('INSERT OR IGNORE INTO forecast_daily (mode, day, horizon, provenance, body) VALUES (?, ?, ?, ?, ?)',
            row.mode, row.day, row.horizon, row.provenance, row.body);
        }
        metaSet(sql, IMPORT_KEY, JSON.stringify({ snapshotId: result.summary.snapshotId, manifestSha256: result.summary.manifestSha256, atMs: this.now() }));
        metaSet(sql, FLUSH_MARK_KEY, JSON.stringify(mark));
      });
      this.flushMark = mark;
      if (this.state) this.state.pendingLearned = emptyAggregates();
      logInfo('twin_learned_imported', { snapshotId: result.summary.snapshotId, edges: result.summary.edges, stops: result.summary.stops, nodes: result.summary.nodes });
      return { ok: true, value: result.summary };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/^[a-z][a-z-]{1,80}$/.test(message)) return { ok: false, error: message };
      logError('twin_import_failed', error);
      return { ok: false, error: 'import-failed' };
    }
  }

  private decoratePayload(payload: FeedPayload): FeedPayload {
    const health = collectorHealth(this.collector, this.now(), this.requestActive, this.env.CF_VERSION_METADATA?.id ?? null, this.intervalMs);
    const source = payload.sources?.zet;
    if (!source) return payload;
    const { fetchedAt: _oldTickClock, ...rest } = source;
    return { ...payload, sources: { ...payload.sources, zet: { ...rest, ...(this.storageFailure ? { status: 'stale' as const } : {}), collector: health,
      ...(health.lastHttpSuccessAtMs === null ? {} : { fetchedAt: new Date(health.lastHttpSuccessAtMs).toISOString() }) } } };
  }

  /** The cron watchdog: arms the alarm when none is armed. The persisted poll deadline remains authoritative. */
  async ensureRunning(): Promise<void> {
    if (!producersEnabled(this.env)) return;
    await this.loadCheckpointOnce();
    const now = this.now();
    if (!this.storageFailure && now - this.lastAlarmAtMs < 3 * this.intervalMs) return;
    try {
      if ((await this.ctx.storage.getAlarm()) !== null) return;
    } catch (error) {
      logError('twin_alarm_unreadable', error);
    }
    await this.arm(nextCollectorWakeAt(this.collector.poll, now, this.phaseMs, this.intervalMs));
  }

  async alarm(): Promise<void> {
    if (!producersEnabled(this.env)) return;
    await this.loadCheckpointOnce();
    const entry = this.now();
    this.lastAlarmAtMs = entry;
    this.catchUp();
    const armedAt = nextCollectorWakeAt(this.collector.poll, entry, this.phaseMs, this.intervalMs);
    await this.arm(armedAt);
    try {
      await this.flushRecording(entry);
      const flushed = await this.hourly(entry);
      // A slow acquisition/storage write must not stop expiry of old pins.
      if (this.tickInFlight) await this.ageSafely();
      else await this.tick();
      if (flushed && this.lastReport) this.lastReport.learnedFlushed = true;
    } catch (error) {
      this.processingFailure('engine_error', error);
      this.emptyPayload();
      logError('twin_tick_failed', error);
    }
    // Only a backoff deadline earlier than the armed alarm re-arms.
    const wake = nextCollectorWakeAt(this.collector.poll, this.now(), this.phaseMs, this.intervalMs);
    if (this.armedAtMs !== null && wake < this.armedAtMs) await this.arm(wake);
    await this.persistBoundary(this.now());
  }

  /** All acquisition entrypoints share one in-flight request. */
  async tick(): Promise<TickReport> {
    if (!producersEnabled(this.env)) return this.baseline('deferred', !this.warm);
    if (this.tickInFlight) return this.tickInFlight;
    const work = this.tickOnce();
    this.tickInFlight = work;
    try { return await work; }
    finally { if (this.tickInFlight === work) this.tickInFlight = null; }
  }

  private baseline(outcome: TickOutcome, cold: boolean): TickReport {
    return { outcome, headerTs: this.state?.headerTs ?? this.collector.lastAcceptedHeaderSec, newFixes: 0, evicted: 0,
      unknownTrips: this.collector.unknownTripCount, vehicles: Object.keys(this.state?.tracks ?? {}).length, cold,
      indexLoaded: this.index !== null, networkLoaded: this.net !== null, recorded: 'unchanged', order: null,
      hindsightSamples: 0, stateBytes: this.lastStateBytes, learned: { edges: 0, dwells: 0, waits: 0, passes: 0 }, learnedFlushed: false,
      plan: emptyPlanCountsByKind() };
  }

  private async finish(report: TickReport): Promise<TickReport> {
    this.lastReport = report;
    if (this.payload) this.payload = this.decoratePayload(this.payload);
    this.count('twin_tick', report.outcome, report.cold ? 'cold' : 'warm');
    return report;
  }

  private count(event: ServerEvent, dim1 = '', dim2 = '', n = 1): void {
    this.counters.add(event, dim1, dim2, n);
  }

  private processingFailure(outcome: 'decode_error' | 'engine_error', error: unknown): void {
    this.collector.lastProcessingOutcome = outcome;
    this.collector.lastProcessingError = outcome;
    this.collector.forceUnconditional = true;
    this.count('twin_processing', outcome);
    logError(`twin_${outcome}`, error);
  }

  private emptyPayload(): void {
    const now = this.now();
    this.payload = { items: [], validUntil: new Date(nextCollectorWakeAt(this.collector.poll, now, this.phaseMs, this.intervalMs)).toISOString(),
      ...(this.collector.lastAcceptedHeaderSec === null ? {} : { sourceUpdatedAt: new Date(this.collector.lastAcceptedHeaderSec * 1000).toISOString() }),
      sources: { zet: { status: 'down', itemCount: 0 } } };
    this.collector.lastPublishedAtMs = now;
  }

  /** Restore/age never fetches ZET. Failure becomes unavailable, never a frozen last-good payload. */
  private async ageSafely(): Promise<ReturnType<TwinDO['advance']> | null> {
    if (this.ageInFlight) return this.ageInFlight;
    const work = this.ageOnce();
    this.ageInFlight = work;
    try { return await work; }
    finally { if (this.ageInFlight === work) this.ageInFlight = null; }
  }

  private async ageOnce(): Promise<ReturnType<TwinDO['advance']> | null> {
    try {
      await this.loadCheckpointOnce();
      if (!this.state) await this.restore();
      await this.ensureAssets(this.now(), !this.warm);
      const routes = await twinRoutes();
      const result = this.advance(this.state ?? emptyState(), null, this.now(), routes);
      this.collector.lastPublishedAtMs = result.publishedAtMs;
      this.collector.lastProcessingOutcome = 'aged';
      return result;
    } catch (error) {
      this.processingFailure('engine_error', error);
      this.emptyPayload();
      return null;
    }
  }

  /** This tick's acquisition joins the recording batch, with what processing made of it. */
  private record(report: { headerSec: number | null; outcome: string; processedAtMs: number; publishedAtMs: number | null; accepted: boolean }, legacyKey: string | null): void {
    const pending = this.pendingRecord;
    this.pendingRecord = null;
    if (!pending) return;
    try {
      this.recording.add({ receipt: pending.base as never, processing: processingFile(report), legacyKey }, pending.bytes ?? new Uint8Array(0));
    } catch (error) {
      logError('twin_record_failed', error);
    }
  }

  private capture(receipt: AcquisitionReceipt, bytes?: Uint8Array): void {
    this.pendingRecord = { receipt, bytes, base: receiptFile(receipt, bytes) };
  }

  private async tickOnce(): Promise<TickReport> {
    await this.loadCheckpointOnce();
    const cold = !this.warm;
    this.warm = true;
    if (!this.acquisitionOn || this.now() < this.acquisitionNotBeforeMs || !pollDue(this.collector.poll, this.now())) {
      const aged = await this.ageSafely();
      return this.finish({ ...this.baseline('deferred', cold), ...(aged ? { evicted: aged.evicted, vehicles: Object.keys(aged.state.tracks).length } : {}) });
    }

    // Asset loading/model restore happens AFTER acquisition, so a broken engine cannot stop the archive.
    const source = acquisitionSource(this.env);
    const etag = this.collector.forceUnconditional || (source !== 'fixture' && this.validatorSource !== source)
      ? null : (this.state ?? this.savedState)?.etag ?? null;
    const attemptedAt = this.now();
    this.collector.poll = beginPoll(this.collector.poll, attemptedAt, this.phaseMs, this.intervalMs);
    const origin = source === 'direct-zet' ? { acquisitionSource: source } : {};
    let responseEtag: string | null = null;
    let bytes: Uint8Array | undefined;
    let responseAt: number | null = null;
    let receivedAt: number | null = null;
    let status: number | null = null;
    try {
      this.requestActive = true;
      const response = await twinUpstream(this.env)(etag);
      responseAt = this.now();
      status = response.status;
      responseEtag = response.headers.get('etag');
      if ((!response.ok && status !== 304) || (source === 'direct-zet' && status !== 200 && (status !== 304 || etag === null))) throw new UpstreamError(`upstream ${status} ${response.statusText}`, {
        kind: 'http', status, retryAfterAtMs: parseRetryAfter(response.headers.get('retry-after'), responseAt), attemptedAtMs: attemptedAt, receivedAtMs: responseAt });
      // A header is not a complete response. Body failures must continue the existing failure streak.
      this.collector.poll = { ...this.collector.poll, lastResponseAtMs: responseAt, lastHttpStatus: status };
      if (status !== 304) {
        bytes = source === 'direct-zet' ? await readDirectFrame(response) : new Uint8Array(await response.arrayBuffer());
        receivedAt = this.now();
      }
      if (receivedAt !== null) this.collector.lastReceivedAtMs = receivedAt;
      this.collector.poll = pollSucceeded(this.collector.poll, status, receivedAt ?? responseAt, this.phaseMs, this.intervalMs);
      this.requestActive = false;
    } catch (error) {
      this.requestActive = false;
      const at = this.now();
      const failure = error instanceof UpstreamError ? error : null;
      const outcome = failure?.kind === 'http' ? failure.status === 429 ? 'rate_limited' : 'http_error'
        : failure?.kind === 'timeout' || (error instanceof Error && error.name === 'TimeoutError') ? 'timeout' : 'network_error';
      const httpStatus = failure?.kind === 'http' ? failure.status : null;
      this.collector.poll = pollFailed(this.collector.poll, outcome, at, httpStatus, failure?.retryAfterAtMs ?? null, Math.random(), this.phaseMs, this.intervalMs);
      this.count('twin_acquisition', outcome, String(httpStatus ?? status ?? 'none'));
      // ZET asked for a pause: the next fetch waits it out (pollFailed), and it is counted.
      if ((httpStatus === 429 || httpStatus === 503) && failure?.retryAfterAtMs != null) this.count('twin_poll_backoff', String(httpStatus));
      this.capture({ version: 1, sourceObjectId: this.ctx.id.toString(), sequence: this.collector.poll.sequence,
        attemptedAtMs: attemptedAt, responseAtMs: httpStatus === null ? responseAt : at, receivedAtMs: null, httpStatus: httpStatus ?? status,
        outcome, nextFetchAtMs: this.collector.poll.nextFetchAtMs, retryAfterAtMs: this.collector.poll.retryAfterAtMs, artifactFeedVersion: FEED_VERSION,
        ...origin });
      const aged = await this.ageSafely();
      this.record({ headerSec: this.state?.headerTs ?? null, outcome: aged ? 'aged' : 'engine_error', processedAtMs: this.now(), publishedAtMs: this.collector.lastPublishedAtMs, accepted: false }, null);
      return this.finish({ ...this.baseline('error', cold), recorded: 'batched', ...(aged ? { evicted: aged.evicted, vehicles: Object.keys(aged.state.tracks).length } : {}) });
    }

    this.count('twin_acquisition', status === 304 ? 'not_modified' : 'http_success', String(status));
    this.capture({ version: 1, sourceObjectId: this.ctx.id.toString(), sequence: this.collector.poll.sequence,
      attemptedAtMs: attemptedAt, responseAtMs: responseAt, receivedAtMs: receivedAt, httpStatus: status,
      outcome: this.collector.poll.lastOutcome, nextFetchAtMs: this.collector.poll.nextFetchAtMs, retryAfterAtMs: null, artifactFeedVersion: FEED_VERSION,
      ...origin }, bytes);
    let decoded: ReturnType<typeof decodeFeed> | null = null;
    if (bytes) {
      try {
        decoded = decodeFeed(bytes);
        if (decoded.headerTs === null) throw new Error('missing-feed-header-timestamp');
        this.collector.lastObservedHeaderSec = decoded.headerTs;
      } catch (error) {
        this.processingFailure('decode_error', error);
        await this.ageSafely();
        this.record({ headerSec: null, outcome: 'decode_error', processedAtMs: this.now(), publishedAtMs: this.collector.lastPublishedAtMs, accepted: false }, null);
        return this.finish({ ...this.baseline('error', cold), recorded: 'batched' });
      }
    }

    let legacyKey: string | null = null;
    try {
      if (!this.state) await this.restore();
      await this.ensureAssets(this.now(), cold);
      const routes = await twinRoutes();
      const header = decoded?.headerTs ?? null;
      // Only the archival eligibility uses this earlier header value.
      const priorHeader = this.state?.headerTs ?? null;
      if (decoded !== null && header !== null && bytes && header !== priorHeader
        && (priorHeader === null || header >= priorHeader) && header * 1000 <= this.now() + FUTURE_TOLERANCE_S * 1000) {
        legacyKey = legacyFrameKey(header);
      }
      // Dependencies are settled. Select the newest state/clock and decide
      // and advance synchronously, so an ageing tick cannot be overwritten.
      const previous = this.state ?? emptyState();
      const nowMs = this.now();
      const refused: TickOutcome | null = header === null ? null
        : previous.headerTs !== null && header < previous.headerTs ? 'regressed'
          : header * 1000 > nowMs + FUTURE_TOLERANCE_S * 1000 ? 'future' : null;
      const unchanged = decoded === null || header === previous.headerTs;
      const nextValidator = responseEtag ?? (source === 'fixture' ? previous.etag : status === 304 ? etag : null);
      const result = this.advance({ ...previous, etag: refused ? previous.etag : nextValidator },
        refused || unchanged ? null : decoded, nowMs, routes, receivedAt);
      if (!refused && source === 'direct-zet') this.validatorSource = source;
      const publishedAt = result.publishedAtMs;
      const accepted = decoded !== null && refused === null && !unchanged;
      const processing: ProcessingOutcome = refused ?? (accepted ? 'accepted' : 'unchanged');
      this.collector.lastProcessingOutcome = processing;
      this.collector.lastPublishedAtMs = publishedAt;
      this.collector.lastGoodProcessingAtMs = publishedAt;
      this.collector.tripCount = result.tripIds;
      this.collector.unknownTripCount = result.unknownTrips;
      if (accepted) {
        this.collector.lastAcceptedHeaderSec = header;
        this.collector.lastProcessingError = null;
        this.collector.forceUnconditional = false;
        this.collector.metadataInvalid = false;
      }
      this.count('twin_processing', processing);
      this.record({ headerSec: header, outcome: processing, processedAtMs: publishedAt, publishedAtMs: publishedAt, accepted }, legacyKey);
      const outcome: TickOutcome = refused ?? (unchanged ? 'unchanged' : this.index !== null && result.tripIds > 0 && result.unknownTrips / result.tripIds > STALE_INDEX_SHARE ? 'stale_index' : 'ok');
      return this.finish({ ...this.baseline(outcome, cold), headerTs: result.state.headerTs, vehicles: Object.keys(result.state.tracks).length,
        newFixes: result.newFixes, evicted: result.evicted, unknownTrips: result.unknownTrips, recorded: 'batched', order: result.order,
        hindsightSamples: result.hindsightSamples, learned: result.learned, plan: result.plan });
    } catch (error) {
      this.processingFailure('engine_error', error);
      this.emptyPayload();
      this.record({ headerSec: decoded?.headerTs ?? null, outcome: 'engine_error', processedAtMs: this.now(), publishedAtMs: this.collector.lastPublishedAtMs, accepted: false }, legacyKey);
      return this.finish({ ...this.baseline('error', cold), recorded: 'batched' });
    }
  }

  /** Runs the engine's tick over a frame (or none), publishes, measures and
   *  counts. The one path every observation goes through. */
  private advance(
    prev: TwinState,
    feed: ReturnType<typeof decodeFeed> | null,
    nowMs: number,
    routes: ZetRoutes,
    receivedAtMs: number | null = null,
  ): { state: TwinState; publishedAtMs: number; newFixes: number; evicted: number; order: OrderReport | null; unknownTrips: number; tripIds: number; hindsightSamples: number; learned: TickReport['learned']; plan: PlanCountsByKind } {
    // The joins for every trip in view: the frame's trips plus the tracks already followed.
    const tripIds = new Set<string>();
    for (const track of Object.values(prev.tracks)) if (track.tripId !== null) tripIds.add(track.tripId);
    if (feed) for (const v of feed.vehicles) if (v.tripId) tripIds.add(v.tripId);
    const joins = this.joinsFor([...tripIds]);
    const unknownTrips = [...tripIds].filter((id) => !joins.has(id)).length;

    if (this.graphChanged) {
      // No index, arc, ordering witness or matcher accumulator from another
      // graph is evidence here. Rebuild from plain reports, oldest first,
      // before runTick can plan even a vehicle absent from the next feed.
      const running = new Set([...joins.values()].flatMap(join => join.service ? [join.service] : []));
      const tracks: TwinState['tracks'] = {};
      for (const old of Object.values(prev.tracks)) {
        const track = newTrack(old.id, old.routeId, old.tripId, old.kind);
        track.tripStartSec = old.tripStartSec;
        // A stand is plane positions and report times, no graph in it: a
        // new network must not publish every parked tram for half an hour.
        track.stand = old.stand ?? null;
        // So is a pull-in's bed: the trip it was carried to the end of.
        if (old.bedTripId !== undefined) track.bedTripId = old.bedTripId;
        const join = old.tripId === null ? undefined : joins.get(old.tripId);
        const prior = this.engine?.matcher.priorFor(join?.shapeId ?? null, old.routeId, join?.direction ?? null, join?.pathId ?? null);
        for (const report of old.fixes) {
          const { arc: _obsolete, ...fix } = report;
          if (this.engine && prior) {
            this.engine.matcher.matchFix(track, fix, prior, old.tripId === null ? null : prev.tripUpdates[old.tripId]?.stopId ?? null,
              { runningServices: running.size ? running : null });
          } else pushFix(track, fix);
        }
        tracks[old.id] = track;
      }
      prev = { ...prev, tracks, published: {}, pendingLearned: { ...emptyAggregates(), stops: prev.pendingLearned.stops } };
    }
    const result = runTick({ state: prev, feed, nowMs, joins, routes, engine: this.engine, validUntilMs: nextCollectorWakeAt(this.collector.poll, nowMs, this.phaseMs, this.intervalMs), expect: this.expect,
      releaseId: vehicleReleaseId(this.transitRelease, this.index, this.net) });
    // Reports stamped a day ahead (ZET's midnight defect) are a feed fault,
    // not a planner decision, so they stay out of `twin_plan` and its public
    // shares: one line per tick that refused any.
    if (result.rejectedFuture > 0) logInfo('twin_future_fixes', { count: result.rejectedFuture, headerTs: feed?.headerTs ?? undefined });
    // A change of the city's service state is one log line (U2).
    const before = prev.service?.state ?? 'unknown';
    const after = result.state.service.state;
    if (after !== before) logInfo('twin_service', { from: before, to: after, seen: result.state.service.last?.seen, expected: result.state.service.last?.expected });
    // What the tick learned joins the live aggregates the planner reads now,
    // and the pending hour in the state; on the first tick of the next hour
    // the touched partitions reach SQLite and the state's hour starts over.
    recordEvidence(this.learned, result.learned);
    // The rolling window the dwell table reads lives here, beside the
    // aggregates, for the same reason: the engine holds it by reference.
    for (const dwell of result.learned.dwells) pushDwellRecent(this.dwellRecent, dwell.stopId, dwell.atSec, dwell.seconds);
    // In place: the engine's dwell table closes over THIS object (F11).
    trimDwellRecent(this.dwellRecent, Math.floor(nowMs / 1000));
    // Keep identity in the SAME state as its arcs.
    Object.assign(result.state, { motionNetwork: this.engine?.net.graphHash ?? null });
    try {
      this.engine?.transitObservation?.checkpoint(result.state, feed, receivedAtMs ?? nowMs, () => {});
    } catch (error) {
      this.count('twin_measurement', 'episodes', 'failed');
      logError('twin_episode_measurement_failed', error);
    }
    this.state = result.state;
    this.payload = result.payload;
    this.lastShape = { hidden: result.hidden, operator: result.operator as unknown as Record<string, number> };
    const publishedAtMs = this.now();
    try {
      this.forecast.collect({
        issuedAtMs: publishedAtMs,
        frame: feed !== null && receivedAtMs !== null ? { feed, receivedAtMs } : null,
        state: result.state,
        published: new Set(result.payload.items.filter(item => item.id.startsWith('vehicle:')).map(item => item.id.slice(8))),
        engine: this.engine,
        routes,
        // The release verified against the assets this collector loaded.
        releaseId: transitReleaseId(this.transitRelease, this.index, this.net),
        deploymentId: this.env.CF_VERSION_METADATA?.id ?? null,
      });
    } catch (error) {
      this.count('twin_measurement', 'forecasts', 'failed');
      logError('twin_forecast_measurement_failed', error);
    }
    // An unavailable engine leaves reports unplaced; retry the rematch when
    // assets arrive, never resurrecting a retained old arc.
    if (this.engine) this.graphChanged = false;

    let hindsightSamples = 0;
    const unsigned = hindsightEntries(result.hindsight);
    for (const entry of unsigned) hindsightSamples += entry.count;
    // Summed over the hour in memory: the signed histogram and the ordering
    // register beside the hindsight, so none of them drifts from the others.
    for (const entry of [...unsigned, ...hindsightSignEntries(result.hindsightSign), ...orderEntries(result.order), ...planEntries(result.plan)]) {
      this.count(entry.event, entry.dim1, entry.dim2, entry.count);
    }
    return {
      state: result.state,
      publishedAtMs,
      newFixes: result.newFixes,
      evicted: result.evicted,
      order: result.order,
      unknownTrips,
      tripIds: tripIds.size,
      hindsightSamples,
      learned: { edges: result.learned.edges.length, dwells: result.learned.dwells.length, waits: result.learned.waits.length, passes: result.learned.passes.length },
      plan: result.plan,
    };
  }

  /** The static join per trip id, from the decoded index; none before it loads. */
  private joinsFor(tripIds: readonly string[]): Map<string, TripJoin> {
    const out = new Map<string, TripJoin>();
    if (!this.index) return out;
    for (const id of tripIds) {
      const record = this.index.tripsById.get(id);
      if (!record) continue;
      const pattern = this.index.patterns[record.pattern];
      if (!pattern) continue;
      const pathId = this.engine?.patternPathIds[record.pattern] ?? null;
      out.set(id, {
        direction: pattern.direction === 1 ? 1 : 0,
        headsign: pattern.headsign,
        shapeId: pattern.shape === '' ? null : pattern.shape,
        startSec: record.start,
        service: record.service,
        ...(pathId === null ? {} : { pathId }),
      });
    }
    return out;
  }

  /** Cold start: the checkpoint's fleet becomes memory (the assets load on
   *  the way). The tick or the ageing pass that asked for it plans next, on
   *  this state, exactly as the life before would have: a restore adds no
   *  re-plan of its own, so a twin evicted right after a checkpoint carries on
   *  as if it had not been (test/twin/eviction.workers.test.ts). */
  private async restore(): Promise<void> {
    if (this.state) return;
    if (this.restoreInFlight) return this.restoreInFlight;
    const work = this.restoreOnce();
    this.restoreInFlight = work;
    try { await work; }
    finally { if (this.restoreInFlight === work) this.restoreInFlight = null; }
  }

  private async restoreOnce(): Promise<void> {
    await this.loadCheckpointOnce();
    const saved = this.savedState;
    if (!saved) return;
    const loadAt = this.now();
    // A restore IS the cold start, whatever the tick that reached it thought.
    await this.ensureAssets(loadAt, true);
    if (this.state) return;
    this.savedState = null;
    const now = this.now();
    const stateNetwork = (saved as TwinState & { motionNetwork?: string | null }).motionNetwork;
    if (!this.net || stateNetwork !== this.net.graphHash) this.graphChanged = true;
    // The hour the last life had not flushed yet is knowledge too -- but its
    // EDGE and NODE keys name edges and junctions of the graph that life ran,
    // so if this one loaded a different graph (F8c) only the stop dwells carry
    // over. `published` goes the same way: the hindsight rings hold plans
    // indexed by the old artefact's path indices.
    const fromRow: TwinState = this.graphChanged
      ? { ...saved, pendingLearned: { ...emptyAggregates(), stops: saved.pendingLearned.stops }, published: {} }
      : saved;
    this.loadLearnedOnce();
    mergeAggregates(this.learned, fromRow.pendingLearned);
    // The rolling dwell window rides in the state whole (F11).
    const nowSec = Math.floor(now / 1000);
    const restored: DwellRecent = {};
    for (const [stopId, samples] of Object.entries(saved.dwellRecent ?? {})) {
      for (const [at, seconds] of samples) pushDwellRecent(restored, stopId, at, seconds);
    }
    // Into the object the engine already holds, never over it.
    for (const key of Object.keys(this.dwellRecent)) delete this.dwellRecent[key];
    Object.assign(this.dwellRecent, trimDwellRecent(restored, nowSec));
    const forState: DwellRecent = {};
    for (const [stopId, samples] of Object.entries(this.dwellRecent)) forState[stopId] = [...samples];
    this.state = { ...fromRow, dwellRecent: forState };
  }

  /** Loads the trip index and the network once, re-checks them hourly, and
   *  builds the engine when both are present. Never throws: a missing asset
   *  leaves the twin joining less or planning in the free plane. */
  private ensureAssets(now: number, coldStart: boolean): Promise<void> {
    if (this.assetsReady && now - this.assetsCheckedMs < INDEX_RECHECK_MS) return this.assetsReady;
    this.assetsCheckedMs = now;
    this.assetsReady = this.loadAssets(now, coldStart).catch((error) => {
      logError('twin_assets_failed', error);
    });
    return this.assetsReady;
  }

  private async loadAssets(now: number, coldStart: boolean): Promise<void> {
    const cold: ColdLoad = { networkMs: 0, indexMs: 0 };
    this.transitRelease = await twinTransitRelease(this.env);
    if (!this.expect) this.expect = await twinExpectSource(this.env)();
    if (!this.index) {
      const t0 = Date.now();
      this.index = await twinIndexSource(this.env)();
      cold.indexMs = Date.now() - t0;
    }
    if (!this.net) {
      const t0 = Date.now();
      this.net = await twinNetworkSource(this.env)();
      cold.networkMs = Date.now() - t0;
      // A rebuilt rail graph renumbers its edges (F8c), so everything keyed
      // by an edge index is about a different piece of track and goes. This
      // must happen BEFORE loadLearnedOnce reads the partitions.
      try {
        if (this.net) this.adoptGraph(this.net.graphHash);
      } catch (error) {
        this.readRefused(error);
      }
    }
    if (this.net && this.index && !this.engine) {
      this.loadLearnedOnce();
      // The owner's dwell defaults, read from the same ASSETS binding as the
      // two artefacts; a malformed file leaves the list empty, and says so.
      const overrides = await twinOverridesSource(this.env)();
      this.dwellOverrides = overrides.overrides;
      this.dwellOverridesError = overrides.error;
      // Once per load attempt, not once per tick (I3).
      if (overrides.error !== null) this.count('twin_tick', 'overrides_unreadable', coldStart ? 'cold' : 'warm');
      this.engine = createEngine(this.net, this.index, this.learned, { overrides: this.dwellOverrides, dwellRecent: this.dwellRecent });
      await this.wireObservation();
      this.coldLoad = cold;
      logInfo('twin_assets_loaded', { networkMs: cold.networkMs, indexMs: cold.indexMs, edges: this.net.edges.length, trips: this.index.tripsById.size, now });
    } else if (this.engine && !this.observation) {
      // The release check that found no verified release (or failed) at the
      // cold start is tried again with every hourly asset check.
      await this.wireObservation();
    }
  }

  /** Episode extraction and history delivery on the engine. Without a
   *  verified release, or when the check fails, the store the checkpoint
   *  brought stays saved (it rides on in the checkpoints) for the next try. */
  private async wireObservation(): Promise<void> {
    if (!this.engine) return;
    try {
      const store = await wireProductionObservations(this.env, this.engine, {
        salts: this.observationSalts(),
        restored: this.savedObservation,
        nowMs: this.now(),
        deliver: (delivery) => this.deliver(delivery),
        background: (promise) => this.ctx.waitUntil(promise),
        failure: () => this.count('twin_measurement', 'episodes', 'failed'),
      });
      if (!store) return;
      this.observation = store;
      this.savedObservation = null;
      store.onDropped = (month) => this.count('twin_history_dropped', month);
      store.onRefused = (month) => this.count('twin_history_refused', month);
      store.holdUntilCheckpointed = true;
    } catch (error) {
      this.count('twin_measurement', 'setup', 'failed');
      logError('twin_observation_setup_failed', error);
      if (isStorageLimit(error)) this.readRefused(error);
    }
  }

  private async deliver(delivery: HistoryDelivery): Promise<HistoryDeliveryAck> {
    try {
      const stub = historyStub(this.env, delivery.month) as unknown as { deliver(d: HistoryDelivery): Promise<HistoryDeliveryAck> };
      return await stub.deliver(delivery);
    } catch (error) {
      this.count('twin_measurement', 'history', 'failed');
      throw error;
    }
  }

  /** A new rail graph drops the partitions keyed by its edges and nodes. */
  private adoptGraph(graphHash: string): void {
    if (this.graphAdopted) return;
    const sql = this.ctx.storage.sql;
    const stored = learnedGraphHash(sql);
    this.graphAdopted = true;
    if (stored === graphHash) return;
    if (stored === null) {
      // Nothing learned under any graph yet: this one is simply recorded.
      try { metaSet(sql, 'graph_hash', graphHash); } catch (error) { this.noteStorageFailure('sql', error); }
      return;
    }
    let dropped = 0;
    try {
      this.ctx.storage.transactionSync(() => {
        dropped = dropGraphPartitions(this.ctx.storage);
        metaSet(sql, 'graph_hash', graphHash);
      });
    } catch (error) {
      // The partitions of the old graph are still there: this life must not read them.
      this.graphDropPending = true;
      this.noteStorageFailure('sql', error);
    }
    // Read late, after a refusal: everything in memory was learned on this graph already.
    if (!this.engine) {
      this.graphChanged = true;
      this.learned.edges = {};
    }
    logInfo('twin_graph_changed', { graph: graphHash, droppedPartitions: dropped });
  }

  /** The learned partitions into memory, once per life; later ticks add to it in place. Refused, the twin plans on the
   *  timetable and on what it learns itself, and flushes no partition before it has read them (flushStorage). */
  private loadLearnedOnce(): void {
    if (this.learnedLoaded) return;
    let fromTables: LearnedAggregates;
    try {
      if (this.net) this.adoptGraph(this.net.graphHash);
      fromTables = loadLearnedPartitions(this.ctx.storage.sql);
    } catch (error) {
      this.readRefused(error);
      return;
    }
    if (this.graphDropPending) {
      fromTables.edges = {};
      fromTables.nodes = {};
      fromTables.nodePasses = {};
    }
    this.learnedLoaded = true;
    if (this.engine) {
      // The engine holds this object's tables by reference.
      mergeAggregates(this.learned, fromTables);
      return;
    }
    // Anything already counted this life (a tick before the assets arrived) stays.
    mergeAggregates(fromTables, this.learned);
    this.learned.edges = fromTables.edges;
    this.learned.stops = fromTables.stops;
    this.learned.nodes = fromTables.nodes;
    this.learned.nodePasses = fromTables.nodePasses;
  }

  /**
   * The two F11 tables as /stats renders them: what every platform the twin
   * knows anything about is planned to hold a tram for, and where the rails
   * branch and how long a tram waits there. Read from the live engine, so an
   * operator sees what the planner is using right now and not an hourly
   * counter of it. Empty before the assets load.
   */
  async tables(nowSec?: number): Promise<TwinTables> {
    const at = nowSec ?? Math.floor(this.now() / 1000);
    const bands = zagrebBands(at);
    const collector = await this.health();
    if (!this.engine) return { at, dwell: [], junctions: [], overrides: 0, overridesError: this.dwellOverridesError, unmatched: [], collector };
    return {
      at,
      collector,
      dwell: this.engine.dwell.rows(at, bands.hourBand, bands.dayType),
      junctions: this.engine.junctions.rows(bands.hourBand, bands.dayType),
      overrides: this.dwellOverrides.length,
      overridesError: this.dwellOverridesError,
      unmatched: this.engine.dwell.unmatchedOverrides.map((entry) => ({ stop: entry.stop, route: entry.route ?? null })),
    };
  }

  /** What watching has taught the twin, for the statistics page: from memory, once a night (shared/stats/model-facts.ts). */
  modelFacts(): ModelFacts | null {
    return this.engine ? modelFacts(this.learned, this.engine.net, new Date(this.now()).toISOString()) : null;
  }

  /**
   * The live tables as the public report shows them (/statistika/): the
   * stops with the most measured stands and the costliest crossings, placed
   * on the map. Read-only, and without the owner's override text: that and
   * the unmatched entries stay on /stats.
   */
  async publicLive(nowSec?: number): Promise<LiveTables> {
    return shapeLive(await this.tables(nowSec), this.engine?.net ?? null);
  }

  // ---- test seams ------------------------------------------------------------

  /** The rolling dwell window as the twin holds it, for a restore test. */
  dwellRecentForTest(): DwellRecent {
    return this.dwellRecent;
  }

  /** The junction cells the twin holds, for a restore and graph-change test. */
  junctionCellsForTest(): { nodes: number; passes: number } {
    return { nodes: Object.keys(this.learned.nodes).length, passes: Object.keys(this.learned.nodePasses).length };
  }

  /** The static join per trip id, as the tick sees it. */
  joinsForTest(tripIds: readonly string[]): Record<string, TripJoin> {
    return Object.fromEntries(this.joinsFor(tripIds));
  }

  /** Simulates an eviction: memory gone, SQLite and R2 kept. */
  forgetForTest(): void {
    this.state = null;
    this.savedState = null;
    this.payload = null;
    this.warm = false;
    this.collector = emptyCollectorState();
    this.checkpointRead = null;
    this.tickInFlight = null;
    this.requestActive = false;
    this.restoreInFlight = null;
    this.ageInFlight = null;
    this.lastReport = null;
    this.assetsReady = null;
    this.assetsCheckedMs = 0;
    this.index = null;
    this.net = null;
    this.engine = null;
    this.expect = null;
    this.coldLoad = null;
    this.learned = emptyAggregates();
    this.learnedLoaded = false;
    this.dwellRecent = {};
    this.dwellOverrides = [];
    this.dwellOverridesError = null;
    this.graphChanged = false;
    this.graphDropPending = false;
    this.graphAdopted = false;
    this.storageBehind = false;
    this.catchUpAtMs = 0;
    this.forecast = new ForecastStore(this.ctx.storage.sql);
    this.observation = null;
    this.savedObservation = null;
    this.counters = new HourCounters();
    this.pendingRecord = null;
    this.recording = new RecordingBatch();
    this.lastStateBytes = 0;
    this.lastCheckpoint = null;
    this.lastShape = null;
    this.checkpointSlot = null;
    this.flushedHour = null;
    this.storageFailure = null;
    this.lastAlarmAtMs = 0;
    this.armedAtMs = null;
    this.flushMark = readFlushMark(this.ctx.storage.sql);
    this.metricsBatch = null;
  }

  /** The flush mark as `meta` holds it. */
  flushMarkForTest(): FlushMark {
    return readFlushMark(this.ctx.storage.sql);
  }

  /** Everything the hour boundary would write, now (a test reading the tables). */
  async flushForTest(): Promise<void> {
    await this.counters.flushNow((rows) => this.sendCounters(rows), this.now());
    this.flushStorage(this.now());
  }

  /** The counters summed in memory and not yet sent. */
  countersForTest(): HourCounterRow[] {
    return this.counters.rows();
  }

  /** The history store's deliveries waiting for an acknowledgement. */
  pendingDeliveriesForTest(): readonly HistoryDelivery[] {
    return this.observation?.pendingDeliveries() ?? [];
  }

  /** What the twin has learned, for a test: cells per table and the median
   *  edge time per edge over every band and day type. */
  learnedForTest(): { edgeKeys: number; stopKeys: number; edgeMedians: Record<number, number> } {
    const perEdge = new Map<number, number[]>();
    for (const [key, h] of Object.entries(this.learned.edges)) {
      const parsed = parseKey(key);
      if (!parsed) continue;
      const edge = Number(parsed.id);
      perEdge.set(edge, mergeHistograms(perEdge.get(edge) ?? emptyHistogram(), h));
    }
    const edgeMedians: Record<number, number> = {};
    for (const [edge, h] of perEdge) {
      const median = histogramMedian(h);
      if (median !== null) edgeMedians[edge] = median;
    }
    return { edgeKeys: Object.keys(this.learned.edges).length, stopKeys: Object.keys(this.learned.stops).length, edgeMedians };
  }

  lastReportForTest(): TickReport | null {
    return this.lastReport;
  }

  coldLoadForTest(): ColdLoad | null {
    return this.coldLoad;
  }
}

// Kept for importers of the histogram parser through this module.
export { parseHistogram };
