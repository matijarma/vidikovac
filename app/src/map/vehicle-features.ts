// The vehicle sources the city map pushes, in the MapLibre chunk
// (maplibre-entry.ts): the marks, merged into clusters where their pills
// would overlap on screen (motion/pills.ts), the signature a frame compares
// before it pays for that pass, and the bodies (motion/bodies.ts). Only a
// drawn map ever builds them, so the pill geometry and the clustering stay
// off the lightweight graph (test/app/budget.test.ts); city-map.ts reaches
// them through the loaded module, as it does the layers.
import { depotRunOf } from '../../../shared/city/depot-run';
import { toLonLat } from '../../../shared/motion/geo';
import type { Drawn } from '../motion/integrator';
import { clusterPills, deflectMarks, noseCentrePx, type Cluster, type DeflectableMark, type DiscObstacle, type PillPoint } from '../motion/pills';
import { bearingOf, vehicleLabel, type MapPoint, type VehicleFeature, type VehicleFeatureCollection } from './city-map';
import { discRadiusPx, type BikePresentation } from './city-layers';
import { markAlpha, vehicleKind, type VehicleKind } from './vehicle-mark';

export { bodiesToGeoJson } from '../motion/bodies';

/** The shortest way round the compass between two bearings, 0 to 180 degrees. */
function bearingGap(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}


/** Draw order among the vehicle marks (overlays.ts reads `sort` straight as
 *  the symbol sort key, and with overlap allowed the higher one covers the
 *  lower). A cluster last, because it stands for the marks beneath it. */
const SORT_BUS = 1;
const SORT_TRAM = 2;
const SORT_CLUSTER = 3;

/** How far apart two merged members' bearings must be, the shortest way
 *  round the compass, before their mark says "both ways": two trams of one
 *  line passing each other at a stop are 180° apart, two following each
 *  other round the sharpest bend in the network are well under this. */
const TWO_WAY_MIN_DEG = 120;

/** How `vehiclesToGeoJson` is asked to merge overlapping pills. */
export interface VehicleGeoJsonOptions {
  /** [lon, lat] to CSS px on the live camera (MapLibre's own `map.project`).
   *  Absent, nothing is merged and every vehicle is its own mark, exactly as
   *  before -- clustering is a screen-space question and there is no screen
   *  without a camera. A point the camera cannot place (null) keeps its own
   *  mark too, rather than joining a group it was never measured against. */
  project?: (lonLat: [number, number]) => { x: number; y: number } | null;
  /** The selected or followed vehicle: never absorbed into a cluster, so a
   *  tap never loses the mark it was aimed at (motion/pills.ts). */
  selectedId?: string | null;
  /** The map's symbol scale (CityMapOptions.symbolScale; 2 on the public
   *  screen). motion/pills.ts writes its boxes in the CSS px the pill geometry
   *  itself is stated in, while the layer paints them at `icon-size: scale`:
   *  the projected positions are divided by it so two marks are compared at
   *  the size they are actually drawn. Without this the public screen would
   *  merge only inside half the distance at which its pills really overlap --
   *  and with the collision pass no longer thinning anything, a busy hub would
   *  pile up worse than before. */
  symbolScale?: number;
  /** The line the map is about (F5). A cluster of several routes has no one
   *  route id and carries '' -- which, under a selection, is every route but
   *  the lit one, so a merged mark standing partly *on* the lit line took the
   *  stepped-back ink of the lines it is not. Named here, a cluster with any
   *  member on that line answers with it, and the mark reads as what it
   *  partly is. Absent, the '' of a mixed cluster stands as before. */
  focusedRoute?: string;
  /** The discs with a number on them (discObstacles), in the CSS px of the pill geometry (the projected
   *  positions divided by the symbol scale, as the marks are): a mark steps aside for them, and a bus pill
   *  for a tram plate (round 2 F6, motion/pills.ts deflectMarks). Absent, nothing steps aside. */
  discs?: readonly DiscObstacle[];
  /** CSS px on the live camera back to [lon, lat] (MapLibre's own `map.unproject`), for a mark that stepped
   *  aside. Without it no mark moves. */
  unproject?: (point: { x: number; y: number }) => [number, number];
}

