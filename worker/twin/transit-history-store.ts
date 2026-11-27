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
  type EpisodeReport,
  type FinalEpisode,
} from '../../shared/motion/episodes';
import {
  emptyEpisodeLearning,
  episodeLearningKeys,
  learnEpisode,
  trimEpisodeLearning,
  type EpisodeLearning,
  type EpisodeLearningEpoch,
  type PlannerCell,
} from '../../shared/motion/episode-learning';
import { zagrebBands } from '../../shared/motion/bands';
import { DAY_MS, HOUR_MS, durationCell, type HistoryVersions } from '../../shared/motion/transit-history';
import type { TransitReportQuery } from '../../shared/statistika-v2';
import { ensureTransitSchema } from './transit-schema';
import { HistoryOutbox } from './history-outbox';
import { HISTORY_BACKLOG_BATCHES, historyMonth, type HistoryBatch, type HistoryCoverage } from './history-batch';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';

interface StoredCheckpoint {
  checkpoint: EpisodeCheckpoint;
  throughOrdinal: number;
}
export { transitStreamKey } from './transit-frames';
export type { TransitFrame } from './transit-frames';
import { transitStreamKey, type TransitFrame } from './transit-frames';
export interface TransitStoreOptions extends HistoryVersions {
  learningEpoch: EpisodeLearningEpoch | null;
}
/** Twin owns only private extraction cursors, a bounded outbox and planner
 * cells. Measurement transactions NEVER include delivery state writes. */
