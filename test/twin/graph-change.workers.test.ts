import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { activeTwin } from './active-twin';
import { TwinDO, twinStub } from '../../worker/do/twin-do';
import { deserializeState, learnedGraphHash, serializeState } from '../../worker/twin/persist';
import { readCheckpoint, writeCheckpoint } from '../../worker/twin/checkpoint';
import { loadLearnedPartitions, touchedPartitions, writePartitions } from '../../worker/twin/learned-store';
import type { TwinState } from '../../worker/twin/state';
import { setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinRecordingBucketForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
import { binOf, edgeKey, emptyAggregates, emptyHistogram, stopKey, type Histogram } from '../../shared/motion/learn';
import { nodeKey } from '../../shared/motion/junction';
import type { PublishedPlan } from '../../shared/motion/hindsight';
import { corridorIndex } from './engine-fixture';
import { frame, type FrameVehicle } from './frames';
import { emptySinks, fakeBucket } from './golden-harness';
import { corridorSpec, lonLatOf, syntheticNetwork } from '../motion/synthetic-network';
import { decodeNetwork } from '../../shared/motion/network';
import { dist, toLonLat, toPlane } from '../../shared/motion/geo';
import graphBefore from '../fixtures/graph-migration/before.json';
import graphAfter from '../fixtures/graph-migration/after.json';

const testEnv = env as unknown as Env;

// F8c: the edge indices of the rail graph move whenever the builder nodes a
// crossing, so a histogram learned for "edge 137" under the old graph is
// about a different piece of track under the new one. The artefact names its
// graph (`graphHash`); the twin records the name it learned under and drops
// every edge-keyed partition when it changes. The `stop` partitions are keyed
// by stop id, which no rebuild renumbers, so they survive.
const NET = syntheticNetwork(corridorSpec());
const OTHER_GRAPH = { ...NET, graphHash: 'ffffffffffffffff' };
const INDEX = corridorIndex(NET, [{ tripId: 't1a', pathId: '1_0' }]);
const T0 = Math.floor(Date.now() / 1000) + 86_400;
const HOUR_MS = 3_600_000;

let twinSeq = 0;
const freshTwin = () => activeTwin(testEnv, `twin-graph-${++twinSeq}`);

function tram(x: number, at: number): FrameVehicle {
  const { lon, lat } = lonLatOf({ x, y: 0 });
  return { vehicleId: 'v1', tripId: 't1a', routeId: '1', lon, lat, at };
}

function histOf(seconds: number, n: number): Histogram {
  const hist = emptyHistogram();
  hist[binOf(seconds)] = n;
  return hist;
}

/** Cells in each learned table, and the graph the twin says it learned under. */
const learnedRows = (stub: DurableObjectStub<TwinDO>) =>
  runInDurableObject(stub, (_i: TwinDO, state) => {
    const stored = loadLearnedPartitions(state.storage.sql);
    return { edges: Object.keys(stored.edges).length, stops: Object.keys(stored.stops).length, graph: learnedGraphHash(state.storage.sql) };
  });

/** Junction cells in the `node` partitions, which a rebuilt graph renumbers exactly as it renumbers the edges. */
const nodeRows = (stub: DurableObjectStub<TwinDO>) =>
  runInDurableObject(stub, (_i: TwinDO, state) => Object.keys(loadLearnedPartitions(state.storage.sql).nodes).length);

/** Two edge histograms and one stop dwell, as an hourly flush would have left them. */
const seedLearned = (stub: DurableObjectStub<TwinDO>) =>
  runInDurableObject(stub, (_i: TwinDO, state) => {
    const learned = emptyAggregates();
    learned.edges[edgeKey(0, 3, 0)] = histOf(60, 4);
    learned.edges[edgeKey(1, 3, 0)] = histOf(90, 2);
    learned.stops[stopKey('A', 3, 0)] = histOf(20, 5);
    writePartitions(state.storage, learned, touchedPartitions(learned));
  });

/** One junction cell: nine passes, no wait. */
const seedJunction = (stub: DurableObjectStub<TwinDO>) =>
  runInDurableObject(stub, (_i: TwinDO, state) => {
    const learned = emptyAggregates();
    learned.nodes[nodeKey(1, 3, 0)] = emptyHistogram();
    learned.nodePasses[nodeKey(1, 3, 0)] = 9;
    writePartitions(state.storage, learned, touchedPartitions(learned));
  });

/** The fleet in the checkpoint, read without writing a new one. */
const savedFleet = (stub: DurableObjectStub<TwinDO>) =>
  runInDurableObject(stub, async (instance: TwinDO) => {
    const saved = await readCheckpoint(testEnv, instance.now());
    if (!saved?.state) throw new Error('test: the checkpoint holds no fleet');
    return deserializeState(saved.state);
  });

/** Checkpoints the object's memory, then rewrites the checkpointed fleet through `edit`. */
const editCheckpoint = (stub: DurableObjectStub<TwinDO>, edit: (fleet: TwinState) => void) =>
  runInDurableObject(stub, async (instance: TwinDO) => {
    await instance.checkpointNow();
    const saved = await readCheckpoint(testEnv, instance.now());
    if (!saved?.state) throw new Error('test: the checkpoint holds no fleet');
    const fleet = deserializeState(saved.state);
    edit(fleet);
    await writeCheckpoint(testEnv, { ...saved, state: serializeState(fleet) });
  });

/** The hour of evidence the last life had not flushed yet, as the checkpoint
 *  carries it: one edge histogram (which belongs to the graph that life ran),
 *  one junction cell (likewise) and one stop dwell (which belongs to no graph at all). */
function seedUnflushedHour(fleet: TwinState): void {
  const hist = histOf(75, 3);
  fleet.pendingLearned = {
    edges: { [edgeKey(0, 3, 0)]: hist },
    stops: { [stopKey('B', 3, 0)]: hist },
    nodes: { [nodeKey(1, 3, 0)]: hist },
    nodePasses: { [nodeKey(1, 3, 0)]: 5 },
  };
}

/** The hindsight rings the last life published, as the checkpoint carries
 *  them: several plans for the tram in view and one for a vehicle the twin
 *  no longer follows. Every one of them indexes the OLD artefact's paths. */
function seedPublished(fleet: TwinState): void {
  const plan = (headerSec: number) => ({ headerSec, plan: { on: 'path', pathIdx: 0, anchorSec: headerSec, knots: [[0, 100], [30, 400]] } }) as unknown as PublishedPlan;
  fleet.published = { v1: [plan(T0 - 30), plan(T0 - 20), plan(T0 - 10), plan(T0)], ghost: [plan(T0 - 10)] };
}

/** How many plans the fleet holds per vehicle. */
const ringsOf = (fleet: TwinState) => Object.fromEntries(Object.entries(fleet.published).map(([id, ring]) => [id, ring.length]));

/** An eviction: the checkpoint the alarm writes every 2 minutes, then memory gone (SQLite and R2 kept). */
const evict = (stub: DurableObjectStub<TwinDO>) =>
  runInDurableObject(stub, async (instance: TwinDO) => {
    await instance.checkpointNow();
    instance.forgetForTest();
  });

/** Memory gone, the checkpoint left as the test wrote it. */
const forget = (stub: DurableObjectStub<TwinDO>) => runInDurableObject(stub, (instance: TwinDO) => instance.forgetForTest());

/** The twin's own clock, so a checkpoint stays fresh and an hour can pass at once. */
const pinClock = (stub: DurableObjectStub<TwinDO>, ms: number) =>
  runInDurableObject(stub, (instance: TwinDO) => {
    vi.spyOn(instance, 'now').mockReturnValue(ms);
  });

afterEach(() => {
  setTwinUpstreamForTest(null);
  setTwinIndexSourceForTest(null);
  setTwinNetworkSourceForTest(null);
  setTwinRecordingBucketForTest(null);
});

describe('TwinDO on a rebuilt rail graph', () => {
  let network = NET;

  beforeEach(() => {
    network = NET;
    setTwinRecordingBucketForTest(fakeBucket(emptySinks()));
    setTwinIndexSourceForTest(async () => INDEX);
    setTwinNetworkSourceForTest(async () => network);
    setTwinUpstreamForTest(async () => new Response(frame(T0, [tram(100, T0)], []), { status: 200, headers: { etag: 'W/"g1"' } }));
  });

  it('restores a real Zrinjevac report onto the new graph without waiting for another feed', async () => {
    const oldNet = decodeNetwork(graphBefore);
    const newNet = decodeNetwork(graphAfter);
    const pathId = 'path:6:1:e641be7c';
    network = oldNet;
    setTwinIndexSourceForTest(async () => corridorIndex(network, [{ tripId: 't6', pathId }]));
    const [lon, lat] = toLonLat(oldNet.stops.find(s => s.name === 'Zrinjevac')!.p);
    const upstream = vi.fn(async () => new Response(frame(T0, [{ vehicleId: 'v6', tripId: 't6', routeId: '6', lon, lat, at: T0 }]), { status: 200 }));
    setTwinUpstreamForTest(upstream);
    const stub = (await freshTwin());
    await pinClock(stub, T0 * 1000);
    await stub.publish();
    network = newNet;
    await evict(stub);
    const payload = await stub.publish();
    expect(upstream).toHaveBeenCalledTimes(1);
    const item = payload.items.find(i => i.id === 'vehicle:v6')!;
    expect(item.motion && 'path' in item.motion ? item.motion.plan[0][1] : null).toBeCloseTo(8427.7, 0);
    expect(item.motion).toHaveProperty('network', newNet.graphHash);
    const [x, y] = (item.geo as { coordinates: number[] }).coordinates;
    expect(dist(toPlane(x, y), newNet.toPathPoint(0, 8427.7))).toBeLessThan(1);
  });

  it('drops the edge-keyed partitions when the graph hash changes and keeps them when it does not, keeping the stop dwells either way', async () => {
    const stub = (await freshTwin());
    await stub.publish();
    expect((await learnedRows(stub)).graph).toBe(NET.graphHash); // learned under the graph it loaded
    await seedLearned(stub);
    expect(await learnedRows(stub)).toEqual({ edges: 2, stops: 1, graph: NET.graphHash });

    // The same artefact after an eviction: nothing is thrown away.
    await evict(stub);
    await stub.publish();
    expect(await learnedRows(stub)).toEqual({ edges: 2, stops: 1, graph: NET.graphHash });

    // A rebuilt graph: the edge histograms go, the stop dwells stay.
    network = OTHER_GRAPH;
    await editCheckpoint(stub, seedUnflushedHour);
    await forget(stub);
    await stub.publish();
    expect(await learnedRows(stub)).toEqual({ edges: 0, stops: 1, graph: 'ffffffffffffffff' });
    // And what the twin plans on no longer carries the dropped edge times --
    // not from the partitions, and not from the hour the checkpoint still
    // held, whose edge keys named edges of the graph before the rebuild. Its
    // stop dwell does carry over, alongside the one the partition kept.
    const learned = await runInDurableObject(stub, (instance: TwinDO) => instance.learnedForTest());
    expect(learned.edgeKeys).toBe(0);
    expect(learned.stopKeys).toBe(2);
  });

  // The review's I1. `restore()` scrubbed the edge keys out of the live
  // aggregates but handed `saved` -- pendingLearned whole -- to `advance()`,
  // which carries it into the next state; the first flush after that cold
  // start then wrote the PREVIOUS graph's evidence straight back into the
  // storage `adoptGraph` had just emptied. The unflushed hour has to be
  // dropped where the partitions were, and the hindsight rings with it: they
  // hold plans indexed by the old artefact's path indices, which name other
  // rails now.
  it('never re-flushes the previous graph unflushed hour into the partitions it just emptied, and drops the published rings', async () => {
    const stub = (await freshTwin());
    const start = (T0 + 2) * 1000;
    await pinClock(stub, start);
    await stub.publish();
    await seedLearned(stub);
    await seedJunction(stub);
    await editCheckpoint(stub, (fleet) => {
      seedUnflushedHour(fleet);
      seedPublished(fleet);
    });
    expect(ringsOf(await savedFleet(stub))).toEqual({ v1: 4, ghost: 1 });
    expect(await nodeRows(stub)).toBe(1);

    // A rebuilt graph and a cold start a minute later, off the checkpoint.
    network = OTHER_GRAPH;
    await forget(stub);
    const restart = start + 60_000;
    await pinClock(stub, restart);
    await stub.publish();
    expect(await runInDurableObject(stub, (instance: TwinDO) => instance.lastReportForTest())).toMatchObject({ outcome: 'unchanged', cold: true });

    // The rings: what comes out of the restore is only what this life
    // published, one plan for the tram in view and nothing for the ghost.
    await runInDurableObject(stub, (instance: TwinDO) => instance.checkpointNow());
    expect(ringsOf(await savedFleet(stub))).toEqual({ v1: 1 });

    // The hour's flush: this life's first alarm starts its hour, and the
    // first alarm of the next hour writes what the hour touched.
    await runInDurableObject(stub, (instance: TwinDO) => instance.alarm());
    await pinClock(stub, (Math.floor(restart / HOUR_MS) + 1) * HOUR_MS + 2_000);
    await runInDurableObject(stub, (instance: TwinDO) => instance.alarm());
    expect((await runInDurableObject(stub, (instance: TwinDO) => instance.lastReportForTest()))?.learnedFlushed).toBe(true);

    // The edge and node partitions adoptGraph emptied stay empty; the stop
    // dwells -- keyed by a platform id no rebuild renumbers -- keep the
    // partition's cell and gain the one the unflushed hour carried.
    const rows = await learnedRows(stub);
    expect(rows.edges).toBe(0);
    expect(await nodeRows(stub)).toBe(0);
    expect(rows.stops).toBe(2);
    expect(rows.graph).toBe('ffffffffffffffff');
    expect(await runInDurableObject(stub, (instance: TwinDO) => instance.junctionCellsForTest())).toEqual({ nodes: 0, passes: 0 });
  });
});
