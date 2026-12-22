// The month object's storage: observation partitions, final stop visits, expected boardings and daily
// rollups, written once per 15-minute delivery instead of once per tick.
//
// Every table is keyed by time only and has no secondary index (WITHOUT ROWID, so an upsert is one row
// written). A row's body holds one gzip JSON segment per route; '' is the fleet-wide coverage and '#links'
// the visit-to-expectation link facts of a visit slot. A delivery therefore writes about six rows however
// many routes it touches, and a read for one route decodes only that route's segment. Measured on the
// sealed day 2026-12-03: a row per (hour, route) would have cost ~20 rows per delivery.
//
// Semantics are those of the pre-rewrite archive (test/twin/history-golden.workers.test.ts, and on the sealed
// day 2026-12-03 scripts/history-sealed-day.mjs): cells merge per (cell key, hour) in arrival order; coverage
// merges per (route, start); a visit is kept once per event; reports read rollups for whole-band days and
// hourly partitions otherwise. Three rules are explicit where the old archive depended on arrival order or
// stalled: an expectation links to the latest visit that names it (by evidence time, then event id); an
// hour's passenger waits are finalised once the twin has delivered through 2 h 30 after the hour starts (or
// 6 h after it starts, if deliveries stop), and a job the kernel refuses is counted and skipped; at the
// service-date boundary of night lines a refused hour is retried with its own service spell only. Days roll
// up and export six hours after they close.
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  DAY_MS,
  HOUR_MS,
  historyCellKey,
  mergeDurationHistograms,
  mergeHistoryCells,
  passengerWaitCell,
  type DurationCell,
  type HistoryCell,
  type HistoryVersions,
  type WaitCell,
} from '../../shared/motion/transit-history';
import { poolPassengerWait } from '../../shared/passenger-wait';
import { zagrebDate } from '../../shared/motion/episode-learning';
import { arrivalPartition, type ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import { projectBoardingProxy, type BoardingScope, type StopVisit } from '../../shared/transit-observations';
import { TRANSIT_BAND_HOURS, type TransitReportQuery, type TransitTimeBand } from '../../shared/statistika-v2';
import type { HistoryDelivery, HistoryDeliveryAck } from './history-delivery';
import { historyMonth, historyScopeKey, type HistoryCoverage, zagrebHour, zagrebMidnight } from './history-batch';
import { validateHistoryQuery } from './transit-history-store';
import type { DayFactsBuilder } from '../../shared/stats/day-facts';

export const SLOT_MS = 15 * 60_000;
/** Working partitions, visits and expectations; rollups; delivery receipts. */
export const PARTITION_KEEP_MS = 14 * DAY_MS;
export const WORKING_KEEP_MS = 3 * DAY_MS;
export const ROLLUP_KEEP_DAYS = 91;
export const RECEIPT_KEEP_MS = 3 * DAY_MS;
/** Night routes name expectations scheduled up to ~25 h after the visit (2026-12-03: min -24.4 h). */
export const LINK_LOOKBACK_MS = 27 * HOUR_MS;
/** A re-finalised duplicate of an event (a restored twin) lands within this of the original. */
export const DUPLICATE_WINDOW_MS = HOUR_MS;
export const HISTORY_DELIVERY_BYTES = 24_000_000;
/** Passenger-wait hours finalised per alarm turn; the rest continue one second later. */
export const FINALIZE_HOURS_PER_TURN = 6;
/** An hour [H, H+1h) is finalised once deliveries reach H + 2 h 30 (the guard hour after it, plus the
 * twin's late finals and its send held until a checkpoint), or at H + 6 h whatever was delivered. */
export const FINALIZE_AFTER_DELIVERED_MS = 2.5 * HOUR_MS;
export const FINALIZE_FALLBACK_MS = 6 * HOUR_MS;
/** Attempts at an hour whose finalisation itself fails before it is dropped and counted. */
export const FINALIZE_HOUR_ATTEMPTS = 3;
const FLEET = '';
const LINKS = '#links';
const BANDS = Object.keys(TRANSIT_BAND_HOURS) as TransitTimeBand[];

export const nextDay = (day: string) => new Date(Date.parse(day + 'T12:00:00Z') + DAY_MS).toISOString().slice(0, 10);
const hourOf = (at: number) => Math.floor(at / HOUR_MS) * HOUR_MS;
const slotOf = (at: number) => Math.floor(at / SLOT_MS) * SLOT_MS;
const maxNullable = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));
const UTF8 = new TextEncoder(), UTF8_DECODER = new TextDecoder();
/** SQLite's BINARY collation: UTF-8 byte order, which JavaScript's UTF-16 comparison is not beyond the BMP. */
export function compareText(a: string, b: string): number {
  if (a === b) return 0;
  const x = UTF8.encode(a), y = UTF8.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

// ---- rows of route segments ------------------------------------------------------------------------

/** A body: u32 header length, the header JSON [[segment, bytes], ...] in name order, then the gzip segments. */
export class SegmentRow {
  private readonly raw = new Map<string, Uint8Array>();
  private readonly values = new Map<string, unknown>();
  private readonly dirty = new Set<string>();
  constructor(body?: ArrayBuffer | Uint8Array | null) {
    if (!body) return;
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
    const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length))) as [string, number][];
    let at = 4 + length;
    for (const [name, size] of header) {
      this.raw.set(name, bytes.subarray(at, at + size));
      at += size;
    }
  }
  names(): string[] {
    return [...new Set([...this.raw.keys(), ...this.values.keys()])].sort(compareText);
  }
  has(name: string): boolean {
    return this.raw.has(name) || this.values.has(name);
  }
  /** The decoded segment; the same object until encode(), so callers may change it and then touch(). */
  get<T>(name: string): T | undefined {
    if (this.values.has(name)) return this.values.get(name) as T;
    const raw = this.raw.get(name);
    if (!raw) return undefined;
    const value = JSON.parse(UTF8_DECODER.decode(gunzipSync(raw))) as T;
    this.values.set(name, value);
    return value;
  }
  /** A fresh decode, never shared with a later write. */
  read<T>(name: string): T | undefined {
    const raw = this.raw.get(name);
    if (raw && !this.dirty.has(name)) return JSON.parse(UTF8_DECODER.decode(gunzipSync(raw))) as T;
    const value = this.values.get(name);
    return value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as T);
  }
  set(name: string, value: unknown): void {
    this.values.set(name, value);
    this.dirty.add(name);
  }
  touch(name: string): void {
    this.dirty.add(name);
  }
  get changed(): boolean {
    return this.dirty.size > 0;
  }
  encode(): Uint8Array {
    const parts: [string, Uint8Array][] = this.names().map((name) => [name,
      this.dirty.has(name) ? new Uint8Array(gzipSync(Buffer.from(JSON.stringify(this.values.get(name))))) : this.raw.get(name)!]);
    const header = UTF8.encode(JSON.stringify(parts.map(([name, bytes]) => [name, bytes.length])));
    const out = new Uint8Array(4 + header.length + parts.reduce((n, [, b]) => n + b.length, 0));
    new DataView(out.buffer).setUint32(0, header.length);
    out.set(header, 4);
    let at = 4 + header.length;
    for (const [, bytes] of parts) {
      out.set(bytes, at);
      at += bytes.length;
    }
    return out;
  }
}

/** [start, end, fresh, joined, source]: one merged (route, start) coverage row of the old archive. */
export type CoverageRow = [number, number, 0 | 1, 0 | 1, number | null];
export interface PartitionSegment {
  /** Stored cell bodies, merged per key in arrival order. */
  cells: HistoryCell[];
  coverage: CoverageRow[];
  /** The hour's newest source stamp over fresh and joined slices (old coverage-hours source). */
  source: number | null;
}
export type StoredVisit = StopVisit & { expectedKey?: string };
/** A visit as delivered, in arrival order within its slot and route. A trailing expectedKey is kept in the
 * slot's link facts instead, so the two 64-character ids of a visit are stored once (2026-12-03: 3 MB a day).
 * Its boarding scope is derived again on reading (the same projection as at delivery). */
