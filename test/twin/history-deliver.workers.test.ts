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
import { HistoryStore, SegmentRow, type ExpectedSegment } from '../../worker/twin/history-archive';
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
    // Migration establishes the one-row boundary before collection; account for it separately.
    const boundary = await measured(h, (i) => i.fetch(new Request('https://h/api/admin/history/floor?day=1970-01-01', { method: 'POST' })));
    expect(boundary.result.status).toBe(200);
    expect({ written: boundary.written, alarms: boundary.alarms }).toEqual({ written: 1, alarms: 0 });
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

  it('never throws: refuses another month and a malformed delivery, drops bad items, acknowledges what it cannot keep', async () => {
    const h = isolated();
    await h.deliver(full());
    const refused = { accepted: false, duplicate: false }, accepted = { accepted: true, duplicate: false };
    expect(await h.deliver({ ...delivery(2, at), month: '2026-12' })).toEqual(refused);
    expect(await h.deliver({ ...delivery(3, at), source: 'not-hex' })).toEqual(refused);
    // Well formed, but nothing in it can be kept (an item of another month): acknowledged, so never retried.
    expect(await h.deliver(delivery(4, at, { cells: [stopDwell(Date.parse('2026-12-02T08:00:00Z'), 1, 2)] }))).toEqual(accepted);
    // A malformed visit, an expectation without its epoch and a slice of more than an hour are dropped; the rest is kept.
    const { epoch: _epoch, ...bare } = expected(at + 60_000);
    const mixed = await h.deliver(delivery(5, at, { visits: [{ ...visit(at, 'bad'), kind: 'nonsense' } as never, visit(at, 'good')],
      expected: [bare as never], coverage: [{ routeId: '17', fromMs: at, toMs: at + 2 * HOUR_MS, fresh: true, joined: true, sourceThroughMs: at }] }));
    expect(mixed).toEqual(accepted);
    expect((await h.tick(Date.parse('2026-11-26T12:00:00Z'))).exported).toEqual(['2026-11-24']);
    // The day is exported: a late delivery for it is acknowledged and nothing of it is written but the receipt and state.
    const late = await measured(h, (i) => i.deliver(delivery(6, at, { visits: [visit(at, 'late')] })));
    expect(late).toEqual({ result: accepted, written: 2, alarms: 0 });
    expect(await measured(h, (i) => i.deliver(delivery(6, at, { visits: [visit(at, 'late')] })))).toEqual({ result: { accepted: false, duplicate: true }, written: 0, alarms: 0 });
    const lines = await exportLines(h, '2026-11-24');
    expect(lines.filter((l) => l.kind === 'visit').map((l) => (l.value as { eventId: string }).eventId))
      .toEqual(['private-event-a', 'private-event-good']);
    await runInDurableObject(h, (_i, ctx) => {
      expect(new HistoryStore(ctx.storage).state()).toMatchObject({ dropped: 5, emptyDeliveries: 2,
        droppedBy: { 'other-month': 1, invalid: 3, sealed: 1 } });
    });
  });

  it('ignores deliveries for days before the floor and keeps the rest of the delivery', async () => {
    const h = isolated();
    await runInDurableObject(h, (instance: HistoryDO) => {
      const target = instance as unknown as { env: Env };
      target.env = { ...target.env, HISTORY_CANONICAL_FROM: '2026-11-23' };
    });
    const response = await h.fetch(new Request('https://h/api/admin/history/floor?day=2026-11-23', { method: 'POST' }));
    expect(await response.json()).toEqual({ floor: '2026-11-23' });
    // The boundary is established before delivery, never by deleting earlier own observations.
    await h.deliver(delivery(1, at - 2 * 86_400_000, { cells: [stopDwell(at - 2 * 86_400_000, 1, 2)] }));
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
  it('links an expectation to the latest visit naming it, by evidence time then event id, whatever the arrival order', async () => {
    // The same visits and expectation on three days (exports are immutable and this file shares one bucket).
    const at = (day: number) => Date.parse('2026-11-20T07:00:00Z') + day * 86_400_000;
    const occurrence = (day: number) => ({ ...expected(at(day) + 20_000), key: `k${day}` });
    const named = (day: number) => (id: string, offset: number) => ({ ...visit(at(day) + offset, id), expectedKey: `k${day}` });
    const orders = [0, 1, 2].map((day) => {
      const v = named(day), e = occurrence(day);
      // b has the latest evidence time; a and c share an earlier one.
      return day === 0 ? [{ visits: [v('b', 30_000)] }, { expected: [e] }, { visits: [v('c', 0)] }, { visits: [v('a', 0)] }]
        : day === 1 ? [{ visits: [v('a', 0), v('c', 0)] }, { expected: [e] }, { visits: [v('b', 30_000)] }]
          : [{ expected: [e] }, { visits: [v('c', 0), v('b', 30_000), v('a', 0)] }];
    });
    for (const [day, parts] of orders.entries()) {
      const h = isolated(), date = `2026-11-${20 + day}`;
      let sequence = 1;
      for (const part of parts) expect(await h.deliver(delivery(sequence++, at(day), part))).toMatchObject({ accepted: true });
      // The alarm finalises the waits (which opens the day) and then rolls up and exports it.
      expect((await h.tick(Date.parse('2026-11-26T12:00:00Z'))).exported).toEqual([date]);
      const linked = (await exportLines(h, date)).filter((l) => l.kind === 'expected').map((l) => l.value);
      expect(linked, date).toEqual([{ ...occurrence(day), eventId: 'private-event-b', observedService: true }]);
    }
  });
});

