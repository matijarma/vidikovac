// TwinDO: the one observer of ZET's realtime feed and the one place the
// motion engine runs. A singleton that wakes on its own alarm every 10 s in
// step with the feed's republish, fetches the frame once with a conditional
// GET, hands it to the engine's tick (worker/twin/tick.ts: match, speed,
// plan, laws, hindsight), remembers the fleet in a state row so an eviction
// between two alarms loses nothing, records the raw bytes for replay, counts
// its own hindsight into MetricsDO, and publishes one payload the feed
// pipeline serves from its per-colo cache (worker/feed/modules/zet-rt.ts
// asks `publish()`). Owner decision D1: the engine lives here, on the
// server, so every viewer sees one world and the first frame of a fresh page
// already moves.
//
// Alarm discipline (the reviewer's A6): alarms are at-least-once and may run
// late, and the object may be evicted between two of them. So `alarm()` arms
// the next alarm before it does anything, never throws (a throwing alarm is
// retried with backoff and would double-fetch), keys a tick by the feed's
// header time (a repeat is "no new evidence", but still a re-plan), refuses
// to fetch twice within the floor, and rebuilds its memory from the last
// state row on a cold start. The static assets (index, network) load lazily
// behind memoised, never-throwing promises; a tick without them still
// publishes free-plane plans rather than nothing.

import { DurableObject } from 'cloudflare:workers';
import { RECOVERY_UUID, RecoveryMaintenance, sourceId } from '../recovery/access';
import { parseSnapshotReceipt, receiptKey, verifyBaselineReceipt } from '../recovery/receipt';
import { activateLearningBaseline, cleanLearningState, kvMarker, reconcileLearningEpoch, replayActivation, storedBaseline, type ActivationResult, type BaselineIdentity } from '../twin/learning-baseline';
import type { OrderReport } from '../../shared/motion/order';
import { emptyPlanCountsByKind, FUTURE_TOLERANCE_S, PLAN_EVENTS, type PlanCountsByKind } from '../../shared/motion/plan';
import type { ExpectIndex } from '../../shared/motion/expect';
import type { GraphNetwork } from '../../shared/motion/network';
import type { TripIndex } from '../../shared/motion/trips';
import type { Env } from '../env';
import type { TwinTickDim } from '../protocol';
import type { FeedPayload } from '../feed/payload';
import { type ZetRoutes } from '../feed/modules/zet-routes';
import { logError, logInfo } from '../log';
import { metricsStub, recordMetric } from '../metrics';
import type { MetricsEntry } from '../metrics-do';
import { createEngine, type Engine } from '../twin/engine';
import { shapeLive } from '../stats/public';
import type { LiveTables } from '../../shared/statistika';
import { patternPathResolver, zagrebBands, type PatternPathResolver } from '../../shared/motion/times';
import { decodeFeed } from '../twin/feed-decode';
import { BUCKETS, horizonKey, type HindsightCounts, type HindsightSignCounts, HORIZONS_S, SIGN_BUCKETS } from '../../shared/motion/hindsight';
import { emptyAggregates, emptyHistogram, histogramMedian, isEmptyAggregates, mergeAggregates, mergeHistograms, parseKey, recordEvidence, type LearnedAggregates } from '../../shared/motion/learn';
import { pushDwellRecent, trimDwellRecent, type DwellOverride, type DwellRecent, type DwellRow } from '../../shared/motion/dwell';
import type { JunctionRow } from '../../shared/motion/junction';
import { indexRowsFromIndex } from '../twin/index-load';
import {
  INDEX_RECHECK_MS,
  LEARN_FLUSH_MS,
  adoptGraph,
  ensureSchema,
  flushDwellRecent,
  flushLearned,
  indexCheckedAt,
  indexFeedVersion,
  indexNeedsBackfill,
  learnFlushedAt,
  learnedGraphHash,
  loadDwellRecent,
  loadLatestState,
  loadLearned,
  lookupTrips,
  markIndexChecked,
  markLearnFlushed,
  replaceIndex,
  saveState,
} from '../twin/persist';
import { buildPayload, type TripJoin } from '../twin/publish';
import { recordFrame, recordAcquisition, recordProcessing, RecordingBudget, type AcquisitionReceipt, type RecordOutcome } from '../twin/record';
import { UpstreamError, parseRetryAfter } from '../feed/http';
import { AGE_INTERVAL_MS, beginPoll, nextCollectorWakeAt, pollDue, pollFailed, pollSucceeded } from '../twin/poll';
import { collectorHealth, emptyCollectorState, loadCollectorState, saveCollectorState, type CollectorState, type ProcessingOutcome } from '../twin/collector-state';
import type { CollectorHealth } from '../../shared/collector-health';
import { FEED_VERSION } from '../../app/src/motion/network-meta';
import { twinExpectSource, twinIndexSource, twinNetworkSource, twinOverridesSource, twinUpstream, twinRecordingBucket, twinRoutes, twinTransitRelease } from '../twin/seams';
import { twinTransitIdentity, vehicleReleaseId, type TwinTransitIdentity } from '../twin/transit-identity';
import type { TransitReleaseState } from '../city/transit-release';
import { emptyState, type TwinState } from '../twin/state';
import { runTick } from '../twin/tick';
import { collectForecasts, readForecastAccuracy } from '../twin/forecast-store';
import type { ForecastAccuracy, ForecastMode } from '../../shared/forecast-measurement';
import { transitReleaseId } from '../twin/transit-release';
import { wireProductionObservations } from '../twin/transit-production';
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
 *  live in protocol.ts's TWIN_TICK_DIMS. */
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
  recorded: RecordOutcome | 'unchanged';
  order: OrderReport | null;
  /** Graded fixes this tick, summed over horizons. */
  hindsightSamples: number;
  /** Bytes of the state row written this tick. */
  stateBytes: number;
  /** Evidence mined this tick (C1, F11): cruise samples per edge, standing
   *  samples per stop, junction waits and the node passes beside them. */
  learned: { edges: number; dwells: number; waits: number; passes: number };
  /** True when this tick flushed the pending aggregates into SQLite (once a minute). */
  learnedFlushed: boolean;
  /** What the planner had to intervene about this tick, by kind (F11). */
  plan: PlanCountsByKind;
}

