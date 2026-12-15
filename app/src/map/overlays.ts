// What sits on top of the basemap -- the route network, closures, places,
// stops and their names, the screen's own stop, the motion model's vehicles
// as numbered pills with a direction nose, and the selection marks -- as
// MapLibre layer specs built from an OverlayPalette (basemap.ts). Pure: no
// DOM, no MapLibre import, so the layer list, the filters and the declutter
// thresholds are unit-tested in node, and a theme flip on the live map is
// styleDiff(overlayLayers(light), overlayLayers(dark)) through setPaintProperty.
//
// Declutter is scale-aware (never a pile of squares) and, since round F, never
// silent: below PILL_ZOOM every vehicle is a small dot in its mode's colour;
// from there numbered pills join and *always draw* -- overlap is on at every
// zoom, so no pill is ever dropped by the collision pass, and every name is
// drawn under the vehicle marks, so no name is ever printed over a number.
// Who yields where they meet is the surface's: on the phone and the desk a
// pill ignores placement and never pushes a stop name off the map; on the
// public screen (decision 17) the vehicle marks take their place first and a
// stop or place name tries its other anchors, then yields for as long as the
// tram takes to pass (NAME_ANCHOR_OFFSETS, pillLayer, noseLayer). What keeps a
// busy corner readable instead is the cluster: city-map.ts merges pills whose
// boxes overlap on screen (motion/pills.ts) into one feature carrying
// `cluster`, the joined label and its members' ids before the source is
// pushed, so MapLibre only ever sees marks that fit. The direction nose draws
// inside its own band alone (NOSE_MIN_ZOOM to NOSE_MAX_ZOOM, or the public
// screen's own overlapZoom for its lower edge). A merged mark whose members
// face opposite ways (`twoWay`, city-map.ts) carries the same triangle fore
// and aft of its pill instead, at every pill zoom. The selected or followed
// vehicle draws at every zoom. Stop names come in by rank, the busiest corners
// first, one per named stop. From BODY_ZOOM a body of the mode's one length
// (shared/motion/vehicle.ts, built by motion/bodies.ts) lies under each pill,
// metres wide, so the map shows how long a tram is where the street is wide
// enough to show it.
import type { FrameCircle } from './frame';
import { PROJECTION_LAT_DEG } from '../../../shared/motion/geo';
import { VEHICLE_WIDTH_M } from '../../../shared/motion/vehicle';
import { createLineColours, NOSE_LENGTH_PX, NOSE_WIDTH_PX, noseCentrePx, PILL_FIT_PAD_X, PILL_FIT_PAD_Y, PILL_HEIGHT_PX, PILL_IMAGE, PILL_MAX_CHARS_CLUSTER, PLATE_IMAGE, PLATE_RADIUS_PX, pillWidthPx } from '../motion/pills';
import LINE_COLOURS from '../data/zet-line-colours.json';
import { ROUTE_TYPE_BUS, ROUTE_TYPE_TRAM } from '../motion/schematic';
import { MAP_FONTS, type OverlayPalette, type StyleLayerLike } from './basemap';
import type { MapSelection, PlaceKind, VehicleKind } from './city-map';
import { metresPerPixel } from './scale';
import { SDF_PIXEL_RATIO, sdfRing, sdfRoundedRect, sdfSquareRing, sdfTriangle, type SdfImage } from './sdf';

export const SOURCES = Object.freeze({
  network: 'network',
  stops: 'stops',
  closures: 'closures',
  places: 'places',
  vehicles: 'vehicles',
  bodies: 'bodies',
  screenStop: 'screen-stop',
  outline: 'outline',
  /** The comparison day's positions on /snimka/ (city-map.ts setGhosts): added only when a page asks for it. */
  ghosts: 'ghosts',
});

export const LAYERS = Object.freeze({
  outline: 'kvart-outline',
  networkBus: 'network-bus',
  networkTram: 'network-tram',
  networkSelectedCasing: 'network-selected-casing',
  networkSelected: 'network-selected',
  closuresCasing: 'closures-casing',
  closures: 'closures',
  places: 'places',
  placeQuakes: 'place-quakes',
  stopsRoute: 'stops-route',
  stops: 'stops',
  stopsSelected: 'stops-selected',
  screenStop: 'screen-stop',
  vehicleBodies: 'vehicle-bodies',
  vehicleDots: 'vehicle-dots',
  vehicleNoses: 'vehicle-noses',
  vehicleTwoWayFore: 'vehicle-twoway-fore',
  vehicleTwoWayAft: 'vehicle-twoway-aft',
  vehicles: 'vehicles',
  stopLabels: 'stop-labels',
  placeWorks: 'place-works',
  placeEvents: 'place-events',
  placeSeat: 'place-seat',
  placeQuakeLabels: 'place-quake-labels',
  screenStopLabel: 'screen-stop-label',
  vehicleSelectedNose: 'vehicle-selected-nose',
  vehicleSelected: 'vehicle-selected',
  selectionRing: 'selection-ring',
  /** One muted disc per ghost, under the vehicle marks (ghostLayer below); never in overlayLayers. */
  ghosts: 'ghosts',
});

/** Layers drawn under the basemap's own labels, so street names still read over the network. */
export const BELOW_LABELS: ReadonlySet<string> = new Set([
  LAYERS.outline, LAYERS.networkBus, LAYERS.networkTram, LAYERS.networkSelectedCasing, LAYERS.networkSelected, LAYERS.closuresCasing, LAYERS.closures,
]);

/** The district outline, in multiples of its own line width. Dashed because
 *  the rings are a build-time simplification of the City's polygons, and an
 *  approximation should look like one; solid at this weight it would read as
 *  one more closed road beside the closure red. */
export const OUTLINE_DASH: readonly number[] = Object.freeze([3, 3]);
export const OUTLINE_WIDTH_PX = 2;

/** A ghost's opacity (snimka v3, decision V3-8): a filled disc in the muted ink at four tenths, so during the
 *  strike the normal fleet reads as a grey swarm under two coloured marks and on a normal day the real fleet
 *  covers it. Measured blends over the two canvases: #adb6c0 by day (3.5:1 under a tram pill, 4.7:1 under a
 *  bus), #545e6a by night (3.2:1 and 3.9:1), so a real vehicle always stands off its ghost. */
export const GHOST_OPACITY = 0.4;

/** The vehicle dot's radius by zoom, before the surface's symbol scale (vehicleDots below and the ghosts). */
export function vehicleDotRadius(scale = 1): Expr {
  return zoomInterpolate(10, 2 * scale, PILL_ZOOM, 3.2 * scale, 16, 4.5 * scale);
}

/**
 * The ghost layer of /snimka/: the comparison day's vehicles as filled discs
 * at the vehicle dot's own radius, no stroke, in the muted ink (`stopStroke`,
 * the text-muted tier of each face), under every vehicle mark. One layer,
 * one source (SOURCES.ghosts), no label and no heading: a ghost is a
 * position, never a vehicle anyone can read a line off. Not part of
 * overlayLayers, so a surface that never calls CityMapHandle.setGhosts gets
 * exactly the style it always had.
 */
export function ghostLayer(p: OverlayPalette, scale = 1): StyleLayerLike {
  return {
    id: LAYERS.ghosts,
    type: 'circle',
    source: SOURCES.ghosts,
    paint: { 'circle-radius': vehicleDotRadius(scale), 'circle-color': p.stopStroke, 'circle-opacity': GHOST_OPACITY, 'circle-stroke-width': 0 },
  };
}

