// The Kaj ima? basemap: the Protomaps v4 vector schema drawn by
// @protomaps/basemaps, served from this origin (MAP_CONFIG owns every URL;
// hosting is worker/routes/maps.ts), in a light and a dark face that share
// one layer list and differ only in colour. The two faces are two Flavors:
// the upstream light/dark flavour with the product's own palette laid over
// it -- paper by day, ultramarine ink by night -- so the map reads as the
// same material as the sheet beside it, not a third-party embed. A theme
// flip is `styleDiff` applied through setPaintProperty on the live map
// (city-map.ts), never a setStyle that would throw away the vehicle, stop
// and route sources sitting on top.
//
// Upstream is never forked. Everything this file adds to @protomaps/basemaps'
// own output is a pure post-transform over the layer list it returns: one
// "house" pass that every surface gets (the POI palette collapsed onto the
// product's two inks, a label halo as strong as the glyph renderer allows,
// buildings, parks and water settled one step off the ground).
//
// Pure: no DOM, no MapLibre import. The library that builds the layers is
// 38 kB and only ever loaded through maplibre-entry.ts's dynamic import, so
// the lightweight graph never carries it; a unit test imports this file
// directly in node.
import { layers as protomapsLayers, namedFlavor, type Flavor } from '@protomaps/basemaps';
import { MAP_CONFIG } from '../core/contracts';
import { PILL_INKS } from '../motion/pills';

export type MapTheme = 'light' | 'dark';

/** The one vector source every basemap layer reads from. */
export const BASEMAP_SOURCE = 'basemap';

/** The three glyph fontstacks the self-hosted glyph endpoint carries
 *  (scripts/map-assets.mjs copies exactly these; MAP_CONFIG.glyphs serves
 *  them). Requested one per path segment, so no comma-joined fallback list
 *  appears anywhere in the style. */
export const MAP_FONTS = Object.freeze({ regular: 'Noto Sans Regular', medium: 'Noto Sans Medium', italic: 'Noto Sans Italic' });

/** The point icons the self-hosted sprite carries (protomaps/basemaps-assets
 *  sprites/v4; scripts/map-assets.mjs copies it). @protomaps/basemaps 5.7.2's
 *  pois layer asks for every POI kind by name and its filter admits a kind the
 *  v4 sprite has no image for (townhall), which MapLibre reports as a missing
 *  image on every frame. The style built here asks only for what the sprite
 *  has; a kind without an image keeps its name label and gets no icon. */
export const SPRITE_V4_ICONS: readonly string[] = Object.freeze([
  'aerodrome', 'animal', 'arrow', 'artwork', 'attraction', 'bar', 'beach', 'beauty', 'bench', 'books', 'building', 'bus_stop', 'cafe',
  'capital', 'clothes', 'convenience', 'drinking_water', 'electronics', 'fast_food', 'ferry_terminal', 'forest', 'garden', 'library',
  'marina', 'museum', 'park', 'peak', 'post_office', 'restaurant', 'school', 'stadium', 'supermarket', 'theatre', 'toilets', 'townspot',
  'train_station', 'university', 'zoo',
]);

/** The pois layer with its icon bound to the sprite: station keeps upstream's train_station alias, anything else names itself only when the sprite has it. */
function boundPoiIcons(layer: StyleLayerLike): StyleLayerLike {
  const icon = ['case', ['==', ['get', 'kind'], 'station'], 'train_station', ['in', ['get', 'kind'], ['literal', SPRITE_V4_ICONS]], ['get', 'kind'], ''];
  return { ...layer, layout: { ...(layer.layout ?? {}), 'icon-image': icon } };
}

/** The tileset stops at 14; streets stay legible overzoomed to 18. */
export const MAP_MAX_ZOOM = 18;
/** Below this the bounded regional archive is a few tiles of nothing. */
export const MAP_MIN_ZOOM = 10;
/** The opening view: Trg bana Jelačića at this zoom fits the inner city on a
 *  phone and most of the tram network on a desk, and sits above
 *  overlays.ts's PILL_ZOOM so the first glance already reads numbered
 *  vehicles (thinned by collision), never a field of anonymous dots. */
export const CITY_ZOOM = 13;
/** Padding around MAP_CONFIG.bounds (degrees) the camera may not leave. */
const BOUNDS_MARGIN_DEG = 0.05;

