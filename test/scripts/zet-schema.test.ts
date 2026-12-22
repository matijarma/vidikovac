import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { buildSchema, carrySchema, extractArtwork, identifyLines, matchStopName, projectLine } from '../../scripts/zet-schema.mjs';
import { FEED_VERSION } from '../../app/src/motion/network-meta';
import { decodeNetwork } from '../../shared/motion/network';
import { createSchemaPlacer, decodeSchema, LOOP_PATH_DIRECTION, matchSchemaPath, pointAt } from '../../shared/motion/schema';
import { pinFor } from '../fixtures/reviewed-feeds';
import '../../shared/kiosk/external-text';
import { LABEL_MIN_PX_PER_UNIT, paintSchema, PREVIEW_LABEL_MIN_PX, PREVIEW_LABEL_SCALE, type SchemaContext } from '../../app/src/motion/schema-paint';

const root = resolve(import.meta.dirname, '../..');
const read = (path: string) => JSON.parse(readFileSync(resolve(root, path), 'utf8'));

function buildCurrentSupplement(extensions = read('scripts/zet-schema-extensions.json')) {
  const raw = read('app/public/data/zet-network.json'), net = decodeNetwork(raw);
  const overrides = read('scripts/zet-schema-overrides.json');
  const art = extractArtwork(readFileSync(resolve(root, 'zet-zagreb-tram-lines-map.svg'), 'utf8'), overrides);
  const routes = [...net.routes].filter(([, route]) => route.type === 0)
    .map(([route]) => ({ route, termini: [] })).sort((a, b) => Number(a.route) - Number(b.route));
  return buildSchema(art, net, routes, overrides, raw.builtAt, extensions);
}

type PaintBox = [number, number, number, number];

/** Run the real static painter without a browser. Its measured font stand-in
 * matches the existing schematic painter tests (0.6 em/glyph); all disc radii,
 * label positions and opaque chip bounds come from actual paint operations. */
function recordSchemaPaint(schema: ReturnType<typeof decodeSchema>, scale: number, labelMinPx?: number, stopNames?: string[]) {
  type Circle = { x: number; y: number; r: number; outlined?: boolean };
  const circles: Circle[] = [];
  const chips: { text: string; box: PaintBox }[] = [], names: PaintBox[] = [], inkedText: string[] = [];
  const strokes: { colour: string; points: number[][]; width: number }[] = [];
  let points: number[][] = [], filled: PaintBox | undefined, circle: Circle | undefined, paintedCircle: Circle | undefined;
  const bounds = (): PaintBox => [Math.min(...points.map(p => p[0])), Math.min(...points.map(p => p[1])), Math.max(...points.map(p => p[0])), Math.max(...points.map(p => p[1]))];
  const ctx = {
    font: '', lineWidth: 1, strokeStyle: '',
    clearRect() {}, save() {}, restore() {}, fillRect() {}, rect() {}, clip() {}, closePath() {}, strokeText() {},
    stroke() {
      if (paintedCircle) {
        paintedCircle.r += this.lineWidth / 2;
        paintedCircle.outlined = true;
      } else if (!circle && points.length > 1) {
        strokes.push({ colour: this.strokeStyle, points, width: this.lineWidth });
      }
    },
    beginPath() { points = []; filled = undefined; circle = undefined; paintedCircle = undefined; },
    moveTo(x: number, y: number) { points.push([x, y]); },
    lineTo(x: number, y: number) { points.push([x, y]); },
    arc(x: number, y: number, r: number) {
      circle = points.length === 0 ? { x, y, r } : undefined;
      points.push([x - r, y - r], [x + r, y + r]);
    },
    fill() {
      filled = bounds();
      if (circle) { paintedCircle = { ...circle }; circles.push(paintedCircle); }
    },
    measureText(text: string) { return { width: text.length * .6 * Number(/([\d.]+)px/.exec(this.font)![1]) }; },
    fillText(text: string, x: number, y: number) {
      inkedText.push(text);
      if (/^\d+$/.test(text) && filled) chips.push({ text, box: filled });
      if (text === 'ZAPRUĐE') {
        const px = Number(/([\d.]+)px/.exec(this.font)![1]), half = this.measureText(text).width / 2, halo = this.lineWidth / 2;
        names.push([x - half - halo, y - px / 2 - halo, x + half + halo, y + px / 2 + halo]);
      }
    },
  };
  // Isolate terminal labels from the name collision pass, but keep ALL
  // routes in the painter so their endpoints determine the chip rows.
  paintSchema(ctx as unknown as SchemaContext, {
    schema: { ...schema, stops: stopNames ? schema.stops.filter(stop => stopNames.includes(stop.name)) : schema.stops }, viewport: { x: 0, y: 0, scale, width: 6000, height: 6000 },
    w: 6000, h: 6000, density: 1, labels: scale >= LABEL_MIN_PX_PER_UNIT, trams: true, labelMinPx, routeShort: route => route,
  }, { ink: '#111111', halo: '#ffffff', water: '#cad7ef' });
  return {
    discs: circles.filter(circle => !circle.outlined), rings: circles.filter(circle => circle.outlined), chips, names, inkedText,
    rail(line: ReturnType<typeof decodeSchema>['lines'][number]) {
      const stroke = strokes.find(s => s.colour === line.colour && s.points.length === line.pts.length
        && s.points.every(([x, y], i) => x === line.pts[i].x * scale && y === line.pts[i].y * scale));
      expect(stroke, `painted line ${line.route}`).toBeDefined();
      return stroke!;
    },
  };
}