/** [lon, lat] points as the ghost source's FeatureCollection; a point that is not two finite numbers is dropped. */
export function ghostsToGeoJson(points: readonly (readonly [number, number])[]): { type: 'FeatureCollection'; features: { type: 'Feature'; geometry: { type: 'Point'; coordinates: [number, number] }; properties: Record<string, never> }[] } {
  const features: { type: 'Feature'; geometry: { type: 'Point'; coordinates: [number, number] }; properties: Record<string, never> }[] = [];
  for (const [lon, lat] of points) {
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: {} });
  }
  return { type: 'FeatureCollection', features };
}

/** Pills appear (dots alone below): just under basemap.ts's CITY_ZOOM, so the opening view and one step out still read numbers. */
export const PILL_ZOOM = 12.5;
/** The direction nose's band (plan section D). Below the lower edge the marks
 *  are too dense and too small for a triangle to say anything; from the upper
 *  one the rails themselves draw four pixels and more apart, and the rail a
 *  tram sits on already says which way it faces -- a nose there is a second
 *  arrow saying what the map has just said. */
export const NOSE_MIN_ZOOM = 14.5;
export const NOSE_MAX_ZOOM = 16.5;
/** Stop circles appear. */
export const STOP_ZOOM = 12.5;

/** The zoom the pills (and the two-way arrows with them) draw from on this
 *  surface: PILL_ZOOM, or the wall's lower markZoom where its field fits
 *  below it. city-map.ts merges the pills from the same zoom. */
export function pillZoomOf(marks: { markZoom?: number | null } | null | undefined): number {
  return marks?.markZoom === undefined || marks.markZoom === null ? PILL_ZOOM : Math.min(PILL_ZOOM, marks.markZoom);
}
/** /snimka/'s glyph modes (OverlayOptions.glyphMode, decision V3-10). */
export type GlyphMode = 'dots' | 'pills';
/** A pill layer starting here never draws: MapLibre's zoom range ends at 24 and this map's at 18. */
export const PILLS_NEVER_ZOOM = 24;
/** The zoom the pills draw and merge from under a glyph mode: never under 'dots', always under 'pills', the surface's own otherwise. */
export function pillZoomFor(mode: GlyphMode | null | undefined, marks: { markZoom?: number | null } | null | undefined): number {
  return mode === 'dots' ? PILLS_NEVER_ZOOM : mode === 'pills' ? 0 : pillZoomOf(marks);
}
/** The vehicle bodies appear. At Zagreb's latitude (map/scale.ts) a 32 m tram
 *  is 38 px here, 77 at 17 and 154 at 18, against a 24 px two-character pill;
 *  a 12 m bus 14, 29 and 58 px. A zoom earlier the body is shorter than the
 *  pill over it and says nothing. Between here and NOSE_MAX_ZOOM the nose
 *  still draws ahead of the pill, on top of the body. */
export const BODY_ZOOM = 16;
/** A body carries the dots' opacity at nine tenths: its confidence, stepped
 *  back under line focus with the rest of its line, and a little of the
 *  street still reading through a 32 m stroke. */
export const BODY_OPACITY = 0.9;
/** A body's width in pixels: its metres at the city's own latitude, one
 *  exponential ramp because the ground a pixel covers halves with every zoom
 *  (3 px at 16, 6 at 17, 12 at 18). Not scaled by the surface's symbol
 *  scale: a metre is a metre on every screen. */
const BODY_WIDTH: Expr = ['interpolate', ['exponential', 2], ['zoom'], BODY_ZOOM, VEHICLE_WIDTH_M / metresPerPixel(BODY_ZOOM, PROJECTION_LAT_DEG), 22, VEHICLE_WIDTH_M / metresPerPixel(22, PROJECTION_LAT_DEG)];
/** Pill geometry in CSS px, and the cluster label's cap: hoisted to
 *  motion/pills.ts (F1) so the schema paints the same pill; re-exported here
 *  under their long-standing names. */
export { PILL_HEIGHT_PX, PILL_IMAGE, PILL_MAX_CHARS_CLUSTER, PLATE_IMAGE, PLATE_RADIUS_PX };
/** The pill number's line height, MapLibre's default stated (pillLayer):
 *  pills.ts measures one row as PILL_LINE_HEIGHT_PX, this at its 12 px, and
 *  each further row of a wrapped hub label as one more. */
export const PILL_LINE_HEIGHT_EM = 1.2;
/** The capsule's room around its number (icon-text-fit-padding): hoisted to
 *  motion/pills.ts beside the glyph advances, so the render census and the
 *  nose measure the capsule this layer draws; re-exported under its name. */
export { PILL_FIT_PAD_X, PILL_FIT_PAD_Y };
/** The pixel ratio every overlay image is rasterised at (sdf.ts), which
 *  city-map.ts hands MapLibre with each image: re-exported with the images,
 *  so the lightweight graph never carries the rasteriser for one number. */
export { SDF_PIXEL_RATIO };
/** The direction nose (pills.ts NOSE_LENGTH_PX by NOSE_WIDTH_PX) sits ahead
 *  of the pill, drawn under it, its centre where pills.ts noseCentrePx puts
 *  it: on the drawn capsule's outline along the heading, which city-map.ts
 *  writes on every vehicle feature as `nose`. NOSE_OFFSET reads it as a pair
 *  by interpolating from [0, 0] to [NOSE_OFFSET_MAX_PX, 0], which is exact
 *  for every distance below the bound; the bound is past any capsule there is. */
export const NOSE_OFFSET_MAX_PX = 1000;
/** The distance a feature without `nose` gets (none is pushed so): a two-digit pill's round end. */
export const NOSE_FALLBACK_PX = noseCentrePx('00', 'bus', 90);
export const RING_DIAMETER_PX = 30;
export const RING_STROKE_PX = 2.5;

/** The anchors a name tries, in order: under its point (where it has always
 *  stood), over it, to its right, to its left. */
export const NAME_ANCHORS = Object.freeze(['top', 'bottom', 'left', 'right'] as const);
/** MapLibre measures a variable anchor's vertical offset to the glyphs'
 *  baseline edge, 7/24 em nearer than a fixed text-anchor's box
 *  (maplibre-gl style_layer/variable_text_anchor.ts baselineOffset): added
 *  back, so an unobstructed name stands exactly where the fixed anchor put it. */
export const NAME_ANCHOR_BASELINE_EM = 7 / 24;

/** The four anchors of NAME_ANCHORS with the name's offset (em) from its
 *  point, as text-variable-anchor-offset reads them. */
export function nameAnchorOffsets(offsetEm: number): unknown[] {
  const v = offsetEm + NAME_ANCHOR_BASELINE_EM;
  const at: Record<(typeof NAME_ANCHORS)[number], [number, number]> = { top: [0, v], bottom: [0, -v], left: [offsetEm, 0], right: [-offsetEm, 0] };
  return NAME_ANCHORS.flatMap((anchor) => [anchor, at[anchor]]);
}

function nameAnchor(offsetEm: number): Record<string, unknown> {
  return { 'text-anchor': 'top', 'text-offset': [0, offsetEm] };
}

export const NOSE_IMAGE = 'vehicle-nose';
export const RING_IMAGE = 'selection-ring';

