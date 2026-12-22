// MetricsDO: the aggregate-counter store. One named instance (METRICS_DO_NAME)
// for the whole deployment. Privacy is structural: a row is
// (day, hour, event, dim1, dim2) -> count in Europe/Zagreb; there is nowhere
// to put an identifier.
//
// Since December 2026 (rework L9) it takes only two kinds of write:
// - recordBatch(rows): a producer's counters, each row filed at the Zagreb
//   {day, hour} it names (the twin sends one batch an hour, L5's HourCounters);
//   recordMetric (worker/metrics.ts) is a one-row batch of the current hour;
// - recordEngagement(token, milestone): one page-engagement milestone, at most
//   ENGAGEMENT_DAY_ROWS_CAP SQL rows a Zagreb day, metered in `meta`.
// and one operator import, importLegacy (cutover step 3).
//
// fetch() serves what reads the store (worker/stats/serve.ts): /stats and its
// exports, GET /api/statistika, GET /api/statistika/v2/usage and POST
// /api/admin/metrics/import. The Worker checks Cloudflare Access before it
// forwards /stats* and /api/admin/*; nothing reaches this object otherwise.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';
import { isMetricEvent, zagrebDayHour } from './metrics';
import { addCivilDays, isCivilDay } from './open/time';
import { ENGAGEMENT_DAY_ROWS_CAP, ENGAGEMENT_EVENTS, isEngagementMilestone } from '../shared/engagement';
import {
  ENGAGED_BIT,
  ENGAGEMENT_NONCE_TABLE,
  MILESTONE_BITS,
  VISIBLE_BIT,
  engagementNonceHash,
  engagementTiming,
  verifyEngagementToken,
} from './engagement';
import { foldUsage, type UsageCells } from './stats/engagement';
import type { LegacyEngagementRow } from './stats/legacy-import';
import { serveMetrics } from './stats/serve';
import { producersEnabled } from './launch-state';
import type { ServerEvent } from '../shared/metric-events';
export type { UsageCells } from './stats/engagement';

// METRICS_DO_NAME lives in the dependency-free worker/metrics-do-name.ts
// (fix round 1, R-42 finding), not declared directly here: this file imports
// 'cloudflare:workers', which only the `workers` vitest project can resolve,
// so a plain declaration here re-exported by metrics.ts would break the
// `unit` project's test/pairing/metrics.test.ts. See worker/metrics.ts's
// header comment for the full reconciliation.
export { METRICS_DO_NAME } from './metrics-do-name';

// The row shapes live in the dependency-free worker/metrics-rows.ts, so code
// that only reads rows (the exports, the public report, the e2e fixtures)
// never has to resolve 'cloudflare:workers' to type-check.
import {
  ACQUISITION_FAILURES,
  OBSERVATION_EVENTS,
  rowKey,
  type MetricsCellTotal,
  type MetricsDailyRow,
  type MetricsDayTotal,
  type MetricsHourTotal,
  type MetricsRowKey,
  type MetricsRowPage,
  type MetricsSummary,
  type MetricsTotalRow,
  type ObservationHour,
  type ObservationRecord,
} from './metrics-rows';
export type {
  MetricsCoverage,
  MetricsCellTotal,
  MetricsDailyRow,
  MetricsDayTotal,
  MetricsHourTotal,
  MetricsRowKey,
  MetricsRowPage,
  MetricsSummary,
  MetricsTotalRow,
  ObservationHour,
  ObservationRecord,
} from './metrics-rows';

/** One row of a producer's batch ({@link MetricsDO.recordBatch}): a counter cell at the Zagreb day and hour its
 *  counts happened in, whenever it is delivered. The shape of L5's HourCounterRow. */
export interface MetricsBatchRow {
  day: string;
  hour: number;
  event: ServerEvent;
  dim1: string;
  dim2: string;
  count: number;
}

/** What recordBatch did with a batch: rows stored, rows refused (outside the vocabulary, an engagement event, a
 *  bad or future day or hour, a day past retention, or past BATCH_MAX_ROWS), and rows of an hour this source had
 *  already delivered (an at-least-once retry: not counted again). */
export interface MetricsBatchResult {
  stored: number;
  dropped: number;
  repeated: number;
}

/** A producer that names itself in recordBatch: a short slug. */
const SOURCE_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** The most rows one batch stores: the twin's busiest hour is under a hundred cells. */
export const BATCH_MAX_ROWS = 2_000;

/** A single row never adds more than this: a runaway producer must not
 *  turn one bad hour into a year of counts. */
const COUNT_MAX = 1_000_000;

/** Longest event/dimension string ever stored; a defensive clamp, not a real limit. */
const STRING_MAX_CHARS = 64;
/** The cap exists so a query can never build an unbounded response. The
 *  engine and source counters alone fill about 50 cells an hour, so a long
 *  window can reach it: when it does, the OLDEST rows are the ones left out.
 *  Because of exactly that, nothing that reports a window reads {@link
 *  MetricsDO.query}: /stats reads {@link MetricsDO.summary} (sums, no cap) and
 *  its exports page through {@link MetricsDO.page} (every row, in pages). */
export const QUERY_MAX_ROWS = 50_000;

/** The most rows one {@link MetricsDO.page} call hands back. */
export const EXPORT_PAGE_ROWS = 5_000;

/** How long an hourly cell is kept: 24 months, the promise of /privatnost/
 *  point 6. Enforced on write, at most once per Zagreb day. */
