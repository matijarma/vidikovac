import { randomBytes } from 'node:crypto';
import {
  censorEpisodeCheckpoint,
  closeEpisodeCheckpoint,
  emptyEpisodeCheckpoint,
  extractEpisodeStep,
  SOURCE_GAP_MS,
  RESUME_GAP_MS,
  type CrossingTraversalLookup,
  type EpisodeCheckpoint,
  type FinalEpisode,
} from '../../shared/motion/episodes';
import type { EpisodeLearningEpoch } from '../../shared/motion/episode-learning';
import { DAY_MS, HOUR_MS, durationCell, type HistoryVersions } from '../../shared/motion/transit-history';
import type { TransitReportQuery } from '../../shared/statistika-v2';
import { historyMonth, type HistoryCoverage } from './history-batch';
import { HISTORY_UNACKED_CAP, HISTORY_UNACKED_MAX_BYTES, type HistoryDelivery, type HistoryDeliveryAck } from './history-delivery';
import { DeliveryWindow, deliverySource, deliveryWindowOf } from './delivery';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';

export { transitStreamKey } from './transit-frames';
export type { TransitFrame } from './transit-frames';
import { transitStreamKey, type TransitFrame } from './transit-frames';

// The twin's side of /statistika (rework L5): episode extraction cursors per
// vehicle stream, the current 15-minute delivery window and the deliveries
// waiting for the history object's acknowledgement, all in memory and in the
// twin's 2-minute checkpoint (worker/twin/checkpoint.ts). The extraction
// itself (shared/motion/episodes.ts) is unchanged, and so is every decision
// around it: each stream's cursor is read and written as the JSON row it was,
// a frame that throws leaves its stream's cursor as it found it, censoring
// visits the due cursors in the order the row index did, and what a tick
// produces joins the delivery of the window its clock falls in.

interface StoredCheckpoint {
  checkpoint: EpisodeCheckpoint;
  throughOrdinal: number;
}

export interface TransitStoreOptions extends HistoryVersions {
  learningEpoch: EpisodeLearningEpoch | null;
}

/** The processing identity: the root salt keys continuity (stream aliases,
 *  expected occurrences) for good; the deployment salt names a deployment's
 *  streams and is the deliveries' source. */
export interface ObservationSalts {
  rootSalt: string;
  salt: string;
}

/** One stream's cursor row: the stored JSON, the columns the index read, and its rowid order. */
interface CursorRow {
  body: string;
  cursor: number;
  nextDue: number;
  rank: number;
}

export interface ObservationSnapshot {
  options: TransitStoreOptions;
  salts: ObservationSalts;
  cursors: [stream: string, row: CursorRow][];
  aliases: [rootKey: string, stream: string][];
  lastReceipt: number | null;
  persistedThroughMs: number;
  counters: Record<string, number>;
  prunedDay: number | null;
  expected: { releaseId: string | null; throughMs: number } | null;
  window: ReturnType<DeliveryWindow['toJSON']> | null;
  unacked: HistoryDelivery[];
  /** When each waiting delivery's window was closed (absent in older checkpoints). */
  unackedClosedAt?: number[];
  retryAtMs: number;
  failures: number;
}

/** worker/twin/checkpoint.ts CHECKPOINT_MAX_AGE_MS: a checkpoint older than this is never resumed from. */
const RESTORE_HORIZON_MS = 15 * 60_000;

/** The expected-boarding backfill waits while this many 15-minute windows
 *  wait for the history object. A healthy history object leaves one window
 *  waiting at most, for the minute until the next checkpoint; a second one
 *  means it has not answered for a quarter of an hour. */
export const BACKFILL_PAUSE_WINDOWS = 2;

/** A delivery's size as it rides in the checkpoint. */
function deliveryBytes(delivery: HistoryDelivery): number {
  return JSON.stringify(delivery).length;
}

export function randomSalt(): string {
  return Array.from(randomBytes(32), (b) => b.toString(16).padStart(2, '0')).join('');
}

