import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { DAILY_CEILING } from '../../shared/free-plan-budget';
import { DAY_MS, HOUR_MS } from '../../shared/motion/transit-history';
import type { Env } from '../../worker/env';
import { historyStub, type HistoryDO } from '../../worker/do/history-do';
import { HISTORY_DELIVERY_MS } from '../../worker/twin/history-delivery';
import { parseTransitQuery } from '../../worker/stats/transit-query';
import { readTransitHistory } from '../../worker/twin/history-reader';
import { syntheticDelivery } from '../twin/history-delivery-fixture';

const ENV = env as unknown as Env;
const ROW_LIMIT = 1_500_000;

// A whole service day through the month object, measured at SQLite's own cursor counters: 96 deliveries,
// the 15-minute alarms, the waits, the day's rollup and export, one public report, and the deletes the
// daily prune makes for one day in steady state (partitions after 14 days, rollups after 91).
it('a day of deliveries, alarms, one export and one report stays within the history ceiling', async () => {
  const day = Date.parse('2026-12-02T23:00:00Z'); // 2026-12-03, Zagreb
  const usage = await runInDurableObject(historyStub(ENV, '2026-12'), async (instance: HistoryDO, ctx) => {
    const totals = { written: 0, read: 0, alarms: 0, largestRow: 0 };
    const sql = ctx.storage.sql, exec = sql.exec.bind(sql);
    let open: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
    sql.exec = ((query: string, ...bindings: SqlStorageValue[]) => {
      for (const b of bindings) if (b instanceof ArrayBuffer) totals.largestRow = Math.max(totals.largestRow, b.byteLength);
      const cursor = exec(query, ...bindings);
      open.push(cursor);
      return cursor;
    }) as typeof sql.exec;
    const settle = () => {
      for (const c of open) {
        totals.written += c.rowsWritten;
        totals.read += c.rowsRead;
      }
      open = [];
    };
    /** One alarm: one setAlarm, then the work; a backlog asks for another turn a second later. */
    const alarm = async (nowMs: number, counted: boolean) => {
      if (counted) totals.alarms++;
      for (let turn = 0; turn < 50; turn++) {
        const { more } = await instance.tick(nowMs);
        settle();
        if (!more) return;
        totals.alarms++;
      }
      throw new Error('alarm work did not settle');
    };
    try {
      for (let i = 0; i < 96; i++) {
        const d = syntheticDelivery(day, i);
        expect(await instance.deliver(d)).toEqual({ accepted: true, duplicate: false });
        settle();
        await alarm(d.throughMs, true);
      }
      // The next morning's alarms finish the last waits, then roll up and export the day at 06:00 (their
      // setAlarm rows belong to the next day's 96).
      for (let t = day + DAY_MS + HISTORY_DELIVERY_MS; t <= day + DAY_MS + 7 * HOUR_MS; t += HISTORY_DELIVERY_MS) await alarm(t, false);
      expect(await ENV.RECORDINGS!.head('private/history/2026-12-03.jsonl.gz')).not.toBeNull();
      const now = day + DAY_MS + 7 * HOUR_MS;
      const report = await readTransitHistory(ENV, parseTransitQuery(new URL('https://h/api/statistika/v2'), new Date(now)).query, now);
      expect(report.rows.length).toBeGreaterThan(0);
      settle();
      // Steady state deletes one day of each table a day: run the prune as of the day it reaches this one.
      await instance.tick(day + 15 * DAY_MS);
      await instance.tick(day + 92 * DAY_MS);
      settle();
      return totals;
    } finally {
      sql.exec = exec;
    }
  });
  const rowsWritten = usage.written + usage.alarms;
  console.log(`[budget:history] rowsWritten=${rowsWritten} (sql ${usage.written} + setAlarm ${usage.alarms}) rowsRead=${usage.read}`
    + ` largestRow=${usage.largestRow} ceiling=${DAILY_CEILING.history.rowsWritten}`);
  // Per-class tests hold the class ceiling; HEADROOM applies to the sum of the ceilings (test/shared/free-plan-budget.test.ts).
  expect(rowsWritten).toBeLessThanOrEqual(DAILY_CEILING.history.rowsWritten);
  expect(usage.read).toBeLessThanOrEqual(DAILY_CEILING.history.rowsRead);
  expect(usage.largestRow).toBeLessThanOrEqual(ROW_LIMIT);
}, 600_000);
