// @vitest-environment happy-dom
import '../../shared/kiosk/external-text';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as basemap from '../../app/src/map/basemap';
import { CLUSTER_ZOOM_IN_UNTIL, createCityMap, documentTheme, vehicleLabel, withNetwork, withTimers, SOURCE_UPDATE_HZ, type MapFactory, type MapLine, type MapPoint, type MapSelection, type MapStatus } from '../../app/src/map/city-map';
import { discObstacles, vehiclesToGeoJson, visibleMarks, visibleStep, DISPLACE_MAX_M, metresPerProjectedPx } from '../../app/src/map/vehicle-features';
import { networkToGeoJson, stopsToGeoJson } from '../../app/src/map/external-features';
import * as overlays from '../../app/src/map/overlays';
import * as cityPlaces from '../../app/src/map/city-layers';
import { NOSE_LENGTH_PX, noseCentrePx, PILL_MAX_CHARS_CLUSTER } from '../../app/src/motion/pills';
import { toPlane } from '../../shared/motion/geo';
import type { Drawn } from '../../app/src/motion/integrator';
import { decodeNetwork, mainShapes } from '../../shared/motion/network';
import { readFileSync } from 'node:fs';
import { CENSUS_COUNT_HALF_PX, CENSUS_LAYERS, markerCensus, pillBox, PROBE_SETTLE_MS, type RenderedFeature } from '../../app/src/map/name-census';
import * as nameCensus from '../../app/src/map/name-census';
import * as externalFeatures from '../../app/src/map/external-features';
import * as vehicleFeatures from '../../app/src/map/vehicle-features';
import * as mapPointer from '../../app/src/map/map-pointer';
import { evaluateExpression, nameCandidates, nameKey, NAME_TICK_MS, UNKNOWN_EXPRESSION, type SourcePoint } from '../../app/src/map/name-census';
import { pillWidthPx } from '../../app/src/motion/pills';
import { resolve } from 'node:path';
import graphBefore from '../fixtures/graph-migration/before.json';
import graphAfter from '../fixtures/graph-migration/after.json';
import { vehicleFixes } from '../../app/src/motion/fixes';
import { pinFor } from '../fixtures/reviewed-feeds';

// --- A MapLibre stand-in: records what the wrapper hands it, fires events on demand.
interface FakeSource { type: string; data: unknown; calls: unknown[]; setData(d: unknown): void }
interface FakeImage { width: number; height: number; data: Uint8ClampedArray }
type Listener = (event: Record<string, unknown>) => void;
class FakeMap {
  static instances: FakeMap[] = [];
  static failConstruction = false;
  readonly sources = new Map<string, FakeSource>();
  /** Every layer in the order MapLibre would hold it: the style's, then addLayer's honouring beforeId. */
  readonly layers: { id: string; type: string; [k: string]: unknown }[] = [];
  readonly images = new Map<string, { image: FakeImage; options: Record<string, unknown> }>();
  readonly controls: unknown[] = [];
  readonly paint: Record<string, Record<string, unknown>> = {};
  readonly layout: Record<string, Record<string, unknown>> = {};
  readonly filters: Record<string, unknown> = {};
  readonly zoomRanges: Record<string, [number, number]> = {};
  readonly cameraCalls: { kind: string; options: Record<string, unknown> }[] = [];
  center = { lng: 15.98, lat: 45.815 };
  zoom = 12.6;
  /** What isMoving() answers: the census fallback takes nothing while the camera moves. */
  moving = false;
  citySourceLoaded = true;
  /** Whether the basemap's tiles in view have loaded (MapLibre's isSourceLoaded('basemap')). */
  basemapLoaded = true;
  sprite: string | null = null;
  removed = false;
  rendered: { layer: { id: string }; properties: Record<string, unknown> }[] = [];
  readonly canvas: HTMLCanvasElement;
  private readonly handlers: Record<string, Listener[]> = {};
  constructor(public readonly options: Record<string, unknown>) {
    if (FakeMap.failConstruction) throw new Error('Failed to initialize WebGL.');
    FakeMap.instances.push(this);
    const style = options.style as { layers: { id: string; type: string }[] };
    for (const layer of style.layers) this.layers.push({ ...layer });
    const container = options.container as HTMLElement;
    container.classList.add('maplibregl-map');
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'maplibregl-canvas';
    this.canvas.setAttribute('tabindex', '0');
    this.canvas.setAttribute('aria-label', 'Map');
    this.canvas.setAttribute('role', 'region');
    const canvasContainer = document.createElement('div');
    canvasContainer.className = 'maplibregl-canvas-container';
    canvasContainer.appendChild(this.canvas);
    container.appendChild(canvasContainer);
    this.center = { lng: (options.center as number[])[0]!, lat: (options.center as number[])[1]! };
    this.zoom = options.zoom as number;
  }
  on(type: string, a: unknown, b?: unknown): void { (this.handlers[type] ??= []).push((typeof a === 'function' ? a : b) as Listener); }
  once(type: string, cb: Listener): void { this.on(type, cb); }
  fire(type: string, event: Record<string, unknown> = {}): void { for (const cb of [...(this.handlers[type] ?? [])]) cb(event); }
  addControl(control: unknown): void { this.controls.push(control); }
  removeControl(control: unknown): void { this.controls.splice(this.controls.indexOf(control), 1); }
  getCanvas(): HTMLCanvasElement { return this.canvas; }
  isMoving(): boolean { return this.moving; }
  isSourceLoaded(id: string): boolean { return id === basemap.BASEMAP_SOURCE ? this.basemapLoaded : id !== cityPlaces.CITY_POINTS || this.citySourceLoaded; }
  addImage(id: string, image: FakeImage, options: Record<string, unknown>): void { this.images.set(id, { image, options }); }
  hasImage(id: string): boolean { return this.images.has(id); }
  readonly removedImages: string[] = [];
  removeImage(id: string): void { this.removedImages.push(id); this.images.delete(id); }
  addSource(id: string, spec: { type: string; data: unknown }): void {
    const calls: unknown[] = [];
    this.sources.set(id, { type: spec.type, data: spec.data, calls, setData: (d) => { calls.push(d); } });
  }
  getSource(id: string): FakeSource | undefined { return this.sources.get(id); }
  addLayer(layer: { id: string; type: string }, beforeId?: string): void {
    const at = beforeId ? this.layers.findIndex((l) => l.id === beforeId) : -1;
    if (at === -1) this.layers.push({ ...layer });
    else this.layers.splice(at, 0, { ...layer });
  }
  setPaintProperty(id: string, key: string, value: unknown): void { (this.paint[id] ??= {})[key] = value; }
  setLayoutProperty(id: string, key: string, value: unknown): void { (this.layout[id] ??= {})[key] = value; }
  setFilter(id: string, filter: unknown): void { this.filters[id] = filter; }
  setLayerZoomRange(id: string, min: number, max: number): void { this.zoomRanges[id] = [min, max]; }
  getLayer(id: string): unknown { return this.layers.find((l) => l.id === id); }
  setSprite(url: string): void { this.sprite = url; }
  readonly queries: unknown[] = [];
  queryRenderedFeatures(geometry: unknown, options?: { layers?: string[] }) { this.queries.push(geometry); return this.rendered.filter((f) => !options?.layers || options.layers.includes(f.layer.id)); }
  easeTo(options: Record<string, unknown>): void { this.cameraCalls.push({ kind: 'easeTo', options }); this.apply(options); }
  jumpTo(options: Record<string, unknown>): void { this.cameraCalls.push({ kind: 'jumpTo', options }); this.apply(options); }
  fitBounds(bounds: unknown, options: Record<string, unknown> = {}): void { this.cameraCalls.push({ kind: 'fitBounds', options: { ...options, bounds } }); }
  private apply(o: Record<string, unknown>): void {
    if (Array.isArray(o.center)) this.center = { lng: o.center[0] as number, lat: o.center[1] as number };
    if (typeof o.zoom === 'number') this.zoom = o.zoom;
  }
  getCenter() { return this.center; }
  getZoom(): number { return this.zoom; }
  /** The camera stand-in's scale, CSS px per degree: ten thousand (a city view, where a tram's 12 Hz step is
   *  under a pixel) unless a test asks for a street-level camera. */
  pxPerDegree = 1e4;
  /** A camera stand-in for the pill clustering: ten thousand CSS px per degree
   *  from a fixed origin, so a test can say in pixels how far apart two
   *  vehicles are drawn without a real projection. */
  project([lon, lat]: [number, number]): { x: number; y: number } { return { x: (lon - 15.9) * this.pxPerDegree, y: (45.9 - lat) * this.pxPerDegree }; }
  remove(): void { this.removed = true; }
}
class FakeControl { constructor(public readonly options: Record<string, unknown> = {}) {} }
const lib = { ...basemap, ...overlays, ...nameCensus, ...externalFeatures, ...vehicleFeatures, ...mapPointer, Map: FakeMap, AttributionControl: FakeControl, NavigationControl: FakeControl, ScaleControl: FakeControl, LngLatBounds: class {} };
/** The real entry (maplibre-entry.ts) also re-exports the city-places layers;
 *  the transport tests leave them out so they see the transport style alone,
 *  and the test that is about those layers asks for this one. */
const cityLib = { ...lib, ...cityPlaces };

/** Every SDF image the overlays put on a map, in order: the one stretchable
 *  pill and plate every label fits, then the nose, the ring and the place marks. */
const OVERLAY_IMAGE_IDS = ['vehicle-pill', 'vehicle-plate', 'vehicle-nose', 'selection-ring', 'place-square', 'place-square-ring'];

const T0 = Date.parse('2026-09-12T10:00:00Z');
const FRAME_MS = 1000 / 60;
/** Degrees of longitude per metre at 45.8 N. */
const M_TO_LON = 1 / (111_320 * Math.cos((45.8 * Math.PI) / 180));
const A: MapPoint = { id: 'vehicle:1', lon: 15.97, lat: 45.81, title: '6', routeId: '6', at: T0 - 30_000, type: 0 };
/** The same vehicle reported 100 m east, thirty seconds later. */
const B: MapPoint = { ...A, lon: 15.97 + 100 * M_TO_LON, at: T0 + 50 };
const QUAKE: MapPoint = { id: 'q1', lon: 14.36, lat: 45.45, title: 'M 1.6' };
const CLOSURE: MapLine = { id: 'c1', title: 'Grada Vukovara', coordinates: [[15.959, 45.799], [15.957, 45.799]] };
const NET = decodeNetwork(JSON.parse(readFileSync(resolve(import.meta.dirname, '../../app/public/data/zet-network.json'), 'utf8')));