export class TransitHistoryStore {
  readonly salt: string;
  readonly rootSalt: string;
  private options: TransitStoreOptions;
  private cursors = new Map<string, CursorRow>();
  private nextRank = 1;
  private aliases = new Map<string, string>();
  private receipt: number | null = null;
  private persistedThrough = 0;
  private readonly counters: Record<string, number> = {};
  private prunedDay: number | null = null;
  private expected: { releaseId: string | null; throughMs: number } | null = null;
  private window: DeliveryWindow | null = null;
  private unacked: HistoryDelivery[] = [];
  private closedAt: number[] = [];
  /** JSON bytes of each waiting delivery, beside `unacked`. */
  private bytes: number[] = [];
  /** Deliveries closed at or before this instant are in a written checkpoint. */
  private checkpointedAtMs = Number.NEGATIVE_INFINITY;
  /** Production holds a closed window back until a checkpoint holds it closed
   *  (TwinDO sets this): otherwise a restore from the checkpoint before could
   *  re-open the window and later re-send a smaller copy under the same
   *  (source, sequence), which the history object rightly refuses. */
  holdUntilCheckpointed = false;
  private retryAtMs = 0;
  private sendFailures = 0;
  private inFlight: Promise<void> | null = null;
  /** Called with the month of every delivery dropped past the cap. */
  onDropped: ((month: string) => void) | null = null;
  /** Called with the month of every delivery the history object refused for good. */
  onRefused: ((month: string) => void) | null = null;

  constructor(options: TransitStoreOptions, salts: ObservationSalts) {
    this.options = { ...options, releaseId: options.releaseId ?? null };
    this.rootSalt = salts.rootSalt;
    this.salt = salts.salt;
  }

  get configuration(): TransitStoreOptions {
    return this.options;
  }

  /** The deliveries' source (worker/twin/delivery.ts): the root salt's, stable across deployments. */
  get deliverySource(): string {
    return deliverySource(this.rootSalt);
  }

  /** Move the private cursor to the current deployment pseudonym; no report
   *  is replayed and no raw vehicle identifier is stored. */
  streamKey(vehicleId: string): string {
    const alias = transitStreamKey(vehicleId, this.rootSalt),
      desired = transitStreamKey(vehicleId, this.salt);
    const prior = this.aliases.get(alias);
    if (prior && prior !== desired) {
      const row = this.cursors.get(prior);
      if (row) {
        if (this.cursors.has(desired)) throw new Error('transit history: stream alias collision');
        this.cursors.delete(prior);
        this.cursors.set(desired, row);
      }
    }
    if (prior !== desired) this.aliases.set(alias, desired);
    return desired;
  }

  lastReceipt(): number | null {
    return this.receipt;
  }

  failures(): number {
    return this.counters['measurement-failures'] ?? 0;
  }

  persistedThroughMs(): number {
    return this.persistedThrough;
  }

  counter(key: string): number {
    return this.counters[key] ?? 0;
  }

  private count(key: string, n = 1): void {
    this.counters[key] = (this.counters[key] ?? 0) + n;
  }

  private read(stream: string): StoredCheckpoint {
    const row = this.cursors.get(stream);
    return row ? (JSON.parse(row.body) as StoredCheckpoint) : { checkpoint: emptyEpisodeCheckpoint(), throughOrdinal: 0 };
  }

  /** The row as the table stored it; throws, as the row write did, past 128,000 bytes. */
  private rowOf(stream: string, saved: StoredCheckpoint): CursorRow {
    const body = JSON.stringify(saved);
    if (new TextEncoder().encode(body).length > 128_000) throw new Error('transit history: checkpoint too large');
    const cp = saved.checkpoint;
    const due =
      cp.pending.length && cp.previous
        ? cp.previous.receivedAtMs + (cp.suspended ? RESUME_GAP_MS : SOURCE_GAP_MS) + 1
        : Number.MAX_SAFE_INTEGER;
    return { body, cursor: cp.cursorMs, nextDue: due, rank: this.cursors.get(stream)?.rank ?? this.nextRank++ };
  }

  private write(stream: string, saved: StoredCheckpoint): void {
    this.cursors.set(stream, this.rowOf(stream, saved));
  }