/** The city discs that carry a number, as obstacles for the vehicle marks (round 2 F6): a counted BAJS disc at
 *  its drawn radius, a venue's programme disc at its own (city-layers.ts discRadiusPx); never a far dot, an
 *  empty station's dot or a blank disc, which have no number to keep clear. In the CSS px of the pill geometry
 *  (divided by the symbol scale, as vehiclesToGeoJson divides the marks). */
export function discObstacles(points: readonly MapPoint[], project: (lonLat: [number, number]) => { x: number; y: number } | null, scale: number, bikes?: BikePresentation): DiscObstacle[] {
  const out: DiscObstacle[] = [];
  for (const p of points) {
    if (p.place !== 'city' || !p.props) continue;
    const r = discRadiusPx(p.props, bikes);
    if (r === null || !Number.isFinite(p.lon) || !Number.isFinite(p.lat)) continue;
    const at = project([p.lon, p.lat]);
    if (!at) continue;
    out.push({ x: at.x / scale, y: at.y / scale, r });
  }
  return out;
}

/** A vehicle's mark as `clusterPills` measures it: its pill's centre on screen
 *  and the label written in it, with the feature it came from riding along. */
interface VehiclePillPoint extends PillPoint {
  feature: VehicleFeature;
}

/** One merged mark for a group of overlapping pills: the members' joined label
 *  ("6·11"), their ids, their centroid, and the properties a layer still has
 *  to be able to read -- the mode they all share (the group is built inside
 *  one mode, see below), the one route id they share or none at all, the
 *  members' best alpha, and no single heading, because a merged mark has no
 *  one facing and draws no direction nose. What it does say is whether its
 *  members face opposite ways: its bearing is the first member's that knows
 *  its facing, and `twoWay` is set when two such members are more than
 *  TWO_WAY_MIN_DEG apart -- two trams of one line passing each other read as
 *  one number with an arrow each way (the owner's ruling), while a merge
 *  going one way changes nothing. */
function clusterToFeature(cluster: Cluster<VehiclePillPoint>, focusedRoute?: string): VehicleFeature {
  const members = cluster.members.map((m) => m.feature);
  const kind: VehicleKind = members[0]!.properties.kind;
  const facing = members.filter((f) => f.properties.hasHeading).map((f) => f.properties.bearing);
  const twoWay = facing.some((a, i) => facing.slice(i + 1).some((b) => bearingGap(a, b) > TWO_WAY_MIN_DEG));
  const routes = new Set(members.map((f) => f.properties.routeId));
  const routeId = routes.size === 1 ? [...routes][0]!
    : focusedRoute !== undefined && routes.has(focusedRoute) ? focusedRoute : '';
  const lon = members.reduce((sum, f) => sum + f.geometry.coordinates[0], 0) / members.length;
  const lat = members.reduce((sum, f) => sum + f.geometry.coordinates[1], 0) / members.length;
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [lon, lat] },
    properties: {
      id: cluster.id,
      icon: kind === 'tram' ? 'vehicle-tram' : 'vehicle-bus',
      kind,
      short: cluster.label,
      routeId,
      depot: members.every((f) => f.properties.depot),
      bearing: facing[0] ?? 0,
      hasHeading: false,
      twoWay,
      nose: noseCentrePx(cluster.label, kind, facing[0] ?? 0),
      alpha: Math.max(...members.map((f) => f.properties.alpha)),
      sort: SORT_CLUSTER,
      held: false,
      moved: 0,
      cluster: true,
      ids: members.map((f) => f.properties.id),
      n: members.length,
    },
  };
}

/**
 * The model's output as the vehicle source: one feature per vehicle (the
 * model evicts what has gone quiet, R-F2, so everything it draws is fresh),
 * at the model's own position (R-P2), with its number, its facing when the
 * model knows it (decision 5: the nose is drawn only then; the bearing
 * otherwise follows the track so a tram's mark still lies along its rails)
 * and its confidence as alpha.
 *
 * With a `project` (the live camera's), tram and bus marks whose pills would
 * overlap on screen leave as one cluster feature instead of a pile: the pill
 * layer draws every mark it is given, so the thinning happens here, where the
 * app knows what the marks mean, rather than in MapLibre's collision pass,
 * which only knew that two boxes touched. Trams merge with trams and buses
 * with buses, never across (see below); an untyped mark ('other') is never
 * merged at all -- it has no number to join a label with.
 */
