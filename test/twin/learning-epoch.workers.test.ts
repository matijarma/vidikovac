import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { TwinDO, twinStub } from '../../worker/do/twin-do';
import { activateLearningBaseline, kvMarker } from '../../worker/twin/learning-baseline';
import { setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
import { histogramCount, parseHistogram, type Histogram } from '../../shared/motion/learn';
import { corridorIndex } from './engine-fixture';
import { frame, type FrameTrip, type FrameVehicle } from './frames';
import { simulate, type SimFrame, type Simulation } from '../motion/simulator';
import { corridorSpec, syntheticNetwork } from '../motion/synthetic-network';

const testEnv = env as unknown as Env;

// The learner after an activation is the same learner, starting its node and
// dwell knowledge from nothing: every dwell sample and junction pass in the
// live tables and the unflushed minute after the activation is one the
// twin measured after it, and the archive holds what came before.
const NET = syntheticNetwork(corridorSpec());
const T0 = Math.floor(Date.now() / 1000) + 86_400;

function bytesOf(sim: Simulation, simFrame: SimFrame): Uint8Array {
  const routeOf = new Map(sim.trams.map((t) => [t.tripId, t.routeId]));
  const vehicles: FrameVehicle[] = simFrame.fixes.map((f) => ({ vehicleId: f.id, tripId: f.tripId, routeId: f.routeId, lat: f.lat, lon: f.lon, at: f.atSec }));
  const trips: FrameTrip[] = simFrame.updates.map((u) => ({ tripId: u.tripId, routeId: routeOf.get(u.tripId)!, stops: [{ seq: 1, stopId: u.stopId, time: u.timeSec, delay: 0 }] }));
  return frame(simFrame.headerSec, vehicles, trips);
}

const sim = simulate(NET, ['1_0'], {
  trams: 20, headwaySec: 30, cruiseMs: 10, dwellSec: 20, noiseM: 8, refreshP: 2 / 3,
  latencyMinSec: 2, latencyMaxSec: 10, tickSec: 10, durationSec: 600, seed: 3, startSec: T0,
});
const INDEX = corridorIndex(NET, sim.trams.map((t) => ({ tripId: t.tripId, pathId: t.shapeId })));

const sum = (hists: Histogram[]) => hists.reduce((n, h) => n + histogramCount(h), 0);

afterEach(() => {
  setTwinUpstreamForTest(null);
  setTwinIndexSourceForTest(null);
  setTwinNetworkSourceForTest(null);
});

describe('TwinDO learning across a learning-baseline activation', () => {
  beforeEach(() => {
    setTwinIndexSourceForTest(async () => INDEX);
    setTwinNetworkSourceForTest(async () => NET);
  });

  it('keeps learning in the new epoch, and the live node/dwell evidence is exactly what was measured after the activation', async () => {
    let i = 0;
    setTwinUpstreamForTest(async () => new Response(bytesOf(sim, sim.frames[Math.min(i++, sim.frames.length - 1)]), { status: 200, headers: { etag: `W/"f${i}"` } }));
    const stub = twinStub(testEnv, 'twin-learning-epoch');
    const half = Math.floor(sim.frames.length / 2);
    let dwellsAfter = 0, passesAfter = 0, dwellsBefore = 0;
    for (const [n, simFrame] of sim.frames.entries()) {
      await runInDurableObject(stub, (instance: TwinDO) => { vi.spyOn(instance, 'now').mockReturnValue((simFrame.headerSec + 2) * 1000); });
      if (n === half) {
        // Activate on the object's real storage and key-value marker, then
        // restart it: the cold learner reads only what the epoch kept.
        await runInDurableObject(stub, (instance: TwinDO, state) => {
          activateLearningBaseline(state.storage, kvMarker(state.storage), instance.now(), { receipt: '{"test":true}', requestKey: crypto.randomUUID() });
          instance.forgetForTest();
          vi.spyOn(instance, 'now').mockReturnValue((simFrame.headerSec + 2) * 1000);
        });
      }
      const report = n === 0 ? (await stub.publish(), await runInDurableObject(stub, (instance: TwinDO) => instance.lastReportForTest()))! : await stub.tick();
      if (n >= half) { dwellsAfter += report.learned.dwells; passesAfter += report.learned.passes; }
      else dwellsBefore += report.learned.dwells;
    }
    expect(dwellsBefore).toBeGreaterThan(0);
    expect(dwellsAfter).toBeGreaterThan(0);

    const stored = await runInDurableObject(stub, (_i: TwinDO, state) => {
      const sql = state.storage.sql;
      const row = JSON.parse(sql.exec<{ body: string }>('SELECT body FROM state ORDER BY tick_at DESC LIMIT 1').one().body) as {
        learningEpoch?: number; pendingLearned: { stops: Record<string, Histogram>; nodePasses: Record<string, number> };
      };
      return {
        epoch: row.learningEpoch,
        liveDwells: sum(sql.exec<{ hist: string }>('SELECT hist FROM stop_dwell').toArray().map((r) => parseHistogram(r.hist))) + sum(Object.values(row.pendingLearned.stops)),
        livePasses: sql.exec<{ n: number }>('SELECT coalesce(sum(passes), 0) AS n FROM node_wait').one().n + Object.values(row.pendingLearned.nodePasses).reduce((a, b) => a + b, 0),
        // The archive: the flushed histograms plus the unflushed minute inside the newest archived state body.
        archivedDwells: sum(sql.exec<{ hist: string }>('SELECT hist FROM legacy_learning_stop_dwell').toArray().map((r) => parseHistogram(r.hist)))
          + sum(Object.values((JSON.parse(sql.exec<{ body: string }>(
            'SELECT s.body FROM legacy_learning_state_refs r JOIN legacy_learning_state s ON s.id = r.archive_id ORDER BY r.original_tick DESC LIMIT 1').one().body) as {
            pendingLearned: { stops: Record<string, Histogram> } }).pendingLearned.stops)),
        quarantines: sql.exec<{ n: number }>('SELECT count(*) AS n FROM learning_quarantines').one().n,
      };
    });
    expect(stored.epoch).toBe(1);
    expect(stored.quarantines).toBe(1);
    expect(stored.liveDwells).toBe(dwellsAfter);
    expect(stored.livePasses).toBe(passesAfter);
    expect(stored.archivedDwells).toBe(dwellsBefore);
    // And the learner in memory agrees with its tables.
    const learned = await runInDurableObject(stub, (instance: TwinDO) => instance.learnedForTest());
    expect(learned.stopKeys).toBeGreaterThan(0);
  }, 60_000);

  it('keeps the epoch and its evidence across a calendar-only index change, and lets a rebuilt graph drop only its own edge and node rows', async () => {
    const T = T0 + 7200;
    const { lon, lat } = sim.frames.find((f) => f.fixes.length > 0)!.fixes[0];
    setTwinUpstreamForTest(async () => new Response(frame(T, [{ vehicleId: 'v1', tripId: sim.trams[0].tripId, routeId: '1', lon, lat, at: T }], []), { status: 200 }));
    let index = INDEX, network = NET;
    setTwinIndexSourceForTest(async () => index);
    setTwinNetworkSourceForTest(async () => network);
    const stub = twinStub(testEnv, 'twin-epoch-graph');
    const pin = () => runInDurableObject(stub, (instance: TwinDO) => { vi.spyOn(instance, 'now').mockReturnValue((T + 2) * 1000); });
    await pin();
    await stub.publish();
    const epochEvidence = (state: DurableObjectState) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO edge_time VALUES (0, 3, 0, '[1]', 1)");
      state.storage.sql.exec("INSERT OR REPLACE INTO stop_dwell VALUES ('A', 3, 0, '[1]', 1)");
      state.storage.sql.exec("INSERT OR REPLACE INTO node_wait VALUES (1, 3, 0, '[1]', 1, 4)");
    };
    await runInDurableObject(stub, (instance: TwinDO, state) => {
      activateLearningBaseline(state.storage, kvMarker(state.storage), instance.now(), { receipt: '{"test":true}', requestKey: crypto.randomUUID() });
      epochEvidence(state);
    });
    const rows = () => runInDurableObject(stub, (_i: TwinDO, state) => ({
      edges: state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM edge_time').one().n,
      stops: state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM stop_dwell').one().n,
      nodes: state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM node_wait').one().n,
      quarantines: state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM learning_quarantines').one().n,
      epoch: (JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'learning:baseline:v1'").one().value) as { epoch: number }).epoch,
    }));
    const restart = async () => { await runInDurableObject(stub, (instance: TwinDO) => instance.forgetForTest()); await pin(); await stub.publish(); };
    // A new timetable on the same rail graph: nothing is dropped, nothing quarantined.
    index = { ...INDEX, feedVersion: 'calendar-only-change' };
    await restart();
    expect(await rows()).toEqual({ edges: 1, stops: 1, nodes: 1, quarantines: 1, epoch: 1 });
    // A rebuilt graph: the edge and node rows of the old graph go, stop dwell and the epoch stay.
    network = { ...NET, graphHash: 'ffffffffffffffff' };
    await restart();
    expect(await rows()).toEqual({ edges: 0, stops: 1, nodes: 0, quarantines: 1, epoch: 1 });
  }, 60_000);
});
