import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { HOUR_MS } from '../../shared/motion/transit-history';
import type { Env } from '../../worker/env';
import type { HistoryDO } from '../../worker/do/history-do';
import { parseTransitQuery } from '../../worker/stats/transit-query';
import { readTransitHistory } from '../../worker/twin/history-reader';
import { HISTORY_DELIVERY_MS } from '../../worker/twin/history-delivery';
import type { HistoryCoverage } from '../../worker/twin/history-batch';
import { delivery } from './history-delivery-fixture';
import { HistoryStore } from '../../worker/twin/history-archive';
import { crossingWait, expected, selection, stopDwell, visit } from './history-today-fixture';

const ENV = env as unknown as Env;
const isolated = () => ENV.HISTORY_DO!.get(ENV.HISTORY_DO!.newUniqueId()) as DurableObjectStub<HistoryDO>;
const at = Date.parse('2026-11-24T07:00:00Z');
const full = () => delivery(1, at, {
  cells: [stopDwell(at, 10, 20), crossingWait(at, 'x', 'east', 4)],
  visits: [{ ...visit(at, 'a'), expectedKey: 'k' }],
  expected: [{ ...expected(at), key: 'k' }],
  coverage: [{ routeId: '17', fromMs: at, toMs: at + 60_000, fresh: true, joined: true, sourceThroughMs: at + 50_000 }],
});

/** Rows written, setAlarm calls and the result of one call on the object itself. */
async function measured<T>(stub: DurableObjectStub<HistoryDO>, call: (instance: HistoryDO) => Promise<T>) {
  return runInDurableObject(stub, async (instance: HistoryDO, ctx) => {
    const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
    const exec = ctx.storage.sql.exec.bind(ctx.storage.sql);
    const setAlarm = ctx.storage.setAlarm.bind(ctx.storage);
    let alarms = 0;
    ctx.storage.sql.exec = ((query: string, ...bindings: SqlStorageValue[]) => {
      const cursor = exec(query, ...bindings);
      cursors.push(cursor);
      return cursor;
    }) as typeof ctx.storage.sql.exec;
    ctx.storage.setAlarm = ((...args: Parameters<typeof setAlarm>) => {
      alarms++;
      return setAlarm(...args);
    }) as typeof ctx.storage.setAlarm;
    try {
      const result = await call(instance);
      return { result, written: cursors.reduce((n, c) => n + c.rowsWritten, 0), alarms };
    } finally {
      ctx.storage.sql.exec = exec;
      ctx.storage.setAlarm = setAlarm;
    }
  });
}