/** How far a drawn mark may stand from the vehicle's own position, in metres on the ground: merged with its
 *  neighbours at their mean, or stepped aside from a disc's number, never further. Before this cap the merge
 *  and the step were measured in screen px alone, and at Karta's opening zoom (12.7, about 8 m a px) a mark
 *  could stand 300 m from its tram: the owner read it as a tram off its track that "repositions" on a zoom
 *  (5 Oct 2026; the probe in review.local/irritation/L1-notes.md). A hundred metres is one stop's frontage
 *  (kiosk/mapview.ts PHARMACY_LABEL_MIN_M), the distance within which two things are "at the same place". */
export const DISPLACE_MAX_M = 100;

/** Metres of ground per screen px at `lonLat` under `project`: the longer of two projected steps of a
 *  thousandth of a degree (111.32 m north, 111.32 m times the latitude's cosine east). Null when the
 *  projection cannot say (a step of no length, as a test's one-axis projection gives): then no ground cap
 *  applies and the marks merge and step as the screen alone says. */
export function metresPerProjectedPx(project: (lonLat: [number, number]) => { x: number; y: number } | null, lonLat: [number, number]): number | null {
  const at = project(lonLat);
  const north = project([lonLat[0], lonLat[1] + 0.001]);
  const east = project([lonLat[0] + 0.001, lonLat[1]]);
  if (!at || !north || !east) return null;
  const northPx = Math.hypot(north.x - at.x, north.y - at.y);
  const eastPx = Math.hypot(east.x - at.x, east.y - at.y);
  const eastM = 111.32 * Math.cos((lonLat[1] * Math.PI) / 180);
  const perPx = Math.max(northPx > 0 ? 111.32 / northPx : 0, eastPx > 0 ? eastM / eastPx : 0);
  return perPx > 0 && Number.isFinite(perPx) ? perPx : null;
}

export function vehiclesToGeoJson(drawn: readonly Drawn[], options: VehicleGeoJsonOptions = {}): VehicleFeatureCollection {
  const features: VehicleFeature[] = [];
  for (const v of drawn) {
    const kind = vehicleKind(v.type);
    const short = vehicleLabel(v);
    const bearing = bearingOf(v.heading ?? v.track);
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: toLonLat(v.p) },
      properties: {
        id: v.id,
        icon: kind === 'tram' ? 'vehicle-tram' : 'vehicle-bus',
        kind,
        short,
        // A pull-in is not its line any more (shared/city/depot-run.ts): never merged into it, dimmed with it.
        routeId: depotRunOf(v.headsign) ?? v.routeId ?? '',
        depot: depotRunOf(v.headsign) !== null,
        bearing,
        hasHeading: v.heading !== null,
        twoWay: false,
        nose: noseCentrePx(short, kind, bearing),
        alpha: markAlpha(v.confidence),
        sort: kind === 'tram' ? SORT_TRAM : SORT_BUS,
        held: v.held === true,
        moved: 0,
        cluster: false,
      },
    });
  }
  const project = options.project;
  if (!project) return { type: 'FeatureCollection', features };
  const scale = options.symbolScale ?? 1;
  const selectedId = options.selectedId ?? null;

  // One group per mode, never across them. Every vehicle layer filters on
  // `kind` (overlays.ts kindFilter), and the mode toggle is a live control: a
  // bus swallowed into a cluster that called itself a tram would disappear
  // from the pills *and* the dots the moment a reader turned trams off. A pill
  // also carries its mode's ink, and a tram-blue capsule labelled with a bus
  // route would be a lie about both.
  const byKind = new Map<VehicleKind, VehiclePillPoint[]>();
  const alone: VehicleFeature[] = [];
  for (const feature of features) {
    const kind = feature.properties.kind;
    const at = kind === 'other' ? null : project(feature.geometry.coordinates);
    if (!at) {
      alone.push(feature);
      continue;
    }
    const point: VehiclePillPoint = { id: feature.properties.id, x: at.x / scale, y: at.y / scale, label: feature.properties.short, feature };
    const mode = byKind.get(kind);
    if (mode) mode.push(point);
    else byKind.set(kind, [point]);
  }
  // The ground cap in the pill geometry's px (the marks are in screen px over the symbol scale): two marks
  // merge only within twice DISPLACE_MAX_M of each other (each member then stands within the cap of the
  // mean), and a mark steps aside by at most the cap.
  const first = features.find((f) => f.properties.kind !== 'other');
  const perScreenPx = first ? metresPerProjectedPx(project, first.geometry.coordinates) : null;
  const metresPerPx = perScreenPx === null ? null : perScreenPx * scale;
  const maxMergePx = metresPerPx === null ? undefined : (2 * DISPLACE_MAX_M) / metresPerPx;
  const maxStepPx = metresPerPx === null ? undefined : DISPLACE_MAX_M / metresPerPx;
  const merged: VehicleFeature[] = [...alone];
  for (const points of byKind.values()) {
    for (const group of clusterPills(points, { selectedId, maxMergePx })) {
      merged.push(group.kind === 'single' ? group.point.feature : clusterToFeature(group, options.focusedRoute));
    }
  }
  // Round 2 F6: the marks step aside for a disc's number and for one another (a bus pill for a tram
  // plate), where the camera can put a moved mark back on the ground. Continuous in the model's
  // positions (motion/pills.ts deflectMarks), so a mark meeting a disc slides off it, never jumps;
  // `moved` says how far, for the census (data-pill-moved).
  const unproject = options.unproject;
  if (!unproject || (!options.discs?.length && merged.length < 2)) return { type: 'FeatureCollection', features: merged };
  const marks: DeflectableMark[] = [];
  const byId = new Map<string, VehicleFeature>();
  for (const feature of merged) {
    if (feature.properties.kind === 'other') continue;
    const at = project(feature.geometry.coordinates);
    if (!at) continue;
    marks.push({ id: feature.properties.id, x: at.x / scale, y: at.y / scale, label: feature.properties.short, kind: feature.properties.kind, bearing: feature.properties.bearing });
    byId.set(feature.properties.id, feature);
  }
  for (const [id, at] of deflectMarks(marks, options.discs ?? [], { maxPx: maxStepPx })) {
    if (!(at.moved > 0)) continue;
    const feature = byId.get(id)!;
    feature.geometry.coordinates = unproject({ x: at.x * scale, y: at.y * scale });
    feature.properties.moved = at.moved;
  }
  return { type: 'FeatureCollection', features: merged };
}

