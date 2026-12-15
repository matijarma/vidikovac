import { describe, expect, it } from 'vitest';
import { OVERLAY_DARK, OVERLAY_LIGHT, basemapLayers, styleDiff } from '../../app/src/map/basemap';
import {
  BELOW_LABELS,
  BODY_ZOOM,
  LAYERS,
  NETWORK_OPACITY,
  NETWORK_OPACITY_DIMMED,
  NEVER,
  NOSE_IMAGE,
  NOSE_MAX_ZOOM,
  NOSE_MIN_ZOOM,
  VEHICLE_OPACITY_DIMMED,
  PILL_FIT_PAD_X,
  PILL_FIT_PAD_Y,
  PILL_IMAGE,
  PILL_LINE_HEIGHT_EM,
  PILL_STRETCH_ROWS,
  PILL_ZOOM,
  pillZoomOf,
  PLACE_FILTERS,
  PLATE_IMAGE,
  SOURCES,
  STOP_ZOOM,
  WORKS_ONGOING_PHASE,
  firstSymbolLayer,
  kindFilter,
  NOSE_FALLBACK_PX,
  NOSE_OFFSET_MAX_PX,
  overlayImages,
  overlayLayers,
  pillInks,
  routeStopsFilter,
  selectionFilters,
  stopFilter,
  vehicleFilter,
  vehicleKinds,
} from '../../app/src/map/overlays';
import { PILL_HEIGHT_PX, PILL_LINE_HEIGHT_PX, PILL_MAX_CHARS_CLUSTER, PILL_MAX_LINES, clusterLabel, noseCentrePx, pillChars, pillHeightPx, pillRows, pillWidthPx } from '../../app/src/motion/pills';
import { SDF_PIXEL_RATIO, SDF_SPREAD_PX } from '../../app/src/map/sdf';
import { DESK_FRAME_UNTIL_ZOOM } from '../../app/src/map/overlays';
import { evaluateExpression } from '../../app/src/map/name-census';
import type { MapPoint } from '../../app/src/map/city-map';
import { pointsToGeoJson } from '../../app/src/map/external-features';
import { ROUTE_TYPE_BUS, ROUTE_TYPE_TRAM } from '../../app/src/motion/schematic';
import { metresPerPixel } from '../../app/src/map/scale';
import { PROJECTION_LAT_DEG } from '../../shared/motion/geo';
import { VEHICLE_WIDTH_M } from '../../shared/motion/vehicle';

const layerById = (id: string) => overlayLayers(OVERLAY_LIGHT).find((l) => l.id === id)!;