function crossesBox(points: number[][], box: PaintBox, padding: number) {
  return points.slice(1).some((b, i) => {
    const a = points[i];
    let from = 0, to = 1;
    for (const axis of [0, 1]) {
      const low = box[axis] - padding, high = box[axis + 2] + padding, delta = b[axis] - a[axis];
      if (delta === 0) { if (a[axis] < low || a[axis] > high) return false; }
      else {
        const t = [(low - a[axis]) / delta, (high - a[axis]) / delta].sort((a, b) => a - b);
        from = Math.max(from, t[0]); to = Math.min(to, t[1]);
      }
    }
    return from <= to;
  });
}

// Glyphs are deliberately placed as an exported PDF places them, including
// the unusable space transform. The two identically coloured lines must be
// distinguished by independent labels/badges, not by their paint.
const glyph = (char: string, x: number, y: number, colour = '#1a1a18', size = 7.92, rot = 0) => {
  const a = Math.cos(rot) * size, b = Math.sin(rot) * size;
  return `<use xlink:href="#font_0_${char.codePointAt(0)!.toString(16)}" fill="${colour}" transform="matrix(${a},${b},${b},${-a},${x},${y})"/>`;
};
const word = (text: string, x: number, y: number, colour = '#1a1a18', size = 7.92, rot = 0) =>
  [...text].map((c, i) => glyph(c, x + i * size * .6 * Math.cos(rot), y + i * size * .6 * Math.sin(rot), colour, size, rot)).join('');

// Deliberately tiny independent page/network: the new stroke has NO SVG
// badges. Losing the supplement must lose coverage, not invent SVG evidence.
function supplementFixture() {
  const label = (text: string, x: number, y: number) => ({ text, x, y, size: 7.92, rot: 0, rows: 1, anchor: 'start', glyphs: [{ box: [x, y - 6, x + 5, y] }] });
  const art = {
    box: [160, 120], water: [], terminals: [],
    lines: [{ id: 0, pts: [[10, 20], [110, 20]], colour: '#a7d3ae', width: 2.38 }],
    circles: [{ x: 10, y: 20, r: 2, half: null }, { x: 110, y: 20, r: 2, half: null }],
    labels: [label('Mihaljevac', 10, 15), label('Zapruđe', 100, 15)],
    badges: [30, 90].map(x => ({ text: '8', centre: [x, 20], fill: '#e5007d' })),
  };
  const names = ['Mihaljevac', 'Kvaternikov trg', 'Zapruđe', 'Ukrajinska', 'Murati', 'Kamenarka'];
  const net = {
    feedVersion: 'synthetic', routes: new Map(['8', '35'].map(id => [id, { type: 0 }])), stops: names.map(name => ({ name, onEdge: [0] })),
    paths: [
      // Existing SVG paths may legitimately turn and retrace the diagram.
      { id: '8-circuit', route: '8', direction: 0, served: [0, 2, 3, 2, 0].map(stop => ({ stop })) },
      { id: '35-out', route: '35', direction: 0, served: [1, 2, 3, 4, 5].map(stop => ({ stop })) },
      { id: '35-back', route: '35', direction: 1, served: [5, 4, 3, 2, 1].map(stop => ({ stop })) },
      { id: '35-loop', route: '35', direction: -1, served: [5, 1, 5].map(stop => ({ stop })) },
    ],
  };
  const routes = [{ route: '8', termini: ['Mihaljevac', 'Kamenarka'] }, { route: '35', termini: ['Kvaternikov trg', 'Kamenarka'] }];
  const overrides = { routes: { '8': { termini: [[10, 20], [110, 20]] } } };
  const extensions = {
    version: 1, effectiveFrom: '2026-12-10', sources: ['https://www.zet.hr/default.aspx?id=10246'],
    note: 'Synthetic page-space geometry, not an SVG extraction.', box: [180, 180],
    routes: [
      { route: '8', kind: 'extend', pts: [[110, 20], [110, 140]], stops: ['Zapruđe', 'Ukrajinska', 'Murati', 'Kamenarka'].map((name, i) => ({ name, point: [110, 20 + i * 40] })) },
      { route: '35', kind: 'new', night: true, colour: '#2f2483', width: 2.38, pts: [[116, 0], [116, 140]], stops: ['Kvaternikov trg', 'Zapruđe', 'Ukrajinska', 'Murati', 'Kamenarka'].map((name, i) => ({ name, point: [116, i === 0 ? 0 : 20 + (i - 1) * 40] })) },
    ],
    stops: ['Kvaternikov trg', 'Ukrajinska', 'Murati', 'Kamenarka'].map((name, i) => ({
      name, terminal: i === 0 || i === 3, r: 2.21,
      label: { text: name === 'Kamenarka' ? 'Kamenarka/Hrelić' : name, x: 122, y: [8, 60, 100, 140][i], rows: 1, rot: 0, anchor: 'start' },
    })),
  };
  const build = () => buildSchema(art, net, routes, overrides, '2026-12-10', extensions);
  return { art, net, routes, overrides, extensions, build };
}

function tailReplacementFixture() {
  const f = supplementFixture();
  f.art.lines[0].pts.splice(1, 0, [75, 20]);
  f.art.circles.push({ x: 85, y: 20, r: 2, half: null });
  f.art.labels.push({ ...f.art.labels[0], text: 'Most mladosti', x: 85, glyphs: [{ box: [85, 9, 90, 15] }] });
  f.net.stops.push({ name: 'Most mladosti', onEdge: [0] });
  const extension = Object.assign(f.extensions.routes[0], {
    replaceTail: { endpoint: [110, 20], stop: 'Zapruđe' },
    pts: [[90, 20], [120, 60], [120, 140]],
    stops: f.extensions.routes[0].stops.map((s, i) => ({ ...s, point: [120, [60, 80, 100, 140][i]] })),
  });
  return { ...f, extension };
}