describe('HistoryDO.deliver', () => {
  it('accepts a delivery once and answers a duplicate (source, sequence) without writing anything', async () => {
    const h = isolated();
    const first = await measured(h, (i) => i.deliver(full()));
    expect(first.result).toEqual({ accepted: true, duplicate: false });
    // A cell hour, a visit slot, an expectation hour, the state and the receipt; the alarm once.
    expect(first.written).toBeLessThanOrEqual(6);
    expect(first.alarms).toBe(1);
    const again = await measured(h, (i) => i.deliver(full()));
    expect(again).toEqual({ result: { accepted: false, duplicate: true }, written: 0, alarms: 0 });
    // A different body under a used pair is a producer fault: answered as a duplicate, never applied.
    const conflicting = await measured(h, (i) => i.deliver({ ...full(), cells: [] }));
    expect(conflicting).toEqual({ result: { accepted: false, duplicate: true }, written: 0, alarms: 0 });
    const next = await measured(h, (i) => i.deliver(delivery(2, at + HISTORY_DELIVERY_MS, { cells: [stopDwell(at, 30, 40)] })));
    expect(next.result).toEqual({ accepted: true, duplicate: false });
    expect(next.alarms).toBe(0);
    const { cells } = await h.read({ fromMs: at, toMs: at + HOUR_MS, windows: [{ fromMs: at, toMs: at + HOUR_MS }], resolution: 'hour' });
    expect(cells.filter((c) => c.kind === 'stop-dwell')).toMatchObject([{ samples: 2 }]);
  });

  it('never throws: refuses another month and a malformed delivery, drops bad items and closed days', async () => {
    const h = isolated();
    await h.deliver(full());
    const refused = { accepted: false, duplicate: false };
    expect(await h.deliver({ ...delivery(2, at), month: '2026-12' })).toEqual(refused);
    expect(await h.deliver({ ...delivery(3, at), source: 'not-hex' })).toEqual(refused);
    expect(await h.deliver(delivery(4, at, { cells: [stopDwell(Date.parse('2026-12-02T08:00:00Z'), 1, 2)] }))).toEqual(refused);
    // A malformed visit and a slice of more than an hour are dropped; the rest of the delivery is kept.
    const mixed = await h.deliver(delivery(5, at, { visits: [{ ...visit(at, 'bad'), kind: 'nonsense' } as never, visit(at, 'good')],
      coverage: [{ routeId: '17', fromMs: at, toMs: at + 2 * HOUR_MS, fresh: true, joined: true, sourceThroughMs: at }] }));
    expect(mixed).toEqual({ accepted: true, duplicate: false });
    expect(await h.exportDay('2026-11-24', Date.parse('2026-11-26T12:00:00Z'))).toBe(true);
    const late = await measured(h, (i) => i.deliver(delivery(6, at, { visits: [visit(at, 'late')] })));
    expect(late).toEqual({ result: refused, written: 0, alarms: 0 });
    const lines = await exportLines(h, '2026-11-24');
    expect(lines.filter((l) => l.kind === 'visit').map((l) => (l.value as { eventId: string }).eventId))
      .toEqual(['private-event-a', 'private-event-good']);
  });

  it('ignores deliveries for days before the floor and keeps the rest of the delivery', async () => {
    const h = ENV.HISTORY_DO!.get(ENV.HISTORY_DO!.idFromName('history:2026-11')) as DurableObjectStub<HistoryDO>;
    await h.deliver(delivery(1, at - 2 * 86_400_000, { cells: [stopDwell(at - 2 * 86_400_000, 1, 2)] }));
    const response = await h.fetch(new Request('https://h/api/admin/history/floor?day=2026-11-23', { method: 'POST' }));
    expect(await response.json()).toEqual({ floor: '2026-11-23' });
    const before = at - 86_400_000 * 2;
    expect((await h.read({ fromMs: before, toMs: before + HOUR_MS, windows: [{ fromMs: before, toMs: before + HOUR_MS }], resolution: 'hour' }))
      .cells).toEqual([]);
    await h.deliver(delivery(2, at, { cells: [stopDwell(before, 1, 2), stopDwell(at, 3, 4)] }));
    const read = async (from: number) => (await h.read({ fromMs: from, toMs: from + HOUR_MS, windows: [{ fromMs: from, toMs: from + HOUR_MS }],
      resolution: 'hour' })).cells.length;
    expect(await read(before)).toBe(0);
    expect(await read(at)).toBe(1);
  });
});

/** The lines of a day's private export. */
async function exportLines(h: DurableObjectStub<HistoryDO>, day: string) {
  void h;
  const object = await ENV.RECORDINGS!.get(`private/history/${day}.jsonl.gz`);
  const text = await new Response(object!.body.pipeThrough(new DecompressionStream('gzip'))).text();
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { kind: string; value: unknown });
}

