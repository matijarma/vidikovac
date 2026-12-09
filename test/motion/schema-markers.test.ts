import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createSchemaPlacer, decodeSchema, matchSchemaPath, type SchemaPlacement } from '../../shared/motion/schema';
import { decodeNetwork } from '../../shared/motion/network';
import type { Drawn } from '../../app/src/motion/integrator';
import { MIN_VEHICLE_ALPHA } from '../../app/src/motion/schematic';
import { contrastRatio, parseHex } from '../../app/src/ui/contrast';
import {
  paintSchemaVehicles, schemaHitCandidates, schemaInFrame, schemaVehicleMarks, SCHEMA_MARK_MARGIN_PX,
  type SchemaContext, type SchemaVehicleMark,
} from '../../app/src/motion/schema-paint';

const viewport = { x: 0, y: 0, width: 390, height: 650, scale: 1, density: 1 };
const tram = (extra: Partial<Drawn> = {}): Drawn => ({
  id: 'a', type: 0, p: { x: 0, y: 0 }, heading: { x: 0, y: 1 }, speed: 0,
  confidence: 1, onShape: 0, path: 0, s: 100, routeId: '6', ...extra,
});
const placer = (extra: Partial<SchemaPlacement> = {}) => ({ place: () => ({
  x: 100, y: 100, colour: '#f6af94', line: '6', track: { x: 3, y: 4 }, sign: 1 as const, chord: false, ...extra,
}) });
function mark(extra: Partial<SchemaVehicleMark> = {}): SchemaVehicleMark {
  return { ...schemaVehicleMarks(placer({ track: { x: 1, y: 0 } }), [tram()], viewport)[0], ...extra };
}
function recorder() {
  const calls: { op: string; args: unknown[] }[] = [];
  const state: Record<string, unknown> = {};
  const ctx = new Proxy({}, {
    get: (_, key: string) => state[key] ?? ((...args: unknown[]) => calls.push({ op: key, args })),
    set: (_, key: string, value) => { state[key] = value; calls.push({ op: key, args: [value] }); return true; },
  }) as SchemaContext;
  return { ctx, calls };
}

