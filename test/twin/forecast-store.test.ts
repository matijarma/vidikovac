// worker/twin/forecast-store.ts over a node SQLite: sampling, grading and
// retention of the in-memory store, and the daily rollups it writes. The
// whole-twin path (issue on the processing clock, grade, restart) is in
// forecast-store.workers.test.ts.
import { expect, it } from 'vitest';
import type { ForecastCounts } from '../../shared/forecast-measurement';
import { decodeFeed } from '../../worker/twin/feed-decode';
import { ensureForecastSchema, FORECAST_DETAIL_KEEP_MS, FORECAST_SAMPLE_MS, ForecastStore } from '../../worker/twin/forecast-store';
import { emptyState } from '../../worker/twin/state';
import { lonLatOf } from '../motion/synthetic-network';
import { frame, type FrameVehicle } from './frames';
import { sqliteStorage } from './sqlite-storage';

const t0 = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 129_600_000;
const secs = t0 / 1000;
const vehicle = (at: number, x: number, y = 0, bus = false): FrameVehicle => ({
  ...lonLatOf({ x, y }), vehicleId: bus ? 'bus' : 'rail', tripId: bus ? 'b1' : 't1a', routeId: bus ? '109' : '1', at,
});
const routes = { '1': { shortName: '1', longName: 'tram', type: 0 } };

function forecastSql() {
  const storage = sqliteStorage();
  ensureForecastSchema(storage.sql);
  return { storage, sql: storage.sql, store: new ForecastStore(storage.sql) };
}
const storedDays = (sql: SqlStorage) => sql.exec<{ n: number }>('SELECT count(*) AS n FROM forecast_daily').one().n;

it('samples once per clock slot, counts plans never issued, and expires detail and rollups', () => {
  const { storage, sql, store } = forecastSql();
  const state = { ...emptyState(), headerTs: secs };
  const feed = decodeFeed(frame(secs, [vehicle(secs, 400)]));
  const tick = (clock: number, report = false) => store.collect({
    frame: report ? { feed, receivedAtMs: clock } : null, issuedAtMs: clock, state, published: new Set(),
    engine: null, routes, releaseId: null, deploymentId: 'test-model-build',
  });
  tick(t0, true);
  tick(t0, true);
  tick(t0 + 1, true);
  expect(store.toJSON().issues).toHaveLength(1);
  expect(store.toJSON().truth).toHaveLength(2);
  tick(t0 + 3 * FORECAST_SAMPLE_MS, true);
  expect(store.toJSON().issues).toHaveLength(2);
  const second = Math.floor((t0 + 3 * FORECAST_SAMPLE_MS) / FORECAST_SAMPLE_MS);
  tick(t0 + 400_000);
  // Both issues graded at all three horizons: six grades, each a plan never issued.
  expect(store.toJSON().graded).toEqual([[10, second], [30, second], [60, second]]);
  const rows = store.rows();
  expect(rows.map((r) => [r.mode, r.horizon])).toEqual([['tram', 10], ['tram', 30], ['tram', 60]]);
  for (const row of rows) {
    const cells = JSON.parse(row.body) as ForecastCounts[];
    const sum = (count: (c: ForecastCounts) => number) => cells.reduce((n, c) => n + count(c), 0);
    expect([sum((c) => c.eligible), sum((c) => c.graded), sum((c) => c.reasons['candidate-did-not-issue'])]).toEqual([2, 0, 2]);
  }
  tick(t0 + FORECAST_DETAIL_KEEP_MS + 60_000);
  expect(store.toJSON()).toMatchObject({ truth: [], issues: [], graded: [] });
  expect(store.rows()).toHaveLength(3);
  expect(store.flush(storage, t0 + FORECAST_DETAIL_KEEP_MS + 60_000)).toBe(3);
  expect(storedDays(sql)).toBe(3);
  tick(t0 + 91 * 86_400_000);
  store.flush(storage, t0 + 91 * 86_400_000);
  expect(storedDays(sql)).toBe(0);
  expect(store.rows()).toHaveLength(0);
});

it('rolls back an oversized fleet without partial truth, issues or rollups, then still expires retained rows', () => {
  const { storage, sql, store } = forecastSql();
  const feed = decodeFeed(frame(secs, Array.from({ length: 1025 }, (_, i) => ({ ...vehicle(secs, 400), vehicleId: `v${i}` }))));
  expect(() => store.collect({ issuedAtMs: t0, frame: { feed, receivedAtMs: t0 },
    state: { ...emptyState(), headerTs: secs }, published: new Set(), engine: null, routes, releaseId: null, deploymentId: null,
  })).toThrow('forecast-fleet-limit');
  expect(store.toJSON()).toMatchObject({ truth: [], issues: [], graded: [], latest: null, daily: [] });
  expect(store.rows()).toEqual([]);
  expect(store.flush(storage, t0)).toBe(0);
  expect(storedDays(sql)).toBe(0);
  const retained = ForecastStore.fromJSON(sql, { ...store.toJSON(), truth: [{ receivedAtMs: t0 - 500_000, body: '{}' }] });
  retained.collect({ issuedAtMs: t0, frame: null, state: emptyState(), published: new Set(), engine: null,
    routes, releaseId: null, deploymentId: null });
  expect(retained.toJSON().truth).toEqual([]);
});