/** The model's output as a frame compares it (city-map.ts draw): the same
 *  coarseness as vehicleSignature (a centimetre, a degree, a hundredth of
 *  alpha, the number), read off the drawn marks themselves so a frame that
 *  pushes nothing builds no feature. Whether the fleet is still moving at
 *  all is what this answers; whether a push is worth making is
 *  visibleStep's question. */
export function stepSignature(drawn: readonly Drawn[], selectedId: string | null): string {
  if (drawn.length === 0) return '';
  return `${selectedId ?? ''}|${drawn
    .map((v) => `${v.id}:${v.p.x.toFixed(2)},${v.p.y.toFixed(2)},${bearingOf(v.heading ?? v.track)},${v.heading !== null ? 1 : 0},${markAlpha(v.confidence).toFixed(2)},${vehicleLabel(v)}`)
    .join('|')}`;
}

/** The step on the screen under which a push changes nothing a person can
 *  see: half a CSS px. A tram at 30 km/h moves 0.7 m per 12 Hz push, a
 *  seventeenth of a pixel at the wall's zoom 13, so the wall pushed and
 *  MapLibre re-tiled and repainted the whole scene twelve times a second for
 *  motion the eye reads as one step every second or two (round 4 kiosk lane,
 *  handoff A2). At street level (zoom 16 and up) every push moves a mark
 *  past this and the 12 Hz glide is what it was. Measured against where each
 *  mark was LAST PUSHED, not against a grid: with fifteen marks gliding at
 *  different phases a grid step was crossed by one of them in almost every
 *  push (the branch wall pushed 8.7 a second with the live fleet where the
 *  base pushed 12), while the fastest mark's own displacement reaches half
 *  a pixel about once a second at the wall's zoom, whatever the count. */
export const VISIBLE_STEP_PX = 0.5;
/** Ground beyond the viewport's edges a mark still counts on (a pill's
 *  width): a mark this close to the edge may be half drawn. */
export const VISIBLE_MARGIN_PX = 80;
/** The bearing step the nose can show: five degrees is under a pixel at the nose's tip. */
export const VISIBLE_BEARING_DEG = 5;
/** The alpha step the eye can tell on a 20 px mark. */
export const VISIBLE_ALPHA = 0.1;

