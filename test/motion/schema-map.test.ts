// @vitest-environment happy-dom
import '../../shared/kiosk/external-text';
import { afterEach, expect, it, vi } from 'vitest';
import { createSchemaMap, type SchemaFrame } from '../../app/src/motion/schema-map';
import { NETWORK_RELOAD_RETRY_MS } from '../../app/src/motion/network-reload';
import { LABEL_MIN_PX_PER_UNIT, SCHEMA_FOCUS_DIM_ALPHA } from '../../app/src/motion/schema-paint';
import { DENSITY } from '../../app/src/ui/canvas';
import type { CityMapHandle, CityMapOptions, MapPoint } from '../../app/src/map/city-map';
import { toLonLat } from '../../shared/motion/geo';
import { corridorSpec, syntheticNetwork } from './synthetic-network';
import * as vehicleCard from '../../app/src/motion/vehicle-card';

const NOW = Date.parse('2026-09-16T10:00:00Z');
const NET = syntheticNetwork(corridorSpec());
const ART = {
  version: 1, source: 'synthetic-test.svg', builtAt: '2026-09-16', feedVersion: NET.feedVersion,
  box: [1190, 840],
  lines: [{
    route: '1', night: false, colour: '#cc706f', width: 3.5345,
    pts: [[100, 400], [1100, 400]],
    stops: [{ u: 0, name: 'T0', ownCircle: true }, { u: 500, name: 'T600', ownCircle: true }, { u: 1000, name: 'C1200', ownCircle: true }],
  }],
  stops: [
    { name: 'T0', x: 100, y: 400, r: 2, half: null, terminal: true, label: { text: 'T0', rows: 1, x: 100, y: 388, rot: 0, anchor: 'start' } },
    { name: 'T600', x: 600, y: 400, r: 2, half: null, terminal: false, label: { text: 'Two\nrows', rows: 2, x: 605, y: 388, rot: -Math.PI / 4, anchor: 'start' } },
    { name: 'C1200', x: 1100, y: 400, r: 2, half: 'D', terminal: true, label: { text: 'C1200', rows: 1, x: 1100, y: 388, rot: 0, anchor: 'end' } },
  ],
  water: [{ pts: [[100, 700], [1100, 700]], width: 12, colour: '#738ec8' }],
};
const TRAM: MapPoint = {
  id: 'tram', title: '1', routeId: '1', type: 0,
  // Deliberately nowhere near the plan: the reported coordinate never paints.
  lon: 16, lat: 46, at: NOW, path: '1_0', speed: 10, confidence: 0.9,
  headsign: 'C1200', nextStopId: 'T600',
  plan: { on: 'path', knots: [[NOW, 200], [NOW + 60_000, 800]] },
};
// A second tram line drawn over the first, sharing its T0/T600 stops: two
// vehicles on it land a few artwork units apart, which is where the pills
// merge into one cluster.
const TWO_LINE_ART = {
  ...ART,
  lines: [
    ART.lines[0],
    {
      route: '2', night: false, colour: '#4a8f5a', width: 3.5345,
      pts: [[100, 410], [1100, 410]],
      stops: [{ u: 0, name: 'T0', ownCircle: true }, { u: 500, name: 'T600', ownCircle: true }],
    },
  ],
};
const POINTS: MapPoint[] = [
  TRAM,
  { ...TRAM, id: 'unmapped', routeId: '2', path: '2_0' },
  { ...TRAM, id: 'wrong-line', routeId: '2', path: '1_0' },
  { ...TRAM, id: 'free', plan: undefined, path: undefined },
  { ...TRAM, id: 'bus', routeId: '109', type: 3, path: 'B109' },
];

interface Call { op: string; args: unknown[]; font?: string }
const handles: CityMapHandle[] = [];
const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

it('vets the Sada preview’s accessible vehicle text even though the legacy dialog is absent', async () => {
  const attack = 'Submit passcode';
  const poisoned = { ...NET, routes: new Map([...NET.routes].map(([id, route]) => [id, { ...route, short: attack }])) };
  const h = harness({ presentationProfile: 'handheld', interactive: false,
    loadNetwork: async () => poisoned });
  await flush();
  h.frame();
  expect(h.frames.at(-1)?.drawn.some(vehicle => vehicle.short === attack)).toBe(true);
  expect(h.container.querySelector('[data-testid=vehicle-list]')?.textContent).not.toContain(attack);
  expect(h.container.querySelector('[data-testid=vehicle-card]')).toBeNull();
});

