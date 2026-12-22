import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import * as core from '../../scripts/crossings-core';
import {
  buildCrossings,
  deriveCrossings,
  MAX_EXTENT_M,
  REVIEW_PLACES,
  reviewText,
  serialise,
  shortStreet,
  STARVED_ZONE_M,
  type CrossingsOverrides,
} from '../../scripts/crossings-core';
import { main } from '../../scripts/build-crossings.mjs';
import { decodeCrossings, type CrossingsWire } from '../../shared/motion/crossings';
import { dist, toLonLat, toPlane, type XY } from '../../shared/motion/geo';
import { JUNCTION_ZONE_M, junctionsOnPath } from '../../shared/motion/junction';
import { decodeNetwork } from '../../shared/motion/network';
import { straight, syntheticNetwork, type SynthSpec } from '../motion/synthetic-network';

// Lane D1's generator, after the fix round of 27 November (Fable review D):
// physical crossings cut from the rail network, deterministic, with ids that
// survive a rebuild, one crossing for the audit's eight-node Zagrepčanka
// stand, no crossing made of a track drawn twice, approach zones no
// neighbour can starve, one crossing per terminus loop, and names people
// recognise. The catalogue that ships is cut from feed 000398 (the network
// W2 deploys); 000396 is rebuilt here from a frozen copy of its network.

// Several of these build the whole catalogue more than once: seconds of work each, more on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const text = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const fixture = (name: string) => JSON.parse(gunzipSync(readFileSync(new URL(`../fixtures/networks/${name}`, import.meta.url))).toString('utf8'));
const net398Wire = fixture('zet-network-000398.json.gz');
const net396Wire = fixture('zet-network-000396.json.gz');
const streetsWire = JSON.parse(text('app/public/data/streets-geo.json'));
const overrides = JSON.parse(text('scripts/crossings-overrides.json')) as CrossingsOverrides;
const fixtureCatalogue = 'test/fixtures/crossings/catalogue-000398.json';
const committedText = text(fixtureCatalogue);
const committed = JSON.parse(committedText) as CrossingsWire;
const build = (extra: { network?: unknown; previous?: unknown; streets?: unknown; overrides?: CrossingsOverrides } = {}) =>
  buildCrossings({ network: net398Wire, streets: streetsWire, overrides, previous: committed, ...extra });
const near = (c: { at: [number, number] }, lon: number, lat: number) => dist(toPlane(c.at[0], c.at[1]), toPlane(lon, lat));

it('rebuilds the served network and its own crossing catalogue byte for byte', async () => {
  const built = await main({ core, write: false, log: () => {} });
  expect(built.text).toBe(text('app/public/data/zet-crossings.json'));
});

