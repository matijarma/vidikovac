import { env, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { metricsStub, recordMetric, zagrebDayHour } from '../../worker/metrics';
import { BATCH_MAX_ROWS, EXPORT_PAGE_ROWS, METRICS_DO_NAME, MetricsDO, QUERY_MAX_ROWS, RETENTION_DAYS, retentionCutoff, type MetricsBatchRow, type MetricsDailyRow, type MetricsRowKey } from '../../worker/metrics-do';
import { HourCounters } from '../../worker/twin/hour-counters';
import { summarizeRows } from '../../worker/metrics-rows';
import { waitForRows } from './metrics-helpers';

const testEnv = env as unknown as Env;

function stub(): DurableObjectStub<MetricsDO> {
  return metricsStub(testEnv);
}

async function rows(): Promise<MetricsDailyRow[]> {
  return stub().query('2020-01-01');
}

/** One batch row of the current Zagreb hour. */
function now(event: string, dim1 = '', dim2 = '', count = 1): MetricsBatchRow {
  const { day, hour } = zagrebDayHour(new Date());
  return { day, hour, event: event as MetricsBatchRow['event'], dim1, dim2, count };
}

function total(list: MetricsDailyRow[], event: string, dim1 = '', dim2 = ''): number {
  return list.filter((r) => r.event === event && r.dim1 === dim1 && r.dim2 === dim2).reduce((s, r) => s + r.count, 0);
}

describe('MetricsDO', () => {
  it('is addressed by the shared name and starts empty', async () => {
    const namespace = testEnv.METRICS_DO as DurableObjectNamespace<MetricsDO>;
    const s = namespace.get(namespace.idFromName(METRICS_DO_NAME));
    expect(await s.query('2020-01-01')).toEqual([]);
  });

  it('upserts (day, hour, event, dim1, dim2) at the Zagreb day and hour each row names', async () => {
    const s = stub();
    expect(await s.recordBatch([now('twin_acquisition', 'ok', 'warm'), now('twin_acquisition', 'error')])).toEqual({ stored: 2, dropped: 0, repeated: 0 });
    await s.recordBatch([now('twin_acquisition', 'ok', 'warm', 4)]);
    const list = await rows();
    expect(total(list, 'twin_acquisition', 'ok', 'warm')).toBe(5);
    expect(total(list, 'twin_acquisition', 'error')).toBe(1);
    const expected = zagrebDayHour(new Date());
    for (const row of list) {
      expect(row.day).toBe(expected.day);
      expect(row.hour).toBe(expected.hour);
    }
  });

  it("files the twin's finished hour where it happened, not in the hour it arrives (L5 HourCounters)", async () => {
    const s = stub();
    const yesterday = new Date(Date.now() - 86_400_000);
    const { day } = zagrebDayHour(yesterday);
    // 10:59:30 and then 11:00:05 Zagreb time yesterday (whatever the offset): the first tick of 11 sends hour 10.
    const at = (hh: number, mm: number, ss: number) => {
      for (const offset of [1, 2]) {
        const ms = Date.parse(`${day}T${String(hh - offset).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}Z`);
        if (zagrebDayHour(new Date(ms)).hour === hh) return ms;
      }
      throw new Error('no offset');
    };
    const counters = new HourCounters();
    await counters.flushIfHourChanged(at(10, 59, 30), async () => undefined);
    counters.add('twin_tick', 'ok', 'warm', 6);
    counters.add('twin_acquisition', 'http_success', '200', 6);
    const sent: unknown[] = [];
    await counters.flushIfHourChanged(at(11, 0, 5), async (batch) => {
      sent.push(batch);
      await s.recordBatch(batch);
    });
    expect(sent).toHaveLength(1);
    const filed = (await rows()).filter((r) => r.day === day);
    expect(filed.map((r) => [r.hour, r.event, r.count])).toEqual([
      [10, 'twin_acquisition', 6],
      [10, 'twin_tick', 6],
    ]);
  });

  it('counts a named source\'s hour once: a repeat after a lost answer adds nothing, an unnamed caller counts every time', async () => {
    const namespace = testEnv.METRICS_DO as DurableObjectNamespace<MetricsDO>;
    const s = namespace.get(namespace.idFromName('batch-repeats'));
    const yesterday = zagrebDayHour(new Date(Date.now() - 86_400_000)).day;
    const row = (hour: number, count: number): MetricsBatchRow => ({ day: yesterday, hour, event: 'twin_tick', dim1: 'ok', dim2: 'warm', count });
    expect(await s.recordBatch([row(10, 6)], 'twin')).toEqual({ stored: 1, dropped: 0, repeated: 0 });
    // The twin did not hear the answer: hour 10 again, with hour 11 that failed meanwhile.
    expect(await s.recordBatch([row(10, 6), row(11, 4)], 'twin')).toEqual({ stored: 1, dropped: 0, repeated: 1 });
    // Another source's hour 10 is its own.
    expect(await s.recordBatch([{ ...row(10, 2), event: 'source_fetch', dim1: 'zet-rt', dim2: 'ok' }], 'feed')).toEqual({ stored: 1, dropped: 0, repeated: 0 });
    // No source: counted every time (recordMetric's one-row batches).
    await s.recordBatch([row(12, 1)]);
    await s.recordBatch([row(12, 1)]);
    const list = (await s.query('2020-01-01')).filter((r) => r.event === 'twin_tick');
    expect(list.map((r) => [r.hour, r.count])).toEqual([[10, 6], [11, 4], [12, 2]]);
  });

  it('drops what is not a producer row instead of throwing, and clamps long dimensions', async () => {
    const namespace = testEnv.METRICS_DO as DurableObjectNamespace<MetricsDO>;
    const s = namespace.get(namespace.idFromName('batch-drops'));
    const today = zagrebDayHour(new Date());
    const tomorrow = zagrebDayHour(new Date(Date.now() + 2 * 86_400_000)).day;
    const result = await s.recordBatch([
      now('page_view'),
      now(''),
      now('session_start', 'kiosk'),
      now('hitno_view', 'page'),
      // Engagement is written by recordEngagement alone: no producer can add a page view.
      now('page_visible', 'statistika', 'public'),
      { ...now('twin_tick', 'ok'), day: tomorrow },
      { ...now('twin_tick', 'ok'), day: '2026-02-30' },
      { ...now('twin_tick', 'ok'), hour: 24 },
      { ...now('twin_tick', 'ok'), day: '2001-01-01' },
      { ...now('twin_tick', 'ok'), count: 0 },
      now('twin_tick', 'x'.repeat(200)),
    ]);
    expect(result).toEqual({ stored: 1, dropped: 10, repeated: 0 });
    const list = await s.query('2020-01-01');
    expect(list.filter((r) => r.event !== 'twin_tick')).toEqual([]);
    expect(list.map((r) => [r.day, r.hour, r.dim1])).toEqual([[today.day, today.hour, 'x'.repeat(64)]]);
    // A runaway batch stores BATCH_MAX_ROWS at most.
    const flood = Array.from({ length: BATCH_MAX_ROWS + 5 }, (_, i) => now('source_fetch', `m${i}`, 'ok'));
    expect(await s.recordBatch(flood)).toEqual({ stored: BATCH_MAX_ROWS, dropped: 5, repeated: 0 });
  });

  it('query validates the day shape and orders rows', async () => {
    const s = stub();
    // Asserted on the instance directly (not through the stub's RPC boundary): a
    // rejection from an RPC method is correctly delivered to the caller as a
    // rejected promise, but vitest-pool-workers *also* reports it to workerd's
    // top-level exception log (verified with a minimal throwing DO unrelated to
    // this one), which fails the run even though the rejection was properly
    // asserted. Calling the instance in-process sidesteps that RPC-layer
    // artifact while still exercising the exact validation logic `query` runs.
    await runInDurableObject(s, async (instance: MetricsDO) => {
      await expect(instance.query('yesterday')).rejects.toThrow(/invalid-since-day/);
    });
    await s.recordBatch([now('twin_plan', 'floor'), now('twin_order', 'hold')]);
    const list = await rows();
    const keys = list.map((r) => `${r.day}|${r.hour}|${r.event}|${r.dim1}|${r.dim2}`);
    expect(keys).toEqual([...keys].sort());
  });

  it('the schema has no identifier column', async () => {
    const s = stub();
    const columns = await runInDurableObject(s, (_instance: MetricsDO, state) =>
      state.storage.sql.exec<{ name: string }>(`PRAGMA table_info(metrics_hourly)`).toArray().map((c) => c.name),
    );
    expect(columns).toEqual(['day', 'hour', 'event', 'dim1', 'dim2', 'count']);
  });

  it('recordMetric is void and fire-and-forget: it never throws, and the write lands', async () => {
    expect(recordMetric(testEnv, 'static_watch', 'newer')).toBeUndefined();
    expect(recordMetric(testEnv, 'not_an_event' as never)).toBeUndefined();
    const list = await waitForRows(stub(), (list) => total(list, 'static_watch', 'newer') > 0);
    expect(total(list, 'static_watch', 'newer')).toBe(1);
    expect(list.filter((r) => r.event === 'not_an_event')).toHaveLength(0);
  });

  it('totals sums the named events over hours, per day or over the window', async () => {
    const s = stub();
    await runInDurableObject(s, (_instance: MetricsDO, state) => {
      for (const [day, hour, count] of [['2026-09-20', 1, 5], ['2026-09-20', 2, 7], ['2026-09-21', 3, 11]] as const) {
        state.storage.sql.exec(`INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES (?, ?, 'source_fetch', 'zet-rt', 'ok', ?)`, day, hour, count);
      }
    });
    expect(await s.totals('2026-09-20', ['source_fetch'], true)).toEqual([
      { day: '2026-09-20', event: 'source_fetch', dim1: 'zet-rt', dim2: 'ok', count: 12 },
      { day: '2026-09-21', event: 'source_fetch', dim1: 'zet-rt', dim2: 'ok', count: 11 },
    ]);
    expect(await s.totals('2026-09-21', ['source_fetch'], false)).toEqual([{ day: '', event: 'source_fetch', dim1: 'zet-rt', dim2: 'ok', count: 11 }]);
  });

  it('keeps the newest rows when a window runs past the cap', async () => {
    const s = stub();
    await runInDurableObject(s, async (instance: MetricsDO, state) => {
      state.storage.sql.exec(`INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES ('2026-01-01', 0, 'twin_tick', 'ok', '', 1)`);
      state.storage.sql.exec(`INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES ('2026-09-01', 0, 'twin_tick', 'ok', '', 1)`);
      // The same select the cap guards, at a cap of one: the newest day must win.
      const newest = (instance as unknown as { newestFirstCapped(sql: string, b: unknown[]): MetricsDailyRow[] }).newestFirstCapped(
        `SELECT day, hour, event, dim1, dim2, count FROM metrics_hourly WHERE day >= ? AND day <= '2026-09-01' ORDER BY day DESC, hour DESC, event DESC, dim1 DESC, dim2 DESC LIMIT 1`,
        ['2020-01-01'],
      );
      expect(newest.map((r) => r.day)).toEqual(['2026-09-01']);
    });
  });

  it('drops cells older than 24 months on the first write of a Zagreb day', async () => {
    const s = stub();
    const today = zagrebDayHour(new Date()).day;
    const old = retentionCutoff(today);
    const tooOld = new Date(Date.parse(`${old}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    await runInDurableObject(s, (instance: MetricsDO, state) => {
      (instance as unknown as { prunedDay: string }).prunedDay = '';
      for (const day of [tooOld, old]) {
        state.storage.sql.exec(`INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES (?, 0, 'twin_tick', 'ok', '', 1)`, day);
      }
    });
    await s.recordBatch([now('twin_tick', 'ok')]);
    const days = (await s.query('2000-01-01')).map((r) => r.day);
    expect(days).not.toContain(tooOld);
    expect(days).toContain(old);
    expect(RETENTION_DAYS).toBe(730);
    expect(retentionCutoff('2028-09-24')).toBe('2026-09-25');
  });

  it('usageCells folds the public openings per day and surface where they live, and names the paused day', async () => {
    const s = stub();
    await runInDurableObject(s, (_instance: MetricsDO, state) => {
      const put = (day: string, hour: number, event: string, dim1: string, dim2: string, count: number) =>
        state.storage.sql.exec(`INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES (?, ?, ?, ?, ?, ?)`, day, hour, event, dim1, dim2, count);
      put('2026-03-01', 10, 'page_visible', 'statistika', 'public', 13);
      put('2026-03-01', 11, 'page_visible', 'statistika', 'public', 9);
      put('2026-03-01', 11, 'page_engaged', 'statistika', 'public', 12);
      put('2026-03-01', 12, 'page_visible', 'about', 'public', 4);
      put('2026-03-01', 12, 'page_visible', 'dashboard', 'session-venue', 400);
      put('2026-03-01', 12, 'twin_tick', 'ok', 'warm', 360);
      state.storage.sql.exec(`INSERT INTO meta (key, value) VALUES ('engagementPausedDay', '2026-03-01')`);
    });
    const usage = await s.usageCells('2026-03-01');
    const march = usage.cells.filter((c) => c.day === '2026-03-01');
    expect(march).toEqual([
      { month: '2026-03', day: '2026-03-01', hour: '', event: 'page_engaged', dim1: 'statistika', dim2: '', count: 10 },
      { month: '2026-03', day: '2026-03-01', hour: '', event: 'page_visible', dim1: 'statistika', dim2: '', count: 20 },
    ]);
    expect(usage.pausedDay).toBe('2026-03-01');
  });

});

// More rows than QUERY_MAX_ROWS, in the real SQLite table, written in one
// statement by a recursive CTE: row i lies on day 2025-01-01 + floor(i / 240),
// hour floor(i / 10) % 24, dim1 'k' + (i % 10), so ten cells an hour and 240
// a day; its count is i % 97 + 1. The window is fixed in the past and only
// read (no write runs the retention sweep), so it never ages out.
const BIG_ROWS = 60_000;
const BIG_SINCE = '2025-01-01';
const BIG_UNTIL = '2025-09-07'; // day 249, the last of 60 000 / 240 = 250 days
const BIG_DAYS = 250;

function bigTotal(pred: (i: number) => boolean = () => true): number {
  let total = 0;
  for (let i = 0; i < BIG_ROWS; i++) if (pred(i)) total += (i % 97) + 1;
  return total;
}

/** Writes the big window; `event` is the SQL expression of row i's event. */
async function writeBigWindow(s: DurableObjectStub<MetricsDO>, event: string): Promise<void> {
  await runInDurableObject(s, (_instance: MetricsDO, state) => {
    state.storage.sql.exec(
      `INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count)
       WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM seq WHERE i < ${BIG_ROWS - 1})
       SELECT date('${BIG_SINCE}', '+' || (i / 240) || ' days'), (i / 10) % 24, ${event}, 'k' || (i % 10), 'trnje', (i % 97) + 1 FROM seq`,
    );
  });
}

describe('MetricsDO over more rows than the old cap', () => {
  beforeEach(async () => {
    // Workerd storage is isolated per file here; each large fixture needs its
    // own empty local counter table, independent of earlier tests in this file.
    await runInDurableObject(stub(), (_instance: MetricsDO, state) => {
      state.storage.sql.exec('DELETE FROM metrics_hourly');
    });
  });

  it('the capped query drops the oldest rows, which is why no report reads it', async () => {
    const s = stub();
    await writeBigWindow(s, `'source_fetch'`);
    const capped = await s.query(BIG_SINCE);
    expect(capped).toHaveLength(QUERY_MAX_ROWS);
    expect(capped.some((r) => r.day === BIG_SINCE)).toBe(false);
  });

  it('summary sums every stored row, the oldest day included, with coverage of the stored days', async () => {
    const s = stub();
    await writeBigWindow(s, `CASE WHEN i % 2 = 0 THEN 'session_start' ELSE 'source_fetch' END`);
    const summary = await s.summary(BIG_SINCE, BIG_UNTIL);
    const cellTotal = summary.cells.reduce((t, c) => t + c.count, 0);
    expect(cellTotal).toBe(bigTotal());
    expect(summary.daily.reduce((t, d) => t + d.count, 0)).toBe(bigTotal());
    expect(summary.hourly.reduce((t, h) => t + h.count, 0)).toBe(bigTotal());
    expect(summary.cells.filter((c) => c.event === 'session_start').reduce((t, c) => t + c.count, 0)).toBe(bigTotal((i) => i % 2 === 0));
    // Day 0 holds rows 0..239.
    const firstDay = summary.daily.filter((d) => d.day === BIG_SINCE).reduce((t, d) => t + d.count, 0);
    let expectedFirst = 0;
    for (let i = 0; i < 240; i++) expectedFirst += (i % 97) + 1;
    expect(firstDay).toBe(expectedFirst);
    expect(summary.coverage).toMatchObject({ firstDay: BIG_SINCE, lastDay: BIG_UNTIL, dayCount: BIG_DAYS, rowCount: BIG_ROWS });
    expect(summary.coverage.days).toHaveLength(BIG_DAYS);
    // A narrower window reads only its own days.
    const lastDay = await s.summary(BIG_UNTIL, BIG_UNTIL);
    expect(lastDay.coverage).toMatchObject({ firstDay: BIG_UNTIL, lastDay: BIG_UNTIL, dayCount: 1, rowCount: 240 });
  });

  it('page walks every row in ascending key order, and agrees with the summary', async () => {
    const s = stub();
    await writeBigWindow(s, `CASE WHEN i % 2 = 0 THEN 'session_start' ELSE 'source_fetch' END`);
    const all: MetricsDailyRow[] = [];
    let after: MetricsRowKey | null = null;
    let pages = 0;
    do {
      const page: Awaited<ReturnType<MetricsDO['page']>> = await s.page(BIG_SINCE, BIG_UNTIL, after, EXPORT_PAGE_ROWS);
      expect(page.rows.length).toBeLessThanOrEqual(EXPORT_PAGE_ROWS);
      all.push(...page.rows);
      after = page.next;
      pages += 1;
    } while (after !== null && pages < 100);
    expect(pages).toBe(BIG_ROWS / EXPORT_PAGE_ROWS);
    expect(all).toHaveLength(BIG_ROWS);
    expect(all[0]).toMatchObject({ day: BIG_SINCE, hour: 0, dim1: 'k0' });
    const keys = all.map((r) => `${r.day}|${String(r.hour).padStart(2, '0')}|${r.event}|${r.dim1}|${r.dim2}`);
    for (let i = 1; i < keys.length; i++) if (!(keys[i - 1] < keys[i])) throw new Error(`out of order at ${i}: ${keys[i - 1]} then ${keys[i]}`);
    expect(all.reduce((t, r) => t + r.count, 0)).toBe(bigTotal());
    expect(await s.summary(BIG_SINCE, BIG_UNTIL)).toEqual(summarizeRows(all, BIG_SINCE, BIG_UNTIL));
    // A page asked for more than the bound still answers at most the bound.
    expect((await s.page(BIG_SINCE, BIG_UNTIL, null, 1_000_000)).rows).toHaveLength(EXPORT_PAGE_ROWS);
  });

  it('summary and page refuse a bad window or a cursor from outside it', async () => {
    const s = stub();
    await runInDurableObject(s, async (instance: MetricsDO) => {
      await expect(instance.summary('2026-02-30', '2026-03-01')).rejects.toThrow(/invalid-since-day/);
      await expect(instance.summary('2026-03-02', '2026-03-01')).rejects.toThrow(/invalid-until-day/);
      await expect(instance.page('2026-03-01', 'tomorrow', null)).rejects.toThrow(/invalid-until-day/);
      const key = { day: '2026-02-28', hour: 0, event: 'twin_tick', dim1: '', dim2: '' };
      await expect(instance.page('2026-03-01', '2026-03-31', key)).rejects.toThrow(/invalid-cursor/);
      await expect(instance.page('2026-03-01', '2026-03-31', { ...key, day: '2026-03-02', hour: 24 })).rejects.toThrow(/invalid-cursor/);
      await expect(instance.page('2026-03-01', '2026-03-31', { ...key, day: '2026-03-02', dim1: 'x'.repeat(65) })).rejects.toThrow(/invalid-cursor/);
      await expect(instance.page('2026-03-01', '2026-03-31', { ...key, day: '2026-03-02', hour: 1.5 })).rejects.toThrow(/invalid-cursor/);
    });
  });

  it('an empty window is an empty summary and one empty last page', async () => {
    const s = stub();
    const summary = await s.summary('2024-12-01', '2024-12-31');
    expect(summary).toEqual({
      since: '2024-12-01',
      until: '2024-12-31',
      cells: [],
      daily: [],
      hourly: [],
      coverage: { firstDay: null, lastDay: null, days: [], dayCount: 0, rowCount: 0 },
    });
    expect(await s.page('2024-12-01', '2024-12-31', null)).toEqual({ rows: [], next: null });
  });
});
