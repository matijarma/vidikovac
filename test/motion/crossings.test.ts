import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  APPROACH_ZONE_M,
  CORE_HOLD_M,
  CROSSINGS_PATH,
  CROSSINGS_VERSION,
  CrossingsArtefactError,
  decodeCrossings,
  EXIT_CLEAR_M,
  loadCrossings,
  pathPassages,
  touchIndex,
  traversalGapM,
  type CrossingsWire,
  type CrossingTraversal,
  type CrossingWire,
} from '../../shared/motion/crossings';
import { nodeDegrees } from '../../shared/motion/junction';
import { decodeNetwork, type GraphNetwork } from '../../shared/motion/network';
import { straight, syntheticNetwork, type SynthSpec } from './synthetic-network';

// Lane D1: one record per physical crossing, and a lookup from a place on a
// path to the one traversal of a crossing it belongs to (what lets a learner
// count at most one wait per crossing traversal). These tests hold the
// lookup to hand-built geometry and to the paired 000398 fixture. The deployed
// network/catalogue pair is checked separately and may change with the timetable.

/** A street running east (edges 0 -> 1 -> 2) with a junction at x = 500
 *  (node 1, a branch north: edge 3) and a second one 30 m on at x = 530
 *  (node 2, a branch south: edge 4). */
function twoJunctions(): SynthSpec {
  return {
    edges: [
      { from: 0, to: 1, pts: straight(0, 500) },
      { from: 1, to: 2, pts: straight(500, 530) },
      { from: 2, to: 5, pts: straight(530, 1000) },
      { from: 1, to: 3, pts: [{ x: 500, y: 0 }, { x: 500, y: 400 }] },
      { from: 2, to: 4, pts: [{ x: 530, y: 0 }, { x: 530, y: -400 }] },
    ],
    routes: [
      {
        id: '1',
        type: 0,
        paths: [
          { id: 'straight', direction: 0, edges: [0, 1, 2] },
          { id: 'north', direction: 0, edges: [0, 3] },
          { id: 'south', direction: 0, edges: [0, 1, 4] },
        ],
      },
    ],
    stops: [],
  };
}

function wireFor(net: GraphNetwork, crossings: CrossingWire[]): CrossingsWire {
  return { version: CROSSINGS_VERSION, feedVersion: net.feedVersion, graphHash: net.graphHash, sources: [], rules: {}, duplicateEdges: [], crossings, lineage: null };
}

const arm = (id: string, compass: 'N' | 'E' | 'S' | 'W', edges: [number, number][]) => ({ id, compass, street: null, label: id, edges });
const crossing = (id: string, rest: Partial<CrossingWire>): CrossingWire => ({
  id, memberHash: id, name: id.toUpperCase(), streets: [], stop: null, routes: ['1'], role: 'junction', terminus: null, at: [0, 0], extentM: 0,
  nodes: [], diamonds: [], near: [], approaches: [], exits: [], reasons: [], ...rest,
});

function twoJunctionWire(net: GraphNetwork): CrossingsWire {
  return wireFor(net, [
    crossing('xa', { nodes: [1], approaches: [arm('xa:W', 'W', [[0, 5000]])], exits: [arm('xa>E', 'E', [[1, 0]]), arm('xa>N', 'N', [[3, 0]])] }),
    crossing('xb', { nodes: [2], approaches: [arm('xb:W', 'W', [[1, 300]])], exits: [arm('xb>E', 'E', [[2, 0]]), arm('xb>S', 'S', [[4, 0]])] }),
  ]);
}