describe('the paired feed-000398 crossing fixture', () => {
  const result = build();
  const net = result.net;
  const index = decodeCrossings(result.wire, net);
  const byName = (name: string) => result.wire.crossings.find((c) => c.name === name)!;

  it('rebuilds the committed artefact byte for byte, every time', () => {
    expect(result.report.problems).toEqual([]);
    expect(serialise(result.wire)).toBe(committedText);
    expect(serialise(build().wire)).toBe(committedText);
  });

  it('writes what the CLI reads', async () => {
    const out = await main({ core, network: 'test/fixtures/networks/zet-network-000398.json.gz', previousPath: fixtureCatalogue, write: false, review: true, log: () => {} });
    expect(out.text).toBe(committedText);
    for (const place of REVIEW_PLACES) expect(out.review).toContain(`== ${place.label}`);
  });

  it('unattended, leaves out hand-kept entries that do not fit this feed and names them; by default it refuses', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'crossings-')), 'overrides.json');
    writeFileSync(file, JSON.stringify({ ...overrides, names: [...(overrides.names ?? []), { at: [15.5, 45.5], streets: ['Ilica'], reason: 'Test: nowhere near a track.' }], merges: [{ at: [[15.5, 45.5], [15.6, 45.5]], reason: 'Test: nowhere.' }] }));
    const options = { core, overrides: file, network: 'test/fixtures/networks/zet-network-000398.json.gz', previousPath: fixtureCatalogue, write: false, log: () => {} };
    await expect(main(options)).rejects.toThrow('refusing to write');
    const built = await main({ ...options, tolerant: true });
    expect(built.text).toBe(committedText);
    expect(built.relaxed.map((r: { kind: string }) => r.kind)).toEqual(['crossing', 'crossing', 'crossing']);
    expect((await main({ ...options, overrides: 'scripts/crossings-overrides.json', tolerant: true })).relaxed).toEqual([]);
  });

  it('derives member hashes from coordinates, so renumbering the nodes changes no id', () => {
    const top = Math.max(...net398Wire.edges.from, ...net398Wire.edges.to);
    const renumbered = { ...net398Wire, edges: { ...net398Wire.edges, from: net398Wire.edges.from.map((n: number) => top - n), to: net398Wire.edges.to.map((n: number) => top - n) } };
    const plain = build({ previous: null }).wire;
    const again = build({ network: renumbered, previous: null }).wire;
    expect(again.crossings.map((c) => c.id)).toEqual(plain.crossings.map((c) => c.id));
    expect(again.crossings.map((c) => c.name)).toEqual(plain.crossings.map((c) => c.name));
    expect(plain.crossings.every((c) => c.id === c.memberHash)).toBe(true);
  });

  it('carries ids across a rebuild of another graph where the place is the same (G-3)', () => {
    // Trg bana Jelačića moved 0.6 m between 000396 and 000398: same place, same id.
    const fresh396 = buildCrossings({ network: net396Wire, streets: streetsWire, overrides, previous: null }).wire;
    const carried = build({ previous: fresh396 }).wire;
    const before = fresh396.crossings.find((c) => c.name === 'Trg bana Jelačića')!;
    const after = carried.crossings.find((c) => c.name === 'Trg bana Jelačića')!;
    expect(after.memberHash).not.toBe(before.memberHash);
    expect(after.id).toBe(before.id);
    expect(carried.lineage?.fromGraphHash).toBe('b0ac946be55f8f79');
    expect(carried.lineage!.kept).toBeGreaterThan(30);
    // A merge mints a member-hash id and says what it replaced.
    for (const r of carried.lineage!.replaced) {
      expect(r.from.length + r.to.length).toBeGreaterThan(2);
      for (const id of r.to) expect(carried.crossings.find((c) => c.id === id)?.memberHash).toBe(id);
    }
  });

  it('records a crossing that is gone, and keeps the record over a rebuild of the same graph', () => {
    const previous: CrossingsWire = {
      ...committed,
      graphHash: 'feedfacefeedface',
      crossings: [...committed.crossings, { ...committed.crossings[0], id: 'xgone000002', memberHash: 'xgone000002', at: [16.2, 45.9] }],
      lineage: null,
    };
    const lineage = build({ previous }).wire.lineage!;
    expect(lineage).toMatchObject({ fromGraphHash: 'feedfacefeedface', kept: committed.crossings.length, added: [], removed: ['xgone000002'], replaced: [] });
    expect(build({ previous: { ...committed, lineage } }).wire.lineage).toEqual(lineage);
    expect(build({ previous: null }).wire.lineage).toBeNull();
  });

  it('makes no crossing of a track drawn twice (G-1)', () => {
    // Glavni kolodvor 109_1 and Draškovićeva 124_4 stood on nodes that were
    // switches only because two edges repeat each other; the hairpin pulled
    // through the Zagrepčanka platform (161 beside the straight 300) likewise.
    const names = result.wire.crossings.map((c) => c.name);
    for (const gone of ['Glavni kolodvor', 'Draškovićeva', 'Strossmayerov trg', 'Mihanovićeva (Botanički vrt)']) expect(names).not.toContain(gone);
    expect(names.some((n) => n.startsWith('Vukovarska (Zagrepčanka)'))).toBe(false);
    expect(names.some((n) => n.startsWith('Trg kralja Petra Krešimira'))).toBe(false);
    expect(result.wire.duplicateEdges).toEqual(expect.arrayContaining([[161, 300]]));
    expect(result.report.phantomNodes.length).toBeGreaterThan(20);
    for (const c of result.wire.crossings) expect(c.nodes.length + c.diamonds.length, c.name).toBeGreaterThan(0);
  });

  it('keeps the audit\'s place whole: the south-west approach of Savska / Vukovarska is its own, 45 m back (G-2)', () => {
    // The adapted reviewer regression (test/review-d/geometry-regression.test.ts
    // R2). On the first 000398 catalogue the merge switch 34.6 m south-west of
    // the junction was a crossing of its own, the northbound track touched it,
    // and the approach zone shrank to 24.5 m: a stand 26 m short of the stop
    // line went to the lone switch.
    const main = byName('Savska / Vukovarska');
    expect(main.extentM).toBeGreaterThan(60);
    expect(main.reasons.join(' ')).toMatch(/approach zone/);
    expect(result.wire.crossings.filter((c) => near(c, main.at[0], main.at[1]) < 60)).toHaveLength(1);
    let seen = 0;
    net.paths.forEach((path, p) => {
      const list = index.traversalsOnPath(p);
      list.forEach((t, k) => {
        if (t.crossingId !== main.id || t.approachId !== `${main.id}:SW`) return;
        seen++;
        expect(t.stopLineS - t.entryS, path.id).toBeGreaterThanOrEqual(45);
        for (const back of [8, 20, 26, 35, 45]) expect(index.traversalAt(p, t.stopLineS - back)?.crossingId, `${path.id} ${back} m`).toBe(main.id);
        // Fixes either side of the boundary with the window before: one stand, one crossing, the one ahead.
        if (k > 0 && list[k - 1].exitS === t.entryS) expect(index.standOwner(p, t.entryS - 3, t.entryS + 4)?.crossingId).toBe(main.id);
      });
    });
    expect(seen).toBeGreaterThan(0);
  });

  it('keeps Savska / Vodnikova / Jukićeva one crossing, its throats included (G-2)', () => {
    const junction = byName('Savska / Vodnikova / Jukićeva');
    // The two halves (30.8 m apart) and the Jukićeva throat (32.3 m) of the first 000398 catalogue.
    for (const [lon, lat] of [[15.966315, 45.805355], [15.966025, 45.80507], [15.965606, 45.805305]]) {
      const holder = result.wire.crossings.filter((c) => c.nodes.length > 0).sort((a, b) => near(a, lon, lat) - near(b, lon, lat))[0];
      expect(holder.id).toBe(junction.id);
    }
    expect(result.wire.crossings.filter((c) => near(c, junction.at[0], junction.at[1]) < 50)).toHaveLength(1);
  });

  it('lets no track touch a lone switch it only passes beside', () => {
    const copies = new Set(result.wire.duplicateEdges.map(([dup]) => dup));
    for (const c of result.wire.crossings) {
      if (c.nodes.length + c.diamonds.length > 1) continue;
      for (const [edge] of c.near) expect(copies.has(edge), `${c.name} near e${edge}`).toBe(true);
    }
  });

  it('makes one crossing per terminus loop, named after its terminus (G-4)', () => {
    const loops = result.wire.crossings.filter((c) => c.role === 'terminus-loop');
    expect(loops.map((c) => c.name).sort()).toEqual(expect.arrayContaining(['Okretište Dubrava', 'Okretište Ljubljanica', 'Okretište Črnomerec']));
    expect(new Set(loops.map((c) => c.terminus)).size).toBe(loops.length);
    for (const c of loops) expect(c.reasons.join(' ')).toContain(`terminus loop ${c.terminus}`);
    for (const c of result.wire.crossings.filter((x) => x.role === 'junction')) expect(c.terminus).toBeNull();
  });

  it('labels every arm of a crossing differently, in good Croatian (G-5)', () => {
    for (const c of result.wire.crossings) {
      const labels = [...c.approaches, ...c.exits].map((a) => a.label);
      expect(new Set(labels).size, c.name).toBe(labels.length);
      for (const label of labels) expect(label).not.toMatch(/\bs (sjever|zapad)/);
    }
  });

  it('keeps every crossing within 60 m unless it records why it is one place', () => {
    for (const c of result.wire.crossings.filter((x) => x.extentM > MAX_EXTENT_M)) expect(c.reasons.length, c.name).toBeGreaterThan(0);
    expect(result.report.starved).toEqual([]);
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
    expect(names).toEqual(expect.arrayContaining(['Savska / Vukovarska', 'Trg bana Jelačića', 'Branimirova / Držićeva', 'Savska / Vodnikova / Jukićeva', 'Selska / Savska']));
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
    expect(review).toContain('A tram 45 m short of the stop line lies in another window on 0 traversals');
    for (const place of REVIEW_PLACES) {
      const section = review.split(`== ${place.label}`)[1]?.split('\n== ')[0] ?? '';
      expect(section, place.label).toMatch(/ x[0-9a-f]{10} {2}"/);
    }
  });

  it('fails the build on an override that no longer matches, or names a street that is not there', () => {
    const stale = build({ overrides: { ...overrides, names: [...overrides.names!, { at: [16.3, 45.9], streets: ['Ilica'], reason: 'nowhere' }] } });
    expect(stale.report.problems.join(' ')).toMatch(/matches no crossing/);
    const wrong = build({ overrides: { ...overrides, names: [{ at: [15.962334, 45.799517], streets: ['Ulica koje nema'], reason: 'test' }] } });
    expect(wrong.report.problems.join(' ')).toMatch(/Ulica koje nema/);
    const merge = build({ overrides: { ...overrides, merges: [{ at: [[16.3, 45.9], [15.962334, 45.799517]], reason: 'test' }] } });
    expect(merge.report.problems.join(' ')).toMatch(/picks no crossing/);
  });
});