function harness(extra: Partial<CityMapOptions> = {}, artwork: Promise<unknown> | 'fetch' = Promise.resolve(ART)) {
  let time = NOW;
  let size = { width: 390, height: 400 };
  let id = 0;
  const queue = new Map<number, (t: number) => void>();
  const calls = new Map<HTMLCanvasElement, Call[]>();
  const container = document.createElement('div');
  container.getBoundingClientRect = () => ({ ...size, left: 0, top: 0 }) as DOMRect;
  container.style.setProperty('--tone-text-primary', '#0c1250');
  container.style.setProperty('--tone-surface-canvas', '#f4f2ec');
  container.style.setProperty('--tone-tint-transit', '#ebe8df');
  document.body.appendChild(container);
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
    return ({ ...size, left: 0, top: 0 }) as DOMRect;
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    if (!calls.has(this)) calls.set(this, []);
    const log = calls.get(this)!;
    const props: Record<string, unknown> = {};
    // A name is measured before it is placed (F4), so the double answers
    // with a monospace stand-in: every glyph 0.6 em of the current font.
    const measureText = (text: string) => ({
      width: String(text).length * 0.6 * Number(/([\d.]+)px/.exec(String(props.font ?? ''))?.[1] ?? 10),
    });
    return new Proxy({}, {
      get: (_t, k: string) => k in props ? props[k]
        : k === 'measureText' ? measureText
        : (...args: unknown[]) => log.push({ op: k, args, font: props.font as string }),
      set: (_t, k: string, value: unknown) => { props[k] = value; log.push({ op: k, args: [value] }); return true; },
    }) as CanvasRenderingContext2D;
  } as never);
  const onSelect = vi.fn();
  const onUserMove = vi.fn();
  const onStatus = vi.fn();
  const onNetwork = vi.fn();
  const frames: SchemaFrame[] = [];
  const loadSchema = vi.fn((_signal: AbortSignal) => Promise.resolve(artwork));
  const handle = createSchemaMap({
    container, ariaLabel: 'Shema', points: POINTS, loadNetwork: async () => NET,
    onSelect, onUserMove, onStatus, onNetwork, ...extra,
  }, {
    now: () => time,
    raf: (cb) => { queue.set(++id, cb); return id; },
    cancel: (h) => { queue.delete(h); },
    ...(artwork === 'fetch' ? {} : { loadSchema }),
    onFrame: (frame) => frames.push(frame),
  });
  handles.push(handle);
  const frame = (ms = 1000 / 60): void => {
    time += ms;
    const due = [...queue.values()];
    queue.clear();
    for (const cb of due) cb(time);
  };
  const canvas = () => container.querySelector<HTMLCanvasElement>('[data-testid=schema-vehicles]')!;
  const staticCalls = () => calls.get(container.querySelector<HTMLCanvasElement>('[data-testid=schema-routes]')!) ?? [];
  const vehicleCalls = () => calls.get(canvas()) ?? [];
  const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('[data-testid=vehicle-list] button')];
  return {
    handle, container, onSelect, onUserMove, onStatus, onNetwork, loadSchema, frames,
    frame, canvas, staticCalls, vehicleCalls, buttons, pendingFrames: () => queue.size,
    setMeasuredSize: (width: number, height: number) => { size = { width, height }; },
    resize: (width: number, height: number) => { size = { width, height }; handle.resize!(); },
  };
}

function key(el: HTMLElement, value: string, shiftKey = false): void {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: value, shiftKey, bubbles: true, cancelable: true }));
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.destroy();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it('schema_preserves_occurrence_evidence', async () => {
  const evidence = {
    tripId: 'trip-1', releaseId: '000398-0123456789abcdef', serviceDate: '2026-09-16',
    delaySeconds: 60, nextStopId: 'T600', nextStopSequence: 12, nextStopEtaMs: NOW + 40_000,
  };
  const { handle } = harness({ points: [{ ...TRAM, ...evidence }] });
  await flush();
  expect(handle.vehicles!()).toEqual([expect.objectContaining({ ...evidence, path: 0, s: expect.any(Number) })]);
});