export type VisitEntry = StoredVisit;
/** [expected key, the visit's evidenceThroughMs, route segment, index of the visit in it]. */
export type LinkFact = [string, number, string, number];
/** An occurrence as last delivered, kept at the position of its first delivery. */
export type ExpectedEntry = ExpectedBoardingOccurrence;
export interface ExpectedSegment {
  expected: ExpectedEntry[];
  /** Waiting-hour jobs: (scope JSON, versions of the first expectation that opened the job). */
  jobs: [string, HistoryVersions][];
}

export interface HistoryState {
  /** Deliveries applied, the arrival order of every fact. */
  order: number;
  firstCell: number | null;
  lastCell: number | null;
  /** Newest source stamp of fresh, joined coverage (old coverage-hours max). */
  through: number | null;
  firstVisit: number | null;
  /** Hours with expectations not yet finalised. */
  waitHours: number[];
  /** Days with cells, not yet rolled up and exported. */
  openDays: string[];
  prunedOn: string | null;
  lastDeliveryMs: number | null;
  /** Waiting jobs the kernel refused (counted, never retried), and the last few of them. */
  waitErrors: number;
  waitFailures: [string, string, string][];
  /** An hour whose finalisation itself failed: attempts so far; dropped (and counted) after three. */
  waitHourAttempts: Record<string, number>;
  /** Delivered items dropped: malformed, another month, or a day already exported. */
  dropped: number;
  /** Dropped and ignored items by reason (invalid, other-month, sealed, floor), and deliveries left empty. */
  droppedBy: Record<string, number>;
  emptyDeliveries: number;
  /** The largest throughMs of an accepted delivery: what the twin has sent so far. */
  deliveredThroughMs: number | null;
  /** The day whose default report was last precomputed. */
  defaultReportThrough: string | null;
  /** Exported days still to be boiled down for the statistics page, and how often that failed. */
  factDays: string[];
  factAttempts: number;
}
const EMPTY_STATE: HistoryState = { order: 0, firstCell: null, lastCell: null, through: null, firstVisit: null, waitHours: [],
  openDays: [], prunedOn: null, lastDeliveryMs: null, waitErrors: 0, waitFailures: [], waitHourAttempts: {}, dropped: 0, droppedBy: {},
  emptyDeliveries: 0, deliveredThroughMs: null, defaultReportThrough: null, factDays: [], factAttempts: 0 };

export interface StorageCounters {
  rowsRead: number;
  rowsWritten: number;
  bytesWritten: number;
  largestRow: number;
}

export function ensureHistoryTables(sql: SqlStorage) {
  for (const ddl of [
    'CREATE TABLE IF NOT EXISTS "partition" (bucket INTEGER NOT NULL PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS visits (slot15 INTEGER NOT NULL PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS expected (bucket INTEGER NOT NULL PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS rollup (service_date TEXT NOT NULL, band TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY(service_date, band)) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS receipts (source TEXT NOT NULL, sequence INTEGER NOT NULL, hash TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(source, sequence)) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS exports (day TEXT NOT NULL PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS meta (key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID',
  ])
    sql.exec(ddl);
}

/** Entity filters apply to their own measurement section; a platform and route selection also includes
 * that route's crossings, matching the public API (the old SQL selection clauses). */
export function matchesSelection(cell: HistoryCell, query: TransitReportQuery): boolean {
  if (query.routeId !== undefined && cell.routeId !== query.routeId) return false;
  if (query.direction !== undefined && cell.direction !== query.direction) return false;
  if (query.mode !== undefined && cell.mode !== query.mode) return false;
  const entity = cell.kind === 'passenger-wait' ? cell.summary.scope.platformId : cell.entityId;
  const proxy = cell.kind === 'passenger-wait' ? cell.summary.scope.proxy : '';
  const entities: boolean[] = [];
  if (query.platformId !== undefined) entities.push(cell.kind !== 'crossing-wait' && entity === query.platformId);
  if (query.crossingId !== undefined || (query.platformId !== undefined && query.routeId !== undefined))
    entities.push(cell.kind === 'crossing-wait' && (query.crossingId === undefined || entity === query.crossingId));
  if (entities.length && !entities.some(Boolean)) return false;
  if (query.proxy !== undefined && cell.kind === 'passenger-wait' && proxy !== query.proxy) return false;
  return true;
}

/** Coverage of a cell's hour: route-specific when that route has any coverage in the hour, else fleet-wide. */
function hourCoverage(rows: readonly CoverageRow[] | undefined) {
  let fresh = 0, joined = 0, joint = 0;
  for (const [start, end, f, j] of rows ?? []) {
    if (f) fresh += end - start;
    if (j) joined += end - start;
    if (f && j) joint += end - start;
  }
  return { fresh, joined, joint };
}

/** One-pass equivalent of folding mergeHistoryCells over cells of one key, in order (spike S5): sets,
 * sums and histograms once; passenger waits still pooled pairwise in order, which keeps the floats
 * identical to the fold. A 90-day report fold was quadratic in the bucket sets (17 s on 2026-12-03 data). */
export function mergeMany(cells: HistoryCell[]): HistoryCell {
  if (cells.length === 1) return cells[0];
  const a = cells[0];
  const observed = new Set<number>(), available = new Set<number>(), releases = new Set<string>();
  let start = Infinity, end = -Infinity, through = -Infinity;
  const coverage = a.coverage ? { exposureMs: 0, freshMs: 0, joinedMs: 0, freshJoinedMs: 0 } : undefined;
  for (const c of cells) {
    for (const bucket of c.observedBuckets ?? [c.bucketStartMs]) observed.add(bucket);
    for (const bucket of c.availableBuckets ?? []) available.add(bucket);
    for (const release of c.releaseIds) releases.add(release);
    start = Math.min(start, c.bucketStartMs);
    end = Math.max(end, c.bucketEndMs);
    through = Math.max(through, c.persistedThroughMs);
    if (coverage && c.coverage) {
      coverage.exposureMs += c.coverage.exposureMs;
      coverage.freshMs += c.coverage.freshMs;
      coverage.joinedMs += c.coverage.joinedMs;
      coverage.freshJoinedMs += c.coverage.freshJoinedMs;
    }
  }
  const base = { ...a, observedBuckets: [...observed], availableBuckets: [...available], bucketStartMs: start, bucketEndMs: end,
    persistedThroughMs: through, releaseIds: [...releases].sort(), ...(coverage ? { coverage } : {}) };
  if (a.kind === 'passenger-wait') {
    let summary = a.summary;
    for (let i = 1; i < cells.length; i++) {
      const next = cells[i];
      if (next.kind !== 'passenger-wait') throw new TypeError('transit history: incompatible kind');
      const pooled = poolPassengerWait([summary, next.summary]);
      if (!pooled.ok) throw new TypeError(`transit history: ${pooled.reason}`);
      summary = pooled.summary;
    }
    return { ...base, kind: 'passenger-wait', summary } as WaitCell;
  }
  const d = cells as DurationCell[];
  let histogram = d[0].histogram;
  for (let i = 1; i < d.length; i++) histogram = mergeDurationHistograms(histogram, d[i].histogram);
  const dates = new Set<string>();
  for (const c of d) for (const date of c.serviceDates) dates.add(date);
  let samples = 0, qualified = 0, complete = 0, ambiguous = 0, censored = 0, lower = 0, upper = 0;
  for (const c of d) {
    samples += c.samples;
    qualified += c.qualifiedSamples;
    complete += c.counts.complete;
    ambiguous += c.counts.ambiguous;
    censored += c.counts.censored;
    lower += c.lowerDurationSumSec;
    upper += c.finiteUpperDurationSumSec;
  }
  return { ...base, kind: a.kind, samples, qualifiedSamples: qualified, counts: { complete, ambiguous, censored },
    serviceDates: [...dates].sort(), lowerDurationSumSec: lower, finiteUpperDurationSumSec: upper, histogram } as DurationCell;
}