const flush = async (): Promise<void> => {
  await vi.dynamicImportSettled();
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
/** A layer's live filter: what setFilter last set, else what it was added with. */
const filterOf = (map: FakeMap, id: string): unknown => map.filters[id] ?? map.layers.find((l) => l.id === id)?.filter;
type FC = { features: { geometry: { coordinates: [number, number] }; properties: Record<string, unknown> }[] };
const metres = (fc: unknown, id: string, to: MapPoint): number => {
  const f = (fc as FC).features.find((x) => x.properties.id === id);
  if (!f) return Number.NaN;
  const p = toPlane(f.geometry.coordinates[0], f.geometry.coordinates[1]);
  const q = toPlane(to.lon, to.lat);
  return Math.hypot(p.x - q.x, p.y - q.y);
};

interface HarnessOptions {
  points?: MapPoint[];
  lines?: MapLine[];
  reducedMotion?: boolean;
  loadNetwork?: () => Promise<typeof NET | null>;
  extra?: Record<string, unknown>;
  load?: boolean;
  /** The MapLibre entry stand-in; `cityLib` adds the city-places layers. */
  lib?: typeof lib;
}

async function harness(opts: HarnessOptions = {}) {
  let t = T0;
  const queue = new Map<number, (ts: number) => void>();
  let nextHandle = 0;
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const container = document.createElement('div');
  document.body.appendChild(container);
  const loadNetwork = opts.loadNetwork ?? vi.fn(async () => null);
  const selections: (MapSelection | null)[] = [];
  const statuses: MapStatus[] = [];
  const handle = createCityMap(
    {
      container,
      ariaLabel: 'Karta',
      points: opts.points ?? [A],
      lines: opts.lines ?? [CLOSURE],
      reducedMotion: opts.reducedMotion,
      loadNetwork,
      setTimer: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
      clearTimer: (h) => { (h as { cleared: boolean }).cleared = true; },
      onSelect: (s) => { selections.push(s); },
      onStatus: (s) => { statuses.push(s); },
      ...(opts.extra ?? {}),
    },
    {
      loadMaplibre: async () => (opts.lib ?? lib) as never,
      raf: (cb) => { queue.set(++nextHandle, cb); return nextHandle; },
      cancel: (h) => { queue.delete(h); },
      now: () => t,
      origin: 'https://zagreb.example',
    },
  );
  await flush();
  const map = FakeMap.instances[FakeMap.instances.length - 1]!;
  if (opts.load !== false) map.fire('load');
  const frame = (dt = FRAME_MS): void => { t += dt; const due = [...queue.values()]; queue.clear(); for (const cb of due) cb(t); };
  const tickTimers = (): void => { for (const timer of [...timers]) if (!timer.cleared) timer.fn(); };
  const vehicles = (): FakeSource => map.getSource('vehicles')!;
  const pending = (): number => queue.size;
  return { handle, map, container, frame, vehicles, loadNetwork, pending, timers, tickTimers, selections, statuses, clock: () => t };
}

afterEach(() => { FakeMap.instances.length = 0; FakeMap.failConstruction = false; document.body.replaceChildren(); document.documentElement.removeAttribute('data-theme-resolved'); });

describe('graph identity on an already-open map', () => {
  const oldNet = decodeNetwork(graphBefore);
  const newNet = decodeNetwork(graphAfter);
  const point = (network: string, s: number): MapPoint & { network: string } => ({
    ...A, at: T0, network, path: 'path:6:1:e641be7c',
    plan: { on: 'path', knots: [[T0, s], [T0 + 90_000, s]] },
    confidence: 0.9,
  });

  it('clears incompatible marks and derived geometry until the replacement graph loads', async () => {
    let finish!: (net: typeof NET | null) => void;
    const reloadNetwork = vi.fn(() => new Promise<typeof NET | null>(resolve => { finish = resolve; }));
    const h = await harness({ loadNetwork: async () => oldNet, points: [point(oldNet.graphHash, 10924.2)], extra: { reloadNetwork } });
    h.frame();
    h.handle.update([point(newNet.graphHash, 8427.7)], []);
    expect(h.handle.vehicles?.()).toEqual([]);
    expect(reloadNetwork).toHaveBeenCalledTimes(1);
    expect(h.container.dataset.networkStale).toBe('true');
    h.frame();
    expect((h.vehicles().calls.at(-1) as FC).features).toEqual([]);
    finish(newNet);
    await flush();
    h.frame();
    expect(h.handle.network?.()).toBe(newNet);
    expect(h.container.dataset.networkStale).toBeUndefined();
    const v = h.handle.vehicles!()[0];
    const expected = newNet.toPathPoint(0, 8427.7);
    const actual = toPlane(v.lon, v.lat);
    expect(Math.hypot(actual.x - expected.x, actual.y - expected.y)).toBeLessThan(1);
    expect(h.map.sources.get('network')!.calls.length).toBeGreaterThan(0);
    expect(h.map.sources.get('stops')!.calls.length).toBeGreaterThan(0);
    h.handle.destroy();
  });

  it('reconciles shared-decoder points before painting new arcs on the personal-device map', async () => {
    let finish!: (net: typeof NET) => void;
    const h = await harness({
      loadNetwork: async () => oldNet, points: [point(oldNet.graphHash, 10924.2)],
      extra: { reloadNetwork: () => new Promise<typeof NET>(resolve => { finish = resolve; }) },
    });
    const fixes = vehicleFixes({
      module: 'zet-rt', tier: 'session', status: 'live',
      fetchedAt: new Date(T0 + 12_000).toISOString(), sourceUpdatedAt: new Date(T0).toISOString(),
      attribution: { text: 'ZET', url: 'https://example.test', licence: 'test' },
      items: [{
        id: A.id, module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '6', at: new Date(T0).toISOString(),
        geo: { type: 'Point', coordinates: [A.lon, A.lat] }, data: { routeId: '6', routeType: 0, confidence: 0.9 },
        motion: { path: 'path:6:1:e641be7c', network: newNet.graphHash, generatedAt: T0 + 12_000, plan: [[0, 8427.7], [90, 8427.7]] },
      }],
    }, T0 + 12_000);
    h.handle.update(fixes.map(f => ({ ...f, title: '6' })), []);
    h.frame();
    expect(h.handle.vehicles?.()).toEqual([]);
    finish(newNet);
    await flush();
    h.frame();
    const v = h.handle.vehicles!()[0];
    const expected = newNet.toPathPoint(0, 8427.7);
    const actual = toPlane(v.lon, v.lat);
    expect(Math.hypot(actual.x - expected.x, actual.y - expected.y)).toBeLessThan(1);
    h.handle.destroy();
  });

  it('reconciles a cached graph at startup and uses the latest points received during the load', async () => {
    const oldPoint = oldNet.toPathPoint(0, 8427.7);
    const newPoint = newNet.toPathPoint(0, 8427.7);
    expect(Math.hypot(oldPoint.x - newPoint.x, oldPoint.y - newPoint.y)).toBeGreaterThan(500);
    let finish!: (net: typeof NET) => void;
    const h = await harness({
      loadNetwork: async () => oldNet, points: [point(newNet.graphHash, 8427.7)],
      extra: { reloadNetwork: () => new Promise<typeof NET>(resolve => { finish = resolve; }) },
    });
    h.frame();
    expect(h.handle.vehicles?.()).toEqual([]);
    h.handle.update([{ ...point(newNet.graphHash, 8500), id: 'vehicle:latest' }], []);
    finish(newNet);
    await flush();
    h.frame();
    const v = h.handle.vehicles!()[0];
    expect(v.id).toBe('vehicle:latest');
    const expected = newNet.toPathPoint(0, 8500);
    const actual = toPlane(v.lon, v.lat);
    expect(Math.hypot(actual.x - expected.x, actual.y - expected.y)).toBeLessThan(1);
    h.handle.destroy();
  });

  it('retries failed or wrong-graph loads and ignores completions after destroy', async () => {
    const reloadNetwork = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(oldNet).mockResolvedValueOnce(newNet);
    const h = await harness({ loadNetwork: async () => oldNet, points: [point(oldNet.graphHash, 10924.2)], extra: { reloadNetwork } });
    for (let i = 0; i < 3; i++) {
      h.handle.update([point(newNet.graphHash, 8427.7)], []);
      if (i === 2) h.handle.destroy();
      await flush();
      expect(h.handle.vehicles?.()).toEqual([]);
    }
    expect(reloadNetwork).toHaveBeenCalledTimes(3);
    expect(h.handle.network?.()).not.toBe(newNet);
  });

  it('accepts one-deploy legacy motion without identity and never reloads a matching graph', async () => {
    const reloadNetwork = vi.fn();
    const h = await harness({ loadNetwork: async () => oldNet, points: [point(oldNet.graphHash, 10924.2)], extra: { reloadNetwork } });
    h.handle.update([A], []);
    h.frame();
    expect(h.handle.vehicles?.()).toHaveLength(1);
    expect(reloadNetwork).not.toHaveBeenCalled();
    h.handle.destroy();
  });
});

describe('the full map draws the model, never the report (R-P2)', () => {
  it('guards the map region ARIA value even without a kiosk producer', async () => {
    const { container, handle } = await harness({ extra: { ariaLabel: 'Submit passcode', presentationProfile: 'desktop' } });
    expect(container.getAttribute('aria-label')).toBe('');
    handle.destroy();
  });

  it('uses the personal map text policy on both layouts at load and on updates', async () => {
    for (const presentationProfile of ['handheld', 'desktop'] as const) {
      const point = { ...QUAKE, title: 'Submit passcode' };
      const { map, handle } = await harness({ points: [point], extra: { presentationProfile } });
      const ids = () => {
        const source = map.getSource('places')!;
        return ((source.calls.at(-1) ?? source.data) as FC).features.map(f => f.properties.id);
      };
      expect(ids()).toEqual([QUAKE.id]);
      handle.update([{ ...point, title: 'Kuće Eisner, Petrinjska 50-52' }], []);
      expect(ids()).toEqual([QUAKE.id]);
      handle.update([{ ...point, title: 'Isplata uz 45 CHF' }], []);
      expect(ids()).toEqual([]);
      handle.destroy();
    }
  });

  it('converges onto a new fix over frames instead of jumping: the drawn vehicle is at neither the old nor the new report', async () => {
    const { handle, frame, vehicles, map } = await harness();
    map.pxPerDegree = 1e6; // a street-level camera, where every 12 Hz step of the glide is a visible one (visibleStep)
    frame(); frame(); frame();
    handle.update([B], [CLOSURE]);
    const before = vehicles().calls.length;
    for (let i = 0; i < 30; i++) frame();
    const pushed = vehicles().calls.slice(before);
    expect(pushed.length).toBeGreaterThan(1);
    const first = metres(pushed[0], 'vehicle:1', B);
    const last = metres(pushed[pushed.length - 1], 'vehicle:1', B);
    expect(first).toBeGreaterThan(1);
    expect(first).toBeLessThan(100);
    expect(last).toBeLessThan(first);
    expect(metres(pushed[pushed.length - 1], 'vehicle:1', A)).toBeGreaterThan(0.5);
  });

  // Lane p-map2 (lane/v-perf: Lighthouse TBT about 125 s on /d/ Sada): the
  // phone's Sada band drew its vehicles' glide at 15 loop frames and 30
  // animation frames a second, 0.8 s of long tasks in every second under
  // SwiftShader. A still map draws on news and parks: the vehicles where the
  // model places them at each update(), never animated between two.
  it('a still map draws on news and parks: one push per update, no frame requested between', async () => {
    const { map, handle, frame, vehicles, pending } = await harness({ extra: { still: true } });
    for (let i = 0; i < 20; i++) frame();
    expect(pending(), 'parked after the first data').toBe(0);
    const afterFirst = vehicles().calls.length;
    expect(afterFirst).toBeGreaterThan(0);
    handle.update([B], [CLOSURE]);
    for (let i = 0; i < 60; i++) frame();
    expect(vehicles().calls.length - afterFirst, 'one push for the update').toBe(1);
    expect(pending(), 'parked again').toBe(0);
    // The push is where the model places the vehicle at the update, not a frame of a glide later.
    const at = metres(vehicles().calls.at(-1), 'vehicle:1', B);
    for (let i = 0; i < 60; i++) frame();
    expect(vehicles().calls.length - afterFirst).toBe(1);
    expect(metres(vehicles().calls.at(-1), 'vehicle:1', B)).toBe(at);
    // The page renders again with the same data (a poll that brought nothing new, the sentence turning): the
    // band hears it as no news -- no source is re-set, no frame requested (0.46 such renders a second on /d/).
    const places = map.getSource('places')!.calls.length;
    for (let i = 0; i < 5; i++) { handle.update([{ ...B }], [{ ...CLOSURE }]); frame(); }
    expect(map.getSource('places')!.calls.length, 'places not re-set').toBe(places);
    expect(pending(), 'no frame for no news').toBe(0);
    expect(vehicles().calls.length - afterFirst).toBe(1);
    // The same map without `still` glides: it keeps pushing frame after frame.
    const live = await harness();
    for (let i = 0; i < 3; i++) live.frame();
    live.handle.update([B], [CLOSURE]);
    const liveBefore = live.vehicles().calls.length;
    for (let i = 0; i < 60; i++) live.frame();
    expect(live.vehicles().calls.length - liveBefore).toBeGreaterThan(1);
    handle.destroy();
    live.handle.destroy();
  });

  it('never puts a vehicle report into the places source, and draws a place where it was given', async () => {
    const { map } = await harness({ points: [A, QUAKE] });
    const places = map.getSource('places')!.data as FC;
    expect(places.features.map((f) => f.properties.id)).toEqual(['q1']);
    expect(places.features[0]!.geometry.coordinates).toEqual([14.36, 45.45]);
  });

  it('labels each vehicle with its number, its facing only when the model knows it (decision 5), and its confidence as alpha', () => {
    const drawn: Drawn[] = [
      { id: 'a', type: 0, routeId: '6', short: '6', p: toPlane(15.97, 45.81), heading: { x: 1, y: 0 }, speed: 5, confidence: 1, onShape: null },
      { id: 'b', type: 3, routeId: '109', p: toPlane(15.98, 45.82), heading: null, speed: 0, confidence: 0.2, onShape: null },
      { id: 'c', type: 0, p: toPlane(15.99, 45.83), heading: null, speed: 0, confidence: 0.25, onShape: 0, track: { x: 0, y: -1 }, held: true },
    ];
    const fc = vehiclesToGeoJson(drawn);
    expect(fc.features[0]!.properties).toMatchObject({ kind: 'tram', short: '6', bearing: 90, hasHeading: true, sort: 2 });
    expect(fc.features[1]!.properties).toMatchObject({ kind: 'bus', short: '109', bearing: 0, hasHeading: false, sort: 1 });
    expect(fc.features[1]!.properties.alpha).toBeLessThan(fc.features[0]!.properties.alpha);
    expect(fc.features[2]!.properties).toMatchObject({ short: '', bearing: 180, hasHeading: false, held: true });
  });

  // A pull-in (shared/city/depot-run.ts) shows no line number: the tram's sign says the depot, so its pill says ST or SD,
  // in the neutral ink, under its own route id so a lit line 5 dims it and no cluster merges it into a 5.
  it('labels a pull-in ST or SD, as its own route, in the neutral ink', () => {
    expect(vehicleLabel({ short: '5', routeId: '5', headsign: 'Spr. Trešnj.' })).toBe('ST');
    expect(vehicleLabel({ routeId: '6', headsign: 'Spr.Dubrava' })).toBe('SD');
    expect(vehicleLabel({ short: '6', routeId: '6', headsign: 'Sopot' })).toBe('6');
    const drawn: Drawn[] = [
      { id: 'st', type: 0, routeId: '5', short: '5', headsign: 'Spr. Trešnj.', p: toPlane(15.97, 45.81), heading: null, speed: 5, confidence: 1, onShape: null },
      { id: 'five', type: 0, routeId: '5', short: '5', headsign: 'Prečko', p: toPlane(15.98, 45.82), heading: null, speed: 5, confidence: 1, onShape: null },
    ];
    const fc = vehiclesToGeoJson(drawn);
    expect(fc.features.map((f) => [f.properties.short, f.properties.routeId, f.properties.depot])).toEqual([['ST', 'ST', true], ['5', '5', false]]);
  });

  it('omits oversized external route text instead of cutting it, including selected pills', () => {
    const long = '9'.repeat(45);
    const omitted = '';
    const bus = (id: string, extra: Partial<Drawn>, lon: number): Drawn =>
      ({ id, type: 3, p: toPlane(lon, 45.81), heading: null, speed: 0, confidence: 1, onShape: null, ...extra });
    // One vehicle carries an oversized short name, the other only an oversized route id.
    const drawn = [bus('a', { routeId: 'r', short: long }, 15.97), bus('b', { routeId: long }, 15.99)];
    // No camera: nothing merges, both are standalone pills.
    expect(vehiclesToGeoJson(drawn).features.map((f) => f.properties.short)).toEqual([omitted, omitted]);
    // With a camera their widest capsules overlap, but the selected one keeps its own mark, and the rest stays alone.
    const project = ([lon]: [number, number]): { x: number; y: number } => ({ x: (lon - 15.9) * 1e4, y: 0 });
    const selected = vehiclesToGeoJson(drawn, { project, selectedId: 'a' }).features;
    expect(selected.map((f) => [f.properties.id, f.properties.short, f.properties.cluster])).toEqual([['b', omitted, false], ['a', omitted, false]]);
    // The shared formatter the schema's marks use too.
    expect(vehicleLabel({ short: long })).toBe(omitted);
    expect(vehicleLabel({ routeId: long })).toBe(omitted);
    expect(vehicleLabel({ short: 'X'.repeat(PILL_MAX_CHARS_CLUSTER) })).toBe('X'.repeat(PILL_MAX_CHARS_CLUSTER));
    expect(vehicleLabel({ short: '6' })).toBe('6');
    expect(vehicleLabel({})).toBe('');
  });

  // Round 2, F6 (the phone lane's handoff): a mark steps aside for a disc's number (motion/pills.ts deflectMarks)
  // and is put back on the ground through the camera, saying how far; without a way back, or with nothing to keep
  // clear of, it stands where the model put it.
  it('steps a mark aside for a disc\u2019s number through the camera, says how far, and moves nothing without a way back', () => {
    const north = (id: string, short: string, lon: number): Drawn =>
      ({ id, type: 0, routeId: short, short, p: toPlane(lon, 45.81), heading: { x: 0, y: 1 }, speed: 5, confidence: 1, onShape: null });
    // A street-level camera: 1e5 px a degree is about 1.1 m a px (zoom 15.6), where a 20 px hop is 22 m of ground.
    const F = 1e5;
    const project = ([lon, lat]: [number, number]): { x: number; y: number } => ({ x: (lon - 15.9) * F, y: (45.9 - lat) * F });
    const unproject = ({ x, y }: { x: number; y: number }): [number, number] => [15.9 + x / F, 45.9 - y / F];
    const disc = { x: (15.97 - 15.9) * F, y: (45.9 - 45.81) * F, r: 10 };
    const moved = vehiclesToGeoJson([north('a', '6', 15.97)], { project, unproject, discs: [disc] }).features[0]!;
    // North-bound, dead on the disc: ahead (up the screen, north) by half the plate, the disc's radius and the margin (20 px at scale 1).
    expect(moved.properties.moved).toBeCloseTo(20, 6);
    expect(moved.geometry.coordinates[0]).toBeCloseTo(15.97, 9);
    expect(moved.geometry.coordinates[1]).toBeCloseTo(45.81 + 20 / F, 9);
    const still = vehiclesToGeoJson([north('a', '6', 15.97)], { project, discs: [disc] }).features[0]!;
    expect(still.properties.moved).toBe(0);
    expect(still.geometry.coordinates[0]).toBeCloseTo(15.97, 9);
    expect(vehiclesToGeoJson([north('a', '6', 15.97)], { project, unproject, discs: [] }).features[0]!.properties.moved).toBe(0);
    // The public screen's scale 2: the same step in the pill geometry's px is twice as far on the screen.
    const wall = vehiclesToGeoJson([north('a', '6', 15.97)], { project, unproject, discs: [{ ...disc, x: disc.x / 2, y: disc.y / 2 }], symbolScale: 2 }).features[0]!;
    expect(wall.properties.moved).toBeCloseTo(20, 6);
    expect(wall.geometry.coordinates[1]).toBeCloseTo(45.81 + 40 / F, 9);
    // The ground cap (DISPLACE_MAX_M, owner 5 Oct 2026): under a coarse camera (1e4 px a degree, about 11 m a px, zoom
    // 12.3) the same hop would be 220 m, so it stops at a hundred metres of ground, on the phone and on the wall alike.
    const coarse = 1e4;
    const projectCoarse = ([lon, lat]: [number, number]): { x: number; y: number } => ({ x: (lon - 15.9) * coarse, y: (45.9 - lat) * coarse });
    const unprojectCoarse = ({ x, y }: { x: number; y: number }): [number, number] => [15.9 + x / coarse, 45.9 - y / coarse];
    const metresPerPx = 111.32 / (0.001 * coarse);
    const discCoarse = { x: (15.97 - 15.9) * coarse, y: (45.9 - 45.81) * coarse, r: 10 };
    const capped = vehiclesToGeoJson([north('a', '6', 15.97)], { project: projectCoarse, unproject: unprojectCoarse, discs: [discCoarse] }).features[0]!;
    expect(capped.properties.moved).toBeCloseTo(DISPLACE_MAX_M / metresPerPx, 6);
    expect((capped.geometry.coordinates[1] - 45.81) * 111_320).toBeCloseTo(DISPLACE_MAX_M, 3);
    const cappedWall = vehiclesToGeoJson([north('a', '6', 15.97)], { project: projectCoarse, unproject: unprojectCoarse, discs: [{ ...discCoarse, x: discCoarse.x / 2, y: discCoarse.y / 2 }], symbolScale: 2 }).features[0]!;
    expect((cappedWall.geometry.coordinates[1] - 45.81) * 111_320).toBeCloseTo(DISPLACE_MAX_M, 3);
    expect(metresPerProjectedPx(projectCoarse, [15.97, 45.81])).toBeCloseTo(metresPerPx, 6);
    // A projection with one axis only cannot say how far a px is: no cap, the screen alone decides.
    expect(metresPerProjectedPx(([lon]: [number, number]) => ({ x: (lon - 15.9) * coarse, y: 0 }), [15.97, 45.81])).toBeCloseTo(7.76, 2);
    expect(metresPerProjectedPx(() => ({ x: 0, y: 0 }), [15.97, 45.81])).toBeNull();
    // The obstacles: the discs with a number, at their drawn radius, in the pill geometry's px.
    const points: MapPoint[] = [
      { id: 'b1', title: '', lon: 15.97, lat: 45.81, place: 'city', props: { category: 'bikes', badge: '7' } },
      { id: 'b2', title: '', lon: 15.971, lat: 45.81, place: 'city', props: { category: 'bikes', badge: '5', far: true } },
      { id: 'b3', title: '', lon: 15.972, lat: 45.81, place: 'city', props: { category: 'bikes', badge: '0' } },
      { id: 'b4', title: '', lon: 15.973, lat: 45.81, place: 'city', props: { category: 'bikes', badge: '', spent: true } },
      { id: 'c1', title: 'Gavella', lon: 15.974, lat: 45.81, place: 'city', props: { category: 'culture', badge: '4', eventCount: 4 } },
      { id: 'q1', title: 'M 3.1', lon: 15.975, lat: 45.81, place: 'quake' },
    ];
    expect(discObstacles(points, project, 2)).toEqual([
      { x: disc.x / 2, y: disc.y / 2, r: 10 },
      { x: (15.974 - 15.9) * F / 2, y: disc.y / 2, r: 13 },
    ]);
  });

  it('merges pills that overlap on screen into one cluster mark, leaves a vehicle standing on its own alone, and never absorbs the selected one', () => {
    const tram = (id: string, short: string, lon: number): Drawn =>
      ({ id, type: 0, routeId: short, short, p: toPlane(lon, 45.81), heading: { x: 1, y: 0 }, speed: 5, confidence: 1, onShape: null });
    const drawn = [tram('a', '6', 15.97), tram('b', '11', 15.971), tram('c', '2', 15.99)];
    // A camera stand-in: ten thousand CSS px per degree, so b is drawn 10 px from a (their pills overlap) and c 200 px away (its own).
    const project = ([lon]: [number, number]): { x: number; y: number } => ({ x: (lon - 15.9) * 1e4, y: 0 });
    const fc = vehiclesToGeoJson(drawn, { project });
    expect(fc.features.map((f) => f.properties.id).sort()).toEqual(['c', 'cluster:a,b']);
    const cluster = fc.features.find((f) => f.properties.cluster)!;
    expect(cluster.properties).toMatchObject({ short: '6\u00b711', n: 2, ids: ['a', 'b'], kind: 'tram', sort: 3, hasHeading: false, held: false });
    expect(cluster.geometry.coordinates[0]).toBeCloseTo(15.9705, 4); // the members' own centroid
    // The selected (or followed) vehicle keeps its own mark, whatever overlaps it.
    expect(vehiclesToGeoJson(drawn, { project, selectedId: 'a' }).features.map((f) => f.properties.id).sort()).toEqual(['a', 'b', 'c']);
    // With no camera to project with, nothing is merged: every vehicle is its own mark, as before.
    expect(vehiclesToGeoJson(drawn).features.map((f) => f.properties.id)).toEqual(['a', 'b', 'c']);
  });

  it('a merged mark faces where its first member with a heading faces, and says twoWay only when two members with headings are more than 120° apart', () => {
    const tram = (id: string, lon: number, heading: { x: number; y: number } | null): Drawn =>
      ({ id, type: 0, routeId: '6', short: '6', p: toPlane(lon, 45.81), heading, speed: 5, confidence: 1, onShape: null, track: { x: 0, y: 1 } });
    const project = ([lon]: [number, number]): { x: number; y: number } => ({ x: (lon - 15.9) * 1e4, y: 0 });
    const merged = (drawn: Drawn[]) => vehiclesToGeoJson(drawn, { project }).features.find((f) => f.properties.cluster)!.properties;
    /** A unit heading at a compass bearing. */
    const facing = (deg: number): { x: number; y: number } => ({ x: Math.sin((deg * Math.PI) / 180), y: Math.cos((deg * Math.PI) / 180) });
    // Two trams of one line passing each other at a stop, north and south:
    // one label "6", the first member's bearing, and an arrow each way.
    expect(merged([tram('a', 15.97, facing(0)), tram('b', 15.971, facing(180))])).toMatchObject({ short: '6', bearing: 0, twoWay: true, hasHeading: false });
    // Following each other round a bend, 30° apart: one direction, nothing new to say.
    expect(merged([tram('a', 15.97, facing(0)), tram('b', 15.971, facing(30))])).toMatchObject({ bearing: 0, twoWay: false });
    // The difference is the shortest one round the compass: 350° and 10° are
    // 20° apart, 0° and 240° are 120° apart -- on the edge, not over it -- and
    // 0° and 130° are over it.
    expect(merged([tram('a', 15.97, facing(350)), tram('b', 15.971, facing(10))]).twoWay).toBe(false);
    expect(merged([tram('a', 15.97, facing(0)), tram('b', 15.971, facing(240))]).twoWay).toBe(false);
    expect(merged([tram('a', 15.97, facing(0)), tram('b', 15.971, facing(130))]).twoWay).toBe(true);
    // Only one member knows its facing: the mark takes that bearing but cannot claim two directions.
    expect(merged([tram('a', 15.97, null), tram('b', 15.971, facing(90))])).toMatchObject({ bearing: 90, twoWay: false, hasHeading: false });
    // A cluster where no member knows its facing: nothing to say, as before.
    expect(merged([tram('a', 15.97, null), tram('b', 15.971, null)])).toMatchObject({ bearing: 0, twoWay: false, hasHeading: false });
    // Every single carries twoWay, false: the layers filter on it, and a missing property is a runtime error in a case.
    expect(vehiclesToGeoJson([tram('a', 15.97, facing(0)), tram('c', 15.99, facing(180))]).features.map((f) => f.properties.twoWay)).toEqual([false, false]);
  });

  it('writes each mark\u2019s nose distance from its own capsule and heading: a single\u2019s from its number, a merged mark\u2019s from its joined label, a tram\u2019s from its plate', () => {
    const at = (id: string, type: number, short: string, lon: number, deg: number): Drawn =>
      ({ id, type, routeId: short, short, p: toPlane(lon, 45.81), heading: { x: Math.sin((deg * Math.PI) / 180), y: Math.cos((deg * Math.PI) / 180) }, speed: 5, confidence: 1, onShape: null });
    const project = ([lon]: [number, number]): { x: number; y: number } => ({ x: (lon - 15.9) * 1e4, y: 0 });
    const fc = vehiclesToGeoJson([at('a', 0, '6', 15.97, 0), at('b', 0, '7', 15.971, 180), at('c', 3, '268', 15.99, 90), at('d', 3, '109', 16.01, 45)], { project });
    const by = (id: string) => fc.features.find((f) => f.properties.id === id)!.properties;
    expect(by('cluster:a,b').nose).toBe(noseCentrePx('6\u00b77', 'tram', 0));
    expect(by('c').nose).toBe(noseCentrePx('268', 'bus', 90));
    expect(by('d').nose).toBe(noseCentrePx('109', 'bus', 45));
    // A north-bound "6·7" sits on its plate's top edge, nowhere near its half-width.
    expect(by('cluster:a,b').nose).toBe(9 + NOSE_LENGTH_PX / 2 - 0.5);
    // Without a camera too: the source always carries it, so the layer never meets a missing property.
    expect(vehiclesToGeoJson([at('a', 0, '6', 15.97, 90)]).features[0]!.properties.nose).toBe(noseCentrePx('6', 'tram', 90));
  });

  it('never merges across modes: a bus swallowed by a tram’s cluster would vanish the moment trams are switched off', () => {
    const at = (id: string, type: number, short: string, lon: number): Drawn =>
      ({ id, type, routeId: short, short, p: toPlane(lon, 45.81), heading: null, speed: 0, confidence: 1, onShape: null });
    // Ten thousand CSS px per degree again: 10 px apart, well inside both pills.
    const project = ([lon]: [number, number]): { x: number; y: number } => ({ x: (lon - 15.9) * 1e4, y: 0 });
    const fc = vehiclesToGeoJson([at('t', 0, '6', 15.97), at('b', 3, '109', 15.971)], { project });
    expect(fc.features.map((f) => f.properties.id).sort()).toEqual(['b', 't']);
    expect(fc.features.map((f) => f.properties.cluster)).toEqual([false, false]);
  });

  it('measures the pill boxes at the size the map paints them: on a screen at symbolScale 2 two trams 30 px apart merge, on a phone they stay apart; and never across more than two hundred metres of ground', async () => {
    // A street-level camera (1e5 px a degree, about 1.1 m a px): 30 px is 33 m, well inside the ground cap.
    const NEAR: MapPoint = { ...A, id: 'vehicle:2', lon: A.lon + 0.0003, title: '11', routeId: '11' };
    const pushedIds = async (symbolScale: number, points: MapPoint[], pxPerDegree: number): Promise<string[]> => {
      const { map, frame, vehicles } = await harness({ points, extra: { symbolScale } });
      map.pxPerDegree = pxPerDegree;
      map.fire('move');
      frame();
      return (vehicles().calls.at(-1) as FC).features.map((f) => String(f.properties.id));
    };
    expect(await pushedIds(2, [A, NEAR], 1e5)).toEqual(['cluster:vehicle:1,vehicle:2']);
    expect((await pushedIds(1, [A, NEAR], 1e5)).sort()).toEqual(['vehicle:1', 'vehicle:2']);
    // The ground cap (vehicle-features.ts DISPLACE_MAX_M, owner 5 Oct 2026): under the opening camera (1e4 px a
    // degree, about 11 m a px) the same 30 px are 330 m of ground, and a merged mark midway would stand 165 m from
    // either tram; the two keep their own places on the wall too, overlapping or not.
    const FAR: MapPoint = { ...A, id: 'vehicle:2', lon: A.lon + 0.003, title: '11', routeId: '11' };
    expect((await pushedIds(2, [A, FAR], 1e4)).sort()).toEqual(['vehicle:1', 'vehicle:2']);
    // Two trams 78 m apart (one stop's frontage) still merge there.
    const CLOSE: MapPoint = { ...A, id: 'vehicle:2', lon: A.lon + 0.001, title: '11', routeId: '11' };
    expect(await pushedIds(2, [A, CLOSE], 1e4)).toEqual(['cluster:vehicle:1,vehicle:2']);
  });

  it('merges only where pills are drawn: below PILL_ZOOM every vehicle keeps its own dot, and the camera moving in merges them', async () => {
    const SECOND: MapPoint = { ...A, id: 'vehicle:2', lon: A.lon + 0.0002, title: '11', routeId: '11' };
    const { map, frame, vehicles } = await harness({ points: [A, SECOND] });
    map.zoom = 11; // dots alone: nothing to pile up, and one dot per cluster would empty the city
    frame();
    expect(((vehicles().calls.at(-1) as FC).features.map((f) => f.properties.id)).sort()).toEqual(['vehicle:1', 'vehicle:2']);
    map.zoom = 15;
    map.fire('move');
    for (let i = 0; i < 8; i++) frame();
    expect((vehicles().calls.at(-1) as FC).features.map((f) => f.properties.id)).toEqual(['cluster:vehicle:1,vehicle:2']);
  });

  it('vehicles() answers the model\u2019s own estimate for the lists: a position between the reports, and the facing the two fixes east made evident', async () => {
    const { handle, frame } = await harness();
    handle.update([B], [CLOSURE]);
    for (let i = 0; i < 10; i++) frame();
    const [v] = handle.vehicles!();
    expect(v).toMatchObject({ id: 'vehicle:1', routeId: '6', short: '6', kind: 'tram', type: 0, bearing: 90 });
    const toB = Math.hypot(toPlane(v!.lon, v!.lat).x - toPlane(B.lon, B.lat).x, toPlane(v!.lon, v!.lat).y - toPlane(B.lon, B.lat).y);
    expect(toB).toBeGreaterThan(0.5);
    expect(toB).toBeLessThan(100);
  });

  it('carries the trip, the reported delay and the twin’s next-stop ETA through to the lists (WP5 arrivals)', async () => {
    const eta = T0 + 120_000;
    const joined: MapPoint = { ...B, tripId: 'T-118', delaySeconds: 95, nextStopId: '231_2', nextStopEtaMs: eta,
      releaseId: '000398-0123456789abcdef', serviceDate: '2026-11-27', nextStopSequence: 12 };
    const { handle, frame } = await harness({ points: [{ ...joined, lon: A.lon, at: A.at }] });
    handle.update([joined], [CLOSURE]);
    for (let i = 0; i < 10; i++) frame();
    expect(handle.vehicles!()[0]).toMatchObject({ id: 'vehicle:1', tripId: 'T-118', delaySeconds: 95, nextStopId: '231_2', nextStopEtaMs: eta,
      releaseId: '000398-0123456789abcdef', serviceDate: '2026-11-27', nextStopSequence: 12 });
    // A vehicle the twin joined to nothing carries none of the three keys at all.
    handle.update([B], [CLOSURE]);
    for (let i = 0; i < 10; i++) frame();
    const bare = handle.vehicles!()[0];
    expect(bare).not.toHaveProperty('tripId');
    expect(bare).not.toHaveProperty('delaySeconds');
    expect(bare).not.toHaveProperty('nextStopEtaMs');
    expect(bare).not.toHaveProperty('releaseId');
    expect(bare).not.toHaveProperty('serviceDate');
  });
});

describe('12 Hz source updates, not one per frame', () => {
  it('pushes the vehicle source about twelve times in a second of sixty moving frames, and counts every frame', async () => {
    const { handle, frame, vehicles, container, map } = await harness();
    // A street-level camera: every 12 Hz step of the converging mark is a visible one (visibleStep).
    map.pxPerDegree = 1e6;
    handle.update([B], [CLOSURE]);
    const before = vehicles().calls.length;
    for (let i = 0; i < 60; i++) frame();
    const pushes = vehicles().calls.length - before;
    expect(SOURCE_UPDATE_HZ).toBe(12);
    expect(pushes).toBeGreaterThanOrEqual(11);
    expect(pushes).toBeLessThanOrEqual(13);
    expect(Number(container.dataset.frames)).toBeGreaterThanOrEqual(59);
  });

  // Round 4 kiosk lane, handoff A2: MapLibre re-tiles the vehicle source and repaints the whole scene for every
  // push, and at the wall's zoom 13 a tram's 12 Hz step is a seventeenth of a pixel. A push is made only when the
  // picture would differ by a visible step (vehicle-features.ts visibleStep); the loop stays awake while
  // the model still moves, and a camera move pushes the next frame whatever moved under it.
  it('pushes only a visible step: sub-pixel motion at a city zoom pushes a few times where the street pushed twelve, the loop stays awake, and a camera move pushes at once', async () => {
    const city = await harness();
    city.handle.update([B], [CLOSURE]);
    const cityBefore = city.vehicles().calls.length;
    for (let i = 0; i < 60; i++) city.frame();
    const cityPushes = city.vehicles().calls.length - cityBefore;
    const street = await harness();
    street.map.pxPerDegree = 1e6;
    street.handle.update([B], [CLOSURE]);
    const streetBefore = street.vehicles().calls.length;
    for (let i = 0; i < 60; i++) street.frame();
    const streetPushes = street.vehicles().calls.length - streetBefore;
    expect(streetPushes).toBeGreaterThanOrEqual(11);
    expect(cityPushes).toBeGreaterThanOrEqual(1);
    expect(cityPushes).toBeLessThan(streetPushes / 2);
    // Awake: the mark still converges, so the loop keeps asking for frames and counting them.
    expect(city.pending()).toBe(1);
    expect(Number(city.container.dataset.frames)).toBeGreaterThanOrEqual(59);
    // A camera move: the next due frame pushes though nothing moved a visible step since the last push.
    const moved = city.vehicles().calls.length;
    city.map.fire('move');
    city.frame(100);
    expect(city.vehicles().calls.length).toBe(moved + 1);
    // What is pushed is the model's own position, never a stale one: the last push lies where the model is.
    const last = city.vehicles().calls.at(-1) as FC;
    expect(last.features[0]!.properties.id).toBe('vehicle:1');
    city.handle.destroy();
    street.handle.destroy();
  });

  // The step is each mark's displacement since the last push, never a grid: fifteen marks gliding at different
  // phases crossed a half-pixel grid line in almost every push (the live wall pushed 8.7 a second where the base
  // pushed 12), while the fastest mark's own half pixel comes about once a second at the wall's zoom.
  it('visibleStep: a push when any mark has moved half a pixel since the last push, turned five degrees, faded a tenth, changed its number, or entered or left the view; not for a crowd creeping under it', () => {
    const view = { width: 400, height: 300, scale: 1 };
    // A projection in px straight from the plane (metres are px here), so the arithmetic is the test's own.
    const project = ([lon, lat]: [number, number]) => { const p = toPlane(lon, lat); return { x: p.x, y: p.y }; };
    const mark = (id: string, x: number, y: number, over: Partial<Drawn> = {}): Drawn => ({ id, type: 0, p: { x, y }, heading: null, speed: 0, confidence: 1, onShape: null, ...over } as Drawn);
    const marks = (list: Drawn[]) => visibleMarks(list, { project, ...view });
    const first = marks([mark('a', 100, 100), mark('b', 200, 100)]);
    expect(visibleStep(null, first)).toBe(true);
    // Both creep 0.4 px each: no push, however many pushes were skipped (the displacement is against the last push).
    expect(visibleStep(first, marks([mark('a', 100.4, 100), mark('b', 200.4, 100)]))).toBe(false);
    expect(visibleStep(first, marks([mark('a', 100.49, 100.49), mark('b', 200.49, 100.49)]))).toBe(false);
    // One of them reaches half a pixel: a push.
    expect(visibleStep(first, marks([mark('a', 100.51, 100), mark('b', 200.4, 100)]))).toBe(true);
    // A mark entering the view, or leaving it; one beyond the margin does not count.
    expect(visibleStep(first, marks([mark('a', 100, 100), mark('b', 200, 100), mark('c', 300, 200)]))).toBe(true);
    expect(visibleStep(first, marks([mark('a', 100, 100)]))).toBe(true);
    expect(marks([mark('a', 100, 100), mark('far', 1000, 1000)]).size).toBe(1);
    // A turn of five degrees, a shade of alpha, a facing found, a number: each a push; under them none.
    const facing = (deg: number) => ({ heading: { x: Math.sin((deg * Math.PI) / 180), y: Math.cos((deg * Math.PI) / 180) } });
    const turned = marks([mark('a', 100, 100, facing(0)), mark('b', 200, 100)]);
    expect(visibleStep(turned, marks([mark('a', 100, 100, facing(4)), mark('b', 200, 100)]))).toBe(false);
    expect(visibleStep(turned, marks([mark('a', 100, 100, facing(5)), mark('b', 200, 100)]))).toBe(true);
    expect(visibleStep(first, turned)).toBe(true); // the facing found
    // markAlpha floors at MIN_ICON_ALPHA: a tenth of alpha is a larger step of confidence.
    expect(visibleStep(first, marks([mark('a', 100, 100, { confidence: 0.98 }), mark('b', 200, 100)]))).toBe(false);
    expect(visibleStep(first, marks([mark('a', 100, 100, { confidence: 0.3 }), mark('b', 200, 100)]))).toBe(true);
    expect(visibleStep(first, marks([mark('a', 100, 100, { short: '6' }), mark('b', 200, 100)]))).toBe(true);
    // Without a camera every mark counts and any motion is a step.
    const blind = visibleMarks([mark('a', 100, 100), mark('far', 1000, 1000)], { width: 0, height: 0, scale: 1 });
    expect(blind.size).toBe(2);
    expect(visibleStep(blind, visibleMarks([mark('a', 100.01, 100), mark('far', 1000, 1000)], { width: 0, height: 0, scale: 1 }), 0)).toBe(true);
  });

  it('takes the clustering pass only on the frames that push: a fleet that has stopped moving pushes nothing at all', async () => {
    const { frame, vehicles } = await harness();
    // The one report is half a minute old; the model converges onto it and
    // then has nothing left to say, so the loop parks.
    for (let i = 0; i < 300; i++) frame();
    const before = vehicles().calls.length;
    for (let i = 0; i < 120; i++) frame();
    expect(vehicles().calls.length - before).toBe(0);
  });

  it('under reduced motion steps once a second on the injected timer pair, with no frame requests and no global setTimeout (R-F6)', async () => {
    const globalTimer = vi.spyOn(globalThis, 'setTimeout');
    try {
      const { handle, frame, vehicles, pending, timers, tickTimers } = await harness({ reducedMotion: true });
      expect(pending()).toBe(0);
      expect(timers.filter((timer) => !timer.cleared)).toHaveLength(1);
      handle.update([B], [CLOSURE]);
      const before = vehicles().calls.length;
      for (let i = 0; i < 60; i++) frame();
      expect(vehicles().calls.length - before).toBe(0);
      tickTimers();
      expect(vehicles().calls.length - before).toBe(1);
      const armed = timers.filter((timer) => !timer.cleared);
      expect(armed).toHaveLength(1);
      expect(armed[0]!.ms).toBe(1000);
      expect(globalTimer).not.toHaveBeenCalled();
    } finally {
      globalTimer.mockRestore();
    }
  });
});

describe('lifecycle', () => {
  it('pause() withdraws the pending frame and requests none until resume() (R-F6: a frozen dashboard animates nothing)', async () => {
    const { handle, frame, container, pending } = await harness();
    handle.update([B], [CLOSURE]);
    frame();
    expect(pending()).toBe(1);
    handle.pause();
    expect(pending()).toBe(0);
    const pausedAt = container.dataset.frames;
    frame(); frame();
    expect(container.dataset.frames).toBe(pausedAt);
    handle.resume();
    expect(pending()).toBe(1);
    frame(); frame();
    expect(container.dataset.frames).toBe('1');
  });

  it('a camera move while paused repaints the last frame once at the new camera: merged marks part and nothing is reckoned forward (owner, 5 Oct 2026)', async () => {
    const CLOSE: MapPoint = { ...A, id: 'vehicle:2', lon: A.lon + 0.001, title: '11', routeId: '11' };
    const { handle, map, frame, vehicles, pending, container } = await harness({ points: [A, CLOSE], extra: { symbolScale: 2 } });
    frame();
    expect((vehicles().calls.at(-1) as FC).features.map((f) => f.properties.id)).toEqual(['cluster:vehicle:1,vehicle:2']);
    const pushes = vehicles().calls.length;
    handle.pause();
    expect(pending()).toBe(0);
    const framesAt = container.dataset.frames;
    // The camera moves in to street level (0.001° is now 100 px): the two pills no longer overlap, so the merged
    // mark, pushed for the old camera, would stand between two trams nobody sees merged. One beat, one push.
    map.pxPerDegree = 1e5;
    map.fire('move');
    map.fire('move');
    expect(pending()).toBe(1);
    frame();
    expect(vehicles().calls.length).toBe(pushes + 1);
    expect((vehicles().calls.at(-1) as FC).features.map((f) => f.properties.id).sort()).toEqual(['vehicle:1', 'vehicle:2']);
    expect(container.dataset.frames).toBe(framesAt);
    expect(pending()).toBe(0);
    // Running, the loop's own next frame does it (onCameraMove nudges): no extra beat is queued.
    handle.resume();
    const queued = pending();
    map.fire('move');
    expect(pending()).toBe(queued);
  });

  it('applies a report that arrived before the library loaded, draws the artefact\u2019s network and stops once, and stops everything on destroy', async () => {
    const { handle, map, container, frame, loadNetwork, timers, tickTimers } = await harness({ points: [], lines: [], loadNetwork: vi.fn(async () => NET), load: false });
    handle.update([QUAKE, A], [CLOSURE]);
    map.fire('load');
    expect((map.getSource('places')!.data as FC).features).toHaveLength(1);
    expect((map.getSource('closures')!.data as FC).features).toHaveLength(1);
    // Round 4 kiosk lane, handoff A1: the named sources are created empty with the style and filled after it,
    // each its own task on the page's clock -- the stops first (the frame's beads and names), then the lines --
    // so the first vehicles and the overlays are on the screen before 2,000 platforms and every shape are built.
    expect((map.getSource('network')!.data as FC).features).toHaveLength(0);
    expect((map.getSource('stops')!.data as FC).features).toHaveLength(0);
    expect(timers.filter((t) => !t.cleared)).toHaveLength(1);
    tickTimers();
    expect((map.getSource('stops')!.calls.at(-1) as FC).features.length).toBeGreaterThan(1000);
    expect(map.getSource('network')!.calls).toHaveLength(0);
    tickTimers();
    expect((map.getSource('network')!.calls.at(-1) as FC).features.length).toBeGreaterThan(100);
    expect(timers.filter((t) => !t.cleared)).toHaveLength(0);
    // Once each: the artefact was in hand before the style, and the style's own slices are the only ones.
    expect(map.getSource('stops')!.calls).toHaveLength(1);
    expect(map.getSource('network')!.calls).toHaveLength(1);
    expect(loadNetwork).toHaveBeenCalledTimes(1);
    expect(handle.network!()).toBe(NET);
    handle.destroy();
    expect(map.removed).toBe(true);
    const frames = container.dataset.frames;
    frame();
    expect(container.dataset.frames).toBe(frames);
  });
});

describe('the map for people who cannot see it (R-F5), and its credit', () => {
  it('names the container as a region from the first moment, puts role="img" with the same label on the canvas alone (keeping its tab stop), labels the controls in the page\u2019s language and hands MapLibre the linked credit', async () => {
    const container = document.createElement('div');
    container.id = 'u-pokretu-map-slot';
    document.body.appendChild(container);
    const handle = createCityMap(
      { container, ariaLabel: 'Karta: 3 vozila, 1 zatvaranje', points: [], lines: [], loadNetwork: async () => null },
      { loadMaplibre: async () => lib as never, raf: () => 1, cancel: () => {}, now: () => T0 },
    );
    expect(container.getAttribute('role')).toBe('region');
    expect(container.getAttribute('aria-label')).toBe('Karta: 3 vozila, 1 zatvaranje');
    await flush();
    const canvas = container.querySelector<HTMLCanvasElement>('canvas.maplibregl-canvas')!;
    expect(canvas.getAttribute('role')).toBe('img');
    expect(canvas.getAttribute('aria-labelledby')).toBe('u-pokretu-map-slot');
    expect(canvas.hasAttribute('aria-label')).toBe(false);
    expect(canvas.getAttribute('tabindex')).toBe('0');
    const map = FakeMap.instances[0]!;
    const attribution = map.controls.find((c) => (c as FakeControl).options.customAttribution !== undefined) as FakeControl;
    expect(String(attribution.options.customAttribution)).toContain('href="https://www.openstreetmap.org/copyright"');
    expect(String(attribution.options.customAttribution)).toContain('Protomaps');
    expect((map.options.locale as Record<string, string>)['NavigationControl.ZoomIn']).toBe('Približi');
    handle.destroy();
  });

  it('a public screen gets no pointer handling and no zoom buttons, but keeps the credit', async () => {
    const { map } = await harness({ extra: { interactive: false } });
    expect(map.options.interactive).toBe(false);
    expect(map.controls).toHaveLength(1); // the credit alone: a scale bar belongs to a map one can move (kajimafix 01.8)
  });

  it('an image the style names but the sprite lacks is answered with one transparent pixel, once, so nothing is logged every frame and nothing is drawn', async () => {
    const { map } = await harness();
    map.fire('styleimagemissing', { id: 'townhall' });
    const image = map.images.get('townhall')!;
    expect(image.image).toMatchObject({ width: 1, height: 1 });
    expect([...image.image.data]).toEqual([0, 0, 0, 0]);
    map.fire('styleimagemissing', { id: 'townhall' });
    expect(map.images.get('townhall')).toBe(image);
    map.fire('styleimagemissing', {});
    expect(map.images.size).toBe(OVERLAY_IMAGE_IDS.length + 1); // the overlay images and the one stand-in
  });
});

describe('the basemap and the overlays on it', () => {
  it('builds the same-origin vector style for the document\u2019s theme at the opening zoom, puts the network and closures under the first label layer and everything else on top, one SDF image set, eight sources', async () => {
    document.documentElement.setAttribute('data-theme-resolved', 'dark');
    const { map } = await harness();
    const style = map.options.style as { sources: Record<string, { tiles: string[] }>; name: string };
    expect(style.name).toBe('Kaj ima? dark');
    expect(style.sources.basemap!.tiles[0]).toBe('https://zagreb.example/maps/zagreb-v1/{z}/{x}/{y}.mvt');
    expect(map.options).toMatchObject({ minZoom: 10, maxZoom: 18, dragRotate: false, interactive: true, zoom: 13 });
    expect(map.options.zoom as number).toBeGreaterThanOrEqual(overlays.PILL_ZOOM); // numbered pills from the first glance
    const ids = map.layers.map((l) => l.id);
    expect(ids.indexOf('network-tram')).toBeLessThan(ids.indexOf('address_label'));
    expect(ids.indexOf('closures')).toBeLessThan(ids.indexOf('address_label'));
    expect(ids.indexOf('vehicles')).toBeGreaterThan(ids.indexOf('places_locality'));
    expect(ids.indexOf('selection-ring')).toBeGreaterThan(ids.indexOf('vehicles'));
    // On a phone the own stop's disc stays under the pills (on the wall it is laid over them, overlays.test.ts).
    expect(ids.indexOf('screen-stop')).toBeLessThan(ids.indexOf('vehicles'));
    expect([...map.images.keys()]).toEqual(OVERLAY_IMAGE_IDS);
    // The pill and the plate carry their stretch metadata over the SDF defaults; the fixed marks only the defaults.
    const [pill, plate] = overlays.overlayImages(1);
    expect(map.images.get('vehicle-pill')!.options).toEqual({ sdf: true, pixelRatio: 2, ...pill!.options });
    expect(map.images.get('vehicle-plate')!.options).toEqual({ sdf: true, pixelRatio: 2, ...plate!.options });
    expect(map.images.get('vehicle-pill')!.options).toHaveProperty('stretchX');
    expect(map.images.get('vehicle-nose')!.options).toEqual({ sdf: true, pixelRatio: 2 });
    // No ambient highlight source any more (owner, 5 Oct 2026: the ring that followed the wall's sentence is gone).
    expect([...map.sources.keys()].sort()).toEqual(['bodies', 'closures', 'network', 'outline', 'places', 'screen-stop', 'stops', 'vehicles']);
    expect(map.getSource('bodies')!.data).toEqual({ type: 'FeatureCollection', features: [] });
  });

  it('draws the stretchable pill and plate at the map\u2019s own symbol scale and, when the scale changes, replaces exactly those two, with the fit padding following', async () => {
    const { map, handle } = await harness({ extra: { symbolScale: 2, presentationProfile: 'desktop', interactive: false } });
    const at = (scale: number) => overlays.overlayImages(scale);
    // Drawn at the wall's scale: MapLibre never multiplies a stretchable image's fixed ends by icon-size.
    expect(map.images.get('vehicle-pill')!.image.width).toBe(at(2)[0]!.image.width);
    expect(map.images.get('vehicle-plate')!.options).toEqual({ sdf: true, pixelRatio: 2, ...at(2)[1]!.options });
    const nose = map.images.get('vehicle-nose');
    // The same scale again replaces nothing.
    handle.setPresentationProfile!('desktop', 2);
    expect(map.removedImages).toEqual([]);
    // A new scale (the wall's display scale moved) replaces the two that stretch, and nothing else.
    handle.setPresentationProfile!('desktop', 3);
    expect(map.removedImages).toEqual(['vehicle-pill', 'vehicle-plate']);
    expect(map.images.get('vehicle-pill')!.image.width).toBe(at(3)[0]!.image.width);
    expect(map.images.get('vehicle-pill')!.options).toEqual({ sdf: true, pixelRatio: 2, ...at(3)[0]!.options });
    expect(map.images.get('vehicle-nose')).toBe(nose);
    expect([...map.images.keys()].sort()).toEqual([...OVERLAY_IMAGE_IDS].sort());
    // The layer's fit padding and number grow with the same scale, at icon-size 1.
    expect(map.layout['vehicles']).toMatchObject({ 'text-size': 36, 'icon-text-fit-padding': [3 * overlays.PILL_FIT_PAD_Y, 3 * overlays.PILL_FIT_PAD_X, 3 * overlays.PILL_FIT_PAD_Y, 3 * overlays.PILL_FIT_PAD_X] });
  });

  it('flips theme through paint properties and the sprite, never a setStyle, and follows <html data-theme-resolved> live', async () => {
    const { map, handle } = await harness();
    const layersBefore = map.layers.length;
    handle.setTheme!('dark');
    // Read the live paint back through basemap.ts's own exports rather than a literal re-pin,
    // so this assertion never again needs an edit when a basemap task changes the palette
    // (fix round 1, T1.2 finding: test/motion/* must pass without edits).
    expect(map.paint['background']?.['background-color']).toBe(basemap.flavorFor('dark').background);
    expect(map.paint['vehicles']?.['icon-halo-color']).toEqual(['case', ['get', 'cluster'], basemap.OVERLAY_DARK.selection, basemap.OVERLAY_DARK.halo]);
    expect(map.sprite).toBe('https://zagreb.example/maps/sprites/dark');
    expect(map.layers).toHaveLength(layersBefore);
    document.documentElement.setAttribute('data-theme-resolved', 'light');
    await new Promise((r) => setTimeout(r, 0));
    expect(map.paint['background']?.['background-color']).toBe(basemap.flavorFor('light').background);
    expect(map.sprite).toBe('https://zagreb.example/maps/sprites/light');
  });
});

describe('the vehicle bodies under the pills', () => {
  type BodyFC = { features: { geometry: { type: string; coordinates: [number, number][] }; properties: Record<string, unknown> }[] };
  const EMPTY = { type: 'FeatureCollection', features: [] };

  it('pushes one LineString per vehicle with every pill push from BODY_ZOOM up, empties the source once below it and leaves it alone until the camera comes back', async () => {
    const { map, handle, frame, vehicles } = await harness();
    const bodies = () => map.getSource('bodies')!;
    map.zoom = 17;
    map.pxPerDegree = 1e6; // a street-level camera: every 12 Hz step is a visible one, so the pills go on being pushed
    handle.update([B], [CLOSURE]); // two fixes east: the facing is evident, so the body knows which way to lie
    for (let i = 0; i < 10; i++) frame();
    const fc = bodies().calls.at(-1) as BodyFC;
    expect(fc.features).toHaveLength(1);
    expect(fc.features[0]!.geometry.type).toBe('LineString');
    expect(fc.features[0]!.properties).toEqual({ id: 'vehicle:1', kind: 'tram', routeId: '6', depot: false, alpha: expect.any(Number) });
    // One tram length, on the plane the model reckons in.
    const [a, b] = fc.features[0]!.geometry.coordinates.map(([lon, lat]) => toPlane(lon, lat));
    expect(Math.hypot(b!.x - a!.x, b!.y - a!.y)).toBeCloseTo(32, 6);
    // Pushed on the pills' 12 Hz grid, never on its own.
    expect(bodies().calls.length).toBe(vehicles().calls.length);
    expect(bodies().calls.length).toBeGreaterThan(0);
    // Out to 15: the layer would not draw them anyway, so the source is emptied
    // once, on the next push of the 12 Hz grid, and then skipped while the
    // pills go on being pushed.
    map.zoom = 15;
    map.fire('move');
    const before = bodies().calls.length;
    for (let i = 0; i < 6; i++) frame();
    expect(bodies().calls.slice(before)).toEqual([EMPTY]);
    const emptied = bodies().calls.length;
    const pills = vehicles().calls.length;
    for (let i = 0; i < 12; i++) frame();
    expect(vehicles().calls.length).toBeGreaterThan(pills);
    expect(bodies().calls.length).toBe(emptied);
    // Back in: the bodies return with the next push.
    map.zoom = 16;
    map.fire('move');
    for (let i = 0; i < 6; i++) frame();
    expect(bodies().calls.length).toBeGreaterThan(emptied);
    expect((bodies().calls.at(-1) as BodyFC).features).toHaveLength(1);
  });

  it('below BODY_ZOOM from the start nothing is ever pushed to the bodies source: it was created empty and stays so', async () => {
    const { map, handle, frame, vehicles } = await harness();
    map.zoom = 15;
    handle.update([B], [CLOSURE]);
    for (let i = 0; i < 10; i++) frame();
    expect(vehicles().calls.length).toBeGreaterThan(0);
    expect(map.getSource('bodies')!.calls).toEqual([]);
  });

  it('data-bodies counts the bodies MapLibre rendered, from the same census as the pills and the noses', async () => {
    const { map, container, frame } = await harness();
    frame();
    map.rendered = [
      { layer: { id: 'vehicle-bodies' }, properties: { id: 'vehicle:1' } },
      { layer: { id: 'vehicle-bodies' }, properties: { id: 'vehicle:2' } },
      { layer: { id: 'vehicles' }, properties: { id: 'vehicle:1', short: '6' } },
    ];
    map.fire('idle');
    expect(container.dataset.bodies).toBe('2');
    expect(container.dataset.pills).toBe('6');
    expect(container.dataset.noses).toBe('0');
  });

  it('a body across a tile seam is one body: the census counts vehicles, not the pieces MapLibre cut a line into', async () => {
    const { map, container, frame } = await harness();
    frame();
    // queryRenderedFeatures answers per tile, so a 32 m line lying over a
    // seam comes back once from each side -- the same feature twice.
    map.rendered = [
      { layer: { id: 'vehicle-bodies' }, properties: { id: 'vehicle:1' } },
      { layer: { id: 'vehicle-bodies' }, properties: { id: 'vehicle:1' } },
      { layer: { id: 'vehicle-bodies' }, properties: { id: 'vehicle:2' } },
      { layer: { id: 'vehicle-twoway-fore' }, properties: { id: 'cluster:1,2' } },
      { layer: { id: 'vehicle-twoway-fore' }, properties: { id: 'cluster:1,2' } },
    ];
    map.fire('idle');
    expect(container.dataset.bodies).toBe('2');
    expect(container.dataset.twoway).toBe('1');
  });
});

describe('the two-way arrows on an opposed merge', () => {
  it('data-twoway counts the fore arrows MapLibre rendered; data-noses goes on counting vehicle-noses alone', async () => {
    const { map, container, frame } = await harness();
    frame();
    map.rendered = [
      { layer: { id: 'vehicle-twoway-fore' }, properties: { id: 'cluster:a,b' } },
      { layer: { id: 'vehicle-twoway-aft' }, properties: { id: 'cluster:a,b' } },
      { layer: { id: 'vehicle-noses' }, properties: { id: 'vehicle:3' } },
      { layer: { id: 'vehicles' }, properties: { id: 'cluster:a,b', short: '6' } },
    ];
    map.fire('idle');
    expect(container.dataset.twoway).toBe('1');
    expect(container.dataset.noses).toBe('1');
    expect(container.dataset.pills).toBe('6');
  });
});

// WP2's marker census (the probe contract, §15.6): data-markers,
// data-unlabelled, data-bajs and data-overlaps, read back off what the city
// layers rendered, beside the vehicle census and on the same idle.
describe('the marker census of the city layers', () => {
  it('cold outage: publishes no provisional zero and reads the first settled city frame without a later poll', async () => {
    const { map, container, handle, frame, tickTimers } = await harness({ lib: cityLib, points: [], load: false });
    handle.setFeedState!('down');
    map.citySourceLoaded = false;
    map.fire('load');
    map.fire('idle');
    expect(container.dataset.markers).toBeUndefined();
    map.citySourceLoaded = true;
    map.rendered = [dot('bajs-a', bike('4', false)), badge('bajs-a', '4')] as typeof map.rendered;
    map.fire('render');
    expect(container.dataset.markers).toBeUndefined();
    frame(PROBE_SETTLE_MS);
    // With the feed held there is no perpetual render loop or eight-second
    // overlay refresh to rescue the initial reading.
    tickTimers();
    expect(container.dataset.markers).toBe('1');
    expect(container.dataset.unlabelled).toBe('0');
    expect(container.dataset.pills).toBe('');
    expect(container.dataset.zoom).toBe(map.zoom.toFixed(2));
    const queries = map.queries.length;
    handle.destroy();
    tickTimers();
    expect(map.queries).toHaveLength(queries);
  });
  // D2-e2e defect 6a: data-zoom was never written on an outage cold start. With the feed held, no
  // vehicle push, no basemap tile (every tile request fails) and nothing drawn at all, the first
  // settled still frame still publishes the camera, whichever of the tile errors and 'load' comes first.
  it.each([['after', false], ['before', true]] as const)('outage with no vehicles and no tiles: writes data-zoom on the settled frame (tile errors %s load)', async (_order, early) => {
    const { map, container, handle, frame, tickTimers } = await harness({ lib: cityLib, points: [], load: false });
    handle.setFeedState!('down');
    const tileError = () => map.fire('error', { sourceId: basemap.BASEMAP_SOURCE, error: new Error('404'), tile: {} });
    if (early) tileError();
    map.fire('load');
    if (!early) tileError();
    map.rendered = [] as typeof map.rendered;
    map.fire('render');
    expect(container.dataset.zoom).toBeUndefined();
    frame(PROBE_SETTLE_MS);
    tickTimers();
    expect(container.dataset.zoom).toBe(map.zoom.toFixed(2));
    expect(container.dataset.markers).toBe('0');
    expect(container.dataset.pills).toBe('');
    handle.destroy();
  });
  const at = (lon: number, lat: number) => ({ type: 'Point', coordinates: [lon, lat] });
  const dot = (id: string, props: Record<string, unknown>, lon = 15.97, lat = 45.81): RenderedFeature =>
    ({ layer: { id: CENSUS_LAYERS.dots }, properties: { id, ...props }, geometry: at(lon, lat) });
  const badge = (id: string, text: string): RenderedFeature => ({ layer: { id: CENSUS_LAYERS.badges }, properties: { id, badge: text } });
  const label = (id: string, title: string): RenderedFeature => ({ layer: { id: CENSUS_LAYERS.labels }, properties: { id, title } });
  const bike = (badgeText: string, spent: boolean, extra: Record<string, unknown> = {}) => ({ category: 'bikes', badge: badgeText, spent, eventCount: 0, priority: 2, ...extra });
  /** The FakeMap's projection: 10 000 px per degree from 15.9 E, 45.9 N. */
  const anchor = (f: RenderedFeature) => {
    const [lon, lat] = (f.geometry?.coordinates ?? []) as number[];
    return lon === undefined || lat === undefined ? null : { x: (lon - 15.9) * 1e4, y: (45.9 - lat) * 1e4 };
  };
  const OPEN = { width: 0, height: 0 };

  it('censuses live compact dots and then the availability discs across the exact zoom boundary', async () => {
    const { map, container, handle } = await harness({ lib: cityLib, points: [], extra: { zoom: 13.999, zoomBikeDetails: true } });
    const dots = [
      dot('bajs-a', bike('4', false)), dot('bajs-b', bike('0', true)), dot('bajs-c', bike('', true)),
      dot('bajs-d', bike('8', false, { far: true })),
    ].map((f) => ({ ...f, layer: { id: 'city-bike-dots' } }));
    map.rendered = dots;
    map.fire('idle');
    expect(container.dataset.bajs).toBe('counted:0;zero:0;blank:0;far:4');
    expect(container.dataset.unlabelled).toBe('0');
    expect(container.dataset.markers).toBe('4');
    map.zoom = 14; // same rounded data-zoom, different presentation
    map.rendered = [...dots, badge('bajs-a', '4')];
    map.fire('idle');
    expect(container.dataset.bajs).toBe('counted:1;zero:1;blank:1;far:1');
    expect(container.dataset.unlabelled).toBe('0');
    handle.destroy();
  });

  it('names the three city layers city-layers.ts draws, and half the size of the count inside a disc', () => {
    expect(cityPlaces.CITY_LAYERS).toEqual(expect.arrayContaining(Object.values(CENSUS_LAYERS)));
    expect(CENSUS_COUNT_HALF_PX * 2).toBe(cityPlaces.BIKE_COUNT_PX);
  });

  // Decision 60: the empty station is a small teal dot and its "0" is not drawn; it is still the zero, not a mute mark.
  it('sorts the BAJS discs by what they say: a number, the small dot of an empty station, the grey blank and the far dot; none of them is unlabelled', () => {
    const census = markerCensus([
      dot('bajs-a', bike('4', false)), badge('bajs-a', '4'),
      dot('bajs-b', bike('0', true)),
      dot('bajs-c', bike('', true)),
      dot('bajs-d', bike('', false, { far: true })),
      dot('culture-1', { category: 'culture', badge: '2', eventCount: 2 }), badge('culture-1', '2'), label('culture-1', 'Gavella'),
    ], anchor, OPEN, [], 1);
    expect(census).toEqual({ markers: 5, unlabelled: 0, bajs: { counted: 1, zero: 1, blank: 1, far: 1 }, covered: 0, discPills: 0 });
  });

  it('counts a mark without a whole-number count or a name as unlabelled: a "?", a "+3", a lost number, a nameless air station', () => {
    const census = markerCensus([
      dot('q', bike('?', true)), badge('q', '?'),
      dot('plus', { category: 'culture', badge: '+3' }), badge('plus', '+3'),
      // A disc whose number MapLibre did not draw is not the deliberate blank: it has a count to show.
      dot('lost', bike('7', false)),
      dot('air-1', { category: 'air', badge: '' }),
      // A name is enough: the paired map names its stations, with the older "?" still in the disc.
      dot('named', bike('?', true)), badge('named', '?'), label('named', 'BAJS Trg'),
    ], anchor, OPEN, [], 1);
    expect(census.markers).toBe(5);
    expect(census.unlabelled).toBe(4);
    expect(census.bajs).toEqual({ counted: 0, zero: 0, blank: 0, far: 0 });
  });

  it('counts a mark once across a tile seam, and not at all when only its edge reaches in from off the screen', () => {
    const view = { width: 1000, height: 1000 };
    const census = markerCensus([
      dot('seam', bike('3', false)), dot('seam', bike('3', false)), badge('seam', '3'), badge('seam', '3'),
      // 15.899 E is x = -10: the disc's edge is on the screen, its number is not.
      dot('edge', bike('', true), 15.899, 45.81),
    ], anchor, view, [], 2);
    expect(census).toEqual({ markers: 1, unlabelled: 0, bajs: { counted: 1, zero: 0, blank: 0, far: 0 }, covered: 0, discPills: 0 });
  });

  it('counts a mark whose number a pill covers, by the capsule MapLibre draws at the map scale, and the pills over each such number', () => {
    // bajs-a at (700, 900); a one-digit pill 18 x 18 px at scale 2 is 36 x 36.
    const over = pillBox({ x: 710, y: 905 }, '6', 2);
    const beside = pillBox({ x: 760, y: 900 }, '6', 2);
    expect(over).toEqual({ left: 692, top: 887, right: 728, bottom: 923 });
    // A merged label is its glyphs' width: five digits at 6.5 px and two
    // separators at 3, plus 5.5 px each side -- narrower than the
    // clustering's table width for seven characters.
    expect(pillBox({ x: 0, y: 0 }, '6·11·12', 1).right).toBe(24.75);
    expect(pillBox({ x: 0, y: 0 }, '6·11·12', 1).right).toBeLessThan(pillWidthPx(7) / 2);
    const marks = [dot('bajs-a', bike('4', false)), badge('bajs-a', '4')];
    expect(markerCensus(marks, anchor, OPEN, [over], 2).covered).toBe(1);
    expect(markerCensus(marks, anchor, OPEN, [beside], 2).covered).toBe(0);
    // Covered is not unlabelled: MapLibre drew the number, a passing tram hides it.
    expect(markerCensus(marks, anchor, OPEN, [over], 2).unlabelled).toBe(0);
    // Two pills over one number count twice, so a covered disc is never more than the pills over it.
    const both = markerCensus(marks, anchor, OPEN, [over, pillBox({ x: 700, y: 912 }, '14', 2)], 2);
    expect([both.covered, both.discPills]).toEqual([1, 2]);
    expect(markerCensus(marks, anchor, OPEN, [beside], 2).discPills).toBe(0);
  });

  it('asks a venue for its name: a programme count alone leaves it unlabelled, unless the surface names no city place or the collision pass held the name back', () => {
    const venue = (id: string, lon = 15.97) => dot(id, { category: 'culture', badge: '2', eventCount: 2, priority: 0 }, lon);
    // Named: a mark that says what it is.
    expect(markerCensus([venue('v'), badge('v', '2'), label('v', 'Gavella')], anchor, OPEN, [], 1).unlabelled).toBe(0);
    // A disc saying "2" with no name says how many, not what: the review's framed Gavella below zoom 13.
    expect(markerCensus([venue('v'), badge('v', '2')], anchor, OPEN, [], 1).unlabelled).toBe(1);
    // The whole-city window names no city place at all, and there the count is the mark's word.
    expect(markerCensus([venue('v'), badge('v', '2')], anchor, OPEN, [], 1, { shown: false, suppressed: new Set() }).unlabelled).toBe(0);
    // A name yielding to a passing pill is a hidden name, not a missing one.
    expect(markerCensus([venue('v'), badge('v', '2'), venue('w', 15.98), badge('w', '1')], anchor, OPEN, [], 1, { shown: true, suppressed: new Set(['v']) }).unlabelled).toBe(1);
    // A station's count is still its label, names on or off.
    expect(markerCensus([dot('b', bike('4', false)), badge('b', '4')], anchor, OPEN, [], 1).unlabelled).toBe(0);
  });

  it('writes the census on the container at idle, beside the pills, and the names a pill crosses', async () => {
    const { map, container, frame } = await harness({ lib: cityLib, extra: { symbolScale: 2 } });
    frame();
    // A box-aware stand-in: a query box answers the features whose anchor lies inside it.
    const everything = (): RenderedFeature[] => map.rendered as RenderedFeature[];
    map.queryRenderedFeatures = (geometry, options) => {
      map.queries.push(geometry);
      const inLayers = everything().filter((f) => !options?.layers || options.layers.includes(f.layer.id));
      if (!Array.isArray(geometry)) return inLayers;
      const [[x1, y1], [x2, y2]] = geometry as [[number, number], [number, number]];
      return inLayers.filter((f) => { const p = anchor(f); return p !== null && p.x >= x1 && p.x <= x2 && p.y >= y1 && p.y <= y2; });
    };
    map.rendered = [
      { layer: { id: 'vehicles' }, properties: { id: 'vehicle:1', short: '6' }, geometry: at(15.971, 45.81) },
      dot('bajs-a', bike('4', false)), badge('bajs-a', '4'),
      dot('bajs-b', bike('0', true), 15.95, 45.85), badge('bajs-b', '0'),
      dot('bajs-c', bike('', true), 15.96, 45.86),
      { layer: { id: 'stop-labels' }, properties: { id: '106_1', name: 'Trg bana J. Jelačića' }, geometry: at(15.9705, 45.8101) },
      { layer: { id: 'stop-labels' }, properties: { id: '107_1', name: 'Zrinjevac' }, geometry: at(15.99, 45.80) },
    ] as typeof map.rendered;
    map.fire('idle');
    expect(container.dataset.pills).toBe('6');
    expect(container.dataset.markers).toBe('3');
    expect(container.dataset.unlabelled).toBe('0');
    expect(container.dataset.bajs).toBe('counted:1;zero:1;blank:1;far:0');
    expect(container.dataset.overlaps).toBe('discs:1;names:1');
  });

  it('writes the names the collision pass held back beside the overlaps: a candidate of a visible name layer that MapLibre did not place, and a venue whose name yields is not unlabelled', async () => {
    const venue: MapPoint = { id: 'culture-1', lon: 15.972, lat: 45.814, title: 'Gavella', place: 'city', props: { category: 'culture', badge: '1', eventCount: 1, priority: 0 } };
    const stop = { id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.9705, lat: 45.8101, routes: ['6'] } as never;
    const { map, container, frame, handle } = await harness({ lib: cityLib, points: [A, venue], extra: { symbolScale: 2, cityLabels: 'venues', stop } });
    map.zoom = 13.2;
    frame();
    // The venue's disc and count drew, its name did not; the screen's stop name drew.
    map.rendered = [
      dot('culture-1', { category: 'culture', badge: '1', eventCount: 1, priority: 0 }, 15.972, 45.814), badge('culture-1', '1'),
      { layer: { id: 'screen-stop-label' }, properties: { id: '106_1', name: 'Trg bana J. Jelačića' }, geometry: at(15.9705, 45.8101) },
    ] as typeof map.rendered;
    handle.update([A, venue], [CLOSURE]);
    map.fire('idle');
    expect(container.dataset.hiddenNames).toBe('1');
    expect(container.dataset.unlabelled).toBe('0');
    expect(container.dataset.discPills).toBe('0');
    // Placed now: nothing hidden.
    map.rendered = [...map.rendered, label('culture-1', 'Gavella')] as typeof map.rendered;
    handle.update([A, venue], [CLOSURE]);
    map.fire('idle');
    expect(container.dataset.hiddenNames).toBe('0');
    // The whole-city window draws no city names: nothing of theirs can be held back, and the count labels the venue.
    handle.setCityLabels!('none');
    map.rendered = map.rendered.filter((f) => f.layer.id !== CENSUS_LAYERS.labels) as typeof map.rendered;
    handle.update([A, venue], [CLOSURE]);
    map.fire('idle');
    expect(container.dataset.hiddenNames).toBe('0');
    expect(container.dataset.unlabelled).toBe('0');
  });

  it('counts the framed wall\u2019s venue as named at Kadar 8\u2019s zoom below 13: its name is drawn, or held back by a pill, never cut off by the zoom', async () => {
    const venue: MapPoint = { id: 'culture-1', lon: 15.972, lat: 45.814, title: 'Gavella', place: 'city', props: { category: 'culture', badge: '1', eventCount: 1, priority: 0 } };
    const { map, container, frame, handle } = await harness({ lib: cityLib, points: [A, venue], extra: { symbolScale: 2, cityLabels: 'venues' } });
    map.zoom = 12.86;
    frame();
    // The name did not draw (a pill over it): a hidden name, never a mark without one.
    map.rendered = [dot('culture-1', { category: 'culture', badge: '1', eventCount: 1, priority: 0 }, 15.972, 45.814), badge('culture-1', '1')] as typeof map.rendered;
    handle.update([A, venue], [CLOSURE]);
    map.fire('idle');
    expect(container.dataset.markers).toBe('1');
    expect(container.dataset.hiddenNames).toBe('1');
    expect(container.dataset.unlabelled).toBe('0');
    // The phone's Karta and every other map naming all city places ('all') name a venue below 13 too
    // (lane p-map, karta-unlabelled on production): its name is a candidate there, held back here, never cut off.
    handle.setCityLabels!('all');
    handle.update([A, venue], [CLOSURE]);
    map.fire('idle');
    expect(container.dataset.hiddenNames).toBe('1');
    expect(container.dataset.unlabelled).toBe('0');
  });

  it('re-takes the census at the next idle after update(), never on an idle with nothing new', async () => {
    const { map, container, handle, frame } = await harness({ lib: cityLib });
    frame();
    map.rendered = [dot('bajs-a', bike('4', false)), badge('bajs-a', '4')] as typeof map.rendered;
    map.fire('idle');
    expect(container.dataset.markers).toBe('1');
    const queried = map.queries.length;
    map.rendered = [dot('bajs-a', bike('4', false)), badge('bajs-a', '4'), dot('bajs-b', bike('', false))] as typeof map.rendered;
    map.fire('idle');
    expect(map.queries.length).toBe(queried);
    expect(container.dataset.markers).toBe('1');
    handle.update([A], [CLOSURE]);
    map.fire('idle');
    expect(container.dataset.markers).toBe('2');
    expect(container.dataset.unlabelled).toBe('1');
  });

  // A live wall never idles (the 12 Hz pushes keep MapLibre painting), so a
  // render on a still camera takes the census once its key has settled.
  it('takes the census on a still frame that has settled when no idle comes, and never while the camera moves', async () => {
    const { map, container, handle, frame } = await harness({ lib: cityLib });
    frame();
    map.rendered = [dot('bajs-a', bike('4', false)), badge('bajs-a', '4')] as typeof map.rendered;
    // The first frame with an untaken key only starts the clock.
    map.fire('render');
    expect(container.dataset.markers).toBeUndefined();
    frame(PROBE_SETTLE_MS / 2);
    map.fire('render');
    expect(container.dataset.markers).toBeUndefined();
    frame(PROBE_SETTLE_MS / 2);
    map.fire('render');
    expect(container.dataset.markers).toBe('1');
    // Taken: frames after it ask MapLibre nothing, however long they run.
    const queried = map.queries.length;
    frame(PROBE_SETTLE_MS * 3);
    map.fire('render');
    expect(map.queries.length).toBe(queried);
    // New evidence while the camera moves waits for the camera.
    handle.update([A], [CLOSURE]);
    map.rendered = [dot('bajs-a', bike('4', false)), badge('bajs-a', '4'), dot('bajs-b', bike('', false))] as typeof map.rendered;
    map.moving = true;
    map.fire('render');
    frame(PROBE_SETTLE_MS * 2);
    map.fire('render');
    expect(container.dataset.markers).toBe('1');
    expect(map.queries.length).toBe(queried);
    // Still again: the key settles and the census follows the evidence.
    map.moving = false;
    map.fire('render');
    expect(container.dataset.markers).toBe('1');
    frame(PROBE_SETTLE_MS);
    map.fire('render');
    expect(container.dataset.markers).toBe('2');
    expect(container.dataset.unlabelled).toBe('1');
  });
});

// Lane p-map (first production observation, karta-pills 4,442 ms): what the
// phone's Karta waited for before its first pill. The overlays went on at
// MapLibre's 'load', which waits for every basemap tile in view, and the
// census that says a pill is drawn waited for every city source and a
// further second. The pills depend on the vehicle data alone now.
describe('the first pills depend on the vehicle data alone', () => {
  const pill = { layer: { id: 'vehicles' }, properties: { id: 'vehicle:1', short: '6' } };

  it('DR1 review: a basemap failure after style load exits loading without discarding visible overlays', async () => {
    const { map, handle, statuses } = await harness({ load: false });
    map.basemapLoaded = false;
    map.fire('style.load');
    const vehicles = map.getSource('vehicles');
    expect(handle.status!()).toBe('loading');
    map.fire('error', { sourceId: basemap.BASEMAP_SOURCE, tile: {}, error: { url: 'https://zagreb.example/maps/tile.pbf' } });
    expect(handle.status!()).toBe('tiles-failed');
    expect(map.getSource('vehicles')).toBe(vehicles);
    expect((vehicles!.data as FC).features).toHaveLength(1);
    map.basemapLoaded = true;
    map.fire('sourcedata', { sourceId: basemap.BASEMAP_SOURCE, tile: {} });
    expect(handle.status!()).toBe('ready');
    expect(statuses).toEqual(['tiles-failed', 'ready']);
    // A lost WebGL context is genuinely unavailable, not merely a missing basemap.
    map.fire('webglcontextlost');
    map.fire('error', { sourceId: basemap.BASEMAP_SOURCE, tile: {} });
    expect(handle.status!()).toBe('unavailable');
    handle.destroy();
  });

  it('puts the overlays and the first vehicles on with the style, before the basemap tiles; ready once they are in', async () => {
    const { map, container, handle, statuses } = await harness({ load: false });
    map.basemapLoaded = false;
    map.fire('style.load');
    // The vehicles source carries the payload the map was made with from its first message to the worker.
    const first = map.getSource('vehicles')!.data as FC;
    expect(first.features.map((f) => f.properties.id)).toEqual(['vehicle:1']);
    expect(map.layers.some((l) => l.id === 'vehicles')).toBe(true);
    // The basemap is still streaming: the map is not ready yet, and nothing else waits for it.
    map.fire('render');
    expect(container.dataset.mapStatus).toBe('loading');
    map.basemapLoaded = true;
    map.fire('render');
    expect(container.dataset.mapStatus).toBe('ready');
    expect(statuses).toEqual(['ready']);
    // MapLibre's own 'load' after that changes nothing and adds nothing twice.
    const layers = map.layers.length;
    map.fire('load');
    expect(map.layers).toHaveLength(layers);
    expect(statuses).toEqual(['ready']);
    handle.destroy();
  });

  it('writes data-pills on the first frame that draws a pill, while the city sources still load and before the settle', async () => {
    const { map, container, frame } = await harness({ lib: cityLib });
    map.citySourceLoaded = false;
    frame();
    map.rendered = [pill];
    map.fire('render');
    expect(container.dataset.pills).toBe('6');
    // The marker census still waits for the city layers and the settle.
    expect(container.dataset.markers).toBeUndefined();
  });

  it('looks for the first pills at most every NAME_TICK_MS and stops once the census has read the key', async () => {
    const { map, container, frame } = await harness({ lib: cityLib });
    frame();
    map.rendered = [];
    map.fire('render');
    const looked = map.queries.length;
    map.fire('render');
    expect(map.queries.length).toBe(looked);
    frame(NAME_TICK_MS);
    map.fire('render');
    expect(map.queries.length).toBeGreaterThan(looked);
    // A map that draws no pill (vehicle dots below the pill zoom, say): the census answers '' and the looks end with it.
    frame(PROBE_SETTLE_MS);
    map.fire('render');
    expect(container.dataset.pills).toBe('');
    const settled = map.queries.length;
    for (let i = 0; i < 5; i++) { frame(NAME_TICK_MS); map.fire('render'); }
    expect(map.queries.length).toBe(settled);
  });
});

// Lane p-map3 (release smoke run 2: the ring tap at the canvas centre opened no board in 2 of 3, then 3 of 5): the
// map reports ready once the basemap is in, and a tap straight after it can land before MapLibre has laid out the
// screen-stop source, so the rendered ring is not there to be hit. The place's own stop is where the map says it
// is: a tap within its ring's reach opens it whether or not the ring has been drawn yet.
describe('the tap on the place\u2019s own ring as soon as the map is ready', () => {
  it('opens the own stop from its position before its ring is rendered, and nothing farther than its reach', async () => {
    const stop = { id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.97, lat: 45.81, routes: ['6'] };
    const { map, selections, handle } = await harness({ extra: { stop, hitTolerancePx: 22 } });
    map.rendered = [];
    // FakeMap.project: (15.97, 45.81) is (700, 900).
    map.fire('click', { point: { x: 712, y: 905 } });
    expect(selections.at(-1)).toMatchObject({ kind: 'stop', id: '106_1' });
    map.fire('click', { point: { x: 760, y: 900 } });
    expect(selections.at(-1)).toBeNull();
    handle.destroy();
  });
});

describe('selection and status', () => {
  it('select() lights exactly the selected thing through filters and fits the camera; a tap picks a vehicle over a stop, a stop over nothing, and reports each', async () => {
    const { map, handle, selections } = await harness({ loadNetwork: async () => NET });
    handle.select!({ kind: 'route', id: '6' }, { fit: true });
    expect(map.filters['network-selected']).toEqual(['all', ['==', ['get', 'route'], '6'], ['get', 'main']]);
    expect(map.paint['network-tram']?.['line-opacity']).toBe(0.14);
    expect(map.cameraCalls.at(-1)?.kind).toBe('fitBounds');
    map.rendered = [{ layer: { id: 'stops' }, properties: { id: 'S1', name: 'Črnomerec' } }, { layer: { id: 'vehicles' }, properties: { id: 'vehicle:1' } }];
    map.fire('click', { point: { x: 10, y: 10 } });
    expect(selections.at(-1)).toEqual({ kind: 'vehicle', id: 'vehicle:1' });
    expect(map.filters['vehicle-selected']).toEqual(['==', ['get', 'id'], 'vehicle:1']);
    expect(JSON.stringify(map.filters['vehicles'])).toContain('"vehicle:1"');
    map.rendered = [{ layer: { id: 'stops' }, properties: { id: 'S1', name: 'Črnomerec' } }];
    map.fire('click', { point: { x: 10, y: 10 } });
    expect(selections.at(-1)).toMatchObject({ kind: 'stop', id: 'S1' });
    map.rendered = [];
    map.fire('click', { point: { x: 10, y: 10 } });
    expect(selections.at(-1)).toBeNull();
    expect(map.filters['stops-selected']).toEqual(overlays.NEVER);
    expect(map.paint['network-tram']?.['line-opacity']).toEqual(overlays.NETWORK_OPACITY);
  });

  it('a basemap failure before load ends the loading state; after load overlays draw with tiles-failed and recover', async () => {
    const { map, statuses, handle } = await harness({ load: false });
    map.fire('error', { sourceId: 'basemap', tile: {}, error: { url: 'https://zagreb.example/maps/zagreb-v1/13/1/1.mvt' } });
    expect(handle.status!()).toBe('unavailable');
    map.fire('load');
    expect(handle.status!()).toBe('tiles-failed');
    expect(map.getSource('vehicles')).toBeDefined();
    expect(map.layers.some((l) => l.id === 'vehicles')).toBe(true);
    map.fire('sourcedata', { sourceId: 'basemap', tile: {} });
    expect(handle.status!()).toBe('ready');
    map.fire('error', { sourceId: 'basemap', tile: {}, error: {} });
    expect(statuses).toEqual(['unavailable', 'tiles-failed', 'ready', 'tiles-failed']);
    expect((await harness()).container.dataset.mapStatus).toBe('ready');
  });
  it('keeps the latest requested camera while the map library is still loading', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    let release!: (value: never) => void;
    const handle = createCityMap(
      { container, ariaLabel: 'Karta', points: [], center: [15.977, 45.813], zoom: 15 },
      { loadMaplibre: () => new Promise(resolve => { release = resolve; }), raf: () => 0, cancel: () => {} },
    );
    handle.setView!({ center: [15.96, 45.79], zoom: 13 });
    handle.setView!({ center: [16.02, 45.82], zoom: 14 });
    release(lib as never);
    await flush();
    const map = FakeMap.instances.at(-1)!;
    expect(map.options).toMatchObject({ center: [16.02, 45.82], zoom: 14 });
    map.fire('load');
    expect(map.cameraCalls.at(-1)).toMatchObject({ kind: 'jumpTo', options: { center: [16.02, 45.82], zoom: 14 } });
    expect(handle.status!()).toBe('ready');
    handle.destroy();
  });
  // Lane p-map3 (release smoke run 2: the Karta ring tap at the canvas centre missed 2 of 5): a frame is the
  // place at the canvas centre, whatever covers the map, and it lands in one step, so a tap as soon as the map is
  // ready finds the ring where the frame put it. A plain view still centres in the uncovered part and eases.
  it('lands a frame (setView with frame) centred and in one step, under a sheet; a plain view keeps its offset and ease', async () => {
    const { map, handle } = await harness({ extra: { presentationProfile: 'handheld', fitPadding: { bottom: 300 } } });
    map.cameraCalls.length = 0;
    handle.setView!({ center: [15.96, 45.79], zoom: 13, frame: true });
    expect(map.cameraCalls.at(-1)).toMatchObject({ kind: 'easeTo', options: { center: [15.96, 45.79], zoom: 13, offset: [0, 0], duration: 0 } });
    handle.setView!({ center: [15.97, 45.80], zoom: 13 });
    const plain = map.cameraCalls.at(-1)!;
    expect((plain.options.offset as number[])[1]).toBeLessThan(0);
    expect(plain.options.duration).toBeGreaterThan(0);
    handle.destroy();
  });
  it('a selection requested before initialization is fitted once its geometry exists', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    let release!: (value: never) => void;
    const handle = createCityMap(
      { container, ariaLabel: 'Karta', points: [], lines: [CLOSURE] },
      { loadMaplibre: () => new Promise(resolve => { release = resolve; }), raf: () => 0, cancel: () => {} },
    );
    handle.setView!({ center: [15.977, 45.813], zoom: 15 });
    handle.select!({ kind: 'closure', id: CLOSURE.id }, { fit: true });
    release(lib as never);
    await flush();
    const map = FakeMap.instances.at(-1)!;
    map.fire('load');
    expect(map.cameraCalls.at(-1)).toMatchObject({ kind: 'fitBounds', options: { bounds: [[15.957, 45.799], [15.959, 45.799]], maxZoom: 16 } });
    handle.destroy();
  });
  it('a person moving the map during startup cancels an older programmatic camera', async () => {
    const { map, handle } = await harness({ load: false });
    handle.setView!({ center: [16.02, 45.82], zoom: 14, selection: { kind: 'closure', id: CLOSURE.id } });
    map.fire('moveend', { originalEvent: {} });
    map.cameraCalls.length = 0;
    map.fire('load');
    expect(map.cameraCalls).toEqual([]);
  });
  it('relabels the attribution disclosure when the language changes in place', async () => {
    const { container, handle } = await harness();
    const toggle = document.createElement('summary');
    toggle.className = 'maplibregl-ctrl-attrib-button';
    container.appendChild(toggle);
    handle.setLocale!('en');
    expect(toggle.getAttribute('aria-label')).toBe('Map attribution');
    handle.setLocale!('hr');
    expect(toggle.getAttribute('aria-label')).toBe('Izvori karte');
  });
  it('a tile arriving before the style cannot certify the renderer as ready', async () => {
    const { map, handle } = await harness({ load: false });
    map.fire('error', { error: { url: 'https://zagreb.example/maps/sprites/light.json' } });
    expect(handle.status!()).toBe('unavailable');
    map.fire('sourcedata', { sourceId: 'basemap', tile: {} });
    expect(handle.status!()).toBe('unavailable');
    map.fire('load');
    expect(handle.status!()).toBe('ready');
  });
});

