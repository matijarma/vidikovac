import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { activeTwin } from './active-twin';
import { TwinDO, twinStub } from '../../worker/do/twin-do';
import {
  setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinOverridesSourceForTest, setTwinRecordingBucketForTest, setTwinUpstreamForTest,
} from '../../worker/twin/seams';
import { readCheckpoint, writeCheckpoint } from '../../worker/twin/checkpoint';
import { deserializeState, serializeState } from '../../worker/twin/persist';
import { loadLearnedPartitions, touchedPartitions, writePartitions } from '../../worker/twin/learned-store';
import { parseDwellOverrides } from '../../shared/motion/dwell';
import { emptyAggregates, emptyHistogram } from '../../shared/motion/learn';
import { nodeKey } from '../../shared/motion/junction';
import { fetchDwellOverrides } from '../../worker/twin/assets';
import { corridorIndex } from './engine-fixture';
import { frame, type FrameVehicle } from './frames';
import { emptySinks, fakeBucket } from './golden-harness';
import { corridorSpec, lonLatOf, syntheticNetwork } from '../motion/synthetic-network';

const testEnv = env as unknown as Env;

// F11: two new things the twin must remember across an eviction -- the
// rolling window of measured dwells (in the checkpointed state) and the
// junction cells (the `node` partitions of the learned table) -- and one it
// must throw away, because a rebuilt rail graph renumbers the nodes exactly
// as it renumbers the edges.
const NET = syntheticNetwork(corridorSpec());
const OTHER_GRAPH = { ...NET, graphHash: 'ffffffffffffffff' };
const INDEX = corridorIndex(NET, [{ tripId: 't1a', pathId: '1_0' }]);

let twinSeq = 0;
const freshTwin = () => activeTwin(testEnv, `twin-dwell-${++twinSeq}`);

function tram(x: number, at: number): FrameVehicle {
  const { lon, lat } = lonLatOf({ x, y: 0 });
  return { vehicleId: 'v1', tripId: 't1a', routeId: '1', lon, lat, at };
}

/** An eviction: the checkpoint the alarm writes every 2 minutes, then memory gone (SQLite and R2 kept). */
const evict = (stub: DurableObjectStub<TwinDO>) =>
  runInDurableObject(stub, async (instance: TwinDO) => {
    await instance.checkpointNow();
    instance.forgetForTest();
  });

/** What the twin keeps of the two F11 tables: junction cells in the `node`
 *  partitions, and dwell samples in the checkpointed state's window. */
const f11Stored = (stub: DurableObjectStub<TwinDO>) =>
  runInDurableObject(stub, async (instance: TwinDO, state) => {
    const saved = await readCheckpoint(testEnv, instance.now());
    const window = saved?.state ? deserializeState(saved.state).dwellRecent : {};
    return {
      nodes: Object.keys(loadLearnedPartitions(state.storage.sql).nodes).length,
      recent: Object.values(window).reduce((n, samples) => n + samples.length, 0),
    };
  });

/** The storage as a flush and a checkpoint would have left it: a junction
 *  cell with four waits in ten passes, and six dwell samples inside the window. */
const seedF11 = (stub: DurableObjectStub<TwinDO>, nowSec: number) =>
  runInDurableObject(stub, async (instance: TwinDO, state) => {
    const junction = emptyAggregates();
    const hist = emptyHistogram();
    hist[20] = 4;
    junction.nodes[nodeKey(1, 3, 0)] = hist;
    junction.nodePasses[nodeKey(1, 3, 0)] = 10;
    writePartitions(state.storage, junction, touchedPartitions(junction));

    await instance.checkpointNow();
    const saved = await readCheckpoint(testEnv, instance.now());
    if (!saved?.state) throw new Error('test: the checkpoint holds no fleet');
    const fleet = deserializeState(saved.state);
    const samples: [number, number][] = [];
    for (let i = 0; i < 6; i++) samples.push([nowSec - 60 * (i + 1), 18 + i]);
    // A sample far outside the 90 minute window: it must not come back.
    samples.push([nowSec - 40_000, 300]);
    fleet.dwellRecent = { ...fleet.dwellRecent, T600: samples.sort((a, b) => a[0] - b[0]) };
    await writeCheckpoint(testEnv, { ...saved, state: serializeState(fleet) });
  });

afterEach(() => {
  setTwinUpstreamForTest(null);
  setTwinIndexSourceForTest(null);
  setTwinNetworkSourceForTest(null);
  setTwinOverridesSourceForTest(null);
  setTwinRecordingBucketForTest(null);
});

/** What the twin made of the owner's file of dwell defaults. */
const overrides = (stub: DurableObjectStub<TwinDO>) => runInDurableObject(stub, (instance: TwinDO) => {
  const { dwellOverrides, dwellOverridesError } = instance as unknown as { dwellOverrides: unknown[]; dwellOverridesError: string | null };
  return { entries: dwellOverrides.length, error: dwellOverridesError };
});

