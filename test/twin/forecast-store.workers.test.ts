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
import type { ForecastIssue } from '../../worker/twin/forecast-measure';
import type { ForecastStore } from '../../worker/twin/forecast-store';
import { setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinRoutesSourceForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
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
  await runInDurableObject(stub, (instance: TwinDO) => {
    vi.spyOn(instance, 'now').mockImplementation(() => clock);
    // The forecast capture starts after activation, not at the deployment's first partial poll slot.
    clock -= 10_000;
    instance.setAcquisition(true);
    clock += 10_000;
  });
  const payload = await stub.publish();
  const motion = payload.items.find(item => item.id === 'vehicle:rail')!.motion as PathMotion;
  const issued = t0 + 2_300;
  const pathIdx = net.paths.findIndex(p => p.id === '1_0');
  const predicted = net.toPathPoint(pathIdx, evalPathPlan(motion.plan.map<[number, number]>(([t, s]) => [t, s]), 62.3));
  // The oldest issue still waiting for a horizon, as the twin's memory (and so its checkpoint) holds it.
  const stored = () => runInDurableObject(stub, (instance: TwinDO) => (instance as unknown as { forecast: ForecastStore }).forecast
    .toJSON().issues.sort((a, b) => a.slot - b.slot)[0].body);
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
  // An eviction keeps what the last checkpoint saved.
  await stub.checkpointNow();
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
  await stub.checkpointNow();
  await runInDurableObject(stub, (instance: TwinDO) => { instance.forgetForTest(); });
  await stub.tick();
  expect((await stub.forecastAccuracy('tram', day, day)).cells.find(c => c.horizon === 30)).toEqual(score);
});
