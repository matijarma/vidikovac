import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as core from '../../scripts/crossings-core';
import { buildCrossings, deriveCrossings, MAX_EXTENT_M, REVIEW_PLACES, reviewText, serialise, shortStreet, type CrossingsOverrides } from '../../scripts/crossings-core';
import { main } from '../../scripts/build-crossings.mjs';
import { decodeCrossings, type CrossingsWire } from '../../shared/motion/crossings';
import { dist, type XY } from '../../shared/motion/geo';
import { JUNCTION_ZONE_M, junctionsOnPath, nodeDegrees } from '../../shared/motion/junction';
import { decodeNetwork } from '../../shared/motion/network';
import { straight, syntheticNetwork, type SynthSpec } from '../motion/synthetic-network';

// Lane D1's generator: physical crossings cut from the deployed rail network,
// deterministic, with content-derived ids, one crossing for the audit's
// eight-node Zagrepčanka stand, and names people recognise.

const text = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const networkWire = JSON.parse(text('app/public/data/zet-network.json'));
const streetsWire = JSON.parse(text('app/public/data/streets-geo.json'));
const overrides = JSON.parse(text('scripts/crossings-overrides.json')) as CrossingsOverrides;
const committedText = text('app/public/data/zet-crossings.json');
const committed = JSON.parse(committedText) as CrossingsWire;
const build = (extra: { network?: unknown; previous?: unknown; streets?: unknown } = {}) =>
  buildCrossings({ network: networkWire, streets: streetsWire, overrides, previous: committed, ...extra });