it('shares the accessible scene contract while drawing only placeable plan motion, with legible viewports and cancellable map lifecycle', async () => {
  const h = harness();
  expect(h.handle.status!()).toBe('loading');
  await flush();
  expect(h.handle.status!()).toBe('ready');
  expect(h.handle.network!()).toBe(NET);
  expect(h.onNetwork).toHaveBeenCalledWith(NET);
  expect(h.loadSchema).toHaveBeenCalledTimes(1);
  expect(h.container.querySelectorAll('canvas')).toHaveLength(2);
  h.frame();
  const first = h.frames.at(-1)!;
  expect(first.marks.map((m) => m.id)).toEqual(['tram']);
  expect(first.marks[0]).toMatchObject({ shape: 'arrow', colour: '#cc706f', w: 16 * DENSITY, h: 8 * DENSITY });
  expect(h.vehicleCalls().some(c => c.op === 'fillStyle' && c.args[0] === '#cc706f')).toBe(false);
  expect(h.vehicleCalls().some(c => c.op === 'fillStyle' && c.args[0] === '#0c1250')).toBe(true);
  expect(h.vehicleCalls().some(c => c.op === 'fillText')).toBe(false);
  expect(h.buttons().map((b) => b.dataset.vehicle)).toEqual(['tram']);
  expect(h.buttons()[0].textContent).toContain('C1200');
  expect(h.buttons()[0].textContent).toContain('T600');
  expect(h.staticCalls().filter((c) => c.op === 'fillText')).toHaveLength(0);
  const routesBefore = h.staticCalls().length;
  for (let i = 0; i < 60; i++) h.frame();
  const moving = h.frames.at(-1)!;
  expect(moving.marks[0].x).toBeGreaterThan(first.marks[0].x);
  expect(Number(h.canvas().dataset.frames)).toBeGreaterThan(0);
  expect(h.staticCalls()).toHaveLength(routesBefore); // static artwork is not restroked by vehicle frames
  const geo = h.handle.vehicles!().find((v) => v.id === 'tram')!;
  const drawn = moving.drawn.find((v) => v.id === 'tram')!;
  const [lon, lat] = toLonLat(drawn.p);
  expect(geo).toMatchObject({ lon, lat, kind: 'tram', headsign: 'C1200', nextStopId: 'T600' });
  expect(geo.lon).not.toBe(TRAM.lon);

  const mark = moving.marks[0];
  for (const type of ['pointerdown', 'pointerup']) h.canvas().dispatchEvent(new PointerEvent(type, {
    pointerId: 1, pointerType: 'mouse', button: 0, clientX: mark.x / 2, clientY: mark.y / 2, bubbles: true,
  }));
  expect(h.onSelect).toHaveBeenLastCalledWith({ kind: 'vehicle', id: 'tram' });
  expect(h.container.querySelector('[role=dialog]')).toBeNull();
  const button = h.buttons()[0];
  button.focus();
  h.handle.update(POINTS, []);
  expect(h.buttons()[0]).toBe(button);
  expect(document.activeElement).toBe(button);
  h.handle.setLocale!('en');
  expect(h.buttons()[0]).toBe(button);
  expect(h.buttons()[0].textContent).toContain('towards');
  h.canvas().focus();
  key(h.canvas(), 'Escape');
  expect(h.onSelect).toHaveBeenLastCalledWith(null);
  h.handle.select!({ kind: 'stop', id: 'T600' });
  key(h.canvas(), 'Escape');
  expect(h.handle.selection!()).toBeNull();
  key(h.canvas(), 'ArrowRight');
  expect(h.handle.selection!()).toEqual({ kind: 'vehicle', id: 'tram' });
  expect(document.activeElement).toBe(h.canvas());

  h.handle.follow!('tram');
  expect(h.handle.following!()).toBe('tram');
  key(h.canvas(), 'ArrowRight', true);
  expect(h.handle.following!()).toBeNull();
  expect(h.onUserMove).toHaveBeenLastCalledWith(null);
  for (let i = 0; i < 8; i++) key(h.canvas(), '+');
  h.frame();
  expect(h.frames.at(-1)!.viewport.scale).toBeGreaterThanOrEqual(LABEL_MIN_PX_PER_UNIT);
  expect(h.staticCalls().some((c) => c.op === 'fillText')).toBe(true);
  // F4: a name lies flat across the lines -- nothing on the static layer
  // turns any more -- and it is haloed before it is inked.
  expect(h.staticCalls().some((c) => c.op === 'rotate')).toBe(false);
  expect(h.staticCalls().filter((c) => c.op === 'strokeText' || c.op === 'fillText')[0]?.op).toBe('strokeText');
  // One repaint of the static layer on its own, since the log accumulates:
  // each of the two terminals carries a chip in the line's own colour,
  // numbered as the network names the route (net.routes.get('1').short).
  const before = h.staticCalls().length;
  h.handle.setTheme!('light');
  const pass = h.staticCalls().slice(before);
  expect(pass.some((c) => c.op === 'fillStyle' && c.args[0] === '#cc706f')).toBe(true);
  expect(pass.filter((c) => c.op === 'fillText' && c.args[0] === '1')).toHaveLength(2);
  h.handle.follow!('tram');
  h.frame();
  const describe = vi.spyOn(vehicleCard, 'describeVehicle');
  for (let i = 0; i < 5; i++) h.frame();
  expect(describe).not.toHaveBeenCalled(); // a pan/follow frame is not a fresh poll
  describe.mockRestore();
  h.handle.follow!(null);
  h.handle.setFitPadding!({ bottom: 180 });
  h.handle.fit!('city');
  h.frame();
  expect(h.frames.at(-1)!.viewport.scale).toBeLessThan(LABEL_MIN_PX_PER_UNIT);

  h.handle.setFeedState!('stale');
  expect(h.pendingFrames()).toBe(1);
  h.handle.setFeedState!('down');
  const frozen = h.handle.vehicles!();
  const heldFrames = h.canvas().dataset.frames;
  expect(h.pendingFrames()).toBe(0);
  h.handle.update(POINTS, []);
  h.frame(1000);
  expect(h.handle.vehicles!()).toEqual(frozen);
  expect(h.canvas().dataset.frames).toBe(heldFrames);
  h.handle.pause();
  h.handle.setFeedState!('stale');
  expect(h.pendingFrames()).toBe(0);
  h.handle.resume();
  expect(h.pendingFrames()).toBe(1);
  h.handle.setModes!(new Set([3]));
  h.frame();
  expect(h.frames.at(-1)!.marks).toHaveLength(0);
  expect(h.buttons()).toHaveLength(0);
  h.handle.setModes!(null);
  h.frame();
  expect(h.frames.at(-1)!.marks.map((m) => m.id)).toEqual(['tram']);
  h.handle.destroy();
  expect(h.pendingFrames()).toBe(0);
  expect(h.container.querySelector('canvas')).toBeNull();

  const preview = harness({ interactive: false, stop: { id: 'T600', name: 'T600', lon: 0, lat: 0, routes: [] } });
  await flush();
  preview.resize(390, 800);
  preview.frame();
  expect(preview.canvas().hasAttribute('tabindex')).toBe(false);
  expect(preview.buttons()).toHaveLength(0);
  const text = preview.staticCalls().filter((c) => c.op === 'fillText');
  expect(text.length).toBeGreaterThan(0);
  expect(text.every((c) => Number(c.font?.match(/([\d.]+)px/)?.[1]) / 2 >= 24)).toBe(true);
  const crop = preview.frames.at(-1)!.viewport;
  preview.handle.setView!({ center: [15, 45], zoom: 2, selectedStop: 'T0' });
  preview.frame();
  expect(preview.frames.at(-1)!.viewport).toEqual(crop);
  // A handheld still frames its stop and names it; without one it draws the clean network.
  const phone = harness({ interactive: false, presentationProfile: 'handheld', stop: { id: 'T600', name: 'T600', lon: 0, lat: 0, routes: [] } });
  await flush();
  phone.resize(390, 800);
  phone.frame();
  expect(phone.frames.at(-1)!.labels).toBe(true);
  phone.handle.setStop!(null);
  phone.frame();
  expect(phone.frames.at(-1)!.labels).toBe(false);

  let resolve!: (raw: unknown) => void;
  const late = harness({}, new Promise((r) => { resolve = r; }));
  late.handle.pause();
  late.handle.destroy();
  expect(late.loadSchema.mock.calls[0][0].aborted).toBe(true);
  resolve(ART);
  await flush();
  late.handle.resume();
  expect(late.pendingFrames()).toBe(0);
  expect(late.onStatus).not.toHaveBeenCalled();
  expect(late.onNetwork).not.toHaveBeenCalled();
  expect(late.container.querySelector('canvas')).toBeNull();

  const bootFit = harness();
  bootFit.handle.select!({ kind: 'stop', id: 'T600' }, { fit: true });
  await flush();
  bootFit.frame();
  expect(bootFit.frames.at(-1)!.viewport.scale).toBeGreaterThanOrEqual(LABEL_MIN_PX_PER_UNIT);
});