export class TransitHistoryStore {
  readonly outbox: HistoryOutbox;
  readonly salt: string;
  readonly rootSalt: string;
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly options: TransitStoreOptions,
    deploymentId?: string,
  ) {
    this.options = { ...options, releaseId: options.releaseId ?? null };
    ensureTransitSchema(storage.sql);
    this.outbox = new HistoryOutbox(storage.sql);
    const randomSalt = () => Array.from(randomBytes(32), (b) => b.toString(16).padStart(2, '0')).join('');
    this.rootSalt = this.meta('processing-root-salt') ?? randomSalt();
    this.setMeta('processing-root-salt', this.rootSalt);
    const rotate = deploymentId !== undefined && this.meta('processing-deployment') !== deploymentId;
    this.salt = rotate ? randomSalt() : (this.meta('processing-salt') ?? randomSalt());
    if (deploymentId !== undefined) this.setMeta('processing-deployment', deploymentId);
    this.setMeta('processing-salt', this.salt);
    const identity = JSON.stringify(this.options),
      previous = this.meta('configuration');
    if (previous !== null && previous !== identity)
      throw new Error('transit history: explicit epoch transition required');
    if (previous === null) this.setMeta('configuration', identity);
  }
  /** Move the private cursor to the current deployment pseudonym atomically;
   * no report is replayed and no raw vehicle identifier is stored. */
  streamKey(vehicleId: string): string {
    const alias = 'cursoralias:' + transitStreamKey(vehicleId, this.rootSalt),
      desired = transitStreamKey(vehicleId, this.salt);
    this.storage.transactionSync(() => {
      const prior = this.meta(alias);
      if (prior && prior !== desired)
        this.storage.sql.exec('UPDATE transit_episode_checkpoint SET stream=? WHERE stream=?', desired, prior);
      if (prior !== desired) this.setMeta(alias, desired);
    });
    return desired;
  }
  private meta(key: string): string | null {
    return (
      this.storage.sql
        .exec<{ value: string }>('SELECT value FROM transit_observation_meta WHERE key=?', key)
        .toArray()[0]?.value ?? null
    );
  }
  private setMeta(key: string, value: string) {
    this.storage.sql.exec(
      'INSERT INTO transit_observation_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      key,
      value,
    );
  }
  private assertConfiguration() {
    if (this.meta('configuration') !== JSON.stringify(this.options))
      throw new Error('transit history: stale configuration');
  }
  lastReceipt(): number | null {
    const at = Number(this.meta('last-receipt') ?? 0);
    return at > 0 ? at : null;
  }
  failures(): number {
    return Number(this.meta('measurement-failures') ?? 0);
  }
  private canTeach(): boolean {
    const epoch = this.options.learningEpoch;
    if (!epoch) return false;
    const row = this.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key='learning:baseline:v1'")
      .toArray()[0];
    const baseline = row ? (JSON.parse(row.value) as { epoch?: number; activatedAt?: number }) : null;
    return (
      baseline?.epoch === epoch.baselineEpoch &&
      typeof baseline.activatedAt === 'number' &&
      epoch.activatedAtMs >= baseline.activatedAt &&
      epoch.catalogueVersion === this.options.catalogueVersion
    );
  }
  transitionEpoch(options: TransitStoreOptions): TransitHistoryStore {
    options = { ...options, releaseId: options.releaseId ?? null };
    this.storage.transactionSync(() => {
      this.assertConfiguration();
      if (JSON.stringify(options) === JSON.stringify(this.options)) return;
      const finals: FinalEpisode[] = [];
      for (const row of this.storage.sql.exec<{ stream: string; body: string }>(
        'SELECT stream,body FROM transit_episode_checkpoint',
      )) {
        const saved = JSON.parse(row.body) as StoredCheckpoint,
          step = closeEpisodeCheckpoint(saved.checkpoint, row.stream);
        finals.push(...step.finalized);
        saved.checkpoint = { ...step.checkpoint, previous: null, pending: [], passedAlongM: -1 };
        this.write(row.stream, saved);
      }
      this.enqueue(finals, [], []);
      if (options.learningVersion !== this.options.learningVersion)
        this.storage.sql.exec('DELETE FROM transit_episode_learning');
      this.setMeta('configuration', JSON.stringify(options));
    });
    return new TransitHistoryStore(this.storage, options);
  }
  readCheckpoint(stream: string): StoredCheckpoint {
    const row = this.storage.sql
      .exec<{ body: string }>('SELECT body FROM transit_episode_checkpoint WHERE stream=?', stream)
      .toArray()[0];
    return row
      ? (JSON.parse(row.body) as StoredCheckpoint)
      : { checkpoint: emptyEpisodeCheckpoint(), throughOrdinal: 0 };
  }
  /** Lazy SQL-backed LRU: bounded to 128 cells, no cold-start full scan. */
  readLearning(): EpisodeLearning | null {
    if (!this.options.learningEpoch || !this.canTeach()) return null;
    const state = emptyEpisodeLearning(this.options.learningEpoch),
      cache = new Map<string, PlannerCell>();
    state.loadCell = (key) => {
      if (!this.canTeach()) {
        cache.clear();
        return undefined;
      }
      const cached = cache.get(key);
      if (cached) {
        cache.delete(key);
        cache.set(key, cached);
        return cached;
      }
      const row = this.storage.sql
        .exec<{ body: string }>('SELECT body FROM transit_episode_learning WHERE cell=?', key)
        .toArray()[0];
      if (!row) return undefined;
      const cell = JSON.parse(row.body) as PlannerCell;
      cache.set(key, cell);
      if (cache.size > 128) cache.delete(cache.keys().next().value!);
      return cell;
    };
    state.recentCells = (prefix, nowMs) => {
      const dimensions = JSON.parse(prefix) as unknown[],
        out: PlannerCell[] = [];
      // At most the current/previous two hour bands and day types. Each
      // lookup is a primary-key seek, not a scan of the planner archive.
      for (const offset of [0, 1, 2]) {
        const bands = zagrebBands((nowMs - offset * HOUR_MS) / 1000);
        const cell = state.loadCell!(JSON.stringify([...dimensions, bands.hourBand, bands.dayType]));
        if (cell && cell.latestAtMs > nowMs - 90 * 60_000) out.push(cell);
      }
      return out;
    };
    // Cache invalidation after each committed frame is explicit and cheap.
    Object.defineProperty(state, 'invalidate', { value: () => cache.clear() });
    return state;
  }
  private write(stream: string, saved: StoredCheckpoint) {
    const body = JSON.stringify(saved);
    if (new TextEncoder().encode(body).length > 128_000) throw new Error('transit history: checkpoint too large');
    const cp = saved.checkpoint;
    const due =
      cp.pending.length && cp.previous
        ? cp.previous.receivedAtMs + (cp.suspended ? RESUME_GAP_MS : SOURCE_GAP_MS) + 1
        : Number.MAX_SAFE_INTEGER;
    this.storage.sql.exec(
      'INSERT INTO transit_episode_checkpoint VALUES (?,?,?,?) ON CONFLICT(stream) DO UPDATE SET cursor=excluded.cursor,next_due=excluded.next_due,body=excluded.body',
      stream,
      cp.cursorMs,
      due,
      body,
    );
  }
  private enqueue(finals: FinalEpisode[], coverage: HistoryCoverage[], expected: ExpectedBoardingOccurrence[]) {
    const groups = new Map<string, Omit<HistoryBatch, 'sequence'>>();
    const group = (at: number) => {
      const month = historyMonth(at);
      let batch = groups.get(month);
      if (!batch) {
        batch = { version: 1, source: this.salt, month, cells: [], visits: [], coverage: [], expected: [] };
        groups.set(month, batch);
      }
      return batch;
    };
    const flush = (batch: Omit<HistoryBatch, 'sequence'>) => {
      if (JSON.stringify(batch).length > 120_000) {
        this.outbox.enqueue(batch);
        groups.delete(batch.month);
      }
    };
    for (const final of finals) {
      const cell = durationCell(final.episode, this.options, final.classification);
      if (!cell) {
        this.outbox.count('dropped-episodes');
        continue;
      }
      const batch = group(cell.bucketStartMs);
      batch.cells.push(cell);
      if (final.episode.kind === 'stop')
        batch.visits.push({ ...final.episode, ...(final.expectedKey ? { expectedKey: final.expectedKey } : {}) });
      flush(batch);
    }
    for (const slice of coverage) {
      const batch = group(slice.fromMs);
      batch.coverage.push(slice);
      flush(batch);
    }
    for (const occurrence of expected) {
      const batch = group(occurrence.originalScheduledMs);
      batch.expected.push(occurrence);
      flush(batch);
    }
    for (const batch of groups.values()) this.outbox.enqueue(batch);
  }
  expectedThrough(): number | null {
    const text = this.meta('expected-checkpoint');
    if (!text) return null;
    const checkpoint = JSON.parse(text) as { releaseId: string | null; throughMs: number };
    return checkpoint.releaseId === this.options.releaseId ? checkpoint.throughMs : null;
  }
  /** Backfill is restartable, and never competes with live evidence for the
   * last half of the outbox. Advance only after every expected item is queued. */
  commitExpectedWindow(expected: readonly ExpectedBoardingOccurrence[], throughMs: number): boolean {
    const batches: Omit<HistoryBatch, 'sequence'>[] = [];
    let current: Omit<HistoryBatch, 'sequence'> | null = null, size = 0;
    for (const occurrence of expected) {
      const month = historyMonth(occurrence.originalScheduledMs);
      const bytes = new TextEncoder().encode(JSON.stringify(occurrence)).length;
      if (bytes > 100_000) throw new Error('history: expected occurrence too large');
      if (!current || current.month !== month || size + bytes > 120_000) {
        current = { version: 1, source: this.salt, month, cells: [], visits: [], coverage: [], expected: [] };
        batches.push(current); size = 1024;
      }
      current.expected.push(occurrence); size += bytes + 1;
    }
    return this.storage.transactionSync(() => {
      this.assertConfiguration();
      if (this.outbox.pendingBatches() + batches.length > HISTORY_BACKLOG_BATCHES / 2) return false;
      for (const batch of batches) {
        if (!this.outbox.enqueue(batch)) throw new Error('history: expected batch not queued');
      }
      this.setMeta('expected-checkpoint', JSON.stringify({ releaseId: this.options.releaseId ?? null, throughMs }));
      return true;
    });
  }
  consumeFrame(
    frames: readonly TransitFrame[],
    lookup: CrossingTraversalLookup,
    nowMs: number,
    commitState?: () => void,
    committedLearning?: (learning: EpisodeLearning) => void,
    coverage: HistoryCoverage[] = [],
    expected: ExpectedBoardingOccurrence[] = [],
  ): { episodes: number; acceptedReports: number } {
    commitState?.();
    if (!Number.isSafeInteger(nowMs) || nowMs <= 0 || frames.reduce((n, f) => n + f.reports.length, 0) > 10_000)
      throw new TypeError('transit history: invalid batch');
    let episodes = 0,
      acceptedReports = 0;
    this.storage.transactionSync(() => {
      this.assertConfiguration();
      const finals: FinalEpisode[] = [];
      let failed = false;
      const teach = this.canTeach();
      const consume = (final: FinalEpisode) => {
        finals.push(final);
        episodes++;
        if (teach && final.classification !== 'terminal-layover') {
          const state = emptyEpisodeLearning(this.options.learningEpoch!),
            keys = episodeLearningKeys(final.episode);
          for (const key of keys) {
            const row = this.storage.sql
              .exec<{ body: string }>('SELECT body FROM transit_episode_learning WHERE cell=?', key)
              .toArray()[0];
            if (row) state.cells[key] = JSON.parse(row.body) as PlannerCell;
          }
          learnEpisode(state, final.episode);
          trimEpisodeLearning(state, nowMs);
          for (const key of keys) if (state.cells[key])
            this.storage.sql.exec(
              'INSERT INTO transit_episode_learning VALUES (?,?) ON CONFLICT(cell) DO UPDATE SET body=excluded.body',
              key,
              JSON.stringify(state.cells[key]),
            );
        }
      };
      for (const frame of frames) {
        try {
          const result = this.storage.transactionSync(() => {
            if (!/^[a-f0-9]{64}$/.test(frame.streamKey)) throw new TypeError('transit history: invalid stream');
            const saved = this.readCheckpoint(frame.streamKey),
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
            this.write(frame.streamKey, saved);
            return { completed, accepted };
          });
          acceptedReports += result.accepted;
          for (const final of result.completed) consume(final);
        } catch {
          failed = true;
          this.outbox.count('measurement-failures');
        }
      }
      for (const row of this.storage.sql
        .exec<{
          stream: string;
          body: string;
        }>('SELECT stream,body FROM transit_episode_checkpoint WHERE next_due<=?', nowMs)
        .toArray()) {
        const saved = JSON.parse(row.body) as StoredCheckpoint,
          step = censorEpisodeCheckpoint(saved.checkpoint, nowMs, row.stream);
        saved.checkpoint = step.checkpoint;
        this.write(row.stream, saved);
        for (const final of step.finalized) consume(final);
      }
      if (failed) coverage = coverage.map((c) => ({ ...c, joined: false }));
      this.enqueue(finals, coverage, expected);
      this.setMeta('last-receipt', String(nowMs));
      const through = Math.max(0, ...coverage.filter((c) => c.fresh && c.joined).map((c) => c.sourceThroughMs ?? 0));
      if (through)
        this.setMeta('persistedThroughMs', String(Math.max(Number(this.meta('persistedThroughMs') ?? 0), through)));
    });
    if (committedLearning && this.options.learningEpoch)
      committedLearning(emptyEpisodeLearning(this.options.learningEpoch));
    return { episodes, acceptedReports };
  }
  prune(nowMs: number) {
    const day = Math.floor(nowMs / DAY_MS);
    if (Number(this.meta('pruned-day') ?? -1) === day) return;
    this.storage.transactionSync(() => {
      this.storage.sql.exec('DELETE FROM transit_episode_checkpoint WHERE cursor<?', nowMs - DAY_MS);
      this.storage.sql.exec(
        "DELETE FROM transit_observation_meta WHERE key GLOB 'cursoralias:*' AND value NOT IN (SELECT stream FROM transit_episode_checkpoint)",
      );
      for (const row of this.storage.sql.exec<{ cell: string; body: string }>(
        'SELECT cell,body FROM transit_episode_learning',
      )) {
        if (!this.options.learningEpoch) break;
        const state = emptyEpisodeLearning(this.options.learningEpoch);
        state.cells[row.cell] = JSON.parse(row.body) as PlannerCell;
        trimEpisodeLearning(state, nowMs);
        if (!state.cells[row.cell])
          this.storage.sql.exec('DELETE FROM transit_episode_learning WHERE cell=?', row.cell);
        else
          this.storage.sql.exec(
            'UPDATE transit_episode_learning SET body=? WHERE cell=?',
            JSON.stringify(state.cells[row.cell]),
            row.cell,
          );
      }
      this.setMeta('pruned-day', String(day));
    });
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
