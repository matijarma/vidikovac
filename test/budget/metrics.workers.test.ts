// MetricsDO within its free-plan budget (rework L9; shared/free-plan-budget.ts).
//
// A day with nobody watching is 24 hourly counter batches from the twin (named,
// so each hour also writes its one dedupe row) and 24 single-row timetable checks: its SQL rows (every cursor's rowsWritten and
// rowsRead, counted) and its Durable Object requests stay under the metrics
// class's DAILY_CEILING times HEADROOM.
//
// Page engagement is viewer traffic, not baseline: it is counted against its
// own cap instead. MetricsDO meters the SQL rows every engagement write costs
// (the nonce row, the counter cells, the meter itself) per Zagreb day; once a
// day's meter reaches ENGAGEMENT_DAY_ROWS_CAP the next event answers `paused`
// (the route's 204), writes nothing, and the day is kept in
// meta.engagementPausedDay. A capped day plus every class's baseline stays
// under the Free limit on rows written, so engagement can never exhaust it.

import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { DAILY_CEILING, FREE_LIMITS, HEADROOM } from '../../shared/free-plan-budget';
import { ENGAGEMENT_DAY_ROWS_CAP, ENGAGEMENT_VISIBLE_MS, type EngagementSurface } from '../../shared/engagement';
import { issueEngagementClaims, signEngagementToken } from '../../worker/engagement';
import type { Env } from '../../worker/env';
import { zagrebDayHour } from '../../worker/metrics';
import type { MetricsBatchRow, MetricsDO } from '../../worker/metrics-do';

const testEnv = env as unknown as Env;
const HOUR_MS = 3_600_000;
// Years ahead of the real clock, so no alarm armed here fires on its own mid-test.
const T0 = Date.parse('2030-03-04T00:30:00Z');

interface Rows {
  written: number;
  read: number;
}
type Cursor = SqlStorageCursor<Record<string, SqlStorageValue>>;

let seq = 0;
function fresh(): DurableObjectStub<MetricsDO> {
  const namespace = testEnv.METRICS_DO as DurableObjectNamespace<MetricsDO>;
  return namespace.get(namespace.idFromName(`budget-metrics-${++seq}`));
}

/** Wraps the object's SQL so every cursor is kept; settle() adds up what they cost. */
async function meter(stub: DurableObjectStub<MetricsDO>, cursors: Cursor[]): Promise<void> {
  await runInDurableObject(stub, (_i: MetricsDO, state) => {
    const sql = state.storage.sql;
    const exec = sql.exec.bind(sql);
    vi.spyOn(sql, 'exec').mockImplementation(((query: string, ...bindings: unknown[]) => {
      const cursor = exec(query, ...(bindings as SqlStorageValue[]));
      cursors.push(cursor);
      return cursor;
    }) as typeof sql.exec);
  });
}

function settle(cursors: Cursor[]): Rows {
  const out = { written: 0, read: 0 };
  for (const cursor of cursors.splice(0)) {
    // A cursor counts its rows once consumed; toArray() on a write is a no-op.
    cursor.toArray();
    out.written += cursor.rowsWritten;
    out.read += cursor.rowsRead;
  }
  return out;
}

async function pinClock(stub: DurableObjectStub<MetricsDO>, ms: number): Promise<void> {
  await runInDurableObject(stub, (instance: MetricsDO) => {
    instance.clock = () => ms;
  });
}

/** One hour of the twin's counters as L5's HourCounters sends them: every cell the engine writes in a busy hour. */
function twinHour(day: string, hour: number): MetricsBatchRow[] {
  const rows: MetricsBatchRow[] = [];
  const add = (event: MetricsBatchRow['event'], dim1: string, dim2: string, count: number) => rows.push({ day, hour, event, dim1, dim2, count });
  for (const outcome of ['ok', 'unchanged', 'error', 'stale_index', 'deferred']) add('twin_tick', outcome, 'warm', 60);
  add('twin_tick', 'ok', 'cold', 1);
  for (const [outcome, status] of [['http_success', '200'], ['not_modified', '304'], ['timeout', 'none'], ['http_error', '503']]) add('twin_acquisition', outcome!, status!, 90);
  for (const outcome of ['accepted', 'unchanged', 'regressed', 'rejected']) add('twin_processing', outcome, '', 90);
  for (const horizon of ['10s', '30s', '60s']) {
    for (const bucket of ['lt25', 'lt50', 'lt100', 'lt200', 'ge200']) add('twin_hindsight', horizon, bucket, 400);
    for (const sign of ['ahead_ge50', 'within50', 'behind_ge50']) add('twin_hindsight_sign', horizon, sign, 400);
  }
  for (const what of ['established', 'dropped', 'hold', 'push', 'concession', 'swap']) for (const kind of ['tram', 'bus']) add('twin_order', what, kind, 30);
  for (const what of ['floor', 'junction_wait', 'stand_fix', 'eta_bound_skipped']) for (const kind of ['tram', 'bus']) add('twin_plan', what, kind, 30);
  add('twin_measurement', 'history', 'failed', 1);
  return rows;
}