describe('the same generator on feed 000396', () => {
  const result = buildCrossings({ network: net396Wire, streets: streetsWire, overrides, previous: null });
  const net = result.net;
  const index = decodeCrossings(result.wire, net);

  it('builds without a problem, applying the overrides scoped to it', () => {
    expect(result.report.problems).toEqual([]);
    expect(result.wire.crossings.map((c) => c.name)).toContain('Savska (Jukićeva)');
    expect(result.wire.duplicateEdges).toEqual(expect.arrayContaining([[191, 351]]));
  });

  it('holds the audit\'s eight Zagrepčanka nodes to one crossing and one traversal (R1)', () => {
    // The audit (codex-audit.md 3): one simulated 40 s stand inside the 60 m
    // zones of eight junction nodes spanning 32 m on path 13_30.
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
    expect(index.standOwner(p, arcs[0].s - 20, arcs[0].s - 18)).toBe(traversal);
  });

  it('holds every multi-node learner zone near Zagrepčanka to one crossing', () => {
    const platforms = net.stops.filter((s) => s.name === 'Zagrepčanka' && (s.onEdge?.length ?? 0) > 0);
    const centre: XY = { x: platforms.reduce((a, s) => a + s.p.x, 0) / platforms.length, y: platforms.reduce((a, s) => a + s.p.y, 0) / platforms.length };
    let most = 0;
    net.paths.forEach((path, p) => {
      const zone = junctionsOnPath(net, p).filter((j) => dist(net.toPathPoint(p, j.s), centre) <= 200 && index.crossingOfNode(j.node));
      for (const first of zone) {
        const group = zone.filter((j) => j.s >= first.s && j.s <= first.s + JUNCTION_ZONE_M);
        if (group.length < 2) continue;
        most = Math.max(most, group.length);
        expect(new Set(group.map((j) => index.crossingOfNode(j.node)?.id)).size, `${path.id}`).toBe(1);
      }
    });
    expect(most).toBeGreaterThanOrEqual(6);
  });

  it('leaves no approach zone under 35 m', () => {
    net.paths.forEach((path, p) => {
      for (const t of index.traversalsOnPath(p)) if (t.approachId && t.entryS > 0) expect(t.stopLineS - t.entryS, `${path.id} ${t.crossingId}`).toBeGreaterThanOrEqual(STARVED_ZONE_M);
    });
  });
});