describe('authored schematic supplements', () => {
  it.each([.6, .8, 1.4, 2, 3])('keeps both lanes clear of painted Kvaternikov trg and Zapruđe discs at %f px/unit', scale => {
    const decoded = decodeSchema(buildCurrentSupplement().schema);
    const paint = recordSchemaPaint(decoded, scale, undefined, ['Kvaternikov trg', 'Zapruđe']);
    expect(paint.discs).toHaveLength(2);
    for (const line of decoded.lines.filter(l => l.route === '8' || l.route === '35')) {
      const { points, width } = paint.rail(line);
      for (const disc of paint.discs) {
        expect(projectLine(points, [disc.x, disc.y]).d, `line ${line.route}, disc ${disc.x / scale},${disc.y / scale}`)
          .toBeGreaterThan(disc.r + width / 2);
      }
    }
  });

  it.each([[LABEL_MIN_PX_PER_UNIT, undefined], [2, undefined], [3, undefined], [5, undefined], [PREVIEW_LABEL_SCALE, PREVIEW_LABEL_MIN_PX]])(
    'keeps both lanes clear of terminal chips at %f px/unit with label floor %s', (scale, labelMinPx) => {
      const decoded = decodeSchema(buildCurrentSupplement().schema);
      const paint = recordSchemaPaint(decoded, scale!, labelMinPx, ['Kvaternikov trg', 'Zapruđe']);
      expect(paint.chips.map(chip => chip.text).sort()).toEqual(['13', '14', '35']);
      // Ordinary shared-station names may straddle their rails, as elsewhere
      // in the SVG. Only opaque route chips must remain clear of these lanes.
      expect(paint.names).toHaveLength(1);
      for (const line of decoded.lines.filter(l => l.route === '8' || l.route === '35')) {
        const { points, width } = paint.rail(line);
        for (const box of paint.chips.map(chip => chip.box)) {
          expect(crossesBox(points, box, width / 2 + 1), `line ${line.route}, box ${box}`).toBe(false);
        }
      }
    },
  );

  it.each([.6, 1.4, 3])('does not acquire unserved station rings when packing the lanes at %f px/unit', scale => {
    const decoded = decodeSchema(buildCurrentSupplement().schema);
    for (const line of decoded.lines.filter(l => l.route === '8' || l.route === '35')) {
      // Shared interchange platforms (notably transverse Šubićeva circles)
      // belong to the same served station, not to an extra stop on this route.
      const served = new Set(line.stops.map(stop => stop.name));
      const unserved = decoded.stops.filter(stop => !served.has(stop.name)).map(stop => stop.name);
      const paint = recordSchemaPaint(decoded, scale, undefined, unserved);
      const { points, width } = paint.rail(line);
      expect(paint.rings.length).toBeGreaterThan(0);
      const most = line.stops.find(stop => stop.name === 'Most mladosti')!;
      const approach = pointAt(line, most.u);
      const corridor = line.route === '35' ? points : [[approach.x * scale, approach.y * scale], ...points.filter((_, i) => line.cum[i] > most.u)];
      for (const circle of paint.rings) {
        expect(projectLine(corridor, [circle.x, circle.y]).d, `line ${line.route}, ring ${circle.x / scale},${circle.y / scale}`)
          .toBeGreaterThan(circle.r + width / 2);
      }
    }
  });

  it('cuts only the identified SVG tail and replaces its named endpoint occurrence', () => {
    const f = tailReplacementFixture(), before = JSON.stringify(f.art);
    const { schema, report } = f.build();
    expect(schema.lines[0].pts).toEqual([[10, 20], [75, 20], [90, 20], [120, 60], [120, 140]]);
    const line = decodeSchema(schema).lines[0];
    expect(line.stops.map(stop => [stop.name, pointAt(line, stop.u)])).toEqual([
      ['Mihaljevac', { x: 10, y: 20 }], ['Most mladosti', { x: 85, y: 20 }], ['Zapruđe', { x: 120, y: 60 }],
      ['Ukrajinska', { x: 120, y: 80 }], ['Murati', { x: 120, y: 100 }], ['Kamenarka', { x: 120, y: 140 }],
    ]);
    expect(JSON.stringify(f.art)).toBe(before);
    expect(report.lines[0]).toMatchObject({ source: 'svg', votes: ['8', '8'], extension: { effectiveFrom: '2026-12-10' } });
    f.art.badges = [];
    expect(f.build).toThrow(/unresolved stroke/);
  });

  it.each([
    ['a stale source endpoint', (f: ReturnType<typeof tailReplacementFixture>) => { f.extension.replaceTail.endpoint[0] = 109; }, /SVG endpoint/i],
    ['an off-stroke cut', (f: ReturnType<typeof tailReplacementFixture>) => { f.extension.pts[0] = [90, 21]; }, /SVG final segment/i],
    ['a cut outside the final segment', (f: ReturnType<typeof tailReplacementFixture>) => { f.extension.pts[0] = [70, 20]; }, /SVG final segment/i],
    ['a cut that discards an earlier stop', (f: ReturnType<typeof tailReplacementFixture>) => { f.extension.pts[0] = [80, 20]; }, /tail.*Most mladosti/i],
    ['a different stop in place of the SVG endpoint', (f: ReturnType<typeof tailReplacementFixture>) => {
      f.extension.replaceTail.stop = f.extension.stops[0].name = 'Most mladosti';
    }, /tail.*Zapruđe/i],
  ] as const)('rejects %s for a tail replacement', (_description, mutate, error) => {
    const f = tailReplacementFixture();
    mutate(f);
    expect(f.build).toThrow(error);
  });

  it('rejects swapped authored anchor names against the real normalized feed itinerary', () => {
    const extensions = read('scripts/zet-schema-extensions.json');
    const night = extensions.routes.find((route: any) => route.route === '35');
    const market = night.stops.find((stop: any) => stop.name === 'Tržnica Kvatrić');
    const subiceva = night.stops.find((stop: any) => stop.name === 'Šubićeva');
    [market.name, subiceva.name] = [subiceva.name, market.name]; // Coordinates/order stay increasing.
    expect(() => buildCurrentSupplement(extensions)).toThrow(/authored.*feed itinerary.*35_2/i);
  });

  it('extends an evidenced SVG stroke and adds a complete authored route deterministically without changing the wire format', () => {
    const f = supplementFixture(), before = JSON.stringify(f.art);
    const { schema, report } = f.build();
    expect(JSON.stringify(f.build())).toBe(JSON.stringify({ schema, report }));
    expect(JSON.stringify(f.art)).toBe(before);
    expect(schema.version).toBe(1);
    expect(schema.box).toEqual([180, 180]);
    expect(schema.lines.map((l: any) => l.route)).toEqual(['8', '35']);
    expect(schema.lines[0].pts).toEqual([[10, 20], [110, 20], [110, 140]]);
    expect(schema.lines[0].stops.map((s: any) => s.name)).toEqual(['Mihaljevac', 'Zapruđe', 'Ukrajinska', 'Murati', 'Kamenarka']);
    expect(schema.lines[1]).toMatchObject({ night: true, colour: '#2f2483' });
    expect(schema.lines[1].stops.map((s: any) => s.name)).toEqual(['Kvaternikov trg', 'Zapruđe', 'Ukrajinska', 'Murati', 'Kamenarka']);
    for (const l of schema.lines) expect(l.stops.every((s: any) => s.ownCircle)).toBe(true);
    expect(schema.stops.find((s: any) => s.name === 'Kamenarka')!.label.text).toBe('Kamenarka/Hrelić');
    expect(schema.stops.some((s: any) => s.name === 'Hrelić')).toBe(false);
    expect(report.lines[0]).toMatchObject({ source: 'svg', votes: ['8', '8'] });
    expect(report.lines[1]).toMatchObject({ source: 'authored', effectiveFrom: '2026-12-10' });
    expect(report.lines[1]).not.toHaveProperty('votes');
    expect(report.unassignedGroups).toEqual([]);
    expect(() => decodeSchema(schema)).not.toThrow();
    // The original identification must still be proven, even when extending it.
    f.art.badges = [];
    expect(f.build).toThrow(/unresolved stroke/);
  });

  it('emits a start chip placement only on the authored line that requests it', () => {
    const f = supplementFixture();
    Object.assign(f.extensions.routes[1], { startChip: 'right' });
    const { schema } = f.build();
    expect(schema.lines[0]).not.toHaveProperty('startChip');
    expect(schema.lines[1]).toMatchObject({ route: '35', startChip: 'right' });
  });

  it('keeps an authored line with underlay set to false in its ordinary order', () => {
    const f = supplementFixture();
    Object.assign(f.extensions.routes[1], { underlay: false });
    const { schema } = f.build();
    expect(schema.lines.map((line: any) => line.route)).toEqual(['8', '35']);
    expect(schema.lines[1]).not.toHaveProperty('underlay');
  });

  it.each([
    ['non-boolean underlay', (f: any) => { f.extensions.routes[1].underlay = 'false'; }, /underlay/i],
    ['underlay on an SVG extension', (f: any) => { f.extensions.routes[0].underlay = false; }, /underlay/i],
    ['unsupported start chip placement', (f: any) => { f.extensions.routes[1].startChip = 'left'; }, /startChip/i],
    ['null start chip placement', (f: any) => { f.extensions.routes[1].startChip = null; }, /startChip/i],
    ['start chip placement on an SVG extension', (f: any) => { f.extensions.routes[0].startChip = 'right'; }, /startChip/i],
    ['unknown route', (f: any) => { f.extensions.routes[1].route = '99'; }, /unknown.*route/i],
    ['duplicate route', (f: any) => { f.extensions.routes.push(f.extensions.routes[1]); }, /duplicate.*route/i],
    ['missing route', (f: any) => { f.routes.pop(); }, /route.*coverage/i],
    ['new route replacing SVG', (f: any) => { f.extensions.routes[0].kind = 'new'; }, /unassigned strokes|already|new route/i],
    ['absent provenance', (f: any) => { f.extensions.sources = []; }, /provenance|source/i],
    ['invalid coordinates', (f: any) => { f.extensions.routes[1].pts[1][0] = NaN; }, /geometry|point/i],
    ['outside page', (f: any) => { f.extensions.routes[1].pts[1][1] = 190; }, /geometry|point|page/i],
    ['zero length', (f: any) => { f.extensions.routes[1].pts[1] = [116, 0]; }, /geometry|length/i],
    ['disconnected extension', (f: any) => { f.extensions.routes[0].pts[0] = [110, 25]; f.extensions.routes[0].stops[0].point = [110, 25]; }, /junction|endpoint/i],
    ['off-stroke anchor', (f: any) => { f.extensions.routes[1].stops[2].point[0] += 10; }, /anchor/i],
    ['non-monotone anchors', (f: any) => { f.extensions.routes[1].stops.reverse(); }, /monotone/i],
    ['names reversed on increasing anchors', (f: any) => {
      const stops = f.extensions.routes[1].stops;
      [stops[2].name, stops[3].name] = [stops[3].name, stops[2].name];
    }, /authored.*feed itinerary.*35-out/i],
    ['reversal in the return feed itinerary', (f: any) => { f.net.paths[2].served = [5, 3, 4, 2, 1].map(stop => ({ stop })); }, /authored.*feed itinerary.*35-back/i],
    ['authored route without feed itinerary evidence', (f: any) => { f.net.paths = f.net.paths.filter((p: any) => p.route !== '35'); }, /feed itinerary/i],
    ['duplicate stop', (f: any) => { f.extensions.stops.push(f.extensions.stops[0]); }, /duplicate.*stop/i],
    ['unknown canonical stop', (f: any) => { f.extensions.stops[3].name = 'Hrelić'; }, /unknown.*stop|canonical/i],
    ['unanchored label', (f: any) => { f.extensions.routes[1].stops.shift(); }, /anchor|endpoint/i],
  ])('rejects %s', (_name, mutate, error) => {
    const f = supplementFixture();
    mutate(f);
    expect(f.build).toThrow(error);
  });
});