// --- The city, not only the network ---------------------------------------
//
// Three marks for the five kinds of point the city itself publishes, each
// chosen so the shape says what sort of claim the point is. A filled square
// is a thing the register says is happening at that spot (a communal work,
// and turned 45 degrees, a dated happening); a hollow square is a place named
// in a register with no claim about its state (an assembly point, a district
// seat); a hollow ring is a position the product itself only knows
// approximately (the on-duty pharmacy, whose coordinate is hand-entered and
// whose ADDRESS is the exact part). A quake is the one circle, because the
// one number it carries is a size.
export const PLACE_SQUARE_IMAGE = 'place-square';
export const PLACE_SQUARE_RING_IMAGE = 'place-square-ring';
export const PLACE_SQUARE_PX = 12;
export const PLACE_SQUARE_RING_PX = 14;
export const PLACE_STROKE_PX = 2.5;
/** A place mark is a thing to walk to, so it appears once the camera is close
 *  enough that walking there is a real thought. */
export const PLACE_ZOOM = 11;
/** The name beside a place mark, in CSS px before the surface's scale; on the
 *  public screen (scale 2) that is 22 px, over the readability floor. */
export const PLACE_LABEL_PX = 11;
/** A dated happening is the events role; a communal work the muted-ink role. */
export const PLACE_EVENT_ROTATE_DEG = 45;
/** The komunalne register's own word for work that is under way. A row in any
 *  of its five other phases is announced, not happening, and never draws. */
export const WORKS_ONGOING_PHASE = 'Radovi u tijeku';
/** A quake's circle: a screen-fixed radius that encodes the magnitude and
 *  nothing else. Screen-fixed on purpose -- a radius in metres would read as
 *  a shaking footprint, which no part of this feed measures. */
export const QUAKE_BASE_RADIUS_PX = 2;
export const QUAKE_RADIUS_PER_MAG_PX = 3;

/** One SDF image for map.addImage. `options` is the stretch metadata of an
 *  image drawn at the surface's symbol scale (stretchX, content and the text
 *  fit, in image px), which city-map.ts spreads over the SDF defaults and
 *  replaces when the scale changes; the fixed marks carry none. */
export interface OverlayImage { id: string; image: SdfImage; options?: Record<string, unknown> }

/** The image rows across the middle of the pill and the plate that stretch
 *  to a wrapped label's further rows: two, one each side of the centre, so the
 *  stretch is symmetric and every stretched row is within a hundredth of an
 *  image pixel of the straight side it becomes. */
export const PILL_STRETCH_ROWS = 2;

/** A stretchable SDF capsule (or, with the plate's corner, a plate) drawn at
 *  the surface's symbol scale: a two-character pill whose middle, between
 *  two fixed ends as long as the capsule's round end (half its height, so a
 *  plate is never narrower than a capsule either), is the one part MapLibre
 *  stretches, and whose content box is the shape's own edge, so
 *  icon-text-fit lays that edge on the number plus PILL_FIT_PAD_*. The ends
 *  are fixed pixels, which MapLibre places without multiplying by icon-size
 *  -- hence the scale in the bitmap, where a 1x image under the wall's 2x
 *  number would draw oval ends. The fit height of one row (a 14.4 px line
 *  plus 2 x 1.8, times the scale) is the image's own, so a one-row pill is
 *  drawn exactly as the bitmap is. A wrapped cluster label (decision 23,
 *  pills.ts PILL_MAX_LINES) is a line taller for each further row:
 *  vertically only the two image rows across the shape's middle stretch
 *  (stretchY), where a capsule's round end is at its widest and runs
 *  straight up and down, so each further row grows the flat sides and the
 *  corners keep their radius -- the whole image stretched instead would
 *  have drawn the ends as ovals. */
function stretchablePill(id: string, cornerPx: number, scale: number): OverlayImage {
  const w = pillWidthPx(2) * scale;
  const h = PILL_HEIGHT_PX * scale;
  const image = sdfRoundedRect(w, h, cornerPx * scale);
  // The shape's box in image px, exactly as sdfRoundedRect centres
  // them inside SDF_SPREAD_PX of field (a fractional scale included).
  const halfW = (w * SDF_PIXEL_RATIO) / 2;
  const halfH = (h * SDF_PIXEL_RATIO) / 2;
  const left = image.width / 2 - halfW;
  const right = image.width / 2 + halfW;
  const top = image.height / 2 - halfH;
  const bottom = image.height / 2 + halfH;
  // Whole image rows, so MapLibre's integer texture cuts fall on them.
  const middle = Math.round(image.height / 2);
  return {
    id,
    image,
    options: {
      stretchX: [[left + halfH, right - halfH]], stretchY: [[middle - PILL_STRETCH_ROWS / 2, middle + PILL_STRETCH_ROWS / 2]],
      content: [left, top, right, bottom], textFitWidth: 'stretchOrShrink', textFitHeight: 'stretchOrShrink',
    },
  };
}

/** Every SDF image the overlays reference, generated once per map (and the
 *  pill and plate again whenever its symbol scale changes). One pill and one
 *  plate for every label: a merged mark writes every line,
 *  "6·11·12·14·221·K", and the capsule stretches to write it in -- wider
 *  for a longer row, taller for each further one (up to pills.ts's cap), where
 *  it used to take one image per label length. */
export function overlayImages(scale = 1): OverlayImage[] {
  return [
    stretchablePill(PILL_IMAGE, PILL_HEIGHT_PX / 2, scale),
    stretchablePill(PLATE_IMAGE, PLATE_RADIUS_PX, scale),
    { id: NOSE_IMAGE, image: sdfTriangle(NOSE_LENGTH_PX, NOSE_WIDTH_PX) },
    { id: RING_IMAGE, image: sdfRing(RING_DIAMETER_PX, RING_STROKE_PX) },
    { id: PLACE_SQUARE_IMAGE, image: sdfRoundedRect(PLACE_SQUARE_PX, PLACE_SQUARE_PX, 0) },
    { id: PLACE_SQUARE_RING_IMAGE, image: sdfSquareRing(PLACE_SQUARE_RING_PX, PLACE_STROKE_PX) },
  ];
}

type Expr = unknown[];

/** A filter that matches nothing: what a selection layer carries while nothing
 *  is selected. An expression, never a legacy-shaped comparison: MapLibre reads
 *  `['==', 1, 2]` as a legacy filter on a property called 1 and rejects the
 *  layer at validation, silently dropping it from the style. */
export const NEVER: Expr = ['literal', false];

const zoomInterpolate = (...stops: number[]): Expr => ['interpolate', ['linear'], ['zoom'], ...stops];
/** The vehicle's mark, the badge rule of signage.css on every surface (the
 *  kiosk's plan D4 first, the legend chips and the city map since): a tram
 *  takes the plate, anything else the pill, so the two modes differ in shape
 *  as well as ink; either one stretches to its label (pillLayer). */
const MARK_IMAGE: Expr = ['match', ['get', 'kind'], 'tram', PLATE_IMAGE, PILL_IMAGE];
/** The pill's text: the label, or for a vehicle whose route nobody knows
 *  ('') one no-break space. MapLibre shapes no text for an empty string, and
 *  without a text box icon-text-fit has nothing to fit, so the bare image
 *  would draw spread and all; the space gives the smallest capsule, as the
 *  one-character pill always did, and writes nothing on it. */
const PILL_TEXT: Expr = ['case', ['==', ['get', 'short'], ''], '\u00a0', ['get', 'short']];
/** The feature's `nose` as a data-driven icon-offset. MapLibre has no
 *  expression that builds an array from a computed number (['array', ...]
 *  only asserts a type), but it interpolates arrays, and [0, 0] to [M, 0]
 *  at d is exactly [d, 0]. The offset turns with icon-rotate, so [d, 0] lies
 *  along the heading; icon-size multiplies it by the surface's scale, as it
 *  does the capsule the distance was measured on. The per-length table this
 *  replaces measured the half-width alone, right for an east-bound nose and
 *  14 to 21 px off the wall's capsule for a north-bound "6·7·8". */