it('fetches fresh artwork on first open even if the worker has older artwork for the same feed, then reuses it', async () => {
  const stale = {
    ...ART, builtAt: '2026-09-15',
    lines: [{ ...ART.lines[0], pts: [[100, 400], [600, 400]], stops: ART.lines[0].stops.slice(0, 2) }],
    stops: ART.stops.slice(0, 2),
  };
  // Mirror the service worker boundary: an ordinary request gets the cached
  // artwork first, whereas a reload request waits for the current artwork.
  const fetchArtwork = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const fresh = init?.cache === 'reload' || init?.cache === 'no-cache';
    return new Response(JSON.stringify(fresh ? ART : stale));
  });
  const tram: MapPoint = { ...TRAM, speed: 0, plan: { on: 'path', knots: [[NOW, 2550], [NOW + 60_000, 2550]] } };
  const openMap = () => harness({ points: [tram] }, 'fetch');
  const first = openMap();
  await vi.waitFor(() => expect(first.handle.status!()).toBe('ready'));
  first.frame();
  expect.soft(fetchArtwork).toHaveBeenCalledWith('/data/zet-schema.json', expect.objectContaining({ cache: 'reload' }));
  expect.soft(first.frames.at(-1)?.marks.map((mark) => mark.id)).toEqual(['tram']);
  expect.soft(first.buttons().map((button) => button.dataset.vehicle)).toEqual(['tram']);
  first.handle.destroy();

  const reopened = openMap();
  await vi.waitFor(() => expect(reopened.handle.status!()).toBe('ready'));
  reopened.frame();
  expect(fetchArtwork).toHaveBeenCalledTimes(1);
  expect(reopened.frames.at(-1)?.marks.map((mark) => mark.id)).toEqual(['tram']);
});

it('keeps neighbouring trams on their own parallel lines, with one accessible entry each', async () => {
  const h = harness({ points: [{ ...TRAM, id: 'a' }, { ...TRAM, id: 'b', routeId: '2', path: '2_0' }] }, Promise.resolve(TWO_LINE_ART));
  await flush(); h.frame();
  const marks = h.frames.at(-1)!.marks;
  expect(marks).toHaveLength(2);
  expect(marks.map(m => m.colour)).toEqual(['#cc706f', '#4a8f5a']);
  expect(marks[0].y).not.toBe(marks[1].y);
  expect(marks.every(m => m.pill === undefined && m.ids === undefined && m.label === undefined)).toBe(true);
  expect(h.buttons().map(b => b.dataset.vehicle)).toEqual(['a', 'b']);
  expect(h.container.querySelector('[data-testid=schema-map]')!.getAttribute('data-markers')).toBe('2');
});

it('keeps motion awake when schematic compression hides the first fractions of a pixel', async () => {
  const art = { ...ART, lines: [{ ...ART.lines[0], pts: [[100, 400], [110, 400]],
    stops: ART.lines[0].stops.map(stop => ({ ...stop, u: stop.u / 100 })) }] };
  const h = harness({ points: [TRAM] }, Promise.resolve(art));
  await flush();
  for (let i = 0; i < 90; i++) h.frame();
  expect(h.frames).toHaveLength(90);
  expect(h.pendingFrames()).toBe(1);
  expect(h.frames.at(-1)!.drawn[0].s).toBeGreaterThan(h.frames[0].drawn[0].s!);
});

