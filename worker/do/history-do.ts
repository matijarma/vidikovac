import { createHash } from 'node:crypto';
import { DurableObject } from 'cloudflare:workers';
import { metricsStub, recordMetric } from '../metrics';
import { logError } from '../log';
import { publishDay } from '../stats/publish-day';
import { twinStub } from './twin-do';
import { DayFactsBuilder } from '../../shared/stats/day-facts';
import type { ModelFacts } from '../../shared/stats/model-facts';
import type { ForecastAccuracy } from '../../shared/forecast-measurement';
import type { Env } from '../env';
import { canonicalHistoryDay, producersEnabled } from '../launch-state';
import { HistoryStore, nextDay, SegmentRow, type PartitionSegment } from '../twin/history-archive';
import { type HistoryBatch, zagrebHour, zagrebMidnight } from '../twin/history-batch';
import { HISTORY_DELIVERY_MS, type HistoryDelivery, type HistoryDeliveryAck } from '../twin/history-delivery';
import { HISTORY_TODAY_FLOOR_MONTH, HISTORY_TODAY_SINCE_KEY, readHistoryToday, type HistoryTodayQuery } from '../twin/history-today';
import { EDGE_TTL_HEADER, historyMonthsOf, STATISTIKA_CORS, TRANSIT_REPORT_TTL_SECONDS, transitReportResponse, transitTodayResponse,
  type HistoryMonths } from '../twin/history-reader';
import { cacheControl } from '../open/http';
import { parseTransitQuery } from '../stats/transit-query';
import { json } from '../http';
import { STATISTIKA_V2_TODAY_PATH } from '../../shared/statistika-v2-today';
import type { TransitReportQuery } from '../../shared/statistika-v2';
import { zagrebDate } from '../../shared/motion/episode-learning';
import { DAY_MS, HOUR_MS } from '../../shared/motion/transit-history';

export const HISTORY_REPORT_PATH = '/api/statistika/v2';
export const HISTORY_IMPORT_PATH = '/api/admin/history/import';
export const HISTORY_FLOOR_PATH = '/api/admin/history/floor';
/** Daily exports stay this long in R2; older days live on in the VM's mirror. */
export const EXPORT_KEEP_DAYS = 365;
/** The default report (90 days, all lines, 06 to 22), precomputed once a day after the night's rollup. */
export const DEFAULT_REPORT_KEY = 'private/history/reports/default.json';
const DEFAULT_REPORT_FROM_HOUR = 7;
const FACT_ATTEMPTS = 6;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** One Zagreb month of transit history (`history:YYYY-MM`). The twin delivers every 15 minutes; a 15-minute
 * alarm finalises waiting times, rolls up and exports closed days and prunes; fetch() serves the public
 * report and "today" for the router, and the legacy import for the admin route. */