/** What the cold start cost: decoding the two static assets, in milliseconds. */
export interface ColdLoad {
  networkMs: number;
  indexMs: number;
}

/** The singleton in production; a test names its own object so no state
 *  or alarm leaks from one test into the next within a file. */
export function twinStub(env: Env, name: string = TWIN_DO_NAME): DurableObjectStub<TwinDO> {
  const namespace = env.TWIN_DO as DurableObjectNamespace<TwinDO>;
  return namespace.get(namespace.idFromName(name));
}

/** The histogram as one batched metrics write: one entry per (horizon, bucket) with its count. */
function hindsightEntries(counts: HindsightCounts): MetricsEntry[] {
  const entries: MetricsEntry[] = [];
  for (const horizon of HORIZONS_S) {
    for (const bucket of BUCKETS) {
      const count = counts[horizon][bucket];
      if (count > 0) entries.push({ event: 'twin_hindsight', dim1: horizonKey(horizon), dim2: bucket, count });
    }
  }
  return entries;
}

/** The signed histogram (F7), written in the same batch as the unsigned one. */
function hindsightSignEntries(counts: HindsightSignCounts): MetricsEntry[] {
  const entries: MetricsEntry[] = [];
  for (const horizon of HORIZONS_S) {
    for (const bucket of SIGN_BUCKETS) {
      const count = counts[horizon][bucket];
      if (count > 0) entries.push({ event: 'twin_hindsight_sign', dim1: horizonKey(horizon), dim2: bucket, count });
    }
  }
  return entries;
}

/** The planner's own interventions this tick (F11) as metric cells: the
 *  published floor under a noisy anchor, a junction wait booked, a stand the
 *  D8 fix kept at its platform, and an ETA bound the planner refused to
 *  believe. Counters like the register's -- a tick's events, which MetricsDO
 *  sums over the hour. */
function planEntries(counts: PlanCountsByKind | null): MetricsEntry[] {
  if (!counts) return [];
  const entries: MetricsEntry[] = [];
  for (const kind of ['tram', 'bus'] as const) {
    for (const event of PLAN_EVENTS) {
      if (counts[kind][event] > 0) entries.push({ event: 'twin_plan', dim1: event, dim2: kind, count: counts[kind][event] });
    }
  }
  return entries;
}

/** The ordering register's pass as metric cells (E3): one entry per counter
 *  that moved, in the same batched write as the hindsight histograms.
 *
 *  `report.relations` is deliberately NOT among them. It is a gauge -- how
 *  many relations stand at the end of this pass -- and MetricsDO sums what it
 *  is given over the hour, which would make "relations" a meaningless running
 *  total of a standing count. The deltas (`established` and `dropped`) are
 *  what a counter can honestly carry; the standing count is derivable from
 *  them and is on the tick report either way. */