describe('MetricsDO on the free plan', () => {
  it('a day with nobody watching: 24 hourly batches and 24 timetable checks stay under the ceiling times HEADROOM', async () => {
    const stub = fresh();
    const cursors: Cursor[] = [];
    await pinClock(stub, T0 + 24 * HOUR_MS);
    await meter(stub, cursors);
    let requests = 0;
    for (let h = 0; h < 24; h++) {
      const { day, hour } = zagrebDayHour(new Date(T0 + h * HOUR_MS));
      await stub.recordBatch(twinHour(day, hour), 'twin');
      await stub.recordBatch([{ day, hour, event: 'static_watch', dim1: 'current', dim2: '', count: 1 }]);
      requests += 2;
    }
    const day = await runInDurableObject(stub, () => settle(cursors));
    console.log('metrics budget, a day with nobody watching:', JSON.stringify({ ...day, requests }));
    const ceiling = DAILY_CEILING.metrics;
    expect(day.written).toBeGreaterThan(0);
    expect(day.written).toBeLessThanOrEqual(ceiling.rowsWritten * HEADROOM);
    expect(day.read).toBeLessThanOrEqual(ceiling.rowsRead * HEADROOM);
    expect(requests).toBeLessThanOrEqual(ceiling.doRequests * HEADROOM);
  });

  it('1,000 engagement events are counted against the engagement cap, which a capped day cannot overrun', async () => {
    const stub = fresh();
    const cursors: Cursor[] = [];
    await pinClock(stub, T0 + ENGAGEMENT_VISIBLE_MS + 1_000);
    await meter(stub, cursors);
    const surfaces: EngagementSurface[] = ['dashboard', 'statistika', 'about', 'snimka'];
    for (let i = 0; i < 500; i++) {
      const claims = issueEngagementClaims(surfaces[i % surfaces.length]!, 'public', T0);
      const token = await signEngagementToken(testEnv, claims);
      expect(await stub.recordEngagement(token, 'visible')).toBe('recorded');
      expect(await stub.recordEngagement(token, 'engaged')).toBe('recorded');
    }
    const used = await runInDurableObject(stub, () => settle(cursors));
    const meterDay = await stub.engagementMeter();
    console.log('metrics budget, 1,000 engagement events:', JSON.stringify({ ...used, meter: meterDay }));
    // The meter is the rows those writes really cost, and that is what the cap is counted in.
    expect(meterDay).toEqual({ day: zagrebDayHour(new Date(T0)).day, rows: used.written, pausedDay: null });
    expect(used.written).toBeLessThan(ENGAGEMENT_DAY_ROWS_CAP);
    // Worst case: a capped engagement day on top of every class's baseline is still inside the Free limit.
    const baseline = Object.values(DAILY_CEILING).reduce((sum, c) => sum + c.rowsWritten, 0);
    expect(baseline + ENGAGEMENT_DAY_ROWS_CAP).toBeLessThanOrEqual(FREE_LIMITS.rowsWritten * HEADROOM);
  }, 90_000); // 1,000 sequential DO calls: about 6 s alone, past 30 s on a busy host (G-INT-W2)

  it('past the cap an event answers paused, writes nothing, and the day is kept as paused', async () => {
    const stub = fresh();
    const now = T0 + ENGAGEMENT_VISIBLE_MS + 1_000;
    const today = zagrebDayHour(new Date(now)).day;
    await pinClock(stub, now);
    // The day's meter one row short of the cap, as 20,000 rows of earlier events would have left it.
    // Written before the object's first engagement call, which reads the meter from meta.
    await runInDurableObject(stub, (_i: MetricsDO, state) => {
      state.storage.sql.exec(
        `INSERT INTO meta (key, value) VALUES ('engagementMeter', ?)`,
        JSON.stringify({ day: today, rows: ENGAGEMENT_DAY_ROWS_CAP - 1 }),
      );
    });
    const first = await signEngagementToken(testEnv, issueEngagementClaims('statistika', 'public', T0));
    // The last event that still fits the cap is counted whole; the meter then stands at or past the cap.
    expect(await stub.recordEngagement(first, 'visible')).toBe('recorded');
    expect((await stub.engagementMeter()).rows).toBeGreaterThanOrEqual(ENGAGEMENT_DAY_ROWS_CAP);

    const before = await runInDurableObject(stub, (_i: MetricsDO, state) => ({
      counters: state.storage.sql.exec<{ n: number }>('SELECT COALESCE(SUM(count), 0) AS n FROM metrics_hourly').one().n,
      nonces: state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM engagement_nonces').one().n,
    }));
    const cursors: Cursor[] = [];
    await meter(stub, cursors);
    const next = await signEngagementToken(testEnv, issueEngagementClaims('dashboard', 'public', T0));
    expect(await stub.recordEngagement(next, 'visible')).toBe('paused');
    expect(await stub.recordEngagement(first, 'engaged')).toBe('paused');
    const spent = await runInDurableObject(stub, () => settle(cursors));
    const after = await runInDurableObject(stub, (_i: MetricsDO, state) => ({
      counters: state.storage.sql.exec<{ n: number }>('SELECT COALESCE(SUM(count), 0) AS n FROM metrics_hourly').one().n,
      nonces: state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM engagement_nonces').one().n,
    }));
    expect(after).toEqual(before);
    // The first refusal of the day records the paused day once; every later one writes nothing at all.
    expect(spent.written).toBeLessThanOrEqual(1);
    expect((await stub.engagementMeter()).pausedDay).toBe(today);

    // The next Zagreb day counts again from zero.
    const tomorrow = now + 24 * HOUR_MS;
    await pinClock(stub, tomorrow);
    const nextDayToken = await signEngagementToken(testEnv, issueEngagementClaims('about', 'public', tomorrow - ENGAGEMENT_VISIBLE_MS - 1_000));
    expect(await stub.recordEngagement(nextDayToken, 'visible')).toBe('recorded');
    const meterTomorrow = await stub.engagementMeter();
    expect(meterTomorrow.day).toBe(zagrebDayHour(new Date(tomorrow)).day);
    expect(meterTomorrow.rows).toBeLessThan(10);
    expect(meterTomorrow.pausedDay).toBe(today);
  });
});
