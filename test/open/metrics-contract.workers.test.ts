// The metrics contract: METRICS_DO_NAME and MetricsDailyRow importable from
// worker/metrics-do.ts, query() answering a Promise, recordMetric returning
// void, EXPORT_KINDS living only in shared/metric-events.ts, and (rework L9)
// recordBatch as the only producer write: record() and recordMany() are gone.
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { METRICS_DO_NAME, MetricsDO, type MetricsBatchRow, type MetricsDailyRow } from '../../worker/metrics-do';
import { recordMetric } from '../../worker/metrics';
import { EXPORT_KINDS } from '../../shared/metric-events';
import { RETIRED_EVENTS, zagrebDayHour } from '../../worker/metrics';
import { waitForRows } from './metrics-helpers';

describe('metrics contract (R-14, R-29, R-42, R-44)', () => {
  it('exports the names Area D consumes and answers query as a Promise', async () => {
    expect(METRICS_DO_NAME).toBe('global');
    const id = env.METRICS_DO.idFromName(METRICS_DO_NAME);
    const stub = env.METRICS_DO.get(id) as unknown as DurableObjectStub<MetricsDO>;
    const before = stub.query('2000-01-01');
    // Not `toBeInstanceOf(Promise)`: a Durable Object RPC method accessed through
    // its stub returns a JsRpcPromise (workerd's cross-boundary thenable), never
    // a native Promise instance, even though `query` is declared `async` and
    // genuinely returns a Promise inside the DO. Thenable-ness is what R-14/R-42
    // actually require (the caller can `await` it); class identity is not.
    expect(typeof (before as PromiseLike<unknown>).then).toBe('function');
    expect(await before).toEqual([]);
  });

  it('recordBatch writes cells that query() returns with the documented row shape, and drops invalid rows', async () => {
    const id = env.METRICS_DO.idFromName(METRICS_DO_NAME);
    const stub = env.METRICS_DO.get(id) as unknown as DurableObjectStub<MetricsDO>;
    const { day, hour } = zagrebDayHour(new Date());
    const row = (event: string, dim1: string): MetricsBatchRow => ({ day, hour, event: event as MetricsBatchRow['event'], dim1, dim2: '', count: 1 });
    expect(await stub.recordBatch([row('twin_order', 'hold'), row('twin_order', 'hold'), row('not_an_event', 'x'), row('panel_open', 'kultura'), row('session_start', 'kiosk')]))
      .toEqual({ stored: 2, dropped: 3, repeated: 0 });
    const rows = await stub.query('2000-01-01');
    expect(rows).toHaveLength(1);
    const cell: MetricsDailyRow = rows[0]!;
    expect(cell).toEqual({ day, hour, event: 'twin_order', dim1: 'hold', dim2: '', count: 2 });
    for (const gone of ['record', 'recordMany', 'queryEvents', 'publicCells', 'engagementCells']) {
      expect(typeof (MetricsDO.prototype as unknown as Record<string, unknown>)[gone], gone).toBe('undefined');
    }
  });

  it('recordMetric returns void and still lands a row', async () => {
    const result = recordMetric(env, 'source_fetch', 'emsc', 'ok');
    expect(result).toBeUndefined();
    const id = env.METRICS_DO.idFromName(METRICS_DO_NAME);
    const stub = env.METRICS_DO.get(id) as unknown as DurableObjectStub<MetricsDO>;
    // waitForRows (R-31) polls the whole row list; recordMetric is fire-and-forget
    // and hands the caller no promise to await, so a per-call predicate over the
    // returned rows is how a test observes the write landing.
    const rows = await waitForRows(stub, (list) => list.some((r) => r.event === 'source_fetch' && r.dim1 === 'emsc'), 10_000);
    const row = rows.find((r) => r.event === 'source_fetch' && r.dim1 === 'emsc');
    expect(row?.count).toBe(1);
  });

  it('drops unknown, client and session-bound events and keeps EXPORT_KINDS in shared/metric-events.ts', async () => {
    const id = env.METRICS_DO.idFromName(METRICS_DO_NAME);
    await runInDurableObject(env.METRICS_DO.get(id) as unknown as DurableObjectStub<MetricsDO>, async (instance: MetricsDO) => {
      const { day, hour } = zagrebDayHour(new Date());
      await instance.recordBatch(['not_an_event', 'panel_open', 'export', ...RETIRED_EVENTS].map((event) => ({ day, hour, event: event as MetricsBatchRow['event'], dim1: 'x', dim2: 'y', count: 1 })));
      const rows = await instance.query('2000-01-01');
      expect(rows.filter((r) => r.dim1 === 'x')).toEqual([]);
    });
    expect(EXPORT_KINDS).toEqual(['copy', 'share', 'ics', 'geojson', 'print']);
  });
});