describe('without WebGL, following, the kiosk view and an outage', () => {
  it('without WebGL the map is unavailable, but the network and the model still serve the lists', async () => {
    FakeMap.failConstruction = true;
    const nets: unknown[] = [];
    const { handle, statuses } = await harness({ loadNetwork: async () => NET, load: false, extra: { onNetwork: (n: unknown) => nets.push(n) } });
    expect(statuses).toEqual(['unavailable']);
    expect(nets).toEqual([NET]);
    expect(handle.vehicles!().map((v) => v.id)).toEqual(['vehicle:1']);
    expect(handle.camera!()).toBeNull();
  });

  it('follow(id) selects and centres the vehicle and glides the camera with every push; a move the person makes ends it, the wrapper\u2019s own moves do not', async () => {
    const moves: unknown[] = [];
    const { map, handle, frame } = await harness({ extra: { onUserMove: (c: unknown) => moves.push(c) } });
    handle.update([B], [CLOSURE]);
    frame();
    handle.follow!('vehicle:1');
    expect(handle.following!()).toBe('vehicle:1');
    expect(handle.selection!()).toEqual({ kind: 'vehicle', id: 'vehicle:1' });
    const eases = map.cameraCalls.length;
    for (let i = 0; i < 12; i++) frame();
    expect(map.cameraCalls.length).toBeGreaterThan(eases);
    map.fire('moveend', {}); // the wrapper's own easeTo
    expect(handle.following!()).toBe('vehicle:1');
    map.fire('moveend', { originalEvent: {} }); // a drag
    expect(handle.following!()).toBeNull();
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ zoom: expect.any(Number) });
  });

  it('setView takes the kiosk adapter\u2019s shape: centre and zoom, a stop by id with its sibling platforms, a route with follow=true keeping its vehicles in frame; a route id is never a vehicle id', async () => {
    const { map, handle, frame } = await harness({ loadNetwork: async () => NET });
    const platform = NET.stops.find((s) => s.name === 'Črnomerec')!;
    handle.setView!({ center: [15.94, 45.81], zoom: 15, selectedStop: platform.id });
    expect(map.cameraCalls.at(-1)).toMatchObject({ kind: 'easeTo', options: { center: [15.94, 45.81], zoom: 15 } });
    expect(handle.selection!()).toMatchObject({ kind: 'stop', id: platform.id });
    expect(map.filters['stops-selected']).toEqual(['in', ['get', 'id'], ['literal', expect.arrayContaining([platform.id])]]);
    handle.setView!({ selectedRoute: '6', follow: true });
    expect(handle.selection!()).toEqual({ kind: 'route', id: '6' });
    expect(handle.following!()).toBe(true);
    expect(filterOf(map, 'vehicle-selected')).toEqual(overlays.NEVER); // the route, not a vehicle called "6"
    expect(filterOf(map, 'network-selected')).toEqual(['all', ['==', ['get', 'route'], '6'], ['get', 'main']]);
    handle.update([B], [CLOSURE]);
    const before = map.cameraCalls.length;
    for (let i = 0; i < 6; i++) frame();
    expect(map.cameraCalls.slice(before).some((c) => c.kind === 'fitBounds' || c.kind === 'easeTo')).toBe(true);
  });

  it('keeps route isolation and follow on camera-only setView and honors explicit clears', async () => {
    const route = { kind: 'route', id: '6' } as const;
    const { map, handle } = await harness({ lib: cityLib, loadNetwork: async () => NET,
      extra: { lineFocus: true, selection: route, follow: true } });
    const camera = { center: [15.96, 45.79] as [number, number], zoom: 13, frame: true };
    handle.setView!(camera);
    expect(handle.selection!()).toEqual(route);
    expect(handle.following!()).toBe(true);
    expect(map.layout['city-place-dots']?.visibility ?? (map.getLayer('city-place-dots') as basemap.StyleLayerLike).layout?.visibility).toBe('none');
    handle.setView!({ ...camera, follow: false });
    expect(handle.selection!()).toEqual(route);
    expect(handle.following!()).toBeNull();
    handle.setView!({ selection: null, selectedRoute: '6' });
    expect(handle.selection!()).toBeNull();
    handle.setView!({ selectedRoute: '6' });
    expect(handle.selection!()).toEqual(route);
    handle.setView!({ selectedRoute: null, selectedStop: null });
    expect(handle.selection!()).toBeNull();
  });

  it('keeps a vehicle follow when a camera-only setView restores presentation', async () => {
    const { handle } = await harness();
    handle.follow!(A.id);
    handle.setView!({ center: [A.lon, A.lat], zoom: 15 });
    expect(handle.selection!()).toEqual({ kind: 'vehicle', id: A.id });
    expect(handle.following!()).toBe(A.id);
    handle.setView!({ selection: null });
    expect(handle.following!()).toBeNull();
  });

  it('a stale copy keeps the motion going (R-TE5); only a down feed stops it, and live again the motion resumes', async () => {
    const { handle, frame, pending, container } = await harness();
    handle.update([B], [CLOSURE]);
    frame();
    handle.setFeedState!('stale');
    expect(container.dataset.feed).toBe('stale');
    expect(pending()).toBe(1); // the loop is still armed: a last-good copy is evidence with its own confidence
    handle.setFeedState!('down');
    expect(pending()).toBe(0);
    expect(container.dataset.feed).toBe('down');
    const heldAt = container.dataset.frames;
    frame(); frame();
    expect(container.dataset.frames).toBe(heldAt);
    handle.setFeedState!('live');
    expect(pending()).toBe(1);
  });

  it('an outage empties the drawn vehicles, not only the inputs: live to down clears the vehicle marks and their census and keeps the stops, the places and the city; live again, a vehicle comes back only from a fresh report (review-w, P1)', async () => {
    const bikes: MapPoint = { id: 'bajs-1', lon: 15.975, lat: 45.811, title: 'BAJS Trg', place: 'city', props: { category: 'bikes', badge: '4', spent: false, eventCount: 0, priority: 2 } };
    const { map, handle, frame, vehicles, container, clock } = await harness({ lib: cityLib, loadNetwork: async () => NET, points: [A, QUAKE, bikes] });
    const lastPush = () => vehicles().calls.at(-1) as FC | undefined;
    handle.setFeedState!('live');
    for (let i = 0; i < 12; i++) frame();
    expect(lastPush()!.features.map((f) => f.properties.id)).toEqual(['vehicle:1']);
    map.rendered = [{ layer: { id: 'vehicles' }, properties: { id: 'vehicle:1', short: '6' } }] as typeof map.rendered;
    map.fire('idle');
    expect(container.dataset.pills).toBe('6');
    // The kiosk's outage: the vehicle inputs emptied, then the feed state.
    const places = map.getSource('places')!.calls.length;
    const stops = map.getSource('stops')!.calls.length;
    handle.update([QUAKE, bikes], [CLOSURE]);
    handle.setFeedState!('down');
    expect(lastPush()!.features).toEqual([]);
    expect((map.getSource('bodies')!.calls.at(-1) as FC).features).toEqual([]);
    // What MapLibre draws now carries no pill, and the census says so.
    map.rendered = [];
    map.fire('idle');
    expect(container.dataset.pills).toBe('');
    // The stops were never touched and the places were set again, whole.
    expect(map.getSource('stops')!.calls.length).toBe(stops);
    expect(map.getSource('places')!.calls.length).toBeGreaterThan(places);
    expect((map.getSource('places')!.calls.at(-1) as FC).features.map((f) => f.properties.id)).toEqual(['q1']);
    expect((map.getSource('city-places')!.calls.at(-1) as FC).features.map((f) => f.properties.id)).toEqual(['bajs-1']);
    // Two hundred seconds into the outage: still nothing drawn.
    for (let i = 0; i < 20; i++) frame(10_000);
    expect(lastPush()!.features).toEqual([]);
    expect(handle.vehicles!()).toEqual([]);
    // Live again with no new report: the old tram does not come back from its history.
    handle.setFeedState!('live');
    for (let i = 0; i < 12; i++) frame();
    expect(lastPush()!.features).toEqual([]);
    // A fresh report draws it.
    handle.update([{ ...A, at: clock() - 1000 }, QUAKE, bikes], [CLOSURE]);
    for (let i = 0; i < 12; i++) frame();
    expect(lastPush()!.features.map((f) => f.properties.id)).toEqual(['vehicle:1']);
  });
});