export const RETENTION_DAYS = 730;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Counters only MetricsDO.recordEngagement (and the operator's importLegacy) may write: recordBatch drops them, so no
 *  producer can add a page view that no signed token stands for. */
const ENGAGEMENT_EVENT_SET: ReadonlySet<string> = new Set(ENGAGEMENT_EVENTS);

/**
 * Tables a storage snapshot of MetricsDO leaves out, by name. Only these documented ones: a snapshot that meets any
 * OTHER table it does not know must fail rather than skip it silently. `engagement_nonces` is transient (rows live at
 * most ENGAGEMENT_TOKEN_TTL_MS and are deleted by the alarm) and holds nothing a restore needs.
 */
export const METRICS_SNAPSHOT_EXCLUDED_TABLES: ReadonlySet<string> = new Set([ENGAGEMENT_NONCE_TABLE]);

/** The only columns of the nonce table: the nonce's SHA-256 (never the nonce), the milestone bits, the expiry. */
export const ENGAGEMENT_NONCE_COLUMNS = ['nonce_hash', 'milestone_bits', 'expires_at'] as const;

/** A cleanup alarm is never rearmed sooner than this after the runtime's real clock, so a clock disagreement can
 *  never become a tight alarm loop. */
const ALARM_FLOOR_MS = 1_000;

/**
 * How MetricsDO.recordEngagement answered. `recorded` added at least one counter; `duplicate` was a milestone this
 * token had already reached (nothing changed); `paused` arrived after the day's ENGAGEMENT_DAY_ROWS_CAP was reached
 * (nothing written); the rest added nothing. The route answers recorded, duplicate and paused alike, with a 204.
 */
export type EngagementWriteResult = 'recorded' | 'duplicate' | 'too-early' | 'expired' | 'invalid' | 'unavailable' | 'paused';

/** The first Zagreb day still kept on `today`: RETENTION_DAYS back, calendar days. */
export function retentionCutoff(today: string): string {
  const t = Date.parse(`${today}T00:00:00Z`) - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  return new Date(t).toISOString().slice(0, 10);
}

/** The events a caller asks for, cleaned: only vocabulary words, each once. */
function eventList(events: readonly string[]): string[] {
  return [...new Set(events.filter((e) => isMetricEvent(e)))];
}

/** The `meta` keys: the engagement meter of the current Zagreb day, and the latest day the cap stopped counting. */
const META_METER = 'engagementMeter';
const META_PAUSED = 'engagementPausedDay';

/** The engagement meter: SQL rows engagement has written on one Zagreb day. */
export interface EngagementMeter {
  day: string;
  rows: number;
  /** The latest Zagreb day on which the cap stopped counting (meta.engagementPausedDay), or null. */
  pausedDay: string | null;
}

/** What importLegacy did. */
export interface LegacyImportResult {
  /** Public engagement rows in the export. */
  rows: number;
  /** Cells whose count moved (new, or grown since an earlier import of the same export). */
  cellsChanged: number;
  /** The counts added to the store by this call (0 when the same export is imported again). */
  countAdded: number;
  /** Rows refused: past retention, or later than today. */
  outsideRetention: number;
  firstDay: string | null;
  lastDay: string | null;
}

/** A closed window of real calendar days, or a throw: the callers are the
 *  operator routes, where a bad argument is a programmer error. */
function checkWindow(sinceDay: string, untilDay: string): void {
  if (!isCivilDay(sinceDay)) throw new Error('invalid-since-day');
  if (!isCivilDay(untilDay) || untilDay < sinceDay) throw new Error('invalid-until-day');
}

function isKeyText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= STRING_MAX_CHARS;
}

/** A cursor this object could have handed out for the window: a row key whose day lies inside it. */
function isCursor(after: unknown, sinceDay: string, untilDay: string): after is MetricsRowKey {
  if (typeof after !== 'object' || after === null) return false;
  const k = after as Record<string, unknown>;
  return (
    typeof k.day === 'string' &&
    isCivilDay(k.day) &&
    k.day >= sinceDay &&
    k.day <= untilDay &&
    typeof k.hour === 'number' &&
    Number.isInteger(k.hour) &&
    k.hour >= 0 &&
    k.hour <= 23 &&
    isKeyText(k.event) &&
    k.event !== '' &&
    isKeyText(k.dim1) &&
    isKeyText(k.dim2)
  );
}

/** A batch row recordBatch stores: a writable non-engagement event, a real day from the retention cutoff to `latest`, an
 *  hour 0..23, string dimensions and a positive count. */
function isBatchRow(r: unknown, cutoff: string, latest: string): r is MetricsBatchRow {
  if (typeof r !== 'object' || r === null) return false;
  const row = r as Record<string, unknown>;
  if (!isMetricEvent(row.event) || ENGAGEMENT_EVENT_SET.has(row.event)) return false;
  if (typeof row.day !== 'string' || !isCivilDay(row.day) || row.day < cutoff || row.day > latest) return false;
  if (typeof row.hour !== 'number' || !Number.isInteger(row.hour) || row.hour < 0 || row.hour > 23) return false;
  if (typeof row.dim1 !== 'string' || typeof row.dim2 !== 'string') return false;
  return typeof row.count === 'number' && Number.isFinite(row.count) && row.count >= 1;
}

export class MetricsDO extends DurableObject<Env> {
  /** The Zagreb day the retention sweep last ran on, in this instance's life. */
  private prunedDay = '';