describe('the ZET artwork build', () => {
  it('composes nested transforms, reads rotated labels, rejects decorative votes and requires a route/stroke bijection', () => {
    const svg = `<svg viewBox="0 0 200 150"><g transform="translate(10 10)">
      <g transform="scale(2)"><path stroke="#a69ccc" stroke-width="3.5345" fill="none" d="M 0 15 L 70 15"/>
      <path stroke="#a69ccc" stroke-width="3.5345" fill="none" d="M 0 25 L 70 25"/></g>
      <path stroke="#1a1a18" stroke-width=".3606" fill="none" transform="matrix(0,1,1,0,0,0)" d="M 28 20 C 28 21.1 28.9 22 30 22 C 31.1 22 32 21.1 32 20 C 32 18.9 31.1 18 30 18 C 28.9 18 28 18.9 28 20 Z"/>
      ${word('1', 25, 30, '#e5007d', 6)}${word('1', 100, 30, '#e5007d', 6)}
      ${word('2', 25, 50, '#e5007d', 6)}${word('2', 100, 50, '#e5007d', 6)}
      ${word('99', 60, 30, '#1a1a18', 6)}
      ${word('Trg', 20, 90, '#1a1a18', 7.92, -Math.PI / 4)}
      ${glyph(' ', 1e10, 1e10)}
      ${word('mira', 26, 96, '#1a1a18', 7.92, -Math.PI / 4)}
      ${word('3', 160, 120, '#e5007d', 6)}
    </g></svg>`;
    const art = extractArtwork(svg, { exclude: [[160, 110, 200, 150]] });
    expect(art.lines.map((l: any) => l.pts)).toEqual([[[10, 40], [150, 40]], [[10, 60], [150, 60]]]);
    expect(art.circles.some((c: any) => Math.abs(c.x - 30) < .01 && Math.abs(c.y - 40) < .01)).toBe(true);
    expect(art.badges.map((b: any) => b.text)).not.toContain('99');
    expect(art.badges.map((b: any) => b.text)).not.toContain('3');
    expect(art.labels.some((l: any) => l.text.replace(/\s+/g, ' ') === 'Trg mira' && l.rows === 2)).toBe(true);
    const routes = [
      { route: '1', termini: ['A', 'B'] },
      { route: '2', termini: ['C', 'D'] },
    ];
    const identified = identifyLines(art, routes, {
      routes: {
        '1': { colour: '#a69ccc', point: [50, 40], termini: [[10, 40], [150, 40]], reason: 'fixture A/B terminal positions' },
        '2': { colour: '#a69ccc', point: [50, 60], termini: [[10, 60], [150, 60]], reason: 'fixture C/D terminal positions' },
      },
    });
    expect(identified.map((l: any) => l.route)).toEqual(['1', '2']);
    expect(() => identifyLines(art, [...routes, { route: '3', termini: [] }], {})).toThrow();
    expect(matchStopName('Trg žrt. fašizma', 'Trg žrtava fašizma')).toBe(true);
    expect(matchStopName('Mihaljevac', 'Gračanski Mihaljevac')).toBe(false);
    expect(matchStopName('Svetice', 'Donje Svetice')).toBe(false);
  });

  it('emits 35 below the other rails without reordering the SVG lines', () => {
    const { schema } = buildCurrentSupplement();
    expect(schema.lines.map((l: any) => l.route)).toEqual([
      '35', '1', '2', '3', '4', '5', '6', '7', '8', '9', '11', '12', '13', '14', '15', '17', '31', '32', '33', '34',
    ]);
    expect(schema.lines[0]).not.toHaveProperty('underlay');
  });

  it('packs 35 beside 5, crossing all four eastbound rails before its first square jog', () => {
    const { schema } = buildCurrentSupplement();
    const line = (route: string) => schema.lines.find((l: any) => l.route === route)!;
    const five = line('5'), six = line('6'), seven = line('7'), night = line('35');
    const [north, firstTurn, middle, secondTurn, south, end] = night.pts;
    expect(night.pts).toHaveLength(6);
    expect(north[0] - five.pts[5][0]).toBeCloseTo(6.5, 2);
    expect(firstTurn[0]).toBe(north[0]);
    const crossingRows = ['13', '3', '33', '2'].map(route => {
      const pts = line(route).pts;
      const crossings = pts.slice(1).flatMap(([bx, by]: number[], i: number) => {
        const [ax, ay] = pts[i];
        if (Math.min(ay, by) < 520 || Math.max(ay, by) > 545
          || north[0] <= Math.min(ax, bx) || north[0] >= Math.max(ax, bx)) return [];
        return [ay + (by - ay) * (north[0] - ax) / (bx - ax)];
      });
      expect(crossings, `line ${route} crossing at Držićeva`).toHaveLength(1);
      return crossings[0];
    });
    expect(firstTurn[1] - Math.max(...crossingRows)).toBeCloseTo(6.5, 2);
    expect(middle).toEqual([five.pts[4][0], firstTurn[1]]);
    expect(secondTurn[0]).toBe(middle[0]);
    // Wait until 7 has also peeled west: otherwise the jog crosses its live lane.
    expect(secondTurn[1] - seven.pts[3][1]).toBeCloseTo(6.5, 2);
    expect(south).toEqual([six.pts[4][0], secondTurn[1]]);
    expect(end).toEqual([south[0], 825]);
    expect(north[0]).toBeGreaterThan(middle[0]);
    expect(middle[0]).toBeGreaterThan(south[0]);
    for (let i = 1; i < night.pts.length; i++) {
      const [x, y] = night.pts[i], [px, py] = night.pts[i - 1];
      expect((x === px) !== (y === py), `35 segment ${i} must be orthogonal`).toBe(true);
    }
  });

  it('preserves the whole original 8 stroke and continues south without moving its Zapruđe approach', () => {
    const extensions = read('scripts/zet-schema-extensions.json');
    const { schema } = buildCurrentSupplement(extensions);
    extensions.routes = extensions.routes.filter((r: any) => r.route !== '8');
    const original = buildCurrentSupplement(extensions).schema;
    const eight = schema.lines.find((l: any) => l.route === '8')!;
    const originalEight = original.lines.find((l: any) => l.route === '8')!;
    expect(eight.pts).toEqual([...originalEight.pts, [671.75, 825]]);
    expect(eight.stops.slice(0, originalEight.stops.length)).toEqual(originalEight.stops);
    expect(schema.lines.filter((l: any) => !['8', '35'].includes(l.route)))
      .toEqual(original.lines.filter((l: any) => !['8', '35'].includes(l.route)));
    expect(schema.stops.find((s: any) => s.name === 'Zapruđe'))
      .toEqual(original.stops.find(s => s.name === 'Zapruđe'));
  });

  it('draws the complete 35 corridor independently of 8 and preserves the original 8 branch to Mihaljevac', () => {
    const schema = read('app/public/data/zet-schema.json');
    const eight = schema.lines.find((l: any) => l.route === '8');
    const night = schema.lines.find((l: any) => l.route === '35');
    expect(night).toBeDefined();
    expect(night).toMatchObject({ night: true, colour: '#2f2483' });
    expect(night.stops.map((s: any) => s.name)).toEqual([
      'Kvaternikov trg', 'Tržnica Kvatrić', 'Šubićeva', 'Trg P. Krešimira', 'Autobusni kol.',
      'Držićeva', 'Držićeva-petlja', 'Folnegovićevo', 'Borovje', 'Most mladosti',
      'Zapruđe', 'Ukrajinska', 'Murati', 'Kamenarka',
    ]);
    expect(eight.colour).toBe('#a7d3ae');
    expect(eight.stops[0].name).toBe('Mihaljevac');
    expect(eight.stops.slice(-4).map((s: any) => s.name)).toEqual(['Zapruđe', 'Ukrajinska', 'Murati', 'Kamenarka']);
    const decoded = decodeSchema(schema);
    const route35 = decoded.lines.find(l => l.route === '35')!;
    route35.stops.forEach((stop, i) => {
      expect(stop.ownCircle).toBe(true);
      const at = pointAt(route35, stop.u);
      expect(at.x).toBeCloseTo(i < 6 ? 698.35 : i < 11 ? 691.77 : 678, 2);
      expect(at.y).toBeCloseTo([263.17, 287.95, 328.19, 400.56, 452.43, 547.12, 562, 603.59, 636.08, 679.12, 702.75, 765, 795, 825][i], 2);
    });
    expect(night.startChip).toBe('right');
    expect(schema.lines.filter((l: any) => l.route !== '35').every((l: any) => !Object.hasOwn(l, 'startChip'))).toBe(true);
    expect(schema.stops.find((s: any) => s.name === 'Kamenarka')).toMatchObject({ terminal: true, label: { text: 'Kamenarka/Hrelić' } });
    expect(schema.stops.some((s: any) => s.name === 'Hrelić')).toBe(false);
  });

  it.each([['8', 671.75], ['35', 678]] as const)('keeps line %s straight with 30-unit new-stop spacing below Zapruđe', (route, x) => {
    const decoded = decodeSchema(read('app/public/data/zet-schema.json'));
    expect(decoded.lines.find(l => l.route === '14')!.stops.at(-1)!.name).toBe('Zapruđe');
    const line = decoded.lines.find(l => l.route === route)!;
    const stops = line.stops.slice(-3);
    expect(stops.map(s => s.name)).toEqual(['Ukrajinska', 'Murati', 'Kamenarka']);
    for (let i = 1; i < stops.length; i++) expect(stops[i].u - stops[i - 1].u).toBeCloseTo(30, 2);
    stops.forEach((stop, i) => {
      expect(stop.ownCircle).toBe(true);
      const at = pointAt(line, stop.u);
      expect(at.x).toBeCloseTo(x, 2);
      expect(at.y).toBeCloseTo([765, 795, 825][i], 2);
    });
    for (const vertex of line.pts.slice(-2)) expect(vertex.x).toBe(x);
  });

  it('paints all three new southern stop names at 1.4 px/unit without dropping Zapruđe', () => {
    const decoded = decodeSchema(read('app/public/data/zet-schema.json'));
    const { inkedText } = recordSchemaPaint(decoded, 1.4);
    const names = ['ZAPRUĐE', 'Ukrajinska', 'Murati', 'KAMENARKA/HRELIĆ'];
    expect(names.filter(name => !inkedText.includes(name))).toEqual([]);
  });

  it('keeps the southern labels and page bottom aligned to the compact extension', () => {
    const schema = read('app/public/data/zet-schema.json');
    expect(schema.box).toEqual([1190.5512, 895]);
    for (const [name, y] of [['Ukrajinska', 767], ['Murati', 797], ['Kamenarka', 843]]) {
      expect(schema.stops.find((s: any) => s.name === name)?.label).toMatchObject({ x: 724, y });
    }
  });

  it('ships a complete, feed-bound, compact artifact with finite page geometry and explicit stop coverage', () => {
    const path = resolve(root, 'app/public/data/zet-schema.json');
    const bytes = readFileSync(path);
    const schema = JSON.parse(bytes.toString('utf8'));
    const net = decodeNetwork(read('app/public/data/zet-network.json'));
    const overrides = read('scripts/zet-schema-overrides.json');
    expect(schema.feedVersion).toBe(FEED_VERSION);
    expect(schema.feedVersion).toBe(net.feedVersion);
    expect(new Set(schema.lines.map((l: any) => l.route))).toEqual(new Set([...net.routes].filter(([, r]) => r.type === 0).map(([id]) => id)));
    if (net.feedVersion === '000399') {
      expect(schema.lines).toHaveLength(20);
      expect(schema.lines.some((l: any) => l.route === '35')).toBe(true);
    }
    const decoded = decodeSchema(schema);
    for (let i = 0; i < net.paths.length; i++) {
      const match = matchSchemaPath(decoded, net, i);
      // A terminus loop (scripts/gtfs-shapes.mjs) is not laid along the
      // artwork at all; the placer draws it at its terminus circle, or, where
      // the line prints neither end, not at all (both below).
      if (net.paths[i].direction === LOOP_PATH_DIRECTION) {
        expect(match, net.paths[i].id).toMatchObject({ placeable: false, legs: [] });
        expect(['loop-path', 'loop-undrawn'], net.paths[i].id).toContain(match.reason);
        continue;
      }
      if (!match.placeable) {
        expect(match.reason, net.paths[i].id).toBe('too-few-stops');
        expect(overrides.unmappedPaths[net.paths[i].id], net.paths[i].id).toBeTruthy();
      }
      for (const leg of match.legs) expect(leg.stops.every((s, k) => k === 0 || (s.u - leg.stops[k - 1].u) * leg.sign > 0), net.paths[i].id).toBe(true);
    }
    const names = new Set(schema.stops.map((s: any) => s.name));
    const unassigned = [...new Set(net.stops.filter(s => s.onEdge?.length).map(s => s.name))].filter(name => !names.has(name));
    const unexpected = unassigned.filter(name => !overrides.unmapped.some((entry: any) => (typeof entry === 'string' ? entry : entry.name) === name));
    expect(unexpected.sort()).toEqual([]);
    for (const line of schema.lines) {
      expect(line.pts.every(([x, y]: number[]) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x <= schema.box[0] && y <= schema.box[1])).toBe(true);
      expect(line.stops.every((s: any, i: number) => i === 0 || s.u >= line.stops[i - 1].u)).toBe(true);
    }
    // Pin the measured artifact with headroom, not the source SVG's 1.1 MB.
    expect(bytes.byteLength).toBeLessThan(65_000);
    expect(gzipSync(bytes).byteLength).toBeLessThan(20_000);
  });
});