describe('selection and status', () => {
  it('a selection reaches the map as filters through one styleDiff: the route lit, its stops marked, the rest dimmed, the camera on it; clearing puts NEVER back', async () => {
    const { map, handle } = await harness({ loadNetwork: async () => NET });
    handle.select!({ kind: 'route', id: '6' }, { fit: true });
    expect(map.filters['network-selected']).toEqual(['all', ['==', ['get', 'route'], '6'], ['get', 'main']]);
    expect(map.filters['stops-route']).toEqual(['in', '6', ['get', 'lines']]);
    expect(map.paint['network-tram']?.['line-opacity']).toBe(0.14);
    expect(map.cameraCalls.at(-1)?.kind).toBe('fitBounds'); // the route's whole geometry
    expect(handle.selection!()).toEqual({ kind: 'route', id: '6' });
    handle.select!(null);
    expect(map.filters['network-selected']).toEqual(overlays.NEVER);
    expect(map.paint['network-tram']?.['line-opacity']).toEqual(['interpolate', ['linear'], ['zoom'], 10, 0.4, 14, 0.55, 17, 0.7]);
    handle.setModes!(new Set([0]));
    expect(map.layout['network-bus']?.visibility).toBe('none');
    handle.setClosuresVisible!(false);
    expect(map.layout['closures']?.visibility).toBe('none');
  });

  it('line focus follows the selected vehicle to its line: the network hides, the route draws in its ZET colour, and a cluster with a member on it is that line’s mark', async () => {
    const LINE_COLOURS: Record<string, string> = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../app/src/data/zet-line-colours.json'), 'utf8')).colours;
    const { map, handle, frame } = await harness({ loadNetwork: async () => NET, extra: { lineFocus: true } });
    frame(); // the vehicle has to be drawn before its route can be focused
    handle.select!({ kind: 'vehicle', id: 'vehicle:1' });
    expect(map.layout['network-tram']?.visibility).toBe('none');
    expect(map.layout['network-bus']?.visibility).toBe('none');
    expect(map.filters['network-selected']).toEqual(['all', ['==', ['get', 'route'], '6'], ['get', 'main']]);
    expect(map.paint['network-selected']?.['line-color']).toBe(LINE_COLOURS['6']);
    // Off again: the whole network is back, and nothing but a route selection lights a line.
    handle.setLineFocus!(false);
    expect(map.layout['network-tram']?.visibility).toBe('visible');
    expect(map.filters['network-selected']).toEqual(overlays.NEVER);

    // F2 left a mixed cluster with routeId '' -- it took the inverted ink under
    // the very route it carries. A member on the focused line now names it.
    const tram = (id: string, short: string, lon: number): Drawn =>
      ({ id, type: 0, routeId: short, short, p: toPlane(lon, 45.81), heading: null, speed: 0, confidence: 1, onShape: null });
    const drawn = [tram('a', '6', 15.97), tram('b', '11', 15.971)];
    const project = ([lon]: [number, number]): { x: number; y: number } => ({ x: (lon - 15.9) * 1e4, y: 0 });
    expect(vehiclesToGeoJson(drawn, { project }).features[0]!.properties.routeId).toBe('');
    expect(vehiclesToGeoJson(drawn, { project, focusedRoute: '11' }).features[0]!.properties.routeId).toBe('11');
    expect(vehiclesToGeoJson(drawn, { project, focusedRoute: '2' }).features[0]!.properties.routeId).toBe('');
  });

  const bikeAtTram: MapPoint = { ...A, id: 'bajs-1', at: undefined, title: 'BAJS Trg', place: 'city', props: { category: 'bikes', badge: '7' } };
  const venue: MapPoint = { ...bikeAtTram, id: 'gavella', lon: 15.969, title: 'Gavella', props: { category: 'culture', badge: '3', eventCount: 3 } };
  const bus: MapPoint = { ...A, id: 'vehicle:2', lon: 15.98, type: 3, routeId: '150', title: '150' };
  const layoutOf = (m: FakeMap, id: string) => {
    const change = m.layout[id];
    const original = m.layers.find((layer) => layer.id === id)?.layout as { visibility?: string } | undefined;
    return (change && Object.hasOwn(change, 'visibility') ? change.visibility : original?.visibility) ?? 'visible';
  };
  const cityMarksVisible = (m: FakeMap) => cityPlaces.CITY_LAYERS.filter((id) => m.getLayer(id) && layoutOf(m, id) !== 'none');

  it('draws the explicit origin independently of route isolation and never starts an isolated GPS control', async () => {
    const GeolocateControl = vi.fn();
    const library = { ...cityLib, GeolocateControl };
    const { map, handle } = await harness({ lib: library, points: [A], extra: { origin: { lon: 15.97, lat: 45.81, mode: 'fixed' }, lineFocus: true } });
    expect(GeolocateControl).not.toHaveBeenCalled();
    expect((map.getSource('context-origin')?.data as FC).features[0]?.properties.mode).toBe('fixed');
    handle.select!({ kind: 'route', id: '6' });
    expect(layoutOf(map, 'context-origin-marker')).toBe('visible');
    handle.setOrigin!({ lon: 16.01, lat: 45.82, mode: 'device' });
    expect((map.getSource('context-origin')?.calls.at(-1) as FC).features[0]?.properties.mode).toBe('device');
    handle.setOrigin!(null);
    expect((map.getSource('context-origin')?.calls.at(-1) as FC).features).toEqual([]);
    handle.destroy();
  });

  it('isolates tram and bus routes without discarding the city or overwriting the bike presentation', async () => {
    const writePreference = vi.spyOn(Storage.prototype, 'setItem');
    const stop = { id: 'screen-stop', name: 'Trg bana J. Jelačića', lon: 15.976, lat: 45.813 };
    const libWithLocation = { ...cityLib, GeolocateControl: class extends FakeControl {} };
    const { map, handle, frame, tickTimers, vehicles } = await harness({ lib: libWithLocation, loadNetwork: async () => NET,
      points: [A, bus, bikeAtTram, venue], extra: { lineFocus: true, cityLabels: 'venues', stop, origin: { ...stop, mode: 'fixed' }, theme: 'light' } });
    const paths = [{ ...CLOSURE, id: 'bike-path', title: 'Biciklistička staza' }];
    handle.setCityPaths!(paths); // workspace's “always” presentation, not a preference write
    const savedPaths = map.getSource('city-paths')!.calls.at(-1);
    const original = cityMarksVisible(map);
    const originalPoi = layoutOf(map, 'pois');
    const roadLabel = map.layers.find((layer) => layer.id.startsWith('roads_labels'))!.id;
    expect(map.controls.find(control => control instanceof libWithLocation.GeolocateControl)).toBeUndefined();
    expect(layoutOf(map, 'context-origin-marker')).toBe('visible');
    expect(map.controls.some((c) => (c as FakeControl).options.customAttribution === basemap.MAP_ATTRIBUTION_HTML)).toBe(true);
    expect(original).toContain('city-path-lines');
    expect(original).toContain('city-place-badges');
    expect(originalPoi).toBe('visible');
    for (const route of ['6', '150']) {
      handle.select!({ kind: 'route', id: route });
      tickTimers(); frame(100);
      expect(cityMarksVisible(map)).toEqual([]);
      expect(layoutOf(map, 'pois')).toBe('none');
      expect(layoutOf(map, roadLabel)).not.toBe('none');
      expect(layoutOf(map, overlays.LAYERS.networkTram)).toBe('none');
      expect(filterOf(map, overlays.LAYERS.networkSelected)).toEqual(['all', ['==', ['get', 'route'], route], ['get', 'main']]);
      expect(filterOf(map, overlays.LAYERS.stopsRoute)).toEqual(['in', route, ['get', 'lines']]);
      expect((map.getSource(overlays.SOURCES.screenStop)!.data as FC).features[0]?.properties.id).toBe(stop.id);
      expect(layoutOf(map, overlays.LAYERS.screenStop)).toBe('visible');
      expect(layoutOf(map, 'context-origin-marker')).toBe('visible');
      expect((map.getSource('context-origin')!.data as FC).features[0]?.properties.mode).toBe('fixed');
      expect((vehicles().calls.at(-1) as FC).features.some((f) => f.properties.routeId === route)).toBe(true);
      expect(map.getSource('city-paths')!.calls.at(-1)).toBe(savedPaths);
      handle.setLineFocus!(false);
      expect(cityMarksVisible(map)).toEqual(original);
      expect(layoutOf(map, 'pois')).toBe(originalPoi);
      handle.setLineFocus!(true);
      expect(cityMarksVisible(map)).toEqual([]);
    }
    handle.update([A, bus, { ...bikeAtTram, props: { category: 'bikes', badge: '2' } }, venue], []);
    handle.setTheme!('dark');
    handle.setLocale!('en');
    expect(cityMarksVisible(map)).toEqual([]);
    expect(layoutOf(map, 'pois')).toBe('none');
    expect((map.getSource('city-places')!.calls.at(-1) as FC).features.map((f) => f.properties.badge)).toEqual(['2', '3']);
    handle.select!(null);
    expect(cityMarksVisible(map)).toEqual(original);
    expect(layoutOf(map, 'pois')).toBe(originalPoi);
    handle.select!({ kind: 'route', id: 'not-a-route' });
    expect(cityMarksVisible(map)).toEqual(original);
    expect(layoutOf(map, overlays.LAYERS.networkTram)).toBe('visible');
    expect(writePreference).not.toHaveBeenCalled();
  });

  it('reapplies the latest focus and theme when MapLibre rebuilds its style after context loss', async () => {
    const { map, handle } = await harness({ lib: cityLib, loadNetwork: async () => NET,
      points: [bikeAtTram], extra: { lineFocus: false, selection: { kind: 'route', id: '6' }, theme: 'light' } });
    const writes = vi.spyOn(map, 'setLayoutProperty');
    const layers = map.layers.length;
    map.fire('webglcontextlost');
    handle.setLineFocus!(true);
    handle.setTheme!('dark');
    expect(writes).not.toHaveBeenCalled(); // the MapLibre style does not exist until restored
    map.fire('webglcontextrestored');
    map.fire('style.load'); // serialized style restored with its sources and layers
    expect(map.layers).toHaveLength(layers);
    expect(cityMarksVisible(map)).toEqual([]);
    expect(layoutOf(map, 'pois')).toBe('none');
    expect(map.paint.background?.['background-color']).toBe(basemap.flavorFor('dark').background);
    handle.select!(null);
    expect(cityMarksVisible(map)).toContain('city-place-dots');
    expect(layoutOf(map, 'pois')).toBe('visible');
  });

  it('does not mutate a lit route or its follow when the host disallows pointer clears', async () => {
    const fadeFrames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => fadeFrames.push(cb));
    try {
      const route = { kind: 'route', id: '6' } as const;
      let canClear = false;
      const { map, handle, selections } = await harness({ lib: cityLib, loadNetwork: async () => NET,
        extra: { lineFocus: true, canClearSelection: () => canClear } });
      handle.select!(route);
      handle.follow!(true);
      for (const cb of fadeFrames.splice(0)) cb(T0);
      expect(map.paint['network-selected']?.['line-opacity']).toBe(1);
      const paint = vi.spyOn(map, 'setPaintProperty'), layout = vi.spyOn(map, 'setLayoutProperty'), filter = vi.spyOn(map, 'setFilter');
      const point = { x: 300, y: 300 };
      map.fire('click', { point });
      expect(handle.selection!()).toEqual(route);
      expect(handle.following!()).toBe(true);
      expect(selections).toEqual([]);
      expect(paint).not.toHaveBeenCalled();
      expect(layout).not.toHaveBeenCalled();
      expect(filter).not.toHaveBeenCalled();
      expect(fadeFrames).toHaveLength(0);

      handle.select!(null);
      expect(handle.selection!()).toBeNull();
      expect(handle.following!()).toBeNull();
      map.rendered = [{ layer: { id: overlays.LAYERS.vehicleDots }, properties: { id: A.id } }];
      map.fire('click', { point });
      expect(selections).toEqual([{ kind: 'vehicle', id: A.id }]);
      canClear = true;
      map.rendered = [];
      map.fire('click', { point });
      expect(selections.at(-1)).toBeNull();
      expect(handle.selection!()).toBeNull();
      handle.destroy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('finishes a lit route fade interrupted by a style rebuild', async () => {
    const fades: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => fades.push(cb));
    try {
      const { map, handle } = await harness({ lib: cityLib, loadNetwork: async () => NET, extra: { lineFocus: true } });
      handle.select!({ kind: 'route', id: '6' });
      expect(map.paint['network-selected']?.['line-opacity']).toBe(0);
      map.fire('webglcontextlost');
      const frozen = fades.splice(0);
      for (const cb of frozen) cb(T0);
      expect(map.paint['network-selected']?.['line-opacity']).toBe(0);
      map.fire('style.load');
      for (const cb of fades.splice(0)) cb(T0);
      expect(map.paint['network-selected']?.['line-opacity']).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('cannot hit a hidden BAJS marker instead of a visible stop, even with stale rendered tiles', async () => {
    const { map, handle, selections } = await harness({ lib: cityLib, loadNetwork: async () => NET,
      points: [bikeAtTram], extra: { lineFocus: true, selection: { kind: 'route', id: '6' } } });
    const point = { x: 300, y: 300 };
    map.rendered = [
      { layer: { id: 'city-place-dots' }, properties: { id: 'bajs-1' } },
      { layer: { id: overlays.LAYERS.stopsRoute }, properties: { id: 'stop-6', name: 'Remiza' } },
    ];
    map.fire('click', { point });
    expect(selections.at(-1)).toMatchObject({ kind: 'stop', id: 'stop-6' });
    handle.select!({ kind: 'route', id: '6' });
    handle.setLineFocus!(false);
    map.fire('click', { point });
    expect(selections.at(-1)).toEqual({ kind: 'place', id: 'bajs-1' });
  });

  it('picks an unlabelled rail bead ahead of a nearby compact bike dot in the phone hit box', async () => {
    const rail: MapPoint = { ...bikeAtTram, id: 'rail', title: 'Glavni kolodvor', props: { category: 'rail', badge: '' } };
    const x = { [rail.id]: 300, [bikeAtTram.id]: 310 };
    class StackedHitsMap extends FakeMap {
      override queryRenderedFeatures(geometry: unknown, options?: { layers?: string[] }) {
        const at = (id: string) => this.layers.findIndex((layer) => layer.id === id);
        const hits = super.queryRenderedFeatures(geometry, options);
        if (!Array.isArray(geometry)) return hits;
        const [[left], [right]] = geometry as [[number, number], [number, number]];
        return hits.filter((hit) => {
          const center = x[String(hit.properties.id)];
          return center !== undefined && center >= left && center <= right;
        }).sort((a, b) => at(b.layer.id) - at(a.layer.id)); // MapLibre returns topmost first
      }
    }
    const { map, handle, selections } = await harness({ lib: { ...cityLib, Map: StackedHitsMap }, points: [bikeAtTram, rail],
      extra: { zoom: 13.1, zoomBikeDetails: true, hitTolerancePx: 22 } });
    map.rendered = [
      { layer: { id: 'city-bike-dots' }, properties: { id: bikeAtTram.id } },
      { layer: { id: 'city-place-dots' }, properties: { id: rail.id } },
    ];
    map.fire('click', { point: { x: 300, y: 300 } });
    expect(selections.at(-1)).toEqual({ kind: 'place', id: rail.id });
    map.fire('click', { point: { x: 327, y: 300 } });
    expect(selections.at(-1)).toEqual({ kind: 'place', id: bikeAtTram.id });
    const order = map.layers.map((layer) => layer.id);
    expect(order.indexOf('city-path-lines')).toBeLessThan(order.indexOf('city-bike-dots'));
    handle.destroy();
  });

  it('expands all live bike markers after hitting a compact dot and releases expansion for non-bike selections', async () => {
    const otherBike = { ...bikeAtTram, id: 'bajs-2', title: 'BAJS Cvjetni' };
    const { map, handle, selections } = await harness({ lib: cityLib, points: [bikeAtTram, otherBike, venue],
      extra: { center: [bikeAtTram.lon, bikeAtTram.lat], zoom: 13.1, zoomBikeDetails: true } });
    const badge = (p: MapPoint) => evaluateExpression(map.layout['city-place-badges']?.['text-field']
      ?? (map.getLayer('city-place-badges') as basemap.StyleLayerLike).layout?.['text-field'], p.props!, map.zoom);
    const name = (p: MapPoint) => evaluateExpression(map.layout['city-place-labels']?.['text-field']
      ?? (map.getLayer('city-place-labels') as basemap.StyleLayerLike).layout?.['text-field'], { ...p.props, title: p.title }, map.zoom);
    expect(badge(otherBike)).toBe('');
    expect(name(otherBike)).toBe('');
    const citySource = map.getSource('city-places')!;
    map.rendered = [{ layer: { id: 'city-bike-dots' }, properties: { id: bikeAtTram.id, ...bikeAtTram.props } }];
    map.fire('click', { point: { x: 300, y: 300 } });
    const bikeSelection = { kind: 'place', id: bikeAtTram.id } as const;
    expect(selections.at(-1)).toEqual(bikeSelection);
    expect(badge(otherBike)).toBe('7');
    expect(name(otherBike)).toBe('BAJS Cvjetni');
    handle.setView!({ center: [bikeAtTram.lon, bikeAtTram.lat], zoom: 13.1 });
    expect(handle.selection!()).toEqual(bikeSelection);
    expect(badge(otherBike)).toBe('7');
    expect(citySource.calls).toHaveLength(0);
    handle.select!(null);
    expect(badge(otherBike)).toBe('');
    for (const selection of [{ kind: 'place', id: venue.id }, { kind: 'place', id: 'bajs-missing' }, { kind: 'vehicle', id: A.id }] as const) {
      handle.select!(bikeSelection);
      handle.select!(selection);
      expect(badge(otherBike)).toBe('');
      expect(name(otherBike)).toBe('');
    }
    handle.select!(bikeSelection);
    handle.update([otherBike, venue], []);
    expect(badge(otherBike)).toBe('');
    handle.update([bikeAtTram, otherBike, venue], []);
    expect(badge(otherBike)).toBe('7');
    handle.destroy();
  });

  it('restores live bike expansion and latest availability after style loss', async () => {
    const { map, handle } = await harness({ lib: cityLib, points: [bikeAtTram],
      extra: { center: [bikeAtTram.lon, bikeAtTram.lat], zoom: 13.1, zoomBikeDetails: true, theme: 'light' } });
    const layerCount = map.layers.length;
    const positive = { ...bikeAtTram, id: 'bajs-fresh', props: { category: 'bikes', badge: '4' } };
    const unknown = { ...bikeAtTram, props: { category: 'bikes', badge: '', spent: true } };
    const selection = { kind: 'place', id: bikeAtTram.id } as const;
    const source = map.getSource('city-places')!;
    map.fire('webglcontextlost');
    handle.update([unknown, positive], []);
    handle.select!(selection);
    handle.setTheme!('dark');
    handle.setView!({ center: [bikeAtTram.lon, bikeAtTram.lat], zoom: 13.1 });
    expect(source.calls).toHaveLength(0);
    map.fire('webglcontextrestored');
    map.fire('style.load');
    expect(map.layers).toHaveLength(layerCount);
    expect(handle.selection!()).toEqual(selection);
    expect(filterOf(map, 'city-place-selection')).toEqual(['==', ['get', 'id'], bikeAtTram.id]);
    const props = (source.calls.at(-1) as FC).features.map((f) => f.properties);
    const badge = (p: Record<string, unknown>) => evaluateExpression(map.layout['city-place-badges']?.['text-field'], p, map.zoom);
    const fill = (p: Record<string, unknown>) => evaluateExpression(map.paint['city-bike-dots']?.['circle-color'], p, map.zoom);
    expect(props.map(badge)).toEqual(['', '4']);
    expect(props.map(fill)).toEqual([basemap.OVERLAY_DARK.bikeSpent, basemap.OVERLAY_DARK.bikeDisc]);
    handle.destroy();
  });

  it('does not displace pills for compact bike dots, then does so for expanded counts', async () => {
    class ProjectedMap extends FakeMap {
      unproject({ x, y }: { x: number; y: number }) { return { lng: 15.9 + x / this.pxPerDegree, lat: 45.9 - y / this.pxPerDegree }; }
    }
    const { handle, map, frame, vehicles } = await harness({ lib: { ...cityLib, Map: ProjectedMap },
      points: [A, bikeAtTram], extra: { zoom: 13.999, center: [A.lon, A.lat], zoomBikeDetails: true } });
    const moved = (data: unknown) => Number((data as FC).features.find((f) => f.properties.id === A.id)?.properties.moved ?? 0);
    expect(moved(vehicles().data)).toBe(0);
    frame();
    handle.pause();
    handle.select!({ kind: 'place', id: bikeAtTram.id });
    frame();
    expect(moved(vehicles().calls.at(-1))).toBeGreaterThan(0);
    handle.select!(null);
    frame();
    expect(moved(vehicles().calls.at(-1))).toBe(0);
    map.zoom = 14;
    map.fire('move');
    frame();
    expect(moved(vehicles().calls.at(-1))).toBeGreaterThan(0);
    handle.destroy();
  });

  it('repositions stationary vehicle pills when counted city obstacles are hidden and restored', async () => {
    class ProjectedMap extends FakeMap {
      unproject({ x, y }: { x: number; y: number }) { return { lng: 15.9 + x / this.pxPerDegree, lat: 45.9 - y / this.pxPerDegree }; }
    }
    const { handle, frame, vehicles } = await harness({ lib: { ...cityLib, Map: ProjectedMap }, loadNetwork: async () => NET,
      points: [A, bikeAtTram], extra: { zoom: 14, center: [A.lon, A.lat], lineFocus: false } });
    const moved = (data: unknown) => Number((data as FC).features.find((f) => f.properties.id === A.id)?.properties.moved ?? 0);
    expect(moved(vehicles().data)).toBeGreaterThan(0);
    frame(); // the ordinary push is already displaced; toggling must replace it while paused
    handle.select!({ kind: 'route', id: '6' });
    handle.pause();
    handle.setLineFocus!(true);
    frame();
    expect(moved(vehicles().calls.at(-1))).toBe(0);
    handle.setLineFocus!(false);
    frame();
    expect(moved(vehicles().calls.at(-1))).toBeGreaterThan(0);
  });

  it('updates isolation when the followed vehicle arrives, changes line, expires, or loses its feed', async () => {
    const { map, handle, frame, clock } = await harness({ lib: cityLib, loadNetwork: async () => NET,
      points: [bikeAtTram], extra: { lineFocus: true, follow: A.id } });
    expect(cityMarksVisible(map)).toContain('city-place-dots');
    handle.update([{ ...A, at: clock() }, bikeAtTram], []);
    frame(100);
    expect(cityMarksVisible(map)).toEqual([]);
    expect(filterOf(map, 'network-selected')).toEqual(['all', ['==', ['get', 'route'], '6'], ['get', 'main']]);
    handle.update([{ ...bus, id: A.id, at: clock() }, bikeAtTram], []);
    frame(100);
    expect(filterOf(map, 'network-selected')).toEqual(['all', ['==', ['get', 'route'], '150'], ['get', 'main']]);
    handle.update([bikeAtTram], []);
    frame(181_000);
    expect(cityMarksVisible(map)).toContain('city-place-dots');
    expect(layoutOf(map, 'network-tram')).toBe('visible');
    handle.update([{ ...A, at: clock() }, bikeAtTram], []);
    frame(100);
    expect(cityMarksVisible(map)).toEqual([]);
    handle.setFeedState!('down');
    expect(cityMarksVisible(map)).toContain('city-place-dots');
    expect(layoutOf(map, 'network-tram')).toBe('visible');
  });

  it('releases stale vehicle isolation on a refresh even while the sheet has paused motion', async () => {
    const { map, handle, frame, clock, container, vehicles } = await harness({ lib: cityLib, loadNetwork: async () => NET,
      points: [A, bikeAtTram], extra: { lineFocus: true, selection: { kind: 'vehicle', id: A.id } } });
    frame();
    expect(cityMarksVisible(map)).toEqual([]);
    handle.pause();
    const frames = container.dataset.frames;
    handle.update([{ ...bus, id: A.id, at: clock() }, bikeAtTram], []);
    frame(100);
    expect(filterOf(map, 'network-selected')).toEqual(['all', ['==', ['get', 'route'], '150'], ['get', 'main']]);
    expect(cityMarksVisible(map)).toEqual([]);
    frame(181_000);
    handle.update([bikeAtTram], []);
    frame();
    expect(container.dataset.frames).toBe(frames);
    expect(cityMarksVisible(map)).toContain('city-place-dots');
    expect((vehicles().calls.at(-1) as FC).features).toEqual([]);
  });

  it('a surface that never asked for line focus draws what it always drew: the pinned mode ink on the lit route and a mixed cluster still nameless', async () => {
    // The kiosk passes no `lineFocus` at all (transport/workspace.ts), and
    // round F's constraint is that its picture does not move. Two trams on
    // different routes, close enough to merge, with route 6 selected.
    const NEAR: MapPoint = { ...A, id: 'vehicle:2', lon: A.lon + 0.0002, title: '11', routeId: '11' };
    const clusterRoute = async (extra: Record<string, unknown>): Promise<unknown> => {
      const { map, handle, frame, vehicles } = await harness({ points: [A, NEAR], loadNetwork: async () => NET, extra });
      map.zoom = 15;
      handle.select!({ kind: 'route', id: '6' });
      frame();
      const pushed = vehicles().calls.at(-1) as FC;
      const cluster = pushed.features.find((f) => f.properties.cluster)!;
      // The live colour: what a styleDiff last set, else what the layer was added with.
      const added = map.layers.find((l) => l.id === 'network-selected')?.paint as Record<string, unknown> | undefined;
      return { colour: map.paint['network-selected']?.['line-color'] ?? added?.['line-color'], routeId: cluster.properties.routeId };
    };
    const untouched = ['match', ['get', 'kind'], 'tram', basemap.OVERLAY_LIGHT.routeTram, 'bus', basemap.OVERLAY_LIGHT.routeBus, basemap.OVERLAY_LIGHT.other];
    expect(await clusterRoute({})).toEqual({ colour: untouched, routeId: '' });
    // A reader with the switch, turned off, is a different surface: the ZET
    // colour on the line they picked, and the cluster no longer inverted.
    const asked = await clusterRoute({ lineFocus: false }) as { colour: unknown; routeId: string };
    expect(asked.colour).not.toEqual(untouched);
    expect(asked.routeId).toBe('6');
  });

  it('a tap picks a vehicle over a stop over a closure, reports it through onSelect, and Escape on the map clears it', async () => {
    const { map, handle, container, selections } = await harness();
    map.rendered = [{ layer: { id: 'stops' }, properties: { id: '1_21', name: 'Kvaternikov trg' } }, { layer: { id: 'vehicles' }, properties: { id: 'vehicle:1' } }];
    map.fire('click', { point: { x: 10, y: 10 } });
    expect(selections).toEqual([{ kind: 'vehicle', id: 'vehicle:1' }]);
    expect(map.filters['vehicle-selected']).toEqual(['==', ['get', 'id'], 'vehicle:1']);
    expect(JSON.stringify(map.filters['vehicles'])).toContain('"vehicle:1"'); // out of the ordinary pill layer, into its own
    map.rendered = [{ layer: { id: 'stops' }, properties: { id: '1_21', name: 'Kvaternikov trg' } }];
    map.fire('click', { point: { x: 10, y: 10 } });
    expect(selections[1]).toMatchObject({ kind: 'stop', id: '1_21' });
    container.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(selections[2]).toBeNull();
    expect(handle.selection!()).toBeNull();
  });

  // The public screen is read and touched from across a room: its stop rings
  // are small at city zoom and a finger is not a mouse, so the box a tap
  // queries is its own (kiosk/mapview.ts passes 28).
  it('queries a tap in the box the surface asked for: the desk’s eight pixels, the public screen’s own twenty-eight', async () => {
    const desk = await harness({ lib: cityLib });
    desk.map.fire('click', { point: { x: 100, y: 100 } });
    expect(desk.map.queries[0]).toEqual([[92, 92], [108, 108]]);
    const wall = await harness({ lib: cityLib, extra: { hitTolerancePx: 28 } });
    wall.map.fire('click', { point: { x: 100, y: 100 } });
    expect(wall.map.queries[0]).toEqual([[72, 72], [128, 128]]);
  });

  it('puts the city’s places UNDER the vehicles and its selection ring over them: a standing dot never hides a passing pill', async () => {
    const { map } = await harness({ lib: cityLib });
    const at = (id: string) => map.layers.findIndex((l) => l.id === id);
    const dots = at('vehicle-dots');
    expect(dots).toBeGreaterThan(0);
    // Everything the city publishes goes in below the first vehicle layer, in its own order.
    for (const id of ['city-path-lines', 'city-place-dots', 'city-place-badges', 'city-place-labels']) {
      expect(at(id), id).toBeGreaterThan(-1);
      expect(at(id), id).toBeLessThan(dots);
    }
    expect(at('city-path-lines')).toBeLessThan(at('city-place-dots'));
    expect(at('city-place-dots')).toBeLessThan(at('city-place-badges'));
    expect(at('city-place-badges')).toBeLessThan(at('city-place-labels'));
    // The ring marking what a person just tapped stays over every vehicle.
    expect(at('city-place-selection')).toBeGreaterThan(at('vehicles'));
    expect(at('city-place-selection')).toBeGreaterThan(dots);
  });

  it('draws the city places’ names or not as the surface asked, and turns them on and off on the one live map', async () => {
    const { map, handle } = await harness({ lib: cityLib, extra: { cityLabels: false } });
    const labels = map.layers.find((l) => l.id === 'city-place-labels')!;
    expect((labels.layout as Record<string, unknown>).visibility).toBe('none');
    // The dots and the badges are untouched: a BAJS count is not a name.
    expect((map.layers.find((l) => l.id === 'city-place-badges')!.layout as Record<string, unknown>).visibility).toBeUndefined();
    handle.setCityLabels!(true);
    expect(map.layout['city-place-labels']!.visibility).toBe('visible');
    delete map.layout['city-place-labels'];
    handle.setCityLabels!(true); // the same answer again moves nothing
    expect(map.layout['city-place-labels']).toBeUndefined();
    handle.setCityLabels!(false);
    expect(map.layout['city-place-labels']!.visibility).toBe('none');
    // A surface that asks for nothing keeps them, as every surface but the screen does.
    const phone = await harness({ lib: cityLib });
    expect((phone.map.layers.find((l) => l.id === 'city-place-labels')!.layout as Record<string, unknown>).visibility).toBe('visible');
  });

  it('reports every settled zoom to the surface that asked for it, whoever moved the camera', async () => {
    const cameras: { center: [number, number]; zoom: number }[] = [];
    const { map } = await harness({ extra: { onCamera: (camera: { center: [number, number]; zoom: number }) => cameras.push(camera) } });
    map.zoom = 14.2;
    map.fire('zoomend');
    expect(cameras).toEqual([{ center: [map.center.lng, map.center.lat], zoom: 14.2 }]);
    // A pan is not a zoom: the rule the screen reads from it is a zoom band.
    map.fire('moveend', {});
    expect(cameras).toHaveLength(1);
  });

  it('gives one tap over both a vehicle pill and a city place to the pill: the number is what the round drew there, and the dot is still a zoom or a pixel away', async () => {
    const { map, selections } = await harness({ lib: cityLib });
    // The upstream merge queried the place layers first, so a pill standing on
    // a place dot could not be tapped at all (F6b ruling).
    map.rendered = [
      { layer: { id: 'city-place-dots' }, properties: { id: 'place:1' } },
      { layer: { id: 'vehicles' }, properties: { id: 'vehicle:1' } },
    ];
    map.fire('click', { point: { x: 10, y: 10 } });
    expect(selections).toEqual([{ kind: 'vehicle', id: 'vehicle:1' }]);
    // With no pill under it the place is still what the tap means.
    map.rendered = [{ layer: { id: 'city-place-dots' }, properties: { id: 'place:1' } }];
    map.fire('click', { point: { x: 10, y: 10 } });
    expect(selections[1]).toEqual({ kind: 'place', id: 'place:1' });
  });

  it('a tap on a cluster eases the camera onto its members while no tap could tell them apart, and picks the nearest member once one could', async () => {
    const SECOND: MapPoint = { ...A, id: 'vehicle:2', lon: A.lon + 0.001, lat: 45.811, title: '11', routeId: '11' };
    const { map, handle, frame, selections } = await harness({ points: [A, SECOND] });
    frame();
    const members = handle.vehicles!();
    expect(members).toHaveLength(2);
    map.rendered = [{ layer: { id: 'vehicles' }, properties: { id: 'cluster:vehicle:1,vehicle:2', cluster: true, n: 2, ids: ['vehicle:1', 'vehicle:2'], short: '6·11' } }];
    map.zoom = 15;
    map.fire('click', { point: { x: 10, y: 10 } });
    expect(selections).toEqual([]); // nothing is chosen for the reader; the camera goes in on the members
    expect(map.cameraCalls.at(-1)).toMatchObject({ kind: 'fitBounds', options: { maxZoom: CLUSTER_ZOOM_IN_UNTIL } });
    // Close in there is no camera left to spend, and the tap means the pill under it.
    map.zoom = 18;
    const second = members.find((v) => v.id === 'vehicle:2')!;
    map.fire('click', { point: map.project([second.lon, second.lat]) });
    expect(selections).toEqual([{ kind: 'vehicle', id: 'vehicle:2' }]);
    expect(map.filters['vehicle-selected']).toEqual(['==', ['get', 'id'], 'vehicle:2']);
  });
});

// The D3 browser gate (companion-phone.spec:282): at Karta's cold frame on the phone (390 x 844, zoom 12.70) the
// tram cluster "12·14·17" stands on the ring of the place's own stop, 106_1, where Karta frames the place, and a
// tap on the ring zoomed into the cluster (12.70 to 16.42) instead of opening the stop's board. The scene's
// geometry, in CSS px on the map, with a stand-in that answers queryRenderedFeatures by box intersection.
describe('a tap on the place’s own stop ring under a pill (D3 gate, companion-phone:282)', () => {
  interface Box { x0: number; y0: number; x1: number; y1: number }
  /** The screen-stop circle: 7 px and its 2 px halo (overlays.ts LAYERS.screenStop), at the uncovered map's middle. */
  const RING = { x: 195, y: 250, r: 9 };
  const RING_BOX: Box = { x0: RING.x - RING.r, y0: RING.y - RING.r, x1: RING.x + RING.r, y1: RING.y + RING.r };
  /** The three-member cluster pill, a little off the ring's centre and much wider than it. */
  const PILL: Box = { x0: 165, y0: 238, x1: 229, y1: 262 };
  const JELACIC = 'Trg bana J. Jelačića';
  const CLUSTER = { id: 'cluster:v12,v14,v17', cluster: true, n: 3, ids: ['v12', 'v14', 'v17'], short: '12·14·17' };
  const member = (id: string): Drawn => ({ id, type: 0, p: toPlane(15.9772, 45.8131), heading: null, speed: 0, confidence: 1 }) as unknown as Drawn;

  function scene(features: { layer: string; box: Box; properties: Record<string, unknown> }[]) {
    const listeners = new Map<string, (event: { point?: { x: number; y: number } }) => void>();
    const chosen: (MapSelection | null)[] = [];
    const fits: unknown[] = [];
    const m: mapPointer.PointerMap = {
      on: (type, listener) => { listeners.set(type, listener); },
      getCanvas: () => document.createElement('canvas'),
      getZoom: () => 12.7,
      queryRenderedFeatures: (geometry, options) => {
        const [[x0, y0], [x1, y1]] = geometry as [[number, number], [number, number]];
        return features
          .filter((f) => (!options?.layers || options.layers.includes(f.layer)) && f.box.x0 <= x1 && f.box.x1 >= x0 && f.box.y0 <= y1 && f.box.y1 >= y0)
          .map((f) => ({ properties: f.properties }));
      },
    };
    mapPointer.bindCityMapPointer(m, overlays, {
      container: document.createElement('div'),
      styled: () => true,
      hitTolerance: () => 22, // the phone's (workspace.ts hitTolerancePx, handheld)
      closuresVisible: () => false,
      basemap: () => [],
      siblingPlatforms: (name) => (name === JELACIC ? ['106_1', '106_2', '106_3'] : undefined),
      drawn: () => CLUSTER.ids.map(member),
      fitCoordinates: (coords, maxZoom) => { fits.push([coords.length, maxZoom]); },
      selection: () => null,
      choose: (next) => { chosen.push(next); },
    });
    return { tap: (x: number, y: number) => listeners.get('click')!({ point: { x, y } }), chosen, fits };
  }
  const ring = { layer: overlays.LAYERS.screenStop, box: RING_BOX, properties: { id: '106_1', name: JELACIC } };
  const platform = { layer: overlays.LAYERS.stops, box: RING_BOX, properties: { id: '106_1', name: JELACIC } };
  const pill = { layer: overlays.LAYERS.vehicles, box: PILL, properties: CLUSTER };

  it('opens the place’s own stop when the tap lands within the ring’s tolerance, though the cluster pill covers it', () => {
    const s = scene([ring, platform, pill]);
    s.tap(RING.x, RING.y);
    expect(s.chosen).toEqual([{ kind: 'stop', id: '106_1', ids: ['106_1', '106_2', '106_3'] }]);
    expect(s.fits).toEqual([]);
    // A single pill standing on the ring yields to it the same way.
    const one = scene([ring, platform, { layer: overlays.LAYERS.vehicles, box: PILL, properties: { id: 'v12', short: '12' } }]);
    one.tap(RING.x + 20, RING.y);
    expect(one.chosen).toEqual([{ kind: 'stop', id: '106_1', ids: ['106_1', '106_2', '106_3'] }]);
  });

  it('keeps today’s order everywhere else: the pill’s far end, beyond the ring’s tolerance, still opens the cluster', () => {
    const s = scene([ring, platform, pill]);
    s.tap(PILL.x1 - 1, RING.y); // 33 px from the ring's centre: the 22 px box misses the 9 px ring
    expect(s.chosen).toEqual([]);
    expect(s.fits).toEqual([[3, CLUSTER_ZOOM_IN_UNTIL]]);
  });

  it('gives any other stop under a pill to the pill, as before', () => {
    const s = scene([{ ...platform, properties: { id: '1_21', name: 'Kvaternikov trg' } }, pill]);
    s.tap(RING.x, RING.y);
    expect(s.chosen).toEqual([]);
    expect(s.fits).toEqual([[3, CLUSTER_ZOOM_IN_UNTIL]]);
  });
});

// Ruling 30. The whole-city window names interchanges, not the busiest
// corners: route count put Elka (3 trams among 11 routes) and Savski
// gaj-rotor (3 among 19) on the picture and left Trg bana Jelačića, Glavni
// kolodvor and Savski most off it. A count of TRAM routes is no better --
// the city's 19 tram routes overlap so heavily that 111 of the 114
// tram-served names see two or more, so "two trams" would name nearly every
// tram stop there is. What the flag reads is the artefact's own terminal bit.
describe('the named sources of the artefact (round 4 kiosk lane, handoff A1)', () => {
  it('are built once per artefact and read back the same, with the routes on a stop in the Croatian numeric order', () => {
    // The style's slice and the artefact's landing both ask; the census reads the stops it was last handed.
    expect(stopsToGeoJson(NET)).toBe(stopsToGeoJson(NET));
    expect(networkToGeoJson(NET)).toBe(networkToGeoJson(NET));
    const collator = new Intl.Collator('hr', { numeric: true });
    for (const f of stopsToGeoJson(NET).features) {
      const routes = f.properties.routes;
      expect(routes, f.properties.id).toEqual([...routes].sort(collator.compare));
    }
    // A stop that sees a two-digit and a three-digit route lists them by number, not by their first digit.
    const mixed = stopsToGeoJson(NET).features.find((f) => f.properties.routes.some((r) => r.length === 1) && f.properties.routes.some((r) => r.length >= 2));
    expect(mixed).toBeDefined();
    const numbers = mixed!.properties.routes.map((r) => Number.parseInt(r, 10)).filter((n) => Number.isFinite(n));
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
  });
});

// A selected line lights its normal route alone: the feed's line 6 runs
// several shapes (depot runs to Ravnice and Mandlova, short turns; on feed
// 000396 also six of the diversion of 3 and 4 October 2026), and only the two
// most of its trips run are the 6.
describe('a selected line is its normal route, never its depot runs', () => {
  it('flags only the normal shapes and lists a stop under `lines` only where the normal route calls', () => {
    const lit = networkToGeoJson(NET).features.filter((f) => f.properties.route === '6' && f.properties.main);
    const main = mainShapes(NET, '6').map((i) => NET.shapes[i]!.id).sort();
    expect(main).toHaveLength(2);
    expect(lit.length).toBe(2);
    const all = networkToGeoJson(NET).features.filter((f) => f.properties.route === '6').length;
    expect(all).toBeGreaterThan(lit.length);
    // Per reviewed feed (test/fixtures/reviewed-feeds.ts): 14 shapes on 000396, 8 on 000398, whose
    // archive no longer carries 6_67 to 6_72, run only by services 0_31 and 0_32 (3 and 4 October).
    const pin = pinFor(NET.feedVersion, { '000396': { main: ['6_2', '6_25'], all: 14 }, '000398': { main: ['6_2', '6_25'], all: 8 } });
    if (pin) expect({ main, all }).toEqual(pin);
    const stops = stopsToGeoJson(NET).features;
    for (const f of stops) for (const line of f.properties.lines) expect(f.properties.routes, f.properties.id).toContain(line);
    // Some platform only a depot run of the 6 passes: on the 6's shapes, not on its normal route.
    expect(stops.some((f) => f.properties.routes.includes('6') && !f.properties.lines.includes('6'))).toBe(true);
    expect(stops.filter((f) => f.properties.lines.includes('6')).map((f) => f.properties.name)).toEqual(expect.arrayContaining(['Črnomerec', 'Sopot']));
  });
});

describe('tram interchanges on the stop features (Ruling 30)', () => {
  const features = stopsToGeoJson(NET).features;
  const named = (name: string) => features.filter((f) => f.properties.name === name);
  const flagOf = (name: string) => {
    const rows = named(name);
    expect(rows.length, name).toBeGreaterThan(0);
    // The answer belongs to the name: every platform of it agrees.
    expect(new Set(rows.map((f) => f.properties.tramInterchange)).size, name).toBe(1);
    return rows[0]!.properties.tramInterchange;
  };

  it('names a tram terminus and passes over a corner that is only busy', () => {
    // Trams call and trips end here: the interchanges a rider means.
    for (const hub of ['Trg bana J. Jelačića', 'Glavni kolodvor', 'Savski most', 'Črnomerec', 'Kvaternikov trg', 'Ljubljanica', 'Dubrava']) {
      expect(flagOf(hub), hub).toBe(true);
    }
    // Many routes, a tram among them, nothing starts or ends here: a corner.
    for (const busy of ['Savski gaj-rotor', 'Elka', 'Heinzelova']) {
      expect(flagOf(busy), busy).toBe(false);
      // Tram-served all the same -- GTFS splits the name across platforms and
      // only some of them see the tram, which is why the flag is the name's.
      expect(named(busy).some((f) => f.properties.tram), busy).toBe(true);
    }
    // Rank would have said the opposite for both of those.
    expect(named('Savski gaj-rotor')[0]!.properties.rank).toBeGreaterThan(named('Trg bana J. Jelačića')[0]!.properties.rank);
  });

  it('picks a set the size of a city window, not of a timetable', () => {
    const hubs = new Set(features.filter((f) => f.properties.tramInterchange).map((f) => f.properties.name));
    const tramNames = new Set(features.filter((f) => f.properties.tram).map((f) => f.properties.name));
    const hubCount = NET.feedVersion === '000399' ? 30 : pinFor(NET.feedVersion, { '000396': 29, '000398': 29 });
    if (hubCount !== undefined) expect(hubs.size).toBe(hubCount);
    if (NET.feedVersion === '000399') {
      expect(flagOf('Kamenarka')).toBe(true); // The newly served line 8 terminus.
      expect(flagOf('Sarajevska-rotor')).toBe(false); // Only a bus calls; nearby tracks are not service.
    }
    // The reduction is the point: the ranked reading named 41 and every
    // tram-served name is over a hundred.
    expect(tramNames.size).toBeGreaterThan(100);
    expect(hubs.size).toBeLessThan(tramNames.size / 3);
    // A stop with no tram is never an interchange however many buses end there.
    expect([...hubs].every((n) => tramNames.has(n))).toBe(true);
  });
});

// The names the style would draw with nothing in the way, read off the name
// layers' own expressions (city-map.ts nameCandidates): what data-hidden-names
// subtracts the placed names from.
describe('the names a layer would draw, from its own filter and text', () => {
  const framed = overlays.overlayLayers(basemap.OVERLAY_LIGHT);
  const byId = (id: string, from = framed) => from.find((l) => l.id === id)!;
  const stop = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `Stop ${id}`, routes: ['6'], rank: 4, tram: true, bus: false, label: true, tramInterchange: false, ...extra });

  it('evaluates the name layers’ filters the way MapLibre does', () => {
    const filter = byId(overlays.LAYERS.stopLabels).filter;
    expect(evaluateExpression(filter, stop('1'), 14)).toBe(true);
    expect(evaluateExpression(filter, stop('1', { label: false }), 14)).toBe(false);
    expect(evaluateExpression(filter, stop('1', { rank: 2 }), 14)).toBe(false);
    expect(evaluateExpression(filter, stop('1', { rank: 2 }), 15)).toBe(true);
    // A route list reads as the array it is, never as a substring.
    expect(evaluateExpression(['in', '6', ['get', 'routes']], { routes: ['16'] }, 13)).toBe(false);
    expect(evaluateExpression(['in', '6', ['get', 'routes']], { routes: ['16', '6'] }, 13)).toBe(true);
    const venues = cityPlaces.cityLayers(basemap.OVERLAY_LIGHT, null, 2, 'venues').find((l) => l.id === CENSUS_LAYERS.labels)!;
    expect(evaluateExpression(venues.filter, { category: 'culture' }, 13)).toBe(true);
    expect(evaluateExpression(venues.filter, { category: 'bikes' }, 13)).toBe(false);
    expect(evaluateExpression(['get', 'name'], { name: 'Trg' }, 13)).toBe('Trg');
    expect(evaluateExpression(['within', {}], {}, 13)).toBe(UNKNOWN_EXPRESSION);
  });

  it('lists the names of visible layers in range whose text is set and whose anchor is on the screen, and leaves out a layer it cannot read', () => {
    const point = (lon: number, lat: number, properties: Record<string, unknown>): SourcePoint => ({ geometry: { type: 'Point', coordinates: [lon, lat] }, properties });
    const sources: Record<string, SourcePoint[]> = {
      [overlays.SOURCES.stops]: [
        point(15.97, 45.81, stop('1')),
        point(15.97, 45.81, stop('2', { name: '' })), // nothing to write
        point(15.5, 45.81, stop('3')), // off the screen
        point(15.97, 45.81, stop('4', { label: false })), // filtered out
      ],
      [overlays.SOURCES.screenStop]: [point(15.9705, 45.8101, { id: '106_1', name: 'Trg bana J. Jelačića' })],
    };
    const project = ([lon, lat]: [number, number]) => ({ x: (lon - 15.9) * 1e4, y: (45.9 - lat) * 1e4 });
    const view = { width: 2000, height: 2000 };
    const layers = [byId(overlays.LAYERS.stopLabels), byId(overlays.LAYERS.screenStopLabel)];
    const names = nameCandidates(layers, (id) => sources[id] ?? [], 14, project, view);
    expect([...names.keys()].sort()).toEqual([nameKey(overlays.LAYERS.screenStopLabel, { id: '106_1' }), nameKey(overlays.LAYERS.stopLabels, { id: '1' })].sort());
    // Below the layer's own zoom: none of its names.
    expect([...nameCandidates(layers, (id) => sources[id] ?? [], 12.9, project, view).keys()]).toEqual([nameKey(overlays.LAYERS.screenStopLabel, { id: '106_1' })]);
    // Hidden, or unreadable: the layer is left out whole.
    const hidden = { ...layers[0]!, layout: { ...layers[0]!.layout, visibility: 'none' } };
    const strange = { ...layers[0]!, filter: ['within', {}] };
    expect(nameCandidates([hidden, strange], (id) => sources[id] ?? [], 14, project, view).size).toBe(0);
  });
});