const NOSE_OFFSET: Expr = ['interpolate', ['linear'], ['number', ['get', 'nose'], NOSE_FALLBACK_PX], 0, ['literal', [0, 0]], NOSE_OFFSET_MAX_PX, ['literal', [NOSE_OFFSET_MAX_PX, 0]]];
/** The nose's turn from the feature's compass bearing. The triangle points
 *  along its own +x, so degrees clockwise from north less 90 stand a
 *  north-bound vehicle's nose upright. Plus 90 is the same triangle turned
 *  about -- and since the offset turns with it, it lands behind the pill,
 *  pointing back: the aft arrow of an opposed merge. */
const NOSE_ROTATE: Expr = ['-', ['get', 'bearing'], 90];
const NOSE_ROTATE_AFT: Expr = ['+', ['get', 'bearing'], 90];
/** A cluster over a tram over a bus over an unknown: the `sort` the vehicle
 *  source writes (city-map.ts), read straight. With overlap allowed MapLibre
 *  draws the *higher* sort key last, over the rest -- where under the old
 *  collision rule the same number decided who survived placement. Nothing is
 *  dropped any more, so this is now purely who covers whom. */
const SORT_KEY: Expr = ['get', 'sort'];

/** A mark's ink by its mode; a pull-in (ST, SD: shared/city/depot-run.ts) in
 *  the neutral one, as its badge on the boards (ui/signage.css [data-depot]). */
function kindColor(p: OverlayPalette, role: 'fill' | 'text'): Expr {
  return role === 'fill'
    ? ['case', ['==', ['get', 'depot'], true], p.other, ['match', ['get', 'kind'], 'tram', p.tram, 'bus', p.bus, p.other]]
    : ['case', ['==', ['get', 'depot'], true], p.otherText, ['match', ['get', 'kind'], 'tram', p.tramText, 'bus', p.busText, p.otherText]];
}

/** The vehicle kinds `modes` (GTFS route types) admits; null admits every kind, unknown included. */
export function vehicleKinds(modes: ReadonlySet<number> | null | undefined): VehicleKind[] {
  if (!modes) return ['tram', 'bus', 'other'];
  const kinds: VehicleKind[] = [];
  if (modes.has(ROUTE_TYPE_TRAM)) kinds.push('tram');
  if (modes.has(ROUTE_TYPE_BUS)) kinds.push('bus');
  return kinds;
}

export function kindFilter(modes: ReadonlySet<number> | null | undefined): Expr {
  return ['in', ['get', 'kind'], ['literal', vehicleKinds(modes)]];
}

/** Vehicles of the admitted kinds, less the selected one (its own layers draw it at every zoom). */
export function vehicleFilter(modes: ReadonlySet<number> | null | undefined, excludeId: string | null, headingOnly = false): Expr {
  const parts: Expr[] = [kindFilter(modes), ['!=', ['get', 'id'], excludeId ?? '']];
  if (headingOnly) parts.push(['get', 'hasHeading']);
  return ['all', ...parts];
}

/** Stops served by at least one admitted mode. */
export function stopFilter(modes: ReadonlySet<number> | null | undefined): Expr {
  const kinds = vehicleKinds(modes).filter((k): k is 'tram' | 'bus' => k !== 'other');
  if (kinds.length === 0) return NEVER;
  return ['any', ...kinds.map((k): Expr => ['==', ['get', k], true])];
}

/** Stop names appear here for the busiest corners (rank 4+), a zoom later for rank 2+, two later for the rest. */
export const STOP_LABEL_ZOOM = 13.5;

/** One label per named stop (`label`), by rank. `zoom` may only drive a filter through a top-level step. */
function stopLabelFilter(stops: Expr): Expr {
  const base: Expr = ['all', stops, ['get', 'label']];
  return ['step', ['zoom'], ['all', base, ['>=', ['get', 'rank'], 4]], STOP_LABEL_ZOOM + 1, ['all', base, ['>=', ['get', 'rank'], 2]], STOP_LABEL_ZOOM + 2, base];
}

/** The desk's Karta draws the wall's picture at the frame's zoom (round 4
 *  kiosk lane, D-F4: at 1440 x 900 the desk drew about a thousand grey stop
 *  beads over the whole centre where the wall draws the frame's sixty):
 *  with OverlayOptions.frameStopIds and no public option set the beads and
 *  the names are the frame's alone below this zoom, read at the tile's
 *  whole zoom as every step in a filter is. From it the person has zoomed
 *  in to a street and every stop draws as it always did. */
export const DESK_FRAME_UNTIL_ZOOM = 14;

/** Stops called at by one of `routes` (the features carry their route ids);
 *  null is every stop, an empty list none. `by` is the property read:
 *  `routes`, every shape the route runs, or `lines`, its normal route alone
 *  (a selected line's stops, never a depot run's). */
export function routeStopsFilter(modes: ReadonlySet<number> | null | undefined, routes: readonly string[] | null, by: 'routes' | 'lines' = 'routes'): Expr {
  const byMode = stopFilter(modes);
  if (routes === null) return byMode;
  if (routes.length === 0) return NEVER;
  return ['all', byMode, ['any', ...routes.map((id): Expr => ['in', id, ['get', by]])]];
}

/** A closure's width, the selected one three pixels heavier. */
export function closureWidth(selectedId: string | null, base: number): Expr {
  return ['case', ['==', ['get', 'id'], selectedId ?? ''], base + 3, base];
}

export const NETWORK_OPACITY: Expr = zoomInterpolate(10, 0.4, 14, 0.55, 17, 0.7);
/** The rest of the network while one route is selected and line focus is off
 *  (on, the other lines are hidden outright, not faded). */
export const NETWORK_OPACITY_DIMMED = 0.14;
/** The other routes' vehicles while one line is lit: still there, stepped back like their lines. */
export const VEHICLE_OPACITY_DIMMED = 0.35;
/** How long a lit line, its stops and the step back behind them take to settle: the page's own --dur-base. */
export const LIT_FADE_MS = 180;
/** The paint transition the lit layers carry (MapLibre eases a constant paint value under it, never a data-driven one). */
export const LIT_FADE = Object.freeze({ duration: LIT_FADE_MS, delay: 0 });
/** The layers fadeInLit (city-map.ts) sets to 0 and back to 1 when the lit route changes, with the opacity key each eases. */
export const LIT_FADE_LAYERS: readonly { id: string; keys: readonly string[] }[] = Object.freeze([
  { id: LAYERS.networkSelectedCasing, keys: ['line-opacity'] },
  { id: LAYERS.networkSelected, keys: ['line-opacity'] },
  { id: LAYERS.stopsRoute, keys: ['circle-opacity', 'circle-stroke-opacity'] },
]);

/** A vehicle's opacity: its confidence, and a step back for every other route while one line is lit. */
export function vehicleOpacity(selectedRoute: string | null): Expr {
  return selectedRoute === null ? ['get', 'alpha'] : ['*', ['get', 'alpha'], ['case', ['==', ['get', 'routeId'], selectedRoute], 1, VEHICLE_OPACITY_DIMMED]];
}

export interface PillInks {
  fill: Expr;
  text: Expr;
  halo: Expr | string;
}