export class HistoryDO extends DurableObject<Env> {
  private readonly store: HistoryStore;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new HistoryStore(ctx.storage);
  }

  /** Every lazily created month inherits the same boundary before its first mutation. */
  private prepareBoundary(): string {
    const day = canonicalHistoryDay(this.env);
    if (day === null) throw new Error('history: canonical boundary not configured');
    this.store.initialiseFloor(day);
    return day;
  }

  /** The clock of deliveries and alarms (a test drives the real alarm() through it). */
  now(): number {
    return Date.now();
  }

  /** The twin's 15-minute delivery. Idempotent on (source, sequence): a repeated pair is a duplicate and
   * writes nothing. A well-formed delivery is acknowledged even when nothing in it is kept (items of an
   * exported day or before the floor); only a malformed one, or one for another month, is refused. */
  async deliver(d: HistoryDelivery): Promise<HistoryDeliveryAck> {
    if (!producersEnabled(this.env)) return { accepted: false, duplicate: false };
    this.prepareBoundary();
    const nowMs = this.now();
    const { dropped, ...ack } = this.store.deliver(d, nowMs);
    // One counter per reason a delivery lost items to; the exact counts stay in the month's state.
    for (const reason of Object.keys(dropped ?? {})) recordMetric(this.env, 'twin_measurement', 'history-dropped', reason);
    if (!ack.accepted && !ack.duplicate) recordMetric(this.env, 'twin_measurement', 'history-delivery', 'refused');
    if (ack.accepted) {
      // Normally a read: the alarm is already set within the next 15 minutes.
      const at = await this.ctx.storage.getAlarm();
      if (at === null || at > nowMs + HISTORY_DELIVERY_MS) await this.ctx.storage.setAlarm(nowMs + HISTORY_DELIVERY_MS);
    }
    return ack;
  }

  /** The cron watchdog's poke (it calls the last four months): re-arms a missing alarm when the month still
   * has work or data to prune. Read-only when the alarm is set. */
  async ensureRunning(): Promise<{ alarmMs: number | null; armed: boolean }> {
    if (!producersEnabled(this.env)) return { alarmMs: null, armed: false };
    this.prepareBoundary();
    const at = await this.ctx.storage.getAlarm();
    if (at !== null) return { alarmMs: at, armed: false };
    if (this.store.empty() && !this.store.state().waitHours.length) return { alarmMs: null, armed: false };
    const next = this.now() + 1000;
    await this.ctx.storage.setAlarm(next);
    return { alarmMs: next, armed: true };
  }
  /** Version-1 batches of the pre-rewrite twin outbox, applied as one delivery. Kept only until the
   * twin's own rewrite (lane L5) replaces the outbox; nothing in production calls it after that. */
  async ingest(batch: HistoryBatch): Promise<{ duplicate: boolean; rejected?: 'refused' }> {
    const times = [...batch.cells.map((c) => c.bucketStartMs), ...batch.visits.map((v) => v.evidenceThroughMs),
      ...batch.expected.map((e) => e.originalScheduledMs), ...batch.coverage.map((c) => c.fromMs)];
    const fromMs = times.length ? Math.min(...times) : 0, throughMs = times.length ? Math.max(...times) : 0;
    const { version: _v, ...rest } = batch;
    const ack = await this.deliver({ ...rest, version: 2, fromMs, throughMs });
    return ack.accepted || ack.duplicate ? { duplicate: ack.duplicate } : { duplicate: false, rejected: 'refused' };
  }

  read(query: TransitReportQuery) {
    return { ...this.store.readCells(query), collected: this.store.bounds() };
  }
  today(query: HistoryTodayQuery) {
    return readHistoryToday(this.store, query, this.store.state().through);
  }
  todayThrough(): number | null {
    return this.store.state().through;
  }
  todayFirstVisit(): number | null {
    return this.store.state().firstVisit;
  }
  /** The floor shard owns this cache so it survives civil-month rollover and visit retention. */
  async todayObservedSince(month: string): Promise<number | null> {
    const cached = this.store.meta(HISTORY_TODAY_SINCE_KEY);
    if (cached !== null) return Number(cached);
    let first = this.todayFirstVisit();
    if (first === null && month > HISTORY_TODAY_FLOOR_MONTH) {
      const date = new Date(month + '-01T12:00:00Z');
      for (let shard = month; shard > HISTORY_TODAY_FLOOR_MONTH;) {
        const at = await historyStub(this.env, shard).todayFirstVisit();
        if (at !== null) first = at; // Every visit in an older civil month is earlier.
        date.setUTCMonth(date.getUTCMonth() - 1);
        shard = date.toISOString().slice(0, 7);
      }
    }
    // Empty results must be retried: collection might not have started.
    if (first === null) return null;
    const written = this.store.meta(HISTORY_TODAY_SINCE_KEY);
    if (written !== null) return Number(written);
    this.store.setMeta(HISTORY_TODAY_SINCE_KEY, String(first));
    return first;
  }

  /** Roll up, seal and export one closed Zagreb day to private/history/<day>.jsonl.gz (history-jsonl-v1).
   * Sealing survives eviction or a lost R2 acknowledgement; a retry can never replace an existing day. */
  async exportDay(day: string, nowMs = Date.now()): Promise<boolean> {
    if (!producersEnabled(this.env)) throw new Error('history: producers paused');
    const canonicalFrom = this.prepareBoundary();
    if (!DAY.test(day) || day >= zagrebDate(nowMs - 6 * HOUR_MS)) throw new Error('history: day not closed');
    if (day < canonicalFrom) throw new Error('history: day belongs to legacy');
    const bucket = this.env.RECORDINGS;
    if (!bucket) throw new Error('history: recordings unavailable');
    if (this.store.waitingFor(day)) throw new Error('history: waiting hours pending');
    const previous = this.store.q<{ state: string }>('SELECT state FROM exports WHERE day=?', day)[0]?.state;
    if (previous === 'complete' || previous === 'imported') return false;
    if (!previous)
      this.ctx.storage.transactionSync(() => {
        this.store.rollupDay(day);
        this.store.q("INSERT INTO exports VALUES (?, 'sealed')", day);
      });
    const gzip = new CompressionStream('gzip'), writer = gzip.writable.getWriter(), chunks: Uint8Array[] = [];
    const reading = (async () => {
      const reader = gzip.readable.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        chunks.push(value);
      }
    })();
    const encoder = new TextEncoder();
    await this.store.writeExportLines(day, async (text) => {
      await writer.ready;
      await writer.write(encoder.encode(text));
    });
    await writer.close();
    await reading;
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.length;
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const key = `private/history/${day}.jsonl.gz`;
    const prior = await bucket.head(key);
    if (prior) {
      if (prior.size !== bytes.length || prior.customMetadata?.sha256 !== sha256) throw new Error('history: conflicting immutable export');
      this.completeExport(day);
      return false;
    }
    const result = await bucket.put(key, bytes, {
      onlyIf: { etagDoesNotMatch: '*' },
      customMetadata: { sha256, day, format: 'history-jsonl-v1', canonicalFrom, partialCollection: String(day === canonicalFrom) },
      httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
    });
    if (!result) {
      const existing = await bucket.head(key);
      if (existing?.size !== bytes.length || existing.customMetadata?.sha256 !== sha256) throw new Error('history: conflicting immutable export');
    }
    this.completeExport(day);
    return result !== null;
  }
  private completeExport(day: string) {
    this.ctx.storage.transactionSync(() => {
      this.store.q("UPDATE exports SET state='complete' WHERE day=?", day);
      const state = this.store.state();
      state.openDays = state.openDays.filter((d) => d !== day);
      if (!state.factDays.includes(day)) state.factDays = [...state.factDays, day].sort();
      this.store.setMeta('state', JSON.stringify(state));
    });
  }

  /** The alarm's work as of nowMs: due waiting hours, then one closed day's rollup and export, then the
   * daily prune. `more` asks for another turn straight away. */
  async tick(nowMs: number): Promise<{ more: boolean; finalized: number; exported: string[] }> {
    if (!producersEnabled(this.env)) return { more: false, finalized: 0, exported: [] };
    this.prepareBoundary();
    const finalized = this.store.finalizeDue(nowMs);
    for (const [, , reason] of finalized.failures.slice(0, 20))
      recordMetric(this.env, 'twin_measurement', 'history-wait', /different service spells/.test(reason) ? 'spell-overlap'
        : /null-time/.test(reason) ? 'null-time' : 'refused');
    const exported: string[] = [];
    let more = finalized.more;
    if (!more) {
      const closed = zagrebDate(nowMs - 6 * HOUR_MS);
      const due = this.store.state().openDays.filter((day) => day < closed && !this.store.waitingFor(day));
      if (due.length) {
        try {
          await this.exportDay(due[0], nowMs);
          exported.push(due[0]);
          more = due.length > 1;
        } catch (error) {
          // The day stays open and is retried on the next alarm; waits and prune go on.
          console.error(`[history] export-failed day=${due[0]} ${error instanceof Error ? error.message : 'error'}`);
          recordMetric(this.env, 'twin_measurement', 'history-export', 'failed');
        }
      }
    }
    // Its own turn, so the export's memory is gone by then.
    const facts = this.store.state().factDays[0];
    if (facts !== undefined) {
      if (exported.length || more) more = true;
      else more = await this.publishFacts(facts, nowMs);
    }
    if (this.store.prune(nowMs)) await this.pruneExports(nowMs);
    if (!more) await this.precomputeDefaultReport(nowMs);
    return { more, finalized: finalized.hours, exported };
  }
  /** One exported day into the statistics page's files (worker/stats/publish-day.ts). Whether to go on at once. A day
   * that fails is tried again on the next alarms, then left to scripts/backfill-day-facts.mjs. */
  private async publishFacts(day: string, nowMs: number): Promise<boolean> {
    const settle = (done: boolean) => {
      const state = this.store.state(), attempts = done ? 0 : state.factAttempts + 1, over = done || attempts >= FACT_ATTEMPTS;
      if (over) state.factDays = state.factDays.filter((d) => d !== day);
      state.factAttempts = over ? 0 : attempts;
      this.store.saveState(state);
      return state.factDays.length > 0 && done;
    };
    try {
      const { crossings } = await (await this.env.ASSETS.fetch('https://assets.internal/data/zet-crossings.json')).json<{ crossings: { id: string; role: string }[] }>();
      const builder = new DayFactsBuilder(day, zagrebHour, new Set(crossings.filter((c) => c.role === 'junction').map((c) => c.id)));
      this.store.feedDayFacts(day, builder);
      await publishDay(this.env, builder.finish(), {
        accuracy: (d) => twinStub(this.env).forecastAccuracy('tram', d, d) as unknown as Promise<ForecastAccuracy>,
        counters: (d) => metricsStub(this.env).closedDay(d),
        model: () => twinStub(this.env).modelFacts() as unknown as Promise<ModelFacts | null>,
      }, nowMs);
      return settle(true);
    } catch (error) {
      logError('stats_day_failed', error, { day });
      return settle(false);
    }
  }
  /** R2 keeps the daily exports EXPORT_KEEP_DAYS days (about 12 MB a day against R2 Free's 10 GB). */
  private async pruneExports(nowMs: number) {
    const cutoff = zagrebDate(nowMs - EXPORT_KEEP_DAYS * DAY_MS);
    const days = this.store.q<{ day: string }>("SELECT day FROM exports WHERE day<? AND state IN ('complete','imported')", cutoff);
    if (!days.length || !this.env.RECORDINGS) return;
    await this.env.RECORDINGS.delete(days.map(({ day }) => `private/history/${day}.jsonl.gz`));
    for (const { day } of days) this.store.q('DELETE FROM exports WHERE day=?', day);
  }
  /** Once a day, in the month object of the current Zagreb month, after the night's rollup: the default
   * report (about 26 MB of JSON on 90 days, beyond a SQLite value) goes to R2 and is served from there. */
  private async precomputeDefaultReport(nowMs: number) {
    const today = zagrebDate(nowMs), state = this.store.state();
    if (!this.env.RECORDINGS || this.store.meta('month') !== today.slice(0, 7) || zagrebHour(nowMs) < DEFAULT_REPORT_FROM_HOUR) return;
    const url = new URL('https://history.internal' + HISTORY_REPORT_PATH);
    const through = parseTransitQuery(url, new Date(nowMs)).window.throughDay;
    if (state.defaultReportThrough === through) return;
    // One attempt a day: a failure is logged and the report is computed per request until tomorrow.
    state.defaultReportThrough = through;
    this.store.saveState(state);
    try {
      const response = await transitReportResponse(this.env, url, new Date(nowMs), { months: this.months() });
      if (response.status !== 200) return;
      await this.env.RECORDINGS.put(DEFAULT_REPORT_KEY, await response.arrayBuffer(), {
        customMetadata: { through, etag: response.headers.get('etag') ?? '', generatedAtMs: String(nowMs) },
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
      });
    } catch (error) {
      console.error(`[history] default-report-failed ${error instanceof Error ? error.message : 'error'}`);
    }
  }
  /** The precomputed default report, when the request is the default query and the copy is today's. */
  private async defaultReport(url: URL, nowMs: number): Promise<Response | null> {
    if (!this.env.RECORDINGS) return null;
    let parsed: ReturnType<typeof parseTransitQuery>;
    try { parsed = parseTransitQuery(url, new Date(nowMs)); } catch { return null; }
    const { window, selection } = parsed;
    if (Object.keys(selection).length || window.days !== 90 || window.dayClass !== 'all' || window.timeBand !== 'day') return null;
    const object = await this.env.RECORDINGS.get(DEFAULT_REPORT_KEY);
    if (!object || object.customMetadata?.through !== window.throughDay) {
      await object?.body.cancel();
      return null;
    }
    return new Response(object.body, { headers: { ...STATISTIKA_CORS, 'content-type': 'application/json; charset=utf-8',
      etag: object.customMetadata.etag, 'cache-control': cacheControl(TRANSIT_REPORT_TTL_SECONDS),
      [EDGE_TTL_HEADER]: String(TRANSIT_REPORT_TTL_SECONDS) } });
  }
  async alarm() {
    if (!producersEnabled(this.env)) return;
    this.prepareBoundary();
    const nowMs = this.now(), state = this.store.state();
    const active = state.waitHours.length > 0 || state.openDays.length > 0 || state.factDays.length > 0
      || (state.lastDeliveryMs !== null && nowMs - state.lastDeliveryMs < 2 * HOUR_MS);
    // Re-armed first, so a failure below never leaves the month without its alarm. A month that only
    // waits for its prune wakes daily; an empty one stops.
    const delay = active ? HISTORY_DELIVERY_MS : this.store.empty() ? null : DAY_MS;
    if (delay !== null) await this.ctx.storage.setAlarm(nowMs + delay);
    const result = await this.tick(nowMs);
    if (result.more) await this.ctx.storage.setAlarm(this.now() + 1000);
  }

  /** A legacy day (history-jsonl-v1, gzip) before the floor: its cells and coverage become the day's
   * partitions and rollup. */
  async import(day: string, exportBody: Uint8Array, nowMs = Date.now()): Promise<{ cells: number; coverage: number }> {
    this.prepareBoundary();
    if (!DAY.test(day) || day >= zagrebDate(nowMs - 6 * HOUR_MS)) throw new Error('history: day not closed');
    const month = this.store.meta('month');
    if (month && month !== day.slice(0, 7)) throw new TypeError('history: wrong shard');
    const floor = this.store.floor();
    if (floor !== null && day >= floor) throw new Error('history: day not before the floor');
    const sha256 = createHash('sha256').update(exportBody).digest('hex');
    const prior = this.store.meta('import:' + day);
    if (prior) {
      const done = JSON.parse(prior) as { sha256: string; cells: number; coverage: number };
      if (done.sha256 !== sha256) throw new Error('history: conflicting import');
      return { cells: done.cells, coverage: done.coverage };
    }
    if (this.store.q('SELECT day FROM exports WHERE day=?', day).length || this.store.hasDayData(day))
      throw new Error('history: day has own data');
    // A day's export is ~150 MB of JSON: decompress and parse line by line, keep each hour's cells as an
    // encoded row (cells are ordered by hour), and apply coverage and the rollup in one transaction.
    const from = zagrebMidnight(day), to = zagrebMidnight(nextDay(day));
    const hours = new Map<number, SegmentRow>();
    const coverage: { routeId: string; fromMs: number; toMs: number; fresh: number; joined: number; sourceThroughMs: number | null }[] = [];
    const open: { current: { bucket: number; row: SegmentRow } | null } = { current: null };
    let cells = 0, firstVisit: number | null = null;
    const flush = () => {
      if (open.current) hours.set(open.current.bucket, new SegmentRow(open.current.row.encode()));
      open.current = null;
    };
    for await (const line of exportLines(exportBody)) {
      if (line.startsWith('{"version":1,"kind":"expected"')) continue;
      const record = JSON.parse(line) as { version: number; kind: string; value: Record<string, unknown> };
      if (record.version !== 1) throw new TypeError('history: unknown export version');
      if (record.kind === 'cell') {
        const cell = record.value as unknown as PartitionSegment['cells'][number];
        if (cell.bucketStartMs < from || cell.bucketStartMs >= to) throw new TypeError('history: export outside its day');
        const bucket = Math.floor(cell.bucketStartMs / HOUR_MS) * HOUR_MS;
        if (open.current?.bucket !== bucket) {
          flush();
          open.current = { bucket, row: hours.get(bucket) ?? new SegmentRow() };
        }
        const segment = open.current.row.get<PartitionSegment>(cell.routeId) ?? { cells: [], coverage: [], source: null };
        segment.cells.push(cell);
        open.current.row.set(cell.routeId, segment);
        cells++;
      } else if (record.kind === 'coverage') {
        const c = record.value as unknown as (typeof coverage)[number];
        if (c.fromMs < from || c.fromMs >= to) throw new TypeError('history: export outside its day');
        coverage.push(c);
      } else if (record.kind === 'visit') {
        const at = record.value.evidenceThroughMs as number;
        firstVisit = firstVisit === null ? at : Math.min(firstVisit, at);
      } else throw new TypeError('history: unknown export record');
    }
    flush();
    return this.store.importDay(day, hours, coverage, firstVisit, sha256);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url), nowMs = this.now();
    const months = this.months();
    if (url.pathname === '/api/admin/history/status') {
      if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET' });
      return json({ floor: this.store.floor(), configuredFrom: canonicalHistoryDay(this.env),
        partialDay: this.store.floor(), empty: this.store.empty() }, 200, { 'cache-control': 'no-store' });
    }
    if (url.pathname === HISTORY_REPORT_PATH || url.pathname === STATISTIKA_V2_TODAY_PATH) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET, HEAD' });
      if (url.pathname === HISTORY_REPORT_PATH) return (await this.defaultReport(url, nowMs))
        ?? transitReportResponse(this.env, url, new Date(nowMs), { months });
      return transitTodayResponse(this.env, url, nowMs, { months });
    }
    if (url.pathname === HISTORY_IMPORT_PATH || url.pathname === HISTORY_FLOOR_PATH) {
      if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405, { allow: 'POST' });
      const day = url.searchParams.get('day') ?? '';
      if (!DAY.test(day)) return json({ error: 'invalid-day' }, 400);
      try {
        if (url.pathname === HISTORY_IMPORT_PATH) {
          // No body: the legacy export is already in this deployment's bucket.
          let body = new Uint8Array(await request.arrayBuffer());
          if (!body.length) {
            const object = await this.env.RECORDINGS?.get(`private/history/${day}.jsonl.gz`);
            if (!object) throw new Error('history: export not found');
            body = new Uint8Array(await object.arrayBuffer());
          }
          return json({ day, ...(await this.import(day, body, nowMs)) }, 200, { 'cache-control': 'no-store' });
        }
        const month = this.store.meta('month');
        if (month && month !== day.slice(0, 7)) throw new TypeError('history: wrong shard');
        // ?day selects the month; ?floor may name a later global launch day for legacy shards.
        const requestedFloor = url.searchParams.get('floor') ?? day;
        if (requestedFloor !== canonicalHistoryDay(this.env)) throw new Error('history: boundary does not match configuration');
        this.store.initialiseFloor(requestedFloor);
        return json({ floor: requestedFloor }, 200, { 'cache-control': 'no-store' });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'error';
        return json({ error: message.replace(/^history: /, '') }, error instanceof TypeError ? 400 : 409, { 'cache-control': 'no-store' });
      }
    }
    return json({ error: 'not-found' }, 404);
  }
  /** Sibling months over RPC; this month directly (a self-call would queue behind the current request). */
  private months(): HistoryMonths {
    const remote = historyMonthsOf(this.env);
    const own = this.ctx.id.name?.startsWith('history:') ? this.ctx.id.name.slice('history:'.length) : null;
    return {
      read: async (month, query) => (month === own ? this.read(query) : remote.read(month, query)),
      today: async (month, query) => (month === own ? this.today(query) : remote.today(month, query)),
      todayThrough: async (month) => (month === own ? this.todayThrough() : remote.todayThrough(month)),
      todayObservedSince: (floorMonth, month) => (floorMonth === own ? this.todayObservedSince(month) : remote.todayObservedSince(floorMonth, month)),
    };
  }
}

/** Lines of a gzip history-jsonl-v1 body, decompressed as a stream. */
async function* exportLines(body: Uint8Array): AsyncGenerator<string> {
  const reader = new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip')).pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += value;
    let newline: number;
    while ((newline = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, newline);
      rest = rest.slice(newline + 1);
      if (line) yield line;
    }
  }
  if (rest) yield rest;
}

export function historyStub(env: Pick<Env, 'HISTORY_DO'>, month: string): DurableObjectStub<HistoryDO> {
  if (!env.HISTORY_DO) throw new Error('history: binding unavailable');
  return env.HISTORY_DO.get(env.HISTORY_DO.idFromName(`history:${month}`)) as DurableObjectStub<HistoryDO>;
}