describe('waiting-time finalisation', () => {
  // Night line 31 after midnight (2026-12-03: 2,213 refused jobs, most on lines 31 to 34): the hour's trips and
  // expectations belong to the previous service day, while the twin labels a visit after midnight with the
  // calendar date and links it to the next night's occurrence. The old kernel input put both service spells
  // over the same hour and the kernel refused it; the hour now keeps its own spell.
  it('finalises a night-line hour across the service-date boundary', async () => {
    const h = isolated();
    const hour = Date.parse('2026-11-24T02:00:00Z'); // 03:00 Zagreb, 24 Nov; the trips run on service day 23 Nov
    const scope = { ...selection, routeId: '31' };
    const spell = (day: string) => JSON.stringify(['31', 0, day]);
    const night = (at: number, key: string) => ({ ...expected(at, scope), key, serviceDate: '2026-11-23', serviceSpellId: spell('2026-11-23') });
    const ride = (at: number, id: string, key: string, day: string) => ({ ...visit(at, id, { routeId: '31', serviceDate: day,
      serviceSpellId: spell(day) }), expectedKey: key });
    await h.deliver(delivery(1, hour - HOUR_MS, {
      expected: [night(hour - 20 * 60_000, 'n0'), night(hour + 10 * 60_000, 'n1'), night(hour + 40 * 60_000, 'n2')],
      visits: [ride(hour + 12 * 60_000, 'mislabeled', 'next-night', '2026-11-24'), ride(hour + 41 * 60_000, 'n2', 'n2', '2026-11-23')],
      coverage: [{ routeId: '31', fromMs: hour - HOUR_MS, toMs: hour, fresh: true, joined: true, sourceThroughMs: hour - 1000 },
        { routeId: '31', fromMs: hour, toMs: hour + HOUR_MS, fresh: true, joined: true, sourceThroughMs: hour + HOUR_MS - 1000 }],
    }));
    await runInDurableObject(h, (_i, ctx) => {
      // The old archive's input for this job: refused by the kernel.
      const store = new HistoryStore(ctx.storage) as unknown as { waitCell(...args: unknown[]): unknown };
      const occurrences = [night(hour - 20 * 60_000, 'n0'), night(hour + 10 * 60_000, 'n1'), night(hour + 40 * 60_000, 'n2')];
      expect(() => store.waitCell(scope, hour, { learningVersion: 'restored', catalogueVersion: 'compat' }, occurrences,
        [ride(hour + 12 * 60_000, 'mislabeled', 'next-night', '2026-11-24')], new Map())).toThrow('different service spells overlaps');
    });
    await h.tick(hour + 7 * HOUR_MS); // one delivery only: the six-hour fallback finalises its hours
    const { cells } = await h.read({ fromMs: hour, toMs: hour + HOUR_MS, windows: [{ fromMs: hour, toMs: hour + HOUR_MS }], resolution: 'hour',
      platformId: 'platform' });
    expect(cells.map((c) => c.kind)).toEqual(['passenger-wait']);
    // The mislabelled passage is not counted, so the hour reads as unknown: never a measured wait.
    const summary = cells[0].kind === 'passenger-wait' ? cells[0].summary : null;
    expect(summary?.accounting).toMatchObject({ relevantExpected: 2, observed: 1 });
    expect(summary?.whole).toMatchObject({ exposureMs: HOUR_MS, unknownMs: HOUR_MS, meanUpperSec: null });
    expect(summary?.supported.exposureMs).toBe(0);
    await runInDurableObject(h, (_i, ctx) => {
      expect(new HistoryStore(ctx.storage).state()).toMatchObject({ waitErrors: 0, waitHours: [] });
    });
  });

  it('counts and marks a job the kernel refuses, and finishes the hour, the day and its export', async () => {
    const h = isolated();
    const hour = Date.parse('2026-11-19T07:00:00Z');
    const broken = { ...expected(hour + 60_000, { ...selection, platformId: 'broken' }), key: 'x',
      epoch: { ...expected(hour).epoch, compatibilityKey: null } };
    await h.deliver(delivery(1, hour, { expected: [broken, { ...expected(hour + 120_000), key: 'ok' }],
      cells: [stopDwell(hour, 1, 2)] }));
    expect((await h.tick(hour + 6 * HOUR_MS)).more).toBe(false);
    await runInDurableObject(h, (_i, ctx) => {
      const state = new HistoryStore(ctx.storage).state();
      expect(state).toMatchObject({ waitErrors: 1, waitHours: [] });
      expect(state.waitFailures).toEqual([[new Date(hour).toISOString(), JSON.stringify(broken.scope), expect.any(String)]]);
    });
    const { cells } = await h.read({ fromMs: hour, toMs: hour + HOUR_MS, windows: [{ fromMs: hour, toMs: hour + HOUR_MS }], resolution: 'hour' });
    expect(cells.map((c) => c.kind).sort()).toEqual(['passenger-wait', 'stop-dwell']);
    expect((await h.tick(Date.parse('2026-11-20T06:00:00Z'))).exported).toEqual(['2026-11-19']);
  });
});

