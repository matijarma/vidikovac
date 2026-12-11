import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { DAILY_CEILING } from '../../shared/free-plan-budget';
import { DAY_MS, HOUR_MS } from '../../shared/motion/transit-history';
import type { Env } from '../../worker/env';
import { historyStub, type HistoryDO } from '../../worker/do/history-do';
import { parseTransitQuery } from '../../worker/stats/transit-query';
import { readTransitHistory } from '../../worker/twin/history-reader';
import { syntheticDelivery } from '../twin/history-delivery-fixture';

const ENV = env as unknown as Env;
const ROW_LIMIT = 1_500_000;
/** The design point (real day 2026-12-03: 973 rows), well inside the class ceiling of 13,000. */
const ROWS_WRITTEN_BOUND = 2_500;

// A whole service day through the month object's real deliver() and alarm(), on its own clock, measured at
// SQLite's cursor counters: 96 deliveries, an alarm after each, the next morning's alarms (the last waits,
// the day's rollup and export, the default report), one public report, and the deletes the daily prune makes
// for one day in steady state (partitions after 14 days, rollups after 91). The day is in 2027, so the alarms
// it sets never fire for real while the test runs.
it('a day of deliveries, alarms, one export and one report stays within the history budget', async () => {
  const day = Date.parse('2027-03-02T23:00:00Z'); // 2027-03-03, Zagreb
  const usage = await runInDurableObject(historyStub(ENV, '2027-03'), async (instance: HistoryDO, ctx) => {
    const totals = { written: 0, read: 0, alarms: 0, largestRow: 0 };
    let clock = day;
    (instance as unknown as { now: () => number }).now = () => clock;
    const sql = ctx.storage.sql, exec = sql.exec.bind(sql), setAlarm = ctx.storage.setAlarm.bind(ctx.storage);
    const open: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
    sql.exec = ((query: string, ...bindings: SqlStorageValue[]) => {
      for (const b of bindings) if (b instanceof ArrayBuffer) totals.largestRow = Math.max(totals.largestRow, b.byteLength);
      const cursor = exec(query, ...bindings);
      open.push(cursor);
      return cursor;
    }) as typeof sql.exec;
    ctx.storage.setAlarm = ((...args: Parameters<typeof setAlarm>) => {
      totals.alarms++;
      return setAlarm(...args);
    }) as typeof ctx.storage.setAlarm;
    const settle = () => {
      for (const c of open.splice(0)) {
        totals.written += c.rowsWritten;
        totals.read += c.rowsRead;
      }
    };
    /** The runtime's alarm at `at`, fired again at once while it asks for another turn (+1 s). */
    const alarm = async (at: number) => {
      clock = at;
      for (let turn = 0; turn < 50; turn++) {
        await instance.alarm();
        settle();
        const next = await ctx.storage.getAlarm();
        if (next === null || next > clock + 1000) return;
        clock = next;
      }
      throw new Error('alarm work did not settle');
    };
    try {
      for (let i = 0; i < 96; i++) {
        const d = syntheticDelivery(day, i);
        clock = d.throughMs + 30_000;
        expect(await instance.deliver(d)).toEqual({ accepted: true, duplicate: false });
        settle();
        await alarm(d.throughMs + 60_000);
      }
      for (let t = day + DAY_MS + 60_000; t <= day + DAY_MS + 8 * HOUR_MS; t += HOUR_MS / 4) await alarm(t);
      expect(await ENV.RECORDINGS!.head('private/history/2027-03-03.jsonl.gz')).not.toBeNull();
      const now = day + DAY_MS + 8 * HOUR_MS;
      // Completed days must not rescan the already archived payload, even if
      // invoked repeatedly after an alarm retry.
      const afterExport = totals.read;
      for (let retry = 0; retry < 3; retry++) expect(await instance.exportDay('2027-03-03', now)).toBe(false);
      settle();
      expect(totals.read - afterExport, 'closed-day retry reads').toBeLessThanOrEqual(9);
      const report = await readTransitHistory(ENV, parseTransitQuery(new URL('https://h/api/statistika/v2'), new Date(now)).query, now);
      expect(report.rows.length).toBeGreaterThan(0);
      settle();
      // Steady state deletes one day of each table a day: run the daily alarm as of the day it reaches this one.
      await alarm(day + 15 * DAY_MS + HOUR_MS);
      await alarm(day + 92 * DAY_MS + HOUR_MS);
      settle();
      await ctx.storage.deleteAlarm();
      return totals;
    } finally {
      sql.exec = exec;
      ctx.storage.setAlarm = setAlarm;
    }
  });
  const rowsWritten = usage.written + usage.alarms;
  expect(rowsWritten, `rows written (sql ${usage.written} + setAlarm ${usage.alarms})`).toBeLessThanOrEqual(ROWS_WRITTEN_BOUND);
  // Per-class tests hold the class ceiling; HEADROOM applies to the sum of the ceilings (test/shared/free-plan-budget.test.ts).
  expect(rowsWritten).toBeLessThanOrEqual(DAILY_CEILING.history.rowsWritten);
  expect(usage.read, 'rows read').toBeLessThanOrEqual(DAILY_CEILING.history.rowsRead);
  expect(usage.largestRow, 'largest row').toBeLessThanOrEqual(ROW_LIMIT);
}, 600_000);
