// MetricsDO: the aggregate-counter store. One named instance (METRICS_DO_NAME)
// for the whole deployment. Privacy is structural: a row is
// (day, hour, event, dim1, dim2) -> count in Europe/Zagreb; there is nowhere
// to put an identifier. Ported from psdlat worker/src/metrics-do.ts with the
// `hour` column the City dataset needs and the closed vocabulary from
// protocol.ts enforced at the write.
//
// The exported shape here (METRICS_DO_NAME, MetricsDailyRow, MetricsDO with
// record(event, dim1?, dim2?) / recordMany(entries) / query(sinceDay)) is
// pinned by rulings.md R-14/R-20/R-29/R-42 and already committed against by
// Area D's task D3 (worker/stats/export.ts, worker/stats/page.ts,
// worker/routes/stats.ts all import MetricsDailyRow and METRICS_DO_NAME from
// this module) — see worker/metrics.ts's header comment and task-B6b-report.md
// for the full reconciliation against the plan text originally handed to
// task B4.
import { DurableObject } from 'cloudflare:workers';
import { RecoveryMaintenance } from './recovery/access';
import type { Env } from './env';
import { isMetricEvent, zagrebDayHour } from './metrics';
import { isCivilDay } from './open/time';
import { PUBLIC_USAGE_EVENTS, foldPublic, type PublicCells } from './stats/public';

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
  rowKey,
  type MetricsCellTotal,
  type MetricsDailyRow,
  type MetricsDayTotal,
  type MetricsHourTotal,
  type MetricsRowKey,
  type MetricsRowPage,
  type MetricsSummary,
  type MetricsTotalRow,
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
} from './metrics-rows';

/** One entry of a batched write via {@link MetricsDO.recordMany}; same shape
 *  {@link MetricsDO.record}'s parameters take. */
export interface MetricsEntry {
  event: string;
  dim1?: string;
  dim2?: string;
  /** How many of this event the entry stands for; 1 when absent. A producer
   *  that counts many observations per tick (the twin's hindsight histogram)
   *  writes one entry per cell instead of one RPC per observation. */
  count?: number;
}

/** A single entry never adds more than this: a runaway producer must not
 *  turn one bad tick into a year of counts. */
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

/** The first Zagreb day still kept on `today`: RETENTION_DAYS back, calendar days. */
export function retentionCutoff(today: string): string {
  const t = Date.parse(`${today}T00:00:00Z`) - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  return new Date(t).toISOString().slice(0, 10);
}