  /** Closes every open visit for a release or catalogue change and adopts the new options. */
  transitionEpoch(options: TransitStoreOptions, nowMs: number): void {
    options = { ...options, releaseId: options.releaseId ?? null };
    if (JSON.stringify(options) === JSON.stringify(this.options)) return;
    this.beginTick(nowMs);
    const finals: FinalEpisode[] = [];
    for (const [stream] of [...this.cursors.entries()].sort(([, a], [, b]) => a.rank - b.rank)) {
      const saved = this.read(stream),
        step = closeEpisodeCheckpoint(saved.checkpoint, stream);
      finals.push(...step.finalized);
      saved.checkpoint = { ...step.checkpoint, previous: null, pending: [], passedAlongM: -1 };
      this.write(stream, saved);
    }
    this.enqueue(finals, [], []);
    this.options = options;
  }

  /** Adds a tick's items to the open window. Never throws: an item that
   *  cannot merge (cells the history object would refuse to pool) is dropped
   *  and counted, and the tick's other items stay. */
  private enqueue(finals: FinalEpisode[], coverage: HistoryCoverage[], expected: ExpectedBoardingOccurrence[]): void {
    const window = this.window;
    if (!window) return;
    const add = (work: () => void) => {
      try { work(); } catch { this.count('dropped-items'); }
    };
    for (const final of finals) {
      const cell = durationCell(final.episode, this.options, final.classification);
      if (!cell) {
        this.count('dropped-episodes');
        continue;
      }
      add(() => {
        const part = window.part(historyMonth(cell.bucketStartMs));
        part.addCell(cell);
        if (final.episode.kind === 'stop')
          part.addVisit({ ...final.episode, ...(final.expectedKey ? { expectedKey: final.expectedKey } : {}) });
      });
    }
    for (const slice of coverage) add(() => window.part(historyMonth(slice.fromMs)).addCoverage(slice));
    for (const occurrence of expected) add(() => window.part(historyMonth(occurrence.originalScheduledMs)).addExpected(occurrence));
  }

  expectedThrough(): number | null {
    return this.expected && this.expected.releaseId === (this.options.releaseId ?? null) ? this.expected.throughMs : null;
  }

  /** Whether the expected-boarding backfill waits: no window is open, or the
   *  history object has let a backlog build. Expectations are generated up to
   *  two hours ahead and their cursor moves on at once, so every one generated
   *  into a backlog is one more that has to survive it. */
  expectationsPaused(): boolean {
    if (!this.window || this.unacked.length >= HISTORY_UNACKED_CAP) return true;
    return new Set(this.unacked.map((d) => d.sequence)).size >= BACKFILL_PAUSE_WINDOWS;
  }

  /** The JSON bytes of the deliveries waiting for an acknowledgement. */
  unackedBytes(): number {
    return this.bytes.reduce((sum, n) => sum + n, 0);
  }

  /** Backfill is restartable, and never competes with live evidence for the
   *  history object's queue: refused while a backlog waits for acknowledgement. */
  commitExpectedWindow(expected: readonly ExpectedBoardingOccurrence[], throughMs: number): boolean {
    for (const occurrence of expected) {
      if (new TextEncoder().encode(JSON.stringify(occurrence)).length > 100_000) throw new Error('history: expected occurrence too large');
    }
    if (this.expectationsPaused()) return false;
    this.enqueue([], [], [...expected]);
    this.expected = { releaseId: this.options.releaseId ?? null, throughMs };
    return true;
  }

  /** Opens the window of `nowMs`; a window a later tick reaches is closed into deliveries. */
  beginTick(nowMs: number): void {
    const index = deliveryWindowOf(nowMs);
    if (this.window && this.window.index >= index) return;
    const closing = this.window;
    this.window = new DeliveryWindow(index);
    if (closing && !closing.isEmpty()) {
      for (const delivery of closing.deliveries(this.deliverySource)) {
        this.unacked.push(delivery);
        this.closedAt.push(nowMs);
        this.bytes.push(deliveryBytes(delivery));
      }
      this.dropPastCap();
    }
  }