describe('TwinDO keeps the F11 tables across an eviction', () => {
  let network = NET;

  beforeEach(() => {
    network = NET;
    setTwinRecordingBucketForTest(fakeBucket(emptySinks()));
    setTwinIndexSourceForTest(async () => INDEX);
    setTwinNetworkSourceForTest(async () => network);
    setTwinOverridesSourceForTest(async () => ({ overrides: parseDwellOverrides([{ stop: 'T600', defaultSec: 45, reason: 'test: an owner number' }]), error: null }));
    // This fixture exercises dwell restoration, not future-stamp refusal.
    // Date the frame when requested so it stays fresh even in a queued suite.
    setTwinUpstreamForTest(async () => {
      const at = Math.floor(Date.now() / 1000);
      return new Response(frame(at, [tram(100, at)], []), { status: 200, headers: { etag: 'W/"g1"' } });
    });
  });

  it('restores the recent dwell window inside its own window, loads the junction cells, reads the overrides, and drops the junction cells on a rebuilt graph', async () => {
    const stub = (await freshTwin());
    await stub.publish();
    const nowSec = await runInDurableObject(stub, (instance: TwinDO) => Math.floor(instance.now() / 1000));
    await seedF11(stub, nowSec);
    expect(await f11Stored(stub)).toEqual({ nodes: 1, recent: 7 });

    // An eviction: memory gone, SQLite and the checkpoint kept. Both come
    // back, and the sample outside the window does not.
    await runInDurableObject(stub, (instance: TwinDO) => instance.forgetForTest());
    await stub.publish();
    const recent = await runInDurableObject(stub, (instance: TwinDO) => instance.dwellRecentForTest());
    expect(recent['T600']).toHaveLength(6);
    expect(recent['T600'].every(([, seconds]) => seconds < 30)).toBe(true);
    expect(await runInDurableObject(stub, (instance: TwinDO) => instance.junctionCellsForTest())).toEqual({ nodes: 1, passes: 1 });
    // The owner's file reached the engine: one entry, and the table shows it.
    expect(await overrides(stub)).toEqual({ entries: 1, error: null });

    // A rebuilt rail graph renumbers the nodes as it renumbers the edges, so
    // a wait learned for "node 1" is about a different crossing: it goes.
    network = OTHER_GRAPH;
    await evict(stub);
    await stub.publish();
    expect((await f11Stored(stub)).nodes).toBe(0);
    // Keyed by stop id: no rebuild renumbers those, so the window comes back whole.
    expect(await runInDurableObject(stub, (instance: TwinDO) => instance.dwellRecentForTest()['T600'] ?? [])).toHaveLength(6);
    expect(await runInDurableObject(stub, (instance: TwinDO) => instance.junctionCellsForTest())).toEqual({ nodes: 0, passes: 0 });
  });

  // The review's I3. A file the owner has just broken used to be logged and
  // then be indistinguishable from "no overrides written": every hand-made
  // default silently out of the planner. The twin keeps planning -- the
  // layer is optional, and a broken file may never take the twin down -- but
  // it keeps the parser's own complaint, and logs it.
  it('keeps planning when the overrides file will not parse, and says why on the tables', async () => {
    // A real read of a real malformed file, through the real parser: only
    // the ASSETS binding under it is the test's.
    const assets = {
      fetch: async () =>
        new Response(JSON.stringify([{ stop: 'T600', defaultSec: 'pola minute', reason: 'test: a broken line' }]), {
          headers: { 'content-type': 'application/json' },
        }),
    };
    setTwinOverridesSourceForTest(() => fetchDwellOverrides({ ASSETS: assets } as unknown as Env));

    const stub = (await freshTwin());
    const payload = await stub.publish();
    const read = await overrides(stub);
    expect(read.entries).toBe(0);
    expect(read.error).toContain('defaultSec');
    // And the twin is still a twin: the tram in the frame is planned on the
    // rails, off a tick that loaded both artefacts and reported a good frame.
    expect(payload.items.some((item) => item.id.startsWith('vehicle:') && item.motion !== null)).toBe(true);
    expect(await runInDurableObject(stub, (instance: TwinDO) => instance.lastReportForTest())).toMatchObject({
      outcome: 'ok',
      networkLoaded: true,
      indexLoaded: true,
    });
  });

  it('reports no error for a file that simply is not there', async () => {
    setTwinOverridesSourceForTest(() => fetchDwellOverrides({ ASSETS: { fetch: async () => new Response('', { status: 404 }) } } as unknown as Env));
    const stub = (await freshTwin());
    await stub.publish();
    expect(await overrides(stub)).toEqual({ entries: 0, error: null });
  });
});
