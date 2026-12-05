// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { districtBySlug } from '../../app/src/common/districts';
import { CITY_WINDOW, CITY_WINDOW_PADDING_PX, cityWindowView, DISTRICT_SPAN_M, FIELD_MAX_ZOOM, FIELD_MIN_ZOOM, FIELD_SPAN_M, fieldView, fieldZoom, HANDHELD_SPAN_M, KIOSK_EMPHASIS, MARK_ZOOM_MARGIN, metresPerPixel, outlineView, PAIRED_ZOOM, pairedView, WALL_FIT_MIN_ZOOM } from '../../app/src/kiosk/mapview';
import { EARTH_CIRCUMFERENCE_M } from '../../app/src/map/scale';
import { BIKE_COUNT_PX, BIKE_DISC_RADIUS_PX, BIKE_FAR_RADIUS_PX, cityLayers } from '../../app/src/map/city-layers';
import * as basemap from '../../app/src/map/basemap';
import {
  cityLabelsOf,
  createCityMap,
  OSM_ATTRIBUTION,
  OSM_RASTER_URL,
  osmStyle,
  ZAGREB_CENTER,
  type CityMapOptions,
  type MapLine,
} from '../../app/src/map/city-map';
import { linesToGeoJson, pointsToGeoJson } from '../../app/src/map/external-features';
import { createMapSlots } from '../../app/src/map/map-slots';
import * as overlays from '../../app/src/map/overlays';
import * as nameCensus from '../../app/src/map/name-census';
import * as mapPointer from '../../app/src/map/map-pointer';
import { TEASER_BOX_HALF_M } from '../../worker/feed/modules/zet-rt';
// WP2 step 4: the frame's camera (map/frame.ts) and the wall's framing rule (kiosk/mapview.ts).
import { framedPlace, frameRadiusOf } from '../../app/src/kiosk/mapview';
import { FIELD_DESIGN_HEIGHT, FIELD_DESIGN_WIDTH } from '../../app/src/kiosk/layout';
import { boundsView, FIT_MIN_ZOOM, FRAME_MAX_ZOOM, FRAME_MIN_ZOOM, FRAME_PADDING_PX, frameBounds, frameRadiusFor, frameView, idsInFrame, inFrame } from '../../app/src/map/frame';
import { distanceM } from '../../shared/city/geo';

describe('open raster basemap', () => {
  it('uses the OpenStreetMap tile URL and attributes it in the style', () => {
    expect(OSM_RASTER_URL).toBe('https://tile.openstreetmap.org/{z}/{x}/{y}.png');
    expect(OSM_ATTRIBUTION).toBe('© OpenStreetMap contributors');
    const style = osmStyle();
    expect(style.sources.osm.tiles).toEqual([OSM_RASTER_URL]);
    expect(style.sources.osm.attribution).toBe(OSM_ATTRIBUTION);
    expect(style.sources.osm.tileSize).toBe(256);
    expect(style.layers[0]?.id).toBe('osm');
  });
  it('centres on Zagreb in GeoJSON order', () => {
    expect(ZAGREB_CENTER).toEqual([15.98, 45.815]);
  });
});

describe('feed items to GeoJSON', () => {
  it('turns points into a FeatureCollection keeping the route id', () => {
    const fc = pointsToGeoJson([{ id: 'v1', lon: 15.97, lat: 45.81, title: '6 · Črnomerec', routeId: '6' }]);
    expect(fc.type).toBe('FeatureCollection');
    expect(fc.features[0]?.geometry).toEqual({ type: 'Point', coordinates: [15.97, 45.81] });
    expect(fc.features[0]?.properties).toEqual({ id: 'v1', title: '6 · Črnomerec', routeId: '6' });
  });
  it('turns closures into line features', () => {
    const fc = linesToGeoJson([{ id: 'c1', title: 'Grada Vukovara', coordinates: [[15.95, 45.79], [15.96, 45.79]] }]);
    expect(fc.features[0]?.geometry.type).toBe('LineString');
    expect(fc.features[0]?.geometry.coordinates).toHaveLength(2);
    expect(fc.features[0]?.properties.title).toBe('Grada Vukovara');
  });
  it('drops coordinates that are not finite numbers', () => {
    expect(pointsToGeoJson([{ id: 'x', lon: Number.NaN, lat: 45, title: 'x' }]).features).toHaveLength(0);
    expect(linesToGeoJson([{ id: 'x', title: 'x', coordinates: [[15.9, 45.8]] }]).features).toHaveLength(0);
  });
});

describe('map slots', () => {
  const spyFactory = () => {
    const made: { update: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn> }[] = [];
    const factory = vi.fn(() => {
      const handle = { update: vi.fn(), destroy: vi.fn(), pause: vi.fn() };
      made.push(handle);
      return handle;
    });
    return { factory, made };
  };
  const ask = (maps: ReturnType<typeof createMapSlots>, id: string) =>
    maps.slot({ id, className: 'map-canvas', ariaLabel: `karta ${id}`, points: [], lines: [] });

  it('answers with nothing when the page has no map factory', () => {
    expect(ask(createMapSlots(undefined), 'a')).toBeNull();
  });

  it('creates one map per id and updates it on every later render', () => {
    const { factory, made } = spyFactory();
    const maps = createMapSlots(factory as never);
    const first = ask(maps, 'a')!;
    maps.sweep();
    const second = ask(maps, 'a')!;
    maps.sweep();
    expect(second).toBe(first);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(made[0]!.update).toHaveBeenCalledTimes(1);
    expect(made[0]!.destroy).not.toHaveBeenCalled();
    expect(first.getAttribute('aria-label')).toBe('karta a');
  });

  it('replaces a same-id slot when its renderer changes, treating omitted renderer as map, and disposes each instance once', () => {
    const { factory, made } = spyFactory();
    const maps = createMapSlots(factory as never);
    const options = { id: 'a', className: 'map-canvas', ariaLabel: 'karta a', points: [], lines: [] };
    const geographic = maps.slot(options)!;
    document.body.appendChild(geographic);
    maps.sweep();
    expect(maps.slot({ ...options, renderer: 'map' })).toBe(geographic);
    const schema = maps.slot({ ...options, renderer: 'schema' })!;
    expect(schema).not.toBe(geographic);
    expect(geographic.isConnected).toBe(false);
    expect(made[0]!.destroy).toHaveBeenCalledTimes(1);
    expect(maps.handle('a')).toBe(made[1]);
    expect(maps.slot({ ...options, renderer: 'schema' })).toBe(schema);
    maps.sweep();
    expect(maps.slot(options)).not.toBe(schema);
    expect(made[1]!.destroy).toHaveBeenCalledTimes(1);
    maps.destroy();
    expect(factory).toHaveBeenCalledTimes(3);
    expect(made.every((handle) => handle.destroy.mock.calls.length === 1)).toBe(true);
  });

  it('pauses every live map on pause() (R-F6: the frozen dashboard stops both of its maps)', () => {
    const { factory, made } = spyFactory();
    const maps = createMapSlots(factory as never);
    ask(maps, 'a');
    ask(maps, 'b');
    maps.pause();
    expect(made[0]!.pause).toHaveBeenCalledTimes(1);
    expect(made[1]!.pause).toHaveBeenCalledTimes(1);
    expect(() => createMapSlots(undefined).pause()).not.toThrow();
  });

  it('destroys a map no render asked for, and every map on destroy', () => {
    const { factory, made } = spyFactory();
    const maps = createMapSlots(factory as never);
    ask(maps, 'a');
    ask(maps, 'b');
    maps.sweep();
    ask(maps, 'a');
    maps.sweep(); // 'b' was not drawn this time
    expect(made[1]!.destroy).toHaveBeenCalledTimes(1);
    expect(made[0]!.destroy).not.toHaveBeenCalled();
    maps.destroy();
    expect(made[0]!.destroy).toHaveBeenCalledTimes(1);
    // A map that came back after a destroy is a new one.
    ask(maps, 'a');
    expect(factory).toHaveBeenCalledTimes(3);
  });
});