  /** Past HISTORY_UNACKED_CAP deliveries or HISTORY_UNACKED_MAX_BYTES of them,
   *  the oldest goes (the newest always stays), and is counted. Its cells,
   *  visits and coverage are lost to the history object; its expected
   *  boardings are not, because their cursor has moved on and nothing would
   *  generate them again: they ride on in the open window. That window was
   *  opened just now and is empty, and the drops go oldest first, so the
   *  last body of a key wins, as everywhere else. */
  private dropPastCap(): void {
    while (this.unacked.length > 1 && (this.unacked.length > HISTORY_UNACKED_CAP || this.unackedBytes() > HISTORY_UNACKED_MAX_BYTES)) {
      const dropped = this.removeHead();
      this.count('history-dropped-deliveries');
      this.onDropped?.(dropped.month);
      if (!this.window) continue;
      for (const occurrence of dropped.expected) {
        try {
          this.window.part(historyMonth(occurrence.originalScheduledMs)).addExpected(occurrence);
        } catch {
          this.count('dropped-items');
        }
      }
    }
  }

  private removeHead(): HistoryDelivery {
    const head = this.unacked.shift()!;
    this.closedAt.shift();
    this.bytes.shift();
    return head;
  }

  consumeFrame(
    frames: readonly TransitFrame[],
    lookup: CrossingTraversalLookup,
    nowMs: number,
    coverage: HistoryCoverage[] = [],
    expected: ExpectedBoardingOccurrence[] = [],
  ): { episodes: number; acceptedReports: number } {
    if (!Number.isSafeInteger(nowMs) || nowMs <= 0 || frames.reduce((n, f) => n + f.reports.length, 0) > 10_000)
      throw new TypeError('transit history: invalid batch');
    this.beginTick(nowMs);
    let episodes = 0,
      acceptedReports = 0;
    const finals: FinalEpisode[] = [];
    let failed = false;
    // One transaction, as the SQLite store had: a throw past the frame loop leaves every cursor as it was.
    const cursorsBefore = new Map(this.cursors);
    const rankBefore = this.nextRank;
    const consume = (final: FinalEpisode) => {
      finals.push(final);
      episodes++;
    };
    for (const frame of frames) {
      try {
        if (!/^[a-f0-9]{64}$/.test(frame.streamKey)) throw new TypeError('transit history: invalid stream');
        const saved = this.read(frame.streamKey),
          completed: FinalEpisode[] = [];
        let accepted = 0;
        for (const report of [...frame.reports].sort((a, b) => a.sourceAtMs - b.sourceAtMs)) {
          if (report.receivedAtMs > nowMs) throw new TypeError('transit history: future receipt');
          // Old sources cannot resurrect a cursor deleted after inactivity.
          if (report.sourceAtMs < nowMs - 180_000) continue;
          const step = extractEpisodeStep(saved.checkpoint, report, lookup, frame.streamKey);
          saved.checkpoint = step.checkpoint;
          completed.push(...step.finalized);
          if (step.accepted) accepted++;
        }
        // Built before it replaces anything, so a refused row leaves the old one.
        const row = this.rowOf(frame.streamKey, saved);
        this.cursors.set(frame.streamKey, row);
        acceptedReports += accepted;
        for (const final of completed) consume(final);
      } catch {
        failed = true;
        this.count('measurement-failures');
      }
    }
    try {
      const due = [...this.cursors.entries()].filter(([, row]) => row.nextDue <= nowMs)
        .sort(([, a], [, b]) => a.nextDue - b.nextDue || a.rank - b.rank);
      for (const [stream] of due) {
        const saved = this.read(stream),
          step = censorEpisodeCheckpoint(saved.checkpoint, nowMs, stream);
        saved.checkpoint = step.checkpoint;
        this.write(stream, saved);
        for (const final of step.finalized) consume(final);
      }
    } catch (error) {
      this.cursors = cursorsBefore;
      this.nextRank = rankBefore;
      throw error;
    }
    if (failed) coverage = coverage.map((c) => ({ ...c, joined: false }));
    this.enqueue(finals, coverage, expected);
    this.receipt = nowMs;
    const through = Math.max(0, ...coverage.filter((c) => c.fresh && c.joined).map((c) => c.sourceThroughMs ?? 0));
    if (through) this.persistedThrough = Math.max(this.persistedThrough, through);
    return { episodes, acceptedReports };
  }