describe('compact schematic markers', () => {
  it('uses the schematic tangent and leg sign, never geographic facing, for direction', () => {
    const forward = schemaVehicleMarks(placer(), [tram()], viewport)[0];
    const back = schemaVehicleMarks(placer({ sign: -1 }), [tram()], viewport)[0];
    expect(forward.angle).toBeCloseTo(Math.atan2(4, 3));
    expect(back.angle).toBeCloseTo(Math.atan2(-4, -3));
    expect(forward).toMatchObject({ shape: 'arrow', colour: '#f6af94', w: 16, h: 8, x: 100, y: 100 });
    expect(forward.label).toBeUndefined();
    expect(forward.pill).toBeUndefined();
  });

  it('distinguishes unknown facing from untracked chords without inventing direction', () => {
    const unknown = schemaVehicleMarks(placer(), [tram({ heading: null })], viewport)[0];
    expect(unknown.shape).toBe('capsule');
    expect(unknown.angle).toBeCloseTo(Math.atan2(4, 3));
    expect(unknown.dir).toBeUndefined();
    const chord = schemaVehicleMarks(placer({ track: undefined, chord: true }), [tram()], viewport)[0];
    expect(chord).toMatchObject({ shape: 'diamond', angle: 0, w: 10, h: 10 });
    expect(chord.dir).toBeUndefined();
  });

  it('retains exact overlaps, repeated colours, and stable identities independent of report order', () => {
    const marks = schemaVehicleMarks(placer(), [tram({ id: 'b' }), tram()], viewport);
    expect(marks.map(m => m.id)).toEqual(['a', 'b']);
    expect(marks[0].x).toBe(marks[1].x);
    expect(marks[0].colour).toBe(marks[1].colour);
    expect(schemaHitCandidates(marks, marks[0], 1, 12).map(m => m.id)).toEqual(['a', 'b']);
  });

  it('keeps screen size on zoom and scales both body and culling for public displays', () => {
    const plain = schemaVehicleMarks(placer(), [tram()], viewport)[0];
    const zoom = schemaVehicleMarks(placer(), [tram()], { ...viewport, scale: 2 })[0];
    const wall = schemaVehicleMarks(placer(), [tram()], { ...viewport, density: 2, symbolScale: 2 })[0];
    expect([zoom.w, zoom.h]).toEqual([plain.w, plain.h]);
    expect([wall.w, wall.h]).toEqual([64, 32]);
    const edge = { x: -SCHEMA_MARK_MARGIN_PX + .01, y: 100 };
    expect(schemaInFrame(edge, viewport)).toBe(true);
    expect(schemaInFrame({ ...edge, x: -SCHEMA_MARK_MARGIN_PX - .01 }, viewport)).toBe(false);
    expect(schemaInFrame({ ...edge, x: -SCHEMA_MARK_MARGIN_PX * 1.5 }, { ...viewport, symbolScale: 2 })).toBe(true);
  });

  it('resolves rotated ink before generous mouse/touch targets and keeps ambiguity local', () => {
    const a = mark({ angle: Math.PI / 2 }), b = mark({ id: 'b', x: 118 }), c = mark({ id: 'c', x: 136 });
    expect(schemaHitCandidates([a, b, c], { x: 100, y: 104 }, 1, 22).map(m => m.id)).toEqual(['a']);
    expect(schemaHitCandidates([a, b, c], { x: 109, y: 109 }, 1, 22).map(m => m.id)).toEqual(['a', 'b']);
    expect(schemaHitCandidates([a], { x: 100, y: 120 }, 1, 12)).toEqual([]);
    expect(schemaHitCandidates([a], { x: 100, y: 120 }, 1, 22)).toEqual([a]);
    const scaled = { ...a, x: 200, y: 200, w: 32, h: 16 };
    expect(schemaHitCandidates([scaled], { x: 200, y: 240 }, 2, 22)).toEqual([scaled]);
  });

  it.each([
    { ink: '#222', halo: '#fff' },
    { ink: '#eee', halo: '#111' },
  ])('paints contrasting bodies over opaque halos, never route colours: %j', tones => {
    const { ctx, calls } = recorder();
    paintSchemaVehicles(ctx, { w: 390, h: 650, density: 1 }, [mark(), mark({ id: 'b', x: 150, colour: '#fff481', alpha: .7 })], tones, 'a');
    expect(calls.filter(c => c.op === 'fill')).toHaveLength(4);
    expect(calls.filter(c => c.op === 'fillText')).toHaveLength(0);
    expect(calls.filter(c => c.op === 'fillStyle').map(c => c.args[0])).toEqual([tones.halo, tones.ink, tones.halo, tones.ink]);
    expect(calls.filter(c => c.op === 'translate').map(c => c.args[0])).toEqual([150, 150, 100, 100]);
    expect(calls.filter(c => c.op === 'globalAlpha').at(-1)?.args).toEqual([1]);
    expect(calls.filter(c => c.op === 'stroke')).toHaveLength(5);
  });

  it.each(['light', 'dark'])('keeps the %s body visible even at minimum confidence', theme => {
    const tokens = readFileSync(new URL('../../app/src/ui/tokens.css', import.meta.url), 'utf8');
    const colour = (name: string) => tokens.match(new RegExp(`--palette-${theme}-${name}:\\s*(#[0-9a-fA-F]{6})`))![1];
    const ink = colour('text-primary'), paper = colour('canvas');
    const foreground = parseHex(ink), background = parseHex(paper);
    const faded = '#' + foreground.map((channel, i) => Math.round(channel * MIN_VEHICLE_ALPHA
      + background[i] * (1 - MIN_VEHICLE_ALPHA)).toString(16).padStart(2, '0')).join('');
    expect(contrastRatio(faded, paper)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(ink, paper)).toBeGreaterThanOrEqual(7);
  });

  it('keeps and paints all 180 trams on real geometry at phone fit', () => {
    const schema = decodeSchema(JSON.parse(readFileSync(new URL('../../app/public/data/zet-schema.json', import.meta.url), 'utf8')));
    const net = decodeNetwork(JSON.parse(readFileSync(new URL('../../app/public/data/zet-network.json', import.meta.url), 'utf8')));
    if (!('paths' in net)) throw new Error('graph required');
    const used = new Set<string>(), drawn: Drawn[] = [];
    net.paths.forEach((path, index) => {
      const key = `${path.route}:${path.direction}`;
      if (used.has(key) || !schema.lines.some(l => l.route === path.route && !l.night)) return;
      const match = matchSchemaPath(schema, net, index);
      if (!match.placeable) return;
      used.add(key);
      // Exercise marker density on the artwork, not the undrawn ends of a geographic route.
      const start = match.stops[0]!.s, end = match.stops.at(-1)!.s;
      for (let n = 0; n < 6; n++) drawn.push(tram({ id: `${key}:${n}`, routeId: path.route, path: index, s: start + (end - start) * ((n + .2 + (index % 7) / 10) / 6) }));
    });
    const marks = schemaVehicleMarks(createSchemaPlacer(schema, net), drawn, { ...viewport, scale: .3935608369, x: -12, y: 150 });
    expect(marks).toHaveLength(180);
    expect(new Set(marks.map(m => m.id)).size).toBe(180);
    const { ctx, calls } = recorder();
    paintSchemaVehicles(ctx, { w: 390, h: 650, density: 1 }, marks, { ink: '#222', halo: '#fff' });
    expect(calls.filter(c => c.op === 'fillStyle' && c.args[0] === '#222')).toHaveLength(180);
  });
});
