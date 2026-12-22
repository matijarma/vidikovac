// FeedDO (docs/rework-2026-12.md, "Architecture"): fetches and parses every
// feed module on demand with a single refresh in flight, keeps last-good
// copies, and serves radar, city live data and /open/. One instance
// (FEED_DO_NAME) holds everything; the Worker forwards these paths here and
// keeps each answer at the edge for the seconds in `x-kajima-ttl`:
//
//   GET /api/data/:id          a module's snapshot (worker/feed/cache.ts)
//   GET /api/radar/zagreb.png  the crop of DHMZ's composite (worker/feed/radar.ts)
//   GET /api/city/live         bikes, air, river and consultations (worker/city/live.ts)
//   GET /api/city/air          one air station's pollutants
//   GET /open, /open/*         the open-data republication (worker/open/route.ts)
//
// Storage: the table `snapshot(module PRIMARY KEY, fetched_at, body)` holds the
// last-good copies (a body over 1.5 MB in R2 `feed/last-good/<id>.json`, the
// table keeping the key), and `meta` one row with the hour's source_fetch
// counters. The counters go to MetricsDO once an hour (worker/twin/hour-counters.ts),
// by an alarm at the top of the next hour.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { producersEnabled } from '../launch-state';
import type { AirStation } from '../../shared/city/types';
import type { FeedPayload } from '../feed/payload';
import type { FetchContext, ModuleId, ModuleSpec } from '../feed/schema';
import type { TwinDO } from './twin-do';
import { FeedCache, PERSIST_INTERVAL_SECONDS, R2_BODY_BYTES, STALE_TTL_SECONDS, r2LastGoodKey, type FetchOutcome, type LastGoodStore } from '../feed/cache';
import { TTL_HEADER } from '../feed/feed-stub';
import { makeFetchContext } from '../feed/http';
import { RadarImage } from '../feed/radar';
import { RADAR_IMAGE_PATH } from '../feed/modules/dhmz-radar';
import { isModuleId, MODULE_IDS, MODULES } from '../feed/registry';
import { sourceStates, type SourceState } from '../city/alerts';
import { airDetail, LIVE_TTL, loadCityLive, type CachedLive, type LiveStore } from '../city/live';
import { openDataResponse } from '../open/route';
import { FEED_DO_NAME } from './names';
import { json } from '../http';
import { logError } from '../log';
import { STORAGE_RETRY_MS } from '../storage-limit';
import { metricsStub } from '../metrics';
import { HourCounters, type HourCounterRow, type HourCountersSnapshot } from '../twin/hour-counters';
import { TWIN_DO_NAME } from '../twin/twin-name';

const R2_MARK = 'r2:';
const COUNTERS_KEY = 'counters';
/** The hour's counters are written at most this often while requests keep coming. */
export const COUNTERS_SAVE_SECONDS = 60;
const HOUR_MS = 3_600_000;
/** Air stations' pollutants: ten minutes per station, a failure for one. */
const AIR_SECONDS = 600;
const AIR_MAX_ENTRIES = 64;

const encoder = new TextEncoder();

export class FeedDO extends DurableObject<Env> {
  /** The clock every part of the object reads; a test seam. */
  now: () => Date = () => new Date();
  /** Rows this instance has written (SQLite rows and alarms); the budget tests read it. */
  rowsWritten = 0;
  /** R2 class A operations this instance has made. */
  r2Puts = 0;
  /** The upstream context of one module refresh; a test seam (fixtures stand in for the sources). */
  moduleContext: (spec: ModuleSpec) => FetchContext = (spec) =>
    makeFetchContext(() => this.now(), spec.twin ? () => this.twinPublish() : undefined);
  /** The fetch the live city sources are read with; a test seam. */
  cityFetch: typeof fetch = (input, init) => fetch(input, init);
  /** The radar composite's upstream context; a test seam. */
  radarContext: () => FetchContext = () => makeFetchContext(() => this.now());