describe('the overlay layer list', () => {
  it('draws every overlay on one of the six sources, lines and closures under the basemap labels and everything else on top', () => {
    const layers = overlayLayers(OVERLAY_LIGHT);
    expect(new Set(layers.map((l) => l.id)).size).toBe(layers.length);
    for (const layer of layers) expect(Object.values(SOURCES)).toContain(layer.source);
    const below = layers.filter((l) => BELOW_LABELS.has(l.id));
    expect(below.map((l) => l.type).every((t) => t === 'line')).toBe(true);
    // What sits under the labels comes first in draw order, so the insertion point is one id.
    expect(layers.findIndex((l) => !BELOW_LABELS.has(l.id))).toBe(below.length);
    expect(firstSymbolLayer(basemapLayers('light'))).toBe('address_label');
  });

  it('never drops a pill: overlap and ignore-placement on for the icon and the number at every zoom, a cluster ringed in the selection ink, and the nose only inside its band', () => {
    expect(PILL_ZOOM).toBeLessThan(NOSE_MIN_ZOOM);
    expect(layerById(LAYERS.vehicleDots).minzoom).toBeUndefined();
    const pills = layerById(LAYERS.vehicles);
    expect(pills.minzoom).toBe(PILL_ZOOM);
    // A pill is never dropped, and never blocks a stop name either.
    for (const key of ['icon-allow-overlap', 'text-allow-overlap', 'icon-ignore-placement', 'text-ignore-placement']) {
      expect(pills.layout![key], key).toBe(true);
    }
    expect(pills.layout!['text-optional']).toBe(false); // number and pill are one mark
    // MapLibre never breaks a row: it may break after the "·" joining a
    // cluster's lines, and its default 10 em hung the tail under the capsule.
    // A wrapped hub label carries its own break (decision 23), a line apart.
    expect(pills.layout!['text-max-width']).toBe(100);
    expect(pills.layout!['text-line-height']).toBe(PILL_LINE_HEIGHT_EM);
    // MapLibre's own default, and the line pills.ts measures a row in at the pill's 12 px.
    expect(PILL_LINE_HEIGHT_EM).toBe(1.2);
    expect(PILL_LINE_HEIGHT_PX).toBeCloseTo(12 * PILL_LINE_HEIGHT_EM, 12);
    expect(pills.layout!['text-size']).toBe(12);
    // What reads as "several here": the ink ring around a merged pill.
    expect(pills.paint!['icon-halo-color']).toEqual(['case', ['get', 'cluster'], OVERLAY_LIGHT.selection, OVERLAY_LIGHT.halo]);
    expect(pills.paint!['icon-halo-width']).toEqual(['case', ['get', 'cluster'], 2, 1]);
    // The capsule is its number's size: the stretchable image fitted to the
    // text plus its padding, at icon-size 1 (the fit already carries the scale).
    expect(pills.layout!['icon-size']).toBe(1);
    expect(pills.layout!['icon-text-fit']).toBe('both');
    expect(pills.layout!['icon-text-fit-padding']).toEqual([PILL_FIT_PAD_Y, PILL_FIT_PAD_X, PILL_FIT_PAD_Y, PILL_FIT_PAD_X]);
    // A vehicle whose route nobody knows still has a text box to fit: one
    // no-break space, the smallest capsule, nothing written on it.
    expect(pills.layout!['text-field']).toEqual(['case', ['==', ['get', 'short'], ''], '\u00a0', ['get', 'short']]);
    // The direction nose's band (section D): from 16.5 the rails themselves say the direction.
    expect([NOSE_MIN_ZOOM, NOSE_MAX_ZOOM]).toEqual([14.5, 16.5]);
    const noses = layerById(LAYERS.vehicleNoses);
    expect([noses.minzoom, noses.maxzoom]).toEqual([14.5, 16.5]);
    // The selected vehicle's nose is a nose: the owner's ruling is "only
    // between 14.5 and 16.5", and a selection is no reason to draw a triangle
    // over a city-wide view where nothing else carries one.
    const selectedNose = layerById(LAYERS.vehicleSelectedNose);
    expect([selectedNose.minzoom, selectedNose.maxzoom]).toEqual([14.5, 16.5]);
    const selected = layerById(LAYERS.vehicleSelected);
    expect(selected.minzoom).toBeUndefined();
    expect(selected.layout!['icon-allow-overlap']).toBe(true);
    // Pills are upright in the viewport; only the nose turns with the heading, compass minus ninety.
    expect(pills.layout!['icon-rotation-alignment']).toBe('viewport');
    expect(noses.layout!['icon-rotate']).toEqual(['-', ['get', 'bearing'], 90]);
    expect(noses.layout!['icon-rotation-alignment']).toBe('map');
  });

  it('sets the nose where the capsule\u2019s outline meets its heading: the vehicle source\u2019s own `nose` distance as a [d, 0] pair, which MapLibre turns with the triangle', () => {
    const offset = layerById(LAYERS.vehicleNoses).layout!['icon-offset'] as unknown[];
    // MapLibre has no expression that builds an array from a computed number
    // (['array', ...] only asserts a type), but it interpolates arrays: from
    // [0, 0] to [M, 0], linearly, the output at d is exactly [d, 0].
    expect(offset).toEqual(['interpolate', ['linear'], ['number', ['get', 'nose'], NOSE_FALLBACK_PX], 0, ['literal', [0, 0]], NOSE_OFFSET_MAX_PX, ['literal', [NOSE_OFFSET_MAX_PX, 0]]]);
    expect(JSON.stringify(offset)).not.toContain('"array"');
    // Past every capsule there is: forty characters of the widest digit, and two and three rows of them.
    const row = '8'.repeat(PILL_MAX_CHARS_CLUSTER);
    expect(NOSE_OFFSET_MAX_PX).toBeGreaterThan(noseCentrePx(row, 'bus', 90));
    for (const heading of [0, 45, 90]) {
      expect(NOSE_OFFSET_MAX_PX).toBeGreaterThan(noseCentrePx(`${row}\n${row}`, 'bus', heading));
      expect(NOSE_OFFSET_MAX_PX).toBeGreaterThan(noseCentrePx(`${row}\n${row}\n${row}`, 'bus', heading));
    }
    // A mark without the property (none is pushed so) gets a two-digit pill's end.
    expect(NOSE_FALLBACK_PX).toBe(noseCentrePx('00', 'bus', 90));
    // The selected vehicle's nose and an opposed merge's arrows read the same distance.
    expect(layerById(LAYERS.vehicleSelectedNose).layout!['icon-offset']).toEqual(offset);
  });

  it('an opposed merge carries a triangle each way: two nose layers on the twoWay cluster alone, fore and aft of the pill, from PILL_ZOOM with no upper edge', () => {
    const ids = overlayLayers(OVERLAY_LIGHT).map((l) => l.id);
    expect([LAYERS.vehicleTwoWayFore, LAYERS.vehicleTwoWayAft]).toEqual(['vehicle-twoway-fore', 'vehicle-twoway-aft']);
    // Right after the noses and under the pills, so a triangle sits where a nose would.
    const at = ids.indexOf(LAYERS.vehicleNoses);
    expect(ids.slice(at, at + 4)).toEqual([LAYERS.vehicleNoses, LAYERS.vehicleTwoWayFore, LAYERS.vehicleTwoWayAft, LAYERS.vehicles]);
    const noses = layerById(LAYERS.vehicleNoses);
    const rotations = [[LAYERS.vehicleTwoWayFore, ['-', ['get', 'bearing'], 90]], [LAYERS.vehicleTwoWayAft, ['+', ['get', 'bearing'], 90]]] as const;
    for (const [id, rotate] of rotations) {
      const layer = layerById(id);
      expect(layer, id).toMatchObject({ type: 'symbol', source: SOURCES.vehicles, minzoom: PILL_ZOOM });
      // The rail cannot say which way a merged pair goes, so the nose band's upper edge does not apply.
      expect(layer.maxzoom, id).toBeUndefined();
      expect(layer.filter, id).toEqual(['all', vehicleFilter(null, null), ['get', 'cluster'], ['get', 'twoWay']]);
      expect(layer.layout!['icon-rotate'], id).toEqual(rotate);
      expect(layer.layout!['icon-image'], id).toBe(NOSE_IMAGE);
      expect(layer.layout!['icon-offset'], id).toEqual(noses.layout!['icon-offset']);
      expect(layer.layout!['icon-rotation-alignment'], id).toBe('map');
      expect(layer.paint, id).toEqual(noses.paint);
    }
    // The mode toggle and the selected vehicle reach them exactly as they reach the pills.
    const trams = overlayLayers(OVERLAY_LIGHT, { modes: new Set([ROUTE_TYPE_TRAM]), selection: { kind: 'vehicle', id: 'v1' } });
    expect(trams.find((l) => l.id === LAYERS.vehicleTwoWayFore)!.filter).toEqual(['all', vehicleFilter(new Set([ROUTE_TYPE_TRAM]), 'v1'), ['get', 'cluster'], ['get', 'twoWay']]);
  });

  it('lays a vehicle body under the pills from zoom 16: a flat-ended line on its own source, right before the dots, the mode ink metres wide, dimmed with the dots and hidden with the mode', () => {
    const layers = overlayLayers(OVERLAY_LIGHT);
    const ids = layers.map((l) => l.id);
    // Over the rails and the stop rings, under every dot, nose and pill.
    expect(ids.indexOf(LAYERS.vehicleBodies)).toBe(ids.indexOf(LAYERS.vehicleDots) - 1);
    expect(LAYERS.vehicleBodies).toBe('vehicle-bodies');
    expect(BODY_ZOOM).toBe(16);
    const body = layerById(LAYERS.vehicleBodies);
    expect(body).toMatchObject({ type: 'line', source: SOURCES.bodies, minzoom: BODY_ZOOM });
    expect(SOURCES.bodies).not.toBe(SOURCES.vehicles); // one LineString per vehicle, beside the point source the pills read
    // A vehicle ends flat: round caps would add a width to the length.
    expect(body.layout).toEqual({ 'line-cap': 'butt', 'line-join': 'round' });
    expect(body.filter).toEqual(kindFilter(null));
    // A pull-in's body (ST, SD: shared/city/depot-run.ts) takes the neutral ink, as its pill does.
    expect(body.paint!['line-color']).toEqual(['case', ['==', ['get', 'depot'], true], OVERLAY_LIGHT.other, ['match', ['get', 'kind'], 'tram', OVERLAY_LIGHT.tram, 'bus', OVERLAY_LIGHT.bus, OVERLAY_LIGHT.other]]);
    expect(body.paint!['line-opacity']).toEqual(['*', ['get', 'alpha'], 0.9]);
    // Metres as pixels: the width doubles with every zoom, so it is one exponential ramp between two pinned zooms.
    const width = body.paint!['line-width'] as unknown[];
    expect(width.slice(0, 4)).toEqual(['interpolate', ['exponential', 2], ['zoom'], 16]);
    expect(width[4]).toBeCloseTo(VEHICLE_WIDTH_M / metresPerPixel(16, PROJECTION_LAT_DEG), 9);
    expect(width[5]).toBe(22);
    expect(width[6]).toBeCloseTo(VEHICLE_WIDTH_M / metresPerPixel(22, PROJECTION_LAT_DEG), 9);
    expect(width[4]).toBeCloseTo(3, 1); // 3 px at 16, 6 at 17, 12 at 18
    expect(width[6] as number).toBeCloseTo(64 * (width[4] as number), 6);
    // Line focus steps the other lines' bodies back with their dots, and the mode toggle hides them with their pills.
    const lit = overlayLayers(OVERLAY_LIGHT, { selection: { kind: 'route', id: '6' } }).find((l) => l.id === LAYERS.vehicleBodies)!;
    expect(lit.paint!['line-opacity']).toEqual(['*', ['*', ['get', 'alpha'], ['case', ['==', ['get', 'routeId'], '6'], 1, VEHICLE_OPACITY_DIMMED]], 0.9]);
    const trams = overlayLayers(OVERLAY_LIGHT, { modes: new Set([ROUTE_TYPE_TRAM]) }).find((l) => l.id === LAYERS.vehicleBodies)!;
    expect(trams.filter).toEqual(['in', ['get', 'kind'], ['literal', ['tram']]]);
    // The public screen's scale never widens a body: a metre is a metre on every surface.
    expect(overlayLayers(OVERLAY_LIGHT, { scale: 2 }).find((l) => l.id === LAYERS.vehicleBodies)!.paint!['line-width']).toEqual(width);
  });

  it('draws the network under the marks on it: a hairline out of town, under 2.5 px in the city (section C)', () => {
    const layers = overlayLayers(OVERLAY_LIGHT);
    expect(layers.find((l) => l.id === LAYERS.networkTram)!.paint!['line-width']).toEqual(['interpolate', ['linear'], ['zoom'], 10, 0.6, 13, 1.1, 16, 2.4]);
    expect(layers.find((l) => l.id === LAYERS.networkBus)!.paint!['line-width']).toEqual(['interpolate', ['linear'], ['zoom'], 10, 0.45, 13, 0.85, 16, 1.9]);
    // The opacity ramp is untouched by the thinning.
    expect(layers.find((l) => l.id === LAYERS.networkTram)!.paint!['line-opacity']).toEqual(['interpolate', ['linear'], ['zoom'], 10, 0.4, 14, 0.55, 17, 0.7]);
  });

  it('generates one stretchable SDF pill and one plate, drawn at the surface\u2019s scale, then the nose, the ring and the place marks, and the pill layer picks a plate for a tram and a pill for a bus', () => {
    // The cap, and the reason it is what it is: a merged pill lists every
    // line [O-35], and all fifteen tram lines together are 35 characters, so
    // every tram cluster is written on one row. Forty is the widest row, and
    // a longer label wraps onto a second and then a third (decision 23).
    expect(PILL_MAX_CHARS_CLUSTER).toBe(40);
    expect(PILL_MAX_LINES).toBe(3);
    const bus = (n: number): string[] => Array.from({ length: n }, (_, i) => String(109 + i));
    // A bus hub of sixteen three-digit routes is 63 characters: every line,
    // eight a row, and never a count.
    const hub = clusterLabel(bus(16));
    expect(hub).toBe(`${bus(8).join('\u00b7')}\n${bus(16).slice(8).join('\u00b7')}`);
    expect(hub).not.toMatch(/\+\d/);
    expect(pillRows(hub).every((row) => row.length <= PILL_MAX_CHARS_CLUSTER)).toBe(true);
    expect(pillChars(hub)).toBe(31);
    // Five three-digit routes -- the everyday bus cluster -- are written whole.
    const five = clusterLabel(bus(5));
    expect(five).toBe('109\u00b7110\u00b7111\u00b7112\u00b7113');
    expect(pillChars(five)).toBe(five.length);
    // One capsule stretches to every label: no image per label length.
    const images = overlayImages();
    expect([PILL_IMAGE, PLATE_IMAGE]).toEqual(['vehicle-pill', 'vehicle-plate']);
    expect(images.map((i) => i.id)).toEqual(['vehicle-pill', 'vehicle-plate', 'vehicle-nose', 'selection-ring', 'place-square', 'place-square-ring']);
    // Only the pill and the plate stretch; the fixed marks carry no options, are
    // drawn once at 1x and are sized by icon-size.
    for (const { id, options } of images.slice(2)) expect(options, id).toBeUndefined();
    expect(overlayImages(2).slice(2)).toEqual(images.slice(2));
    // The fit's height is the capsule's: a 12 px line (MapLibre's 1.2 em)
    // plus the padding twice, so the vertical stretch is exactly 1.
    expect(12 * 1.2 + 2 * PILL_FIT_PAD_Y).toBeCloseTo(PILL_HEIGHT_PX, 9);
    // And two digits of the map's medium face (6.5 px each at 12 px, its glyph
    // advance) plus the padding are the two-character capsule pills.ts states.
    expect(2 * 6.5 + 2 * PILL_FIT_PAD_X).toBe(pillWidthPx(2));
    for (const scale of [1, 1.5, 2]) {
      const [pill, plate] = overlayImages(scale);
      for (const { id, image, options } of [pill!, plate!]) {
        const at = `${id} at ${scale}`;
        // A two-character capsule at this scale plus the distance field's own spread around it.
        expect(image.width, at).toBe(pillWidthPx(2) * scale * SDF_PIXEL_RATIO + 2 * SDF_SPREAD_PX);
        expect(image.height, at).toBe(PILL_HEIGHT_PX * scale * SDF_PIXEL_RATIO + 2 * SDF_SPREAD_PX);
        // The content box is the shape's own edge, so the fit lays that edge on
        // the number plus its padding (image px, as MapLibre reads them).
        expect(options!.content, at).toEqual([SDF_SPREAD_PX, SDF_SPREAD_PX, image.width - SDF_SPREAD_PX, image.height - SDF_SPREAD_PX]);
        // Only the middle stretches, between two fixed ends as long as the capsule's round end.
        const end = (PILL_HEIGHT_PX * scale * SDF_PIXEL_RATIO) / 2;
        expect(options!.stretchX, at).toEqual([[SDF_SPREAD_PX + end, image.width - SDF_SPREAD_PX - end]]);
        expect(options, at).toMatchObject({ textFitWidth: 'stretchOrShrink', textFitHeight: 'stretchOrShrink' });
        // Every stretched column is the same column: the field there varies
        // with the row alone, so stretching lengthens the shape and nothing else.
        const [[x1, x2]] = options!.stretchX as [[number, number]];
        const alpha = (x: number, y: number): number => image.data[(y * image.width + x) * 4 + 3]!;
        for (let y = 0; y < image.height; y++) {
          for (let x = Math.ceil(x1); x < Math.floor(x2); x++) expect(alpha(x, y)).toBe(alpha(Math.ceil(x1), y));
        }
        // Vertically, two whole image rows across the middle stretch for a
        // wrapped label's further rows (decision 23): the same row twice by
        // the shape's symmetry, so each further row grows straight sides and
        // the corners above and below keep their radius.
        const middle = image.height / 2;
        expect(Number.isInteger(middle), at).toBe(true);
        expect(options!.stretchY, at).toEqual([[middle - PILL_STRETCH_ROWS / 2, middle + PILL_STRETCH_ROWS / 2]]);
        for (let x = 0; x < image.width; x++) expect(alpha(x, middle - 1), `${at} x ${x}`).toBe(alpha(x, middle));
        // Every corner lies in the fixed rows: the stretch begins below the
        // whole arc of the round end, less the half pixel it shares with it.
        const [[y1]] = options!.stretchY as [[number, number]];
        expect((y1 - SDF_SPREAD_PX) / SDF_PIXEL_RATIO, at).toBeCloseTo((PILL_HEIGHT_PX / 2) * scale - 0.5, 9);
        // One row's fit is the image's own content height, so a one-row pill
        // stretches by exactly 1 on both axes and a wrapped one by one line a
        // further row in the middle rows alone.
        const [, top, , bottom] = options!.content as number[];
        expect(((bottom! - top!) / SDF_PIXEL_RATIO), at).toBeCloseTo(pillHeightPx(1) * scale, 9);
      }
      // A plate is the pill's box with the corners barely rounded: the corner pixel a capsule leaves empty is filled.
      const corner = (img: { width: number; data: Uint8ClampedArray }) => img.data[((SDF_SPREAD_PX + 1) * img.width + SDF_SPREAD_PX + 1) * 4 + 3]!;
      expect(corner(plate!.image), `plate at ${scale}`).toBeGreaterThan(corner(pill!.image) + 60);
    }
    // The badge rule on every surface, not only the public screen: a tram
    // takes the plate, anything else the pill; the selected vehicle's own
    // layer draws the same mark.
    const mark = ['match', ['get', 'kind'], 'tram', PLATE_IMAGE, PILL_IMAGE];
    expect(layerById(LAYERS.vehicles).layout!['icon-image']).toEqual(mark);
    expect(layerById(LAYERS.vehicleSelected).layout!['icon-image']).toEqual(mark);
  });
});

