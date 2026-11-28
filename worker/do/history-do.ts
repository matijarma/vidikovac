import { createHash } from 'node:crypto';
import { DurableObject } from 'cloudflare:workers';
import { recordMetric } from '../metrics';
import type { Env } from '../env';
import { HistoryArchive } from '../twin/history-archive';
import { type HistoryBatch, zagrebMidnight } from '../twin/history-batch';
import {
  ensureHistoryTodayCells, ensureHistoryTodayCoverage, HISTORY_TODAY_FLOOR_MONTH, HISTORY_TODAY_SINCE_KEY, preserveFirstPrunedVisit,
  readFirstHistoryVisit, readHistoryToday, readTodayThrough, type HistoryTodayQuery,
} from '../twin/history-today';
import type { TransitReportQuery } from '../../shared/statistika-v2';
import { zagrebDate } from '../../shared/motion/episode-learning';
import { scheduleInstant } from '../city/schedules';
import { DAY_MS, HOUR_MS } from '../../shared/motion/transit-history';

export class HistoryDO extends DurableObject<Env> {
  private readonly archive: HistoryArchive;
  private todayCellsReady = false;
  private todayCoverageReady = false;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.archive = new HistoryArchive(ctx.storage);
  }
  async ingest(batch: HistoryBatch) {
    let result: { duplicate: boolean };
    try {
      result = this.archive.ingest(batch);
    } catch (error) {
      if (error instanceof Error && error.message === 'history: sealed day')
        return { duplicate: false, rejected: 'sealed-day' as const };
      throw error;
    }
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + HOUR_MS);
    return result;
  }
  read(query: TransitReportQuery) {
    return { ...this.archive.readCells(query), collected: this.archive.bounds() };
  }
  today(query: HistoryTodayQuery) {
    if (!this.todayCellsReady) {
      ensureHistoryTodayCells(this.ctx.storage.sql);
      this.todayCellsReady = true;
    }
    this.ensureTodayCoverage();
    return readHistoryToday(this.ctx.storage.sql, query);
  }
  todayThrough() {
    this.ensureTodayCoverage();
    return readTodayThrough(this.ctx.storage.sql).throughMs;
  }
  private ensureTodayCoverage() {
    if (this.todayCoverageReady) return;
    ensureHistoryTodayCoverage(this.ctx.storage.sql);
    this.todayCoverageReady = true;
  }
  todayFirstVisit() {
    return readFirstHistoryVisit(this.ctx.storage.sql);
  }
  /** The floor shard owns this cache so it survives civil-month rollover and visit retention. */
  async todayObservedSince(month: string): Promise<number | null> {
    const storage = this.ctx.storage;
    const cached = await storage.get<number>(HISTORY_TODAY_SINCE_KEY);
    if (cached !== undefined) return cached;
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
    const written = await storage.get<number>(HISTORY_TODAY_SINCE_KEY);
    if (written !== undefined) return written;
    await storage.put(HISTORY_TODAY_SINCE_KEY, first);
    return first;
  }
  /** Streaming private recovery export; sealing survives eviction or lost R2
   * acknowledgements. A conditional retry can never replace an existing day. */
  async exportDay(day: string, nowMs = Date.now()): Promise<boolean> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day >= zagrebDate(nowMs - 6 * HOUR_MS))
      throw new Error('history: day not closed');
    const bucket = this.env.RECORDINGS;
    if (!bucket) throw new Error('history: recordings unavailable');
    const sql = this.ctx.storage.sql;
    if (
      sql
        .exec(
          'SELECT scope FROM history_wait_jobs WHERE bucket>=? AND bucket<? LIMIT 1',
          zagrebMidnight(day),
          zagrebMidnight(day) + 25 * HOUR_MS,
        )
        .toArray().length
    )
      throw new Error('history: waiting hours pending');
    const previous = sql.exec<{ state: string }>('SELECT state FROM history_exports WHERE day=?', day).toArray()[0];
    if (previous?.state === 'complete') return false;
    this.archive.rollupDay(day);
    sql.exec("INSERT OR IGNORE INTO history_exports VALUES (?,'sealed')", day);
    const from = zagrebMidnight(day),
      next = new Date(Date.parse(day + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10),
      to = zagrebMidnight(next);
    const iterators = [
      {
        kind: 'cell',
        rows: sql
          .exec<{ body: string }>('SELECT body FROM history_cells WHERE service_date=? ORDER BY bucket,cell', day)
          [Symbol.iterator](),
      },
      {
        kind: 'visit',
        rows: sql
          .exec<{ body: string }>('SELECT body FROM history_visits WHERE at>=? AND at<? ORDER BY at,event', from, to)
          [Symbol.iterator](),
      },
      {
        kind: 'expected',
        rows: sql
          .exec<{ body: string }>('SELECT body FROM history_expected WHERE at>=? AND at<? ORDER BY at,id', from, to)
          [Symbol.iterator](),
      },
      {
        kind: 'coverage',
        rows: sql
          .exec<{
            body: string;
          }>(
            "SELECT json_object('routeId',route,'fromMs',start,'toMs',end,'fresh',fresh,'joined',joined,'sourceThroughMs',source) AS body FROM history_coverage WHERE start>=? AND start<? ORDER BY route,start",
            from,
            to,
          )
          [Symbol.iterator](),
      },
    ];
    let i = 0;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        while (i < iterators.length) {
          const item = iterators[i],
            row = item.rows.next();
          if (row.done) {
            i++;
            continue;
          }
          controller.enqueue(encoder.encode(`{"version":1,"kind":"${item.kind}","value":${row.value.body}}\n`));
          return;
        }
        controller.close();
      },
    }).pipeThrough(new CompressionStream('gzip'));
    const key = `private/history/${day}.jsonl.gz`;
    // R2 put requires a known stream length. Stage compressed chunks in the
    // shard (not isolate memory), then stream an exact-length conditional put.
    sql.exec('DELETE FROM history_export_chunks WHERE day=?', day);
    const digest = createHash('sha256');
    const reader = stream.getReader();
    let size = 0,
      part = 0;
    for (;;) {
      const row = await reader.read();
      if (row.done) break;
      size += row.value.byteLength;
      digest.update(row.value);
      sql.exec('INSERT INTO history_export_chunks VALUES (?,?,?)', day, part++, row.value);
    }
    const sha256 = digest.digest('hex');
    const prior = await bucket.head(key);
    if (prior) {
      if (prior.size !== size || prior.customMetadata?.sha256 !== sha256)
        throw new Error('history: conflicting immutable export');
      sql.exec('DELETE FROM history_export_chunks WHERE day=?', day);
      sql.exec("UPDATE history_exports SET state='complete' WHERE day=?", day);
      return false;
    }
    const fixed = new FixedLengthStream(size),
      writer = fixed.writable.getWriter();
    const pumping = (async () => {
      for (const row of sql.exec<{ body: ArrayBuffer }>(
        'SELECT body FROM history_export_chunks WHERE day=? ORDER BY part',
        day,
      ))
        await writer.write(new Uint8Array(row.body));
      await writer.close();
    })();
    const [result] = await Promise.all([
      bucket.put(key, fixed.readable, {
        onlyIf: { etagDoesNotMatch: '*' },
        customMetadata: { sha256, day, format: 'history-jsonl-v1' },
        httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
      }),
      pumping,
    ]);
    if (!result) {
      const existing = await bucket.head(key);
      if (existing?.size !== size || existing.customMetadata?.sha256 !== sha256)
        throw new Error('history: conflicting immutable export');
    }
    sql.exec('DELETE FROM history_export_chunks WHERE day=?', day);
    sql.exec("UPDATE history_exports SET state='complete' WHERE day=?", day);
    return result !== null;
  }
  async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + HOUR_MS);
    if (this.archive.finalizeHours(Date.now(), 32) === 32) {
      await this.ctx.storage.setAlarm(Date.now() + 1000);
      return;
    }
    const days = this.ctx.storage.sql
      .exec<{ day: string }>(
        `SELECT DISTINCT service_date AS day FROM history_cells
      WHERE service_date<? AND service_date NOT IN (SELECT day FROM history_exports WHERE state='complete') ORDER BY day LIMIT 2`,
        zagrebDate(Date.now() - 6 * HOUR_MS),
      )
      .toArray();
    try {
      for (const { day } of days) await this.exportDay(day);
    } catch (error) {
      recordMetric(this.env, 'twin_measurement', 'history-export', 'failed');
      throw error;
    }
    const nowMs = Date.now();
    preserveFirstPrunedVisit(this.ctx.storage.sql, nowMs - 90 * DAY_MS);
    this.archive.prune(nowMs);
  }
}
export function historyStub(env: Pick<Env, 'HISTORY_DO'>, month: string): DurableObjectStub<HistoryDO> {
  if (!env.HISTORY_DO) throw new Error('history: binding unavailable');
  return env.HISTORY_DO.get(env.HISTORY_DO.idFromName(`history:${month}`)) as DurableObjectStub<HistoryDO>;
}