/** The events a caller asks for, cleaned: only vocabulary words, each once. */
function eventList(events: readonly string[]): string[] {
  return [...new Set(events.filter((e) => isMetricEvent(e)))];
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

export class MetricsDO extends DurableObject<Env> {
  private readonly recovery: RecoveryMaintenance;
  /** The Zagreb day the retention sweep last ran on, in this instance's life. */
  private prunedDay = '';

  /** Read-only deployment/capability identity; does not touch counter rows. */
  runtimeIdentity(): { apiVersion: 1; deploymentId: string | null; statsPaging: boolean } {
    this.recovery.assertRuntimeActive();
    return { apiVersion: 1, deploymentId: this.env.CF_VERSION_METADATA?.id ?? null,
      statsPaging: typeof (this as unknown as { page?: unknown }).page === 'function' };
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.recovery = new RecoveryMaintenance(ctx, env, 'metrics');
    ctx.blockConcurrencyWhile(async () => {
      if (this.recovery.preserveImportedStorage) return;
      ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS metrics_hourly (
           day TEXT NOT NULL,
           hour INTEGER NOT NULL,
           event TEXT NOT NULL,
           dim1 TEXT NOT NULL DEFAULT '',
           dim2 TEXT NOT NULL DEFAULT '',
           count INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (day, hour, event, dim1, dim2)
         )`,
      );
    });
  }

  /**
   * Increment one counter cell for the current Zagreb day and hour. An event
   * outside the closed vocabulary is dropped, never thrown on: a bad write
   * must not become anyone's error path (recordMetric's whole contract, R-29,
   * depends on this method never rejecting for ordinary bad input). Delegates
   * to the same insert path as {@link recordMany} (R-42), as a single-entry batch.
   */
  async record(event: string, dim1 = '', dim2 = ''): Promise<void> {
    await this.recordMany([{ event, dim1, dim2 }]);
  }

  /**
   * Batched form of `record` (R-29/R-42's "batch method ... never
   * substituted"): every entry outside the closed vocabulary is dropped, the
   * rest upsert through the identical (day, hour, event, dim1, dim2) cell
   * `record` writes to. One Zagreb (day, hour) stamp covers the whole call —
   * the entries in a single batch are effectively simultaneous.
   */
  async recordMany(entries: readonly MetricsEntry[]): Promise<void> {
    this.recovery.assertRuntimeActive();
    const { day, hour } = zagrebDayHour(new Date());
    this.prune(day);
    for (const entry of entries) {
      if (!isMetricEvent(entry.event)) continue;
      const count = Math.max(1, Math.min(COUNT_MAX, Math.floor(entry.count ?? 1)));
      this.ctx.storage.sql.exec(
        `INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (day, hour, event, dim1, dim2) DO UPDATE SET count = count + excluded.count`,
        day,
        hour,
        entry.event,
        (entry.dim1 ?? '').slice(0, STRING_MAX_CHARS),
        (entry.dim2 ?? '').slice(0, STRING_MAX_CHARS),
        count,
      );
    }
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
   * The hourly rows of the named events only, on or after sinceDay, in the
   * same order and under the same cap as {@link query}, so it can undercount
   * a long window just the same. No report reads it any more: grad.csv and the
   * public report take {@link publicCells}, folded uncapped where the rows
   * live. Words outside the vocabulary are ignored; none left is an empty answer.
   */
  async queryEvents(sinceDay: string, events: readonly string[]): Promise<MetricsDailyRow[]> {
    if (!DAY_RE.test(sinceDay)) throw new Error('invalid-since-day');
    const wanted = eventList(events);
    if (wanted.length === 0) return [];
    return this.newestFirstCapped(
      `SELECT day, hour, event, dim1, dim2, count FROM metrics_hourly
        WHERE day >= ? AND event IN (${wanted.map(() => '?').join(', ')})
        ORDER BY day DESC, hour DESC, event DESC, dim1 DESC, dim2 DESC
        LIMIT ${QUERY_MAX_ROWS}`,
      [sinceDay, ...wanted],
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

  /**
   * The public report's person-events, folded here where the rows live
   * (worker/stats/public.ts foldPublic): every hourly row of the window is
   * read, with no cap, and only the folded cells cross the RPC, so a year of
   * busy screens can neither be cut short nor sent as megabytes of rows.
   */
  async publicCells(sinceDay: string): Promise<PublicCells> {
    if (!DAY_RE.test(sinceDay)) throw new Error('invalid-since-day');
    const wanted = eventList(PUBLIC_USAGE_EVENTS);
    const rows = this.ctx.storage.sql
      .exec<MetricsDailyRow>(
        `SELECT day, hour, event, dim1, dim2, count FROM metrics_hourly
          WHERE day >= ? AND event IN (${wanted.map(() => '?').join(', ')})`,
        sinceDay,
        ...wanted,
      )
      .toArray();
    return foldPublic(rows);
  }

  // Recovery imports are isolated; these never overwrite the live counter singleton.
  recoverySnapshotStart(id: string) { return this.recovery.start(id); }
  recoverySnapshotStatus(id: string) { return this.recovery.status(id); }
  recoverySnapshotStep(id: string) { return this.recovery.step(id); }
  recoveryImportStep(id: string, manifestHash: string) { return this.recovery.importStep(id, manifestHash); }
  recoveryImportStatus(id: string) { return this.recovery.importStatus(id); }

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

  /** Runs a newest-first capped select and hands the rows back oldest first. */
  private newestFirstCapped(sql: string, bindings: unknown[]): MetricsDailyRow[] {
    return this.ctx.storage.sql.exec<MetricsDailyRow>(sql, ...bindings).toArray().reverse();
  }

  /** Deletes the cells older than RETENTION_DAYS, once per Zagreb day. */
  private prune(today: string): void {
    if (this.prunedDay === today) return;
    this.prunedDay = today;
    this.ctx.storage.sql.exec(`DELETE FROM metrics_hourly WHERE day < ?`, retentionCutoff(today));
  }
}