// --- The stage's additive options (T1.3): what the wrapper hands MapLibre -----
// A MapLibre stand-in that records its constructor options, its controls and
// its camera calls; the map never loads a style, which is enough for the
// constructor, the controls and a fit.
class FakeMap {
  static instances: FakeMap[] = [];
  readonly controls: { control: FakeControl; position?: string }[] = [];
  readonly cameraCalls: { kind: string; options: Record<string, unknown> }[] = [];
  private readonly canvas = document.createElement('canvas');
  constructor(public readonly options: Record<string, unknown>) {
    FakeMap.instances.push(this);
    (options.container as HTMLElement).appendChild(this.canvas);
  }
  on(): void {}
  once(): void {}
  addControl(control: FakeControl, position?: string): void {
    this.controls.push({ control, position });
    if ('customAttribution' in control.options) {
      const credit = document.createElement('details');
      credit.className = `maplibregl-ctrl-attrib${control.options.compact ? ' maplibregl-compact maplibregl-compact-show' : ''}`;
      credit.open = true; // the library's actual default, including compact mode
      credit.innerHTML = `<summary></summary><div>${control.options.customAttribution}</div>`;
      (this.options.container as HTMLElement).appendChild(credit);
    }
  }
  getCanvas(): HTMLCanvasElement { return this.canvas; }
  addImage(): void {}
  hasImage(): boolean { return false; }
  addSource(): void {}
  getSource(): undefined { return undefined; }
  addLayer(): void {}
  setPaintProperty(): void {}
  setLayoutProperty(): void {}
  setFilter(): void {}
  queryRenderedFeatures(): [] { return []; }
  easeTo(options: Record<string, unknown>): void { this.cameraCalls.push({ kind: 'easeTo', options }); }
  jumpTo(options: Record<string, unknown>): void { this.cameraCalls.push({ kind: 'jumpTo', options }); }
  fitBounds(bounds: unknown, options: Record<string, unknown> = {}): void { this.cameraCalls.push({ kind: 'fitBounds', options: { ...options, bounds } }); }
  getCenter() { return { lng: 15.98, lat: 45.815 }; }
  getZoom(): number { return 13; }
  resize(): void {}
  remove(): void {}
}
class FakeControl { constructor(public readonly options: Record<string, unknown> = {}) {} }
const lib = { ...basemap, ...overlays, ...nameCensus, ...mapPointer, Map: FakeMap, AttributionControl: FakeControl, NavigationControl: FakeControl, ScaleControl: FakeControl, LngLatBounds: class {} };
const CLOSURE: MapLine = { id: 'c1', title: 'Grada Vukovara', coordinates: [[15.959, 45.799], [15.957, 45.799]] };
const STOP = { id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.977, lat: 45.813, routes: ['6', '11'] };
const flush = async (): Promise<void> => {
  await vi.dynamicImportSettled();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

async function stageMap(extra: Partial<CityMapOptions> = {}, box?: { width: number; height: number }) {
  const container = document.createElement('div');
  if (box) {
    // happy-dom lays nothing out: the box MapLibre would measure (clientWidth/clientHeight) is given by the test.
    Object.defineProperty(container, 'clientWidth', { get: () => box.width });
    Object.defineProperty(container, 'clientHeight', { get: () => box.height });
  }
  document.body.appendChild(container);
  const handle = createCityMap(
    { container, ariaLabel: 'Karta', points: [], lines: [CLOSURE], reducedMotion: true, loadNetwork: async () => null, ...extra },
    { loadMaplibre: async () => lib as never, raf: () => 0, cancel: () => {}, origin: 'https://zagreb.example' },
  );
  await flush();
  const map = FakeMap.instances.at(-1)!;
  const credit = map.controls.find((c) => 'customAttribution' in c.control.options)!;
  return { handle, map, container, attribution: credit.control, corner: credit.position };
}

afterEach(() => {
  FakeMap.instances.length = 0;
  document.body.replaceChildren();
});

describe('the stage options: cooperative gestures, compact attribution, padding-aware fits', () => {
  it('leaves cooperative gestures off and the attribution expanded by default, as every surface before the stage', async () => {
    const { map, attribution, corner, container } = await stageMap();
    expect(map.options.cooperativeGestures).toBeFalsy();
    expect(attribution.options).toEqual({ compact: false, customAttribution: basemap.MAP_ATTRIBUTION_HTML });
    expect(corner).toBe('bottom-right');
    expect(container.querySelector('details')?.open).toBe(true);
  });

  it('cooperative: true asks MapLibre for cooperative gestures and gives its help texts in the page’s language', async () => {
    const hr = await stageMap({ cooperative: true });
    expect(hr.map.options.cooperativeGestures).toBe(true);
    const locale = hr.map.options.locale as Record<string, string>;
    expect(locale['CooperativeGesturesHandler.MobileHelpText']).toBe('Kartu pomiči dvama prstima');
    expect(locale['CooperativeGesturesHandler.WindowsHelpText']).toContain('Ctrl');
    expect(locale['CooperativeGesturesHandler.MacHelpText']).toContain('⌘');
    expect(locale['AttributionControl.ToggleAttribution']).toBe('Izvori karte');
    const en = await stageMap({ cooperative: true, locale: 'en' });
    expect((en.map.options.locale as Record<string, string>)['CooperativeGesturesHandler.MobileHelpText']).toBe('Use two fingers to move the map');
    expect((en.map.options.locale as Record<string, string>)['AttributionControl.ToggleAttribution']).toBe('Map attribution');
  });

  it('attributionCompact: true builds the compact control with the same custom credit, bottom-right, out of the way of the locate button under the zoom', async () => {
    const { attribution, corner, container } = await stageMap({ attributionCompact: true });
    expect(attribution.options).toEqual({ compact: true, customAttribution: basemap.MAP_ATTRIBUTION_HTML });
    expect(corner).toBe('bottom-right');
    expect(container.querySelector('details')?.open).toBe(false);
    expect(container.querySelector('details')?.classList.contains('maplibregl-compact-show')).toBe(false);
    expect(container.querySelector('details')?.textContent).toContain('OpenStreetMap');
    expect(container.querySelector('details a')?.getAttribute('href')).toBe('https://www.openstreetmap.org/copyright');
  });

  it('fitPadding is added to the 40 px breathing space on every fit, follows setFitPadding, and offsets a centred point by half of it', async () => {
    const { handle, map } = await stageMap({ fitPadding: { bottom: 300 }, stop: STOP });
    handle.select!({ kind: 'closure', id: 'c1' }, { fit: true });
    expect(map.cameraCalls.at(-1)).toMatchObject({ kind: 'fitBounds', options: { padding: { top: 40, right: 40, bottom: 340, left: 40 }, maxZoom: 16 } });
    handle.setFitPadding!({ bottom: 120, right: 20 });
    handle.fit!('selection');
    expect(map.cameraCalls.at(-1)?.options.padding).toEqual({ top: 40, right: 60, bottom: 160, left: 40 });
    // A single point (the screen's stop) is eased to, not fitted: the padding becomes an offset so it lands in the uncovered middle.
    handle.select!({ kind: 'stop', id: STOP.id }, { fit: true });
    expect(map.cameraCalls.at(-1)).toMatchObject({ kind: 'easeTo', options: { center: [STOP.lon, STOP.lat], offset: [-10, -60] } });
    handle.fit!('city');
    expect(map.cameraCalls.at(-1)).toMatchObject({ kind: 'easeTo', options: { center: ZAGREB_CENTER, offset: [-10, -60] } });
  });

  it('a padding that would leave MapLibre no room (an open sheet under the breathing space) is clamped to the container’s box on each axis, so a fit is never refused', async () => {
    const { handle, map } = await stageMap({ fitPadding: { bottom: 700 } }, { width: 390, height: 740 });
    handle.select!({ kind: 'closure', id: 'c1' }, { fit: true });
    // 740 px tall: at least 80 px stay free; the excess comes off the covered side and the 40 px breathing space stays.
    expect(map.cameraCalls.at(-1)?.options.padding).toEqual({ top: 40, right: 40, bottom: 620, left: 40 });
    handle.setFitPadding!({ right: 380 }); // a landscape column wider than the box leaves
    handle.fit!('selection');
    expect(map.cameraCalls.at(-1)?.options.padding).toEqual({ top: 40, right: 270, bottom: 40, left: 40 });
    handle.setFitPadding!({ bottom: 370 }); // half: within the room, untouched
    handle.fit!('selection');
    expect(map.cameraCalls.at(-1)?.options.padding).toEqual({ top: 40, right: 40, bottom: 410, left: 40 });
  });
});
// One camera for the invitation (R-KP2, R-KP11): the zoom is derived from
// the field's measured width and a fixed ground span, never written, and the
// view carries no selection and no padding -- the enlarged screen-stop ring is
// the anchor. The paired phase keeps today's Promet contract (R-KP8). Pure: no
// map, no DOM, no clock.
// The city's own places on a map somebody reads from a step away: a BAJS
// station is a disc with its count in it at every zoom (grey with "0", grey
// and blank when the count is not known), a venue's disc carries its
// programme count, and nothing is ever a merged cluster. The unframed window
// onto the whole city keeps a station a small dot without its number.
describe('the city places’ marks', () => {
  /** Enough of the MapLibre expression language to read these layers back. */
  function evaluate(expr: unknown, props: Record<string, unknown>, zoom: number): unknown {
    if (!Array.isArray(expr)) return expr;
    const [op, ...rest] = expr as [string, ...unknown[]];
    const ev = (x: unknown) => evaluate(x, props, zoom);
    switch (op) {
      case 'literal': return rest[0];
      case 'zoom': return zoom;
      case 'get': return props[rest[0] as string];
      case '*': return (rest as unknown[]).reduce((n, x) => (n as number) * (ev(x) as number), 1);
      case '==': return ev(rest[0]) === ev(rest[1]);
      case '>': return (ev(rest[0]) as number) > (ev(rest[1]) as number);
      case '!': return !ev(rest[0]);
      case 'all': return rest.every((x) => ev(x) === true);
      case 'any': return rest.some((x) => ev(x) === true);
      case 'in': return (ev(rest[1]) as unknown[]).includes(ev(rest[0]));
      case 'min': return Math.min(...rest.map((x) => ev(x) as number));
      case '+': return rest.reduce((n: number, x) => n + (ev(x) as number), 0);
      case 'sqrt': return Math.sqrt(ev(rest[0]) as number);
      case 'step': {
        const v = ev(rest[0]) as number;
        let out = rest[1];
        for (let i = 2; i + 1 < rest.length; i += 2) if (v >= (rest[i] as number)) out = rest[i + 1];
        return ev(out);
      }
      case 'interpolate': {
        const v = ev(rest[1]) as number;
        const stops: [number, number][] = [];
        for (let i = 2; i + 1 < rest.length; i += 2) stops.push([rest[i] as number, ev(rest[i + 1]) as number]);
        if (v <= stops[0]![0]) return stops[0]![1];
        for (let i = 1; i < stops.length; i++) {
          const [z0, a] = stops[i - 1]!, [z1, b] = stops[i]!;
          if (v <= z1) return a + ((v - z0) / (z1 - z0)) * (b - a);
        }
        return stops[stops.length - 1]![1];
      }
      case 'case': {
        for (let i = 0; i + 1 < rest.length; i += 2) if (ev(rest[i]) === true) return ev(rest[i + 1]);
        return ev(rest[rest.length - 1]);
      }
      case 'match': {
        const v = ev(rest[0]);
        for (let i = 1; i + 1 < rest.length; i += 2) {
          const k = rest[i];
          if (Array.isArray(k) ? k.includes(v) : k === v) return ev(rest[i + 1]);
        }
        return ev(rest[rest.length - 1]);
      }
      default: throw new Error(`unhandled expression ${op}`);
    }
  }
  const palette = basemap.overlayPalette('light');
  const layers = cityLayers(palette, null, 2);
  const byId = (id: string, from = layers) => from.find((l) => l.id === id)!;
  const bike = (badge: string, spent = false, extra: Record<string, unknown> = {}) => ({ category: 'bikes', badge, spent, eventCount: 0, priority: 2, ...extra });
  const venue = { category: 'culture', badge: '3', eventCount: 3, priority: 0 };
  const plain = { category: 'water', badge: '', eventCount: 0, priority: 3 };

  it('draws a BAJS station as a 20 px disc with its count in it at every zoom on the wall’s scale', () => {
    expect([BIKE_DISC_RADIUS_PX, BIKE_COUNT_PX]).toEqual([10, 12]);
    const dots = byId('city-place-dots'), badges = byId('city-place-badges');
    // No count follows the camera; of the dots only the rail bead does, as the stop it stands for (below).
    expect(JSON.stringify(badges)).not.toContain('"zoom"');
    for (const zoom of [12.7, 13, 13.5, 14, 16]) {
      expect(evaluate(dots.paint!['circle-radius'], bike('7'), zoom), `bike @${zoom}`).toBe(20);
      expect(evaluate(dots.paint!['circle-radius'], bike('', true), zoom), `unknown bike @${zoom}`).toBe(20);
      expect(evaluate(badges.layout!['text-size'], bike('7'), zoom), `count @${zoom}`).toBe(24);
      expect(evaluate(badges.layout!['text-field'], bike('7'), zoom), `count text @${zoom}`).toBe('7');
      // Every other kind of place keeps exactly the mark it had.
      expect(evaluate(dots.paint!['circle-radius'], venue, zoom), `venue @${zoom}`).toBe(2 * Math.min(18, 11 + Math.sqrt(3)));
      expect(evaluate(dots.paint!['circle-radius'], plain, zoom), `plain @${zoom}`).toBe(16);
      expect(evaluate(badges.layout!['text-size'], venue, zoom), `venue text @${zoom}`).toBe(24);
    }
    // Full strength at every zoom: no opacity ramp is left to fade a count away (the rail bead's own ramp,
    // tested below, touches nothing else).
    for (const key of ['circle-opacity', 'circle-stroke-opacity']) for (const zoom of [11, 12.7, 14, 16]) {
      expect(evaluate(dots.paint![key], bike('7'), zoom), `${key} bike @${zoom}`).toBe(1);
      expect(evaluate(dots.paint![key], venue, zoom), `${key} venue @${zoom}`).toBe(1);
    }
    expect(badges.paint!['text-opacity']).toBeUndefined();
    // A count is never dropped by a collision.
    expect(badges.layout!['text-allow-overlap']).toBe(true);
    // A station's ring is a hairline; every other mark keeps its 2 px stroke.
    expect(evaluate(dots.paint!['circle-stroke-width'], bike('7'), 14)).toBe(2);
    expect(evaluate(dots.paint!['circle-stroke-width'], venue, 14)).toBe(2);
  });

  it('greys a station with nothing to give instead of fading it: a "0", a blank disc, and the phone’s older badges', () => {
    const color = byId('city-place-dots').paint!['circle-color'], ink = byId('city-place-badges').paint!['text-color'];
    expect(evaluate(color, bike('7'), 14)).toBe(palette.bikeDisc);
    expect(evaluate(ink, bike('7'), 14)).toBe(palette.bikeText);
    // The station's own grey, not the pill's "other" ink: in the dark face that ink is near-white,
    // and a frame of empty stations at night read as white "0" discs (owner, 24 Sep; contrast.test.ts).
    for (const face of ['light', 'dark'] as const) {
      const p = basemap.overlayPalette(face), faced = cityLayers(p, null, 2);
      for (const spent of [bike('', true)]) {
        expect(evaluate(byId('city-place-dots', faced).paint!['circle-color'], spent, 14), `${face} ${JSON.stringify(spent)}`).toBe(p.bikeSpent);
        expect(evaluate(byId('city-place-badges', faced).paint!['text-color'], spent, 14), `${face} ${JSON.stringify(spent)}`).toBe(p.bikeSpentText);
      }
    }
    expect(basemap.overlayPalette('dark').bikeSpent).not.toBe(basemap.overlayPalette('dark').other);
    // discover()'s points carry bikeAvailability's words and no `spent`: the same grey.
    for (const badge of ['—', '?']) expect(evaluate(color, { category: 'bikes', badge, eventCount: 0 }, 14), badge).toBe(palette.bikeSpent);
    // A "0" that is not a station's count is not a spent station: only the bikes read this.
    expect(evaluate(color, { category: 'culture', badge: '0', eventCount: 0 }, 14)).toBe(palette.event);
    expect(evaluate(color, venue, 14)).toBe(palette.event);
    expect(evaluate(ink, venue, 14)).toBe(palette.halo);
    expect(evaluate(color, { category: 'air', badge: '', eventCount: 0 }, 14)).toBe(palette.other);
    expect(evaluate(color, plain, 14)).toBe(palette.place);
  });

  // Owner, decision 60 (24 Sep, D5.1 in production): an empty station was a
  // disc as big as a counted one in another colour, and read as something
  // else. It is the same teal, a small dot and no "0": a station is there,
  // with no bike now. A station with bikes keeps its counted disc.
  it('draws a station with no bike as a small teal dot without its "0", in both themes, and a counted station unchanged', () => {
    for (const face of ['light', 'dark'] as const) {
      const p = basemap.overlayPalette(face), faced = cityLayers(p, null, 2);
      const dots = byId('city-place-dots', faced), badges = byId('city-place-badges', faced);
      for (const zero of [bike('0', true), { category: 'bikes', badge: '0', eventCount: 0 }]) {
        for (const zoom of [12.7, 14, 16]) expect(evaluate(dots.paint!['circle-radius'], zero, zoom), `${face} zero @${zoom}`).toBe(2 * BIKE_FAR_RADIUS_PX);
        expect(evaluate(dots.paint!['circle-color'], zero, 14), `${face} zero colour`).toBe(p.bike);
        expect(evaluate(badges.layout!['text-field'], zero, 14), `${face} zero text`).toBe('');
      }
      expect(evaluate(dots.paint!['circle-radius'], bike('7'), 14)).toBe(20);
      expect(evaluate(dots.paint!['circle-color'], bike('7'), 14)).toBe(p.bikeDisc);
      expect(evaluate(badges.layout!['text-field'], bike('7'), 14)).toBe('7');
      expect(evaluate(badges.paint!['text-color'], bike('7'), 14)).toBe(p.bikeText);
      expect(evaluate(badges.layout!['text-size'], bike('7'), 14)).toBe(24);
    }
  });

  it('draws a rail station as a stop: the stops’ bead and ink growing with the zoom, hidden below the stops’ zoom, named with the stop names (owner, 5 Oct 2026)', () => {
    const rail = { category: 'rail', badge: '', eventCount: 0, priority: 2 };
    const dots = byId('city-place-dots');
    expect(evaluate(dots.paint!['circle-color'], rail, 14)).toBe(palette.stopFill);
    expect(evaluate(dots.paint!['circle-stroke-color'], rail, 14)).toBe(palette.stopStroke);
    // overlays.ts LAYERS.stops off the wall: 1.5 px at STOP_ZOOM, 2.6 at 14, 4.5 at 16, times the surface's scale 2.
    expect(evaluate(dots.paint!['circle-radius'], rail, overlays.STOP_ZOOM)).toBe(3);
    expect(evaluate(dots.paint!['circle-radius'], rail, 14)).toBeCloseTo(5.2);
    expect(evaluate(dots.paint!['circle-radius'], rail, 16)).toBe(9);
    expect(evaluate(dots.paint!['circle-opacity'], rail, overlays.STOP_ZOOM - 0.1)).toBe(0);
    expect(evaluate(dots.paint!['circle-opacity'], rail, overlays.STOP_ZOOM)).toBe(0.5);
    expect(evaluate(dots.paint!['circle-opacity'], rail, 14)).toBe(1);
    // Every other place keeps its plain mark, drawn at full strength.
    expect(evaluate(dots.paint!['circle-opacity'], plain, 12)).toBe(1);
    expect(evaluate(dots.paint!['circle-stroke-color'], plain, 12)).toBe(palette.halo);
    const names = byId('city-place-labels').layout!['text-field'];
    expect(evaluate(names, rail, 13)).toBe('');
    expect(evaluate(names, { ...rail, title: 'Zagreb Zapadni kolodvor' }, overlays.STOP_LABEL_ZOOM)).toBe('Zagreb Zapadni kolodvor');
    expect(evaluate(names, { ...venue, title: 'Gavella' }, 12)).toBe('Gavella');
    // The framed wall names no station either.
    expect(evaluate(byId('city-place-labels', cityLayers(palette, null, 2, 'venues')).filter, rail, 14)).toBe(false);
  });

  it('keeps a station of the unframed whole-city window a small dot without its number', () => {
    const far = bike('7', false, { far: true });
    expect(BIKE_FAR_RADIUS_PX).toBe(3);
    expect(evaluate(byId('city-place-dots').paint!['circle-radius'], far, 12.7)).toBe(6);
    expect(evaluate(byId('city-place-badges').layout!['text-field'], far, 12.7)).toBe('');
    expect(evaluate(byId('city-place-dots').paint!['circle-color'], bike('0', true, { far: true }), 12.7)).toBe(palette.bike);
    // `far` on anything but a station changes nothing.
    expect(evaluate(byId('city-place-dots').paint!['circle-radius'], { ...venue, far: true }, 12.7)).toBe(2 * Math.min(18, 11 + Math.sqrt(3)));
    expect(evaluate(byId('city-place-badges').layout!['text-field'], { ...venue, far: true }, 12.7)).toBe('3');
  });

  it('names what the surface asks for: every place, the venues alone on the framed wall, or none on the whole city', () => {
    const labels = (mode: Parameters<typeof cityLayers>[3]) => byId('city-place-labels', cityLayers(palette, null, 2, mode));
    const all = labels('all');
    expect(all.layout!.visibility).toBe('visible');
    expect(all.filter).toBeUndefined();
    // Every surface that names city places names a venue at every zoom (lane p-map); a station from 13.
    expect(all.layout!['text-field']).toEqual(['step', ['zoom'],
      ['case', ['in', ['get', 'category'], ['literal', ['bikes', 'air', 'rail']]], '', ['get', 'title']],
      13, ['case', ['==', ['get', 'category'], 'rail'], '', ['get', 'title']],
      overlays.STOP_LABEL_ZOOM, ['get', 'title']]);
    expect(all.minzoom).toBeUndefined();
    const venues = labels('venues');
    expect(venues.layout!.visibility).toBe('visible');
    // The framed wall names its venues at every zoom: Trg at Kadar 8 on 1920 frames at about 12.86,
    // and a cutoff at 13 left Gavella an anonymous programme count (review-w, P2).
    expect(venues.minzoom).toBeUndefined();
    // A venue's name tries its other anchors before it yields to a passing
    // pill (decision 17), starting where the fixed one stood: on the framed
    // wall and, since lane p-map, on every surface that names city places.
    for (const layer of [venues, all]) {
      expect(layer.layout!['text-variable-anchor-offset']).toEqual(overlays.nameAnchorOffsets(1.5));
      expect(layer.layout!['text-justify']).toBe('auto');
      expect([layer.layout!['text-anchor'], layer.layout!['text-offset']]).toEqual([undefined, undefined]);
    }
    // A count never moves and is never dropped: the badges keep allow-overlap on every surface.
    expect(byId('city-place-badges', cityLayers(palette, null, 2, 'venues')).layout!['text-allow-overlap']).toBe(true);
    expect(evaluate(venues.filter, venue, 14)).toBe(true);
    expect(evaluate(venues.filter, bike('7'), 14)).toBe(false);
    expect(evaluate(venues.filter, { category: 'air', badge: '' }, 14)).toBe(false);
    expect(labels('none').layout!.visibility).toBe('none');
    // The badges and the dots do not depend on the mode: a count is not a name.
    expect(byId('city-place-badges', cityLayers(palette, null, 2, 'none'))).toEqual(byId('city-place-badges'));
    // The older boolean switch still means every name or none.
    expect(cityLayers(palette, null, 2, true)).toEqual(cityLayers(palette, null, 2, 'all'));
    expect(cityLayers(palette, null, 2, false)).toEqual(cityLayers(palette, null, 2, 'none'));
    expect(cityLayers(palette, null, 2)).toEqual(cityLayers(palette, null, 2, 'all'));
    expect([cityLabelsOf(undefined), cityLabelsOf(true), cityLabelsOf(false), cityLabelsOf('venues')]).toEqual(['all', 'all', 'none', 'venues']);
  });

  // Lane p-map (production, 24 Sep: karta-unlabelled 1 of 58): the phone's
  // Karta frames its "U blizini" circle at about 12.7 and the names of every
  // city place came in from 13, so tonight's venue beside Trg was a purple
  // "4" nobody could place. A venue is named at every zoom on every surface
  // that names city places; a station (its count says it) and an air
  // station keep the floor at 13; a venue whose name did not pass the text
  // check is not drawn at all.
  it('names a venue at the Karta\u2019s cold-open zoom, a station from 13 as before, and moves a venue\u2019s name before it yields', () => {
    const all = byId('city-place-labels', cityLayers(palette, null, 1));
    const point = (props: Record<string, unknown>) => ({ geometry: { type: 'Point', coordinates: [15.97, 45.81] }, properties: props });
    const culture = { id: 'culture-1', title: 'Gavella', ...venue };
    const station = { id: 'bajs-1', title: 'Trg bana J. Jelačića', ...bike('7') };
    const air = { id: 'air-1', title: 'Zagreb-1', category: 'air', badge: '', eventCount: 0 };
    const named = (zoom: number) => [...nameCensus.nameCandidates([all], () => [point(culture), point(station), point(air)], zoom, () => ({ x: 50, y: 50 }), { width: 100, height: 100 }).values()].map((n) => n.id);
    expect(named(12.7)).toEqual(['culture-1']);
    expect(named(11)).toEqual(['culture-1']);
    expect(named(13.2)).toEqual(['culture-1', 'bajs-1', 'air-1']);
    expect(all.layout!['text-variable-anchor-offset']).toEqual(overlays.nameAnchorOffsets(1.5));
  });

  it('draws no venue whose name is empty or refused: a disc on a map that names places is never a bare count', () => {
    const place = (id: string, title: string, props: Record<string, string | number | boolean>) => ({ id, lon: 15.97, lat: 45.81, title, place: 'city' as const, props });
    const fc = pointsToGeoJson([place('culture-1', '', { category: 'culture', badge: '4', eventCount: 4 }), place('culture-2', 'Gavella', { category: 'culture', badge: '1', eventCount: 1 }), place('bajs-1', '', { category: 'bikes', badge: '7' }), place('air-1', '', { category: 'air', badge: '' })], false);
    expect(fc.features.map((f) => f.properties.id)).toEqual(['culture-2', 'bajs-1', 'air-1']);
  });

  it('has no cluster mark left on any layer', () => {
    expect(JSON.stringify(cityLayers(palette, 'x', 1, 'venues'))).not.toContain('cluster');
  });
});

describe('the field camera and the paired camera', () => {
  const STOP = { id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.97726, lat: 45.81286, routes: ['6'], district: 'donji-grad' };
  const LAT = 45.815;

  it('derives the zoom from the width: 1500 m across the map panel, 1400 m across a handheld band, clamped to what the archive carries', () => {
    // The four design widths (kiosk/layout.ts FIELD_DESIGN_WIDTH) at Zagreb's latitude.
    expect(fieldZoom(555, LAT, FIELD_SPAN_M)).toBeCloseTo(14.30, 2);
    expect(fieldZoom(367, LAT, FIELD_SPAN_M)).toBeCloseTo(13.70, 2);
    expect(fieldZoom(360, LAT, FIELD_SPAN_M)).toBeCloseTo(13.68, 2);
    expect(fieldZoom(358, LAT, HANDHELD_SPAN_M)).toBeCloseTo(13.77, 2);
    // The inverse of metresPerPixel: at the derived zoom the span fills the width exactly.
    expect(metresPerPixel(fieldZoom(555, LAT, FIELD_SPAN_M), LAT) * 555).toBeCloseTo(FIELD_SPAN_M, 6);
    expect(FIELD_SPAN_M).toBe(1500);
    expect(HANDHELD_SPAN_M).toBe(1400);
    // The clamp: a tiny box never leaves the archive's readable floor, a huge one never overzooms past its ceiling; no width yet is the floor, never NaN.
    expect(fieldZoom(100, LAT, FIELD_SPAN_M)).toBe(FIELD_MIN_ZOOM);
    expect(fieldZoom(6000, LAT, FIELD_SPAN_M)).toBe(FIELD_MAX_ZOOM);
    expect(fieldZoom(0, LAT, FIELD_SPAN_M)).toBe(FIELD_MIN_ZOOM);
    expect([FIELD_MIN_ZOOM, FIELD_MAX_ZOOM]).toEqual([12.7, 15.5]);
  });

  it('the field view frames the stop at the default Kadar with the kiosk emphasis and the outline, and no selection, no follow, no padding; a phone’s band keeps its derived zoom', () => {
    const view = fieldView({ stop: STOP, district: null, widthPx: 1400, heightPx: 888, spanM: FIELD_SPAN_M });
    expect(view).toEqual({ ...frameView(STOP, 950, 1400, 888), emphasis: KIOSK_EMPHASIS, outline: true });
    expect(fieldView({ stop: STOP, district: null, widthPx: 356, heightPx: 420, spanM: HANDHELD_SPAN_M, handheld: true })).toEqual({ zoom: fieldZoom(356, STOP.lat, HANDHELD_SPAN_M), emphasis: KIOSK_EMPHASIS, outline: true, center: [STOP.lon, STOP.lat] });
    expect(KIOSK_EMPHASIS).toEqual(['event', 'quake', 'assembly', 'pharmacy']);
  });

  it('frames a chosen place on a wall: Kadar 4\u2019s 950 m on the field\u2019s shorter side unless a measured radius is handed in; a phone\u2019s band keeps its glance', () => {
    const view = fieldView({ stop: STOP, placeSet: true, district: null, widthPx: 1400, heightPx: 888, spanM: FIELD_SPAN_M });
    expect(view).toEqual({ ...frameView(STOP, 950, 1400, 888), emphasis: KIOSK_EMPHASIS, outline: true });
    expect(view.center).toEqual([STOP.lon, STOP.lat]);
    // The measured radius wins over the Kadar's fallback, and the Kadar picks the fallback.
    const wall = { stop: STOP, placeSet: true, district: null, widthPx: 1250, heightPx: 870, spanM: FIELD_SPAN_M };
    expect(fieldView({ ...wall, radiusM: 1300 }).zoom).toBe(frameView(STOP, 1300, 1250, 870).zoom);
    expect(fieldView({ ...wall, frame: 6 }).zoom).toBeCloseTo(14.13, 2);
    expect(fieldView({ ...wall, frame: 2 }).zoom).toBeCloseTo(15.07, 2);
    // A phone's band keeps its glance at the stop: the handheld span across its width.
    expect(fieldView({ ...wall, widthPx: 356, heightPx: 420, spanM: HANDHELD_SPAN_M, handheld: true })).toEqual({ zoom: fieldZoom(356, STOP.lat, HANDHELD_SPAN_M), emphasis: KIOSK_EMPHASIS, outline: true, center: [STOP.lon, STOP.lat] });
  });

  it('frames the chosen place itself and the read-path default place alike, and keeps the whole-city window for Kadar “city” and the quarter for a quarter screen', () => {
    const place = { lon: 15.9951, lat: 45.8147 };
    // An address place: the frame is centred on it, not on the stop the list reads.
    expect(fieldView({ stop: STOP, place, placeSet: true, district: null, widthPx: 1250, heightPx: 870, spanM: FIELD_SPAN_M }).center).toEqual([place.lon, place.lat]);
    // placeSet false (an empty field reads back as Trg): since 5 Oct 2026 the map frames it at its Kadar too (owner: on
    // such a wall Kadar never moved the map). Kadar "city" is the whole-city window; a configured quarter keeps its seat.
    const fallback = fieldView({ stop: STOP, place: STOP, placeSet: false, district: null, widthPx: 1250, heightPx: 870, spanM: FIELD_SPAN_M });
    expect(fallback).toEqual({ ...frameView(STOP, 950, 1250, 870), emphasis: KIOSK_EMPHASIS, outline: true });
    const city = fieldView({ stop: STOP, place: STOP, placeSet: false, frame: 'city', district: null, widthPx: 1250, heightPx: 870, spanM: FIELD_SPAN_M });
    expect(city).toEqual({ ...cityWindowView(1250, 870), emphasis: KIOSK_EMPHASIS, outline: true });
    expect(fieldView({ stop: STOP, place, placeSet: true, frame: 'city', district: null, widthPx: 1250, heightPx: 870, spanM: FIELD_SPAN_M })).toEqual({ ...cityWindowView(1250, 870), emphasis: KIOSK_EMPHASIS, outline: true });
    const seat = districtBySlug('maksimir')!.seat;
    expect(fieldView({ stop: STOP, placeSet: false, district: 'maksimir', widthPx: 1250, heightPx: 870, spanM: FIELD_SPAN_M }).center).toEqual([seat.lon, seat.lat]);
    // Framed is the Kadar, never placeSet: anything with a point frames unless the Kadar is the city.
    expect(framedPlace({ stop: STOP, place: STOP, placeSet: false })).toBe(STOP);
    expect(framedPlace({ stop: STOP })).toBe(STOP);
    expect(framedPlace({ stop: STOP, placeSet: true })).toBe(STOP);
    expect(framedPlace({ stop: STOP, place, placeSet: true })).toBe(place);
    expect(framedPlace({ stop: null, placeSet: true })).toBeNull();
    expect(framedPlace({ stop: STOP, frame: 'city' })).toBeNull();
    expect(framedPlace({ stop: STOP, placeSet: false, district: 'maksimir' })).toBeNull();
    expect(framedPlace({ stop: STOP, placeSet: true, district: 'maksimir' })).toBe(STOP);
    expect([frameRadiusOf({}), frameRadiusOf({ frame: 2 }), frameRadiusOf({ frame: 'city' }), frameRadiusOf({ frame: 6, radiusM: 1234 })]).toEqual([950, 650, 950, 1234]);
  });

  // The screen a person sets up with one button has no stop and no district:
  // it opens on the whole city (CITY_WINDOW, Crnomerec to Maksimir, the Sava
  // to Mirogoj), fitted to whatever box the composition gives it.
  it('frames the whole city when neither a stop nor a district is configured: the window fitted whole with 24 px of clearance, the tighter axis governing, the marks drawn at the fit', () => {
    expect(CITY_WINDOW).toEqual({ west: 15.925, south: 45.775, east: 16.035, north: 45.838 });
    // The marks' own floor is map/overlays.ts's PILL_ZOOM (and STOP_ZOOM) plus a fifth.
    expect(FIELD_MIN_ZOOM).toBe(overlays.PILL_ZOOM + 0.2);
    expect(FIELD_MIN_ZOOM).toBe(12.7);
    expect(MARK_ZOOM_MARGIN).toBe(0.2);
    // Lane p-map (owner, 24 Sep): the window is fitted whole in every field the kiosk lays out that the
    // map's own floor allows, a 1280 x 800 browser window's 669 x 405 included; below FIELD_MIN_ZOOM the
    // plates and the rings draw from the fit (prozorOptions markZoom), and WALL_FIT_MIN_ZOOM, the map's
    // own MAP_MIN_ZOOM, is the last floor.
    expect(WALL_FIT_MIN_ZOOM).toBe(10);
    expect(WALL_FIT_MIN_ZOOM).toBe(basemap.MAP_MIN_ZOOM);
    const mid = (45.775 + 45.838) / 2;
    for (const [w, h] of [[1300, 880], [1170, 803], [880, 620], [1032, 900], [669, 405], [358, 420]] as const) {
      const { zoom } = cityWindowView(w, h);
      const ppm = 1 / metresPerPixel(zoom, mid);
      expect(zoom, `${w}x${h}`).toBeLessThan(FIELD_MIN_ZOOM);
      expect(zoom, `${w}x${h}`).toBeGreaterThanOrEqual(WALL_FIT_MIN_ZOOM);
      expect(((45.838 - 45.775) / 360) * EARTH_CIRCUMFERENCE_M * ppm, `${w}x${h} tall`).toBeLessThanOrEqual(h - 48 + 0.5);
      expect(((16.035 - 15.925) / 360) * EARTH_CIRCUMFERENCE_M * Math.cos((mid * Math.PI) / 180) * ppm, `${w}x${h} wide`).toBeLessThanOrEqual(w - 48 + 0.5);
    }
    // A field too small even for that (the compact wall's 669 x 167 at 1280 x 800 needs z9.85) sits on the
    // last floor, the window's 6.3 km of its 7.0 km in the box less its clearance, all of it inside the box.
    expect(cityWindowView(669, 167).zoom).toBe(WALL_FIT_MIN_ZOOM);
    expect(((45.838 - 45.775) / 360) * EARTH_CIRCUMFERENCE_M / metresPerPixel(WALL_FIT_MIN_ZOOM, mid)).toBeLessThan(167);
    expect(cityWindowView(0, 0).zoom).toBe(WALL_FIT_MIN_ZOOM); // a box not yet laid out is the floor, never NaN
    expect(cityWindowView(1300, 880).center).toEqual([(15.925 + 16.035) / 2, (45.775 + 45.838) / 2]);
    // A field with room for the window takes the tighter of the two axes: 2600 x 1760 could
    // carry the window's width at z13.99 and only its height at z13.70.
    const big = cityWindowView(2600, 1760);
    expect(big.zoom).toBeCloseTo(13.70, 2);
    const ppm = 1 / metresPerPixel(big.zoom, mid);
    expect(((45.838 - 45.775) / 360) * EARTH_CIRCUMFERENCE_M * ppm).toBeCloseTo(1760 - 48, 0);
    expect(((16.035 - 15.925) / 360) * EARTH_CIRCUMFERENCE_M * Math.cos((mid * Math.PI) / 180) * ppm).toBeLessThan(2600 - 48);
    // The same window is what the field view hands back for a screen with neither.
    const none = fieldView({ stop: null, district: null, widthPx: 1300, heightPx: 880, spanM: FIELD_SPAN_M });
    expect(none).toEqual({ ...cityWindowView(1300, 880), emphasis: KIOSK_EMPHASIS, outline: true });
  });

  it('fits a configured district\u2019s own rings through the window\u2019s arithmetic: its middle, the tighter axis, the same clearance', () => {
    // A box a shade over a kilometre each way, in a field with room for it.
    const ring: [number, number][] = [[15.96, 45.8], [15.98, 45.8], [15.98, 45.81], [15.96, 45.81], [15.96, 45.8]];
    const fit = outlineView({ id: 'x', polygons: [[ring]] }, 1300, 880);
    expect(fit.center).toEqual([15.97, 45.805]);
    const ppm = 1 / metresPerPixel(fit.zoom, 45.805);
    const acrossPx = ((15.98 - 15.96) / 360) * EARTH_CIRCUMFERENCE_M * Math.cos((45.805 * Math.PI) / 180) * ppm;
    const upPx = ((45.81 - 45.8) / 360) * EARTH_CIRCUMFERENCE_M * ppm;
    // The tighter axis touches the clearance, the looser one has room to spare.
    expect(Math.max(acrossPx / (1300 - 2 * CITY_WINDOW_PADDING_PX), upPx / (880 - 2 * CITY_WINDOW_PADDING_PX))).toBeCloseTo(1, 6);
    expect(CITY_WINDOW_PADDING_PX).toBe(24);
    // Never past the overzoom ceiling: a pinhead of a quarter does not take the camera to z19.
    expect(outlineView({ id: 'x', polygons: [[[[15.97, 45.8], [15.9701, 45.8], [15.9701, 45.8001], [15.97, 45.8], [15.97, 45.8]]]] }, 1300, 880).zoom).toBe(FIELD_MAX_ZOOM);
  });

  it('frames a configured district on its seat until its outline lands, and a configured stop keeps its own centred camera', () => {
    const kvart = fieldView({ stop: null, district: 'maksimir', widthPx: 1300, heightPx: 880, spanM: FIELD_SPAN_M });
    const seat = districtBySlug('maksimir')!.seat;
    expect(kvart.center).toEqual([seat.lon, seat.lat]);
    expect(kvart.zoom).toBeCloseTo(fieldZoom(1300, seat.lat, DISTRICT_SPAN_M), 6);
    // An area that is not one of the seventeen gradske cetvrti ('zagreb' is the whole city) is the window.
    expect(fieldView({ stop: null, district: 'zagreb', widthPx: 1300, heightPx: 880, spanM: FIELD_SPAN_M }).center).toEqual(cityWindowView(1300, 880).center);
    // A stop outranks both.
    expect(fieldView({ stop: STOP, district: 'maksimir', widthPx: 1300, heightPx: 880, spanM: FIELD_SPAN_M }).center).toEqual([STOP.lon, STOP.lat]);
  });

  // Decision 58 (24 Sep): a placed wall presents the ground within R of its
  // place, and nothing outside it is drawn as a stop, a disc or a name.
  it('inFrame keeps a point within R of the place, and idsInFrame the stop features inside', () => {
    const frame = { lon: STOP.lon, lat: STOP.lat, radiusM: 2000 };
    const north = (m: number) => ({ lon: STOP.lon, lat: STOP.lat + m / 111_320 });
    const east = (m: number) => ({ lon: STOP.lon + m / (111_320 * Math.cos((STOP.lat * Math.PI) / 180)), lat: STOP.lat });
    expect([inFrame(north(1999), frame), inFrame(north(2001), frame), inFrame(east(1999), frame), inFrame(east(2001), frame)]).toEqual([true, false, true, false]);
    expect(inFrame(STOP, frame)).toBe(true);
    const feature = (id: string, p: { lon: number; lat: number }) => ({ geometry: { type: 'Point', coordinates: [p.lon, p.lat] }, properties: { id } });
    expect(idsInFrame([feature('a', north(500)), feature('b', east(2500)), feature('c', STOP), { geometry: { type: 'Point', coordinates: null }, properties: { id: 'd' } }], frame)).toEqual(['a', 'c']);
  });

  // The frame (WP2 step 4): the square of side 2R around the place on the
  // field's shorter side, R measured per place (shared/city/frame.ts).
  it('frameView fits the square of side 2R on the field\u2019s shorter side: the wall frames Kadar 2 / 4 / 6\u2019s fallback at z15.07 / 14.53 / 14.13', () => {
    const wide = [650, 950, 1250].map((r) => frameView(STOP, r, 1250, 870).zoom);
    expect(wide[0]).toBeCloseTo(15.07, 2);
    expect(wide[1]).toBeCloseTo(14.53, 2);
    expect(wide[2]).toBeCloseTo(14.13, 2);
    // The owner's ladder at Trg, 0.7 / 1.0 / 1.3 km: Kadar 6 frames where the old Kadar 4's 1.3 km fallback did.
    expect(frameView(STOP, 1300, 1250, 870).zoom).toBeCloseTo(14.07, 2);
    // The design boxes: the compact wall frames a little wider, the totem is taller than it is wide.
    const at = (c: 'wide' | 'compact' | 'portrait', r: number) => frameView(STOP, r, FIELD_DESIGN_WIDTH[c], FIELD_DESIGN_HEIGHT[c]).zoom;
    expect([at('wide', 650), at('wide', 950), at('wide', 1250)]).toEqual(wide);
    expect(at('compact', 650)).toBeCloseTo(14.53, 2);
    expect(at('compact', 950)).toBeCloseTo(13.98, 2);
    expect(at('compact', 1250)).toBeCloseTo(13.58, 2);
    // A frame wider than the compact box can hold is clamped to the floor.
    expect(frameView(STOP, 2700, 794, 610).zoom).toBe(12.7);
    expect(at('portrait', 650)).toBeCloseTo(15.24, 2);
    expect(at('portrait', 950)).toBeCloseTo(14.69, 2);
    expect(at('portrait', 1250)).toBeCloseTo(14.29, 2);
    // The centre is the place itself; a box not yet laid out is the floor, never NaN; defaults are the kiosk's field limits.
    expect(frameView(STOP, 2000, 1250, 870).center).toEqual([STOP.lon, STOP.lat]);
    expect(frameView(STOP, 2000, 0, 0).zoom).toBe(12.7);
    expect([FRAME_PADDING_PX, FRAME_MIN_ZOOM, FRAME_MAX_ZOOM]).toEqual([CITY_WINDOW_PADDING_PX, FIELD_MIN_ZOOM, FIELD_MAX_ZOOM]);
    expect(frameView(STOP, 100, 1250, 870).zoom).toBe(FIELD_MAX_ZOOM);
    // At the derived zoom the square's 2R fills the shorter side less the clearance, and fits the longer one.
    const ppm = 1 / metresPerPixel(wide[1]!, STOP.lat);
    expect(1900 * ppm).toBeCloseTo(870 - 2 * 24, 0);
    expect(1900 * ppm).toBeLessThan(1250 - 2 * 24);
  });

  it('frameBounds lays out 2R of ground across and up at the place\u2019s latitude, and boundsView is the window\u2019s own fit', () => {
    const box = frameBounds(STOP, 2000);
    expect(distanceM({ lon: box.west, lat: STOP.lat }, { lon: box.east, lat: STOP.lat })).toBeCloseTo(4000, -1);
    expect(Math.abs(distanceM({ lon: box.west, lat: STOP.lat }, { lon: box.east, lat: STOP.lat }) - 4000)).toBeLessThan(12);
    expect(Math.abs(distanceM({ lon: STOP.lon, lat: box.south }, { lon: STOP.lon, lat: box.north }) - 4000)).toBeLessThan(12);
    // In the metres the camera counts (EARTH_CIRCUMFERENCE_M, map/scale.ts) the square is 2R to the metre.
    const across = (EARTH_CIRCUMFERENCE_M * Math.cos((STOP.lat * Math.PI) / 180) * (box.east - box.west)) / 360;
    expect(Math.abs(across - 4000)).toBeLessThan(1);
    expect(Math.abs((EARTH_CIRCUMFERENCE_M * (box.north - box.south)) / 360 - 4000)).toBeLessThan(1);
    expect(boundsView(CITY_WINDOW, 1300, 880, CITY_WINDOW_PADDING_PX, WALL_FIT_MIN_ZOOM, FIELD_MAX_ZOOM)).toEqual(cityWindowView(1300, 880));
  });

  it('the worker\u2019s teaser box reaches past the field by one stop spacing (TEASER_BOX_HALF_M >= FIELD_SPAN_M / 2 + 400, D2): a vehicle has given the motion model one fix of its own before it enters the picture', () => {
    expect(TEASER_BOX_HALF_M).toBeGreaterThanOrEqual(FIELD_SPAN_M / 2 + 400);
  });

  it('the paired view keeps the Promet contract: street zoom, the stop selected, a relayed route followed, a relayed stop selected', () => {
    expect(PAIRED_ZOOM).toBe(15);
    const plain = pairedView({ stop: STOP, selection: null });
    expect(plain).toEqual({ zoom: PAIRED_ZOOM, emphasis: KIOSK_EMPHASIS, outline: true, center: [STOP.lon, STOP.lat], selectedStop: STOP.id });
    const route = pairedView({ stop: STOP, selection: { kind: 'route', id: '6' } });
    expect(route).toMatchObject({ selectedRoute: '6' });
    expect(route.follow).toBeUndefined();
    expect(route.selectedStop).toBeUndefined();
    expect(route.center).toBeUndefined(); // The renderer fits the public route.
    const other = pairedView({ stop: STOP, selection: { kind: 'stop', id: '200_1' } });
    expect(other.selectedStop).toBe('200_1');
    expect(other.follow).toBeUndefined();
    expect(other.selectedRoute).toBeUndefined();
    expect(pairedView({ stop: null, selection: null }).center).toBeUndefined();
  });
});
import '../../shared/kiosk/external-text';

// Round 4 kiosk lane, D-F4: the desk's Karta reads its presented frame back off the camera the workspace framed.
describe('frameRadiusFor: the inverse of frameView', () => {
  const trg = { lon: 15.97726, lat: 45.81286 };
  it('gives back the radius a frame was fitted with, on the desk stage and the wall field, and the floor\u2019s ground when the fit was clamped', () => {
    for (const [radiusM, w, h] of [[2182, 855, 757], [2182, 1318, 937], [1300, 1250, 870], [2700, 1250, 870]] as const) {
      const { zoom } = frameView(trg, radiusM, w, h);
      expect(frameRadiusFor(trg, zoom, w, h)).toBeCloseTo(radiusM, 0);
    }
    // The desk's narrow column (326 px at 1440 x 900 and 200 %, lane p-map) fits the frame below FRAME_MIN_ZOOM and reads it back.
    const column = frameView(trg, 2182, 326, 700, undefined, FIT_MIN_ZOOM);
    expect(column.zoom).toBeLessThan(12.7);
    expect(frameRadiusFor(trg, column.zoom, 326, 700)).toBeCloseTo(2182, 0);
    // A sliver clamps the fit at FIT_MIN_ZOOM: the answer is the ground the floor shows in it, less than the frame asked for.
    const clamped = frameView(trg, 2182, 100, 700, undefined, FIT_MIN_ZOOM);
    expect(clamped.zoom).toBe(FIT_MIN_ZOOM);
    expect(frameRadiusFor(trg, clamped.zoom, 100, 700)!).toBeLessThan(2182);
    expect(frameRadiusFor(trg, clamped.zoom, 100, 700)!).toBeGreaterThan(1000);
    // Not laid out: no frame.
    expect(frameRadiusFor(trg, 13, 0, 0)).toBeNull();
  });
});