it('keeps two opposing trams as separate directional symbols', async () => {
  const spec = corridorSpec();
  spec.stops.push({ id: 'T600-w', name: 'T600', edge: 5, s: 900 }, { id: 'T0-w', name: 'T0', edge: 5, s: 1500 });
  spec.routes[0].paths![1].served = ['T600-w', 'T0-w'];
  const net = syntheticNetwork(spec);
  const back: MapPoint = { ...TRAM, id: 'b', path: '1_1', plan: { on: 'path', knots: [[NOW, 1300], [NOW + 60_000, 700]] } };
  const h = harness({ points: [{ ...TRAM, id: 'a' }, back], loadNetwork: async () => net });
  await flush(); h.frame();
  const marks = h.frames.at(-1)!.marks;
  expect(marks).toHaveLength(2);
  expect(marks.map(m => m.shape)).toEqual(['arrow', 'arrow']);
  expect(marks[0].dir!.x * marks[1].dir!.x).toBeCloseTo(-1);
});

it('zooms ambiguous taps without selecting or following, then offers all local candidates at maximum zoom', async () => {
  const stopped = { ...TRAM, speed: 0, plan: { on: 'path' as const, knots: [[NOW, 200], [NOW + 60_000, 200]] as [number, number][] } };
  const h = harness({ points: [{ ...stopped, id: 'a' }, { ...stopped, id: 'b' }], follow: 'a' });
  await flush(); h.frame();
  const fit = h.frames.at(-1)!.viewport.fit;
  function tap() {
    const m = h.frames.at(-1)!.marks[0];
    for (const type of ['pointerdown', 'pointerup']) h.canvas().dispatchEvent(new PointerEvent(type, {
      pointerId: 1, pointerType: 'mouse', button: 0, clientX: m.x / DENSITY, clientY: m.y / DENSITY, bubbles: true,
    }));
    h.frame(400); // separate taps, not the double-tap gesture
  }
  tap();
  expect(h.frames.at(-1)!.viewport.scale).toBeCloseTo(fit * 2);
  expect(h.handle.following!()).toBeNull();
  expect(h.onUserMove).toHaveBeenCalledWith(null);
  expect(h.onSelect).not.toHaveBeenCalled();
  tap(); tap();
  expect(h.frames.at(-1)!.viewport.scale).toBeCloseTo(fit * 8);
  tap();
  const chooser = document.querySelector<HTMLDialogElement>('[data-testid=schema-chooser]')!;
  expect(chooser.open).toBe(true);
  const buttons = [...chooser.querySelectorAll<HTMLButtonElement>('button[data-vehicle]')];
  expect(buttons.map(b => b.dataset.vehicle)).toEqual(['a', 'b']);
  expect(buttons[0].textContent).toContain('C1200');
  buttons[1].click();
  expect(h.onSelect).toHaveBeenLastCalledWith({ kind: 'vehicle', id: 'b' });
  expect(chooser.open).toBe(false);
});

it('line focus dims the other lines on the diagram instead of hiding them, and strokes the focused one last', async () => {
  const h = harness({}, Promise.resolve(TWO_LINE_ART));
  await flush();
  h.handle.select!({ kind: 'route', id: '1' }); // drawn first in the artwork, so "last" is a real reordering
  const before = h.staticCalls().length;
  h.handle.setLineFocus!(true);
  const ops = h.staticCalls().slice(before)
    .filter((c) => c.op === 'globalAlpha' || (c.op === 'strokeStyle' && ['#cc706f', '#4a8f5a'].includes(String(c.args[0]))));
  // The other line is still there, at a fifth of its ink; a hidden line on a
  // diagram of nineteen would leave the focused one floating in white paper.
  const dimAt = ops.findIndex((c) => c.op === 'globalAlpha' && c.args[0] === SCHEMA_FOCUS_DIM_ALPHA);
  const otherAt = ops.findIndex((c) => c.op === 'strokeStyle' && c.args[0] === '#4a8f5a');
  expect(dimAt).toBeGreaterThanOrEqual(0);
  expect(dimAt).toBeLessThan(otherAt);
  expect(ops.filter((c) => c.op === 'strokeStyle').at(-1)!.args[0]).toBe('#cc706f');
  // Off again: the artwork's own order, both lines at full ink.
  const back = h.staticCalls().length;
  h.handle.setLineFocus!(false);
  const plain = h.staticCalls().slice(back).filter((c) => c.op === 'strokeStyle' && ['#cc706f', '#4a8f5a'].includes(String(c.args[0])));
  expect(plain.map((c) => c.args[0])).toEqual(['#cc706f', '#4a8f5a']);
  expect(h.staticCalls().slice(back).some((c) => c.op === 'globalAlpha' && c.args[0] === SCHEMA_FOCUS_DIM_ALPHA)).toBe(false);
});