function orderEntries(report: OrderReport | null): MetricsEntry[] {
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

/** The learning epoch as the private admin route reports it. */
export type LearningBaselineStatus =
  | { status: 'legacy' }
  | { status: 'active'; epoch: number; method: string; activatedAt: number; snapshotId: string | null; quarantines: number };

/** What an activation request answers: the epoch, and whether this request created it. */
export type LearningBaselineActivation = Extract<LearningBaselineStatus, { status: 'active' }> & { created: boolean };

/** Refusals cross RPC as data (as recovery maintenance does), never as thrown errors. */
export type LearningBaselineOutcome = { ok: true; value: LearningBaselineActivation } | { ok: false; error: string };

export class TwinDO extends DurableObject<Env> {
  private readonly recovery: RecoveryMaintenance;
  private state: TwinState | null = null;
  private payload: FeedPayload | null = null;
  private warm = false;
  private collector: CollectorState = emptyCollectorState();
  private collectorLoaded = false;
  private tickInFlight: Promise<TickReport> | null = null;
  private requestActive = false;
  private cutoverPaused = false;
  private readonly initialized: Promise<void>;
  private readonly recordingBudget = new RecordingBudget();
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
  /** Built on first use from the loaded network, for the SQLite join path. */
  private pathResolver: PatternPathResolver | null = null;
  private coldLoad: ColdLoad | null = null;
  /** Everything learned so far: the tables plus the unflushed minute; the engine's times read it live (C1). */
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
  /** The active learning epoch (learning-baseline.ts), null before any activation. */
  private epoch: BaselineIdentity | null = null;
  /** Bumped by an activation, so a restore that awaited across one re-reads its row. */
  private learningGeneration = 0;
  /** The deployed transit release, read with the assets (Wave 2): its id rides
   *  on every published vehicle while the loaded artefacts are its own. */
  private transitRelease: TransitReleaseState | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.recovery = new RecoveryMaintenance(ctx, env, 'twin');
    this.initialized = ctx.blockConcurrencyWhile(async () => {
      this.cutoverPaused = (await ctx.storage.get<boolean>('old-cutover-acquisition-paused')) === true;
      if (this.recovery.preserveImportedStorage) return;
      ensureSchema(ctx.storage.sql);
      // Before anything reads the learned tables: tables restored from an
      // older world than this object has activated are quarantined again.
      this.epoch = reconcileLearningEpoch(ctx.storage, kvMarker(ctx.storage), this.now());
      this.loadCollector();
    });
  }

  /** Wall clock; a method so tests can pin it with vi.spyOn. */
  now(): number {
    return Date.now();
  }

  /** The current payload for the feed pipeline. The first reader ever pays
   *  for one inline tick; every later reader gets what the alarm produced. */
  async publish(): Promise<FeedPayload> {
    this.recovery.assertRuntimeActive();
    await this.ensureRunning();
    if (this.cutoverPaused) {
      if (!this.payload) this.emptyPayload();
      return this.decoratePayload(this.payload!);
    }
    if (!this.payload) await this.tick();
    else if (this.now() - (this.collector.lastPublishedAtMs ?? 0) >= AGE_INTERVAL_MS) await this.ageSafely();
    if (!this.payload) this.emptyPayload();
    return this.decoratePayload(this.payload!);
  }

  /** The transit release this deployment serves and what the twin loaded, for
   *  the readiness contract. Read-only: reads ASSETS, never the upstream. */
  async transitIdentity(): Promise<TwinTransitIdentity> {
    this.recovery.assertRuntimeActive();
    const state = await twinTransitRelease(this.env);
    return twinTransitIdentity(this.env.CF_VERSION_METADATA?.id ?? null, state, this.index, this.net);
  }

  /** Recent position accuracy, for one mode. Does not load planner assets or fetch ZET. */
  forecastAccuracy(mode: ForecastMode, sinceDay: string, untilDay: string): ForecastAccuracy {
    this.recovery.assertRuntimeActive();
    return readForecastAccuracy(this.ctx.storage.sql, mode, sinceDay, untilDay, this.now());
  }

  /** Read-only: no source request, alarm write, restore or model execution. */
  health(): CollectorHealth {
    this.recovery.assertRuntimeActive();
    this.loadCollector();
    return collectorHealth(this.collector, this.now(), this.requestActive, this.env.CF_VERSION_METADATA?.id ?? null);
  }

  /** The learning epoch, for the private admin route. Read-only. */
  learningBaseline(): LearningBaselineStatus {
    this.recovery.assertRuntimeActive();
    if (!this.epoch) return { status: 'legacy' };
    const quarantines = this.ctx.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM learning_quarantines').one().n;
    return this.baselineView(this.epoch, quarantines);
  }

  /**
   * The explicit learning-baseline activation (W2.1), reached only through
   * the Access-gated admin route after its deployment-readiness check. The
   * receipt is rechecked against the snapshot ledgers themselves; the network
   * awaits all precede one synchronous transaction, and the decision is taken
   * on the storage as it stands after them. The same key and receipt replay
   * the same answer; anything else after an activation is refused.
   */
  async activateLearningBaseline(value: unknown, requestKey: string): Promise<LearningBaselineOutcome> {
    try {
      return { ok: true, value: await this.activateOnce(value, requestKey) };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      // Refusals are code-shaped; anything else (a storage failure that
      // rolled the transaction back) is logged and reported generically.
      if (/^[a-z][a-z-]{1,80}$/.test(message)) return { ok: false, error: message };
      logError('learning_baseline_failed', error);
      return { ok: false, error: 'baseline-activation-failed' };
    }
  }

  private async activateOnce(value: unknown, requestKey: string): Promise<LearningBaselineActivation> {
    this.recovery.assertRuntimeActive();
    if (!this.ctx.id.equals(sourceId(this.env, 'twin'))) throw new Error('baseline-source-forbidden');
    if (typeof requestKey !== 'string' || !RECOVERY_UUID.test(requestKey)) throw new Error('baseline-request-key-invalid');
    const receipt = parseSnapshotReceipt(value);
    if (!receipt) throw new Error('baseline-receipt-invalid');
    const request = { receipt: receiptKey(receipt), requestKey };
    // A retry also repairs a key-value marker that is missing or behind.
    this.syncEpochWithStorage(true);
    if (this.epoch) return this.activationView(replayActivation(this.epoch, request));
    const captured = await verifyBaselineReceipt(this.env, receipt, this.now(), await this.recovery.status(receipt.snapshotId));
    // A concurrent request may have activated during those awaits.
    this.syncEpochWithStorage(true);
    if (this.epoch) return this.activationView(replayActivation(this.epoch, request));
    // The snapshot must be a rollback point of THIS world: captured before
    // any activation and under the rail graph the tables are keyed by now.
    if (captured.learningBaseline !== null || captured.graphHash !== learnedGraphHash(this.ctx.storage.sql)) throw new Error('baseline-snapshot-context-changed');
    let result: ActivationResult;
    try {
      result = activateLearningBaseline(this.ctx.storage, kvMarker(this.ctx.storage), this.now(), request);
    } catch (error) {
      // Synchronously, before anything else can run: should the epoch have
      // committed after all, memory adopts it rather than keep legacy state.
      this.syncEpochWithStorage();
      throw error;
    }
    // Adopt unless memory already holds this epoch (adoption clears memory).
    if ((this.epoch as BaselineIdentity | null)?.epoch !== result.identity.epoch) this.adoptBaseline(result.identity);
    return this.activationView(result);
  }

  /**
   * Memory never runs behind a committed epoch. Called synchronously at every
   * decision that reads or writes learned state (a tick, an ageing pass, a
   * restore, an activation): one `meta` read, and only when SQL holds a newer
   * epoch than memory does memory adopt it -- dropping its node/dwell minute,
   * aggregates and dwell window -- and the key-value marker get repaired.
   */
  private syncEpochWithStorage(repairMarker = false): void {
    const stored = storedBaseline(this.ctx.storage.sql);
    const behind = stored !== null && (this.epoch === null || this.epoch.epoch < stored.epoch);
    if (behind) this.adoptBaseline(stored);
    if (!behind && !repairMarker) return;
    try {
      const identity = reconcileLearningEpoch(this.ctx.storage, kvMarker(this.ctx.storage), this.now());
      if (identity && this.epoch?.epoch !== identity.epoch) this.adoptBaseline(identity);
    } catch (error) {
      // The `meta` epoch already governs memory; the marker is repaired on the next attempt.
      logError('learning_epoch_reconcile_failed', error);
    }
  }

  /** Memory follows the committed quarantine, in place: the engine's dwell
   *  and junction tables read these very objects. Edge times stay. */
  private adoptBaseline(identity: BaselineIdentity): void {
    this.epoch = identity;
    this.learningGeneration++;
    this.learned.stops = {};
    this.learned.nodes = {};
    this.learned.nodePasses = {};
    for (const stop of Object.keys(this.dwellRecent)) delete this.dwellRecent[stop];
    // Optional experiments must be explicitly rebuilt for the committed epoch.
    // Drop every shared reference before another planner or checkpoint can run.
    if (this.engine?.episodePlanning) this.engine.episodePlanning.learning.cells = {};
    if (this.engine?.transitObservation?.learning) this.engine.transitObservation.learning.cells = {};
    if (this.engine) {
      this.engine.episodePlanning = undefined;
      if (this.engine.transitObservation) this.engine.transitObservation.learning = null;
    }
    if (this.state) this.state = cleanLearningState(this.state, identity.epoch);
  }

  private baselineView(identity: BaselineIdentity, quarantines: number): Extract<LearningBaselineStatus, { status: 'active' }> {
    let snapshotId: string | null = null;
    try { snapshotId = parseSnapshotReceipt(JSON.parse(identity.receipt))?.snapshotId ?? null; } catch { snapshotId = null; }
    return { status: 'active', epoch: identity.epoch, method: identity.method, activatedAt: identity.activatedAt, snapshotId, quarantines };
  }

  private activationView(result: ActivationResult): LearningBaselineActivation {
    const quarantines = this.ctx.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM learning_quarantines').one().n;
    return { ...this.baselineView(result.identity, quarantines), created: result.created };
  }

  private loadCollector(): void {
    if (this.collectorLoaded) return;
    this.collector = loadCollectorState(this.ctx.storage.sql, this.now());
    this.collectorLoaded = true;
  }

  private persistCollector(): void { saveCollectorState(this.ctx.storage.sql, this.collector); }

  private decoratePayload(payload: FeedPayload): FeedPayload {
    const health = collectorHealth(this.collector, this.now(), this.requestActive, this.env.CF_VERSION_METADATA?.id ?? null);
    const source = payload.sources?.zet;
    if (!source) return payload;
    const { fetchedAt: _oldTickClock, ...rest } = source;
    return { ...payload, sources: { ...payload.sources, zet: { ...rest, collector: health,
      ...(health.lastHttpSuccessAtMs === null ? {} : { fetchedAt: new Date(health.lastHttpSuccessAtMs).toISOString() }) } } };
  }

  /** The watchdog only restores the ageing alarm; the persisted poll deadline remains authoritative. */
  async ensureRunning(): Promise<void> {
    await this.initialized;
    if (this.cutoverPaused) return;
    this.recovery.assertRuntimeActive();
    this.loadCollector();
    this.persistCollector();
    if ((await this.ctx.storage.getAlarm()) === null && !this.cutoverPaused) await this.ctx.storage.setAlarm(nextCollectorWakeAt(this.collector.poll, this.now()));
  }

  async alarm(): Promise<void> {
    if (this.recovery.inert || this.cutoverPaused) return;
    this.loadCollector();
    await this.ctx.storage.setAlarm(this.now() + AGE_INTERVAL_MS);
    try {
      // A slow acquisition/storage write must not stop expiry of old pins.
      if (this.tickInFlight) await this.ageSafely();
      else await this.tick();
    } catch (error) {
      this.processingFailure('engine_error', error);
      this.emptyPayload();
      this.persistCollector();
      logError('twin_tick_failed', error);
    }
  }

  /** OLD-only operator cutover. No automatic re-enable. Read the cooldown only after the last request settles. */
  async pauseCollectionForCutover() {
    await this.initialized;
    this.cutoverPaused = true;
    const pending = this.tickInFlight;
    await this.ctx.storage.put('old-cutover-acquisition-paused', true);
    await pending;
    await this.ctx.storage.deleteAlarm();
    const health = this.health();
    return { ...health, paused: true as const };
  }

  /** All acquisition entrypoints share one in-flight request and one persisted reservation. */
  async tick(): Promise<TickReport> {
    await this.initialized;
    if (this.cutoverPaused) return this.baseline('deferred', !this.state);
    this.recovery.assertRuntimeActive();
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
      hindsightSamples: 0, stateBytes: 0, learned: { edges: 0, dwells: 0, waits: 0, passes: 0 }, learnedFlushed: false,
      plan: emptyPlanCountsByKind() };
  }

  private async finish(report: TickReport): Promise<TickReport> {
    this.lastReport = report;
    this.persistCollector();
    if (this.payload) this.payload = this.decoratePayload(this.payload);
    if (!this.cutoverPaused) await this.ctx.storage.setAlarm(nextCollectorWakeAt(this.collector.poll, this.now()));
    recordMetric(this.env, 'twin_tick', report.outcome, report.cold ? 'cold' : 'warm');
    return report;
  }

  private processingFailure(outcome: 'decode_error' | 'engine_error', error: unknown): void {
    this.collector.lastProcessingOutcome = outcome;
    this.collector.lastProcessingError = outcome;
    this.collector.forceUnconditional = true;
    this.persistCollector();
    recordMetric(this.env, 'twin_processing', outcome);
    logError(`twin_${outcome}`, error);
  }

  private emptyPayload(): void {
    const now = this.now();
    this.payload = { items: [], validUntil: new Date(nextCollectorWakeAt(this.collector.poll, now)).toISOString(),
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
      if (!this.state) await this.restore();
      await this.ensureAssets(this.now(), !this.warm);
      const routes = await twinRoutes();
      this.syncEpochWithStorage();
      const result = this.advance(this.state ?? emptyState(), null, this.now(), routes);
      this.collector.lastPublishedAtMs = result.publishedAtMs;
      this.collector.lastProcessingOutcome = 'aged';
      this.persistCollector();
      return result;
    } catch (error) {
      this.processingFailure('engine_error', error);
      this.emptyPayload();
      this.persistCollector();
      return null;
    }
  }

  private async capture(receipt: AcquisitionReceipt, bytes?: Uint8Array): Promise<string> {
    const result = await recordAcquisition(twinRecordingBucket(this.env), receipt, bytes, this.recordingBudget, promise => this.ctx.waitUntil(promise));
    this.collector.rawRecording = result.raw;
    this.collector.receiptRecording = result.receipt;
    this.collector.recordingIssue = result.issue;
    this.persistCollector();
    return result.base;
  }

  private async tickOnce(): Promise<TickReport> {
    this.loadCollector();
    const cold = !this.warm;
    this.warm = true;
    if (!pollDue(this.collector.poll, this.now())) {
      const aged = await this.ageSafely();
      return this.finish({ ...this.baseline('deferred', cold), ...(aged ? { evicted: aged.evicted, vehicles: Object.keys(aged.state.tracks).length } : {}) });
    }

    // Read only the validator before acquisition. Asset loading/model restore
    // happens AFTER raw capture, so a broken engine cannot stop the archive.
    const saved = this.state === null
      ? this.ctx.storage.sql.exec<{ etag: string | null }>('SELECT etag FROM state ORDER BY tick_at DESC LIMIT 1').toArray()[0]
      : null;
    const etag = this.collector.forceUnconditional ? null : this.state?.etag ?? saved?.etag ?? null;
    const attemptedAt = this.now();
    this.collector.poll = beginPoll(this.collector.poll, attemptedAt);
    // There is no await between the durable reservation and request start.
    this.persistCollector();
    let response: Response;
    let bytes: Uint8Array | undefined;
    let responseAt: number | null = null;
    let receivedAt: number | null = null;
    let status: number | null = null;
    try {
      this.requestActive = true;
      response = await twinUpstream()(etag);
      responseAt = this.now();
      status = response.status;
      if (!response.ok && status !== 304) throw new UpstreamError(`upstream ${status} ${response.statusText}`, {
        kind: 'http', status, retryAfterAtMs: parseRetryAfter(response.headers.get('retry-after'), responseAt), attemptedAtMs: attemptedAt, receivedAtMs: responseAt });
      // A header is not a complete response. Body failures must continue
      // the existing failure streak rather than reset it to30s each time.
      this.collector.poll = { ...this.collector.poll, lastResponseAtMs: responseAt, lastHttpStatus: status };
      if (status !== 304) {
        bytes = new Uint8Array(await response.arrayBuffer());
        receivedAt = this.now();
        this.collector.lastReceivedAtMs = receivedAt;
      }
      this.collector.poll = pollSucceeded(this.collector.poll, status, receivedAt ?? responseAt);
      this.requestActive = false;
    } catch (error) {
      this.requestActive = false;
      const at = this.now();
      const failure = error instanceof UpstreamError ? error : null;
      const outcome = failure?.kind === 'http' ? failure.status === 429 ? 'rate_limited' : 'http_error'
        : failure?.kind === 'timeout' || (error instanceof Error && error.name === 'TimeoutError') ? 'timeout' : 'network_error';
      const httpStatus = failure?.kind === 'http' ? failure.status : null;
      this.collector.poll = pollFailed(this.collector.poll, outcome, at, httpStatus, failure?.retryAfterAtMs ?? null, Math.random());
      this.persistCollector();
      recordMetric(this.env, 'twin_acquisition', outcome, String(httpStatus ?? status ?? 'none'));
      const base = await this.capture({ version: 1, sourceObjectId: this.ctx.id.toString(), sequence: this.collector.poll.sequence,
        attemptedAtMs: attemptedAt, responseAtMs: httpStatus === null ? responseAt : at, receivedAtMs: null, httpStatus: httpStatus ?? status,
        outcome, nextFetchAtMs: this.collector.poll.nextFetchAtMs, retryAfterAtMs: this.collector.poll.retryAfterAtMs, artifactFeedVersion: FEED_VERSION });
      const aged = await this.ageSafely();
      await recordProcessing(twinRecordingBucket(this.env), base, { headerSec: this.state?.headerTs ?? null, outcome: aged ? 'aged' : 'engine_error', processedAtMs: this.now(), publishedAtMs: this.collector.lastPublishedAtMs, accepted: false }, this.recordingBudget, promise => this.ctx.waitUntil(promise));
      return this.finish({ ...this.baseline('error', cold), ...(aged ? { evicted: aged.evicted, vehicles: Object.keys(aged.state.tracks).length } : {}) });
    }

    this.persistCollector();
    recordMetric(this.env, 'twin_acquisition', status === 304 ? 'not_modified' : 'http_success', String(status));
    const base = await this.capture({ version: 1, sourceObjectId: this.ctx.id.toString(), sequence: this.collector.poll.sequence,
      attemptedAtMs: attemptedAt, responseAtMs: responseAt, receivedAtMs: receivedAt, httpStatus: status,
      outcome: this.collector.poll.lastOutcome, nextFetchAtMs: this.collector.poll.nextFetchAtMs, retryAfterAtMs: null, artifactFeedVersion: FEED_VERSION }, bytes);
    let decoded: ReturnType<typeof decodeFeed> | null = null;
    if (bytes) {
      try {
        decoded = decodeFeed(bytes);
        if (decoded.headerTs === null) throw new Error('missing-feed-header-timestamp');
        this.collector.lastObservedHeaderSec = decoded.headerTs;
      } catch (error) {
        this.processingFailure('decode_error', error);
        await this.ageSafely();
        await recordProcessing(twinRecordingBucket(this.env), base, { headerSec: null, outcome: 'decode_error', processedAtMs: this.now(), publishedAtMs: this.collector.lastPublishedAtMs, accepted: false }, this.recordingBudget, promise => this.ctx.waitUntil(promise));
        return this.finish(this.baseline('error', cold));
      }
    }

    let recorded: RecordOutcome | 'unchanged' = 'unchanged';
    try {
      if (!this.state) await this.restore();
      await this.ensureAssets(this.now(), cold);
      const header = decoded?.headerTs ?? null;
      // Only the archival eligibility uses this earlier header value. Never
      // retain a TwinState across an R2 or dependency await.
      const priorHeader = this.state?.headerTs ?? null;
      if (decoded !== null && header !== null && bytes && header !== priorHeader
        && (priorHeader === null || header >= priorHeader) && header * 1000 <= this.now() + FUTURE_TOLERANCE_S * 1000) {
        recorded = await recordFrame(twinRecordingBucket(this.env), header, bytes, this.recordingBudget, promise => this.ctx.waitUntil(promise));
      }
      const routes = await twinRoutes();
      // Dependencies are settled. Select the newest state/clock and decide
      // and advance synchronously, so an ageing tick cannot be overwritten.
      this.syncEpochWithStorage();
      const previous = this.state ?? emptyState();
      const nowMs = this.now();
      const refused: TickOutcome | null = header === null ? null
        : previous.headerTs !== null && header < previous.headerTs ? 'regressed'
          : header * 1000 > nowMs + FUTURE_TOLERANCE_S * 1000 ? 'future' : null;
      const unchanged = decoded === null || header === previous.headerTs;
      const result = this.advance({ ...previous, etag: refused ? previous.etag : response.headers.get('etag') ?? previous.etag },
        refused || unchanged ? null : decoded, nowMs, routes, receivedAt);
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
      recordMetric(this.env, 'twin_processing', processing);
      this.persistCollector();
      await recordProcessing(twinRecordingBucket(this.env), base, { headerSec: header, outcome: processing, processedAtMs: publishedAt, publishedAtMs: publishedAt, accepted }, this.recordingBudget, promise => this.ctx.waitUntil(promise));
      const outcome: TickOutcome = refused ?? (unchanged ? 'unchanged' : this.index !== null && result.tripIds > 0 && result.unknownTrips / result.tripIds > STALE_INDEX_SHARE ? 'stale_index' : 'ok');
      return this.finish({ ...this.baseline(outcome, cold), headerTs: result.state.headerTs, vehicles: Object.keys(result.state.tracks).length,
        newFixes: result.newFixes, evicted: result.evicted, unknownTrips: result.unknownTrips, recorded, order: result.order,
        hindsightSamples: result.hindsightSamples, stateBytes: result.stateBytes, learned: result.learned, learnedFlushed: result.learnedFlushed, plan: result.plan });
    } catch (error) {
      this.processingFailure('engine_error', error);
      this.emptyPayload();
      await recordProcessing(twinRecordingBucket(this.env), base, { headerSec: decoded?.headerTs ?? null, outcome: 'engine_error', processedAtMs: this.now(), publishedAtMs: this.collector.lastPublishedAtMs, accepted: false }, this.recordingBudget, promise => this.ctx.waitUntil(promise));
      return this.finish({ ...this.baseline('error', cold), recorded });
    }
  }

  /** Runs the engine's tick over a frame (or none), publishes, persists,
   *  counts the hindsight. The one path every observation goes through. */
  private advance(
    prev: TwinState,
    feed: ReturnType<typeof decodeFeed> | null,
    nowMs: number,
    routes: ZetRoutes,
    receivedAtMs: number | null = null,
  ): { state: TwinState; publishedAtMs: number; newFixes: number; evicted: number; order: OrderReport | null; unknownTrips: number; tripIds: number; hindsightSamples: number; stateBytes: number; learned: TickReport['learned']; learnedFlushed: boolean; plan: PlanCountsByKind } {
    const headerTs = feed?.headerTs ?? prev.headerTs;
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
    const result = runTick({ state: prev, feed, nowMs, joins, routes, engine: this.engine, validUntilMs: nextCollectorWakeAt(this.collector.poll, nowMs), expect: this.expect,
      releaseId: vehicleReleaseId(this.transitRelease, this.index, this.net) });
    // The row says which epoch its unflushed minute and dwell window belong
    // to; before an activation it carries no such field at all.
    if (this.epoch) result.state.learningEpoch = this.epoch.epoch;
    // Reports stamped a day ahead (ZET's midnight defect) are a feed fault,
    // not a planner decision, so they stay out of `twin_plan` and its public
    // shares: one line per tick that refused any.
    if (result.rejectedFuture > 0) logInfo('twin_future_fixes', { count: result.rejectedFuture, headerTs: feed?.headerTs ?? undefined });
    // A change of the city's service state is one log line (U2): the
    // learned writers that would count it are the next round's.
    const before = prev.service?.state ?? 'unknown';
    const after = result.state.service.state;
    if (after !== before) logInfo('twin_service', { from: before, to: after, seen: result.state.service.last?.seen, expected: result.state.service.last?.expected });
    // What the tick learned joins the live aggregates the planner reads now,
    // and the pending minute in the state row; once a minute the pending
    // minute reaches the tables in one transaction and the row starts over.
    recordEvidence(this.learned, result.learned);
    // The rolling window the dwell table reads lives here, beside the
    // aggregates, for the same reason: the engine holds it by reference.
    for (const dwell of result.learned.dwells) pushDwellRecent(this.dwellRecent, dwell.stopId, dwell.atSec, dwell.seconds);
    // In place: the engine's dwell table closes over THIS object (F11).
    trimDwellRecent(this.dwellRecent, Math.floor(nowMs / 1000));
    const learnedFlushed = this.flushLearnedIfDue(result.state, nowMs);
    // Keep identity in the SAME row as its arcs. The learned-table marker
    // can commit before an isolate dies, while the old state row remains.
    Object.assign(result.state, { motionNetwork: this.engine?.net.graphHash ?? null });
    let stateBytes = 0;
    const commitState = () => { stateBytes = saveState(this.ctx.storage.sql, result.state); };
    // Delivery commits independently. Measurement transactions may roll back,
    // throw, or stall their remote outbox without rolling back this state.
    commitState();
    try {
      this.engine?.transitObservation?.checkpoint(result.state, feed, receivedAtMs ?? nowMs, () => {});
    } catch (error) {
      recordMetric(this.env, 'twin_measurement', 'episodes', 'failed');
      logError('twin_episode_measurement_failed', error);
    }
    this.state = result.state;
    this.payload = result.payload;
    const publishedAtMs = this.now();
    try {
      collectForecasts(this.ctx.storage, {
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
      recordMetric(this.env, 'twin_measurement', 'forecasts', 'failed');
      logError('twin_forecast_measurement_failed', error);
    }
    // An unavailable engine leaves reports unplaced; retry the rematch when
    // assets arrive, never resurrecting a retained old arc.
    if (this.engine) this.graphChanged = false;
    // Once a minute, on the same cadence as the flush: how big the serialized
    // row actually is, against the Durable Object's ~2 MB row cap (I5). The
    // round's own replay measured 1.42 MB at the morning peak and production
    // has never measured it at all; `published` is the part that grows with
    // the fleet, and shrinking it is the next round's work. The same line
    // says how many of the vehicles are on the map and how many are held off
    // it (in a depot, or parked), so a group held in service at one place
    // (four trams for 69 to 76 minutes at Sveti Duh on 25 Sep) shows here.
    // The operator's counts ride along (U1): logInfo takes scalars, so they
    // are spread, not nested.
    if (learnedFlushed) {
      const pins = result.payload.items.filter((item) => item.id.startsWith('vehicle:')).length;
      const { depot, parked, bed } = result.hidden;
      logInfo('twin_state_size', { bytes: stateBytes, vehicles: Object.keys(result.state.tracks).length, pins, hidden: depot + parked + bed, depot, parked, bed, ...result.operator });
    }

    let hindsightSamples = 0;
    const unsigned = hindsightEntries(result.hindsight);
    for (const entry of unsigned) hindsightSamples += entry.count ?? 0;
    const entries = [...unsigned, ...hindsightSignEntries(result.hindsightSign), ...orderEntries(result.order), ...planEntries(result.plan)];
    if (entries.length > 0) {
      // One batched write per tick, never one RPC per vehicle; the signed
      // histogram and the ordering register ride in the same batch, so none
      // of them drifts apart from the others.
      void metricsStub(this.env)
        .recordMany(entries)
        .catch((error: unknown) => logError('twin_hindsight_failed', error));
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
      stateBytes,
      learned: { edges: result.learned.edges.length, dwells: result.learned.dwells.length, waits: result.learned.waits.length, passes: result.learned.passes.length },
      learnedFlushed,
      plan: result.plan,
    };
  }

  /** The minute's evidence into SQLite, once a minute, in one transaction
   *  (LEARN_FLUSH_MS): the clock lives in the meta table so an eviction does
   *  not reset it, and the unflushed minute lives in the state row so an
   *  eviction does not lose it. */
  private flushLearnedIfDue(state: TwinState, nowMs: number): boolean {
    const sql = this.ctx.storage.sql;
    const flushedAt = learnFlushedAt(sql);
    if (flushedAt === null) {
      markLearnFlushed(sql, nowMs);
      return false;
    }
    if (nowMs - flushedAt < LEARN_FLUSH_MS) return false;
    const nowSec = Math.floor(nowMs / 1000);
    // The rolling dwell window rides the same cadence: only the samples taken
    // since the last flush are written, and the ones that left the window are
    // deleted, so a minute costs a handful of row writes (F11).
    const wroteRecent = flushDwellRecent(this.ctx.storage, state.dwellRecent, Math.floor(flushedAt / 1000), nowSec) > 0;
    if (isEmptyAggregates(state.pendingLearned) && !wroteRecent) {
      markLearnFlushed(sql, nowMs);
      return false;
    }
    flushLearned(this.ctx.storage, state.pendingLearned);
    state.pendingLearned = emptyAggregates();
    markLearnFlushed(sql, nowMs);
    return true;
  }

  /** The static join per trip id: from the decoded index in memory when it
   *  loaded, else from the SQLite copy an earlier life of the object made. */
  private joinsFor(tripIds: readonly string[]): Map<string, TripJoin> {
    if (this.index) {
      const out = new Map<string, TripJoin>();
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
    // Cold start, the index not decoded yet: the SQLite copy answers, and it
    // resolves the path the same way (F8), so an evicted twin does not put a
    // shapeless trip on the route and direction's first synthetic path for as
    // long as it takes the index to load.
    const net = this.net;
    const resolver = net ? (this.pathResolver ??= patternPathResolver(net)) : null;
    return lookupTrips(this.ctx.storage.sql, tripIds, resolver === null || net === null ? undefined : (pattern) => {
      const { pathIdx } = resolver.resolve({ route: pattern.route, direction: pattern.direction, shape: pattern.shape, stops: pattern.stops });
      return pathIdx === null ? null : net.paths[pathIdx].id;
    });
  }

  /** Cold start: the last state row becomes memory, and the payload follows
   *  from a re-plan on it (the assets load on the way). */
  private async restore(): Promise<void> {
    if (this.state) return;
    if (this.restoreInFlight) return this.restoreInFlight;
    const work = this.restoreOnce();
    this.restoreInFlight = work;
    try { await work; }
    finally { if (this.restoreInFlight === work) this.restoreInFlight = null; }
  }

  private async restoreOnce(): Promise<void> {
    const generation = this.learningGeneration;
    let saved = loadLatestState(this.ctx.storage.sql);
    if (!saved) return;
    const loadAt = this.now();
    // A restore IS the cold start, whatever the tick that reached it thought.
    await this.ensureAssets(loadAt, true);
    const routes = await twinRoutes();
    if (this.state) return;
    this.syncEpochWithStorage();
    // A learning activation during those awaits quarantined and rewrote the
    // row; the copy read before them must not carry its old minute back.
    if (this.learningGeneration !== generation) {
      saved = loadLatestState(this.ctx.storage.sql);
      if (!saved) return;
    }
    const now = this.now();
    const stateNetwork = (saved as TwinState & { motionNetwork?: string | null }).motionNetwork;
    // Legacy rows have no identity. Re-derive them once rather than assume
    // that the independently committed learned-table marker dates the arcs.
    if (!this.net || stateNetwork !== this.net.graphHash) this.graphChanged = true;
    // The minute the last life had not flushed yet is knowledge too -- but
    // its EDGE and NODE keys name edges and junctions of the graph that life
    // ran, so if this one loaded a different graph (F8c) only the stop dwells
    // carry over, the same split adoptGraph makes in the tables. The row
    // itself is rewritten here and not only the live aggregates: `advance()`
    // copies `pendingLearned` into the next state row and the first flush
    // after this cold start would otherwise write the previous graph's minute
    // straight back into the tables adoptGraph has just emptied. `published`
    // goes the same way -- the hindsight rings hold plans indexed by the old
    // artefact's path indices, which name other rails now.
    const fromRow: TwinState = this.graphChanged
      ? { ...saved, pendingLearned: { ...emptyAggregates(), stops: saved.pendingLearned.stops }, published: {} }
      : saved;
    this.loadLearnedOnce();
    mergeAggregates(this.learned, fromRow.pendingLearned);
    // The rolling dwell window: what SQLite kept, plus whatever the last
    // life had in its state row but had not flushed, newest thirty per
    // platform inside the window (F11).
    const nowSec = Math.floor(now / 1000);
    const restored = loadDwellRecent(this.ctx.storage.sql, nowSec);
    for (const [stopId, samples] of Object.entries(saved.dwellRecent ?? {})) {
      const seen = new Set((restored[stopId] ?? []).map(([at]) => at));
      for (const [at, seconds] of samples) if (!seen.has(at)) pushDwellRecent(restored, stopId, at, seconds);
    }
    // Into the object the engine already holds, never over it.
    for (const key of Object.keys(this.dwellRecent)) delete this.dwellRecent[key];
    Object.assign(this.dwellRecent, trimDwellRecent(restored, nowSec));
    const forState: DwellRecent = {};
    for (const [stopId, samples] of Object.entries(this.dwellRecent)) forState[stopId] = [...samples];
    this.advance({ ...fromRow, dwellRecent: forState }, null, now, routes);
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
    const sql = this.ctx.storage.sql;
    const cold: ColdLoad = { networkMs: 0, indexMs: 0 };
    this.transitRelease = await twinTransitRelease(this.env);
    if (!this.expect) this.expect = await twinExpectSource(this.env)();
    if (!this.index) {
      const t0 = Date.now();
      const index = await twinIndexSource(this.env)();
      cold.indexMs = Date.now() - t0;
      if (index) {
        this.index = index;
        const stored = indexFeedVersion(sql);
        const checked = indexCheckedAt(sql);
        const replace = index.feedVersion !== stored || indexNeedsBackfill(sql);
        if (replace || checked === null || now - checked >= INDEX_RECHECK_MS) {
          if (replace) replaceIndex(this.ctx.storage, indexRowsFromIndex(index));
          markIndexChecked(sql, now);
        }
      }
    }
    if (!this.net) {
      const t0 = Date.now();
      this.net = await twinNetworkSource(this.env)();
      this.pathResolver = null; // a new network needs its own path indexes
      cold.networkMs = Date.now() - t0;
      // A rebuilt rail graph renumbers its edges (F8c), so everything keyed
      // by an edge index is about a different piece of track and goes. This
      // must happen BEFORE loadLearnedOnce reads the tables.
      if (this.net) {
        const dropped = adoptGraph(this.ctx.storage, this.net.graphHash);
        if (dropped !== null) {
          this.graphChanged = true;
          this.learned.edges = {};
          logInfo('twin_graph_changed', { graph: this.net.graphHash, droppedEdgeRows: dropped });
        }
      }
    }
    if (this.net && this.index && !this.engine) {
      this.loadLearnedOnce();
      // The owner's dwell defaults, read from the same ASSETS binding as the
      // two artefacts; a malformed file leaves the list empty, and says so.
      const overrides = await twinOverridesSource(this.env)();
      this.dwellOverrides = overrides.overrides;
      this.dwellOverridesError = overrides.error;
      // Once per load attempt, not once per tick: a file the owner has just
      // broken takes every hand-written default out of the planner, and the
      // counter is what says when that started (I3). /stats carries the
      // message itself beside the dwell table.
      if (overrides.error !== null) recordMetric(this.env, 'twin_tick', 'overrides_unreadable', coldStart ? 'cold' : 'warm');
      this.engine = createEngine(this.net, this.index, this.learned, { overrides: this.dwellOverrides, dwellRecent: this.dwellRecent });
      try { await wireProductionObservations(this.ctx, this.env, this.engine); }
      catch (error) {
        recordMetric(this.env, 'twin_measurement', 'setup', 'failed');
        logError('twin_observation_setup_failed', error);
      }
      this.coldLoad = cold;
      logInfo('twin_assets_loaded', { networkMs: cold.networkMs, indexMs: cold.indexMs, edges: this.net.edges.length, trips: this.index.tripsById.size });
    }
  }

  /** The learned tables into memory, once per life; later ticks add to it in place. */
  private loadLearnedOnce(): void {
    if (this.learnedLoaded) return;
    const fromTables = loadLearned(this.ctx.storage.sql);
    // Anything already counted this life (a tick before the assets arrived) stays.
    mergeAggregates(fromTables, this.learned);
    this.learned.edges = fromTables.edges;
    this.learned.stops = fromTables.stops;
    this.learned.nodes = fromTables.nodes;
    this.learned.nodePasses = fromTables.nodePasses;
    this.learnedLoaded = true;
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
    if (!this.engine) return { at, dwell: [], junctions: [], overrides: 0, overridesError: this.dwellOverridesError, unmatched: [], collector: this.health() };
    return {
      at,
      collector: this.health(),
      dwell: this.engine.dwell.rows(at, bands.hourBand, bands.dayType),
      junctions: this.engine.junctions.rows(bands.hourBand, bands.dayType),
      overrides: this.dwellOverrides.length,
      overridesError: this.dwellOverridesError,
      unmatched: this.engine.dwell.unmatchedOverrides.map((entry) => ({ stop: entry.stop, route: entry.route ?? null })),
    };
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

  // Private maintenance: export fixed live SQL; import only UUID-derived inert objects.
  recoverySnapshotStart(id: string) { return this.recovery.start(id); }
  recoverySnapshotStatus(id: string) { return this.recovery.status(id); }
  recoverySnapshotStep(id: string) { return this.recovery.step(id); }
  recoveryImportStep(id: string, manifestHash: string) { return this.recovery.importStep(id, manifestHash); }
  recoveryImportStatus(id: string) { return this.recovery.importStatus(id); }
  recoveryLearningContext(id: string, root: string) { return this.recovery.learningContext(id, root); }

  // ---- test seams ------------------------------------------------------------

  /** The rolling dwell window as the twin holds it, for a restore test. */
  dwellRecentForTest(): DwellRecent {
    return this.dwellRecent;
  }

  /** The junction cells the twin holds, for a restore and graph-change test. */
  junctionCellsForTest(): { nodes: number; passes: number } {
    return { nodes: Object.keys(this.learned.nodes).length, passes: Object.keys(this.learned.nodePasses).length };
  }


  /** The static join per trip id, as the tick sees it: which source answered
   *  is the point (the decoded index, or the SQLite copy after an eviction). */
  joinsForTest(tripIds: readonly string[]): Record<string, TripJoin> {
    return Object.fromEntries(this.joinsFor(tripIds));
  }

  /** Simulates an eviction: memory gone, storage kept. */
  forgetForTest(): void {
    // A real eviction ends in a fresh constructor, which reconciles the epoch.
    this.epoch = reconcileLearningEpoch(this.ctx.storage, kvMarker(this.ctx.storage), this.now());
    this.learningGeneration++;
    this.state = null;
    this.payload = null;
    this.warm = false;
    this.collectorLoaded = false;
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
    this.pathResolver = null;
    this.coldLoad = null;
    this.learned = emptyAggregates();
    this.learnedLoaded = false;
    this.dwellRecent = {};
    this.dwellOverrides = [];
    this.dwellOverridesError = null;
    this.graphChanged = false;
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