// WP0: the rule (DESIGN.md takes the same sentence): a loop vehicle is drawn
// at the terminus circle of the loop's first stop that exists on ZET's
// schematic (stops[0], else stops[1]), on its own line, wherever along the loop
// it is: the artwork draws a terminus as one point, and a loop has no legs to
// lay along it. Mandlova, the depot, is explicitly absent from the artwork, so
// the loops that leave it are drawn at their other end. The one exception is
// named, not silent: a loop whose line's artwork prints neither end is
// matchSchemaPath's 'loop-undrawn', and the schematic does not draw its tram
// (the geographic map still does), because another line's terminus circle
// would misplace it. On feed 000395 that is exactly the depot runs: from
// Mandlova to Ravnice of the seven lines that do not serve Ravnice, and, with
// the terminus connectors of decision 25, from the Ljubljanica depot platform
// to Selska of the eight lines whose depot runs end at Ljubljanica, plus line
// 5's Žitnjak, line 12's Savski most and line 14's Črnomerec turns, all of
// them at another line's terminus. The list is pinned, so a new undrawn loop
// fails here, and every other loop keeps the mandatory placement below.
// Pinned per reviewed feed (test/fixtures/reviewed-feeds.ts); any other feed is
// held to the placement rule below alone. Feed 000398 has twelve: the five it
// lacks (5 at Žitnjak, 12 at Savski most, 14 at Črnomerec, 6 and 14 from
// Ljubljanica to Selska) turned between trips of the diversion of 3 and 4
// October 2026 only -- in 000396 those platforms end or start no trip of
// those lines outside services 0_31 and 0_32, and in 000398 no trip at all.
const UNDRAWN_000396 = [
  ...['6', '8', '13', '14', '15', '31', '33'].map((route) => `${route}: Mandlova -> Ravnice`),
  ...['1', '2', '5', '6', '11', '14', '17', '32'].map((route) => `${route}: Ljubljanica -> Selska`),
  '5: Žitnjak -> Žitnjak',
  '12: Savski most -> Savski most',
  '14: Črnomerec -> Črnomerec',
];
const UNDRAWN_LOOPS = {
  '000396': UNDRAWN_000396,
  '000398': [
    ...['6', '8', '13', '14', '15', '31', '33'].map((route) => `${route}: Mandlova -> Ravnice`),
    ...['1', '2', '5', '11', '17', '32'].map((route) => `${route}: Ljubljanica -> Selska`),
  ],
};
describe('a vehicle on a terminus loop on the diagram', () => {
  it('sits on its own line at the terminus circle of the loop\'s first stop that exists on the schematic, whatever its arc, with no track to point along; only the named loop-undrawn loops are not drawn', () => {
    const net = decodeNetwork(read('app/public/data/zet-network.json'));
    const schema = decodeSchema(read('app/public/data/zet-schema.json'));
    const placer = createSchemaPlacer(schema, net);
    const loops = net.paths.map((path, idx) => ({ path, idx })).filter(({ path }) => path.direction === LOOP_PATH_DIRECTION);
    expect(loops.length).toBeGreaterThan(0);
    const nameOf = (stopId: string) => net.stops.find((stop) => stop.id === stopId)!.name;
    const lineOf = (route: string) => schema.lines.find((l) => l.route === route)!;
    const entryFor = (route: string, stopId: string) => {
      const line = lineOf(route);
      const name = nameOf(stopId);
      return line.stops.find((stop) => stop.name === name && stop.ownCircle) ?? line.stops.find((stop) => stop.name === name);
    };
    // Derived from the artefact and the artwork, independently of the module:
    // the loops whose line prints neither of the two platforms.
    const undrawn = loops.filter(({ path }) => !entryFor(path.route, path.stops![0]) && !entryFor(path.route, path.stops![1]));
    const undrawnPin = pinFor(net.feedVersion, UNDRAWN_LOOPS);
    if (undrawnPin) expect(undrawn.map(({ path }) => `${path.route}: ${nameOf(path.stops![0])} -> ${nameOf(path.stops![1])}`).sort()).toEqual([...undrawnPin].sort());
    for (const { path, idx } of undrawn) {
      expect(matchSchemaPath(schema, net, idx), path.id).toMatchObject({ placeable: false, reason: 'loop-undrawn', legs: [] });
      for (const s of [0, path.len / 2, path.len]) expect(placer.place(idx, s), path.id).toBeNull();
    }
    let second = 0;
    for (const { path, idx } of loops) {
      if (undrawn.some((u) => u.idx === idx)) continue;
      expect(matchSchemaPath(schema, net, idx), path.id).toMatchObject({ placeable: false, reason: 'loop-path', legs: [] });
      const line = lineOf(path.route);
      const first = entryFor(path.route, path.stops![0]);
      const entry = first ?? entryFor(path.route, path.stops![1]);
      if (!first) second++;
      expect(entry, `${path.id}: neither end is on line ${path.route}'s artwork`).toBeTruthy();
      const circle = pointAt(line, entry!.u);
      for (const s of [0, path.len / 2, path.len]) {
        const at = placer.place(idx, s);
        expect(at, path.id).toMatchObject({ x: circle.x, y: circle.y, line: path.route, colour: line.colour });
        expect(at!.track, path.id).toBeUndefined();
      }
    }
    // The second stop is reached only where the first is not printed: the
    // drawn loops out of Mandlova on feed 000395, whose other end the line does
    // print. Every loop out of Mandlova is one or the other.
    expect(second).toBeGreaterThan(0);
    const fromMandlova = loops.filter(({ path }) => nameOf(path.stops![0]) === 'Mandlova');
    expect(fromMandlova).toHaveLength(second + undrawn.filter(({ path }) => nameOf(path.stops![0]) === 'Mandlova').length);
  });
});

