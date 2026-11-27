import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  APPROACH_ZONE_M,
  CROSSINGS_PATH,
  CrossingsArtefactError,
  decodeCrossings,
  EXIT_CLEAR_M,
  loadCrossings,
  pathPassages,
  touchIndex,
  traversalGapM,
  type CrossingsWire,
  type CrossingTraversal,
} from '../../shared/motion/crossings';
import { nodeDegrees } from '../../shared/motion/junction';
import { decodeNetwork, type GraphNetwork } from '../../shared/motion/network';
import { straight, syntheticNetwork, type SynthSpec } from './synthetic-network';

// Lane D1: one record per physical crossing, and a lookup from a place on a
// path to the one traversal of a crossing it belongs to (what lets a learner
// count at most one wait per crossing traversal). These tests hold the
// lookup to hand-built geometry first, then to the deployed network and the
// artefact built from it.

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

function wireFor(net: GraphNetwork, crossings: CrossingsWire['crossings']): CrossingsWire {
  return { version: 1, feedVersion: net.feedVersion, graphHash: net.graphHash, sources: [], rules: {}, crossings, lineage: null };
}

const arm = (id: string, compass: 'N' | 'E' | 'S' | 'W', edges: [number, number][]) => ({ id, compass, street: null, label: id, edges });

function twoJunctionWire(net: GraphNetwork): CrossingsWire {
  return wireFor(net, [
    {
      id: 'xa', name: 'A', streets: [], stop: null, routes: ['1'], at: [0, 0], extentM: 0, nodes: [1], diamonds: [], near: [],
      approaches: [arm('xa:W', 'W', [[0, 5000]])],
      exits: [arm('xa>E', 'E', [[1, 0]]), arm('xa>N', 'N', [[3, 0]])],
    },
    {
      id: 'xb', name: 'B', streets: [], stop: null, routes: ['1'], at: [0, 0], extentM: 0, nodes: [2], diamonds: [], near: [],
      approaches: [arm('xb:W', 'W', [[1, 300]])],
      exits: [arm('xb>E', 'E', [[2, 0]]), arm('xb>S', 'S', [[4, 0]])],
    },
  ]);
}

describe('crossing traversals on hand-built geometry', () => {
  const net = syntheticNetwork(twoJunctions());
  const index = decodeCrossings(twoJunctionWire(net), net);
  const pathIdx = (id: string) => net.paths.findIndex((p) => p.id === id);

  it('places one traversal per crossing, with the approach zone before the stop line', () => {
    const list = index.traversalsOnPath(pathIdx('straight'));
    expect(list.map((t) => t.crossingId)).toEqual(['xa', 'xb']);
    const [a, b] = list;
    expect(a).toMatchObject({ approachId: 'xa:W', exitId: 'xa>E', stopLineS: 500, clearS: 500, entryS: 500 - APPROACH_ZONE_M });
    // A's clearing margin would run past B's stop line 30 m on: it stops at
    // B's window, and B's approach zone starts where A's window ends, so no
    // place on the path belongs to both.
    expect(a.exitS).toBe(500 + EXIT_CLEAR_M);
    expect(b).toMatchObject({ approachId: 'xb:W', exitId: 'xb>E', stopLineS: 530, clearS: 530, entryS: a.exitS, exitS: 540 });
  });

  it('names the exit a path leaves by', () => {
    expect(index.traversalsOnPath(pathIdx('north')).map((t) => [t.crossingId, t.exitId])).toEqual([['xa', 'xa>N']]);
    expect(index.traversalsOnPath(pathIdx('south')).map((t) => [t.crossingId, t.exitId])).toEqual([['xa', 'xa>E'], ['xb', 'xb>S']]);
  });

  it('maps a place on the path to at most one traversal, half-open windows', () => {
    const p = pathIdx('straight');
    expect(index.traversalAt(p, 500 - APPROACH_ZONE_M - 0.1)).toBeNull();
    expect(index.traversalAt(p, 500 - APPROACH_ZONE_M)?.crossingId).toBe('xa');
    expect(index.traversalAt(p, 509.9)?.crossingId).toBe('xa');
    expect(index.traversalAt(p, 510)?.crossingId).toBe('xb');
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

  it('knows which crossing a junction node belongs to', () => {
    expect(index.crossingOfNode(1)?.id).toBe('xa');
    expect(index.crossingOfNode(2)?.id).toBe('xb');
    expect(index.crossingOfNode(0)).toBeUndefined();
    expect(index.byId('xb')?.name).toBe('B');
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

  it('refuses an artefact of another version, another rail graph, or a node in two crossings', () => {
    const wire = twoJunctionWire(net);
    expect(() => decodeCrossings({ ...wire, version: 2 }, net)).toThrow(CrossingsArtefactError);
    expect(() => decodeCrossings({ ...wire, graphHash: 'ffffffffffffffff' }, net)).toThrow(/rail graph/);
    const twice = { ...wire, crossings: [wire.crossings[0], { ...wire.crossings[1], nodes: [1, 2] }] };
    expect(() => decodeCrossings(twice, net)).toThrow(/node 1/);
    const badEdge = { ...wire, crossings: [{ ...wire.crossings[0], near: [[99, 0] as [number, number]] }] };
    expect(() => decodeCrossings(badEdge, net)).toThrow(/no edge 99/);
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

describe('crossing traversals on the deployed network', () => {
  const read = (path: string) => JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8'));
  const net = decodeNetwork(read('app/public/data/zet-network.json'));
  const index = decodeCrossings(read('app/public/data/zet-crossings.json'), net);

  it('is cut from the network it is served beside', () => {
    expect(index.graphHash).toBe(net.graphHash);
    expect(index.feedVersion).toBe(net.feedVersion);
  });

  it('puts every junction node in exactly one crossing', () => {
    for (const [node, degree] of nodeDegrees(net)) {
      const holders = index.crossings.filter((c) => c.nodes.includes(node));
      expect(holders.length, `node ${node}`).toBe(degree > 2 ? 1 : 0);
    }
  });

  it('keeps every path\'s windows ordered and disjoint, each holding its stop line', () => {
    net.paths.forEach((path, p) => {
      const list = index.traversalsOnPath(p);
      list.forEach((t, k) => {
        expect(t.entryS).toBeGreaterThanOrEqual(0);
        expect(t.exitS).toBeLessThanOrEqual(path.len);
        expect(t.entryS).toBeLessThanOrEqual(t.stopLineS);
        expect(t.stopLineS).toBeLessThanOrEqual(t.clearS);
        expect(t.clearS).toBeLessThanOrEqual(t.exitS);
        if (k > 0) expect(t.entryS).toBeGreaterThanOrEqual(list[k - 1].exitS);
      });
    });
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
    const degrees = nodeDegrees(net);
    net.paths.forEach((path, p) => {
      path.edges.forEach((e, k) => {
        const node = net.edges[e].to;
        if ((degrees.get(node) ?? 0) <= 2) return;
        const s = k + 1 < path.edges.length ? path.offsets[k + 1] : path.len;
        expect(index.traversalAt(p, s)?.crossingId, `${path.id} node ${node}`).toBe(index.crossingOfNode(node)?.id);
      });
    });
  });
});