  prune(nowMs: number): void {
    const day = Math.floor(nowMs / DAY_MS);
    if (this.prunedDay === day) return;
    for (const [stream, row] of [...this.cursors]) if (row.cursor < nowMs - DAY_MS) this.cursors.delete(stream);
    const live = new Set(this.cursors.keys());
    for (const [alias, stream] of [...this.aliases]) if (!live.has(stream)) this.aliases.delete(alias);
    this.prunedDay = day;
  }

  /** Deliveries closed but not yet acknowledged, oldest first. */
  pendingDeliveries(): readonly HistoryDelivery[] {
    return this.unacked;
  }

  /** A checkpoint holding everything up to `atMs` was written: what closed by then may be sent. */
  markCheckpointed(atMs: number): void {
    this.checkpointedAtMs = Math.max(this.checkpointedAtMs, atMs);
  }

  /** May the oldest waiting delivery go: held only until a checkpoint holds
   *  its window closed, or until no checkpoint old enough to re-open it could
   *  still be restored (worker/twin/checkpoint.ts, 15 minutes). */
  private sendable(nowMs: number): boolean {
    if (!this.holdUntilCheckpointed || this.unacked.length === 0) return this.unacked.length > 0;
    const closed = this.closedAt[0] ?? Number.NEGATIVE_INFINITY;
    return closed <= this.checkpointedAtMs || nowMs - closed > RESTORE_HORIZON_MS;
  }

  /** Sends the waiting deliveries in order, one call at a time; never throws.
   *  An acknowledgement (accepted or duplicate) removes the delivery, and so
   *  does a definitive refusal (`{accepted: false, duplicate: false}`: the
   *  history object found it malformed or for another month, and would refuse
   *  it again), which is counted. Only a failed call, or an answer that is
   *  neither, stops the round and backs off: those are retried. */
  sendPending(deliver: (delivery: HistoryDelivery) => Promise<HistoryDeliveryAck>, nowMs: number): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (!this.sendable(nowMs) || this.retryAtMs > nowMs) return Promise.resolve();
    this.inFlight = (async () => {
      while (this.sendable(nowMs)) {
        const delivery = this.unacked[0];
        try {
          const ack = await deliver(delivery);
          const acknowledged = !!ack && typeof ack === 'object' && (ack.accepted === true || ack.duplicate === true);
          const refused = !!ack && typeof ack === 'object' && ack.accepted === false && ack.duplicate === false;
          if (!acknowledged && !refused) throw new Error('history: delivery not acknowledged');
          if (refused) {
            this.count('history-refused-deliveries');
            this.onRefused?.(delivery.month);
          }
          if (this.unacked[0] === delivery) this.removeHead();
          this.sendFailures = 0;
        } catch {
          this.sendFailures++;
          this.retryAtMs = nowMs + Math.min(300_000, 1000 * 2 ** Math.min(this.sendFailures, 9));
          this.count('history-delivery-failures');
          return;
        }
      }
    })().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  toJSON(): ObservationSnapshot {
    return {
      options: this.options,
      salts: { rootSalt: this.rootSalt, salt: this.salt },
      cursors: [...this.cursors.entries()],
      aliases: [...this.aliases.entries()],
      lastReceipt: this.receipt,
      persistedThroughMs: this.persistedThrough,
      counters: { ...this.counters },
      prunedDay: this.prunedDay,
      expected: this.expected,
      window: this.window ? this.window.toJSON() : null,
      unacked: this.unacked,
      unackedClosedAt: this.closedAt,
      retryAtMs: this.retryAtMs,
      failures: this.sendFailures,
    };
  }

  /** A store resumed from a checkpoint; the salt is the caller's (a new deployment rotates it). */
  static fromJSON(saved: ObservationSnapshot, salts: ObservationSalts): TransitHistoryStore {
    const store = new TransitHistoryStore(saved.options, salts);
    for (const [stream, row] of saved.cursors) {
      store.cursors.set(stream, { ...row });
      store.nextRank = Math.max(store.nextRank, row.rank + 1);
    }
    for (const [alias, stream] of saved.aliases) store.aliases.set(alias, stream);
    store.receipt = saved.lastReceipt;
    store.persistedThrough = saved.persistedThroughMs;
    Object.assign(store.counters, saved.counters);
    store.prunedDay = saved.prunedDay;
    store.expected = saved.expected;
    store.window = saved.window ? DeliveryWindow.fromJSON(saved.window) : null;
    store.unacked = saved.unacked ?? [];
    store.closedAt = saved.unackedClosedAt ?? store.unacked.map(() => 0);
    store.bytes = store.unacked.map(deliveryBytes);
    // Everything a checkpoint brought back was in that checkpoint.
    store.checkpointedAtMs = Math.max(Number.NEGATIVE_INFINITY, ...store.closedAt);
    store.retryAtMs = saved.retryAtMs ?? 0;
    store.sendFailures = saved.failures ?? 0;
    return store;
  }