/** A pill is always opaque: a number over a street is read, never inferred (map review round 1). Confidence lives in
 *  the dots, the nose and the sheet. While one route is selected, every other route's pill inverts -- the surface as
 *  fill, its own colour as the number and outline -- so it steps back without a line ever showing through its digits. */
export function pillInks(p: OverlayPalette, selectedRoute: string | null): PillInks {
  const fill = kindColor(p, 'fill');
  if (selectedRoute === null) return { fill, text: kindColor(p, 'text'), halo: p.halo };
  const mine: Expr = ['==', ['get', 'routeId'], selectedRoute];
  return { fill: ['case', mine, fill, p.stopFill], text: ['case', mine, kindColor(p, 'text'), fill], halo: ['case', mine, p.halo, fill] };
}

/** The filters the selection layers carry for `selection`: NEVER on every layer
 *  while nothing is selected. The two network layers are the one pair
 *  `overlayLayers` may widen past this: under line focus they carry the
 *  focused route, which a vehicle selection names and this function cannot.
 *  A selected route lights its normal route alone (the features' `main`,
 *  its stops' `lines`): the depot runs and short turns it also runs are not
 *  the line. */
export function selectionFilters(selection: MapSelection | null): Record<string, Expr> {
  const routeId = selection?.kind === 'route' ? selection.id : null;
  const stopIds = selection?.kind === 'stop' ? [...new Set([selection.id, ...(selection.ids ?? [])])] : [];
  const vehicleId = selection?.kind === 'vehicle' ? selection.id : null;
  const route: Expr = routeId ? ['all', ['==', ['get', 'route'], routeId], ['get', 'main']] : NEVER;
  const vehicle: Expr = vehicleId ? ['==', ['get', 'id'], vehicleId] : NEVER;
  return {
    [LAYERS.networkSelectedCasing]: route,
    [LAYERS.networkSelected]: route,
    [LAYERS.stopsRoute]: routeId ? ['in', routeId, ['get', 'lines']] : NEVER,
    [LAYERS.stopsSelected]: stopIds.length > 0 ? ['in', ['get', 'id'], ['literal', stopIds]] : NEVER,
    [LAYERS.vehicleSelectedNose]: vehicleId ? ['all', vehicle, ['get', 'hasHeading']] : NEVER,
    [LAYERS.vehicleSelected]: vehicle,
    [LAYERS.selectionRing]: vehicle,
  };
}

/** The colour ZET prints a line in, from the table the schema build writes
 *  beside the artefact (scripts/zet-schema.mjs, F5): what city-map.ts hands
 *  back as OverlayOptions.focus. A route the table does not carry -- every
 *  bus, and a tram line added between two builds -- keeps its mode's pinned
 *  ink. Here, with the layers, so the lightweight graph never carries it. */
export const lineColour = createLineColours(LINE_COLOURS.colours);

export interface OverlayOptions {
  /** Symbol and circle size multiplier. */
  scale?: number;
  modes?: ReadonlySet<number> | null;
  closuresVisible?: boolean;
  selection?: MapSelection | null;
  /** Only draw these kinds when an emphasis is set. */
  emphasis?: readonly PlaceKind[] | null;
  /** The zoom the pills, their arrows and the stop rings draw from on a view
   *  fitted below their own thresholds (map/frame.ts markZoomFor: the desk's
   *  Karta in a narrow window). Never raises a threshold. */
  markZoom?: number | null;
  /** /snimka/'s glyph mode (decision V3-10): 'dots' draws every vehicle as its mode-coloured dot at every zoom
   *  (no pill, no number, no cluster: the pill layers start at PILLS_NEVER_ZOOM); 'pills' draws the pills from
   *  zoom 0. null or absent keeps the surface's own thresholds (markZoom, PILL_ZOOM). */
  glyphMode?: GlyphMode | null;
  /** Stop ids inside the desktop frame below DESK_FRAME_UNTIL_ZOOM. */
  frameStopIds?: readonly string[] | null;
  /** The line the map is about and the colour ZET prints it in (F5 section C):
   *  the selected route, or the route of the selected/followed vehicle, which
   *  city-map.ts resolves from what the model is drawing. Its colour comes
   *  from the build's own table (data/zet-line-colours.json), with the mode's
   *  pinned ink as the fallback for a route the table does not carry. Null
   *  means nothing is in focus -- nothing is selected, or the selected vehicle
   *  has not been drawn yet. */
  focus?: { routeId: string; colour: string } | null;
  /** A selected or followed pull-in's own shape (network feature `sid`;
   *  shared/city/depot-run.ts): the lit layers draw its way to the depot in
   *  the neutral ink, in place of any line, with the line focus on or off. */
  trip?: { shape: number } | null;
  /** The reader's "only this line" switch (core/line-focus-store.ts), off by
   *  default here: a surface that never asks for it (the kiosk) draws the
   *  whole network exactly as before. On, and with a `focus`, the rest of the
   *  network is hidden rather than dimmed -- a line nobody asked about is not
   *  a quieter line, it is one the reader is not looking for -- while every
   *  pill still draws, so no tram ever disappears from the map. */
  lineFocus?: boolean;
  /** The live renderer's resolved isolation, separate from selection ink.
   *  Explicit null means inactive; omission retains the legacy lineFocus/focus contract. */
  isolatedRouteId?: string | null;
}

/** A pill layer. Overlap is on for both the capsule and the number, at every
 *  zoom and on every surface: a vehicle the map knows about is a vehicle the
 *  map draws. What
 *  keeps the picture readable is upstream -- the overlapping marks arrive
 *  already merged into one cluster feature -- and a cluster says so with a
 *  ring: the selection ink at twice a pill's own halo width. Every vehicle
 *  feature carries `cluster` (city-map.ts writes false on a single), so the
 *  case never meets a missing property. */
function pillLayer(id: string, filter: Expr, minzoom: number, s: number, p: OverlayPalette, inks: PillInks, image: Expr): StyleLayerLike {
  return {
    id,
    type: 'symbol',
    source: SOURCES.vehicles,
    ...(minzoom > 0 ? { minzoom } : {}),
    filter,
    layout: {
      'icon-image': image,
      // The capsule is the number's size, not a table's: icon-text-fit lays
      // the stretchable image (drawn at this scale, overlayImages) on the
      // text plus its padding, so icon-size stays 1 -- the fit already
      // carries the scale, and a second factor would double the box.
      'icon-size': 1,
      'icon-text-fit': 'both',
      'icon-text-fit-padding': [PILL_FIT_PAD_Y * s, PILL_FIT_PAD_X * s, PILL_FIT_PAD_Y * s, PILL_FIT_PAD_X * s],
      'icon-rotation-alignment': 'viewport',
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'icon-padding': 1,
      'text-field': PILL_TEXT,
      'text-font': [MAP_FONTS.medium],
      'text-size': 12 * s,
      // The rows are the label's own: MapLibre never breaks one. In ems, a
      // hundred of them is wider than any row can be (forty characters at
      // most); MapLibre may break a line after the "·" that joins a
      // cluster's lines, and its default of 10 em hung the tail of a long
      // cluster under the capsule instead of inside it. A wrapped cluster
      // label (pills.ts clusterLabel, decision 23) carries its own forced
      // breaks between whole lines, and the capsule fits every row.
      'text-max-width': 100,
      // The default, stated: pills.ts measures each further row as one line
      // of it (PILL_LINE_HEIGHT_PX), for the census and the nose.
      'text-line-height': PILL_LINE_HEIGHT_EM,
      'text-allow-overlap': true,
      'text-ignore-placement': true,
      'text-rotation-alignment': 'viewport',
      'text-optional': false,
      'symbol-sort-key': SORT_KEY,
    },
    paint: {
      'icon-color': inks.fill,
      'icon-halo-color': ['case', ['get', 'cluster'], p.selection, inks.halo],
      'icon-halo-width': ['case', ['get', 'cluster'], 2, 1],
      'icon-opacity': 1,
      'text-color': inks.text,
      'text-opacity': 1,
    },
  };
}

