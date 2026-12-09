import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { activeTwin } from './active-twin';
import { TwinDO, twinStub } from '../../worker/do/twin-do';
import { readCheckpoint } from '../../worker/twin/checkpoint';
import { loadLearnedPartitions } from '../../worker/twin/learned-store';
import { deserializeState } from '../../worker/twin/persist';
import { setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinRecordingBucketForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
import { isEmptyAggregates } from '../../shared/motion/learn';
import { evalPathPlan } from '../../shared/motion/plan';
import type { PathMotion } from '../../shared/motion/wire';
import { corridorIndex } from './engine-fixture';
import { frame, type FrameTrip, type FrameVehicle } from './frames';
import { emptySinks, fakeBucket } from './golden-harness';
import { simulate, type SimFrame, type Simulation } from '../motion/simulator';
import { corridorSpec, syntheticNetwork } from '../motion/synthetic-network';

const testEnv = env as unknown as Env;

// C1 in the Durable Object: evidence accumulates tick by tick in memory,
// reaches SQLite as the partitions it touched on the first alarm of a new
// hour (never one row per event, never on an ordinary tick), survives an
// eviction (a restore rebuilds the learned provider from the partitions plus
// the unflushed hour the checkpoint carries), and the plans published after
// that run on the learned times, not the timetable the twin was handed.
const NET = syntheticNetwork(corridorSpec());

// A day ahead of the real clock: the alarms the twin arms around T0 are then
// always in the future, so miniflare never fires one on its own mid-test.
// The run starts eight minutes before an hour, so the hour turns inside it.
const HOUR_S = 3600;
const NEXT_HOUR = (Math.floor(Date.now() / 1000 / HOUR_S) + 25) * HOUR_S;
const T0 = NEXT_HOUR - 480;

let twinSeq = 0;
const freshTwin = () => activeTwin(testEnv, `twin-learn-${++twinSeq}`);

async function pinClock(stub: DurableObjectStub<TwinDO>, ms: number): Promise<void> {
  await runInDurableObject(stub, (instance: TwinDO) => {
    vi.spyOn(instance, 'now').mockReturnValue(ms);
  });
}

/** The simulator's frames as ZET's protobuf, for the twin's upstream. */
function bytesOf(sim: Simulation, simFrame: SimFrame): Uint8Array {
  const routeOf = new Map(sim.trams.map((t) => [t.tripId, t.routeId]));
  const vehicles: FrameVehicle[] = simFrame.fixes.map((f) => ({ vehicleId: f.id, tripId: f.tripId, routeId: f.routeId, lat: f.lat, lon: f.lon, at: f.atSec }));
  const trips: FrameTrip[] = simFrame.updates.map((u) => ({ tripId: u.tripId, routeId: routeOf.get(u.tripId)!, stops: [{ seq: 1, stopId: u.stopId, time: u.timeSec, delay: 0 }] }));
  return frame(simFrame.headerSec, vehicles, trips);
}

afterEach(() => {
  setTwinUpstreamForTest(null);
  setTwinIndexSourceForTest(null);
  setTwinNetworkSourceForTest(null);
  setTwinRecordingBucketForTest(null);
});

describe('TwinDO learning', () => {
  // Twenty trams half a minute apart at 10 m/s for ten minutes: the first
  // clear the 1500 m trunk long before the end, so its edge gathers the
  // samples the wrapper needs before it speaks, and the last are still on
  // it when the run ends, to be planned on what was learned. The timetable
  // says 5 m/s.
  const sim = simulate(NET, ['1_0'], {
    trams: 20,
    headwaySec: 30,
    cruiseMs: 10,
    dwellSec: 20,
    noiseM: 8,
    refreshP: 2 / 3,
    latencyMinSec: 2,
    latencyMaxSec: 10,
    tickSec: 10,
    durationSec: 600,
    seed: 3,
    startSec: T0,
  });
  const INDEX = corridorIndex(NET, sim.trams.map((t) => ({ tripId: t.tripId, pathId: t.shapeId })));
  for (const pattern of INDEX.patterns) pattern.sched = pattern.sched.map((row) => row.map((s) => s * 2));

  beforeEach(() => {
    setTwinRecordingBucketForTest(fakeBucket(emptySinks()));
    setTwinIndexSourceForTest(async () => INDEX);
    setTwinNetworkSourceForTest(async () => NET);
  });

  it('accumulates evidence, flushes on the first alarm of a new hour, keeps what it learned across an eviction, and plans on it', async () => {
    let i = 0;
    setTwinUpstreamForTest(async () => new Response(bytesOf(sim, sim.frames[Math.min(i++, sim.frames.length - 1)]), { status: 200, headers: { etag: `W/"f${i}"` } }));
    const stub = (await freshTwin());
    const flushedAt: number[] = [];
    let learnedEdges = 0;
    // The alarm's path, a tick per frame two seconds after its header.
    for (const simFrame of sim.frames) {
      await pinClock(stub, (simFrame.headerSec + 2) * 1000);
      const report = (await runInDurableObject(stub, async (instance: TwinDO) => {
        await instance.alarm();
        return instance.lastReportForTest();
      }))!;
      expect(report.outcome).not.toBe('deferred'); // every alarm fetched its frame
      if (report.learnedFlushed) flushedAt.push(simFrame.headerSec);
      learnedEdges += report.learned.edges;
    }
    expect(learnedEdges).toBeGreaterThan(20);
    // Ten minutes with one hour boundary in them: one flush, on the first
    // alarm of the new hour, and none on any ordinary tick.
    expect(flushedAt).toEqual([NEXT_HOUR]);
    const rows = await runInDurableObject(stub, (_i: TwinDO, state) => {
      const stored = loadLearnedPartitions(state.storage.sql);
      return { edges: Object.keys(stored.edges).length, stops: Object.keys(stored.stops).length };
    });
    expect(rows.edges).toBeGreaterThan(0);
    expect(rows.stops).toBeGreaterThan(0);

    // An eviction: the checkpoint carries the evidence of the two minutes
    // since the flush, then memory is gone; SQLite and R2 stay.
    const pending = await runInDurableObject(stub, async (instance: TwinDO) => {
      await instance.checkpointNow();
      const saved = await readCheckpoint(testEnv, instance.now());
      instance.forgetForTest();
      return saved?.state ? deserializeState(saved.state).pendingLearned : null;
    });
    expect(pending).not.toBeNull();
    expect(isEmptyAggregates(pending!)).toBe(false);

    // The restored twin plans on the learned trunk.
    const last = sim.frames[sim.frames.length - 1];
    await pinClock(stub, (last.headerSec + 4) * 1000);
    const payload = await stub.publish();
    const learned = await runInDurableObject(stub, (instance: TwinDO) => instance.learnedForTest());
    expect(learned.edgeKeys).toBeGreaterThanOrEqual(rows.edges); // the partitions plus the hour the checkpoint carried
    expect(learned.edgeMedians[0]).toBeGreaterThan(150 * 0.8); // the 1500 m trunk at 10 m/s
    expect(learned.edgeMedians[0]).toBeLessThan(150 * 1.2);
    // A tram still on the trunk plans its moving stretches at the learned 10 m/s, not the timetable's
    // 5 m/s: the fastest knot-to-knot speed on the trunk (the first stretch aside, which reconciles the
    // fix) lies well above the timetable. The ordering law knots plans finely, so speeds, not stretches.
    let fastest = 0;
    for (const item of payload.items) {
      if (!item.id.startsWith('vehicle:') || !item.motion || !('path' in item.motion)) continue;
      const knots = (item.motion as PathMotion).plan;
      for (let k = 1; k + 1 < knots.length; k++) {
        const [t0, s0] = knots[k];
        const [t1, s1] = knots[k + 1];
        if (s1 >= 1500 || s1 - s0 < 50 || t1 - t0 <= 0) continue;
        fastest = Math.max(fastest, (s1 - s0) / (t1 - t0));
      }
    }
    expect(fastest).toBeGreaterThan(7.5);
    expect(evalPathPlan((payload.items.find((item) => item.motion && 'path' in item.motion)!.motion as PathMotion).plan as [number, number][], 0)).toBeGreaterThanOrEqual(0);
  }, 120_000);
});