  private readonly sql: SqlStorage;
  private readonly persisted = new Map<string, number>();
  private readonly feeds: FeedCache;
  private readonly radar: RadarImage;
  private readonly live: LiveStore;
  private readonly liveMemory = new Map<string, CachedLive>();
  private readonly air = new Map<string, { pollutants?: AirStation['pollutants']; expires: number }>();
  private counters = new HourCounters();
  private countersSavedAt = Number.NEGATIVE_INFINITY;
  private countersDirty = false;
  private alarmAt: number | null = null;
  private opened = false;
  private openAgainAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.open();
    ctx.blockConcurrencyWhile(async () => {
      try { this.alarmAt = await ctx.storage.getAlarm(); } catch (error) { logError('feed_alarm_unreadable', error); }
    });

    const store: LastGoodStore = {
      persisted: () => new Map(this.persisted),
      read: (id) => this.readBody(id),
      write: (id, fetchedAtMs, body) => this.writeBody(id, fetchedAtMs, body),
    };
    this.feeds = new FeedCache({
      store,
      context: (spec) => this.moduleContext(spec),
      count: (id, outcome) => this.count(id, outcome),
      now: () => this.now(),
      background: (work) => ctx.waitUntil(work.finally(() => this.afterRefresh())),
    });
    this.radar = new RadarImage(() => this.radarContext());
    this.live = {
      get: async (key) => this.liveMemory.get(key) ?? this.readLive(key),
      put: async (key, value, maxAgeSeconds, fetched) => {
        this.liveMemory.set(key, value);
        // Only a copy worth more than the persist interval outlives an eviction (bikes, at five minutes, does not).
        if (fetched && maxAgeSeconds > PERSIST_INTERVAL_SECONDS) {
          const previous = this.persisted.get(key);
          if (previous === undefined || this.now().getTime() - previous >= PERSIST_INTERVAL_SECONDS * 1000) {
            await this.writeBody(key, this.now().getTime(), JSON.stringify(value)).catch(() => undefined);
          }
        }
      },
    };
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET' });
    if (!producersEnabled(this.env)) return json({ error: 'unavailable' }, 503, { 'cache-control': 'no-store', 'retry-after': '60', [TTL_HEADER]: '0' });
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path.startsWith('/api/data/')) return await this.data(path.slice('/api/data/'.length));
      if (path === RADAR_IMAGE_PATH) return await this.radar.respond(this.now());
      if (path === '/api/city/live') return await this.cityLive();
      if (path === '/api/city/air') return await this.cityAir(url.searchParams.get('station') ?? '');
      if (path === '/open' || path.startsWith('/open/')) {
        return await openDataResponse(url, (ids) => this.feeds.getMany(ids), () => this.now());
      }
      return json({ error: 'not-found' }, 404, { [TTL_HEADER]: '0' });
    } finally {
      this.afterRefresh();
    }
  }

  /** Every source as it stands, for the alerts (worker/city/alerts.ts). One after another: together the bodies are many megabytes. */
  async sourceStates(): Promise<SourceState[]> {
    const states: SourceState[] = [];
    if (!producersEnabled(this.env)) return states;
    try {
      for (const id of MODULE_IDS) {
        if (MODULES[id].twin) continue;
        const [snapshot] = await this.feeds.getMany([id]);
        states.push(...sourceStates(id, snapshot, this.now().getTime()));
      }
    } finally {
      this.afterRefresh();
    }
    return states;
  }

  async alarm(): Promise<void> {
    this.alarmAt = null;
    if (!producersEnabled(this.env)) return;
    await this.counters.flushIfHourChanged(this.now().getTime(), (rows) => this.sendCounters(rows));
    this.saveCounters();
    const left = this.counters.toJSON();
    if (left.rows.length || left.unsent.length) this.armAlarm();
  }

  private async data(id: string): Promise<Response> {
    if (!isModuleId(id)) return json({ error: 'not-found' }, 404, { [TTL_HEADER]: '0' });
    const served = await this.feeds.get(id);
    return new Response(served.body, {
      headers: { 'content-type': 'application/json; charset=utf-8', [TTL_HEADER]: String(served.ttl) },
    });
  }

  private async cityLive(): Promise<Response> {
    const body = await loadCityLive(this.live, this.now().getTime(), this.cityFetch);
    // The edge keeps the answer until its soonest source is due again.
    const nowMs = this.now().getTime();
    let ttl = Math.min(...Object.values(LIVE_TTL));
    for (const cached of this.liveMemory.values()) ttl = Math.min(ttl, Math.ceil((cached.expires - nowMs) / 1000));
    return json(body, 200, { 'cache-control': 'public, max-age=30', [TTL_HEADER]: String(Math.max(1, ttl)) });
  }

  private async cityAir(station: string): Promise<Response> {
    if (!/^\d{1,5}$/.test(station)) return json({ error: 'invalid-station' }, 400, { [TTL_HEADER]: '0' });
    const nowMs = this.now().getTime();
    let cached = this.air.get(station);
    if (!cached || cached.expires <= nowMs) {
      try {
        cached = { pollutants: await airDetail(station, this.cityFetch), expires: nowMs + AIR_SECONDS * 1000 };
      } catch {
        cached = { expires: nowMs + STALE_TTL_SECONDS * 1000 };
      }
      if (this.air.size >= AIR_MAX_ENTRIES) this.air.delete(this.air.keys().next().value!);
      this.air.set(station, cached);
    }
    if (!cached.pollutants) return json({ error: 'unavailable' }, 503, { [TTL_HEADER]: '0' });
    const ttl = Math.max(1, Math.ceil((cached.expires - nowMs) / 1000));
    return json({ pollutants: cached.pollutants }, 200, { 'cache-control': 'public, max-age=600', [TTL_HEADER]: String(ttl) });
  }

  /** The twin's payload, for the module it feeds (R-TE8). */
  private twinPublish(): Promise<FeedPayload> {
    const namespace = this.env.TWIN_DO as DurableObjectNamespace<TwinDO>;
    // The RPC stub's inferred return type widens the wire's tuples to plain
    // arrays; the payload the twin builds is a FeedPayload and is serialised as one.
    return namespace.get(namespace.idFromName(TWIN_DO_NAME)).publish() as unknown as Promise<FeedPayload>;
  }

  // --- last-good copies ---

  /** The tables and what they hold, once per life. A storage that refuses (worker/storage-limit.ts) leaves the object
   *  serving from its sources and its memory, and is asked again when there is something to write. */
  private open(): boolean {
    if (this.opened) return true;
    if (Date.now() < this.openAgainAt) return false;
    try {
      this.exec(`CREATE TABLE IF NOT EXISTS snapshot (module TEXT PRIMARY KEY, fetched_at INTEGER NOT NULL, body TEXT NOT NULL) WITHOUT ROWID`);
      this.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID`);
      const copies = this.sql.exec<{ module: string; fetched_at: number }>('SELECT module, fetched_at FROM snapshot').toArray();
      const saved = this.sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', COUNTERS_KEY).toArray()[0];
      for (const row of copies) this.persisted.set(row.module, row.fetched_at);
      // Counters already begun in memory are newer than a row this life could not read at its start.
      if (saved && !this.counters.rows().length) {
        try { this.counters = HourCounters.fromJSON(JSON.parse(saved.value) as HourCountersSnapshot); } catch { /* A broken row starts the hour again. */ }
      }
      this.opened = true;
    } catch (error) {
      this.openAgainAt = Date.now() + STORAGE_RETRY_MS;
      logError('feed_storage_refused', error);
    }
    return this.opened;
  }

  private exec(query: string, ...bindings: unknown[]): void {
    const cursor = this.sql.exec(query, ...bindings);
    cursor.toArray();
    this.rowsWritten += cursor.rowsWritten;
  }

  private async writeBody(id: string, fetchedAtMs: number, body: string): Promise<void> {
    if (!this.open()) throw new Error('feed-storage-refused');
    let stored = body;
    if (encoder.encode(body).byteLength > R2_BODY_BYTES) {
      if (!this.env.MAPS) return;
      const key = r2LastGoodKey(id);
      await this.env.MAPS.put(key, body, { httpMetadata: { contentType: 'application/json' } });
      this.r2Puts += 1;
      stored = R2_MARK + key;
    }
    this.exec(
      'INSERT INTO snapshot (module, fetched_at, body) VALUES (?, ?, ?) ON CONFLICT(module) DO UPDATE SET fetched_at = excluded.fetched_at, body = excluded.body',
      id, fetchedAtMs, stored,
    );
    this.persisted.set(id, fetchedAtMs);
  }

  private async readBody(id: string): Promise<string | null> {
    const row = this.sql.exec<{ body: string }>('SELECT body FROM snapshot WHERE module = ?', id).toArray()[0];
    if (!row) return null;
    if (!row.body.startsWith(R2_MARK)) return row.body;
    const object = await this.env.MAPS?.get(row.body.slice(R2_MARK.length));
    return object ? object.text() : null;
  }

  private async readLive(key: string): Promise<CachedLive | null> {
    if (!this.persisted.has(key)) return null;
    try {
      const body = await this.readBody(key);
      if (!body) return null;
      const value = JSON.parse(body) as CachedLive;
      this.liveMemory.set(key, value);
      return value;
    } catch {
      return null;
    }
  }

  // --- source_fetch counters ---

  private count(id: ModuleId, outcome: FetchOutcome): void {
    const nowMs = this.now().getTime();
    // On the first count of a new hour the finished hour goes to MetricsDO at once.
    this.ctx.waitUntil(this.counters.flushIfHourChanged(nowMs, (rows) => this.sendCounters(rows)).catch(() => undefined));
    this.counters.add('source_fetch', id, outcome);
    this.countersDirty = true;
    if (this.alarmAt === null) this.armAlarm();
  }

  /** Writes the counters once the refreshes in flight are done, at most once a minute. */
  private afterRefresh(): void {
    if (!this.countersDirty || this.feeds.busy > 0) return;
    if (this.now().getTime() - this.countersSavedAt < COUNTERS_SAVE_SECONDS * 1000) return;
    this.saveCounters();
  }

  private saveCounters(): void {
    // Also a failed save waits its minute: a refused storage is not asked on every request.
    this.countersSavedAt = this.now().getTime();
    if (!this.open()) return;
    try {
      this.exec(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        COUNTERS_KEY, JSON.stringify(this.counters.toJSON()),
      );
      this.countersDirty = false;
    } catch (error) {
      logError('feed_counters_save_failed', error);
    }
  }

  private armAlarm(): void {
    // Thirty seconds into the next hour; never in the past by the wall clock (a test's clock may be anywhere).
    const at = Math.max((Math.floor(this.now().getTime() / HOUR_MS) + 1) * HOUR_MS + 30_000, Date.now() + 60_000);
    this.alarmAt = at;
    this.rowsWritten += 1;
    this.ctx.waitUntil(this.ctx.storage.setAlarm(at).catch((error: unknown) => {
      this.alarmAt = null;
      logError('feed_alarm_failed', error);
    }));
  }

  /** The finished hour's rows, each filed at its own Zagreb day and hour (MetricsDO.recordBatch, lane L9). */
  private async sendCounters(rows: HourCounterRow[]): Promise<void> {
    // Named, so an hour sent again after a lost answer is not counted twice.
    await metricsStub(this.env).recordBatch(rows, 'feed');
  }

  /** Test seam: the hour's counters so far. */
  countersForTest() {
    return this.counters.rows();
  }
}

/** The one FeedDO, typed for its RPC methods. */
export function feedStub(env: Env): DurableObjectStub<FeedDO> {
  return env.FEED_DO.get(env.FEED_DO.idFromName(FEED_DO_NAME)) as unknown as DurableObjectStub<FeedDO>;
}