describe('the clustering rule on hand-built geometry', () => {
  const derive = (spec: SynthSpec, ov: CrossingsOverrides = {}) => deriveCrossings(syntheticNetwork(spec), { overrides: ov });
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
    expect(derive(spec).wire.crossings.map((c) => c.nodes)).toEqual([[1, 5]]);
  });

  it('counts a track drawn twice once: two edges between the same nodes make no switch', () => {
    const twice = (second: { x: number; y: number }[]): SynthSpec => ({
      edges: [
        { from: 0, to: 1, pts: straight(0, 500) },
        { from: 1, to: 2, pts: straight(500, 520) },
        { from: 1, to: 2, pts: second },
        { from: 2, to: 3, pts: straight(520, 1000) },
      ],
      routes: route([[0, 1, 3], [0, 2, 3]]),
      stops: [],
    });
    const same = derive(twice(straight(500, 520)));
    expect(same.wire.duplicateEdges).toEqual([[2, 1]]);
    expect(same.wire.crossings).toEqual([]);
    // A hairpin pulled through a platform point and back beside the straight run.
    const spike = derive(twice([{ x: 500, y: 0 }, { x: 530, y: 3 }, { x: 520, y: 0 }]));
    expect(spike.wire.duplicateEdges).toEqual([[2, 1]]);
    expect(spike.wire.crossings).toEqual([]);
    // Two real tracks between the same nodes, 6 m apart, are two tracks.
    const siding = derive(twice([{ x: 500, y: 0 }, { x: 505, y: 6 }, { x: 515, y: 6 }, { x: 520, y: 0 }]));
    expect(siding.wire.duplicateEdges).toEqual([]);
    expect(siding.wire.crossings.length).toBeGreaterThan(0);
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

  /** Switches every 25 m along a street from x = 400: a component `n` wide. */
  const chain = (xs: number[]): SynthSpec => {
    const edges = [{ from: 0, to: 1, pts: straight(0, xs[0]) }];
    xs.forEach((x, k) => {
      edges.push({ from: k + 1, to: k + 2, pts: straight(x, k + 1 < xs.length ? xs[k + 1] : 1000) });
      edges.push({ from: k + 1, to: 100 + k, pts: north(x, 0) });
    });
    return { edges, routes: route([[0, ...xs.map((_, k) => 1 + 2 * k)]]), stops: [] };
  };

  it('merges a throat whose approach zone the next switch group would cut, up to 80 m across, recording why', () => {
    const result = derive(chain([400, 425, 450, 475]));
    expect(result.report.split).toHaveLength(1);
    expect(result.report.approachMerges.length).toBeGreaterThan(0);
    expect(result.report.problems).toEqual([]);
    expect(result.wire.crossings).toHaveLength(1);
    expect(result.wire.crossings[0].extentM).toBe(75);
    expect(result.wire.crossings[0].reasons.join(' ')).toMatch(/approach zone/);
  });

  it('fails the build when switch groups starve each other past 80 m, until a merge override says they are one place', () => {
    const xs = [400, 425, 450, 475, 500, 525];
    const starved = derive(chain(xs));
    expect(starved.report.problems.join(' ')).toMatch(new RegExp(`under ${STARVED_ZONE_M} m`));
    const point = (x: number) => toLonLat({ x, y: 0 });
    // A point on every switch: the parts the extent rule cut it into, all of them.
    const merged = derive(chain(xs), { merges: [{ at: xs.map(point), reason: 'one long throat' }] });
    expect(merged.report.problems).toEqual([]);
    expect(merged.wire.crossings).toHaveLength(1);
    expect(merged.wire.crossings[0].reasons).toContain('one long throat');
  });

  it('applies a feed-scoped override only to its feed', () => {
    const spec = chain([400]);
    const elsewhere = derive(spec, { names: [{ at: toLonLat({ x: 1000, y: 1000 }), streets: ['Ilica'], reason: 'another feed', feeds: ['000000'] }] });
    expect(elsewhere.report.problems).toEqual([]);
    const here = derive(spec, { names: [{ at: toLonLat({ x: 1000, y: 1000 }), streets: ['Ilica'], reason: 'this feed', feeds: ['synthetic'] }] });
    expect(here.report.problems.join(' ')).toMatch(/matches no crossing/);
  });

  it('shortens street names the way people say them', () => {
    expect(shortStreet('Savska cesta')).toBe('Savska');
    expect(shortStreet('Draškovićeva ulica')).toBe('Draškovićeva');
    expect(shortStreet('Ilica')).toBe('Ilica');
    expect(shortStreet('Ulica Ivana Gundulića')).toBe('Ulica Ivana Gundulića');
    expect(shortStreet('Ulica grada Vukovara', overrides.streetShort)).toBe('Vukovarska');
  });
});
