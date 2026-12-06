// The twin within its free-plan budget (rework L5; shared/free-plan-budget.ts).
// The 30-minute fixture replays through a real TwinDO with every SQL
// statement's cursor counted (rowsWritten, rowsRead), every setAlarm, R2 put,
// counter batch and history delivery recorded against the tick that made it:
// - one setAlarm per tick;
// - no SQL row written on a tick that is neither an hour nor a 2-minute
//   boundary (nor the first tick of a life);
// - R2 puts only on 2-minute boundaries (recording batch plus checkpoint);
// - at most one counter batch an hour, one history delivery per 15 minutes;
// - the day extrapolated from what each kind of tick cost stays under the
//   twin's DAILY_CEILING, and that ceiling under HEADROOM of the Free limit.
//
// The ceiling itself is sized at the plan's arithmetic: 8,640 alarms a day
// are 8,640 rows written, and two R2 objects every 2 minutes are 1,440 class A
// operations (the ceiling of 1,500 leaves the transit runner's 4 runs a day 2
// checkpoint puts each), so the twin's rows written and class A sit near its
// ceiling by design, and HEADROOM applies to the Free limit (baselineShare in
// shared/free-plan-budget.ts sums every class against it).
//
// "Limit exhausted": SQL writes throw, then setAlarm throws too. The alarm
// still arms while it can, publishing continues from memory, the twin says it
// is failing and marks its vehicles stale instead of ageing them into an
// empty map, and the watchdog arms the alarm again once writes work.

import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DAILY_CEILING, FREE_LIMITS, HEADROOM } from '../../shared/free-plan-budget';
import type { TwinDO } from '../../worker/do/twin-do';
import type { Env } from '../../worker/env';
import { HISTORY_DELIVERY_MS } from '../../worker/twin/history-delivery';
import {
  TICK_MS, alarmBehaviour, clearSeams, clock, emptySinks, fixtureFrames, goldenTwin, installSeams, pinSalts, replaySpan, replayTicks,
} from '../twin/golden-harness';

const DAY_MS = 86_400_000;
const TICKS_PER_DAY = DAY_MS / TICK_MS;
const SLOT_MS = 120_000;
const HOUR_MS = 3_600_000;
const WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i;

interface Rows {
  written: number;
  read: number;
}

/** Wraps the object's SQL so every cursor's rows are added to `meter.current` once consumed. */
function meterSql(state: DurableObjectState, meter: { current: Rows; cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[]; fail: boolean }) {
  const sql = state.storage.sql;
  const exec = sql.exec.bind(sql);
  vi.spyOn(sql, 'exec').mockImplementation(((query: string, ...bindings: unknown[]) => {
    if (meter.fail && WRITE.test(query)) throw new Error('Exceeded allowed rows written in Durable Objects free tier.');
    const cursor = exec(query, ...(bindings as SqlStorageValue[]));
    meter.cursors.push(cursor);
    return cursor;
  }) as typeof sql.exec);
}

function settle(meter: { current: Rows; cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] }): Rows {
  for (const cursor of meter.cursors) {
    meter.current.written += cursor.rowsWritten;
    meter.current.read += cursor.rowsRead;
  }
  meter.cursors = [];
  const out = meter.current;
  meter.current = { written: 0, read: 0 };
  return out;
}

afterEach(() => clearSeams());