describe('the visit-to-expectation link rule', () => {
  it('links an expectation to the earliest visit naming it, by evidence time then event id, whatever the arrival order', async () => {
    const t = Date.parse('2026-11-24T07:00:00Z');
    const occurrence = { ...expected(t + 20_000), key: 'k' };
    const named = (id: string, offset: number) => ({ ...visit(t + offset, id), expectedKey: 'k' });
    const orders = [
      [{ visits: [named('b', 30_000)] }, { expected: [occurrence] }, { visits: [named('c', 0)] }, { visits: [named('a', 0)] }],
      [{ visits: [named('a', 0), named('c', 0)] }, { expected: [occurrence] }, { visits: [named('b', 30_000)] }],
      [{ expected: [occurrence] }, { visits: [named('c', 0), named('b', 30_000), named('a', 0)] }],
    ];
    const linked: unknown[] = [];
    for (const parts of orders) {
      const h = isolated();
      let sequence = 1;
      for (const part of parts) expect(await h.deliver(delivery(sequence++, t, part))).toMatchObject({ accepted: true });
      expect(await h.exportDay('2026-11-24', Date.parse('2026-11-26T12:00:00Z'))).toBe(true);
      linked.push((await exportLines(h, '2026-11-24')).filter((l) => l.kind === 'expected').map((l) => l.value));
      await ENV.RECORDINGS!.delete('private/history/2026-11-24.jsonl.gz');
    }
    expect(linked[0]).toEqual([{ ...occurrence, eventId: 'private-event-a', observedService: true }]);
    expect(linked[1]).toEqual(linked[0]);
    expect(linked[2]).toEqual(linked[0]);
  });
});

describe('waiting-time finalisation', () => {
  // Night line 31 after midnight: the trip and its expectations belong to the previous service day, the twin
  // labels the visit with the calendar date. The old archive's kernel input put both spells over the same hour.
  it('finalises a night-line hour across the service-date boundary', async () => {
    const h = isolated();
    const hour = Date.parse('2026-11-24T00:00:00Z'); // 01:00 Zagreb, 24 Nov; the trips run on service day 23 Nov
    const scope = { ...selection, routeId: '31' };
    const night = (at: number, key: string) => ({ ...expected(at, scope), key, serviceDate: '2026-11-23', serviceSpellId: '["31",0,"2026-11-23"]' });
    const ride = (at: number, id: string, key: string) => ({ ...visit(at, id, { routeId: '31', serviceDate: '2026-11-24',
      serviceSpellId: '["31",0,"2026-11-24"]' }), expectedKey: key });
    await h.deliver(delivery(1, hour - HOUR_MS, {
      expected: [night(hour - 20 * 60_000, 'n0'), night(hour + 10 * 60_000, 'n1'), night(hour + 40 * 60_000, 'n2')],
      visits: [ride(hour + 10 * 60_000, 'n1', 'n1'), ride(hour + 41 * 60_000, 'n2', 'n2')],
      coverage: [{ routeId: '31', fromMs: hour - HOUR_MS, toMs: hour, fresh: true, joined: true, sourceThroughMs: hour - 1000 },
        { routeId: '31', fromMs: hour, toMs: hour + HOUR_MS, fresh: true, joined: true, sourceThroughMs: hour + HOUR_MS - 1000 }],
    }));
    await h.tick(hour + 4 * HOUR_MS);
    const { cells } = await h.read({ fromMs: hour, toMs: hour + HOUR_MS, windows: [{ fromMs: hour, toMs: hour + HOUR_MS }], resolution: 'hour',
      platformId: 'platform' });
    expect(cells.map((c) => c.kind)).toEqual(['passenger-wait']);
    await runInDurableObject(h, (_i, ctx) => {
      expect(new HistoryStore(ctx.storage).state()).toMatchObject({ waitErrors: 0, waitHours: [] });
    });
  });

  it('counts and marks a job the kernel refuses, and finishes the hour, the day and its export', async () => {
    const h = isolated();
    const hour = Date.parse('2026-11-24T07:00:00Z');
    const broken = { ...expected(hour + 60_000, { ...selection, platformId: 'broken' }), key: 'x',
      epoch: { ...expected(hour).epoch, compatibilityKey: null } };
    await h.deliver(delivery(1, hour, { expected: [broken, { ...expected(hour + 120_000), key: 'ok' }],
      cells: [stopDwell(hour, 1, 2)] }));
    expect((await h.tick(hour + 3 * HOUR_MS)).more).toBe(false);
    await runInDurableObject(h, (_i, ctx) => {
      const state = new HistoryStore(ctx.storage).state();
      expect(state).toMatchObject({ waitErrors: 1, waitHours: [] });
      expect(state.waitFailures).toEqual([[new Date(hour).toISOString(), JSON.stringify(broken.scope), expect.any(String)]]);
    });
    const { cells } = await h.read({ fromMs: hour, toMs: hour + HOUR_MS, windows: [{ fromMs: hour, toMs: hour + HOUR_MS }], resolution: 'hour' });
    expect(cells.map((c) => c.kind).sort()).toEqual(['passenger-wait', 'stop-dwell']);
    expect((await h.tick(Date.parse('2026-11-25T06:00:00Z'))).exported).toEqual(['2026-11-24']);
  });
});