  /** Read-only deployment/capability identity; does not touch counter rows. */
  runtimeIdentity(): { apiVersion: 1; deploymentId: string | null; statsPaging: boolean } {
    return { apiVersion: 1, deploymentId: this.env.CF_VERSION_METADATA?.id ?? null,
      statsPaging: typeof (this as unknown as { page?: unknown }).page === 'function' };
  }

  /**
   * This object's clock (ms): token windows, nonce expiry, the engagement meter's day and recordBatch's "today" are
   * judged by it, never by a time a caller passes. A test seam only: a workers test may replace it through
   * runInDurableObject; RPC cannot reach a field.
   */
  clock: () => number = () => Date.now();

  /**
   * Additional test seam (engagementInert): a workers test may replace it through runInDurableObject to
   * play an instance turning inert mid-call; RPC cannot reach a field. Not the recovery guard itself.
   */
  engagementInertSeam: () => boolean = () => false;

  /**
   * The one local queue every engagement storage step runs under, whole: recordEngagement's alarm lowering, nonce and
   * counter transaction; alarm()'s cleanup and rearm; the constructor's rearm. No two of them ever interleave, so a
   * record never relies on an alarm that could fire (and rearm without it) before its nonce row is inserted, and no
   * read-then-set of the alarm can postpone an earlier expiry. Token validation (crypto only) runs before it.
   */
  private engagementQueue: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      // WITHOUT ROWID: the primary key is the table, so an upsert writes one row, not a row and an index entry (the
      // budget counts both). The December 2026 deployment starts on empty storage; an older table keeps its shape.
      ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS metrics_hourly (
           day TEXT NOT NULL,
           hour INTEGER NOT NULL,
           event TEXT NOT NULL,
           dim1 TEXT NOT NULL DEFAULT '',
           dim2 TEXT NOT NULL DEFAULT '',
           count INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (day, hour, event, dim1, dim2)
         ) WITHOUT ROWID`,
      );
      // One row per live engagement token, and only these three columns (ENGAGEMENT_NONCE_COLUMNS). WITHOUT ROWID: no
      // hidden insertion counter either. Every row is deleted by the alarm once expired.
      ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS ${ENGAGEMENT_NONCE_TABLE} (
           nonce_hash TEXT NOT NULL PRIMARY KEY,
           milestone_bits INTEGER NOT NULL,
           expires_at INTEGER NOT NULL
         ) WITHOUT ROWID`,
      );
      ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS ${ENGAGEMENT_NONCE_TABLE}_expiry ON ${ENGAGEMENT_NONCE_TABLE} (expires_at)`);
      // Two small facts that must outlive an eviction: the engagement meter of the day (META_METER, JSON
      // {day, rows}) and the latest day the cap stopped counting (META_PAUSED, a Zagreb day).
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID`);
      // The hours each named producer has delivered (recordBatch's `source`): one row per source and hour, so an
      // hourly batch the producer sends again after a lost answer is not counted twice. Pruned with the counters.
      ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS batch_hours (
           source TEXT NOT NULL,
           day TEXT NOT NULL,
           hour INTEGER NOT NULL,
           PRIMARY KEY (source, day, hour)
         ) WITHOUT ROWID`,
      );
      // What importLegacy has already added per cell, so importing the same export twice adds nothing the second
      // time, and a later export of the same old store adds only what grew.
      ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS legacy_import (
           day TEXT NOT NULL,
           hour INTEGER NOT NULL,
           event TEXT NOT NULL,
           dim1 TEXT NOT NULL,
           dim2 TEXT NOT NULL,
           count INTEGER NOT NULL,
           PRIMARY KEY (day, hour, event, dim1, dim2)
         ) WITHOUT ROWID`,
      );
      // Rows with no alarm (an instance from before the alarm existed, or one an operator restored) get one now. Queued
      // like every other engagement step; an inert instance rearms nothing (checked inside).
      await this.rearmEngagementCleanup();
    });
  }

  /**
   * Stores a producer's batch: every row is added to the cell of the Zagreb day and hour it names, so an hour the
   * twin sends at the start of the next one (or retries hours later) is filed where it happened. A row outside the
   * closed vocabulary, an engagement event, a malformed hour or day, a day more than one ahead of today, a day past retention and every row
   * past BATCH_MAX_ROWS is dropped, never thrown on: a bad write must not become anyone's error path. One
   * transaction, so a batch is stored whole or not at all.
   *
   * `source` (a slug: 'twin', 'feed') makes the send at-least-once safe: a producer that delivers each finished hour
   * once, and repeats it whole when it did not hear the answer, names itself, and the hours of that source already
   * stored are skipped (one row a source and hour remembers them). A caller without a source (recordMetric's one-row
   * batches, a test's mid-hour flush) is counted every time.
   */
  async recordBatch(rows: readonly MetricsBatchRow[], source?: string): Promise<MetricsBatchResult> {
    const today = zagrebDayHour(new Date(this.clock())).day;
    this.prune(today);
    const cutoff = retentionCutoff(today);
    // One day of lead: a producer's clock may stand just past midnight; anything later is a producer's bug.
    const latest = addCivilDays(today, 1);
    const kept = (Array.isArray(rows) ? rows : []).slice(0, BATCH_MAX_ROWS).filter((r) => isBatchRow(r, cutoff, latest));
    const named = typeof source === 'string' && SOURCE_RE.test(source) ? source : null;
    const sql = this.ctx.storage.sql;
    let repeated = 0;
    const stored = this.ctx.storage.transactionSync(() => {
      let fresh = kept;
      if (named !== null) {
        const hours = [...new Set(kept.map((r) => `${r.day}|${r.hour}`))];
        const seen = new Set<string>();
        for (const key of hours) {
          const [day, hour] = key.split('|') as [string, string];
          const known = sql.exec(`SELECT 1 FROM batch_hours WHERE source = ? AND day = ? AND hour = ?`, named, day, Number(hour)).toArray().length > 0;
          if (known) seen.add(key);
          else sql.exec(`INSERT INTO batch_hours (source, day, hour) VALUES (?, ?, ?)`, named, day, Number(hour));
        }
        fresh = kept.filter((r) => !seen.has(`${r.day}|${r.hour}`));
        repeated = kept.length - fresh.length;
      }
      for (const r of fresh) {
        sql.exec(
          `INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (day, hour, event, dim1, dim2) DO UPDATE SET count = count + excluded.count`,
          r.day,
          r.hour,
          r.event,
          (r.dim1 ?? '').slice(0, STRING_MAX_CHARS),
          (r.dim2 ?? '').slice(0, STRING_MAX_CHARS),
          Math.min(COUNT_MAX, Math.floor(r.count)),
        );
      }
      return fresh.length;
    });
    return { stored, dropped: (Array.isArray(rows) ? rows.length : 0) - kept.length, repeated };
  }

  /**
   * The rows on or after sinceDay (YYYY-MM-DD, Zagreb), ordered by day, hour,
   * event, dim1, dim2, but at most QUERY_MAX_ROWS of them, the newest. A
   * capped read for tests and diagnostics only: it silently drops the oldest
   * rows of a long window, so no report may total over it (/stats uses
   * {@link summary} and {@link page}). A bad argument throws, so a programmer
   * error surfaces instead of reading as an empty deployment.
   */
  async query(sinceDay: string): Promise<MetricsDailyRow[]> {
    if (!DAY_RE.test(sinceDay)) throw new Error('invalid-since-day');
    return this.newestFirstCapped(
      `SELECT day, hour, event, dim1, dim2, count FROM metrics_hourly
        WHERE day >= ?
        ORDER BY day DESC, hour DESC, event DESC, dim1 DESC, dim2 DESC
        LIMIT ${QUERY_MAX_ROWS}`,
      [sinceDay],
    );
  }

  /**
   * The named events summed over hours: per Zagreb day when `byDay`, else
   * over the whole window (day ''). Ordered by day, event, dim1, dim2. Only
   * for counters with no person in them (the engine, the sources): the public
   * page shows those exactly, and a sum over hours is all it draws.
   */
  async totals(sinceDay: string, events: readonly string[], byDay: boolean): Promise<MetricsTotalRow[]> {
    if (!DAY_RE.test(sinceDay)) throw new Error('invalid-since-day');
    const wanted = eventList(events);
    if (wanted.length === 0) return [];
    const day = byDay ? 'day' : "''";
    return this.ctx.storage.sql
      .exec<MetricsTotalRow>(
        `SELECT ${day} AS day, event, dim1, dim2, SUM(count) AS count FROM metrics_hourly
          WHERE day >= ? AND event IN (${wanted.map(() => '?').join(', ')})
          GROUP BY ${byDay ? 'day, ' : ''}event, dim1, dim2
          ORDER BY ${byDay ? 'day, ' : ''}event, dim1, dim2
          LIMIT ${QUERY_MAX_ROWS}`,
        sinceDay,
        ...wanted,
      )
      .toArray();
  }

  /** One ended day's counters, summed over its hours: the day's own rows only (about 1,100), once a night. */
  closedDay(day: string): { event: string; dim1: string; dim2: string; count: number }[] {
    if (!DAY_RE.test(day)) throw new Error('invalid-day');
    return this.ctx.storage.sql.exec<{ event: string; dim1: string; dim2: string; count: number }>(
      'SELECT event, dim1, dim2, SUM(count) AS count FROM metrics_hourly WHERE day = ? GROUP BY event, dim1, dim2', day).toArray();
  }

  /**
   * What /stats draws for the window sinceDay..untilDay (inclusive, Zagreb
   * days), summed here over every stored row, with no row cap: the window's
   * (event, dim1, dim2) totals, each event per day, each event per hour of the
   * day, and which days have any stored row at all (coverage). The answers
   * are small whatever the window (the vocabulary's cells; days x events;
   * 24 x events), and the four reads run with no await between them, so they
   * describe one state of the table.
   */
  async summary(sinceDay: string, untilDay: string): Promise<MetricsSummary> {
    checkWindow(sinceDay, untilDay);
    const sql = this.ctx.storage.sql;
    const where = `WHERE day >= ? AND day <= ?`;
    const cells = sql
      .exec<MetricsCellTotal>(`SELECT event, dim1, dim2, SUM(count) AS count FROM metrics_hourly ${where} GROUP BY event, dim1, dim2 ORDER BY event, dim1, dim2`, sinceDay, untilDay)
      .toArray();
    const daily = sql
      .exec<MetricsDayTotal>(`SELECT day, event, SUM(count) AS count FROM metrics_hourly ${where} GROUP BY day, event ORDER BY day, event`, sinceDay, untilDay)
      .toArray();
    const hourly = sql
      .exec<MetricsHourTotal>(`SELECT hour, event, SUM(count) AS count FROM metrics_hourly ${where} GROUP BY hour, event ORDER BY hour, event`, sinceDay, untilDay)
      .toArray();
    const perDay = sql
      .exec<{ day: string; n: number }>(`SELECT day, COUNT(*) AS n FROM metrics_hourly ${where} GROUP BY day ORDER BY day`, sinceDay, untilDay)
      .toArray();
    const days = perDay.map((d) => d.day);
    return {
      since: sinceDay,
      until: untilDay,
      cells,
      daily,
      hourly,
      coverage: {
        firstDay: days[0] ?? null,
        lastDay: days[days.length - 1] ?? null,
        days,
        dayCount: days.length,
        rowCount: perDay.reduce((total, d) => total + d.n, 0),
      },
    };
  }

  /**
   * The tram engine's own counters per Zagreb hour of sinceDay..untilDay
   * (inclusive), summed here where the rows live (metrics-rows.ts
   * ObservationHour; observationHoursOf is the reference definition). At most
   * one row per stored hour, so a year is under 9,000 small rows and nothing
   * is capped, plus the first stored engine hour of the whole store. Read-only;
   * /stats tells an hour without any record from a recorded hour in which
   * nothing new arrived, and both from the time before the engine first wrote.
   */
  async observationHours(sinceDay: string, untilDay: string): Promise<ObservationRecord> {
    checkWindow(sinceDay, untilDay);
    const failures = ACQUISITION_FAILURES.map((f) => `'${f}'`).join(', ');
    const events = OBSERVATION_EVENTS.map((e) => `'${e}'`).join(', ');
    const sql = this.ctx.storage.sql;
    const first = sql
      .exec<{ day: string; hour: number }>(`SELECT day, hour FROM metrics_hourly WHERE event IN (${events}) ORDER BY day, hour LIMIT 1`)
      .toArray()[0];
    const hours = sql
      .exec<ObservationHour>(
        `SELECT day, hour,
            SUM(CASE WHEN event = 'twin_tick' AND dim1 <> 'overrides_unreadable' THEN count ELSE 0 END) AS ticks,
            SUM(CASE WHEN event = 'twin_tick' AND dim1 IN ('ok', 'stale_index') THEN count ELSE 0 END) AS ticksFresh,
            SUM(CASE WHEN event = 'twin_tick' AND dim1 = 'error' THEN count ELSE 0 END) AS ticksError,
            SUM(CASE WHEN event = 'twin_acquisition' THEN count ELSE 0 END) AS attempts,
            SUM(CASE WHEN event = 'twin_acquisition' AND dim1 IN (${failures}) THEN count ELSE 0 END) AS failures,
            SUM(CASE WHEN event = 'twin_acquisition' AND dim1 = 'rate_limited' THEN count ELSE 0 END) AS rateLimited,
            SUM(CASE WHEN event = 'twin_processing' THEN count ELSE 0 END) AS processed,
            SUM(CASE WHEN event = 'twin_processing' AND dim1 = 'accepted' THEN count ELSE 0 END) AS accepted
          FROM metrics_hourly
          WHERE day >= ? AND day <= ? AND event IN (${events})
          GROUP BY day, hour
          ORDER BY day, hour`,
        sinceDay,
        untilDay,
      )
      .toArray();
    return { first: first ? { day: first.day, hour: first.hour } : null, hours };
  }

  /**
   * One page of the raw rows of sinceDay..untilDay (inclusive), in ascending
   * primary-key order (day, hour, event, dim1, dim2), starting after the row
   * `after` names (null: from the first). At most `limit` rows, clamped to
   * EXPORT_PAGE_ROWS; `next` is the key to ask after, null on the last page.
   * Keyset paging on the primary key, so a page costs the same wherever it
   * starts and every row of the window is reached. Pages are separate reads:
   * a later page may hold counts written after an earlier one was read (the
   * current hour keeps counting), so a paged export is as-read, not a snapshot.
   */
  async page(sinceDay: string, untilDay: string, after: MetricsRowKey | null, limit: number = EXPORT_PAGE_ROWS): Promise<MetricsRowPage> {
    checkWindow(sinceDay, untilDay);
    if (after !== null && !isCursor(after, sinceDay, untilDay)) throw new Error('invalid-cursor');
    const size = Number.isInteger(limit) ? Math.min(EXPORT_PAGE_ROWS, Math.max(1, limit)) : EXPORT_PAGE_ROWS;
    const select = `SELECT day, hour, event, dim1, dim2, count FROM metrics_hourly WHERE day >= ? AND day <= ?`;
    // One row past the page says whether another page follows, without a
    // trailing empty page. `size` is a clamped integer, written as a literal
    // like QUERY_MAX_ROWS above.
    const order = `ORDER BY day, hour, event, dim1, dim2 LIMIT ${size + 1}`;
    const rows =
      after === null
        ? this.ctx.storage.sql.exec<MetricsDailyRow>(`${select} ${order}`, sinceDay, untilDay).toArray()
        : this.ctx.storage.sql
            .exec<MetricsDailyRow>(
              `${select} AND (day, hour, event, dim1, dim2) > (?, ?, ?, ?, ?) ${order}`,
              sinceDay,
              untilDay,
              after.day,
              after.hour,
              after.event,
              after.dim1,
              after.dim2,
            )
            .toArray();
    if (rows.length <= size) return { rows, next: null };
    const page = rows.slice(0, size);
    return { rows: page, next: rowKey(page[page.length - 1]) };
  }

  // ---- page engagement (worker/engagement.ts, worker/routes/engagement.ts) ---------------

  /**
   * Counts one milestone of one signed engagement token, at most once per token and milestone. The token itself is
   * re-verified here (MAC, claims) and its window re-judged on this object's clock; no time, surface, cohort or count
   * is taken from the caller. `engaged` also sets `visible` when that has not been counted yet, in the same
   * transaction, so an out-of-order `engaged` still yields one visible and one engaged.
   *
   * Counters go into metrics_hourly as page_visible / page_engaged (dim1 surface, dim2 cohort) at the Zagreb day and
   * hour the token was OPENED (issuedAt), not delivered: a retry across midnight cannot move a count to another day.
   *
   * Order: the token is validated first, outside the queue (crypto only, no storage). Then, as ONE queued step
   * (engagementQueue), the cleanup alarm is lowered to this token's expiry, and only after that the nonce bits and the
   * counters are written in one synchronous transaction; any throw rolls both back, so nothing is half counted, a
   * failed setAlarm leaves no nonce and no count, and no nonce row can exist without an alarm that will delete it
   * (alarm() cannot run its cleanup and rearm between this step's alarm read and its insert).
   *
   * W0 (engagementInert) is checked at entry, again after the crypto awaits, at the start of the queued step, around
   * the alarm read (lowerCleanupAlarmUnlocked), after the alarm write, and inside the transaction: an instance that
   * turns inert while a call is pending gets no nonce, no counter and no alarm write from it after that point.
   *
   * The cap: every SQL row the transaction writes (nonce, counters, the meter itself) is added to the Zagreb day's
   * meter (this object's clock). Once the meter stands at ENGAGEMENT_DAY_ROWS_CAP or more, a valid milestone answers
   * `paused` at the start of the queued step and writes nothing: no alarm, no nonce, no counter. The first refusal of
   * a day stores that day as meta.engagementPausedDay (one row), so the usage report can say counting stopped.
   */
  async recordEngagement(token: string, milestone: string): Promise<EngagementWriteResult> {
    if (this.engagementInert()) return 'unavailable';
    if (this.env.ENGAGEMENT_ENABLED === 'off') return 'unavailable';
    if (!isEngagementMilestone(milestone)) return 'invalid';
    const claims = await verifyEngagementToken(this.env, token);
    if (claims === null) return 'invalid';
    const early = engagementTiming(claims, this.clock());
    if (early !== 'ok') return early;
    const hash = await engagementNonceHash(claims.nonce);
    if (this.engagementInert()) return 'unavailable';
    const { day, hour } = zagrebDayHour(new Date(claims.issuedAt));
    return this.serializeEngagement(async (): Promise<EngagementWriteResult> => {
      if (this.engagementInert()) return 'unavailable';
      if (this.meterToday().rows >= ENGAGEMENT_DAY_ROWS_CAP) {
        this.markPaused();
        return 'paused';
      }
      if (!(await this.lowerCleanupAlarmUnlocked(claims.expiresAt))) return 'unavailable';
      // Nothing below awaits, so from this check to the end of the transaction no other step can run.
      if (this.engagementInert()) return 'unavailable';
      this.prune(zagrebDayHour(new Date()).day);
      const sql = this.ctx.storage.sql;
      let written = 0;
      const write = (query: string, ...bindings: SqlStorageValue[]): void => {
        const cursor = sql.exec(query, ...bindings);
        cursor.toArray();
        written += cursor.rowsWritten;
      };
      const meter = this.meterToday();
      const result = this.ctx.storage.transactionSync((): EngagementWriteResult => {
        if (this.engagementInert()) return 'unavailable';
        // Judged again inside the transaction, on the clock the alarm deletes by: a row the alarm may already have
        // removed (an expired token) can never be inserted afresh and counted twice.
        const timing = engagementTiming(claims, this.clock());
        if (timing !== 'ok') return timing;
        const row = sql
          .exec<{ milestone_bits: number }>(`SELECT milestone_bits FROM ${ENGAGEMENT_NONCE_TABLE} WHERE nonce_hash = ?`, hash)
          .toArray()[0];
        const before = row?.milestone_bits ?? 0;
        const after = before | MILESTONE_BITS[milestone];
        if (after === before) return 'duplicate';
        write(
          `INSERT INTO ${ENGAGEMENT_NONCE_TABLE} (nonce_hash, milestone_bits, expires_at) VALUES (?, ?, ?)
           ON CONFLICT (nonce_hash) DO UPDATE SET milestone_bits = excluded.milestone_bits`,
          hash,
          after,
          claims.expiresAt,
        );
        for (const [bit, event] of [[VISIBLE_BIT, 'page_visible'], [ENGAGED_BIT, 'page_engaged']] as const) {
          if ((after & bit) === 0 || (before & bit) !== 0) continue;
          write(
            `INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES (?, ?, ?, ?, ?, 1)
             ON CONFLICT (day, hour, event, dim1, dim2) DO UPDATE SET count = count + 1`,
            day,
            hour,
            event,
            claims.surface,
            claims.cohort,
          );
        }
        written += this.persistMeter(meter.day, meter.rows + written);
        return 'recorded';
      });
      // Only once the transaction has committed: a rolled-back write cost nothing.
      if (result === 'recorded') this.meterCache = { day: meter.day, rows: meter.rows + written };
      return result;
    });
  }

  /** The engagement meter of the current Zagreb day (this object's clock) and the latest paused day. Read-only. */
  async engagementMeter(): Promise<EngagementMeter> {
    return { ...this.meterToday(), pausedDay: this.pausedDay() };
  }

  /**
   * The public engagement counters on or after sinceDay, summed per day and folded per surface under the publication
   * rule (worker/stats/engagement.ts foldUsage), and the latest paused day. GET /api/statistika/v2/usage publishes
   * them for completed days (buildPublicUsage); never the nonce table.
   */
  async usageCells(sinceDay: string): Promise<UsageCells> {
    if (!DAY_RE.test(sinceDay)) throw new Error('invalid-since-day');
    const events = [...ENGAGEMENT_EVENTS];
    const rows = this.ctx.storage.sql
      .exec<MetricsDailyRow>(
        `SELECT day, hour, event, dim1, dim2, count FROM metrics_hourly
          WHERE day >= ? AND event IN (${events.map(() => '?').join(', ')})`,
        sinceDay,
        ...events,
      )
      .toArray();
    return { cells: foldUsage(rows), pausedDay: this.pausedDay() };
  }

  /**
   * Adds the old site's public page openings (worker/stats/legacy-import.ts) to the store, cell by cell, at the day
   * and hour the old store kept them. Additive, because the two sites counted different visitors on the days both
   * ran; idempotent, because legacy_import remembers what each cell already received, so the same export imported
   * again adds nothing and a later export of the same old store adds only what grew. Not under the daily cap: one
   * operator call at cutover. Rows past retention or later than today are refused. One transaction.
   */
  async importLegacy(rows: readonly LegacyEngagementRow[]): Promise<LegacyImportResult> {
    const today = zagrebDayHour(new Date(this.clock())).day;
    this.prune(today);
    const cutoff = retentionCutoff(today);
    const kept = rows.filter((r) => r.day >= cutoff && r.day <= today);
    // One cell may appear once per export; sum duplicates so the ledger compares like with like.
    const cells = new Map<string, LegacyEngagementRow>();
    for (const r of kept) {
      const key = `${r.day}|${r.hour}|${r.event}|${r.dim1}|${r.dim2}`;
      const seen = cells.get(key);
      if (seen) seen.count += r.count;
      else cells.set(key, { ...r });
    }
    const sql = this.ctx.storage.sql;
    let cellsChanged = 0;
    let countAdded = 0;
    this.ctx.storage.transactionSync(() => {
      for (const c of cells.values()) {
        const previous =
          sql
            .exec<{ count: number }>(
              `SELECT count FROM legacy_import WHERE day = ? AND hour = ? AND event = ? AND dim1 = ? AND dim2 = ?`,
              c.day, c.hour, c.event, c.dim1, c.dim2,
            )
            .toArray()[0]?.count ?? 0;
        const delta = c.count - previous;
        if (delta === 0) continue;
        sql.exec(
          `INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (day, hour, event, dim1, dim2) DO UPDATE SET count = MAX(0, count + excluded.count)`,
          c.day, c.hour, c.event, c.dim1, c.dim2, delta,
        );
        sql.exec(
          `INSERT INTO legacy_import (day, hour, event, dim1, dim2, count) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (day, hour, event, dim1, dim2) DO UPDATE SET count = excluded.count`,
          c.day, c.hour, c.event, c.dim1, c.dim2, c.count,
        );
        cellsChanged += 1;
        countAdded += delta;
      }
    });
    const days = kept.map((r) => r.day).sort();
    return {
      rows: rows.length,
      cellsChanged,
      countAdded,
      outsideRetention: rows.length - kept.length,
      firstDay: days[0] ?? null,
      lastDay: days[days.length - 1] ?? null,
    };
  }

  /**
   * What reads the store, over HTTP (worker/stats/serve.ts): /stats and its exports, GET /api/statistika, GET
   * /api/statistika/v2/usage and POST /api/admin/metrics/import. The Worker has already checked Cloudflare Access for
   * /stats* and /api/admin/*, rate-limited the public paths and looked in its edge cache.
   */
  async fetch(request: Request): Promise<Response> {
    return serveMetrics(request, this.env, { source: this });
  }

  /**
   * The cleanup alarm: deletes every expired nonce row and rearms for the next expiry only, or not at all when none
   * is left. No polling and no counter: an idle object ends with an empty nonce table and no alarm.
   */
  async alarm(): Promise<void> {
    // Cleanup and rearm are one queued step, so no recordEngagement can read the alarm, or insert its row, in between.
    await this.serializeEngagement(async () => {
      // W0 recovery seam: an inert instance neither deletes nor rearms; leaving recovery calls rearmEngagementCleanup.
      if (this.engagementInert()) return;
      // The cleanup is engagement's cost too: its rows go on the day's meter (the cap never stops a cleanup).
      const meter = this.meterToday();
      let written = 0;
      this.ctx.storage.transactionSync(() => {
        const cursor = this.ctx.storage.sql.exec(`DELETE FROM ${ENGAGEMENT_NONCE_TABLE} WHERE expires_at <= ?`, this.clock());
        cursor.toArray();
        written = cursor.rowsWritten;
        if (written > 0) written += this.persistMeter(meter.day, meter.rows + written);
      });
      if (written > 0) this.meterCache = { day: meter.day, rows: meter.rows + written };
      await this.rearmEngagementCleanupUnlocked();
    });
  }

  /**
   * Recovery objects stay inert permanently: no engagement writes, cleanup,
   * or alarm rearming. The real guard cannot be weakened by a test seam.
   * Ordinary live constructors rearm existing transient rows on restart.
   */
  private engagementInert(): boolean {
    return !producersEnabled(this.env) || this.engagementInertSeam();
  }

  /**
   * Runs `task` on engagementQueue, after every step queued before it has settled (a failure included). The queue
   * holds for the whole task, awaits and all; a queued task must never call serializeEngagement (or anything that
   * does, such as rearmEngagementCleanup) itself, or it would wait on itself.
   */
  private serializeEngagement<T>(task: () => Promise<T>): Promise<T> {
    const run = this.engagementQueue.then(task);
    this.engagementQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Lowers the alarm to the earliest live nonce's expiry (never later than the next real second), if any, under the
   * queue. For callers outside it: the constructor, and recovery when it leaves the inert state.
   */
  private rearmEngagementCleanup(): Promise<void> {
    return this.serializeEngagement(() => this.rearmEngagementCleanupUnlocked());
  }

  /** rearmEngagementCleanup's body. The caller holds engagementQueue. Writes nothing while inert. */
  private async rearmEngagementCleanupUnlocked(): Promise<void> {
    if (this.engagementInert()) return;
    const next = this.ctx.storage.sql
      .exec<{ next: number | null }>(`SELECT MIN(expires_at) AS next FROM ${ENGAGEMENT_NONCE_TABLE}`)
      .one().next;
    if (next === null) return;
    await this.lowerCleanupAlarmUnlocked(Math.max(next, Date.now() + ALARM_FLOOR_MS));
  }

  /**
   * Sets the alarm to `at` unless one is already set no later. Never raises an alarm and never deletes one. The caller
   * holds engagementQueue, so no other read-then-set can interleave and postpone an earlier expiry. Inside alarm() the
   * firing alarm reads as unset, so the handler's rearm is not blocked by it. False, having written nothing, when the
   * instance is inert before the read or turns inert while it is pending; a throw (getAlarm or setAlarm) propagates.
   */
  private async lowerCleanupAlarmUnlocked(at: number): Promise<boolean> {
    if (this.engagementInert()) return false;
    const current = await this.ctx.storage.getAlarm();
    if (this.engagementInert()) return false;
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
    return true;
  }

  /** The engagement meter in memory, read from meta once per instance life; null until first needed. */
  private meterCache: { day: string; rows: number } | null = null;

  /** The meter of the current Zagreb day: the cached one, else meta's when it is today's, else a fresh zero. */
  private meterToday(): { day: string; rows: number } {
    const today = zagrebDayHour(new Date(this.clock())).day;
    if (this.meterCache === null) {
      const stored = this.ctx.storage.sql
        .exec<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, META_METER)
        .toArray()[0]?.value;
      let parsed: { day?: unknown; rows?: unknown } = {};
      try {
        parsed = stored === undefined ? {} : (JSON.parse(stored) as typeof parsed);
      } catch {
        parsed = {};
      }
      this.meterCache =
        typeof parsed.day === 'string' && typeof parsed.rows === 'number' && Number.isFinite(parsed.rows)
          ? { day: parsed.day, rows: parsed.rows }
          : { day: today, rows: 0 };
    }
    if (this.meterCache.day !== today) this.meterCache = { day: today, rows: 0 };
    return { ...this.meterCache };
  }

  /** Stores the meter, counting this write itself as one row; returns what the write really cost. */
  private persistMeter(day: string, rows: number): number {
    const cursor = this.ctx.storage.sql.exec(
      `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      META_METER,
      JSON.stringify({ day, rows: rows + 1 }),
    );
    cursor.toArray();
    return cursor.rowsWritten;
  }

  /** The latest Zagreb day on which the cap stopped counting, or null. */
  private pausedDay(): string | null {
    const value = this.ctx.storage.sql.exec<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, META_PAUSED).toArray()[0]?.value;
    return value !== undefined && isCivilDay(value) ? value : null;
  }

  /** Records today as paused, once a day; the row it costs goes on the meter (in memory: the day is over its cap). */
  private markPaused(): void {
    const meter = this.meterToday();
    if (this.pausedDay() === meter.day) return;
    const cursor = this.ctx.storage.sql.exec(
      `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      META_PAUSED,
      meter.day,
    );
    cursor.toArray();
    this.meterCache = { day: meter.day, rows: meter.rows + cursor.rowsWritten };
  }

  /** Runs a newest-first capped select and hands the rows back oldest first. */
  private newestFirstCapped(sql: string, bindings: unknown[]): MetricsDailyRow[] {
    return this.ctx.storage.sql.exec<MetricsDailyRow>(sql, ...bindings).toArray().reverse();
  }

  /** Deletes the cells older than RETENTION_DAYS, once per Zagreb day. */
  private prune(today: string): void {
    if (this.prunedDay === today) return;
    this.prunedDay = today;
    this.ctx.storage.sql.exec(`DELETE FROM metrics_hourly WHERE day < ?`, retentionCutoff(today));
    this.ctx.storage.sql.exec(`DELETE FROM batch_hours WHERE day < ?`, retentionCutoff(today));
  }
}