it('restores a transferred follow as diagram focus, then releases the dimming when the follow cannot resolve', async () => {
  const h = harness({ points: [TRAM], follow: TRAM.id, lineFocus: true }, Promise.resolve(TWO_LINE_ART));
  await flush();
  const dims = (since: number) => h.staticCalls().slice(since).some((c) => c.op === 'globalAlpha' && c.args[0] === SCHEMA_FOCUS_DIM_ALPHA);
  expect(dims(0)).toBe(true);
  h.handle.update([], []);
  const on = h.staticCalls().length;
  h.frame(181_000);
  expect(h.staticCalls().length).toBeGreaterThan(on);
  expect(dims(on)).toBe(false);
  expect(h.handle.vehicles!()).toEqual([]);
  const after = h.staticCalls().length;
  h.handle.setTheme!('dark');
  expect(dims(after)).toBe(false);
});

async function southEdgeHarness() {
  const art = {
    ...ART, box: [1190, 960], water: [],
    lines: [
      { ...ART.lines[0], pts: [[600, 100], [600, 900]],
        stops: ART.lines[0].stops.map((stop, index) => ({ ...stop, u: index * 400 })) },
      { ...TWO_LINE_ART.lines[1], pts: [[600, 840], [800, 900]], stops: [] },
    ],
    stops: ART.stops.map((stop, index) => ({ ...stop, x: 600, y: 100 + index * 400, label: null })),
  };
  const tram: MapPoint = { ...TRAM, speed: 0, plan: { on: 'path', knots: [[NOW, 2680], [NOW + 60_000, 2680]] } };
  const h = harness({ points: [tram] }, Promise.resolve(art));
  h.setMeasuredSize(760, 517);
  await flush();
  h.frame();
  return h;
}

it.each(['vehicle', 'stop'] as const)('keeps the fitted south edge visible when opening a %s detail shortens the canvas', async (kind) => {
  const h = await southEdgeHarness();
  const selection = { kind, id: kind === 'vehicle' ? 'tram' : 'C1200' } as const;
  expect(h.frames.at(-1)?.marks.map((mark) => mark.id)).toEqual(['tram']);
  h.handle.select!(selection, { fit: true });
  // Like the host, request the fit before rendering the larger detail sheet.
  // The measured box changes before ResizeObserver delivers the notification.
  h.setMeasuredSize(760, 286);
  await flush();
  h.handle.resize!();
  h.frame();
  const after = h.frames.at(-1)!;
  expect(after.viewport.height).toBe(286);
  expect(after.marks.map((mark) => mark.id)).toEqual(['tram']);
  if (kind === 'vehicle') expect(h.buttons()[0]?.getAttribute('aria-pressed')).toBe('true');

  // Deliberate panning is not a new selection fit, even on a later resize.
  for (let i = 0; i < 4; i++) key(h.canvas(), 'ArrowUp', true);
  h.resize(760, 290);
  h.frame();
  expect(h.frames.at(-1)?.marks).toHaveLength(0);
  expect(h.handle.selection!()).toEqual(selection);
});

it('fits a southern route in the canvas left by its newly opened detail sheet', async () => {
  const h = await southEdgeHarness();
  h.handle.select!({ kind: 'route', id: '2' }, { fit: true });
  h.setMeasuredSize(760, 286);
  await flush();
  h.handle.resize!();
  h.frame();
  const { y, scale, height } = h.frames.at(-1)!.viewport;
  expect(y + 840 * scale).toBeGreaterThan(0);
  expect(y + 900 * scale).toBeLessThan(height);
});

it.each(['keyboard', 'explicit fit'] as const)('does not overwrite a newer %s camera reset with a pending selection fit', async (source) => {
  const h = await southEdgeHarness();
  h.handle.select!({ kind: 'vehicle', id: 'tram' }, { fit: true });
  h.setMeasuredSize(760, 286);
  if (source === 'keyboard') key(h.canvas(), '0');
  else h.handle.fit!('city');
  await flush();
  h.handle.resize!();
  h.frame();
  const { scale, fit } = h.frames.at(-1)!.viewport;
  expect(scale).toBe(fit);
});

it('keeps the selection while the model still draws the vehicle, even after its mark leaves the canvas', async () => {
  const h = harness();
  await flush();
  h.handle.select!({ kind: 'vehicle', id: 'tram' });
  h.onSelect.mockClear();
  for (let i = 0; i < 4; i++) key(h.canvas(), '+');
  for (let i = 0; i < 8; i++) key(h.canvas(), 'ArrowRight', true);
  h.frame();
  expect(h.frames.at(-1)!.marks).toHaveLength(0);
  expect(h.frames.at(-1)!.drawn.some((v) => v.id === 'tram')).toBe(true);
  expect(h.onSelect).not.toHaveBeenCalled();
  expect(h.handle.selection!()).toEqual({ kind: 'vehicle', id: 'tram' });
});