export class HistoryStore {
  readonly counters: StorageCounters = { rowsRead: 0, rowsWritten: 0, bytesWritten: 0, largestRow: 0 };
  constructor(private readonly storage: DurableObjectStorage) {
    ensureHistoryTables(storage.sql);
  }

  // ---- SQL with counters -------------------------------------------------------------------------
  q<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]): T[] {
    const cursor = this.storage.sql.exec<T>(query, ...bindings);
    const rows = cursor.toArray();
    this.counters.rowsRead += cursor.rowsRead;
    this.counters.rowsWritten += cursor.rowsWritten;
    return rows;
  }
  /** One row at a time: a day of visit slots is too large to hold at once in a 128 MB isolate. */
  *each<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]): Generator<T> {
    const cursor = this.storage.sql.exec<T>(query, ...bindings);
    try {
      for (const row of cursor) yield row;
    } finally {
      this.counters.rowsRead += cursor.rowsRead;
    }
  }
  private put(table: string, key: SqlStorageValue[], row: SegmentRow) {
    const body = row.encode();
    const columns = table === 'rollup' ? '(service_date, band, body)' : table === 'visits' ? '(slot15, body)' : '(bucket, body)';
    const conflict = table === 'rollup' ? 'service_date, band' : table === 'visits' ? 'slot15' : 'bucket';
    this.q(`INSERT INTO "${table}" ${columns} VALUES (${key.map(() => '?').join(',')},?) ON CONFLICT(${conflict}) DO UPDATE SET body=excluded.body`,
      ...key, body.buffer as ArrayBuffer);
    this.counters.bytesWritten += body.length;
    this.counters.largestRow = Math.max(this.counters.largestRow, body.length);
  }
  meta(key: string): string | null {
    return this.q<{ value: string }>('SELECT value FROM meta WHERE key=?', key)[0]?.value ?? null;
  }
  setMeta(key: string, value: string) {
    this.q('INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value);
  }
  state(): HistoryState {
    const text = this.meta('state');
    return text ? { ...EMPTY_STATE, ...(JSON.parse(text) as HistoryState) }
      : { ...EMPTY_STATE, waitHours: [], openDays: [], waitFailures: [], waitHourAttempts: {}, droppedBy: {}, factDays: [] };
  }
  saveState(state: HistoryState) {
    this.setMeta('state', JSON.stringify(state));
  }
  floor(): string | null {
    return this.meta('floor');
  }
  private row(table: 'partition' | 'visits' | 'expected', key: number, cache: Map<number, SegmentRow>): SegmentRow {
    let row = cache.get(key);
    if (!row) {
      const column = table === 'visits' ? 'slot15' : 'bucket';
      row = new SegmentRow(this.q<{ body: ArrayBuffer }>(`SELECT body FROM "${table}" WHERE ${column}=?`, key)[0]?.body);
      cache.set(key, row);
    }
    return row;
  }
  private sealedDays(fromDay: string, toDay: string): Set<string> {
    return new Set(this.q<{ day: string }>('SELECT day FROM exports WHERE day>=? AND day<=?', fromDay, toDay).map((r) => r.day));
  }

  // ---- delivery ----------------------------------------------------------------------------------

  /** Idempotent on (source, sequence): a repeated pair is a duplicate whatever its body, and writes nothing.
   * Never throws on content: a malformed delivery or one for another month is refused; a malformed item, an
   * item of another month and an item of a day already exported are dropped, and an item before the floor is
   * ignored, each counted by reason. A well-formed delivery is acknowledged even when nothing in it is kept,
   * so the twin never retries it. One transaction; one upsert per touched row. */
  deliver(d: HistoryDelivery, nowMs: number): HistoryDeliveryAck & { dropped?: Record<string, number> } {
    const refused = { accepted: false, duplicate: false };
    if (
      !d || d.version !== 2 || typeof d.source !== 'string' || !/^[\da-f]{64}$/.test(d.source) || !/^\d{4}-\d{2}$/.test(d.month)
      || !Number.isSafeInteger(d.sequence) || d.sequence < 0 || !Number.isSafeInteger(d.fromMs) || !Number.isSafeInteger(d.throughMs)
      || d.throughMs < d.fromMs || ![d.cells, d.visits, d.expected, d.coverage].every(Array.isArray)
    ) {
      console.error('[history] invalid-delivery');
      return refused;
    }
    const body = JSON.stringify(d);
    if (body.length > HISTORY_DELIVERY_BYTES) {
      console.error(`[history] oversized-delivery bytes=${body.length}`);
      return refused;
    }
    const hash = createHash('sha256').update(body).digest('hex');
    return this.storage.transactionSync(() => {
      const receipt = this.q<{ hash: string }>('SELECT hash FROM receipts WHERE source=? AND sequence=?', d.source, d.sequence)[0];
      if (receipt) {
        // A different body under a used pair (a restored twin) is still the same window: never applied twice.
        if (receipt.hash !== hash) console.error(`[history] repeated-pair-new-body source=${d.source.slice(0, 8)} sequence=${d.sequence}`);
        return { accepted: false, duplicate: true };
      }
      const month = this.meta('month');
      if (month && month !== d.month) {
        console.error(`[history] wrong-shard month=${d.month} shard=${month}`);
        return refused;
      }
      const floor = this.floor();
      const days = new Set<string>();
      const inMonth = (at: unknown): at is number => Number.isSafeInteger(at) && (at as number) > 0 && historyMonth(at as number) === d.month;
      for (const at of [...d.cells.map((c) => c?.bucketStartMs), ...d.visits.map((v) => v?.evidenceThroughMs),
        ...d.expected.map((e) => e?.originalScheduledMs), ...d.coverage.map((c) => c?.fromMs)])
        if (inMonth(at)) days.add(zagrebDate(at));
      const sorted = [...days].sort();
      const sealed = sorted.length ? this.sealedDays(sorted[0], sorted.at(-1)!) : new Set<string>();
      const dropped: Record<string, number> = {};
      const drop = (reason: string) => ((dropped[reason] = (dropped[reason] ?? 0) + 1), false);
      // Days before the floor belong to legacy imports; days already exported are closed.
      const keep = (at: unknown): at is number => {
        if (!Number.isSafeInteger(at) || (at as number) <= 0) return drop('invalid');
        if (!inMonth(at)) return drop('other-month');
        const day = zagrebDate(at);
        if (sealed.has(day)) return drop('sealed');
        return floor === null || day >= floor || drop('floor');
      };
      const cells = d.cells.filter((c) => (c && typeof c.routeId === 'string' ? keep(c.bucketStartMs) : drop('invalid')));
      const visits: { visit: StoredVisit; scope: BoardingScope }[] = [];
      for (const visit of d.visits) {
        if (!visit || !keep(visit.evidenceThroughMs)) continue;
        let projection: ReturnType<typeof projectBoardingProxy>;
        try { projection = projectBoardingProxy(visit); }
        catch { drop('invalid'); continue; }
        if (projection.kind === 'excluded' || visit.mode === null || visit.direction === null) continue;
        visits.push({ visit, scope: { ...projection.value.scope, mode: visit.mode, direction: visit.direction } });
      }
      const expected = d.expected.filter((e) => (e && typeof e.key === 'string' && e.scope && typeof e.scope.routeId === 'string'
        && e.epoch && typeof e.epoch === 'object' && typeof e.epoch.methodVersion === 'string' && typeof e.serviceSpellId === 'string'
        ? keep(e.originalScheduledMs) : drop('invalid')));
      const coverage = d.coverage.filter((c) => {
        if (!c || !keep(c.fromMs)) return false;
        if (!Number.isSafeInteger(c.toMs) || c.toMs <= c.fromMs || c.toMs - c.fromMs > HOUR_MS) return drop('invalid');
        return true;
      });
      const count = Object.entries(dropped).reduce((n, [reason, k]) => n + (reason === 'floor' ? 0 : k), 0);
      if (count) console.error(`[history] dropped-items ${JSON.stringify(dropped)} sequence=${d.sequence}`);
      if (!month) this.setMeta('month', d.month);
      const state = this.state();
      state.order++;
      state.dropped += count;
      for (const [reason, k] of Object.entries(dropped)) state.droppedBy[reason] = (state.droppedBy[reason] ?? 0) + k;
      if (!cells.length && !visits.length && !expected.length && !coverage.length) state.emptyDeliveries++;
      state.deliveredThroughMs = state.deliveredThroughMs === null ? d.throughMs : Math.max(state.deliveredThroughMs, d.throughMs);
      const partitions = new Map<number, SegmentRow>(), slots = new Map<number, SegmentRow>(), expectedRows = new Map<number, SegmentRow>();
      const open = new Set(state.openDays);
      // Cells, then visits, then expectations, then coverage: the old ingest's order.
      for (const cell of cells) {
        try {
          this.addCell(this.row('partition', hourOf(cell.bucketStartMs), partitions), cell);
        } catch {
          // A cell that cannot merge with the stored one of its key (another kind) would fail every retry.
          state.dropped++;
          state.droppedBy.invalid = (state.droppedBy.invalid ?? 0) + 1;
          dropped.invalid = (dropped.invalid ?? 0) + 1;
          continue;
        }
        state.firstCell = state.firstCell === null ? cell.bucketStartMs : Math.min(state.firstCell, cell.bucketStartMs);
        state.lastCell = state.lastCell === null ? cell.bucketStartMs : Math.max(state.lastCell, cell.bucketStartMs);
        open.add(zagrebDate(cell.bucketStartMs));
      }
      const events = new Map<string, Set<string>>(); // slot|route -> event ids
      const known = (slot: number, route: string) => {
        const key = slot + '|' + route;
        let ids = events.get(key);
        if (!ids) {
          const segment = this.row('visits', slot, slots).get<VisitEntry[]>(route);
          ids = new Set((segment ?? []).map((v) => v.eventId));
          events.set(key, ids);
        }
        return ids;
      };
      for (const { visit, scope } of visits) {
        const at = visit.evidenceThroughMs, route = scope.routeId;
        // The first version of an event is kept (a restored twin can finalise one again with later evidence).
        let duplicate = false;
        for (let slot = slotOf(at - DUPLICATE_WINDOW_MS); slot <= at + DUPLICATE_WINDOW_MS && !duplicate; slot += SLOT_MS)
          duplicate = known(slot, route).has(visit.eventId);
        if (duplicate) continue;
        const row = this.row('visits', slotOf(at), slots);
        const segment = row.get<VisitEntry[]>(route) ?? [];
        const keys = Object.keys(visit), trailing = visit.expectedKey !== undefined && keys[keys.length - 1] === 'expectedKey';
        const { expectedKey, ...rest } = visit;
        segment.push(trailing ? (rest as StoredVisit) : visit);
        row.set(route, segment);
        known(slotOf(at), route).add(visit.eventId);
        state.firstVisit = state.firstVisit === null ? at : Math.min(state.firstVisit, at);
        if (expectedKey !== undefined) {
          const links = row.get<LinkFact[]>(LINKS) ?? [];
          links.push([expectedKey, at, route, segment.length - 1]);
          row.set(LINKS, links);
        }
      }
      const waits = new Set(state.waitHours);
      expected.forEach((occurrence) => {
        const hour = hourOf(occurrence.originalScheduledMs);
        const row = this.row('expected', hour, expectedRows);
        const segment = row.get<ExpectedSegment>(occurrence.scope.routeId) ?? { expected: [], jobs: [] };
        const at = segment.expected.findIndex((e) => e.key === occurrence.key);
        if (at >= 0) segment.expected[at] = occurrence;
        else segment.expected.push(occurrence);
        const scope = JSON.stringify(occurrence.scope);
        if (!segment.jobs.some(([s]) => s === scope))
          segment.jobs.push([scope, { learningVersion: 'restored', catalogueVersion: occurrence.epoch.compatibilityKey!,
            releaseId: occurrence.epoch.releaseId }]);
        row.set(occurrence.scope.routeId, segment);
        waits.add(hour);
      });
      for (const slice of coverage) {
        this.addCoverage(this.row('partition', hourOf(slice.fromMs), partitions), slice);
        state.through = maxNullable(state.through, slice.fresh && slice.joined ? slice.sourceThroughMs : null);
      }
      for (const [bucket, row] of partitions) if (row.changed) this.put('partition', [bucket], row);
      for (const [slot, row] of slots) if (row.changed) this.put('visits', [slot], row);
      for (const [bucket, row] of expectedRows) if (row.changed) this.put('expected', [bucket], row);
      state.openDays = [...open].sort();
      state.waitHours = [...waits].sort((a, b) => a - b);
      state.lastDeliveryMs = nowMs;
      this.saveState(state);
      this.q('INSERT INTO receipts VALUES (?,?,?,?)', d.source, d.sequence, hash, nowMs);
      return { accepted: true, duplicate: false, ...(Object.keys(dropped).length ? { dropped } : {}) };
    });
  }
  private addCell(row: SegmentRow, cell: HistoryCell) {
    const segment = row.get<PartitionSegment>(cell.routeId) ?? { cells: [], coverage: [], source: null };
    const key = historyCellKey(cell), i = segment.cells.findIndex((c) => historyCellKey(c) === key);
    if (i >= 0) segment.cells[i] = mergeHistoryCells(segment.cells[i], cell);
    else segment.cells.push(cell);
    row.set(cell.routeId, segment);
  }
  private addCoverage(row: SegmentRow, slice: HistoryCoverage) {
    const route = slice.routeId ?? FLEET;
    const segment = row.get<PartitionSegment>(route) ?? { cells: [], coverage: [], source: null };
    const prior = segment.coverage.find((c) => c[0] === slice.fromMs);
    if (prior) {
      prior[1] = Math.max(prior[1], slice.toMs);
      prior[2] = prior[2] && slice.fresh ? 1 : 0;
      prior[3] = prior[3] && slice.joined ? 1 : 0;
      prior[4] = maxNullable(prior[4], slice.sourceThroughMs);
    } else
      segment.coverage.push([slice.fromMs, slice.toMs, slice.fresh ? 1 : 0, slice.joined ? 1 : 0, slice.sourceThroughMs]);
    segment.source = maxNullable(segment.source, slice.fresh && slice.joined ? slice.sourceThroughMs : null);
    row.set(route, segment);
  }

  // ---- reading cells -----------------------------------------------------------------------------

  /** Hourly cells of the windows, bucket order, each with its hour's coverage (the old readHourly). */
  readHourly(query: TransitReportQuery): { cells: HistoryCell[]; rowsRead: number } {
    validateHistoryQuery(query);
    const before = this.counters.rowsRead, cells: HistoryCell[] = [];
    for (const window of query.windows)
      for (const { bucket, body } of this.each<{ bucket: number; body: ArrayBuffer }>(
        'SELECT bucket, body FROM "partition" WHERE bucket>=? AND bucket<? ORDER BY bucket', window.fromMs, window.toMs)) {
        const row = new SegmentRow(body);
        const fleet = row.get<PartitionSegment>(FLEET);
        for (const route of query.routeId === undefined ? row.names() : [query.routeId]) {
          if (route === FLEET || route === LINKS || !row.has(route)) continue;
          const segment = row.read<PartitionSegment>(route)!;
          const coverage = hourCoverage(segment.coverage.length ? segment.coverage : fleet?.coverage);
          for (const cell of segment.cells) {
            if (!matchesSelection(cell, query)) continue;
            if (cell.kind !== 'passenger-wait')
              cell.coverage = { exposureMs: cell.bucketEndMs - cell.bucketStartMs, freshMs: coverage.fresh,
                joinedMs: coverage.joined, freshJoinedMs: coverage.joint };
            cell.observedBuckets = [cell.bucketStartMs];
            cell.availableBuckets = (cell.kind === 'passenger-wait'
              ? cell.summary.whole.freshJoinedMs >= cell.summary.whole.exposureMs
              : cell.coverage!.freshJoinedMs >= cell.coverage!.exposureMs) ? [cell.bucketStartMs] : [];
            cells.push(cell);
          }
        }
        void bucket;
      }
    return { cells, rowsRead: this.counters.rowsRead - before };
  }

  /** Rolled-up days by band where a day's requested hours are exactly one band, hourly otherwise. Cells of
   * one key are merged once at the end (mergeMany), in the order the pairwise fold would have used. */
  readCells(query: TransitReportQuery): { cells: HistoryCell[]; rowsRead: number } {
    validateHistoryQuery(query);
    const before = this.counters.rowsRead;
    const dates = new Map<string, number[]>();
    for (const w of query.windows)
      for (let at = w.fromMs; at < w.toMs; at += HOUR_MS) {
        const day = zagrebDate(at), hours = dates.get(day) ?? [];
        hours.push(at);
        dates.set(day, hours);
      }
    const groups = new Map<string, HistoryCell[]>();
    const accept = (cell: HistoryCell) => {
      const key = historyCellKey(cell), group = groups.get(key);
      if (group) group.push(cell);
      else groups.set(key, [cell]);
    };
    const days = [...dates.keys()].sort();
    const rolled = days.length ? this.sealedDays(days[0], days.at(-1)!) : new Set<string>();
    for (const [date, hours] of dates) {
      const all: number[] = [];
      for (let at = zagrebMidnight(date); at < zagrebMidnight(nextDay(date)); at += HOUR_MS) all.push(at);
      const band = BANDS.find((b) => JSON.stringify(all.filter((at) =>
        TRANSIT_BAND_HOURS[b].some(([a, z]) => zagrebHour(at) >= a && zagrebHour(at) < z))) === JSON.stringify(hours));
      if (band && rolled.has(date)) {
        const body = this.q<{ body: ArrayBuffer }>('SELECT body FROM rollup WHERE service_date=? AND band=?', date, band)[0]?.body;
        const row = new SegmentRow(body);
        for (const route of query.routeId === undefined ? row.names() : [query.routeId])
          for (const cell of row.read<HistoryCell[]>(route) ?? []) if (matchesSelection(cell, query)) accept(cell);
      } else {
        // At most one civil day is in memory; consecutive hours are one range read. Selection happens per
        // route segment and cell.
        const windows: { fromMs: number; toMs: number }[] = [];
        for (const at of hours) {
          const last = windows.at(-1);
          if (last?.toMs === at) last.toMs = at + HOUR_MS;
          else windows.push({ fromMs: at, toMs: at + HOUR_MS });
        }
        for (const cell of this.readHourly({ ...query, windows }).cells) accept(cell);
      }
    }
    return { cells: [...groups.values()].map(mergeMany), rowsRead: this.counters.rowsRead - before };
  }

  bounds() {
    const s = this.state();
    return { fromMs: s.firstCell, toMs: s.lastCell === null ? null : s.lastCell + HOUR_MS, persistedThroughMs: s.through };
  }

  /** Every band of a closed day, one rollup row per band with a segment per route. One hour of partitions is
   * decoded at a time (a whole real day does not fit a 128 MB isolate); each band folds its hours in order. */
  rollupDay(date: string) {
    const fromMs = zagrebMidnight(date), toMs = zagrebMidnight(nextDay(date));
    const bands = new Map<TransitTimeBand, Map<string, HistoryCell>>(BANDS.map((b) => [b, new Map()]));
    for (let hour = fromMs; hour < toMs; hour += HOUR_MS) {
      const cells = this.readHourly({ fromMs: hour, toMs: hour + HOUR_MS, windows: [{ fromMs: hour, toMs: hour + HOUR_MS }], resolution: 'hour' }).cells;
      if (!cells.length) continue;
      for (const band of BANDS) {
        if (!TRANSIT_BAND_HOURS[band].some(([a, b]) => zagrebHour(hour) >= a && zagrebHour(hour) < b)) continue;
        const groups = bands.get(band)!;
        for (const cell of cells) {
          const key = historyCellKey(cell), prior = groups.get(key);
          groups.set(key, prior ? mergeHistoryCells(prior, cell) : cell);
        }
      }
    }
    for (const band of BANDS) {
      const groups = bands.get(band)!;
      if (!groups.size) continue;
      const row = new SegmentRow();
      const routes = new Map<string, HistoryCell[]>();
      for (const cell of groups.values()) {
        const list = routes.get(cell.routeId);
        if (list) list.push(cell);
        else routes.set(cell.routeId, [cell]);
      }
      for (const [route, cells] of routes) row.set(route, cells);
      bands.delete(band);
      this.put('rollup', [date, band], row);
    }
  }

  // ---- links and waiting -------------------------------------------------------------------------

  /** The link rule: an expectation is linked to the latest stored visit that names it, by evidence time
   * and then event id, among the month's visits from fromMs (27 hours before the earliest expectation asked
   * about) to now. Arrival order plays no part. At an outbound terminal the twin first emits a stub visit
   * and later one with the real departure, both naming the expectation: the later one is the passage. */
  linkedEvents(keys: ReadonlySet<string>, fromMs: number): Map<string, string> {
    const best = new Map<string, [number, string]>();
    if (!keys.size) return new Map();
    for (const { body } of this.each<{ body: ArrayBuffer }>('SELECT body FROM visits WHERE slot15>=? ORDER BY slot15', slotOf(fromMs))) {
      const row = new SegmentRow(body);
      for (const [key, at, route, index] of row.get<LinkFact[]>(LINKS) ?? []) {
        if (!keys.has(key)) continue;
        const event = row.get<VisitEntry[]>(route)![index].eventId;
        const prior = best.get(key);
        if (!prior || at > prior[0] || (at === prior[0] && compareText(event, prior[1]) > 0)) best.set(key, [at, event]);
      }
    }
    return new Map([...best].map(([key, [, event]]) => [key, event]));
  }
  /** A slot's visits of one route as delivered: the expectedKey goes back as the visit's last key. */
  static visitsOf(row: SegmentRow, route: string): VisitEntry[] {
    const entries = row.read<VisitEntry[]>(route);
    if (!entries) return [];
    for (const [key, , linkRoute, index] of row.get<LinkFact[]>(LINKS) ?? [])
      if (linkRoute === route && entries[index].expectedKey === undefined) entries[index] = { ...entries[index], expectedKey: key };
    return entries;
  }
  /** The boarding scope key a stored visit was filed under (the projection at delivery). */
  static scopeKey(visit: StopVisit): string | null {
    const projection = projectBoardingProxy(visit);
    if (projection.kind === 'excluded' || visit.mode === null || visit.direction === null) return null;
    return historyScopeKey({ ...projection.value.scope, mode: visit.mode, direction: visit.direction });
  }
  static linked(occurrence: ExpectedBoardingOccurrence, links: Map<string, string>): ExpectedBoardingOccurrence {
    const event = links.get(occurrence.key);
    return event === undefined ? occurrence : { ...occurrence, eventId: event, observedService: true };
  }

  /** Old coverage(fromMs, toMs, route): route rows when the route has any in range, else fleet-wide. */
  private coverageFrom(rows: Map<number, SegmentRow>, fromMs: number, toMs: number, routeId: string): HistoryCoverage[] {
    const pick = (route: string) => {
      const out: CoverageRow[] = [];
      for (let bucket = hourOf(fromMs - HOUR_MS); bucket < toMs; bucket += HOUR_MS)
        for (const c of rows.get(bucket)?.get<PartitionSegment>(route)?.coverage ?? [])
          if (c[0] >= fromMs - HOUR_MS && c[0] < toMs) out.push(c);
      return out;
    };
    const local = pick(routeId);
    return (local.length ? local : pick(FLEET)).sort((a, b) => a[0] - b[0]).filter((c) => c[1] > fromMs)
      .map(([start, end, fresh, joined, source]) => ({ fromMs: Math.max(fromMs, start), toMs: Math.min(toMs, end),
        fresh: !!fresh, joined: !!joined, sourceThroughMs: source }));
  }

  /** One waiting job: the passenger-wait kernel over the hour and its one-hour guards on each side. The
   * expectations' first service spell stamps exposure and coverage, as the old archive did. */
  waitCell(scope: BoardingScope, hour: number, versions: HistoryVersions, expected: ExpectedBoardingOccurrence[],
    episodes: StopVisit[], partitionRows: Map<number, SegmentRow>): HistoryCell | null {
    const first = expected[0];
    if (!first) return null;
    const coverage = this.coverageFrom(partitionRows, hour - HOUR_MS, hour + 2 * HOUR_MS, scope.routeId).map((c) => ({
      ...c, serviceSpellId: first.serviceSpellId, epoch: first.epoch,
      status: c.fresh && c.joined ? ('qualified' as const) : ('unknown' as const), reason: 'feed-and-trip-join',
    }));
    const input = arrivalPartition({
      scope, methodVersion: first.epoch.methodVersion, compatibilityKey: first.epoch.compatibilityKey!,
      query: { fromMs: hour, toMs: hour + HOUR_MS }, episodes, expected,
      exposure: [{ fromMs: hour, toMs: hour + HOUR_MS, serviceSpellId: first.serviceSpellId, epoch: first.epoch }],
      coverage, scheduleComplete: false,
    });
    return passengerWaitCell(input, versions, Math.max(hour + HOUR_MS, ...episodes.map((e) => e.evidenceThroughMs)));
  }

  /** Finalise every waiting job of one hour. A job the kernel refuses is counted, marked and skipped; it
   * never holds back the other jobs, later hours or the day's export. */
  finalizeHour(hour: number, nowMs: number): { added: number; errors: number; failures: [string, string, string][] } {
    const from = hour - HOUR_MS, to = hour + 2 * HOUR_MS;
    const expectedRows = new Map<number, SegmentRow>(), partitionRows = new Map<number, SegmentRow>();
    for (const r of this.q<{ bucket: number; body: ArrayBuffer }>('SELECT bucket, body FROM expected WHERE bucket>=? AND bucket<? ORDER BY bucket', from, to))
      expectedRows.set(r.bucket, new SegmentRow(r.body));
    const own = expectedRows.get(hour);
    const none = { added: 0, errors: 0, failures: [] };
    if (!own) return none;
    const jobs: [string, HistoryVersions][] = [];
    for (const route of own.names()) jobs.push(...own.get<ExpectedSegment>(route)!.jobs);
    if (!jobs.length) return none;
    const routes = new Set(jobs.map(([scope]) => (JSON.parse(scope) as BoardingScope).routeId));
    for (const r of this.q<{ bucket: number; body: ArrayBuffer }>('SELECT bucket, body FROM "partition" WHERE bucket>=? AND bucket<?',
      hour - 2 * HOUR_MS, to))
      partitionRows.set(r.bucket, new SegmentRow(r.body));
    const entries: ExpectedEntry[] = [];
    for (const row of expectedRows.values())
      for (const route of routes) entries.push(...(row.get<ExpectedSegment>(route)?.expected ?? []));
    const links = this.linkedEvents(new Set(entries.map((e) => e.key)), from - LINK_LOOKBACK_MS);
    const visits: [string | null, VisitEntry][] = [];
    for (const { body } of this.each<{ body: ArrayBuffer }>('SELECT body FROM visits WHERE slot15>=? AND slot15<? ORDER BY slot15', slotOf(from), to)) {
      const row = new SegmentRow(body);
      for (const route of routes) for (const v of HistoryStore.visitsOf(row, route)) visits.push([HistoryStore.scopeKey(v), v]);
    }
    const target = partitionRows.get(hour) ?? new SegmentRow();
    partitionRows.set(hour, target);
    let added = 0, errors = 0;
    const failures: [string, string, string][] = [];
    for (const [scopeJson, versions] of jobs) {
      const scope = JSON.parse(scopeJson) as BoardingScope, key = historyScopeKey(scope);
      // Stable sorts: equal times share a row and segment, whose order is the order of first arrival.
      const expected = entries.filter((e) => historyScopeKey(e.scope) === key && e.originalScheduledMs >= from
        && e.originalScheduledMs < to).sort((a, b) => a.originalScheduledMs - b.originalScheduledMs)
        .map((e) => HistoryStore.linked(e, links));
      const episodes = visits.filter(([s, v]) => s === key && v.evidenceThroughMs >= from && v.evidenceThroughMs < to)
        .sort((a, b) => a[1].evidenceThroughMs - b[1].evidenceThroughMs).map(([, v]) => v as StopVisit);
      let cell: HistoryCell | null;
      try {
        cell = this.waitCell(scope, hour, versions, expected, episodes, partitionRows);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        try {
          // Night lines at the service-date boundary: the twin labels a visit after midnight with the calendar
          // date while the hour's expectations carry the trip's service date, so the two spells overlap. The
          // hour keeps its own spell: its expectations and visits. Those mislabelled visits then count as not
          // observed, so such an hour reads as unknown, never as a measured wait.
          cell = /different service spells overlaps/.test(message) ? this.waitCell(scope, hour, versions,
            ...HistoryStore.ownSpell(hour, expected, episodes), partitionRows) : null;
          if (!cell) throw error;
        } catch {
          errors++;
          failures.push([new Date(hour).toISOString(), scopeJson, message.slice(0, 160)]);
          continue;
        }
      }
      if (!cell) continue;
      const segment = target.get<PartitionSegment>(cell.routeId) ?? { cells: [], coverage: [], source: null };
      const cellKey = historyCellKey(cell);
      if (segment.cells.some((c) => historyCellKey(c) === cellKey)) continue;
      segment.cells.push(cell);
      target.set(cell.routeId, segment);
      added++;
    }
    if (target.changed) this.put('partition', [hour], target);
    void nowMs;
    return { added, errors, failures };
  }
  /** The expectations and visits of the hour's own service spell: the spell most of its expectations carry,
   * the earliest on a tie. */
  static ownSpell(hour: number, expected: ExpectedBoardingOccurrence[], episodes: StopVisit[]): [ExpectedBoardingOccurrence[], StopVisit[]] {
    const counts = new Map<string, number>();
    for (const e of expected) if (e.originalScheduledMs >= hour && e.originalScheduledMs < hour + HOUR_MS)
      counts.set(e.serviceSpellId, (counts.get(e.serviceSpellId) ?? 0) + 1);
    const spell = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (spell === undefined) return [[], []];
    return [expected.filter((e) => e.serviceSpellId === spell), episodes.filter((v) => v.serviceSpellId === spell)];
  }

  /** Whether hour H can be finalised: its evidence has been delivered (and it is past the old archive's two
   * hours after its start), or the fallback has passed. */
  static finalizable(hour: number, nowMs: number, deliveredThroughMs: number | null): boolean {
    return (nowMs >= hour + 2 * HOUR_MS && deliveredThroughMs !== null && deliveredThroughMs >= hour + FINALIZE_AFTER_DELIVERED_MS)
      || nowMs >= hour + FINALIZE_FALLBACK_MS;
  }

  /** Finalise the hours that are due; returns whether more are due. An hour whose finalisation fails as a
   * whole is retried on the next turns and dropped, counted, after FINALIZE_HOUR_ATTEMPTS: never a stall. */
  finalizeDue(nowMs: number, limit = FINALIZE_HOURS_PER_TURN): { hours: number; more: boolean; failures: [string, string, string][] } {
    const state = this.state();
    const due = state.waitHours.filter((h) => HistoryStore.finalizable(h, nowMs, state.deliveredThroughMs));
    let hours = 0;
    const failures: [string, string, string][] = [];
    for (const hour of due.slice(0, limit)) {
      try {
        this.storage.transactionSync(() => {
          const result = this.finalizeHour(hour, nowMs);
          const next = this.state();
          next.waitHours = next.waitHours.filter((h) => h !== hour);
          delete next.waitHourAttempts[String(hour)];
          next.waitErrors += result.errors;
          if (result.failures.length) next.waitFailures = [...next.waitFailures, ...result.failures].slice(-50);
          failures.push(...result.failures);
          if (result.added) {
            next.firstCell = next.firstCell === null ? hour : Math.min(next.firstCell, hour);
            next.lastCell = next.lastCell === null ? hour : Math.max(next.lastCell, hour);
            if (!next.openDays.includes(zagrebDate(hour))) next.openDays = [...next.openDays, zagrebDate(hour)].sort();
          }
          this.saveState(next);
        });
      } catch (error) {
        // Rolled back; the attempt is counted outside the failed transaction.
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[history] wait-hour-failed hour=${new Date(hour).toISOString()} ${message.slice(0, 160)}`);
        const next = this.state(), key = String(hour), attempts = (next.waitHourAttempts[key] ?? 0) + 1;
        if (attempts >= FINALIZE_HOUR_ATTEMPTS) {
          const failure: [string, string, string] = [new Date(hour).toISOString(), '*', message.slice(0, 160)];
          next.waitHours = next.waitHours.filter((h) => h !== hour);
          delete next.waitHourAttempts[key];
          next.waitErrors++;
          next.waitFailures = [...next.waitFailures, failure].slice(-50);
          failures.push(failure);
        } else next.waitHourAttempts[key] = attempts;
        this.saveState(next);
      }
      hours++;
    }
    return { hours, more: due.length > limit, failures };
  }

  /** Waiting hours still open for a day (the old 25-hour job window). */
  waitingFor(day: string): boolean {
    const from = zagrebMidnight(day);
    return this.state().waitHours.some((h) => h >= from && h < from + 25 * HOUR_MS);
  }

  // ---- export ------------------------------------------------------------------------------------

  /** The day's history-jsonl-v1 lines in the old export order: cells by (hour, key), visits by (time, event),
   * expectations by (time, key), coverage by (route, start). The rows and the links are read before the first
   * await, so a delivery arriving meanwhile cannot change what is written; one row is decoded at a time. */
  async writeExportLines(day: string, write: (text: string) => Promise<void>): Promise<void> {
    const from = zagrebMidnight(day), to = zagrebMidnight(nextDay(day));
    const partitions = this.q<{ body: ArrayBuffer }>('SELECT body FROM "partition" WHERE bucket>=? AND bucket<? ORDER BY bucket', from, to);
    const slots = this.q<{ body: ArrayBuffer }>('SELECT body FROM visits WHERE slot15>=? AND slot15<? ORDER BY slot15', slotOf(from), to);
    const expectedRows = this.q<{ body: ArrayBuffer }>('SELECT body FROM expected WHERE bucket>=? AND bucket<? ORDER BY bucket', hourOf(from), to);
    const keys = new Set<string>();
    for (const { body } of expectedRows) {
      const row = new SegmentRow(body);
      for (const route of row.names())
        for (const e of row.get<ExpectedSegment>(route)!.expected) if (e.originalScheduledMs >= from && e.originalScheduledMs < to) keys.add(e.key);
    }
    const links = this.linkedEvents(keys, from - LINK_LOOKBACK_MS);
    keys.clear();
    let buffer = '';
    const line = async (kind: string, body: string) => {
      buffer += `{"version":1,"kind":"${kind}","value":${body}}\n`;
      if (buffer.length >= 1 << 16) {
        await write(buffer);
        buffer = '';
      }
    };
    const coverage: [string, CoverageRow][] = [];
    for (const { body } of partitions) {
      const row = new SegmentRow(body), cells: [string, HistoryCell][] = [];
      for (const route of row.names()) {
        const segment = row.get<PartitionSegment>(route)!;
        for (const cell of segment.cells) cells.push([historyCellKey(cell), cell]);
        for (const c of segment.coverage) coverage.push([route, c]);
      }
      for (const [, cell] of cells.sort((a, b) => compareText(a[0], b[0]))) await line('cell', JSON.stringify(cell));
    }
    for (const { body } of slots) {
      const row = new SegmentRow(body), visits: StoredVisit[] = [];
      for (const route of row.names()) if (route !== LINKS) for (const v of HistoryStore.visitsOf(row, route)) visits.push(v);
      visits.sort((a, b) => a.evidenceThroughMs - b.evidenceThroughMs || compareText(a.eventId, b.eventId));
      for (const v of visits) if (v.evidenceThroughMs >= from && v.evidenceThroughMs < to) await line('visit', JSON.stringify(v));
    }
    for (const { body } of expectedRows) {
      const row = new SegmentRow(body), hourly: ExpectedBoardingOccurrence[] = [];
      for (const route of row.names())
        for (const e of row.get<ExpectedSegment>(route)!.expected) if (e.originalScheduledMs >= from && e.originalScheduledMs < to) hourly.push(e);
      hourly.sort((a, b) => a.originalScheduledMs - b.originalScheduledMs || compareText(a.key, b.key));
      for (const e of hourly) await line('expected', JSON.stringify(HistoryStore.linked(e, links)));
    }
    coverage.sort((a, b) => compareText(a[0], b[0]) || a[1][0] - b[1][0]);
    for (const [route, [start, end, fresh, joined, source]] of coverage)
      await line('coverage', JSON.stringify({ routeId: route, fromMs: start, toMs: end, fresh, joined, sourceThroughMs: source }));
    if (buffer) await write(buffer);
  }

  /** The records writeExportLines writes, into the statistics builder instead, the timetable first: the same day gives
   * the same facts from here and from its export. One row at a time; nothing of the day is held. */
  feedDayFacts(day: string, into: DayFactsBuilder): void {
    const from = zagrebMidnight(day), to = zagrebMidnight(nextDay(day));
    for (const { body } of this.each<{ body: ArrayBuffer }>('SELECT body FROM expected WHERE bucket>=? AND bucket<? ORDER BY bucket', hourOf(from), to)) {
      const row = new SegmentRow(body);
      for (const route of row.names())
        for (const e of row.read<ExpectedSegment>(route)!.expected) if (e.originalScheduledMs >= from && e.originalScheduledMs < to) into.expected(e);
    }
    for (const { body } of this.each<{ body: ArrayBuffer }>('SELECT body FROM visits WHERE slot15>=? AND slot15<? ORDER BY slot15', slotOf(from), to)) {
      const row = new SegmentRow(body);
      for (const route of row.names()) if (route !== LINKS)
        for (const v of HistoryStore.visitsOf(row, route)) if (v.evidenceThroughMs >= from && v.evidenceThroughMs < to) into.visit(v);
    }
    for (const { body } of this.each<{ body: ArrayBuffer }>('SELECT body FROM "partition" WHERE bucket>=? AND bucket<? ORDER BY bucket', from, to)) {
      const row = new SegmentRow(body);
      for (const route of row.names()) {
        const segment = row.read<PartitionSegment>(route)!;
        for (const cell of segment.cells) into.cell(cell);
        if (route === '') for (const [fromMs, toMs, fresh] of [...segment.coverage].sort((a, b) => a[0] - b[0])) into.coverage({ routeId: route, fromMs, toMs, fresh });
      }
    }
  }

  // ---- import ------------------------------------------------------------------------------------

  /** Cells and coverage of a legacy history-jsonl-v1 day, stored as the day's partitions and rollup.
   * `hours` holds the day's cells by hour as the export listed them (one merged cell per key and hour). */
  importDay(day: string, hours: Map<number, SegmentRow>, coverage: readonly { routeId: string; fromMs: number; toMs: number;
    fresh: number; joined: number; sourceThroughMs: number | null }[], firstVisit: number | null, sha256: string): { cells: number; coverage: number } {
    return this.storage.transactionSync(() => {
      let cells = 0;
      for (const c of coverage) {
        const bucket = hourOf(c.fromMs);
        let row = hours.get(bucket);
        if (!row) hours.set(bucket, (row = new SegmentRow()));
        this.addCoverage(row, { ...(c.routeId === FLEET ? {} : { routeId: c.routeId }), fromMs: c.fromMs, toMs: c.toMs,
          fresh: !!c.fresh, joined: !!c.joined, sourceThroughMs: c.sourceThroughMs });
      }
      const state = this.state();
      // Merged rows lose the per-slice flags: a legacy watermark counts only rows fresh and joined throughout.
      for (const c of coverage) state.through = maxNullable(state.through, c.fresh && c.joined ? c.sourceThroughMs : null);
      for (const [bucket, row] of [...hours].sort((a, b) => a[0] - b[0])) {
        const n = row.names().reduce((sum, r) => sum + (r === FLEET ? 0 : row.get<PartitionSegment>(r)!.cells.length), 0);
        if (n) {
          cells += n;
          state.firstCell = state.firstCell === null ? bucket : Math.min(state.firstCell, bucket);
          state.lastCell = state.lastCell === null ? bucket : Math.max(state.lastCell, bucket);
        }
        for (const r of row.names()) row.touch(r);
        this.put('partition', [bucket], row);
      }
      this.rollupDay(day);
      this.q("INSERT INTO exports VALUES (?, 'imported') ON CONFLICT(day) DO UPDATE SET state=excluded.state", day);
      this.setMeta('import:' + day, JSON.stringify({ sha256, cells, coverage: coverage.length }));
      // The legacy day's first visit keeps the fleet's "observed since" (the old today:first-pruned-visit).
      if (firstVisit !== null) state.firstVisit = state.firstVisit === null ? firstVisit : Math.min(state.firstVisit, firstVisit);
      this.saveState(state);
      return { cells, coverage: coverage.length };
    });
  }

  /** Any own observation stored for a day (partitions, visits or expectations). */
  hasDayData(day: string): boolean {
    const from = zagrebMidnight(day), to = zagrebMidnight(nextDay(day));
    return this.q('SELECT bucket FROM "partition" WHERE bucket>=? AND bucket<? LIMIT 1', from, to).length > 0
      || this.q('SELECT slot15 FROM visits WHERE slot15>=? AND slot15<? LIMIT 1', from, to).length > 0
      || this.q('SELECT bucket FROM expected WHERE bucket>=? AND bucket<? LIMIT 1', from, to).length > 0;
  }

  /** Establish the launch boundary without deleting or rewriting any observation or export.
   * A different existing floor, or uninitialised nonempty shard, needs explicit reconciliation. */
  initialiseFloor(day: string): void {
    this.storage.transactionSync(() => {
      const previous = this.floor();
      if (previous === day) return;
      if (previous !== null) throw new Error('history: boundary already set');
      if (!this.empty()) throw new Error('history: boundary requires empty shard');
      this.setMeta('floor', day);
    });
  }

  /** Legacy destructive operation; launch/admin paths use initialiseFloor instead. */
  setFloor(day: string) {
    this.storage.transactionSync(() => {
      const midnight = zagrebMidnight(day);
      const imported = new Set(this.q<{ day: string }>("SELECT day FROM exports WHERE day<? AND state='imported'", day).map((r) => r.day));
      for (const { bucket } of this.q<{ bucket: number }>('SELECT bucket FROM "partition" WHERE bucket<?', midnight))
        if (!imported.has(zagrebDate(bucket))) this.q('DELETE FROM "partition" WHERE bucket=?', bucket);
      this.q('DELETE FROM visits WHERE slot15<?', midnight);
      this.q('DELETE FROM expected WHERE bucket<?', midnight);
      this.q("DELETE FROM rollup WHERE service_date<? AND service_date NOT IN (SELECT day FROM exports WHERE state='imported')", day);
      this.q("DELETE FROM exports WHERE day<? AND state!='imported'", day);
      const state = this.state();
      state.openDays = state.openDays.filter((d) => d >= day);
      state.waitHours = state.waitHours.filter((h) => h >= midnight);
      if (state.firstCell !== null && state.firstCell < midnight) state.firstCell = this.firstCellAfterPrune();
      this.saveState(state);
      this.setMeta('floor', day);
    });
  }

  // ---- prune -------------------------------------------------------------------------------------

  /** Daily: partitions after 14 days, visits and expectations after 3, rollups after 91, receipts after 3.
   * Nothing a pending wait or an unexported day still needs is deleted. */
  prune(nowMs: number): boolean {
    const state = this.state();
    const today = zagrebDate(nowMs);
    if (state.prunedOn === today) return false;
    this.storage.transactionSync(() => {
      const openFrom = state.openDays.length ? zagrebMidnight(state.openDays[0]) : Infinity;
      const waitFrom = state.waitHours.length ? state.waitHours[0] - HOUR_MS : Infinity;
      const guard = Math.min(openFrom, waitFrom);
      this.q('DELETE FROM "partition" WHERE bucket<?', Math.min(nowMs - PARTITION_KEEP_MS, guard - HOUR_MS));
      this.q('DELETE FROM visits WHERE slot15<?', Math.min(nowMs - WORKING_KEEP_MS, guard - LINK_LOOKBACK_MS - HOUR_MS));
      this.q('DELETE FROM expected WHERE bucket<?', Math.min(nowMs - WORKING_KEEP_MS, guard - HOUR_MS));
      const cutoff = zagrebDate(nowMs - ROLLUP_KEEP_DAYS * DAY_MS);
      const pruned = this.q('DELETE FROM rollup WHERE service_date<? RETURNING service_date', cutoff).length;
      this.q('DELETE FROM receipts WHERE at<?', nowMs - RECEIPT_KEEP_MS);
      const next = this.state();
      if (pruned && next.firstCell !== null && zagrebDate(next.firstCell) < cutoff) next.firstCell = this.firstCellAfterPrune();
      next.prunedOn = today;
      this.saveState(next);
    });
    return true;
  }
  /** The first retained cell hour, from the earliest rollup day and the earliest partition. */
  private firstCellAfterPrune(): number | null {
    let first: number | null = null;
    const rollup = this.q<{ body: ArrayBuffer }>("SELECT body FROM rollup WHERE band='all' ORDER BY service_date LIMIT 1")[0];
    if (rollup) {
      const row = new SegmentRow(rollup.body);
      for (const route of row.names())
        for (const cell of row.get<HistoryCell[]>(route)!)
          for (const at of cell.observedBuckets ?? [cell.bucketStartMs]) first = first === null ? at : Math.min(first, at);
    }
    for (const { bucket, body } of this.each<{ bucket: number; body: ArrayBuffer }>('SELECT bucket, body FROM "partition" ORDER BY bucket')) {
      const row = new SegmentRow(body);
      if (row.names().some((r) => r !== FLEET && (row.get<PartitionSegment>(r)?.cells.length ?? 0) > 0)) {
        first = first === null ? bucket : Math.min(first, bucket);
        break;
      }
    }
    return first;
  }
  /** Whether anything is left for a later prune. */
  empty(): boolean {
    return !['"partition"', 'visits', 'expected', 'rollup', 'receipts', 'exports'].some((t) => this.q(`SELECT 1 AS x FROM ${t} LIMIT 1`).length);
  }
}