/** The camera a visible reading is taken on: the projection, the viewport's box in CSS px (0 x 0 before layout,
 *  when every mark counts) and the symbol scale. */
export interface VisibleView {
  project?: (lonLat: [number, number]) => { x: number; y: number } | null;
  width: number;
  height: number;
  scale: number;
}

/** One mark as the screen last saw it: its place in CSS px (the plane's metres without a camera), its bearing,
 *  whether its facing is known, its alpha and its number. */
export interface VisibleMark { x: number; y: number; bearing: number; heading: boolean; alpha: number; label: string }
/** The marks inside the viewport (VISIBLE_MARGIN_PX beyond its edges) by vehicle id. */
export type VisibleMarks = Map<string, VisibleMark>;

/** The marks a push would draw inside the view, as visibleStep compares them. Without a projection every mark
 *  counts, at the plane's metres. */
export function visibleMarks(drawn: readonly Drawn[], view: VisibleView): VisibleMarks {
  const out: VisibleMarks = new Map();
  const project = view.project;
  const laidOut = project !== undefined && view.width > 0 && view.height > 0;
  const margin = VISIBLE_MARGIN_PX * view.scale;
  for (const v of drawn) {
    let x = v.p.x;
    let y = v.p.y;
    if (project) {
      const at = project(toLonLat(v.p));
      if (!at) continue;
      if (laidOut && (at.x < -margin || at.y < -margin || at.x > view.width + margin || at.y > view.height + margin)) continue;
      x = at.x;
      y = at.y;
    }
    out.set(v.id, { x, y, bearing: bearingOf(v.heading ?? v.track), heading: v.heading !== null, alpha: markAlpha(v.confidence), label: vehicleLabel(v) });
  }
  return out;
}

/**
 * Whether the picture would differ by a visible step from the last push
 * (`previous`, null before any): a mark entering or leaving the view, a
 * number or a facing changed, a bearing turned VISIBLE_BEARING_DEG, an alpha
 * moved VISIBLE_ALPHA, or a mark displaced VISIBLE_STEP_PX from where it was
 * last pushed (a camera move clears the last push: city-map.ts onCameraMove,
 * so what was out of view is pushed the moment it can be seen). Without a
 * projection (`stepPx` 0) any motion is a step, as before.
 */
export function visibleStep(previous: VisibleMarks | null, next: VisibleMarks, stepPx: number = VISIBLE_STEP_PX): boolean {
  if (previous === null || previous.size !== next.size) return true;
  for (const [id, mark] of next) {
    const was = previous.get(id);
    if (!was) return true;
    if (was.label !== mark.label || was.heading !== mark.heading) return true;
    if (Math.abs(was.x - mark.x) >= stepPx || Math.abs(was.y - mark.y) >= stepPx) return true;
    if (Math.abs(was.alpha - mark.alpha) >= VISIBLE_ALPHA) return true;
    const turn = Math.abs(was.bearing - mark.bearing) % 360;
    if (Math.min(turn, 360 - turn) >= VISIBLE_BEARING_DEG) return true;
  }
  return false;
}

/** Coarse enough that convergence noise never keeps the loop awake, fine
 *  enough (a centimetre, a degree, a hundredth of alpha) that real motion
 *  always registers -- the same discipline as the schematic's signature.
 *
 *  It is taken over the *unclustered* marks, and `selectedId` is the second
 *  half of the question: the merged collection a frame would push is a pure
 *  function of these features, the camera (a move clears the signature in
 *  onCameraMove), the map's fixed symbol scale and the one vehicle the
 *  clustering must leave standing. So a frame can decide whether to push
 *  without running the clustering pass first. An empty fleet keeps its empty
 *  signature, selected vehicle or not: there is nothing to push either way. */
export function vehicleSignature(fc: VehicleFeatureCollection, selectedId: string | null): string {
  if (fc.features.length === 0) return '';
  return `${selectedId ?? ''}|${fc.features
    .map((f) => `${f.properties.id}:${f.geometry.coordinates[0].toFixed(7)},${f.geometry.coordinates[1].toFixed(7)},${f.properties.bearing},${f.properties.hasHeading ? 1 : 0},${f.properties.alpha.toFixed(2)},${f.properties.short}`)
    .join('|')}`;
}