describe('a deploy in the middle of a service day (review focus 4)', () => {
  it('reports the gap as unfresh and unknown, never interpolated', async () => {
    // 2026-11-25, 06:00-22:00 Zagreb. The twin delivers every 15 minutes; at 11:00 a deploy restores a
    // checkpoint three minutes old (the twin marks those minutes fresh:false), and from 15:00 to 16:30 the
    // twin is down with no checkpoint, so nothing at all is delivered for that span.
    const h = ENV.HISTORY_DO!.get(ENV.HISTORY_DO!.idFromName('history:2026-11')) as DurableObjectStub<HistoryDO>;
    const day = Date.parse('2026-11-24T23:00:00Z');
    let sequence = 100;
    for (let t = day + 6 * HOUR_MS; t < day + 22 * HOUR_MS; t += HISTORY_DELIVERY_MS) {
      if (t >= day + 15 * HOUR_MS && t < day + 16.5 * HOUR_MS) continue;
      const restored = t === day + 11 * HOUR_MS;
      const coverage: HistoryCoverage[] = [{ routeId: '17', fromMs: t, toMs: t + HISTORY_DELIVERY_MS, fresh: true, joined: true, sourceThroughMs: t + 890_000 }];
      if (restored) coverage.splice(0, 1, { routeId: '17', fromMs: t, toMs: t + 180_000, fresh: false, joined: true, sourceThroughMs: null },
        { routeId: '17', fromMs: t + 180_000, toMs: t + HISTORY_DELIVERY_MS, fresh: true, joined: true, sourceThroughMs: t + 890_000 });
      await h.deliver(delivery(sequence++, t, { cells: [{ ...crossingWait(t, 'x', 'east', 6), routeId: '17' }], coverage }));
    }
    const now = Date.parse('2026-11-26T08:00:00Z');
    for (let i = 0; i < 5 && (await h.tick(now)).more; i++);
    const parsed = parseTransitQuery(new URL('https://h/api/statistika/v2?days=7&band=day&crossing=x'), new Date(now));
    const report = await readTransitHistory(ENV, parsed.query, now);
    const row = report.rows.find((r) => r.kind === 'crossing-wait')!;
    // Hour 15 has no observation at all and stays an unknown bucket; hour 16 has half an hour and hour 11
    // three unfresh minutes. Nothing in between is filled in.
    expect(row.coverage).toMatchObject({ exposureMs: 15 * HOUR_MS, freshMs: 14.5 * HOUR_MS - 180_000,
      freshJoinedMs: 14.5 * HOUR_MS - 180_000, unknownMs: HOUR_MS / 2 + 180_000 });
    expect(row.completeness).toMatchObject({ expectedBuckets: 7 * 16, availableBuckets: 13 });
    expect(row.reasons).toContain('missing-hourly-evidence');
    expect(report.completeness.unknownBuckets).toBe(7 * 16 - 13);
  });
});