/** The SDF triangle at a pill's edge -- the direction nose, or one arrow of an
 *  opposed merge -- turned by `rotate` from the feature's bearing, inside the
 *  zoom band `minzoom` to `maxzoom` (no maxzoom: open upward). */
function noseLayer(p: OverlayPalette, id: string, filter: Expr, minzoom: number, maxzoom: number | undefined, rotate: Expr, s: number, opacity: Expr): StyleLayerLike {
  return {
    id,
    type: 'symbol',
    source: SOURCES.vehicles,
    ...(minzoom > 0 ? { minzoom } : {}),
    ...(maxzoom !== undefined ? { maxzoom } : {}),
    filter,
    layout: {
      'icon-image': NOSE_IMAGE,
      'icon-size': s,
      'icon-rotate': rotate,
      'icon-rotation-alignment': 'map',
      'icon-offset': NOSE_OFFSET,
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'symbol-sort-key': SORT_KEY,
    },
    paint: { 'icon-color': kindColor(p, 'fill'), 'icon-halo-color': p.halo, 'icon-halo-width': 1, 'icon-opacity': opacity },
  };
}

/** The filter each place layer carries. Every one of these is a rule the
 *  product will not draw without, written where MapLibre itself enforces it
 *  rather than where a reader has to trust a comment:
 *
 *  - a communal work draws only in the register's "under way" phase, so an
 *    announced work is never a hole in the road;
 *  - a happening draws wherever its own source published a coordinate, and
 *    nowhere else -- a venue name is never geocoded into a position;
 *  - an on-duty pharmacy draws only with its published address, because the
 *    address is the exact part and the coordinate is hand-entered;
 *  - a quake draws a circle only with a magnitude, because a circle without
 *    one would be the claim "M 0".
 *
 *  What would widen the placed-event layer is data, not design: more of the
 *  City's event sources publishing coordinates at all, and the planned static
 *  gazetteer of known venues with fuzzy name matching, which could say how it
 *  matched a venue string. Until that exists the line holds: a point is drawn
 *  only where a source put one. */
export const PLACE_FILTERS: Readonly<Record<string, Expr>> = Object.freeze({
  [LAYERS.placeWorks]: ['all', ['==', ['get', 'place'], 'event'], ['==', ['get', 'source'], 'komunalne'], ['==', ['get', 'phase'], WORKS_ONGOING_PHASE]],
  [LAYERS.placeEvents]: ['all', ['==', ['get', 'place'], 'event'], ['!=', ['get', 'source'], 'komunalne']],
  [LAYERS.placeSeat]: ['==', ['get', 'place'], 'seat'],
  [LAYERS.placeQuakes]: ['all', ['==', ['get', 'place'], 'quake'], ['has', 'mag']],
  [LAYERS.placeQuakeLabels]: ['==', ['get', 'place'], 'quake'],
});

interface PlaceMarkSpec {
  id: string;
  kind: PlaceKind;
  image: string;
  color: string;
  /** Draw order among the place marks; lower wins a crowded viewport. */
  sort: number;
  rotate?: number;
}

/** The basemap layer the line overlays are inserted before: its first label layer. */
export function firstSymbolLayer(layers: readonly StyleLayerLike[]): string | undefined {
  return layers.find((layer) => layer.type === 'symbol')?.id;
}

/**
 * Every overlay layer in draw order, bottom first. city-map.ts inserts the
 * BELOW_LABELS ones before the basemap's first label layer and appends the
 * rest on top. The same list for two palettes differs only in paint, so a
 * theme flip is one styleDiff(); the same palette with other options
 * differs in filters and layout, so a selection, a mode toggle or hiding
 * the closures is the same diff applied the same way.
 */
