import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { FORECAST_HORIZONS, forecastMaturesAt } from '../../shared/forecast-measurement';
import { dist, toPlane } from '../../shared/motion/geo';
import { evalPathPlan } from '../../shared/motion/plan';
import type { PathMotion } from '../../shared/motion/wire';
import { twinStub, type TwinDO } from '../../worker/do/twin-do';
import type { Env } from '../../worker/env';
import { zagrebDay } from '../../worker/open/time';
import { decodeFeed } from '../../worker/twin/feed-decode';
import type { ForecastGrade, ForecastIssue } from '../../worker/twin/forecast-measure';
import { collectForecasts, FORECAST_DETAIL_KEEP_MS, FORECAST_SAMPLE_MS } from '../../worker/twin/forecast-store';
import { setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinRoutesSourceForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
import { emptyState } from '../../worker/twin/state';
import { corridorSpec, lonLatOf, syntheticNetwork } from '../motion/synthetic-network';
import { corridorIndex } from './engine-fixture';
import { frame, type FrameVehicle } from './frames';

const bindings = env as unknown as Env;
const net = syntheticNetwork(corridorSpec());
const index = corridorIndex(net, [{ tripId: 't1a', pathId: '1_0' }]);
const t0 = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 129_600_000;
const secs = t0 / 1000;
const day = zagrebDay(new Date(t0));
const vehicle = (at: number, x: number, y = 0, bus = false): FrameVehicle => ({
  ...lonLatOf({ x, y }), vehicleId: bus ? 'bus' : 'rail', tripId: bus ? 'b1' : 't1a', routeId: bus ? '109' : '1', at,
});
const routes = { '1': { shortName: '1', longName: 'tram', type: 0 } };

afterEach(() => {
  setTwinIndexSourceForTest(null);
  setTwinNetworkSourceForTest(null);
  setTwinRoutesSourceForTest(null);
  setTwinUpstreamForTest(null);
});

it('issues on the processing clock, grades later raw GPS in metres and keeps bus evidence separate over restart', async () => {
  let clock = t0;
  let reply = frame(secs - 30, [vehicle(secs - 33, 400), vehicle(secs - 32, 400, -100, true)]);
  let fetchStatus = 200;
  setTwinIndexSourceForTest(async () => index);
  setTwinNetworkSourceForTest(async () => net);
  setTwinRoutesSourceForTest(async () => { clock += 2_300; return routes; });
  setTwinUpstreamForTest(async () => fetchStatus === 304 ? new Response(null, { status: 304 }) : new Response(reply));
  const stub = twinStub(bindings, 'forecast-clock');
  await runInDurableObject(stub, (instance: TwinDO) => { vi.spyOn(instance, 'now').mockImplementation(() => clock); });
  const payload = await stub.publish();
  const motion = payload.items.find(item => item.id === 'vehicle:rail')!.motion as PathMotion;
  const issued = t0 + 2_300;
  const pathIdx = net.paths.findIndex(p => p.id === '1_0');
  const predicted = net.toPathPoint(pathIdx, evalPathPlan(motion.plan.map<[number, number]>(([t, s]) => [t, s]), 62.3));
  const stored = () => runInDurableObject(stub, (_i: TwinDO, state) => state.storage.sql
    .exec<{ body: string }>('SELECT body FROM forecast_issues ORDER BY slot LIMIT 1').one().body);
  const firstBody = await stored();
  const first = JSON.parse(firstBody) as ForecastIssue;
  expect(first).toMatchObject({ issuedAtMs: issued, receivedAtMs: t0, originSec: secs - 30, provenance: { feedVersion: 'corridor', graphHash: net.graphHash } });
  const rail = first.vehicles.find(v => v.mode === 'tram')!;
  expect(rail).toMatchObject({ observedAtMs: t0 - 33_000, reportAgeMs: 35_300, route: '1', movement: 'unknown' });
  expect(FORECAST_HORIZONS.map(h => rail.targets[h].targetAtMs)).toEqual([10, 30, 60].map(h => issued + h * 1000));
  expect(rail.targets[30].estimate!.point.x).toBeCloseTo(predicted.x, 2);
  expect(rail.targets[30].estimate!.point.y).toBeCloseTo(predicted.y, 2);

  // A delayed report near header + 30 is already from before actual issue.
  clock = t0 + 20_000;
  reply = frame(secs + 20, [vehicle(secs + 1, 490), vehicle(secs + 1, 500, -100, true)]);
  await stub.tick();
  clock = t0 + 40_000;
  reply = frame(secs + 40, [vehicle(secs + 32, 540, 37), vehicle(secs + 32, 570, -100, true)]);
  await stub.tick();
  const maturity = forecastMaturesAt(issued + 30_000);
  expect((await stub.forecastAccuracy('tram', day, day)).cells.some(c => c.horizon === 30)).toBe(false);
  fetchStatus = 304;
  clock = maturity + 1;
  await runInDurableObject(stub, (instance: TwinDO) => { instance.forgetForTest(); });
  await stub.tick();
  expect(await stored()).toBe(firstBody);
  const tram = await stub.forecastAccuracy('tram', day, day);
  const buses = await stub.forecastAccuracy('bus', day, day);
  const point = decodeFeed(reply).vehicles[0];
  const expected = dist(predicted, toPlane(point.lon, point.lat));
  expect(tram).toMatchObject({ mode: 'tram', daysWithEvidence: [day] });
  const score = tram.cells.find(c => c.horizon === 30)!;
  expect(score).toMatchObject({ eligible: 1, graded: 1, ungradable: 0, route: '1', movement: 'unknown', signedCount: 1 });
  expect(score.distanceSumM).toBeCloseTo(expected, 3);
  const signed = net.projectOntoPath(pathIdx, predicted).s - net.projectOntoPath(pathIdx, toPlane(point.lon, point.lat)).s;
  expect(score.signedSumM).toBeCloseTo(signed, 3);
  expect(score.distanceSumM).toBeGreaterThan(Math.abs(score.signedSumM));
  expect(tram.cells.find(c => c.horizon === 10)).toMatchObject({
    eligible: 1, graded: 0, ungradable: 1, reasons: { 'no-later-raw-gps-within-tolerance': 1 },
  });
  expect(tram.cells.every(c => c.route === '1')).toBe(true);
  expect(buses.cells.find(c => c.horizon === 30)).toMatchObject({ route: '109', eligible: 1, graded: 1 });
  clock += 10_000;
  await runInDurableObject(stub, (instance: TwinDO) => { instance.forgetForTest(); });
  await stub.tick();
  expect((await stub.forecastAccuracy('tram', day, day)).cells.find(c => c.horizon === 30)).toEqual(score);
});

it('samples once per clock slot, counts plans never issued, and expires detail and rollups', async () => {
  const stub = twinStub(bindings, 'forecast-retention');
  await runInDurableObject(stub, (_instance: TwinDO, ctx) => {
    const sql = ctx.storage.sql;
    const state = { ...emptyState(), headerTs: secs };
    const feed = decodeFeed(frame(secs, [vehicle(secs, 400)]));
    const tick = (clock: number, report = false) => collectForecasts(ctx.storage, {
      frame: report ? { feed, receivedAtMs: clock } : null, issuedAtMs: clock, state, published: new Set(),
      engine: null, routes, releaseId: null, deploymentId: 'test-model-build',
    });
    const size = (table: string) => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
    tick(t0, true);
    tick(t0, true);
    tick(t0 + 1, true);
    expect(size('forecast_issues')).toBe(1);
    expect(size('forecast_truth')).toBe(2);
    tick(t0 + 3 * FORECAST_SAMPLE_MS, true);
    expect(size('forecast_issues')).toBe(2);
    tick(t0 + 400_000);
    expect(size('forecast_grades')).toBe(6);
    const firstGrades = sql.exec<{ body: string }>('SELECT body FROM forecast_grades WHERE horizon = 30 ORDER BY slot LIMIT 1').one().body;
    expect(JSON.parse(firstGrades) as ForecastGrade[]).toEqual([{ reason: 'candidate-did-not-issue' }]);
    tick(t0 + FORECAST_DETAIL_KEEP_MS + 60_000);
    expect(size('forecast_truth')).toBe(0);
    expect(size('forecast_issues')).toBe(0);
    expect(size('forecast_grades')).toBe(0);
    expect(size('forecast_daily')).toBe(3);
    tick(t0 + 91 * 86_400_000);
    expect(size('forecast_daily')).toBe(0);
  });
});


it('rolls back an oversized fleet without partial truth, issues or rollups, then still expires retained rows', async () => {
  await runInDurableObject(twinStub(bindings, 'forecast-fleet-overflow'), (_instance, ctx) => {
    const feed = decodeFeed(frame(secs, Array.from({ length: 1025 }, (_, i) => ({ ...vehicle(secs, 400), vehicleId: `v${i}` }))));
    expect(() => collectForecasts(ctx.storage, { issuedAtMs: t0, frame: { feed, receivedAtMs: t0 },
      state: { ...emptyState(), headerTs: secs }, published: new Set(), engine: null, routes, releaseId: null, deploymentId: null,
    })).toThrow('forecast-fleet-limit');
    for (const table of ['forecast_issues', 'forecast_truth', 'forecast_grades', 'forecast_daily']) {
      expect(ctx.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n).toBe(0);
    }
    ctx.storage.sql.exec("INSERT INTO forecast_truth VALUES (?, '{}')", t0 - 500_000);
    collectForecasts(ctx.storage, { issuedAtMs: t0, frame: null, state: emptyState(), published: new Set(), engine: null,
      routes, releaseId: null, deploymentId: null });
    expect(ctx.storage.sql.exec('SELECT * FROM forecast_truth').toArray()).toEqual([]);
  });
});