describe('finalisation timing and stalls', () => {
  it('finalises an hour once deliveries reach 2 h 30 after its start, or at 6 h without them', async () => {
    const h = isolated();
    const hour = Date.parse('2026-11-18T07:00:00Z');
    await h.deliver(delivery(1, hour, { expected: [expected(hour + 60_000)] }));
    const waiting = async () => runInDurableObject(h, (_i, ctx) => new HistoryStore(ctx.storage).state().waitHours);
    await h.tick(hour + 2.5 * HOUR_MS);
    expect(await waiting()).toEqual([hour]); // the old rule (2 h after the start) would have finalised it before its last delivery
    let sequence = 2;
    for (let t = hour + 900_000; t < hour + 2.25 * HOUR_MS; t += 900_000) await h.deliver(delivery(sequence++, t));
    await h.tick(hour + 2.5 * HOUR_MS);
    expect(await waiting()).toEqual([hour]);
    await h.deliver(delivery(sequence++, hour + 2.25 * HOUR_MS)); // delivered through 2 h 30
    await h.tick(hour + 2.5 * HOUR_MS);
    expect(await waiting()).toEqual([]);
    const other = isolated();
    await other.deliver(delivery(1, hour, { expected: [expected(hour + 60_000)] }));
    await other.tick(hour + 6 * HOUR_MS - 1);
    expect(await runInDurableObject(other, (_i, ctx) => new HistoryStore(ctx.storage).state().waitHours)).toEqual([hour]);
    await other.tick(hour + 6 * HOUR_MS);
    expect(await runInDurableObject(other, (_i, ctx) => new HistoryStore(ctx.storage).state().waitHours)).toEqual([]);
  });

  it('drops an hour whose finalisation fails three times, counts it, and finishes the other hours and the export', async () => {
    const h = isolated();
    const hour = Date.parse('2026-11-17T07:00:00Z');
    const later = hour + 4 * HOUR_MS;
    await h.deliver(delivery(1, hour, { expected: [expected(hour + 60_000), expected(later + 60_000)], cells: [stopDwell(hour, 1, 2)] }));
    // A job entry the finaliser cannot even parse: the hour throws outside the per-job catch.
    await runInDurableObject(h, (_i, ctx) => {
      const body = ctx.storage.sql.exec<{ body: ArrayBuffer }>('SELECT body FROM expected WHERE bucket=?', hour).one().body;
      const row = new SegmentRow(body), segment = row.get<ExpectedSegment>(selection.routeId)!;
      segment.jobs.push(['{not json', { learningVersion: 'restored', catalogueVersion: 'compat' }]);
      row.set(selection.routeId, segment);
      ctx.storage.sql.exec('UPDATE expected SET body=? WHERE bucket=?', row.encode().buffer as ArrayBuffer, hour);
    });
    const state = () => runInDurableObject(h, (_i, ctx) => new HistoryStore(ctx.storage).state());
    for (let attempt = 1; attempt <= 3; attempt++) {
      await h.tick(later + 7 * HOUR_MS);
      expect((await state()).waitHours, `attempt ${attempt}`).toEqual(attempt < 3 ? [hour] : []);
    }
    expect(await state()).toMatchObject({ waitErrors: 1, waitHourAttempts: {} });
    expect((await state()).waitFailures.at(-1)).toEqual([new Date(hour).toISOString(), '*', expect.any(String)]);
    const { cells } = await h.read({ fromMs: later, toMs: later + HOUR_MS, windows: [{ fromMs: later, toMs: later + HOUR_MS }], resolution: 'hour' });
    expect(cells.map((c) => c.kind)).toEqual(['passenger-wait']);
    expect((await h.tick(Date.parse('2026-11-18T06:00:00Z'))).exported).toEqual(['2026-11-17']);
  });

  it('ensureRunning re-arms a missing alarm only when the month has work, and is read-only otherwise', async () => {
    const empty = isolated();
    expect(await empty.ensureRunning()).toEqual({ alarmMs: null, armed: false });
    const h = isolated();
    await h.deliver(delivery(1, at, { cells: [stopDwell(at, 1, 2)] }));
    const armed = await h.ensureRunning();
    expect(armed.armed).toBe(false);
    expect(armed.alarmMs).not.toBeNull();
    await runInDurableObject(h, async (_i, ctx) => ctx.storage.deleteAlarm());
    const again = await h.ensureRunning();
    expect(again.armed).toBe(true);
    expect(await runInDurableObject(h, (_i, ctx) => ctx.storage.getAlarm())).toBe(again.alarmMs);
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
