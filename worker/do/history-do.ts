import { DurableObject } from 'cloudflare:workers';
import { recordMetric } from '../metrics';
import type { Env } from '../env';
import { HistoryArchive } from '../twin/history-archive';
import { type HistoryBatch } from '../twin/history-batch';
import { HistoryExporter, HistoryMaintenanceError } from '../twin/history-export';
import {
  ensureHistoryTodayCells, ensureHistoryTodayCoverage, HISTORY_TODAY_FLOOR_MONTH, HISTORY_TODAY_SINCE_KEY, preserveFirstPrunedVisit,
  readFirstHistoryVisit, readHistoryToday, readTodayThrough, type HistoryTodayQuery,
} from '../twin/history-today';
import type { TransitReportQuery } from '../../shared/statistika-v2';
import { zagrebDate } from '../../shared/motion/episode-learning';
import { DAY_MS, HOUR_MS } from '../../shared/motion/transit-history';

export class HistoryDO extends DurableObject<Env> {
  private readonly archive: HistoryArchive;
  private readonly exporter: HistoryExporter;
  private todayCellsReady = false;
  private todayCoverageReady = false;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.archive = new HistoryArchive(ctx.storage);
    this.exporter = new HistoryExporter(ctx.storage, this.archive, env.RECORDINGS);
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
  private get exportsPaused(): boolean { return this.env.OLD_HISTORY_EXPORTS_PAUSED === 'true'; }

  /** One bounded/resumable archival step. false also means pending: operator
   * callers use maintenanceExport, not this historical boolean interface. */
  async exportDay(day: string, nowMs = Date.now()): Promise<boolean> {
    if (this.exportsPaused) return false;
    const result = await this.exporter.step(day, nowMs, false);
    return result.state === 'complete' && result.created;
  }
  async maintenanceStatus(month: string) {
    try { return { ok: true as const, value: { ...await this.exporter.status(month, Date.now()), deploymentId: this.env.CF_VERSION_METADATA?.id ?? null } }; }
    catch (error) {
      if (error instanceof HistoryMaintenanceError) return { ok: false as const, error: error.code };
      throw error;
    }
  }
  async maintenanceExport(day: string) {
    if (this.exportsPaused) return { ok: false as const, error: 'history-export-paused' };
    try { return { ok: true as const, value: await this.exporter.step(day, Date.now()) }; }
    catch (error) {
      if (error instanceof HistoryMaintenanceError) return { ok: false as const, error: error.code };
      throw error;
    }
  }
  async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + HOUR_MS);
    try {
      if (this.archive.finalizeHours(Date.now(), 32) === 32) {
        await this.ctx.storage.setAlarm(Date.now() + 1000);
        return;
      }
      // Keep raw collection and hourly finalization, but do not enumerate,
      // roll up, archive or prune days on the retiring backend.
      if (this.exportsPaused) return;
      const days = this.ctx.storage.sql.exec<{day:string}>(`SELECT DISTINCT service_date AS day FROM history_cells
        WHERE service_date<? AND service_date NOT IN (SELECT day FROM history_exports WHERE state='complete') ORDER BY day LIMIT 2`,
        zagrebDate(Date.now() - 6 * HOUR_MS)).toArray();
      let failure: unknown;
      let pending = false;
      for (const {day} of days) {
        try {
          await this.exportDay(day);
          pending ||= this.ctx.storage.sql.exec<{state:string}>('SELECT state FROM history_exports WHERE day=?',day).toArray()[0]?.state !== 'complete';
        } catch (error) { failure ??= error; } // An unrelated date still gets its bounded step.
      }
      if (failure) throw failure;
      if (pending) await this.ctx.storage.setAlarm(Date.now() + 1000);
      const nowMs = Date.now();
      preserveFirstPrunedVisit(this.ctx.storage.sql, nowMs - 90 * DAY_MS);
      this.archive.prune(nowMs);
    } catch (error) {
      // Also observe finalizer/rollup failures, not just the R2 put path.
      recordMetric(this.env, 'twin_measurement', 'history-export', 'failed', this.ctx);
      throw error;
    }
  }
}
export function historyStub(env: Pick<Env, 'HISTORY_DO'>, month: string): DurableObjectStub<HistoryDO> {
  if (!env.HISTORY_DO) throw new Error('history: binding unavailable');
  return env.HISTORY_DO.get(env.HISTORY_DO.idFromName(`history:${month}`)) as DurableObjectStub<HistoryDO>;
}