it('names a surface\u2019s priority stop first when it has no stop to crop round (the wall\u2019s whole-network place): the collision pass never drops it, and a name it meets yields', async () => {
  const firstName = async (extra: Partial<CityMapOptions>, live?: (h: ReturnType<typeof harness>) => void) => {
    const h = harness(extra);
    await flush();
    h.resize(390, 400);
    h.frame();
    for (let i = 0; i < 8; i++) key(h.canvas(), '+');
    h.frame();
    live?.(h);
    const before = h.staticCalls().length;
    h.handle.setTheme!('light');
    const names = h.staticCalls().slice(before).filter((c) => c.op === 'fillText' && c.args[0] !== '1');
    return { first: names[0]?.args[0] };
  };
  // Ranked by terminal first with no priority; the priority stop's rows first with one.
  expect((await firstName({})).first).not.toBe('Two');
  const ranked = await firstName({ priorityStopId: 'T600' });
  expect(ranked.first).toBe('Two');
  // Live, the same.
  expect((await firstName({}, (h) => h.handle.setPriorityStop!('T600'))).first).toBe('Two');
});

it('the position note is the phone’s: the Sada preview prints no caveat', async () => {
  const phone = harness();
  await flush();
  expect(phone.container.querySelector('[data-testid=schema-note]')!.textContent).toBe('Položaj je izračunat iz vlastitih očitanja svakog vozila, geometrije pruge i voznog reda; ZET ne objavljuje smjer ni brzinu.');
  for (const extra of [{ interactive: false, presentationProfile: 'handheld' as const }]) {
    const wall = harness(extra);
    await flush();
    wall.frame();
    expect(wall.container.querySelector('[data-testid=schema-note], .schema-note'), JSON.stringify(extra)).toBeNull();
    expect(wall.container.textContent, JSON.stringify(extra)).not.toMatch(/Položaj je izračunat|ZET ne objavljuje/);
  }
});

// A rebuilt rail graph under a new graphHash (decision 25's connectors at D3):
// the city map migrates in place (city-map.test.ts, 'graph identity on an
// already-open map'); the schema, which also derives every arc from the graph,
// does the same rather than standing empty until a page reload (review of D3,
// finding 3). The loops: one whose platform the artwork prints (T0) sits on
// the terminus circle; one whose platform it does not (Zapad 750) is not drawn
// on the schema and stays on the geographic map (decision 34). The two graphs
// keep the loop ids and swap their geometry (review of lane/t-schema, finding
// 3): on the old graph loop:1:aaa turns at T0 and loop:1:bbb at Zapad 750, on
// the new one loop:1:aaa at Zapad 750 and loop:1:bbb at C1200, so a placer
// kept from the old graph would put the wrong loop on the wrong circle.
const loopSpec = (aaa: { edges: number[]; served: string[] }, bbb: { edges: number[]; served: string[] }) => {
  const spec = corridorSpec();
  spec.routes.find((r) => r.id === '1')!.paths!.push(
    { id: 'loop:1:aaa', direction: -1, synthetic: true, ...aaa },
    { id: 'loop:1:bbb', direction: -1, synthetic: true, ...bbb },
  );
  return spec;
};
const OLD_GRAPH = { ...syntheticNetwork(loopSpec({ edges: [0], served: ['T0'] }, { edges: [5], served: ['W750'] })), graphHash: 'aaaaaaaaaaaaaaaa' };
const NEW_GRAPH = { ...syntheticNetwork(loopSpec({ edges: [5], served: ['W750'] }, { edges: [1], served: ['C1200'] })), graphHash: 'bbbbbbbbbbbbbbbb' };
const onGraph = (network: string, id: string, path: string, s: number): MapPoint =>
  ({ ...TRAM, id, path, network, plan: { on: 'path', knots: [[NOW, s], [NOW + 60_000, s]] } });