describe('build-crossings on the deployed network', () => {
  const result = build();
  const net = result.net;
  const index = decodeCrossings(result.wire, net);

  it('rebuilds the committed artefact byte for byte, every time', () => {
    expect(serialise(result.wire)).toBe(committedText);
    expect(serialise(build().wire)).toBe(committedText);
  });

  it('writes what the CLI reads from the repo', async () => {
    const out = await main({ core, write: false, review: true, log: () => {} });
    expect(out.text).toBe(committedText);
    for (const place of REVIEW_PLACES) expect(out.review).toContain(`== ${place.label}`);
  });

  it('derives ids from coordinates, so renumbering the nodes changes none of them', () => {
    const top = Math.max(...networkWire.edges.from, ...networkWire.edges.to);
    const renumbered = {
      ...networkWire,
      edges: { ...networkWire.edges, from: networkWire.edges.from.map((n: number) => top - n), to: networkWire.edges.to.map((n: number) => top - n) },
    };
    const again = build({ network: renumbered }).wire;
    expect(again.crossings.map((c) => c.id)).toEqual(result.wire.crossings.map((c) => c.id));
    expect(again.crossings.map((c) => c.name)).toEqual(result.wire.crossings.map((c) => c.name));
    expect(again.crossings[0].nodes).toEqual(result.wire.crossings[0].nodes.map((n) => top - n).sort((a, b) => a - b));
  });

  it('records which ids changed when the rail graph did, and keeps that record over a rebuild of the same graph', () => {
    const first = result.wire.crossings[0];
    const previous: CrossingsWire = {
      ...committed,
      graphHash: 'feedfacefeedface',
      crossings: [
        { ...committed.crossings[0], id: 'xold0000001' },
        ...committed.crossings.slice(1),
        { ...committed.crossings[1], id: 'xgone000002', at: [16.2, 45.9] },
      ],
      lineage: null,
    };
    const lineage = build({ previous }).wire.lineage;
    expect(lineage).toEqual({
      fromGraphHash: 'feedfacefeedface',
      kept: committed.crossings.length - 1,
      added: [],
      removed: ['xgone000002'],
      replaced: [{ from: ['xold0000001'], to: [first.id] }],
    });
    expect(build({ previous: { ...committed, lineage } }).wire.lineage).toEqual(lineage);
    expect(build({ previous: null }).wire.lineage).toBeNull();
  });

  it('holds the audit\'s Zagrepčanka stand to one crossing and one traversal', () => {
    // The audit (codex-audit.md 3) put one simulated 40 s stand near
    // Zagrepčanka inside the 60 m zones of eight junction nodes spanning
    // 32 m. Wherever a single learner zone holds several junction nodes near
    // the Zagrepčanka platforms, they must be one crossing, and every stand
    // short of any of them one traversal.
    const platforms = net.stops.filter((s) => s.name === 'Zagrepčanka' && (s.onEdge?.length ?? 0) > 0);
    expect(platforms.length).toBeGreaterThan(0);
    const centre: XY = { x: platforms.reduce((a, s) => a + s.p.x, 0) / platforms.length, y: platforms.reduce((a, s) => a + s.p.y, 0) / platforms.length };
    let most = 0;
    net.paths.forEach((path, p) => {
      const near = junctionsOnPath(net, p).filter((j) => dist(net.toPathPoint(p, j.s), centre) <= 200);
      for (const first of near) {
        const zone = near.filter((j) => j.s >= first.s && j.s <= first.s + JUNCTION_ZONE_M);
        if (zone.length < 2) continue;
        most = Math.max(most, zone.length);
        const ids = new Set(zone.map((j) => index.crossingOfNode(j.node)?.id));
        expect(ids.size, `${path.id} nodes ${zone.map((j) => j.node).join(',')}`).toBe(1);
        const stands = new Set(zone.map((j) => index.traversalAt(p, j.s - 1)));
        expect(stands.size, `${path.id}`).toBe(1);
        expect([...stands][0]?.crossingId).toBe([...ids][0]);
      }
    });
    expect(most).toBeGreaterThanOrEqual(6);
  });

  it.skipIf(networkWire.graphHash !== 'b0ac946be55f8f79')('reproduces the audit\'s exact eight nodes on feed 000396 as one crossing', () => {
    const p = net.paths.findIndex((path) => path.id === '13_30');
    const eight = [92, 93, 94, 95, 96, 173, 174, 175];
    const arcs = junctionsOnPath(net, p).filter((j) => eight.includes(j.node));
    expect(arcs.map((j) => j.node).sort((a, b) => a - b)).toEqual(eight);
    expect(arcs[arcs.length - 1].s - arcs[0].s).toBeLessThan(JUNCTION_ZONE_M);
    const crossing = index.crossingOfNode(92)!;
    expect(crossing.name).toBe('Savska / Vukovarska');
    for (const node of eight) expect(index.crossingOfNode(node)).toBe(crossing);
    const traversal = index.traversalAt(p, arcs[0].s - 20);
    for (const j of arcs) expect(index.traversalAt(p, j.s)).toBe(traversal);
  });

  it('puts every junction node in exactly one crossing', () => {
    const count = new Map<number, number>();
    for (const c of result.wire.crossings) for (const n of c.nodes) count.set(n, (count.get(n) ?? 0) + 1);
    for (const [node, degree] of nodeDegrees(net)) expect(count.get(node) ?? 0, `node ${node}`).toBe(degree > 2 ? 1 : 0);
  });

  it('keeps every crossing within 60 m unless the overrides say why it is one place', () => {
    for (const c of result.wire.crossings.filter((x) => x.extentM > MAX_EXTENT_M)) {
      const wide = result.report.wide.find((w) => w.id === c.id);
      expect(wide?.reason, c.name).not.toBe('no exception');
      expect(wide?.reason.length, c.name).toBeGreaterThan(40);
      expect(overrides.extentExceptions?.some((x) => x.reason === wide?.reason)).toBe(true);
    }
    expect(result.report.wide.length).toBeLessThanOrEqual(1);
    expect(result.report.problems).toEqual([]);
    expect(result.report.warnings).toEqual([]);
    expect(result.report.interleaved).toEqual([]);
  });

  it('gives every crossing a unique display name people can read', () => {
    const names = result.wire.crossings.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name.trim()).toBe(name);
      expect(name).not.toMatch(/^Raskrižje x/);
      expect(name).not.toMatch(/\bUlica grada Vukovara\b/);
    }
    expect(names).toEqual(expect.arrayContaining(['Savska / Vukovarska', 'Trg bana Jelačića', 'Branimirova / Držićeva', 'Savska / Vodnikova / Jukićeva']));
  });

  it('gives every crossing a path traverses its approaches and exits, with unique ids', () => {
    const ids = new Set<string>();
    for (const c of result.wire.crossings) {
      if (c.routes.length === 0) continue;
      expect(c.approaches.length + c.exits.length, c.name).toBeGreaterThan(0);
      for (const a of [...c.approaches, ...c.exits]) {
        expect(ids.has(a.id), a.id).toBe(false);
        ids.add(a.id);
        expect(a.id.startsWith(c.id)).toBe(true);
        expect(a.edges.length).toBeGreaterThan(0);
      }
    }
  });

  it('prints a review for the eight places the geometry reviewer asked for', () => {
    const review = reviewText(result);
    for (const place of REVIEW_PLACES) {
      const section = review.split(`== ${place.label}`)[1]?.split('\n== ')[0] ?? '';
      expect(section, place.label).toMatch(/ x[0-9a-f]{10} {2}"/);
    }
  });
});