/** What the camera may pan to: the archive's own bounds plus a hair, so a
 *  drag can never reach a grey nowhere outside the tiles. */
export function maxBounds(): [[number, number], [number, number]] {
  const [w, s, e, n] = MAP_CONFIG.bounds;
  return [[w - BOUNDS_MARGIN_DEG, s - BOUNDS_MARGIN_DEG], [e + BOUNDS_MARGIN_DEG, n + BOUNDS_MARGIN_DEG]];
}

/** 'en' labels prefer `name:en`, anything else `name:hr`; both fall back to
 *  the local `name` inside @protomaps/basemaps' own expression. */
export function labelLanguage(locale: string | undefined): 'hr' | 'en' {
  return locale?.toLowerCase().startsWith('en') ? 'en' : 'hr';
}

/** A root-relative MAP_CONFIG path as the absolute URL MapLibre wants for
 *  tiles, glyphs and sprites. `origin` is the page's when there is one;
 *  tests pass their own. */
export function absoluteMapUrl(path: string, origin?: string): string {
  if (/^https?:\/\//.test(path)) return path;
  const base = origin ?? (typeof location !== 'undefined' ? location.origin : '');
  return base ? `${base}${path}` : path;
}

export function spriteUrl(theme: MapTheme, origin?: string): string {
  return absoluteMapUrl(theme === 'dark' ? MAP_CONFIG.darkSprite : MAP_CONFIG.sprite, origin);
}

/** Upstream paints POI names in six hues, and on this product's paper ground
 *  four of them fail WCAG 4.5:1 outright (measured against #f1f4f7: pink
 *  2.80, blue 3.39, tangerine 3.42, green 4.25). `flavor.pois` is the one
 *  palette group the two override blocks below never reached, so the failure
 *  survived every other colour decision in this file.
 *
 *  It collapses onto the two inks the product already has: full ink for what a person would walk to (nature, transport,
 *  civic, the sights) and muted ink for the commercial groups. Measured: 15.40:1 and 6.85:1 by day,
 *  15.50:1 and 9.23:1 by night. The eight keys are upstream's whole group;
 *  `red` and `turquoise` reach no layer but are set so no future upstream
 *  layer can reintroduce an unmeasured hue. */
const POI_INK_LIGHT = Object.freeze({
  green: '#142334', lapis: '#142334', slategray: '#142334', pink: '#142334',
  blue: '#47586d', tangerine: '#47586d', red: '#47586d', turquoise: '#47586d',
});
const POI_INK_DARK = Object.freeze({
  green: '#f1f4f7', lapis: '#f1f4f7', slategray: '#f1f4f7', pink: '#f1f4f7',
  blue: '#b8c5d5', tangerine: '#b8c5d5', red: '#b8c5d5', turquoise: '#b8c5d5',
});

/** Mineral daylight: neutral buildings and roads, vegetation green and
 *  water blue. Brand saturation belongs to the transit overlay, not the
 *  ground. Labels use the product's ink and canvas halo. MapLibre consumes
 *  sRGB; tests bound these fills' OKLCH chroma and rendered label contrast.
 *  Bridges repeat their surface roads; tunnels recede to the canvas. */
const LIGHT_OVERRIDES: Partial<Flavor> = {
  background: '#f1f4f7',
  earth: '#f1f4f7',
  park_a: '#d7e6dc',
  park_b: '#d1e1d5',
  wood_a: '#c5dace',
  wood_b: '#bfd5c9',
  scrub_a: '#dce8df',
  scrub_b: '#d1e2d7',
  glacier: '#f1f4f7',
  sand: '#ebe6d6',
  beach: '#ece7d7',
  aerodrome: '#e6ecf3',
  runway: '#d7e0eb',
  zoo: '#d7e6dc',
  military: '#e6ecf3',
  hospital: '#f0e6e2',
  industrial: '#e6ecf3',
  school: '#e6ecf3',
  pedestrian: '#e6ecf3',
  pier: '#e6ecf3',
  water: '#bad6ea',
  buildings: '#dde5ee',
  minor_service_casing: '#e0e6ee',
  minor_casing: '#d7e0eb',
  link_casing: '#cdd8e4',
  major_casing_late: '#c1cedd',
  highway_casing_late: '#b8c8dc',
  other: '#f1f4f7',
  minor_service: '#f1f4f7',
  minor_a: '#fbfcfe',
  minor_b: '#fbfcfe',
  link: '#fbfcfe',
  major_casing_early: '#c1cedd',
  major: '#fbfcfe',
  highway_casing_early: '#b8c8dc',
  highway: '#e8eef5',
  railway: '#9caabc',
  boundaries: '#a4b3c5',
  tunnel_other_casing: '#e3e9f0',
  tunnel_minor_casing: '#e3e9f0',
  tunnel_link_casing: '#e3e9f0',
  tunnel_major_casing: '#e3e9f0',
  tunnel_highway_casing: '#e3e9f0',
  tunnel_other: '#f1f4f7',
  tunnel_minor: '#f1f4f7',
  tunnel_link: '#f1f4f7',
  tunnel_major: '#f1f4f7',
  tunnel_highway: '#f1f4f7',
  bridges_other_casing: '#d7e0eb',
  bridges_minor_casing: '#d7e0eb',
  bridges_link_casing: '#cdd8e4',
  bridges_major_casing: '#c1cedd',
  bridges_highway_casing: '#b8c8dc',
  bridges_other: '#f1f4f7',
  bridges_minor: '#fbfcfe',
  bridges_link: '#fbfcfe',
  bridges_major: '#fbfcfe',
  bridges_highway: '#e8eef5',
  roads_label_minor: '#47586d',
  roads_label_minor_halo: '#f1f4f7',
  roads_label_major: '#47586d',
  roads_label_major_halo: '#f1f4f7',
  ocean_label: '#47586d',
  subplace_label: '#47586d',
  subplace_label_halo: '#f1f4f7',
  city_label: '#142334',
  city_label_halo: '#f1f4f7',
  state_label: '#47586d',
  state_label_halo: '#f1f4f7',
  country_label: '#47586d',
  address_label: '#142334',
  address_label_halo: '#f1f4f7',
  pois: POI_INK_LIGHT,
};

/** Charcoal night is separately tuned, not ultramarine or an inversion of
 *  daylight. The same three geographic roles remain legible with restrained
 *  chroma; bright Zagreb blue is reserved for actual tram routes and vehicles. */
const DARK_OVERRIDES: Partial<Flavor> = {
  background: '#111922',
  earth: '#111922',
  park_a: '#1d3534',
  park_b: '#1b3030',
  wood_a: '#214038',
  wood_b: '#1e3933',
  scrub_a: '#20332f',
  scrub_b: '#1b302c',
  glacier: '#111922',
  sand: '#192430',
  beach: '#192430',
  aerodrome: '#192430',
  runway: '#2a3b4b',
  zoo: '#1d3534',
  military: '#192430',
  hospital: '#192430',
  industrial: '#192430',
  school: '#192430',
  pedestrian: '#192430',
  pier: '#192430',
  water: '#0b2538',
  buildings: '#23313f',
  minor_service_casing: '#344457',
  minor_casing: '#344457',
  link_casing: '#344457',
  major_casing_late: '#344457',
  highway_casing_late: '#344457',
  other: '#111922',
  minor_service: '#23313f',
  minor_a: '#23313f',
  minor_b: '#23313f',
  link: '#23313f',
  major_casing_early: '#344457',
  major: '#23313f',
  highway_casing_early: '#344457',
  highway: '#3a4f62',
  railway: '#47586d',
  boundaries: '#55677c',
  tunnel_other_casing: '#172431',
  tunnel_minor_casing: '#172431',
  tunnel_link_casing: '#172431',
  tunnel_major_casing: '#172431',
  tunnel_highway_casing: '#172431',
  tunnel_other: '#111922',
  tunnel_minor: '#111922',
  tunnel_link: '#111922',
  tunnel_major: '#111922',
  tunnel_highway: '#111922',
  bridges_other_casing: '#344457',
  bridges_minor_casing: '#344457',
  bridges_link_casing: '#344457',
  bridges_major_casing: '#344457',
  bridges_highway_casing: '#344457',
  bridges_other: '#111922',
  bridges_minor: '#23313f',
  bridges_link: '#23313f',
  bridges_major: '#23313f',
  bridges_highway: '#3a4f62',
  roads_label_minor: '#b8c5d5',
  roads_label_minor_halo: '#111922',
  roads_label_major: '#b8c5d5',
  roads_label_major_halo: '#111922',
  ocean_label: '#b8c5d5',
  subplace_label: '#b8c5d5',
  subplace_label_halo: '#111922',
  city_label: '#f1f4f7',
  city_label_halo: '#111922',
  state_label: '#b8c5d5',
  state_label_halo: '#111922',
  country_label: '#b8c5d5',
  address_label: '#f1f4f7',
  address_label_halo: '#111922',
  pois: POI_INK_DARK,
};

/** The upstream flavour for `theme` with the product palette and the three self-hosted fontstacks
 *  named, so no layer ever asks the glyph endpoint for a face it does not
 *  carry. */
export function flavorFor(theme: MapTheme): Flavor {
  const base = namedFlavor(theme);
  const house = theme === 'dark' ? DARK_OVERRIDES : LIGHT_OVERRIDES;
  return { ...base, ...house, regular: MAP_FONTS.regular, bold: MAP_FONTS.medium, italic: MAP_FONTS.italic };
}

/** What sits on top of the basemap -- vehicles, the route network, stops,
 *  closures, places, the selection -- in each face. A number on a pill must
 *  read at 4.5:1 against it (test/app/map.test.ts checks every pair). */
export interface OverlayPalette {
  tram: string;
  tramText: string;
  bus: string;
  busText: string;
  other: string;
  otherText: string;
  routeTram: string;
  routeBus: string;
  /** The tram network's own line, well under the marks it carries (owner
   *  ruling, round F "kiosk window"): one neutral grey, day or night, on
   *  every surface (overlays.ts's tramNetwork). `routeTram` stays the tram
   *  plate's blue; `rail` is only the thin line under it. */
  rail: string;
  /** BAJS bike-share: one teal for the station dot and the cycle path, the
   *  same in both faces (city-layers.ts's cityLayers()). */
  bike: string;
  /** The disc under a station's count: a deeper teal than `bike`, so the
   *  paper-white count reads at 6:1 on it in both faces (owner, 30 Sep: the
   *  near-black digit on the lighter teal was unreadable by day and by night).
   *  The path lines and the small empty dots keep `bike`. */
  bikeDisc: string;
  /** The count's ink over `bikeDisc`: the paper white (city-layers.ts's badges layer). */
  bikeText: string;
  /** A station with nothing to give: its "0", or its disc without a number
   *  when the count is not known (city/curated.ts). It recedes behind the
   *  teal, nearer the canvas in both faces; it used to borrow `other`, the
   *  pill ink, which by night is near-white and made the emptied centre at
   *  03:00 a field of white "0" discs (owner, 24 Sep). The transit tones,
   *  swapped: the light face's on the night canvas and the dark face's on the
   *  day canvas (test/app/contrast.test.ts). */
  bikeSpent: string;
  /** The "0" on a spent disc, at 4.5:1 on `bikeSpent`. */
  bikeSpentText: string;
  stopFill: string;
  stopStroke: string;
  label: string;
  halo: string;
  closure: string;
  closureCasing: string;
  place: string;
  /** A dated happening the source itself gave a coordinate: the events role. */
  event: string;
  /** A communal work the register files at a point: the muted-ink role, a
   *  step back from an event because a register entry is not an occasion. */
  work: string;
  selection: string;
  selectionHalo: string;
  screenStop: string;
  /** The own-place marker's disc (overlays.ts screenStop): paper in both faces, ringed in the face's
   *  screenStop blue, so "here" is the one white disc on the map by day and by night and never the colour of a tram pill
   *  standing on it (owner, 5 Oct 2026: the dark face's halo read as a black circle, and a blue disc on a blue pill as a
   *  hollow ring). */
  hereFill: string;
}

/* The mode colours repeat the interface roles value for value: a tram and
 * its route line are the accent role (--tone-accent, #0751bf light, #84b5ff
 * dark); a bus and its route line the transit role (--tone-transit, #34465c
 * light, #b8c9dc dark); a closure the urgency role (#b72d39, #ff9aa5). The
 * tram network's own line is the new rail role, one neutral grey in both
 * faces (#8d99a8 light, #5b6a7c dark), well under the plate it carries; BAJS
 * bike-share is the new bike role, one teal in both faces (#178f7f); a
 * station's count sits on the deeper bikeDisc (#0b6b5e) in paper-white
 * bikeText (#fbfcfe), 6.2:1. The stop fill and every halo take
 * the canvas or its brighter paper-white sibling; the selection and the
 * screen stop pin take the ink and accent roles. One Zagreb blue and one ink
 * across the map, the badges (ui/signage.css) and the mode chips
 * (ui/map.css). MapLibre paints from literals, so these are the token hexes
 * written out; tokens.css stays their single source (R-D2). */
export const OVERLAY_LIGHT: Readonly<OverlayPalette> = Object.freeze({
  ...PILL_INKS.light, // tram/tramText/bus/busText/other/otherText/halo: motion/pills.ts (F1)
  routeTram: '#0751bf',
  routeBus: '#34465c',
  rail: '#8d99a8',
  bike: '#178f7f',
  bikeDisc: '#0b6b5e',
  bikeText: '#fbfcfe',
  bikeSpent: '#b8c9dc', // --palette-dark-transit
  bikeSpentText: '#34465c', // --palette-light-transit
  stopFill: '#f1f4f7',
  stopStroke: '#47586d',
  label: '#142334',
  closure: '#b72d39',
  closureCasing: '#fbfcfe',
  place: '#b8731a',
  event: '#7040a2',
  work: '#47586d',
  selection: '#142334',
  selectionHalo: '#fbfcfe',
  screenStop: '#0751bf',
  hereFill: '#fbfcfe',
});

export const OVERLAY_DARK: Readonly<OverlayPalette> = Object.freeze({
  ...PILL_INKS.dark, // tram/tramText/bus/busText/other/otherText/halo: motion/pills.ts (F1)
  routeTram: '#84b5ff',
  routeBus: '#b8c9dc',
  rail: '#5b6a7c',
  bike: '#178f7f',
  bikeDisc: '#0b6b5e',
  bikeText: '#fbfcfe',
  bikeSpent: '#34465c', // --palette-light-transit
  bikeSpentText: '#b8c5d5', // --palette-dark-text-muted
  stopFill: '#111922',
  stopStroke: '#b8c5d5',
  label: '#f1f4f7',
  closure: '#ff9aa5',
  closureCasing: '#111922',
  place: '#f0c060',
  event: '#c9aff0',
  work: '#b8c5d5',
  selection: '#f1f4f7',
  selectionHalo: '#111922',
  screenStop: '#84b5ff',
  hereFill: '#fbfcfe',
});

export function overlayPalette(theme: MapTheme): Readonly<OverlayPalette> {
  return theme === 'dark' ? OVERLAY_DARK : OVERLAY_LIGHT;
}

/** The credit as the attribution control shows it: the OpenStreetMap words
 *  MAP_CONFIG carries, as the link to the copyright page the ODbL asks for,
 *  and Protomaps as the archive builder. Static markup, never feed text. */
export const MAP_ATTRIBUTION_HTML =
  '<a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer" target="_blank">© OpenStreetMap contributors</a> · <a href="https://protomaps.com" rel="noopener noreferrer" target="_blank">Protomaps</a>';

/** A loose structural view of a style layer: enough for the diff below and
 *  the tests without binding this module to the style-spec types. The
 *  wrapper casts at the MapLibre boundary. */
export interface StyleLayerLike {
  id: string;
  type: string;
  source?: string;
  'source-layer'?: string;
  minzoom?: number;
  maxzoom?: number;
  filter?: unknown;
  layout?: Record<string, unknown>;
  paint?: Record<string, unknown>;
}

export interface BasemapStyle {
  version: 8;
  name: string;
  glyphs: string;
  sprite: string;
  sources: Record<string, Record<string, unknown>>;
  layers: StyleLayerLike[];
}

export interface BasemapStyleOptions {
  /** The page's locale; decides which `name:*` the labels prefer. */
  locale?: string;
  /** Resolves MAP_CONFIG's root-relative paths; defaults to the document's origin. */
  origin?: string;
  /** false drops every `places_*` layer (city, region, country names): a map inset a few centimetres across has no room for "Zagreb" over its streets. Default true; no surface asks for it today. */
  placeLabels?: boolean;

}

/** MapLibre's SDF glyph atlas carries a fixed spread, so a halo wider than an
 *  eighth of the text size clips against the edge of the field. Every halo in
 *  this file is capped through here, never typed in. */
export const HALO_LIMIT_RATIO = 0.125;
export function haloCap(textSizePx: number): number {
  return HALO_LIMIT_RATIO * textSizePx;
}

/** `text-size` at one zoom, for the expression shapes a basemap style uses: a
 *  number, a zoom `interpolate` (linear or exponential), a zoom `step`, and
 *  `case` branches, which reduce to their smallest branch. NaN for anything
 *  else -- which is itself the assertion that a promoted size stays simple
 *  enough to be checked against the floor. */
export function textSizeAt(expr: unknown, zoom: number): number {
  if (typeof expr === 'number') return expr;
  if (!Array.isArray(expr) || expr.length === 0) return Number.NaN;
  const [op, ...rest] = expr as [string, ...unknown[]];
  if (op === 'interpolate') {
    const [interpolation, input, ...flat] = rest;
    if (!Array.isArray(input) || input[0] !== 'zoom' || !Array.isArray(interpolation)) return Number.NaN;
    const stops: [number, unknown][] = [];
    for (let i = 0; i + 1 < flat.length; i += 2) stops.push([flat[i] as number, flat[i + 1]]);
    if (stops.length === 0) return Number.NaN;
    if (zoom <= stops[0]![0]) return textSizeAt(stops[0]![1], zoom);
    const last = stops[stops.length - 1]!;
    if (zoom >= last[0]) return textSizeAt(last[1], zoom);
    let i = 0;
    while (i + 1 < stops.length && stops[i + 1]![0] <= zoom) i += 1;
    const [z0, o0] = stops[i]!;
    const [z1, o1] = stops[i + 1]!;
    const a = textSizeAt(o0, zoom);
    const b = textSizeAt(o1, zoom);
    const base = interpolation[0] === 'exponential' ? (interpolation[1] as number) : 1;
    const t = base === 1 ? (zoom - z0) / (z1 - z0) : (base ** (zoom - z0) - 1) / (base ** (z1 - z0) - 1);
    return a + t * (b - a);
  }
  if (op === 'step') {
    const [input, fallback, ...flat] = rest;
    if (!Array.isArray(input) || input[0] !== 'zoom') return Number.NaN;
    let out = fallback;
    for (let i = 0; i + 1 < flat.length; i += 2) if (zoom >= (flat[i] as number)) out = flat[i + 1];
    return textSizeAt(out, zoom);
  }
  if (op === 'case') {
    // [cond, out, cond, out, ..., fallback]: the outputs are the odd slots plus the last.
    const outs = rest.filter((_, i) => i % 2 === 1);
    if (rest.length % 2 === 1) outs.push(rest[rest.length - 1]);
    let best = Number.POSITIVE_INFINITY;
    for (const out of outs) {
      const n = textSizeAt(out, zoom);
      if (Number.isNaN(n)) return Number.NaN;
      if (n < best) best = n;
    }
    return Number.isFinite(best) ? best : Number.NaN;
  }
  return Number.NaN;
}

/** The smallest size a `text-size` expression ever draws at, over every zoom
 *  the archive covers. Zero is skipped on purpose: upstream writes 0 for "no
 *  label at this zoom or population rank", which is the drop this profile
 *  asks for, not a size. NaN when the expression is not one this file reads. */
export function minTextSize(expr: unknown): number {
  let best = Number.POSITIVE_INFINITY;
  let seen = false;
  for (let zoom = MAP_MIN_ZOOM; zoom <= MAP_MAX_ZOOM; zoom += 0.5) {
    const n = textSizeAt(expr, zoom);
    if (Number.isNaN(n)) return Number.NaN;
    if (n <= 0) continue;
    seen = true;
    if (n < best) best = n;
  }
  return seen ? best : Number.NaN;
}

// --- The house pass: every surface, phone and desk included ----------------

/** The widest label halo the product wants; each layer takes the lesser of
 *  this and haloCap() of the smallest size it ever draws. */
const HOUSE_HALO_PX = 1.5;

function withHalo(layer: StyleLayerLike, want: number): StyleLayerLike {
  const width = layer.paint?.['text-halo-width'];
  if (typeof width !== 'number') return layer;
  const min = minTextSize(layer.layout?.['text-size']);
  if (!Number.isFinite(min)) return layer;
  const capped = Math.min(want, haloCap(min));
  if (capped === width) return layer;
  return { ...layer, paint: { ...layer.paint, 'text-halo-width': capped } };
}

/** What every surface gets over upstream's own output: the pois icons bound
 *  to the sprite this origin actually serves, buildings at full opacity (at
 *  0.5 over near-identical paper a building is a 1.05:1 whisper, and the
 *  letters above it have nothing to sit on), and every label halo taken to
 *  the widest the glyph renderer allows. */
function houseLayer(layer: StyleLayerLike): StyleLayerLike {
  if (layer.id === 'buildings') return { ...layer, paint: { ...(layer.paint ?? {}), 'fill-opacity': 1 } };
  return withHalo(layer.id === 'pois' ? boundPoiIcons(layer) : layer, HOUSE_HALO_PX);
}

/** The basemap layers alone for `theme`: what a live map diffs on a theme
 *  or locale change. */
export function basemapLayers(theme: MapTheme, options: BasemapStyleOptions = {}): StyleLayerLike[] {
  const flavor = flavorFor(theme);
  const upstream = protomapsLayers(BASEMAP_SOURCE, flavor, { lang: labelLanguage(options.locale) }) as unknown as StyleLayerLike[];
  const out: StyleLayerLike[] = [];
  for (const raw of upstream) {
    if (options.placeLabels === false && raw.id.startsWith('places_')) continue;
    out.push(houseLayer(raw));
  }
  return out;
}

/**
 * The whole basemap style for one theme: the one same-origin vector source,
 * the self-hosted glyphs and the face's sprite, and the layer list. Nothing
 * in it reaches a third-party host. The source carries the credit as the
 * linked HTML above, so the attribution control shows it exactly once.
 */
export function basemapStyle(theme: MapTheme, options: BasemapStyleOptions = {}): BasemapStyle {
  const { origin } = options;
  return {
    version: 8,
    name: `Kaj ima? ${theme}`,
    glyphs: absoluteMapUrl(MAP_CONFIG.glyphs, origin),
    sprite: spriteUrl(theme, origin),
    sources: {
      [BASEMAP_SOURCE]: {
        type: 'vector',
        tiles: [absoluteMapUrl(MAP_CONFIG.tiles, origin)],
        minzoom: MAP_CONFIG.minzoom,
        maxzoom: MAP_CONFIG.maxzoom,
        bounds: [...MAP_CONFIG.bounds],
        attribution: MAP_ATTRIBUTION_HTML,
      },
    },
    layers: basemapLayers(theme, options),
  };
}

/** One property change a live map applies to move from one face to another;
 *  a 'zoom' op carries the layer's [minzoom, maxzoom]. */
export interface StyleOp {
  id: string;
  kind: 'paint' | 'layout' | 'filter' | 'zoom';
  key: string;
  value: unknown;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** What an absent minzoom / maxzoom means, in the style spec's own numbers:
 *  the range a `zoom` op hands setLayerZoomRange when a layer has no limit. */
const ZOOM_RANGE_MIN = 0;
const ZOOM_RANGE_MAX = 24;
function zoomRange(layer: StyleLayerLike): [number, number] {
  return [layer.minzoom ?? ZOOM_RANGE_MIN, layer.maxzoom ?? ZOOM_RANGE_MAX];
}

/**
 * Every paint, layout, filter and zoom-range difference between two layer
 * lists that share their ids, as the operations a live map applies through
 * setPaintProperty / setLayoutProperty / setFilter / setLayerZoomRange.
 * Layers only one side has are ignored: the two faces of this basemap share
 * one layer list by construction, and the overlays are not part of either.
 * A theme flip never moves a zoom range; the public screen's option set does
 * (the noses and the stop names follow the field's own zoom, overlays.ts).
 */
export function styleDiff(from: readonly StyleLayerLike[], to: readonly StyleLayerLike[]): StyleOp[] {
  const before = new Map(from.map((layer) => [layer.id, layer]));
  const ops: StyleOp[] = [];
  for (const layer of to) {
    const previous = before.get(layer.id);
    if (!previous) continue;
    for (const kind of ['paint', 'layout'] as const) {
      const a = previous[kind] ?? {};
      const b = layer[kind] ?? {};
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (!same(a[key], b[key])) ops.push({ id: layer.id, kind, key, value: b[key] });
      }
    }
    if (!same(previous.filter, layer.filter)) ops.push({ id: layer.id, kind: 'filter', key: 'filter', value: layer.filter });
    if (!same(zoomRange(previous), zoomRange(layer))) ops.push({ id: layer.id, kind: 'zoom', key: 'range', value: zoomRange(layer) });
  }
  return ops;
}