// The public screen's overlay set (plan D4, R-KP4): the tram network is a
// thin neutral rail, buses and every stop off the screen's routes step
// aside, the screen's stop is the largest mark on the map, and the fixed
// 14.5 thresholds follow the field's own zoom. (Trams as plates and buses as
// capsules began here and are now every surface's rule, pinned by the block
// above.)
// Decision 17: on the public screen the vehicle pills have priority. The
// names sit under the vehicle marks on every surface; on the public screen
// the marks keep their collision boxes and a name tries its other anchors,
// then yields while the tram passes. The BAJS counts do not move.
describe('the vehicle marks before the names', () => {
  const NAMES = [LAYERS.stopLabels, LAYERS.placeWorks, LAYERS.placeEvents, LAYERS.placeSeat, LAYERS.placeQuakeLabels, LAYERS.screenStopLabel];
  const MARKS = [LAYERS.vehicleNoses, LAYERS.vehicleTwoWayFore, LAYERS.vehicleTwoWayAft, LAYERS.vehicles, LAYERS.vehicleSelectedNose, LAYERS.vehicleSelected];

  it('stacks every name under every vehicle mark and over the vehicle dots, on every surface, so MapLibre places the marks first', () => {
    for (const options of [{}, { scale: 2 }]) {
      const ids = overlayLayers(OVERLAY_LIGHT, options).map((l) => l.id);
      const firstMark = Math.min(...MARKS.map((id) => ids.indexOf(id)));
      for (const id of NAMES) {
        expect(ids.indexOf(id), id).toBeGreaterThan(ids.indexOf(LAYERS.vehicleDots));
        expect(ids.indexOf(id), id).toBeLessThan(firstMark);
      }
      // Among themselves the names keep their order: the screen's stop placed first of them.
      expect(NAMES.map((id) => ids.indexOf(id))).toEqual([...NAMES.map((id) => ids.indexOf(id))].sort((a, b) => a - b));
      expect(ids).toEqual(overlayLayers(OVERLAY_LIGHT).map((l) => l.id));
    }
  });

});