describe('the twin on the free plan', () => {
  it('costs one alarm a tick, writes SQL only on boundaries, and extrapolates under its daily ceiling', { timeout: 1_800_000 }, async () => {
    const frames = fixtureFrames('2026-09-21-1715-1744');
    const sinks = emptySinks();
    installSeams(frames, sinks);
    const meter = { current: { written: 0, read: 0 }, cursors: [] as SqlStorageCursor<Record<string, SqlStorageValue>>[], fail: false };
    const { stub, alarms } = await goldenTwin(sinks, (_instance, state) => {
      pinSalts(state);
      meterSql(state, meter);
    });
    await runInDurableObject(stub, () => settle(meter));
    const perTick: { atMs: number; rows: Rows; boundary: 'first' | 'hour' | 'slot' | null }[] = [];
    const ticks = await replayTicks(stub, frames, {
      afterTick: (_instance, _state, atMs) => {
        const previous = perTick.at(-1)?.atMs ?? null;
        const boundary = previous === null ? 'first'
          : Math.floor(atMs / HOUR_MS) !== Math.floor(previous / HOUR_MS) ? 'hour'
            : Math.floor(atMs / SLOT_MS) !== Math.floor(previous / SLOT_MS) ? 'slot' : null;
        perTick.push({ atMs, rows: settle(meter), boundary });
      },
    });
    // The hour's flush, measured once: this fixture never crosses an hour.
    const hourly = await runInDurableObject(stub, async (instance: TwinDO) => {
      await instance.flushForTest();
      return settle(meter);
    });

    // One setAlarm per tick.
    expect(alarms.set.length / ticks.length).toBeLessThanOrEqual(1.05);
    // Nothing written on an ordinary tick. (A first use of a forecast rollup
    // row in a life reads it once, so reads are extrapolated, not forbidden.)
    const ordinary = perTick.filter((t) => t.boundary === null);
    expect(ordinary.length).toBeGreaterThan(100);
    expect(ordinary.reduce((n, t) => n + t.rows.written, 0)).toBe(0);
    const ordinaryRead = ordinary.reduce((n, t) => n + t.rows.read, 0) / ordinary.length;
    // The meter works: the hour's flush writes the learned partitions and the forecast rollups.
    expect(hourly.written).toBeGreaterThan(0);

    // R2 puts only on 2-minute boundaries: one recording batch and one checkpoint each.
    const boundaryTicks = new Set(perTick.filter((t) => t.boundary === 'slot' || t.boundary === 'hour').map((t) => t.atMs));
    expect(sinks.puts.length).toBeGreaterThan(0);
    for (const put of sinks.puts) expect(boundaryTicks.has(put.atMs), `${put.key} at ${put.atMs}`).toBe(true);
    const putsPerBoundary = sinks.puts.length / boundaryTicks.size;
    expect(putsPerBoundary).toBeLessThanOrEqual(2);
    expect(sinks.puts.filter((p) => p.key.startsWith('zet-rt/v2/')).length).toBeGreaterThan(0);
    expect(sinks.puts.filter((p) => p.key === 'private/twin/checkpoint.json.gz').length).toBeGreaterThan(0);

    // Counters: at most one batch an hour (this half hour sends none until its end).
    const spanMs = ticks[ticks.length - 1].atMs - ticks[0].atMs;
    expect(sinks.metricBatches.length).toBeLessThanOrEqual(Math.ceil(spanMs / HOUR_MS) + 1);
    // History: one delivery per 15-minute window the replay closed.
    expect(sinks.deliveries.length).toBe(Math.floor(spanMs / HISTORY_DELIVERY_MS));

    // The day: alarms on every tick, each kind of tick at its measured cost.
    const first = perTick[0].rows;
    const slots = perTick.filter((t) => t.boundary === 'slot' || t.boundary === 'hour');
    const slotRows = (key: keyof Rows) => slots.reduce((n, t) => n + t.rows[key], 0) / Math.max(1, slots.length);
    const COLD_STARTS_PER_DAY = 4;
    const day = {
      rowsWritten: (alarms.set.length / ticks.length) * TICKS_PER_DAY + slotRows('written') * (DAY_MS / SLOT_MS) + hourly.written * 24 + first.written * COLD_STARTS_PER_DAY,
      rowsRead: ordinaryRead * TICKS_PER_DAY + slotRows('read') * (DAY_MS / SLOT_MS) + hourly.read * 24 + first.read * COLD_STARTS_PER_DAY,
      r2ClassA: putsPerBoundary * (DAY_MS / SLOT_MS),
    };
    for (const key of ['rowsWritten', 'rowsRead', 'r2ClassA'] as const) {
      expect(day[key], `${key} a day`).toBeLessThanOrEqual(DAILY_CEILING.twin[key]);
    }
    expect(DAILY_CEILING.twin.rowsWritten).toBeLessThanOrEqual(HEADROOM * FREE_LIMITS.rowsWritten);
    expect(DAILY_CEILING.twin.rowsRead).toBeLessThanOrEqual(HEADROOM * FREE_LIMITS.rowsRead);
    expect(DAILY_CEILING.twin.r2ClassA).toBeLessThanOrEqual(HEADROOM * FREE_LIMITS.r2ClassAPerMonth / 30);
    console.log('twin budget, a day:', JSON.stringify({ ...day, ticks: ticks.length, first, hourly, ordinaryRead, putsPerBoundary }));
  });

  it('when the free writes run out: arms while it can, publishes from memory marked stale, and re-arms when writes return', { timeout: 600_000 }, async () => {
    const frames = fixtureFrames('2026-09-21-1715-1744');
    const sinks = emptySinks();
    installSeams(frames, sinks);
    const meter = { current: { written: 0, read: 0 }, cursors: [] as SqlStorageCursor<Record<string, SqlStorageValue>>[], fail: false };
    const { stub, alarms } = await goldenTwin(sinks, (_instance, state) => {
      pinSalts(state);
      meterSql(state, meter);
    });
    const span = replaySpan(frames);
    const warm = span.fromMs + 20 * TICK_MS;
    await replayTicks(stub, frames, { fromMs: span.fromMs, throughMs: warm });

    // SQL writes throw: the hour's flush fails, the twin says so, and ticks go on.
    meter.fail = true;
    const health = await runInDurableObject(stub, async (instance: TwinDO) => {
      await instance.flushForTest();
      return instance.storageHealth();
    });
    expect(health).toMatchObject({ failing: true, reason: 'sql' });
    const armedBefore = alarms.set.length;
    const during = await replayTicks(stub, frames, { fromMs: warm + TICK_MS, throughMs: warm + 6 * TICK_MS });
    expect(alarms.set.length - armedBefore).toBe(during.length);
    const live = await runInDurableObject(stub, (instance: TwinDO) => (instance as unknown as { payload: { items: { id: string }[]; sources: { zet: { status: string } } } }).payload);
    expect(live.items.filter((i) => i.id.startsWith('vehicle:')).length).toBeGreaterThan(20);
    expect(live.sources.zet.status).toBe('stale');

    // setAlarm throws too: the tick in hand still publishes; no alarm is armed.
    alarmBehaviour.fail = true;
    const last = warm + 7 * TICK_MS;
    await replayTicks(stub, frames, { fromMs: last, throughMs: last });
    expect(alarms.armed).toBeNull();
    expect(await runInDurableObject(stub, (instance: TwinDO) => instance.storageHealth().reason)).toBe('alarm');
    // Five minutes with no alarm: viewers still get the last vehicles, marked stale, never an empty map.
    clock.ms = last + 5 * 60_000;
    const held = await stub.publish();
    expect(held.items.filter((i) => i.id.startsWith('vehicle:')).length).toBeGreaterThan(20);
    expect(held.sources?.zet?.status).toBe('stale');
    // The watchdog cannot arm yet, and does not throw.
    await stub.ensureRunning();
    expect(alarms.armed).toBeNull();

    // After 00:00 UTC writes work again: the watchdog arms the alarm, the next tick is live.
    alarmBehaviour.fail = false;
    meter.fail = false;
    clock.ms = last + 6 * 60_000;
    await stub.ensureRunning();
    expect(alarms.armed).not.toBeNull();
    expect(await runInDurableObject(stub, (instance: TwinDO) => instance.storageHealth().failing)).toBe(false);
    const resumed = Math.ceil(clock.ms / TICK_MS) * TICK_MS + 2_000;
    await replayTicks(stub, frames, { fromMs: resumed, throughMs: resumed });
    const after = await runInDurableObject(stub, (instance: TwinDO) => (instance as unknown as { payload: { sources: { zet: { status: string } } } }).payload);
    expect(after.sources.zet.status).toBe('live');
  });

  it('at ZET_POLL_INTERVAL_MS=15000 (the S1/S2 valve): one alarm and one fetch per 15 s on the grid, 5,760 alarms a day', { timeout: 1_200_000 }, async () => {
    const INTERVAL = 15_000;
    const frames = fixtureFrames('2026-09-21-1715-1744');
    const sinks = emptySinks();
    const upstream = installSeams(frames, sinks);
    const { stub, alarms } = await goldenTwin(sinks, (instance, state) => {
      pinSalts(state);
      const twin = instance as unknown as { env: Env };
      twin.env = { ...twin.env, ZET_POLL_INTERVAL_MS: String(INTERVAL) };
    });
    const span = replaySpan(frames);
    // The harness's phase: the replay's own tick grid (golden-harness installSeams), under 10 000.
    const phase = span.fromMs % TICK_MS;
    const onGrid = (t: number) => ((t - phase) % INTERVAL + INTERVAL) % INTERVAL === 0;

    // The first alarm of a life, then every alarm where the twin itself armed it.
    const fired: number[] = [];
    const validUntil: number[] = [];
    clock.ms = span.fromMs;
    while (clock.ms <= span.throughMs) {
      alarms.armed = null;
      validUntil.push(await runInDurableObject(stub, async (instance: TwinDO) => {
        await instance.alarm();
        return Date.parse((instance as unknown as { payload: { validUntil: string } }).payload.validUntil);
      }));
      fired.push(clock.ms);
      expect(alarms.armed, `armed after ${clock.ms}`).not.toBeNull();
      clock.ms = alarms.armed!;
    }

    // Exactly one setAlarm per alarm, each on the 15 s grid, 15 s apart.
    expect(fired.length).toBeGreaterThan(100);
    expect(alarms.set.length).toBe(fired.length);
    expect(alarms.set.every((a) => onGrid(a.alarmMs))).toBe(true);
    for (let i = 1; i < alarms.set.length; i += 1) expect(alarms.set[i].alarmMs - alarms.set[i - 1].alarmMs).toBe(INTERVAL);
    // Every alarm fetched once, and the payload is valid until the next one.
    expect(upstream.calls()).toBe(fired.length);
    for (let i = 0; i < fired.length - 1; i += 1) expect(validUntil[i]).toBe(fired[i + 1]);
    // The twin kept publishing vehicles at the slower cadence.
    const live = await runInDurableObject(stub, (instance: TwinDO) => (instance as unknown as { payload: { items: { id: string }[]; sources: { zet: { status: string } } } }).payload);
    expect(live.items.filter((i) => i.id.startsWith('vehicle:')).length).toBeGreaterThan(20);
    expect(live.sources.zet.status).toBe('live');

    // The day, extrapolated from the alarms per second of the span: 8,640 at 10 s becomes 5,760.
    const spanMs = fired[fired.length - 1] - fired[1];
    const perDay = ((alarms.set.length - 2) * DAY_MS) / spanMs;
    expect(perDay).toBe(5_760);
    console.log('twin at 15 s, a day:', JSON.stringify({ alarms: perDay, fired: fired.length }));
  });
});