// The city map paints a focused line in the colour ZET prints it in (F5).
// That table is not a second hand-kept list: the same build that writes the
// schema artefact writes it, from the same strokes, in the same run.
describe('the ZET line colour table', () => {
  it('carries one colour per tram line, bound to the artefact’s own feed and strokes, in a stable order', () => {
    const table = read('app/src/data/zet-line-colours.json');
    const schema = read('app/public/data/zet-schema.json');
    expect(table.feedVersion).toBe(schema.feedVersion);
    const ids = Object.keys(table.colours);
    const net = decodeNetwork(read('app/public/data/zet-network.json'));
    expect(new Set(ids)).toEqual(new Set([...net.routes].filter(([, route]) => route.type === 0).map(([id]) => id)));
    expect(new Set(ids)).toEqual(new Set(schema.lines.map((line: any) => line.route)));
    // Deterministic bytes: two runs over the same source produce the same file.
    expect(ids).toEqual([...ids].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b)));
    for (const line of schema.lines) expect(table.colours[line.route], line.route).toBe(line.colour);
  });
});

describe('the diagram when a new feed does not fit the artwork', () => {
  it('is the last good one under the new feed\'s name, which the app still draws and lays trams on', () => {
    const raw = read('app/public/data/zet-network.json'), schema = read('app/public/data/zet-schema.json'), colours = read('app/src/data/zet-line-colours.json');
    const kept = carrySchema(schema, colours, { feedVersion: '000999', builtAt: '2027-02-01T08:00:00.000Z' });
    expect(kept.colours).toEqual({ ...colours, feedVersion: '000999' });
    const decoded = decodeSchema(kept.schema), net = decodeNetwork({ ...raw, feedVersion: '000999' });
    expect(decoded.feedVersion).toBe(net.feedVersion);
    const before = decodeSchema(schema), served = decodeNetwork(raw);
    const placeable = (diagram: typeof decoded, network: typeof net) => network.paths.filter((_, i) => matchSchemaPath(diagram, network, i).placeable).length;
    expect(placeable(decoded, net)).toBe(placeable(before, served));
  });
});