describe('crossing traversals on hand-built geometry', () => {
  const net = syntheticNetwork(twoJunctions());
  const index = decodeCrossings(twoJunctionWire(net), net);
  const pathIdx = (id: string) => net.paths.findIndex((p) => p.id === id);

  it('places one traversal per crossing, and gives the place between two to the approach of the one ahead', () => {
    const list = index.traversalsOnPath(pathIdx('straight'));
    expect(list.map((t) => t.crossingId)).toEqual(['xa', 'xb']);
    const [a, b] = list;
    expect(a).toMatchObject({ approachId: 'xa:W', exitId: 'xa>E', stopLineS: 500, clearS: 500, entryS: 500 - APPROACH_ZONE_M, onLoopPath: false, betweenTrips: false });
    // A's clearing margin would run into B's approach zone, 30 m on: A keeps
    // its conflict point and a metre, the rest is B's -- a tram queuing for
    // B is never handed to the crossing it has just cleared.
    expect(a.exitS).toBe(500 + CORE_HOLD_M);
    expect(b).toMatchObject({ approachId: 'xb:W', exitId: 'xb>E', stopLineS: 530, clearS: 530, entryS: a.exitS, exitS: 530 + EXIT_CLEAR_M });
  });

  it('names the exit a path leaves by', () => {
    expect(index.traversalsOnPath(pathIdx('north')).map((t) => [t.crossingId, t.exitId])).toEqual([['xa', 'xa>N']]);
    expect(index.traversalsOnPath(pathIdx('south')).map((t) => [t.crossingId, t.exitId])).toEqual([['xa', 'xa>E'], ['xb', 'xb>S']]);
    // A lone crossing keeps its full clearing margin.
    expect(index.traversalsOnPath(pathIdx('north'))[0].exitS).toBe(500 + EXIT_CLEAR_M);
  });

  it('maps a place on the path to at most one traversal, half-open windows', () => {
    const p = pathIdx('straight');
    expect(index.traversalAt(p, 500 - APPROACH_ZONE_M - 0.1)).toBeNull();
    expect(index.traversalAt(p, 500 - APPROACH_ZONE_M)?.crossingId).toBe('xa');
    expect(index.traversalAt(p, 500.5)?.crossingId).toBe('xa');
    expect(index.traversalAt(p, 501)?.crossingId).toBe('xb');
    expect(index.traversalAt(p, 539.9)?.crossingId).toBe('xb');
    expect(index.traversalAt(p, 540)).toBeNull();
    expect(index.traversalAt(p, Number.NaN)).toBeNull();
    expect(index.traversalAt(99, 10)).toBeNull();
  });

  it('lists what a vehicle went through between two ticks', () => {
    const p = pathIdx('straight');
    expect(index.traversalsBetween(p, 300, 520).map((t) => t.crossingId)).toEqual(['xa', 'xb']);
    expect(index.traversalsBetween(p, 520, 300).map((t) => t.crossingId)).toEqual(['xa', 'xb']);
    expect(index.traversalsBetween(p, 515, 515).map((t) => t.crossingId)).toEqual(['xb']);
    expect(index.traversalsBetween(p, 600, 900)).toEqual([]);
  });

  it('gives a stand that straddles two windows to one traversal: the one its furthest fix is in', () => {
    const p = pathIdx('straight');
    // Fixes at 498 and 506: the boundary at 501 lies between them. The tram
    // has cleared A and waits for B.
    expect(index.standOwner(p, 498, 506)?.crossingId).toBe('xb');
    expect(index.standOwner(p, 506, 498)?.crossingId).toBe('xb');
    // All in A's approach zone: A.
    expect(index.standOwner(p, 470, 490)?.crossingId).toBe('xa');
    // Reaching past every window: the last window the stand touches.
    expect(index.standOwner(p, 535, 600)?.crossingId).toBe('xb');
    expect(index.standOwner(p, 600, 700)).toBeNull();
  });

  it('knows which crossing a junction node belongs to', () => {
    expect(index.crossingOfNode(1)?.id).toBe('xa');
    expect(index.crossingOfNode(2)?.id).toBe('xb');
    expect(index.crossingOfNode(0)).toBeUndefined();
    expect(index.byId('xb')?.name).toBe('XB');
  });

  it('marks traversals between two trips: on a loop path inside its platforms, at either end of a line', () => {
    const terminus = syntheticNetwork({
      edges: [
        { from: 0, to: 1, pts: straight(0, 500) },
        { from: 1, to: 2, pts: straight(500, 1000) },
        { from: 1, to: 3, pts: [{ x: 500, y: 0 }, { x: 500, y: 300 }] },
      ],
      routes: [{ id: '1', type: 0, paths: [
        { id: 'line', direction: 0, edges: [0, 1], served: ['A', 'B'] },
        { id: 'ends-here', direction: 0, edges: [0, 2], served: ['A', 'B2'] },
        { id: 'loop:1:x', direction: -1, edges: [0, 1], served: ['L', 'F'] },
      ] }],
      stops: [
        { id: 'A', edge: 0, s: 100 }, { id: 'B', edge: 1, s: 400 }, { id: 'B2', edge: 0, s: 495 },
        { id: 'L', edge: 0, s: 450 }, { id: 'F', edge: 1, s: 100 },
      ],
    });
    const idx = decodeCrossings(wireFor(terminus, [crossing('xt', { nodes: [1] })]), terminus);
    const at = (id: string) => idx.traversalsOnPath(terminus.paths.findIndex((p) => p.id === id))[0];
    expect(at('line')).toMatchObject({ onLoopPath: false, betweenTrips: false });
    expect(at('ends-here')).toMatchObject({ onLoopPath: false, betweenTrips: true });
    expect(at('loop:1:x')).toMatchObject({ onLoopPath: true, betweenTrips: true });
  });

  it('splits a passage where the path leaves the crossing and comes back round a loop', () => {
    // A diamond where the path's edge 0 (150 m) crosses its own edge 1 at
    // 50 m: touches at arcs 100 and 200. Two metres across, the crossing's
    // traversal gap is 30 m, so the loop back is a second traversal; a
    // crossing 60 m across (gap 140 m) would hold both touches as one.
    const loop = syntheticNetwork({
      edges: [
        { from: 0, to: 1, pts: straight(0, 150) },
        { from: 1, to: 2, pts: [{ x: 150, y: 0 }, { x: 150, y: 50 }] },
      ],
      routes: [{ id: '1', type: 0, paths: [{ id: 'p', direction: 0, edges: [0, 1] }] }],
      stops: [],
    });
    const members = (extentM: number) => [{ extentM, nodes: [], diamonds: [[{ edge: 0, s: 100 }, { edge: 1, s: 50 }] as const], near: [] }];
    expect(traversalGapM(2)).toBe(30);
    expect(pathPassages(loop, touchIndex(loop, members(2)), 0).map((p) => [p.fromS, p.toS])).toEqual([[100, 100], [200, 200]]);
    expect(pathPassages(loop, touchIndex(loop, members(60)), 0).map((p) => [p.fromS, p.toS])).toEqual([[100, 200]]);
    // The diamond lies inside the edge, so the edge itself is the way in and out.
    expect(pathPassages(loop, touchIndex(loop, members(2)), 0)[0]).toMatchObject({ inEdge: 0, outEdge: 0 });
  });

  it('keeps a window for a crossing a path starts on', () => {
    // The path starts on node 1 (crossing A); B's approach zone starts there too.
    const start = syntheticNetwork({ ...twoJunctions(), routes: [{ id: '1', type: 0, paths: [{ id: 'from-a', direction: 0, edges: [1, 2] }] }] });
    const idx = decodeCrossings(twoJunctionWire(start), start);
    const [a, b] = idx.traversalsOnPath(0);
    expect(a).toMatchObject({ crossingId: 'xa', approachId: null, entryS: 0, stopLineS: 0, exitS: CORE_HOLD_M });
    expect(b).toMatchObject({ crossingId: 'xb', entryS: CORE_HOLD_M, stopLineS: 30 });
  });

  it('refuses an artefact of another version, another rail graph, a bad record, or a node in two crossings', () => {
    const wire = twoJunctionWire(net);
    expect(() => decodeCrossings({ ...wire, version: 1 }, net)).toThrow(CrossingsArtefactError);
    expect(() => decodeCrossings({ ...wire, graphHash: 'ffffffffffffffff' }, net)).toThrow(/rail graph/);
    const twice = { ...wire, crossings: [wire.crossings[0], { ...wire.crossings[1], nodes: [1, 2] }] };
    expect(() => decodeCrossings(twice, net)).toThrow(/node 1/);
    const badEdge = { ...wire, crossings: [{ ...wire.crossings[0], near: [[99, 0] as [number, number]] }] };
    expect(() => decodeCrossings(badEdge, net)).toThrow(/no edge 99/);
    // An extent the traversal gap cannot be computed from (G-6).
    const noExtent = { ...wire, crossings: [{ ...wire.crossings[0], extentM: undefined as unknown as number }] };
    expect(() => decodeCrossings(noExtent, net)).toThrow(/extent/);
    expect(() => decodeCrossings({ ...wire, crossings: [{ ...wire.crossings[0], role: 'bridge' as 'junction' }] }, net)).toThrow(/role/);
    expect(() => decodeCrossings({ ...wire, duplicateEdges: [[99, 0]] }, net)).toThrow(/duplicate edge/);
  });

  it('loads through fetch and degrades to null', async () => {
    const wire = twoJunctionWire(net);
    const ok = async (url: string | URL | Request) => {
      expect(url).toBe(CROSSINGS_PATH);
      return new Response(JSON.stringify(wire));
    };
    expect((await loadCrossings(net, ok as typeof fetch))?.crossings.length).toBe(2);
    expect(await loadCrossings(net, (async () => new Response('', { status: 404 })) as typeof fetch)).toBeNull();
    expect(await loadCrossings(net, (async () => new Response(JSON.stringify({ ...wire, graphHash: 'other' }))) as typeof fetch)).toBeNull();
  });
});