describe('the clustering rule on hand-built geometry', () => {
  const derive = (spec: SynthSpec) => deriveCrossings(syntheticNetwork(spec), {});
  const route = (edges: number[][]) => [{ id: '1', type: 0 as const, paths: edges.map((e, i) => ({ id: `p${i}`, direction: 0 as const, edges: e })) }];
  const north = (x: number, y: number) => [{ x, y }, { x, y: y + 300 }];
  const south = (x: number, y: number) => [{ x, y }, { x, y: y - 300 }];

  it('keeps junctions on two streets 25 m apart apart when no rails join them, and joins them when a curve does', () => {
    const edges = [
      { from: 0, to: 1, pts: straight(0, 500, 0) },
      { from: 1, to: 2, pts: straight(500, 1000, 0) },
      { from: 1, to: 3, pts: north(500, 0) },
      { from: 4, to: 5, pts: straight(0, 500, -25) },
      { from: 5, to: 6, pts: straight(500, 1000, -25) },
      { from: 5, to: 7, pts: south(500, -25) },
    ];
    const apart = derive({ edges, routes: route([[0, 1], [0, 2], [3, 4], [3, 5]]), stops: [] });
    expect(apart.wire.crossings.map((c) => c.nodes)).toEqual(expect.arrayContaining([[1], [5]]));
    expect(apart.wire.crossings).toHaveLength(2);
    const joined = derive({ edges: [...edges, { from: 1, to: 5, pts: [{ x: 500, y: 0 }, { x: 500, y: -25 }] }], routes: route([[0, 1], [0, 6, 4]]), stops: [] });
    expect(joined.wire.crossings.map((c) => c.nodes)).toEqual([[1, 5]]);
  });

  it('joins the switches of a street\'s two tracks 6 m apart even with no curve between them', () => {
    const spec: SynthSpec = {
      edges: [
        { from: 0, to: 1, pts: straight(0, 500, 0) },
        { from: 1, to: 2, pts: straight(500, 1000, 0) },
        { from: 1, to: 3, pts: north(500, 0) },
        { from: 4, to: 5, pts: [{ x: 1000, y: 6 }, { x: 503, y: 6 }] },
        { from: 5, to: 6, pts: [{ x: 503, y: 6 }, { x: 0, y: 6 }] },
        { from: 7, to: 5, pts: [{ x: 503, y: 306 }, { x: 503, y: 6 }] },
      ],
      routes: route([[0, 1], [3, 4]]),
      stops: [],
    };
    const result = derive(spec);
    expect(result.wire.crossings.map((c) => c.nodes)).toEqual([[1, 5]]);
  });

  it('finds a diamond where two tracks cross at grade, and none where two drawings brush at 10 degrees', () => {
    const square = derive({
      edges: [
        { from: 0, to: 1, pts: straight(0, 200, 0) },
        { from: 2, to: 3, pts: [{ x: 100, y: -100 }, { x: 100, y: 100 }] },
      ],
      routes: route([[0], [1]]),
      stops: [],
    });
    expect(square.wire.crossings).toHaveLength(1);
    expect(square.wire.crossings[0]).toMatchObject({ nodes: [], diamonds: [[0, 1000, 1, 1000]] });
    const t = Math.tan((10 * Math.PI) / 180) * 100;
    const shallow = derive({
      edges: [
        { from: 0, to: 1, pts: straight(0, 200, 0) },
        { from: 2, to: 3, pts: [{ x: 0, y: -t }, { x: 200, y: t }] },
      ],
      routes: route([[0], [1]]),
      stops: [],
    });
    expect(shallow.wire.crossings).toEqual([]);
  });

  it('splits a chain of switches wider than 60 m into crossings no wider than that', () => {
    const xs = [400, 425, 450, 475, 500];
    const edges = [{ from: 0, to: 1, pts: straight(0, 400) }];
    xs.forEach((x, k) => {
      edges.push({ from: k + 1, to: k + 2, pts: straight(x, k + 1 < xs.length ? xs[k + 1] : 1000) });
      edges.push({ from: k + 1, to: 100 + k, pts: north(x, 0) });
    });
    const result = derive({ edges, routes: route([[0, 1, 3, 5, 7, 9]]), stops: [] });
    expect(result.report.split).toHaveLength(1);
    expect(result.report.problems).toEqual([]);
    expect(result.wire.crossings.length).toBeGreaterThan(1);
    for (const c of result.wire.crossings) expect(c.extentM).toBeLessThanOrEqual(MAX_EXTENT_M);
    expect(result.wire.crossings.flatMap((c) => c.nodes).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it('shortens street names the way people say them', () => {
    expect(shortStreet('Savska cesta')).toBe('Savska');
    expect(shortStreet('Draškovićeva ulica')).toBe('Draškovićeva');
    expect(shortStreet('Ilica')).toBe('Ilica');
    expect(shortStreet('Ulica Ivana Gundulića')).toBe('Ulica Ivana Gundulića');
    expect(shortStreet('Ulica grada Vukovara', overrides.streetShort)).toBe('Vukovarska');
  });
});