  /** What a checkpoint too old to resume from still owes the history object:
   *  the deliveries it had closed, and the window it had open, which closed
   *  long since. Its stream cursors, aliases and expected-boarding cursor
   *  describe a fleet that has gone, so the store that adopts this snapshot
   *  starts them afresh, and the minutes it did not watch have no coverage. */
  static closedOnly(saved: ObservationSnapshot): ObservationSnapshot {
    const open = saved.window ? DeliveryWindow.fromJSON(saved.window).deliveries(deliverySource(saved.salts.rootSalt)) : [];
    const unacked = [...(saved.unacked ?? []), ...open];
    const closedAt = [...(saved.unackedClosedAt ?? (saved.unacked ?? []).map(() => 0)), ...open.map(() => saved.lastReceipt ?? 0)];
    return {
      options: saved.options,
      salts: saved.salts,
      cursors: [],
      aliases: [],
      lastReceipt: null,
      persistedThroughMs: saved.persistedThroughMs,
      counters: {},
      prunedDay: null,
      expected: null,
      window: null,
      unacked,
      unackedClosedAt: closedAt,
      retryAtMs: 0,
      failures: 0,
    };
  }
}

export function validateHistoryQuery(query: TransitReportQuery): void {
  if (
    !Number.isSafeInteger(query.fromMs) ||
    !Number.isSafeInteger(query.toMs) ||
    query.fromMs < 0 ||
    query.fromMs % HOUR_MS ||
    query.toMs % HOUR_MS ||
    query.toMs <= query.fromMs ||
    query.toMs - query.fromMs > 91 * DAY_MS ||
    !['hour', 'day'].includes(query.resolution) ||
    !query.windows.length ||
    query.windows.length > 2200
  )
    throw new TypeError('transit history: invalid query');
  let last = query.fromMs;
  for (const window of query.windows) {
    if (
      !Number.isSafeInteger(window.fromMs) ||
      !Number.isSafeInteger(window.toMs) ||
      window.fromMs < last ||
      window.toMs <= window.fromMs ||
      window.toMs > query.toMs ||
      window.fromMs % HOUR_MS ||
      window.toMs % HOUR_MS
    )
      throw new TypeError('transit history: invalid windows');
    last = window.toMs;
  }
  if (
    (query.mode !== undefined && !['tram', 'bus'].includes(query.mode)) ||
    (query.direction !== undefined && query.direction !== 0 && query.direction !== 1) ||
    (query.proxy !== undefined && !['arrival', 'terminal-departure'].includes(query.proxy))
  )
    throw new TypeError('transit history: invalid selection');
  for (const value of [query.platformId, query.routeId, query.crossingId]) {
    if (
      value !== undefined &&
      (typeof value !== 'string' || !value.length || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value))
    )
      throw new TypeError('transit history: invalid selection');
  }
}

/** Explicit HTTP-safe echo; unknown RPC properties are never reflected. */
export function publicHistoryQuery(query: TransitReportQuery): TransitReportQuery {
  validateHistoryQuery(query);
  return {
    fromMs: query.fromMs,
    toMs: query.toMs,
    resolution: query.resolution,
    windows: query.windows.map((w) => ({ fromMs: w.fromMs, toMs: w.toMs })),
    ...(query.mode === undefined ? {} : { mode: query.mode }),
    ...(query.direction === undefined ? {} : { direction: query.direction }),
    ...(query.proxy === undefined ? {} : { proxy: query.proxy }),
    ...(query.platformId === undefined ? {} : { platformId: query.platformId }),
    ...(query.routeId === undefined ? {} : { routeId: query.routeId }),
    ...(query.crossingId === undefined ? {} : { crossingId: query.crossingId }),
  };
}
