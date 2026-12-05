import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { PublicTransitReport, TransitReportEnvelope } from '../../shared/statistika-v2';
import type { Env } from '../../worker/env';
import { historyStub } from '../../worker/do/history-do';
import { parseTransitQuery } from '../../worker/stats/transit-query';
import { readTransitHistory } from '../../worker/twin/history-reader';
import exports from '../fixtures/golden/history/exports.json';
import { goldenExport, goldenJson } from './history-golden-fixtures';
import { delivery } from './history-delivery-fixture';
import { stopDwell } from './history-today-fixture';

const ENV = env as unknown as Env;
const bytes = goldenExport;
const importDay = (day: string, body = bytes(day)) =>
  historyStub(ENV, day.slice(0, 7)).fetch(new Request(`https://h/api/admin/history/import?day=${day}`, { method: 'POST', body }));
let golden: Record<string, PublicTransitReport>;
// The report queries of the golden scenario (test/twin/history-golden-scenario.ts), by name.
const query = (name: string) => golden[name].requested;
const generated = (name: string) => golden[name].generatedAtMs;

describe('legacy history import', () => {
  it('a legacy export of a day reads back as the same report cells as the archive that wrote it', async () => {
    golden = await goldenJson<Record<string, PublicTransitReport>>('reports');
    for (const day of Object.keys(exports)) {
      const response = await importDay(day);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ day, cells: expect.any(Number), coverage: expect.any(Number) });
    }
    for (const name of Object.keys(golden)) {
      if (name === 'hourly-all-14') continue; // read before its day closed; an import is always a closed day
      const report: TransitReportEnvelope = await readTransitHistory(ENV, query(name), generated(name));
      expect(report.rows, name).toEqual(golden[name].rows);
      expect(report.completeness, name).toEqual(golden[name].completeness);
      expect({ fromMs: report.collected.fromMs, toMs: report.collected.toMs }, name)
        .toEqual({ fromMs: golden[name].collected.fromMs, toMs: golden[name].collected.toMs });
    }
  });

  it('is idempotent for the same bytes and refuses conflicting bytes, own days and days from the floor on', async () => {
    const day = '2026-11-28';
    const first = await (await importDay(day)).json();
    expect(await (await importDay(day)).json()).toEqual(first);
    const other = new Uint8Array(await new Response(new Blob(['{"version":1,"kind":"coverage","value":{"routeId":"","fromMs":1795849200000,'
      + '"toMs":1795849260000,"fresh":1,"joined":1,"sourceThroughMs":1795849250000}}\n']).stream()
      .pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    const conflicting = await importDay(day, other);
    expect(conflicting.status).toBe(409);
    expect(await conflicting.json()).toEqual({ error: 'conflicting import' });
    const own = Date.parse('2026-11-20T08:00:00Z');
    await historyStub(ENV, '2026-11').deliver(delivery(1, own, { cells: [stopDwell(own, 1, 2)] }));
    expect(await (await importDay('2026-11-20', other)).json()).toEqual({ error: 'day has own data' });
    const floor = await historyStub(ENV, '2026-11').fetch(new Request('https://h/api/admin/history/floor?day=2026-11-21', { method: 'POST' }));
    expect(floor.status).toBe(200);
    expect(await (await importDay('2026-11-22', other)).json()).toEqual({ error: 'day not before the floor' });
    expect((await importDay('2026-11', other)).status).toBe(400);
    expect((await historyStub(ENV, '2026-11').fetch(new Request(`https://h/api/admin/history/import?day=${day}`))).status).toBe(405);
  });
});

it('serves the report and today from the month object with edge headers for the router', async () => {
  const response = await historyStub(ENV, '2026-12').fetch(new Request('https://h/api/statistika/v2?days=7'));
  expect(response.status).toBe(200);
  expect(response.headers.get('x-kajima-ttl')).toBe('300');
  expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=300');
  expect(await response.json()).toMatchObject({ version: 2, rows: [] });
  const invalid = await historyStub(ENV, '2026-12').fetch(new Request('https://h/api/statistika/v2?days=8'));
  expect(invalid.status).toBe(400);
  const missing = await historyStub(ENV, '2026-12').fetch(new Request('https://h/api/statistika/v2/elsewhere'));
  expect(missing.status).toBe(404);
  void parseTransitQuery;
});