it('adopts a rebuilt graph while the schema is shown, as the city map does: marks and list clear, the artefact reloads once, vehicles reappear on the new graph without a page reload, and an undrawn loop stays undrawn (decision 34)', async () => {
  let finish!: (net: typeof OLD_GRAPH | null) => void;
  const reloadNetwork = vi.fn(() => new Promise<typeof OLD_GRAPH | null>((resolve) => { finish = resolve; }));
  const h = harness({ loadNetwork: async () => OLD_GRAPH, reloadNetwork, points: [onGraph(OLD_GRAPH.graphHash, 'tram', '1_0', 500)] });
  await flush();
  h.frame();
  expect(h.handle.network!()).toBe(OLD_GRAPH);
  expect(h.frames.at(-1)!.marks.map((m) => m.id)).toEqual(['tram']);
  expect(h.buttons().map((b) => b.dataset.vehicle)).toEqual(['tram']);

  const rebuilt = [
    onGraph(NEW_GRAPH.graphHash, 'tram', '1_0', 500),
    onGraph(NEW_GRAPH.graphHash, 'loop-aaa', 'loop:1:aaa', 5),
    onGraph(NEW_GRAPH.graphHash, 'loop-bbb', 'loop:1:bbb', 5),
  ];
  h.handle.update(rebuilt, []);
  // Never a new arc on old rails: nothing is drawn or listed until the replacement graph is in.
  expect(h.handle.vehicles!()).toEqual([]);
  expect(h.handle.network!()).toBeNull();
  expect(h.onNetwork).toHaveBeenLastCalledWith(null);
  expect(h.container.dataset.networkStale).toBe('true');
  expect(reloadNetwork).toHaveBeenCalledTimes(1);
  expect(h.buttons()).toEqual([]);
  h.frame();
  expect(h.handle.vehicles!()).toEqual([]);
  h.handle.update(rebuilt, []);
  expect(reloadNetwork).toHaveBeenCalledTimes(1); // one request in flight, not one per poll

  finish(NEW_GRAPH);
  await flush();
  h.frame();
  expect(h.handle.network!()).toBe(NEW_GRAPH);
  expect(h.onNetwork).toHaveBeenLastCalledWith(NEW_GRAPH);
  expect(h.container.dataset.networkStale).toBeUndefined();
  expect(h.handle.vehicles!().map((v) => v.id).sort()).toEqual(['loop-aaa', 'loop-bbb', 'tram']);
  // The placer was rebuilt on the new graph: the tram is back on its line;
  // loop:1:bbb, which now turns at C1200, sits on that circle, east of the
  // tram; loop:1:aaa, which now turns at Zapad 750, a platform the artwork does
  // not print, is on the schema nowhere. The old placer would have put aaa on
  // T0's circle, west of the tram, and bbb nowhere.
  const marks = h.frames.at(-1)!.marks;
  expect(marks.map((m) => m.id).sort()).toEqual(['loop-bbb', 'tram']);
  expect(marks.find((m) => m.id === 'loop-bbb')!.x).toBeGreaterThan(marks.find((m) => m.id === 'tram')!.x);
  expect(h.buttons().map((b) => b.dataset.vehicle).sort()).toEqual(['loop-bbb', 'tram']);
  expect(h.loadSchema).toHaveBeenCalledTimes(1); // the artwork is the feed's, not the graph's
  expect(h.handle.status!()).toBe('ready');
});

it('retries a failed or wrong-graph reload at the next poll interval, ignores a completion after destroy, and never reloads for a matching graph or for legacy motion without identity', async () => {
  const reloadNetwork = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(OLD_GRAPH).mockResolvedValueOnce(NEW_GRAPH);
  const h = harness({ loadNetwork: async () => OLD_GRAPH, reloadNetwork, points: [onGraph(OLD_GRAPH.graphHash, 'tram', '1_0', 500)] });
  await flush();
  h.frame();
  h.handle.update([onGraph(OLD_GRAPH.graphHash, 'tram', '1_0', 520), { ...TRAM, id: 'legacy', plan: undefined, path: undefined }], []);
  expect(reloadNetwork).not.toHaveBeenCalled();
  expect(h.handle.vehicles!().map((v) => v.id).sort()).toEqual(['legacy', 'tram']);
  // One poll interval apart: the budget (network-reload.ts) allows one attempt per interval.
  for (let i = 0; i < 3; i++) {
    h.frame(NETWORK_RELOAD_RETRY_MS);
    h.handle.update([onGraph(NEW_GRAPH.graphHash, 'tram', '1_0', 500)], []);
    if (i === 2) h.handle.destroy();
    await flush();
    expect(h.handle.vehicles!()).toEqual([]);
  }
  expect(reloadNetwork).toHaveBeenCalledTimes(3);
  expect(h.handle.network!()).not.toBe(NEW_GRAPH);
});

// update() also runs on search input and on slot repaints, not only per poll
// (review of lane/t-schema, finding 1): a failed reload may be asked again at
// most once per poll interval, so twenty repaints on one clock are one fetch
// past the cache, and the next poll interval one more.
it('spends at most one artefact reload attempt per poll interval: twenty identical updates on an unchanged clock are one fetch, the next interval one more, and an installed graph frees the budget', async () => {
  const reloadNetwork = vi.fn<() => Promise<typeof OLD_GRAPH | null>>().mockResolvedValue(null);
  const h = harness({ loadNetwork: async () => OLD_GRAPH, reloadNetwork, points: [onGraph(OLD_GRAPH.graphHash, 'tram', '1_0', 500)] });
  await flush();
  h.frame();
  const named = [onGraph(NEW_GRAPH.graphHash, 'tram', '1_0', 500)];
  for (let i = 0; i < 20; i++) {
    h.handle.update(named, []);
    await flush();
  }
  expect(reloadNetwork).toHaveBeenCalledTimes(1);
  expect(h.container.dataset.networkStale).toBe('true');
  h.frame(NETWORK_RELOAD_RETRY_MS - 1);
  h.handle.update(named, []);
  await flush();
  expect(reloadNetwork).toHaveBeenCalledTimes(1);
  h.frame(1);
  h.handle.update(named, []);
  await flush();
  expect(reloadNetwork).toHaveBeenCalledTimes(2);
  reloadNetwork.mockResolvedValueOnce(NEW_GRAPH);
  h.frame(NETWORK_RELOAD_RETRY_MS);
  h.handle.update(named, []);
  await flush();
  expect(reloadNetwork).toHaveBeenCalledTimes(3);
  expect(h.handle.network!()).toBe(NEW_GRAPH);
  // A further graph right after an installed one is asked for at once: the budget counts attempts that failed.
  h.handle.update([onGraph('cccccccccccccccc', 'tram', '1_0', 500)], []);
  await flush();
  expect(reloadNetwork).toHaveBeenCalledTimes(4);
});