describe('filters and the selection', () => {
  it('draws only the frame\u2019s stops on a plain map handed frame ids, until the person zooms to a street; a map without ids draws every stop', () => {
    const desk = overlayLayers(OVERLAY_DARK, { frameStopIds: ['a', 'b'] });
    const by = (id: string) => desk.find((l) => l.id === id)!;
    const inside = ['in', ['get', 'id'], ['literal', ['a', 'b']]];
    const stops = by(LAYERS.stops).filter as unknown[];
    expect(stops[0]).toBe('step');
    expect(JSON.stringify(stops)).toContain(JSON.stringify(inside));
    expect(stops[3]).toBe(DESK_FRAME_UNTIL_ZOOM);
    expect(JSON.stringify(stops[4])).not.toContain('"literal"');
    expect(JSON.stringify(by(LAYERS.stopLabels).filter)).toContain(JSON.stringify(inside));
    // The census's evaluator reads the same filter: inside below the line, everything from it.
    const passes = (id: string, zoom: number) => evaluateExpression(by(LAYERS.stops).filter, { id, routes: ['6'], rank: 1, tram: true, bus: false, label: true, tramInterchange: false }, zoom);
    expect(passes('a', 13)).toBe(true);
    expect(passes('z', 13)).toBe(false);
    expect(passes('z', DESK_FRAME_UNTIL_ZOOM)).toBe(true);
    // Not loaded yet (null): none of them below the line, never all of them; no ids at all: every stop, as before.
    expect(evaluateExpression(overlayLayers(OVERLAY_DARK, { frameStopIds: null }).find((l) => l.id === LAYERS.stops)!.filter, { id: 'a', routes: ['6'], rank: 1, tram: true, bus: false, label: true, tramInterchange: false }, 13)).toBe(false);
    expect(JSON.stringify(overlayLayers(OVERLAY_DARK, {}).find((l) => l.id === LAYERS.stops)!.filter)).not.toContain('"step"');
  });

  // Ruling 30: below THIN_NAMES_ZOOM the window asks for interchanges and the
  // rank stops being the question; from the line up nothing changed.
  it('a route selection keeps the pinned tram blue: with no focus handed in, the lit line is the mode ink it has always been', () => {
    // A paired screen mirrors the phone's route (kiosk/mapview.ts setView).
    // Round F's constraint is that its drawing does not move, and city-map.ts
    // gives a surface that never asked for line focus no `focus` at all -- so
    // this is the option set the kiosk actually builds, asserted whole.
    const lit = overlayLayers(OVERLAY_LIGHT, { selection: { kind: 'route', id: '6' }, lineFocus: false, focus: null });
    expect(lit.find((l) => l.id === LAYERS.networkSelected)!.paint!['line-color'])
      .toEqual(['match', ['get', 'kind'], 'tram', OVERLAY_LIGHT.routeTram, 'bus', OVERLAY_LIGHT.routeBus, OVERLAY_LIGHT.other]);
    expect(lit.find((l) => l.id === LAYERS.networkTram)!.layout!.visibility).toBe('visible');
    expect(lit.find((l) => l.id === LAYERS.networkTram)!.paint!['line-opacity']).toBe(NETWORK_OPACITY_DIMMED);
  });


  it('admits kinds by GTFS type: every kind when modes is null, no unknown kind otherwise, and hides the other mode\u2019s network', () => {
    expect(vehicleKinds(null)).toEqual(['tram', 'bus', 'other']);
    expect(vehicleKinds(new Set([ROUTE_TYPE_TRAM]))).toEqual(['tram']);
    expect(vehicleFilter(new Set([ROUTE_TYPE_BUS]), 'v9', true)).toEqual(['all', ['in', ['get', 'kind'], ['literal', ['bus']]], ['!=', ['get', 'id'], 'v9'], ['get', 'hasHeading']]);
    expect(stopFilter(new Set([ROUTE_TYPE_TRAM]))).toEqual(['any', ['==', ['get', 'tram'], true]]);
    expect(stopFilter(new Set())).toEqual(NEVER);
    const trams = overlayLayers(OVERLAY_LIGHT, { modes: new Set([ROUTE_TYPE_TRAM]) });
    expect(trams.find((l) => l.id === LAYERS.networkBus)!.layout!.visibility).toBe('none');
    expect(trams.find((l) => l.id === LAYERS.networkTram)!.layout!.visibility).toBe('visible');
  });

  it('carries NEVER on every selection layer while nothing is selected, and lights exactly the selected thing otherwise', () => {
    for (const f of Object.values(selectionFilters(null))) expect(f).toEqual(NEVER);
    const route = selectionFilters({ kind: 'route', id: '6' });
    expect(route[LAYERS.networkSelected]).toEqual(['all', ['==', ['get', 'route'], '6'], ['get', 'main']]);
    expect(route[LAYERS.stopsRoute]).toEqual(['in', '6', ['get', 'lines']]);
    expect(route[LAYERS.vehicleSelected]).toEqual(NEVER);
    const stop = selectionFilters({ kind: 'stop', id: '1_21', ids: ['1_21', '1_22'] });
    expect(stop[LAYERS.stopsSelected]).toEqual(['in', ['get', 'id'], ['literal', ['1_21', '1_22']]]);
    const vehicle = selectionFilters({ kind: 'vehicle', id: 'v1' });
    expect(vehicle[LAYERS.vehicleSelected]).toEqual(['==', ['get', 'id'], 'v1']);
    expect(vehicle[LAYERS.selectionRing]).toEqual(vehicle[LAYERS.vehicleSelected]);
    // The rest of the network steps back while one route is lit; the selected vehicle leaves the ordinary pill layer.
    expect(overlayLayers(OVERLAY_LIGHT, { selection: { kind: 'route', id: '6' } }).find((l) => l.id === LAYERS.networkTram)!.paint!['line-opacity']).toBe(0.14);
    expect(JSON.stringify(overlayLayers(OVERLAY_LIGHT, { selection: { kind: 'vehicle', id: 'v1' } }).find((l) => l.id === LAYERS.vehicles)!.filter)).toContain('"v1"');
  });

  it('a theme flip is paint alone; a selection or hiding the closures is filters and layout alone, all through one styleDiff', () => {
    const light = overlayLayers(OVERLAY_LIGHT);
    const dark = overlayLayers(OVERLAY_DARK);
    expect(dark.map((l) => l.id)).toEqual(light.map((l) => l.id));
    const theme = styleDiff(light, dark);
    expect(theme.length).toBeGreaterThan(10);
    expect(theme.every((op) => op.kind === 'paint')).toBe(true);
    expect(styleDiff(light, overlayLayers(OVERLAY_LIGHT, { selection: { kind: 'stop', id: '1_21' } })).map((op) => op.kind)).toEqual(['filter']);
    expect(styleDiff(light, overlayLayers(OVERLAY_LIGHT, { closuresVisible: false })).map((op) => `${op.id}:${op.kind}`).sort()).toEqual([`${LAYERS.closuresCasing}:layout`, `${LAYERS.closures}:layout`]);
  });

  // A selected or followed pull-in lights its own way to the depot (network feature `sid`), never its line's.
  it('lights a pull-in trip by its own shape, in the neutral ink, with the line focus on or off', () => {
    for (const lineFocus of [false, true]) {
      const layers = overlayLayers(OVERLAY_LIGHT, { selection: { kind: 'vehicle', id: 'vehicle:102105' }, trip: { shape: 41 }, lineFocus, focus: { routeId: 'ST', colour: '#000000' } });
      const lit = layers.find((l) => l.id === LAYERS.networkSelected)!;
      expect(lit.filter).toEqual(['==', ['get', 'sid'], 41]);
      expect(lit.paint!['line-color']).toBe(OVERLAY_LIGHT.other);
      expect(layers.find((l) => l.id === LAYERS.networkSelectedCasing)!.filter).toEqual(['==', ['get', 'sid'], 41]);
    }
  });

  it('a pill and its number are always opaque; while a route is selected the other routes invert (surface fill, own colour as number and outline) instead of fading, and the dots and noses carry the confidence', () => {
    for (const p of [OVERLAY_LIGHT, OVERLAY_DARK]) {
      const plain = overlayLayers(p);
      for (const id of [LAYERS.vehicles, LAYERS.vehicleSelected]) {
        const layer = plain.find((l) => l.id === id)!;
        expect(layer.paint!['icon-opacity']).toBe(1);
        expect(layer.paint!['text-opacity']).toBe(1);
      }
      expect(plain.find((l) => l.id === LAYERS.vehicleDots)!.paint!['circle-opacity']).toEqual(['get', 'alpha']);
      const lit = overlayLayers(p, { selection: { kind: 'route', id: '6' } });
      const pills = lit.find((l) => l.id === LAYERS.vehicles)!;
      expect(pills.paint!['icon-opacity']).toBe(1);
      expect(JSON.stringify(pills.paint!['icon-color'])).toContain(JSON.stringify(p.stopFill));
      expect(pillInks(p, '6').halo).toEqual(['case', ['==', ['get', 'routeId'], '6'], p.halo, ['case', ['==', ['get', 'depot'], true], p.other, ['match', ['get', 'kind'], 'tram', p.tram, 'bus', p.bus, p.other]]]);
      expect(lit.find((l) => l.id === LAYERS.vehicleDots)!.paint!['circle-opacity']).toEqual(['*', ['get', 'alpha'], ['case', ['==', ['get', 'routeId'], '6'], 1, 0.35]]);
    }
  });

  it('line focus hides the rest of the network instead of dimming it and paints the one line in its ZET colour, every other pill still drawn and inverted; switched off, the network dims as before and the selected route keeps that colour', () => {
    const focus = { routeId: '6', colour: '#cc706f' };
    // The focused route may come from a vehicle, which on its own lights nothing.
    const on = overlayLayers(OVERLAY_LIGHT, { selection: { kind: 'vehicle', id: 'v1' }, focus, lineFocus: true });
    for (const id of [LAYERS.networkTram, LAYERS.networkBus]) expect(on.find((l) => l.id === id)!.layout!.visibility, id).toBe('none');
    const selected = on.find((l) => l.id === LAYERS.networkSelected)!;
    expect(selected.filter).toEqual(['all', ['==', ['get', 'route'], '6'], ['get', 'main']]);
    expect(selected.paint!['line-color']).toBe('#cc706f');
    expect(on.find((l) => l.id === LAYERS.networkSelectedCasing)!.filter).toEqual(['all', ['==', ['get', 'route'], '6'], ['get', 'main']]);
    // Every pill still draws; the ones off the line invert, as under a route selection.
    expect(on.find((l) => l.id === LAYERS.vehicles)!.paint!['icon-color']).toEqual(pillInks(OVERLAY_LIGHT, '6').fill);
    expect(on.find((l) => l.id === LAYERS.vehicleDots)!.paint!['circle-opacity']).toEqual(['*', ['get', 'alpha'], ['case', ['==', ['get', 'routeId'], '6'], 1, VEHICLE_OPACITY_DIMMED]]);

    const off = overlayLayers(OVERLAY_LIGHT, { selection: { kind: 'route', id: '6' }, focus, lineFocus: false });
    expect(off.find((l) => l.id === LAYERS.networkTram)!.layout!.visibility).toBe('visible');
    expect(off.find((l) => l.id === LAYERS.networkTram)!.paint!['line-opacity']).toBe(NETWORK_OPACITY_DIMMED);
    expect(off.find((l) => l.id === LAYERS.networkSelected)!.paint!['line-color']).toBe('#cc706f');
    // A vehicle with the switch off is what it always was: nothing emphasised.
    const plain = overlayLayers(OVERLAY_LIGHT, { selection: { kind: 'vehicle', id: 'v1' }, focus, lineFocus: false });
    expect(plain.find((l) => l.id === LAYERS.networkSelected)!.filter).toEqual(NEVER);
    expect(plain.find((l) => l.id === LAYERS.networkTram)!.paint!['line-opacity']).toEqual(NETWORK_OPACITY);
  });

  it('honours explicit inactive isolation even when a route is still selected for colour', () => {
    const layers = overlayLayers(OVERLAY_LIGHT, { selection: { kind: 'route', id: '6' },
      focus: { routeId: '6', colour: '#123456' }, lineFocus: true, isolatedRouteId: null });
    expect(layers.find((layer) => layer.id === LAYERS.networkTram)?.layout?.visibility).toBe('visible');
    expect(layers.find((layer) => layer.id === LAYERS.networkSelected)?.paint?.['line-color']).toBe('#123456');
  });

  it('line focus thins the stop rings to the focused line’s own platforms, keeps the selection ring and the screen’s own stop, and switched off draws every stop again', () => {
    const focus = { routeId: '6', colour: '#cc706f' };
    const stopsOf = (options: Parameters<typeof overlayLayers>[1]) => overlayLayers(OVERLAY_LIGHT, options).find((l) => l.id === LAYERS.stops)!;
    // Hiding every other line and keeping every other line’s rings left the
    // F6 capture a field of grey circles with no line under them.
    expect(stopsOf({ selection: { kind: 'vehicle', id: 'v1' }, focus, lineFocus: true }).filter)
      .toEqual(routeStopsFilter(null, ['6'], 'lines'));
    // The switch off is the whole network again, rings and all.
    expect(stopsOf({ selection: { kind: 'route', id: '6' }, focus, lineFocus: false }).filter).toEqual(stopFilter(null));
    expect(stopsOf({}).filter).toEqual(stopFilter(null));
    // The selection layer still lights the route’s platforms, and the
    // screen’s own stop is its own source and draws under focus too.
    const on = overlayLayers(OVERLAY_LIGHT, { selection: { kind: 'route', id: '6' }, focus, lineFocus: true });
    expect(on.find((l) => l.id === LAYERS.stopsRoute)!.filter).toEqual(['in', '6', ['get', 'lines']]);
    expect(on.find((l) => l.id === LAYERS.screenStop)!.filter).toBeUndefined();
  });
});
// Four rules the product will not draw without. Two of them live where
// MapLibre itself enforces them (a layer filter), two where the screen picks
// which points exist at all; both halves are checked here, because a rule
// that is only a comment is not a rule.
describe('the city on the map: the rules that keep each mark honest', () => {
  /** The expression subset PLACE_FILTERS uses, evaluated over one feature's
   *  properties. Small on purpose: a filter that needed more than this would
   *  be a filter a reviewer could not read either. */
  function matches(filter: unknown, props: Record<string, unknown>): boolean {
    if (!Array.isArray(filter)) throw new Error(`not an expression: ${JSON.stringify(filter)}`);
    const [op, ...args] = filter as [string, ...unknown[]];
    const value = (expr: unknown): unknown => {
      if (Array.isArray(expr) && expr[0] === 'get') return props[expr[1] as string];
      if (Array.isArray(expr) && expr[0] === 'literal') return expr[1];
      return expr;
    };
    switch (op) {
      case 'all': return args.every((a) => matches(a, props));
      case '!': return !matches(args[0], props);
      case '==': return value(args[0]) === value(args[1]);
      case '!=': return value(args[0]) !== value(args[1]);
      case 'has': return Object.prototype.hasOwnProperty.call(props, args[0] as string);
      default: throw new Error(`unhandled operator ${op}`);
    }
  }
  /** Which place layers would draw this feature. */
  const drawnBy = (props: Record<string, unknown>): string[] =>
    Object.entries(PLACE_FILTERS).filter(([, filter]) => matches(filter, props)).map(([id]) => id);

  it('an announced work never draws and an untagged point still lands on the plain old circle', () => {
    // 1. A communal work draws in the register's "under way" phase and in no
    //    other. An announced one matches neither the works layer nor the
    //    placed-event layer, so it is not drawn as something else instead.
    expect(drawnBy({ place: 'event', source: 'komunalne', phase: WORKS_ONGOING_PHASE })).toEqual([LAYERS.placeWorks]);
    for (const phase of ['U pripremi', 'Ugovaranje', 'Provedba javne nabave', 'Izvodac uveden u posao', 'Zavrseni radovi', '']) {
      expect(drawnBy({ place: 'event', source: 'komunalne', phase }), phase).toEqual([]);
    }
    // A placed row from any other source is an event, whatever its phase field
    // says: the layer keys on geometry and styling, never on the source list.
    expect(drawnBy({ place: 'event', source: 'kvartovske', phase: '' })).toEqual([LAYERS.placeEvents]);
    expect(drawnBy({ place: 'event', source: 'kulturpunkt', phase: '' })).toEqual([LAYERS.placeEvents]);

    // 3. A quake draws its disc only with a magnitude, its label always.
    expect(drawnBy({ place: 'quake', mag: 1.5 })).toEqual([LAYERS.placeQuakes, LAYERS.placeQuakeLabels]);
    expect(drawnBy({ place: 'quake' })).toEqual([LAYERS.placeQuakeLabels]);

    // 4. An untagged point is drawn by the one circle this map always had, and
    //    its GeoJSON properties are what they always were, so the dashboard's
    //    quake map and the kvart thumbnail are unchanged.
    const plain: MapPoint = { id: 'w1', lon: 15.97, lat: 45.8, title: 'Radovi' };
    expect(pointsToGeoJson([plain]).features[0]!.properties).toEqual({ id: 'w1', title: 'Radovi' });
    const places = overlayLayers(OVERLAY_LIGHT).find((l) => l.id === LAYERS.places)!;
    expect(places.filter).toEqual(['!', ['has', 'place']]);
    expect(matches(places.filter, { id: 'w1', title: 'Radovi' })).toBe(true);
    expect(matches(places.filter, { place: 'event' })).toBe(false);
    expect(drawnBy({ id: 'w1', title: 'Radovi' })).toEqual([]);

  });
});
import '../../shared/kiosk/external-text';