export function overlayLayers(p: OverlayPalette, options: OverlayOptions = {}): StyleLayerLike[] {
  const s = options.scale ?? 1;
  const modes = options.modes ?? null;
  const sel = options.selection ?? null;
  const marks = { markZoom: options.markZoom ?? null };
  /** The zoom the pills and their arrows draw from: the glyph mode's answer, else the surface's own (pillZoomFor). */
  const pillZoom = pillZoomFor(options.glyphMode ?? null, marks);
  const stopZoom = marks.markZoom === null ? STOP_ZOOM : Math.min(STOP_ZOOM, marks.markZoom);
  const selectedVehicle = sel?.kind === 'vehicle' ? sel.id : null;
  const selectedClosure = sel?.kind === 'closure' ? sel.id : null;
  const selectedRoute = sel?.kind === 'route' ? sel.id : null;
  // Line focus, once the switch is on and something is in focus: the one line
  // is what the map draws, whether the reader asked for it by number or by
  // tapping a tram on it. Off, the focus is still handed in (the selected
  // route's own colour), but it changes nothing but that colour.
  const isolatedRouteId = options.isolatedRouteId !== undefined
    ? options.isolatedRouteId
    : (options.lineFocus === true ? options.focus?.routeId : null) ?? null;
  /** The route the pills, the dots and the network layer are about. */
  const litRoute = isolatedRouteId ?? selectedRoute;
  const alpha = vehicleOpacity(litRoute);
  const inks = pillInks(p, litRoute);
  const filters = selectionFilters(sel);
  /** The lit line's own geometry: the selection's, or the focused route's under a vehicle. */
  /** A pull-in's own way to the depot, when one is selected or followed, in place of any line. */
  const trip = options.trip ?? null;
  const litLine: Expr = trip ? ['==', ['get', 'sid'], trip.shape] : litRoute ? ['all', ['==', ['get', 'route'], litRoute], ['get', 'main']] : NEVER;
  /** The colour it is drawn in: ZET's own where the build's table knows the route, the mode's ink otherwise; a pull-in's the neutral one. */
  const litColour: string | Expr = trip ? p.other : options.focus && options.focus.routeId === litRoute
    ? options.focus.colour
    : ['match', ['get', 'kind'], 'tram', p.routeTram, 'bus', p.routeBus, p.other];
  const kinds = vehicleKinds(modes);
  const round = { 'line-cap': 'round', 'line-join': 'round' };
  const visible = (on: boolean): Record<string, unknown> => ({ visibility: on ? 'visible' : 'none' });
  const closures = visible(options.closuresVisible !== false);
  /** Under line focus the plain network is gone, not faded, so 0.14 never applies. */
  const dimmed = isolatedRouteId === null && sel?.kind === 'route';
  /** The pills' own filter in front, so the mode toggle hides the arrows with their pill. */
  const twoWayFilter: Expr = ['all', vehicleFilter(modes, selectedVehicle), ['get', 'cluster'], ['get', 'twoWay']];
  const mark: Expr = MARK_IMAGE;
  /** Draw the enabled network modes unless line focus is active. */
  const drawn = (kind: 'tram' | 'bus'): boolean => isolatedRouteId === null && kinds.includes(kind);
  const network = (id: string, kind: 'tram' | 'bus', color: string, width: Expr, opacity: Expr | number = NETWORK_OPACITY): StyleLayerLike => ({
    id,
    type: 'line',
    source: SOURCES.network,
    filter: ['==', ['get', 'kind'], kind],
    layout: { ...round, ...visible(drawn(kind)) },
    // The step back behind a selected line eases (LIT_FADE_MS) rather than cuts.
    paint: { 'line-color': color, 'line-width': width, 'line-opacity': dimmed ? NETWORK_OPACITY_DIMMED : opacity, 'line-opacity-transition': LIT_FADE },
  });
  /** Which platforms the ordinary ring field is about. Under line focus it is
   *  the focused line's own stops: with every other line hidden, every other
   *  line's rings are hundreds of grey circles with nothing under them to read
   *  them against (F6 review, round-f-city-desktop-focus-on). The selection
   *  layer (stops-route) still lights the route's platforms over these, and the
   *  screen's own stop draws from its own source whatever this says. The ranked
   *  names follow the rings, because a name over a platform with neither ring
   *  nor line under it is the same clutter by another means. Focus off, every
   *  stop the modes admit, exactly as before. The focused line's stops are
   *  those of its normal route (`lines`), never a depot run's. */
  const stopRoutes = isolatedRouteId === null ? null : [isolatedRouteId];
  const stopsBy = isolatedRouteId === null ? 'routes' : 'lines';
  const inFrame: Expr = ['in', ['get', 'id'], ['literal', [...(options.frameStopIds ?? [])]]];
  const stops: Expr = options.frameStopIds !== undefined
      // The desk's presented frame (DESK_FRAME_UNTIL_ZOOM): the frame's stops below it, every stop from it.
      ? ['step', ['zoom'], ['all', routeStopsFilter(modes, stopRoutes, stopsBy), inFrame], DESK_FRAME_UNTIL_ZOOM, routeStopsFilter(modes, stopRoutes, stopsBy)]
      : routeStopsFilter(modes, stopRoutes, stopsBy);
  const labelInk = { 'text-color': p.label, 'text-halo-color': p.halo };
  const circle = (id: string, source: string, paint: Record<string, unknown>, extra: Partial<StyleLayerLike> = {}): StyleLayerLike => ({ id, type: 'circle', source, paint, ...extra });
  const lit = (kind: PlaceKind): boolean => options.emphasis == null || options.emphasis.includes(kind);
  const stopLabelLayout: Record<string, unknown> = {
    'text-field': ['get', 'name'],
    'text-font': [MAP_FONTS.medium],
    'text-size': zoomInterpolate(STOP_LABEL_ZOOM, 11 * s, 16, 13 * s),
    ...nameAnchor(0.7),
    'text-max-width': 9,
    'text-padding': 3,
    'symbol-sort-key': ['-', 100, ['get', 'rank']],
  };
  const stopLabelPaint = { ...labelInk, 'text-halo-width': 1.4 };
  /** One city point: its mark, its own name under it, and the honesty rule in
   *  its filter. The name is `text-optional`: the mark is the claim, the name
   *  is the convenience, and a crowded viewport drops the second, never the
   *  first. */
  const placeMark = (spec: PlaceMarkSpec): StyleLayerLike => ({
    id: spec.id,
    type: 'symbol',
    source: SOURCES.places,
    minzoom: PLACE_ZOOM,
    filter: PLACE_FILTERS[spec.id]!,
    layout: {
      ...visible(lit(spec.kind)),
      'icon-image': spec.image,
      'icon-size': s,
      'icon-rotation-alignment': 'viewport',
      ...(spec.rotate ? { 'icon-rotate': spec.rotate } : {}),
      'text-field': ['get', 'title'],
      'text-font': [MAP_FONTS.medium],
      'text-size': PLACE_LABEL_PX * s,
      ...nameAnchor(0.9),
      'text-max-width': 10,
      'text-optional': true,
      'symbol-sort-key': spec.sort,
    },
    paint: {
      'icon-color': spec.color,
      'icon-halo-color': p.halo,
      'icon-halo-width': 1,
      'text-color': spec.color,
      'text-halo-color': p.halo,
      'text-halo-width': 1.6,
    },
  });
  return [
    {
      id: LAYERS.outline,
      type: 'line',
      source: SOURCES.outline,
      layout: round,
      paint: { 'line-color': p.other, 'line-width': OUTLINE_WIDTH_PX * s, 'line-dasharray': [...OUTLINE_DASH], 'line-opacity': 0.8 },
    },
    network(LAYERS.networkBus, 'bus', p.routeBus, zoomInterpolate(10, 0.45, 13, 0.85, 16, 1.9)),
    network(LAYERS.networkTram, 'tram', p.rail, zoomInterpolate(10, 0.6, 13, 1.1, 16, 2.4)),
    // The lit line and its casing carry an opacity the map can ease: city-map.ts fades a newly lit line in
    // (fadeInLit) by setting it to 0 and back to 1 under LIT_FADE, since a filter change itself cannot ease.
    { id: LAYERS.networkSelectedCasing, type: 'line', source: SOURCES.network, filter: litLine, layout: round, paint: { 'line-color': p.selectionHalo, 'line-width': zoomInterpolate(10, 5, 16, 11), 'line-opacity': 1, 'line-opacity-transition': LIT_FADE } },
    { id: LAYERS.networkSelected, type: 'line', source: SOURCES.network, filter: litLine, layout: round, paint: { 'line-color': litColour, 'line-width': zoomInterpolate(10, 2.5, 16, 6.5), 'line-opacity': 1, 'line-opacity-transition': LIT_FADE } },
    { id: LAYERS.closuresCasing, type: 'line', source: SOURCES.closures, layout: { ...round, ...closures }, paint: { 'line-color': p.closureCasing, 'line-width': closureWidth(selectedClosure, 7) } },
    { id: LAYERS.closures, type: 'line', source: SOURCES.closures, layout: { ...round, ...closures }, paint: { 'line-color': p.closure, 'line-width': closureWidth(selectedClosure, 4) } },
    // A point with no `place` is the plain circle this map has always drawn:
    // the dashboard's quake map and its work points keep it.
    circle(LAYERS.places, SOURCES.places, { 'circle-radius': 6 * s, 'circle-color': p.place, 'circle-stroke-color': p.halo, 'circle-stroke-width': 1.5 }, { filter: ['!', ['has', 'place']] }),
    // The radius is the magnitude and nothing else. A quake the source gave no
    // magnitude draws no circle at all -- its label alone names its region,
    // because a circle with no magnitude would be the claim "M 0".
    circle(
      LAYERS.placeQuakes,
      SOURCES.places,
      {
        'circle-radius': ['*', s, ['+', QUAKE_BASE_RADIUS_PX, ['*', QUAKE_RADIUS_PER_MAG_PX, ['get', 'mag']]]],
        'circle-color': p.place,
        'circle-opacity': 0.25,
        'circle-stroke-color': p.place,
        'circle-stroke-width': 2,
      },
      { filter: PLACE_FILTERS[LAYERS.placeQuakes]!, layout: visible(lit('quake')) },
    ),
    circle(LAYERS.stopsRoute, SOURCES.stops, { 'circle-radius': zoomInterpolate(11, 2 * s, 14, 3.5 * s, 16, 5.5 * s), 'circle-color': p.selection, 'circle-stroke-color': p.selectionHalo, 'circle-stroke-width': 1.5, 'circle-opacity': 1, 'circle-opacity-transition': LIT_FADE, 'circle-stroke-opacity': 1, 'circle-stroke-opacity-transition': LIT_FADE }, { minzoom: 11, filter: filters[LAYERS.stopsRoute] }),
    // On the public screen the stops of the screen's own routes are filled
    // dots in the figure colour: beads on the rails, not rings competing with
    // the screen's stop. With stopRadius they grow with the camera instead of
    // holding one size: 1.5 px at the whole-city window's own floor, 5 at
    // street level, with a one-pixel stroke of the same ink under them, which
    // is what keeps a three-pixel bead legible over the street grid. These
    // are drawn pixels, NOT multiplied by the surface's symbol scale as the
    // marks are: a stop is the one thing on this map a person reads by where
    // it is and not by what it says, and at the screen's scale 2 the street
    // end came out heavier than the plates standing on it. Elsewhere the
    // hollow ring as always.
    circle(
      LAYERS.stops,
      SOURCES.stops,
      {
        'circle-radius': zoomInterpolate(STOP_ZOOM, 1.5 * s, 14, 2.6 * s, 16, 4.5 * s),
        'circle-color': p.stopFill,
        'circle-stroke-color': p.stopStroke,
        'circle-stroke-width': zoomInterpolate(STOP_ZOOM, 0.8, 16, 1.6),
        'circle-opacity': zoomInterpolate(STOP_ZOOM, 0.5, 14, 1),
        'circle-stroke-opacity': zoomInterpolate(STOP_ZOOM, 0.5, 14, 1),
      },
      { minzoom: stopZoom, filter: stops },
    ),
    circle(LAYERS.stopsSelected, SOURCES.stops, { 'circle-radius': zoomInterpolate(11, 6 * s, 16, 11 * s), 'circle-color': p.selection, 'circle-opacity': 0, 'circle-stroke-color': p.selection, 'circle-stroke-width': 3 }, { filter: filters[LAYERS.stopsSelected] }),
    circle(LAYERS.screenStop, SOURCES.screenStop, { 'circle-radius': 7 * s, 'circle-color': p.hereFill, 'circle-stroke-color': p.screenStop, 'circle-stroke-width': 2 }),
    // The bodies: over the rails and the stop rings, under every dot, nose and
    // pill. Flat-ended, because a vehicle ends flat and a round cap would add
    // a width to the length; the pill inks, so a body is its pill's colour
    // laid on the street; the mode filter, so the toggles hide bodies with
    // their pills. The selected vehicle's body is in here too -- the ring
    // marks it, and it needs no layer of its own.
    {
      id: LAYERS.vehicleBodies,
      type: 'line',
      source: SOURCES.bodies,
      minzoom: BODY_ZOOM,
      filter: kindFilter(modes),
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: { 'line-color': kindColor(p, 'fill'), 'line-width': BODY_WIDTH, 'line-opacity': ['*', alpha, BODY_OPACITY] },
    },
    circle(
      LAYERS.vehicleDots,
      SOURCES.vehicles,
      {
        'circle-radius': vehicleDotRadius(s),
        'circle-color': kindColor(p, 'fill'),
        'circle-opacity': alpha,
        'circle-stroke-color': p.halo,
        'circle-stroke-width': 1,
        'circle-stroke-opacity': alpha,
      },
      { filter: kindFilter(modes) },
    ),
    // The names, under every vehicle mark (decision 17), the stop names first (stopLabelBase).
    {
      id: LAYERS.stopLabels,
      type: 'symbol',
      source: SOURCES.stops,
      minzoom: STOP_LABEL_ZOOM,
      filter: stopLabelFilter(stops),
      layout: stopLabelLayout,
      paint: stopLabelPaint,
    },
    placeMark({ id: LAYERS.placeWorks, kind: 'event', image: PLACE_SQUARE_IMAGE, color: p.work, sort: 30 }),
    placeMark({ id: LAYERS.placeEvents, kind: 'event', image: PLACE_SQUARE_IMAGE, color: p.event, sort: 20, rotate: PLACE_EVENT_ROTATE_DEG }),
    placeMark({ id: LAYERS.placeSeat, kind: 'seat', image: PLACE_SQUARE_RING_IMAGE, color: p.other, sort: 40, rotate: PLACE_EVENT_ROTATE_DEG }),
    {
      id: LAYERS.placeQuakeLabels,
      type: 'symbol',
      source: SOURCES.places,
      minzoom: PLACE_ZOOM,
      filter: PLACE_FILTERS[LAYERS.placeQuakeLabels]!,
      layout: {
        ...visible(lit('quake')),
        'text-field': ['get', 'title'],
        'text-font': [MAP_FONTS.medium],
        'text-size': PLACE_LABEL_PX * s,
        ...nameAnchor(0.9),
        'text-max-width': 10,
        'symbol-sort-key': 15,
      },
      paint: { 'text-color': p.place, 'text-halo-color': p.halo, 'text-halo-width': 1.6 },
    },
    {
      id: LAYERS.screenStopLabel,
      type: 'symbol',
      source: SOURCES.screenStop,
      layout: {
        'text-field': ['get', 'name'], 'text-font': [MAP_FONTS.medium], 'text-size': 13 * s, ...nameAnchor(0.9), 'text-max-width': 9,
        'text-allow-overlap': true, 'text-ignore-placement': true,
      },
      paint: { ...labelInk, 'text-halo-width': 1.6 },
    },
    // The nose band's upper edge is the same on every surface: past it the rails say the direction themselves.
    noseLayer(p, LAYERS.vehicleNoses, vehicleFilter(modes, selectedVehicle, true), NOSE_MIN_ZOOM, NOSE_MAX_ZOOM, NOSE_ROTATE, s, alpha),
    // An opposed merge (city-map.ts `twoWay`: two members facing more than its
    // TWO_WAY_MIN_DEG apart, two trams of one line passing at a stop) keeps
    // its one pill and gets the triangle fore and aft along the first member's
    // bearing. From the first pill zoom and with no upper edge: the nose band
    // closes at 16.5 because the rail under a tram says which way it faces,
    // but no rail can say which way a pair going both ways is heading, so the
    // arrows stay for as long as the two marks stay merged.
    noseLayer(p, LAYERS.vehicleTwoWayFore, twoWayFilter, pillZoom, undefined, NOSE_ROTATE, s, alpha),
    noseLayer(p, LAYERS.vehicleTwoWayAft, twoWayFilter, pillZoom, undefined, NOSE_ROTATE_AFT, s, alpha),
    pillLayer(LAYERS.vehicles, vehicleFilter(modes, selectedVehicle), pillZoom, s, p, inks, mark),
    // The selected vehicle's nose keeps the general nose's band (design D):
    // the triangle says the direction only between 14.5 and 16.5, and a
    // selection is no reason to draw one over a city-wide view where nothing
    // else carries one -- or past 16.5, where the rails say it themselves.
    noseLayer(p, LAYERS.vehicleSelectedNose, filters[LAYERS.vehicleSelectedNose], NOSE_MIN_ZOOM, NOSE_MAX_ZOOM, NOSE_ROTATE, s, alpha),
    pillLayer(LAYERS.vehicleSelected, filters[LAYERS.vehicleSelected], 0, s, p, pillInks(p, null), mark),
    {
      id: LAYERS.selectionRing,
      type: 'symbol',
      source: SOURCES.vehicles,
      filter: filters[LAYERS.selectionRing],
      layout: { 'icon-image': RING_IMAGE, 'icon-size': s, 'icon-rotation-alignment': 'viewport', 'icon-allow-overlap': true, 'icon-ignore-placement': true },
      paint: { 'icon-color': p.selection, 'icon-halo-color': p.selectionHalo, 'icon-halo-width': 1 },
    },
  ];
}