const readJSON = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

it('the deployed crossing catalogue decodes against its deployed graph and names the served release identity', () => {
  const net = decodeNetwork(readJSON('../../app/public/data/zet-network.json'));
  const wire = readJSON('../../app/public/data/zet-crossings.json') as CrossingsWire;
  const release = readJSON('../../app/public/data/transit-release.json');
  const index = decodeCrossings(wire, net);
  expect(index.graphHash).toBe(release.graphHash);
  expect(index.feedVersion).toBe(release.feedVersion);
  expect(index.crossings.length).toBeGreaterThan(0);
});

describe('the feed-000398 catalogue on its captured network', () => {
  const fixture = (name: string) => JSON.parse(gunzipSync(readFileSync(new URL(`../fixtures/networks/${name}`, import.meta.url))).toString('utf8'));
  const net = decodeNetwork(fixture('zet-network-000398.json.gz'));
  const wire = readJSON('../fixtures/crossings/catalogue-000398.json') as CrossingsWire;
  const index = decodeCrossings(wire, net);

  it('is cut from the 000398 fixture network', () => {
    expect(index.graphHash).toBe('58bec3e1a395efce');
    expect(index.feedVersion).toBe('000398');
  });

  it('puts every junction node of the rails as drawn in exactly one crossing, and no node that is one only by a duplicated edge', () => {
    const duplicates = new Set(wire.duplicateEdges.map(([dup]) => dup));
    const effective = new Map<number, number>();
    net.edges.forEach((e, i) => {
      if (duplicates.has(i)) return;
      effective.set(e.from, (effective.get(e.from) ?? 0) + 1);
      effective.set(e.to, (effective.get(e.to) ?? 0) + 1);
    });
    let phantoms = 0;
    for (const [node, degree] of nodeDegrees(net)) {
      const holders = index.crossings.filter((c) => c.nodes.includes(node));
      const real = (effective.get(node) ?? 0) > 2;
      if (degree > 2 && !real) phantoms++;
      expect(holders.length, `node ${node}`).toBe(real ? 1 : 0);
    }
    expect(phantoms).toBeGreaterThan(20);
    expect(index.duplicateEdges.size).toBe(wire.duplicateEdges.length);
  });

  it('keeps every path\'s windows ordered, disjoint and non-empty, each holding its stop line', () => {
    net.paths.forEach((path, p) => {
      const list = index.traversalsOnPath(p);
      list.forEach((t, k) => {
        expect(t.entryS).toBeGreaterThanOrEqual(0);
        expect(t.exitS).toBeLessThanOrEqual(path.len);
        expect(t.exitS).toBeGreaterThan(t.entryS);
        expect(t.entryS).toBeLessThanOrEqual(t.stopLineS);
        expect(t.stopLineS).toBeLessThanOrEqual(t.clearS);
        expect(t.clearS).toBeLessThanOrEqual(t.exitS);
        if (k > 0) expect(t.entryS).toBeGreaterThanOrEqual(list[k - 1].exitS);
      });
    });
  });

  it('leaves every approach zone at least 45 m, so a tram 45 m short of a stop line is in that crossing\'s window', () => {
    let checked = 0;
    net.paths.forEach((path, p) => {
      for (const t of index.traversalsOnPath(p)) {
        if (t.approachId === null) continue;
        if (t.entryS > 0) expect(t.stopLineS - t.entryS, `${path.id} ${t.crossingId}`).toBeGreaterThanOrEqual(45);
        if (t.stopLineS - 45 >= 0) {
          checked++;
          expect(index.traversalAt(p, t.stopLineS - 45), `${path.id} ${t.crossingId}`).toBe(t);
        }
      }
    });
    expect(checked).toBeGreaterThan(1000);
  });

  it('names the approach and the exit of every traversal that does not start or end on the crossing', () => {
    // Within a decimetre of a path's end is on it: wire positions are whole decimetres.
    net.paths.forEach((path, p) => {
      for (const t of index.traversalsOnPath(p)) {
        if (t.stopLineS > 0.1) expect(t.approachId, `${path.id} ${t.crossingId}`).not.toBeNull();
        if (t.clearS < path.len - 0.1) expect(t.exitId, `${path.id} ${t.crossingId}`).not.toBeNull();
      }
    });
  });

  it('answers a lookup exactly as a scan of the windows does', () => {
    const scan = (list: readonly CrossingTraversal[], s: number, len: number) =>
      list.find((t) => (s >= t.entryS && s < t.exitS) || (s === t.exitS && t.exitS >= len && s >= t.entryS)) ?? null;
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    let hits = 0;
    for (let k = 0; k < 5000; k++) {
      const p = Math.floor(rand() * net.paths.length);
      const s = rand() * net.paths[p].len;
      const found = index.traversalAt(p, s);
      expect(found).toBe(scan(index.traversalsOnPath(p), s, net.paths[p].len));
      if (found) hits++;
    }
    expect(hits).toBeGreaterThan(200);
  });

  it('finds every junction node a path runs through inside a window of that node\'s crossing', () => {
    net.paths.forEach((path, p) => {
      path.edges.forEach((e, k) => {
        const node = net.edges[e].to;
        const owner = index.crossingOfNode(node);
        if (!owner) return;
        const s = k + 1 < path.edges.length ? path.offsets[k + 1] : path.len;
        expect(index.traversalAt(p, s)?.crossingId, `${path.id} node ${node}`).toBe(owner.id);
      });
    });
  });

  it('flags layover: loop paths between their platforms, and every terminus-loop crossing is reached that way', () => {
    const loops = net.paths.map((path, p) => ({ path, p })).filter(({ path }) => path.direction === -1);
    expect(loops.length).toBeGreaterThan(30);
    let between = 0;
    const loopCrossingsReached = new Set<string>();
    for (const { p } of loops) for (const t of index.traversalsOnPath(p)) {
      expect(t.onLoopPath).toBe(true);
      if (!t.betweenTrips) continue;
      between++;
      if (index.crossings[t.crossing].role === 'terminus-loop') loopCrossingsReached.add(t.crossingId);
    }
    expect(between).toBeGreaterThan(20);
    const loopCrossings = index.crossings.filter((c) => c.role === 'terminus-loop');
    expect(loopCrossings.length).toBeGreaterThan(0);
    for (const c of loopCrossings) expect(loopCrossingsReached.has(c.id), c.name).toBe(true);
    // No line runs through a terminus loop on its way between two platforms.
    net.paths.forEach((path, p) => {
      if (path.direction === -1) return;
      for (const t of index.traversalsOnPath(p)) if (index.crossings[t.crossing].role === 'terminus-loop') expect(t.betweenTrips, `${path.id} ${t.crossingId}`).toBe(true);
    });
  });
});
