// The derivation behind app/public/data/zet-crossings.json (recovery lane D1):
// physical crossings, their approaches and exits, their names, cut from the
// deployed rail network. scripts/build-crossings.mjs bundles this file with
// esbuild (the repo's TypeScript uses extensionless imports plain `node`
// cannot resolve) so the derivation decodes the network with the engine's own
// decoder and places every arc exactly as the engine will.
//
// MEMBERS. Every junction node (three or more edge ends, junction.ts
// nodeDegrees -- the nodes the learner learned waits at) and every DIAMOND:
// two edges crossing at grade at MIN_DIAMOND_ANGLE_DEG or more
// (MIN_OPPOSITE_DIAMOND_ANGLE_DEG for edges running opposite ways), away from
// any node they share, and not a drawing that swerves across the other track
// and straight back (PARALLEL_M / PARALLEL_PROBE_M). The filters drop the
// places where the feed's shapes are pulled through a platform point and
// cross the other track of their own street (Britanski trg, Koledovčina,
// Šubićeva): no tram waits there.
//
// THE RULE. Two members are linked when
//   - they lie within PROXIMITY_M of each other (the two tracks of one street
//     are 3 to 6 m apart, and a switch on one sits beside a switch on the
//     other whether or not a curve joins them), or
//   - they lie within LINK_M of each other AND the rails join them within
//     RAIL_LINK_M (undirected, along edges): distance AND connectivity, so
//     the switches of one junction, joined by its curves, cluster, while
//     tracks of two different streets that merely pass near each other do
//     not.
// A crossing is a connected component of that relation. Its extent (the
// largest member-to-member distance) must stay within MAX_EXTENT_M: a wider
// component is split by complete linkage (linked groups joined closest first,
// never past MAX_EXTENT_M) unless scripts/crossings-overrides.json
// `extentExceptions` keeps it whole with its reason. Every junction node ends
// up in exactly one crossing; a crossing of one member is still a crossing
// (a lone switch).
//
// Tracks that pass within PASS_NEAR_M of a member without touching it (the
// opposite track at a T-junction whose curves join only one side) touch the
// crossing there too (`near`), so a tram on that track traverses it.
//
// IDENTITY. The id is a hash of the members' coordinates on the network's
// own 1e-5 degree lattice, sorted: node indices renumber on every rebuild,
// coordinates do not. An unchanged network rebuilds identical ids; a crossing
// whose members change gets a new id, and the lineage against the previous
// artefact says which old ids it replaced.
//
// ARMS. The passages of every path (shared/motion/crossings.ts pathPassages)
// give each crossing the edges paths arrive and leave on; arriving edges whose
// tracks come from the same side (the compass from the centroid to the point
// 40 m back along the path) and meet the crossing at the same place are one
// approach, and so for exits.
//
// NAMES. Every arm is sampled 20 to 100 m out along the paths that use it and
// matched to the street index (app/public/data/streets-geo.json,
// OpenStreetMap): the street whose line runs within NAME_LINE_M of a sample
// and the same way as the track there, by majority, is the arm's street. The
// crossing is named after its arms' streets in short form ("Vukovarska /
// Držićeva"); a square the centroid lies on names it alone; a crossing with
// one known street falls back to "street (platform)", with none to the
// nearest tram platform. The index keeps only one stretch of each long street
// (Savska cesta's line lies 650 m from Vukovarska), so
// scripts/crossings-overrides.json names the streets of the crossings it
// cannot (each street checked against the index around the crossing) and the
// short forms the rule cannot derive ("Ulica grada Vukovara" is
// "Vukovarska"). Equal names are told apart by the platform, then by the
// side of the place ("Kvaternikov trg, zapad"), then by number.

import { createHash } from 'node:crypto';
import { decodeStreets } from '../app/src/core/streets';
import {
  COMPASS,
  CROSSINGS_VERSION,
  pathPassages,
  touchIndex,
  TRAVERSAL_GAP_MIN_M,
  TRAVERSAL_GAP_SLACK_M,
  type Compass,
  type CrossingArmWire,
  type CrossingMembers,
  type CrossingsLineage,
  type CrossingsWire,
  type CrossingWire,
  type EdgeAt,
  type PathPassage,
} from '../shared/motion/crossings';
import { dist, toLonLat, toPlane, type XY } from '../shared/motion/geo';
import { nodeDegrees } from '../shared/motion/junction';
import { decodeNetwork, type GraphNetwork } from '../shared/motion/network';
import { at, cumulative, project, projectionsWithin } from '../shared/motion/polyline';

/** Members this close are one crossing whatever the rails say. */
export const PROXIMITY_M = 8;
/** Members this close are one crossing when the rails join them... */
export const LINK_M = 30;
/** ...within this far along the rails. */
export const RAIL_LINK_M = 80;
/** A crossing wider than this is split unless EXTENT_EXCEPTIONS lists it. */
export const MAX_EXTENT_M = 60;
/** A track this close to a member touches the crossing there. */
export const PASS_NEAR_M = 8;
/** Two edges crossing at a shallower angle are digitisation noise, not a
 *  diamond: real at-grade crossings on ZET's network meet at 25 to 90
 *  degrees, while two drawings of near-parallel track wobble across each
 *  other at 5 to 20. */
export const MIN_DIAMOND_ANGLE_DEG = 20;
/** Two edges running OPPOSITE ways that cross at less than this are the two
 *  tracks of one street drawn swapping sides (Ilica at Britanski trg, three
 *  places on Radnička and Koledovčina, the Gračani loop): no tram can wait
 *  for that, so it is no diamond. */
export const MIN_OPPOSITE_DIAMOND_ANGLE_DEG = 30;
/** A crossing whose two edges still run within PARALLEL_M of each other
 *  PARALLEL_PROBE_M before or after it (two of the four probes, along both
 *  edges) is a drawing that swerves across the other track and back -- a
 *  shape pulled through a platform point (Britanski trg, Koledovčina,
 *  Šubićeva) or a switch drawn as a crossing -- not two tracks that cross:
 *  real crossings at 20 degrees or more are 8.5 m or further apart there. */
export const PARALLEL_M = 8;
export const PARALLEL_PROBE_M = 25;
/** A diamond this close to a node both edges share is that node. */
const SHARED_NODE_M = 1;
/** An arm's street is looked for in samples this far out along its paths. */
export const NAME_SAMPLES_M = [20, 35, 50, 65, 80, 100];
/** A street line this close to a sample, running the same way, is the
 *  street the track runs along: 35 m reaches the centreline of a wide avenue
 *  from tracks in its median (Avenija Dubrovnik at Sopot, 26 to 39 m). */
export const NAME_LINE_M = 35;
/** ...within this angle of the track. */
export const NAME_PARALLEL_DEG = 30;
/** A short street's box no wider than this is about its line. */
export const NAME_THIN_BOX_M = 60;
/** A square whose box (grown by this) holds the centroid names the crossing. */
export const SQUARE_MARGIN_M = 15;
/** The platform a crossing is recognised by lies within this. */
export const STOP_NAME_M = 300;
/** A name override applies to the crossing whose centroid lies this close to its point. */
export const NAME_OVERRIDE_M = 30;
/** ...and each street it names must have a box that, grown by this, holds the crossing. */
export const NAME_OVERRIDE_BOX_M = 60;
/** Lineage: an old and a new crossing whose centroids lie this close are one place. */
export const LINEAGE_NEAR_M = 30;

/** The artefact's attribution: the rail graph is ZET's open data, the
 *  street names OpenStreetMap's (the street index is a derived database
 *  under the ODbL, and so is this file's naming). */
export const SOURCES = [
  'Rail network: ZET GTFS (Otvorena dozvola), via app/public/data/zet-network.json',
  'Street names: © OpenStreetMap contributors, ODbL 1.0, via app/public/data/streets-geo.json',
];

export const RULES = {
  proximityM: PROXIMITY_M,
  linkM: LINK_M,
  railLinkM: RAIL_LINK_M,
  maxExtentM: MAX_EXTENT_M,
  passNearM: PASS_NEAR_M,
  minDiamondAngleDeg: MIN_DIAMOND_ANGLE_DEG,
  minOppositeDiamondAngleDeg: MIN_OPPOSITE_DIAMOND_ANGLE_DEG,
  parallelM: PARALLEL_M,
  parallelProbeM: PARALLEL_PROBE_M,
  traversalGapMinM: TRAVERSAL_GAP_MIN_M,
  traversalGapSlackM: TRAVERSAL_GAP_SLACK_M,
} as const;

/** Components wider than MAX_EXTENT_M kept whole, each with its reason:
 *  [lon, lat] of a point within LINK_M of one member, and why. */
export interface ExtentException {
  at: [number, number];
  reason: string;
}

export interface CrossingsOverrides {
  /** Short form of a street-index name: "Ulica grada Vukovara" -> "Vukovarska". */
  streetShort?: Record<string, string>;
  /** The streets of the crossing whose centroid lies within NAME_OVERRIDE_M
   *  of `at`, most important first, where the street index's lines do not
   *  reach them (it keeps one stretch of each long street, so Savska cesta's
   *  line lies 650 m from Vukovarska). Each must be a street of the index whose
   *  box, grown by NAME_OVERRIDE_BOX_M, holds the crossing, or the entry is
   *  ignored and reported; an empty list names the crossing by its platform. */
  names?: { at: [number, number]; streets: string[]; reason?: string }[];
  extentExceptions?: ExtentException[];
}

interface StreetGeoRow {
  name: string;
  settlement?: string;
  lon: number;
  lat: number;
  bbox: [number, number, number, number];
  lengthM: number;
  line?: [number, number][];
}

type Member =
  | { kind: 'node'; node: number; p: XY; key: string }
  | { kind: 'diamond'; a: EdgeAt; b: EdgeAt; p: XY; key: string };

export interface BuildInput {
  network: unknown;
  /** The streets-geo.json wire, or absent: names then fall back to platforms. */
  streets?: unknown;
  previous?: unknown;
  overrides?: CrossingsOverrides;
}

export interface BuildReport {
  junctionNodes: number;
  diamonds: number;
  nearTouches: number;
  crossings: number;
  /** Components split for exceeding MAX_EXTENT_M, by the members' centroid. */
  split: { at: [number, number]; extentM: number; into: number }[];
  /** Crossings left wider than MAX_EXTENT_M by an exception. */
  wide: { id: string; name: string; extentM: number; reason: string }[];
  /** The largest arc between two consecutive touches inside one traversal. */
  maxInnerGapM: number;
  /** Paths whose consecutive traversal cores overlap (must be empty). */
  interleaved: string[];
  /** Hard failures: the artefact must not be written. */
  problems: string[];
  /** Overrides that did not apply, for the review. */
  warnings: string[];
  /** Where each crossing's name came from, by id. */
  nameSource: Record<string, string>;
}

export interface BuildResult {
  wire: CrossingsWire;
  report: BuildReport;
  net: GraphNetwork;
}

const DEG = Math.PI / 180;
const round = (x: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
};
const dm = (s: number): number => Math.round(s * 10);
const unitKey = (p: XY): string => {
  const [lon, lat] = toLonLat(p);
  return `${Math.round(lon * 1e5)},${Math.round(lat * 1e5)}`;
};

function compassOf(from: XY, to: XY): Compass {
  const bearing = Math.atan2(to.x - from.x, to.y - from.y) / DEG;
  return COMPASS[((Math.round(bearing / 45) % 8) + 8) % 8];
}

const FROM_WORD: Record<Compass, string> = {
  N: 'sa sjevera', NE: 's sjeveroistoka', E: 's istoka', SE: 's jugoistoka', S: 's juga', SW: 's jugozapada', W: 'sa zapada', NW: 'sa sjeverozapada',
};
const TO_WORD: Record<Compass, string> = {
  N: 'prema sjeveru', NE: 'prema sjeveroistoku', E: 'prema istoku', SE: 'prema jugoistoku', S: 'prema jugu', SW: 'prema jugozapadu', W: 'prema zapadu', NW: 'prema sjeverozapadu',
};
/** The side of a crossing, for telling two of one name apart: "Dubrava, sjever". */
const SIDE_WORD: Record<Compass, string> = {
  N: 'sjever', NE: 'sjeveroistok', E: 'istok', SE: 'jugoistok', S: 'jug', SW: 'jugozapad', W: 'zapad', NW: 'sjeverozapad',
};

/** Proper crossing of segments a-b and c-d: the point and both fractions, or null. */
function segmentCross(a: XY, b: XY, c: XY, d: XY): { t: number; u: number; p: XY; sin: number } | null {
  const rx = b.x - a.x;
  const ry = b.y - a.y;
  const sx = d.x - c.x;
  const sy = d.y - c.y;
  const den = rx * sy - ry * sx;
  const lr = Math.hypot(rx, ry);
  const ls = Math.hypot(sx, sy);
  if (lr === 0 || ls === 0 || den === 0) return null;
  const t = ((c.x - a.x) * sy - (c.y - a.y) * sx) / den;
  const u = ((c.x - a.x) * ry - (c.y - a.y) * rx) / den;
  if (t <= 0 || t >= 1 || u <= 0 || u >= 1) return null;
  return { t, u, p: { x: a.x + t * rx, y: a.y + t * ry }, sin: Math.abs(den) / (lr * ls) };
}

/** Every at-grade crossing of two edges away from the nodes they share. */
function findDiamonds(net: GraphNetwork): { a: EdgeAt; b: EdgeAt; p: XY }[] {
  const boxes = net.edges.map((e) => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of e.pts) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
    return { minX, minY, maxX, maxY };
  });
  const minSin = Math.sin(MIN_DIAMOND_ANGLE_DEG * DEG);
  const minOppositeSin = Math.sin(MIN_OPPOSITE_DIAMOND_ANGLE_DEG * DEG);
  const out: { a: EdgeAt; b: EdgeAt; p: XY }[] = [];
  for (let i = 0; i < net.edges.length; i++) {
    for (let j = i + 1; j < net.edges.length; j++) {
      const A = boxes[i];
      const B = boxes[j];
      if (A.maxX < B.minX || B.maxX < A.minX || A.maxY < B.minY || B.maxY < A.minY) continue;
      const ei = net.edges[i];
      const ej = net.edges[j];
      const shared = [ei.from, ei.to].filter((n) => n === ej.from || n === ej.to);
      const sharedPts = shared.map((n) => (n === ei.from ? ei.pts[0] : ei.pts[ei.pts.length - 1]));
      for (let a = 0; a + 1 < ei.pts.length; a++) {
        for (let b = 0; b + 1 < ej.pts.length; b++) {
          const x = segmentCross(ei.pts[a], ei.pts[a + 1], ej.pts[b], ej.pts[b + 1]);
          if (!x || x.sin < minSin) continue;
          const da = { x: ei.pts[a + 1].x - ei.pts[a].x, y: ei.pts[a + 1].y - ei.pts[a].y };
          const db = { x: ej.pts[b + 1].x - ej.pts[b].x, y: ej.pts[b + 1].y - ej.pts[b].y };
          if (da.x * db.x + da.y * db.y < 0 && x.sin < minOppositeSin) continue;
          if (sharedPts.some((q) => dist(q, x.p) <= SHARED_NODE_M)) continue;
          const sa = ei.cum[a] + x.t * (ei.cum[a + 1] - ei.cum[a]);
          const sb = ej.cum[b] + x.u * (ej.cum[b + 1] - ej.cum[b]);
          if (alongside(ei, sa, ej) + alongside(ej, sb, ei) >= 2) continue;
          out.push({ a: { edge: i, s: sa }, b: { edge: j, s: sb }, p: x.p });
        }
      }
    }
  }
  return out;
}

/** How many of the two probes PARALLEL_PROBE_M either side of arc `s` on
 *  `e` lie within PARALLEL_M of `other` (a probe off the edge's end counts
 *  as not alongside). */
function alongside(e: GraphNetwork['edges'][number], s: number, other: GraphNetwork['edges'][number]): number {
  let n = 0;
  for (const probe of [s - PARALLEL_PROBE_M, s + PARALLEL_PROBE_M]) {
    if (probe < 0 || probe > e.len) continue;
    if (project(other.pts, other.cum, at(e.pts, e.cum, probe)).d <= PARALLEL_M) n++;
  }
  return n;
}

class UnionFind {
  private parent: number[];
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(x: number): number {
    while (this.parent[x] !== x) {
      this.parent[x] = this.parent[this.parent[x]];
      x = this.parent[x];
    }
    return x;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }
}

/** Rail distance (undirected, along edges) from one member to every node
 *  within `max`, as a node -> metres map. */
function railFrom(net: GraphNetwork, adj: Map<number, { to: number; len: number }[]>, m: Member, max: number): Map<number, number> {
  const distTo = new Map<number, number>();
  const seed = (node: number, d: number): void => {
    if (d <= max && (!distTo.has(node) || d < distTo.get(node)!)) distTo.set(node, d);
  };
  if (m.kind === 'node') seed(m.node, 0);
  else {
    for (const at of [m.a, m.b]) {
      const e = net.edges[at.edge];
      seed(e.from, at.s);
      seed(e.to, e.len - at.s);
    }
  }
  const open = [...distTo.keys()];
  const done = new Set<number>();
  while (open.length > 0) {
    let bi = 0;
    for (let i = 1; i < open.length; i++) if (distTo.get(open[i])! < distTo.get(open[bi])!) bi = i;
    const v = open.splice(bi, 1)[0];
    if (done.has(v)) continue;
    done.add(v);
    const dv = distTo.get(v)!;
    for (const { to, len } of adj.get(v) ?? []) {
      const nd = dv + len;
      if (nd <= max && (!distTo.has(to) || nd < distTo.get(to)!)) {
        distTo.set(to, nd);
        open.push(to);
      }
    }
  }
  return distTo;
}

/** Rail distance between two members, given the first one's node distances. */
function railBetween(net: GraphNetwork, fromA: Map<number, number>, a: Member, b: Member): number {
  let best = Infinity;
  const anchorsB: { node: number; off: number }[] = [];
  if (b.kind === 'node') anchorsB.push({ node: b.node, off: 0 });
  else {
    for (const at of [b.a, b.b]) {
      const e = net.edges[at.edge];
      anchorsB.push({ node: e.from, off: at.s }, { node: e.to, off: e.len - at.s });
    }
  }
  for (const { node, off } of anchorsB) {
    const d = fromA.get(node);
    if (d !== undefined) best = Math.min(best, d + off);
  }
  // Two diamonds (or a diamond and a node) on one edge: straight along it.
  const onEdges = (m: Member): EdgeAt[] => (m.kind === 'diamond' ? [m.a, m.b] : []);
  for (const x of onEdges(a)) for (const y of onEdges(b)) if (x.edge === y.edge) best = Math.min(best, Math.abs(x.s - y.s));
  return best;
}

function extentOf(members: readonly Member[]): number {
  let ext = 0;
  for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) ext = Math.max(ext, dist(members[i].p, members[j].p));
  return ext;
}

/** Complete linkage inside one component: merge the closest pair of groups
 *  whose union stays within maxExtent and that the link relation joins. */
function splitByExtent(idx: number[], members: readonly Member[], linked: (a: number, b: number) => boolean, maxExtent: number): number[][] {
  let groups = idx.map((i) => [i]);
  for (;;) {
    let best: { i: number; j: number; d: number } | null = null;
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        let joined = false;
        let diameter = 0;
        for (const a of groups[i]) {
          for (const b of groups[j]) {
            diameter = Math.max(diameter, dist(members[a].p, members[b].p));
            if (!joined && linked(a, b)) joined = true;
          }
        }
        if (!joined || diameter > maxExtent) continue;
        // Closest first: the smallest resulting diameter, ties by index.
        if (!best || diameter < best.d) best = { i, j, d: diameter };
      }
    }
    if (!best) break;
    groups[best.i] = [...groups[best.i], ...groups[best.j]].sort((a, b) => a - b);
    groups = groups.filter((_, k) => k !== best!.j);
  }
  return groups;
}

// --- names -----------------------------------------------------------------

/** The short form people say: "Savska cesta" -> "Savska", "Draškovićeva
 *  ulica" -> "Draškovićeva"; names the rule cannot shorten come from the
 *  overrides or stay whole. */
export function shortStreet(name: string, table: Record<string, string> = {}): string {
  if (table[name]) return table[name];
  const m = /^(.*\S)\s+(ulica|cesta)$/i.exec(name);
  if (m && /(ska|ška|čka|ova|eva|ina|ička)$/.test(m[1])) return m[1];
  return name;
}

interface PlaneStreet {
  name: string;
  line: XY[] | null;
  cum: number[] | null;
  box: { minX: number; minY: number; maxX: number; maxY: number };
  lengthM: number;
}

function planeStreets(rows: readonly StreetGeoRow[], toXY: (lon: number, lat: number) => XY): PlaneStreet[] {
  return rows.map((r) => {
    const sw = toXY(r.bbox[0], r.bbox[1]);
    const ne = toXY(r.bbox[2], r.bbox[3]);
    const line = r.line && r.line.length >= 2 ? r.line.map(([lon, lat]) => toXY(lon, lat)) : null;
    return { name: r.name, line, cum: line ? cumulative(line) : null, box: { minX: sw.x, minY: sw.y, maxX: ne.x, maxY: ne.y }, lengthM: r.lengthM };
  });
}

/** A sample along an arm: where, and which way the track runs there. */
interface ArmSample {
  p: XY;
  dir: XY;
}

const parallel = (a: XY, b: XY): boolean => Math.abs(a.x * b.x + a.y * b.y) >= Math.cos(NAME_PARALLEL_DEG * DEG);

/** The streets the track runs ALONG at a sample, nearest first: a street
 *  whose line passes within NAME_LINE_M and runs within NAME_PARALLEL_DEG of
 *  the track there (a cross street's line passes as close, but across); or a
 *  short street without a line (not a square) whose box is a thin
 *  north-south or east-west strip around the sample, lying the way the track
 *  runs. */
function streetsAt(streets: readonly PlaneStreet[], sample: ArmSample): { name: string; d: number }[] {
  const { p, dir } = sample;
  const out: { name: string; d: number }[] = [];
  for (const st of streets) {
    const b = st.box;
    if (p.x < b.minX - NAME_LINE_M || p.x > b.maxX + NAME_LINE_M || p.y < b.minY - NAME_LINE_M || p.y > b.maxY + NAME_LINE_M) continue;
    if (st.line && st.cum) {
      const proj = project(st.line, st.cum, p);
      if (proj.d > NAME_LINE_M) continue;
      const a = st.line[proj.idx];
      const z = st.line[Math.min(st.line.length - 1, proj.idx + 1)];
      const len = Math.hypot(z.x - a.x, z.y - a.y);
      if (len > 0 && parallel(dir, { x: (z.x - a.x) / len, y: (z.y - a.y) / len })) out.push({ name: st.name, d: proj.d });
    } else {
      // A square's box is the square, not a line: the tracks cross it.
      if (/^Trg\b/.test(st.name)) continue;
      const w = b.maxX - b.minX;
      const h = b.maxY - b.minY;
      const thin = Math.min(w, h);
      if (thin > NAME_THIN_BOX_M || Math.max(w, h) < 2 * thin) continue;
      const axis = w > h ? { x: 1, y: 0 } : { x: 0, y: 1 };
      if (!parallel(dir, axis)) continue;
      const dx = Math.max(b.minX - p.x, 0, p.x - b.maxX);
      const dy = Math.max(b.minY - p.y, 0, p.y - b.maxY);
      const d = Math.hypot(dx, dy) + thin / 2;
      if (d <= NAME_LINE_M) out.push({ name: st.name, d });
    }
  }
  return out.sort((a, b) => a.d - b.d || (a.name < b.name ? -1 : 1));
}

// --- the build ---------------------------------------------------------------

/** Decodes the network wire with the engine's own decoder and derives. */
export function buildCrossings(input: BuildInput): BuildResult {
  return deriveCrossings(decodeNetwork(input.network), input);
}

/** The derivation over a decoded network (a synthetic one in the tests). */
export function deriveCrossings(net: GraphNetwork, input: Omit<BuildInput, 'network'>): BuildResult {
  const overrides = input.overrides ?? {};
  const shortTable = overrides.streetShort ?? {};
  const problems: string[] = [];
  const warnings: string[] = [];
  const toXY = toPlane;

  // Members: junction nodes and diamonds.
  const degrees = nodeDegrees(net);
  const nodeP = new Map<number, XY>();
  for (const e of net.edges) {
    nodeP.set(e.from, e.pts[0]);
    nodeP.set(e.to, e.pts[e.pts.length - 1]);
  }
  const junctions = [...degrees].filter(([, d]) => d > 2).map(([n]) => n).sort((a, b) => a - b);
  const members: Member[] = junctions.map((node) => ({ kind: 'node', node, p: nodeP.get(node)!, key: `n${unitKey(nodeP.get(node)!)}` }));
  const diamonds = findDiamonds(net);
  for (const d of diamonds) members.push({ kind: 'diamond', a: d.a, b: d.b, p: d.p, key: `d${unitKey(d.p)}` });

  // Links: proximity, or distance AND rail connectivity.
  const adj = new Map<number, { to: number; len: number }[]>();
  for (const e of net.edges) {
    (adj.get(e.from) ?? adj.set(e.from, []).get(e.from)!).push({ to: e.to, len: e.len });
    (adj.get(e.to) ?? adj.set(e.to, []).get(e.to)!).push({ to: e.from, len: e.len });
  }
  const linkSet = new Set<string>();
  const uf = new UnionFind(members.length);
  for (let i = 0; i < members.length; i++) {
    const rail = railFrom(net, adj, members[i], RAIL_LINK_M);
    for (let j = i + 1; j < members.length; j++) {
      const d = dist(members[i].p, members[j].p);
      if (d > LINK_M) continue;
      if (d <= PROXIMITY_M || railBetween(net, rail, members[i], members[j]) <= RAIL_LINK_M) {
        linkSet.add(`${i}|${j}`);
        uf.union(i, j);
      }
    }
  }
  const linked = (a: number, b: number): boolean => linkSet.has(a < b ? `${a}|${b}` : `${b}|${a}`);
  const components = new Map<number, number[]>();
  members.forEach((_, i) => {
    const r = uf.find(i);
    (components.get(r) ?? components.set(r, []).get(r)!).push(i);
  });

  // Extent: split what is too wide, unless an exception keeps it whole.
  const exceptions = overrides.extentExceptions ?? [];
  const split: BuildReport['split'] = [];
  const usedExceptions = new Set<ExtentException>();
  const groups: { idx: number[]; exception: string | null }[] = [];
  for (const idx of components.values()) {
    const ms = idx.map((i) => members[i]);
    const ext = extentOf(ms);
    if (ext <= MAX_EXTENT_M) {
      groups.push({ idx, exception: null });
      continue;
    }
    const exception = exceptions.find((x) => ms.some((m) => dist(m.p, toXY(x.at[0], x.at[1])) <= LINK_M));
    if (exception) {
      usedExceptions.add(exception);
      groups.push({ idx, exception: exception.reason });
      continue;
    }
    const parts = splitByExtent(idx, members, linked, MAX_EXTENT_M);
    const c = centroidOf(ms);
    split.push({ at: lonLat6(c), extentM: round(ext, 1), into: parts.length });
    for (const part of parts) groups.push({ idx: part, exception: null });
  }

  for (const x of exceptions) if (!usedExceptions.has(x)) warnings.push(`extent exception at ${x.at.join(',')} matches no component wider than ${MAX_EXTENT_M} m`);

  // The crossings' members in plane terms, ordered by id below.
  interface Draft {
    members: Member[];
    nodes: number[];
    diamonds: { a: EdgeAt; b: EdgeAt }[];
    near: EdgeAt[];
    centroid: XY;
    extentM: number;
    id: string;
    exception: string | null;
  }
  const drafts: Draft[] = groups.map(({ idx, exception }) => {
    const ms = idx.map((i) => members[i]);
    const keys = ms.map((m) => m.key).sort();
    const id = `x${createHash('sha256').update(keys.join(';')).digest('hex').slice(0, 10)}`;
    return {
      members: ms,
      nodes: ms.flatMap((m) => (m.kind === 'node' ? [m.node] : [])).sort((a, b) => a - b),
      diamonds: ms.flatMap((m) => (m.kind === 'diamond' ? [{ a: m.a, b: m.b }] : [])),
      near: [],
      centroid: centroidOf(ms),
      extentM: extentOf(ms),
      id,
      exception,
    };
  });
  drafts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (let i = 1; i < drafts.length; i++) if (drafts[i].id === drafts[i - 1].id) problems.push(`duplicate crossing id ${drafts[i].id}`);

  // Near touches: tracks passing a member within PASS_NEAR_M.
  const ownTouches = (d: Draft): Map<number, number[]> => {
    const own = new Map<number, number[]>();
    const add = (edge: number, s: number): void => {
      (own.get(edge) ?? own.set(edge, []).get(edge)!).push(s);
    };
    const nodes = new Set(d.nodes);
    net.edges.forEach((e, i) => {
      if (nodes.has(e.from)) add(i, 0);
      if (nodes.has(e.to)) add(i, e.len);
    });
    for (const dm of d.diamonds) {
      add(dm.a.edge, dm.a.s);
      add(dm.b.edge, dm.b.s);
    }
    return own;
  };
  let nearTouches = 0;
  for (const d of drafts) {
    const own = ownTouches(d);
    const found: EdgeAt[] = [];
    for (const m of d.members) {
      for (const hit of net.edgesNear(m.p, PASS_NEAR_M)) {
        const e = net.edges[hit.edge];
        for (const proj of projectionsWithin(e.pts, e.cum, m.p, 0, e.len, PASS_NEAR_M)) {
          const already = [...(own.get(hit.edge) ?? []), ...found.filter((f) => f.edge === hit.edge).map((f) => f.s)];
          if (already.some((s) => Math.abs(s - proj.s) <= 2)) continue;
          found.push({ edge: hit.edge, s: proj.s });
        }
      }
    }
    found.sort((a, b) => a.edge - b.edge || a.s - b.s);
    d.near = found;
    nearTouches += found.length;
  }

  // Every junction node in exactly one crossing.
  const seen = new Map<number, string>();
  for (const d of drafts) {
    for (const n of d.nodes) {
      if (seen.has(n)) problems.push(`junction node ${n} is in ${seen.get(n)} and ${d.id}`);
      seen.set(n, d.id);
    }
  }
  for (const n of junctions) if (!seen.has(n)) problems.push(`junction node ${n} is in no crossing`);

  // Passages of every path: arms, routes, the interleaving check.
  const membersOf: CrossingMembers[] = drafts.map((d) => ({ extentM: round(d.extentM, 1), nodes: d.nodes, diamonds: d.diamonds.map((x) => [x.a, x.b] as const), near: d.near }));
  const touches = touchIndex(net, membersOf);
  const passagesByPath = net.paths.map((_, i) => pathPassages(net, touches, i));
  const interleaved: string[] = [];
  let maxInnerGapM = 0;
  passagesByPath.forEach((list, i) => {
    for (let k = 1; k < list.length; k++) {
      if (list[k].fromS < list[k - 1].toS) interleaved.push(`${net.paths[i].id}: ${drafts[list[k - 1].crossing].id} and ${drafts[list[k].crossing].id}`);
    }
    // Inner gaps: consecutive touches of one passage.
    const path = net.paths[i];
    for (const p of list) {
      const arcs: number[] = [];
      path.edges.forEach((e, k) => {
        for (const t of touches.byEdge.get(e) ?? []) if (t.crossing === p.crossing) arcs.push(path.offsets[k] + t.s);
      });
      arcs.sort((a, b) => a - b);
      const inside = arcs.filter((s) => s >= p.fromS - 1e-6 && s <= p.toS + 1e-6);
      for (let k = 1; k < inside.length; k++) maxInnerGapM = Math.max(maxInnerGapM, inside[k] - inside[k - 1]);
    }
  });
  if (interleaved.length > 0) problems.push(`${interleaved.length} path(s) with interleaved crossing cores`);

  // Streets for names.
  let streets: PlaneStreet[] = [];
  if (input.streets !== undefined && input.streets !== null) {
    const rows = decodeStreets(input.streets) as StreetGeoRow[];
    streets = planeStreets(rows, toXY);
  }
  const tramStops = net.stops.filter((s) => (s.onEdge?.length ?? 0) > 0);

  // Arms per crossing.
  interface ArmDraft {
    kind: 'in' | 'out';
    edges: Map<number, number>;
    /** Outward samples along the paths that use the arm. */
    samples: ArmSample[];
    /** The point 40 m out along the first path seen, for the compass. */
    far: XY;
    /** Where the arm meets the crossing: stop line or clearing point. */
    at: XY;
  }
  const armsIn: Map<number, ArmDraft>[] = drafts.map(() => new Map());
  const armsOut: Map<number, ArmDraft>[] = drafts.map(() => new Map());
  const routesOf: Set<string>[] = drafts.map(() => new Set());
  passagesByPath.forEach((list, pathIdx) => {
    const path = net.paths[pathIdx];
    const short = net.routes.get(path.route)?.short ?? path.route;
    for (const p of list) {
      routesOf[p.crossing].add(short);
      const sampleAt = (s: number): XY => net.toPathPoint(pathIdx, Math.min(path.len, Math.max(0, s)));
      const armSample = (s: number): ArmSample => {
        const a = sampleAt(s - 5);
        const b = sampleAt(s + 5);
        const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        return { p: sampleAt(s), dir: { x: (b.x - a.x) / len, y: (b.y - a.y) / len } };
      };
      if (p.inEdge !== null) {
        const map = armsIn[p.crossing];
        let arm = map.get(p.inEdge);
        if (!arm) {
          arm = { kind: 'in', edges: new Map(), samples: [], far: sampleAt(p.fromS - 40), at: sampleAt(p.fromS) };
          map.set(p.inEdge, arm);
        }
        arm.edges.set(p.inEdge, firstTouchOn(touches, p.inEdge, p.crossing, net.edges[p.inEdge].len, 'first'));
        for (const off of NAME_SAMPLES_M) if (p.fromS - off >= 0) arm.samples.push(armSample(p.fromS - off));
      }
      if (p.outEdge !== null) {
        const map = armsOut[p.crossing];
        let arm = map.get(p.outEdge);
        if (!arm) {
          arm = { kind: 'out', edges: new Map(), samples: [], far: sampleAt(p.toS + 40), at: sampleAt(p.toS) };
          map.set(p.outEdge, arm);
        }
        arm.edges.set(p.outEdge, firstTouchOn(touches, p.outEdge, p.crossing, net.edges[p.outEdge].len, 'last'));
        for (const off of NAME_SAMPLES_M) if (p.toS + off <= path.len) arm.samples.push(armSample(p.toS + off));
      }
    }
  });

  const streetOfSamples = (samples: readonly ArmSample[]): string | null => {
    if (streets.length === 0 || samples.length === 0) return null;
    const votes = new Map<string, number>();
    for (const p of samples) {
      const near = streetsAt(streets, p)[0];
      if (near) votes.set(near.name, (votes.get(near.name) ?? 0) + 1);
    }
    let best: string | null = null;
    let bestVotes = 0;
    for (const [name, v] of [...votes].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (v > bestVotes) {
        best = name;
        bestVotes = v;
      }
    }
    // A street a third of the samples or fewer agree on is a guess.
    return best !== null && bestVotes * 3 > samples.length ? best : null;
  };

  /** Groups one crossing's entering (leaving) edges into arms: one per
   *  side the rails come from (go to), a second track on the same side
   *  being an arm of its own only when it meets the crossing elsewhere. */
  const groupArms = (d: Draft, map: Map<number, ArmDraft>, kind: 'in' | 'out'): CrossingArmWire[] => {
    const entries = [...map.entries()].sort((a, b) => a[0] - b[0]);
    const groupsArm: { compass: Compass; arms: ArmDraft[] }[] = [];
    for (const [, arm] of entries) {
      const compass = compassOf(d.centroid, arm.far);
      const same = groupsArm.find((g) => g.compass === compass && g.arms.some((o) => dist(o.at, arm.at) <= 15 && dist(o.far, arm.far) <= 15));
      if (same) same.arms.push(arm);
      else groupsArm.push({ compass, arms: [arm] });
    }
    groupsArm.sort((a, b) => COMPASS.indexOf(a.compass) - COMPASS.indexOf(b.compass) || a.arms[0].at.x - b.arms[0].at.x || a.arms[0].at.y - b.arms[0].at.y);
    const count = new Map<Compass, number>();
    return groupsArm.map((g) => {
      const n = (count.get(g.compass) ?? 0) + 1;
      count.set(g.compass, n);
      const id = `${d.id}${kind === 'in' ? ':' : '>'}${g.compass}${n > 1 ? `-${n}` : ''}`;
      const street = streetOfSamples(g.arms.flatMap((a) => a.samples));
      const word = kind === 'in' ? FROM_WORD[g.compass] : TO_WORD[g.compass];
      const label = street ? `${shortStreet(street, shortTable)}, ${word}` : word;
      const edges = g.arms
        .flatMap((a) => [...a.edges.entries()])
        .sort((x, y) => x[0] - y[0])
        .map(([edge, s]) => [edge, dm(s)] as [number, number]);
      return { id, compass: g.compass, street, label, edges };
    });
  };

  // Names.
  const squares = streets.filter((st) => /^Trg\b/.test(st.name) && !st.line);
  const nameOverrides = overrides.names ?? [];
  const usedOverrides = new Set<number>();
  const inBox = (st: PlaneStreet, c: XY, margin: number): boolean =>
    c.x >= st.box.minX - margin && c.x <= st.box.maxX + margin && c.y >= st.box.minY - margin && c.y <= st.box.maxY + margin;
  interface Named {
    streets: string[];
    stop: string | null;
    base: string;
    source: 'override' | 'square' | 'streets' | 'street+platform' | 'platform';
  }
  const armsOf = drafts.map((d, i) => ({ approaches: groupArms(d, armsIn[i], 'in'), exits: groupArms(d, armsOut[i], 'out') }));
  const named: Named[] = drafts.map((d, i) => {
    // Streets ranked by how many arms run along them, then by length.
    const arms = [...armsOf[i].approaches, ...armsOf[i].exits];
    const tally = new Map<string, number>();
    for (const a of arms) if (a.street) tally.set(a.street, (tally.get(a.street) ?? 0) + 1);
    const lengthOf = (name: string): number => Math.max(0, ...streets.filter((st) => st.name === name).map((st) => st.lengthM));
    let ranked = [...tally.keys()].sort((a, b) => tally.get(b)! - tally.get(a)! || lengthOf(b) - lengthOf(a) || (a < b ? -1 : 1));
    let stop: string | null = null;
    let stopD = Infinity;
    for (const s of tramStops) {
      const dd = dist(s.p, d.centroid);
      if (dd < stopD || (dd === stopD && stop !== null && s.name < stop)) {
        stopD = dd;
        stop = s.name;
      }
    }
    if (stopD > STOP_NAME_M) stop = null;
    const k = nameOverrides.findIndex((o) => dist(toXY(o.at[0], o.at[1]), d.centroid) <= NAME_OVERRIDE_M);
    let override: string[] | null = null;
    if (k >= 0) {
      usedOverrides.add(k);
      const o = nameOverrides[k];
      const missing = o.streets.filter((name) => !streets.some((st) => st.name === name && inBox(st, d.centroid, NAME_OVERRIDE_BOX_M)));
      if (missing.length > 0) warnings.push(`name override at ${o.at.join(',')} ignored: ${missing.join(', ')} not a street of the index around ${d.id}`);
      else override = o.streets;
    }
    const square = squares.find((st) => inBox(st, d.centroid, SQUARE_MARGIN_M));
    if (override) ranked = override;
    else if (square && !ranked.includes(square.name)) ranked = [square.name, ...ranked];
    const shorts = [...new Set(ranked.map((s) => shortStreet(s, shortTable)))];
    let base: string;
    let source: Named['source'];
    if (override && shorts.length === 0) [base, source] = [stop ?? `Raskrižje ${d.id}`, 'override'];
    else if (override) [base, source] = [shorts.length >= 2 ? shorts.join(' / ') : stop && shorts[0] !== stop ? `${shorts[0]} (${stop})` : shorts[0], 'override'];
    else if (square) [base, source] = [shortStreet(square.name, shortTable), 'square'];
    else if (shorts.length >= 2) [base, source] = [`${shorts[0]} / ${shorts[1]}`, 'streets'];
    else if (shorts.length === 1 && stop && shorts[0] !== stop) [base, source] = [`${shorts[0]} (${stop})`, 'street+platform'];
    else if (shorts.length === 1) [base, source] = [shorts[0], 'streets'];
    else [base, source] = [stop ?? `Raskrižje ${d.id}`, 'platform'];
    return { streets: ranked, stop, base, source };
  });
  nameOverrides.forEach((o, k) => {
    if (!usedOverrides.has(k)) warnings.push(`name override at ${o.at.join(',')} matches no crossing (within ${NAME_OVERRIDE_M} m)`);
  });

  // Unique display names: the platform first, then the side of the place.
  const names = named.map((n) => n.base);
  const groupsOf = (): number[][] => {
    const byName = new Map<string, number[]>();
    names.forEach((nm, i) => (byName.get(nm) ?? byName.set(nm, []).get(nm)!).push(i));
    return [...byName.values()].filter((idx) => idx.length > 1);
  };
  // The platform, where the platforms differ: "Šubićeva (Tržnica Kvatrić)".
  for (const idx of groupsOf()) {
    const stops = new Set(idx.map((i) => named[i].stop));
    if (stops.size < 2) continue;
    for (const i of idx) {
      const stop = named[i].stop;
      if (stop && !names[i].includes(`(${stop})`) && names[i] !== stop) names[i] = `${names[i]} (${stop})`;
    }
  }
  // The side of the place, from the group's middle: "Kvaternikov trg, zapad".
  for (const idx of groupsOf()) {
    const mid = centroidOf(idx.map((i) => ({ p: drafts[i].centroid })));
    for (const i of idx) names[i] = `${names[i]}, ${SIDE_WORD[compassOf(mid, drafts[i].centroid)]}`;
  }
  // Two on one side: numbered outwards from the group's middle, nearest first.
  for (const idx of groupsOf()) {
    const mid = centroidOf(idx.map((i) => ({ p: drafts[i].centroid })));
    const base = names[idx[0]];
    [...idx].sort((a, b) => dist(drafts[a].centroid, mid) - dist(drafts[b].centroid, mid) || (drafts[a].id < drafts[b].id ? -1 : 1))
      .forEach((i, n) => (names[i] = `${base} ${n + 1}`));
  }
  if (new Set(names).size !== names.length) problems.push('display names are not unique');

  const crossings: CrossingWire[] = drafts.map((d, i) => {
    return {
      id: d.id,
      name: names[i],
      streets: named[i].streets,
      stop: named[i].stop,
      routes: [...routesOf[i]].sort((a, b) => a.localeCompare(b, 'hr', { numeric: true })),
      at: lonLat6(d.centroid),
      extentM: round(d.extentM, 1),
      nodes: d.nodes,
      diamonds: d.diamonds.map((x) => [x.a.edge, dm(x.a.s), x.b.edge, dm(x.b.s)] as [number, number, number, number]).sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]),
      near: d.near.map((x) => [x.edge, dm(x.s)] as [number, number]),
      approaches: armsOf[i].approaches,
      exits: armsOf[i].exits,
    };
  });

  const wide: BuildReport['wide'] = drafts
    .map((d, i) => ({ d, i }))
    .filter(({ d }) => d.extentM > MAX_EXTENT_M)
    .map(({ d, i }) => ({ id: d.id, name: names[i], extentM: round(d.extentM, 1), reason: d.exception ?? 'no exception' }));
  for (const w of wide) if (w.reason === 'no exception') problems.push(`${w.id} ${w.name} is ${w.extentM} m across with no exception`);

  const wire: CrossingsWire = {
    version: CROSSINGS_VERSION,
    feedVersion: net.feedVersion,
    graphHash: net.graphHash,
    sources: SOURCES,
    rules: { ...RULES },
    crossings,
    lineage: lineageOf(input.previous, net.graphHash, crossings),
  };

  return {
    wire,
    net,
    report: {
      junctionNodes: junctions.length,
      diamonds: diamonds.length,
      nearTouches,
      crossings: crossings.length,
      split,
      wide,
      maxInnerGapM: round(maxInnerGapM, 1),
      interleaved,
      problems,
      warnings,
      nameSource: Object.fromEntries(drafts.map((d, i) => [d.id, named[i].source])),
    },
  };
}

function centroidOf(ms: readonly { p: XY }[]): XY {
  return { x: ms.reduce((s, m) => s + m.p.x, 0) / ms.length, y: ms.reduce((s, m) => s + m.p.y, 0) / ms.length };
}

function lonLat6(p: XY): [number, number] {
  const [lon, lat] = toLonLat(p);
  return [round(lon, 6), round(lat, 6)];
}

/** The first (an approach's stop line) or last (an exit's clearing point)
 *  touch of a crossing on an edge. */
function firstTouchOn(touches: ReturnType<typeof touchIndex>, edge: number, crossing: number, len: number, which: 'first' | 'last'): number {
  const list = (touches.byEdge.get(edge) ?? []).filter((t) => t.crossing === crossing).map((t) => t.s);
  if (list.length === 0) return which === 'first' ? len : 0;
  return which === 'first' ? Math.min(...list) : Math.max(...list);
}

/** What changed against the previous artefact. An artefact rebuilt over one
 *  cut from the same graph keeps that artefact's lineage, so a rebuild of an
 *  unchanged network writes identical bytes. */
export function lineageOf(previous: unknown, graphHash: string, crossings: readonly CrossingWire[]): CrossingsLineage | null {
  if (typeof previous !== 'object' || previous === null) return null;
  const prev = previous as Partial<CrossingsWire>;
  if (!Array.isArray(prev.crossings) || typeof prev.graphHash !== 'string') return null;
  if (prev.graphHash === graphHash) return prev.lineage ?? null;
  const oldIds = new Set(prev.crossings.map((c) => c.id));
  const newIds = new Set(crossings.map((c) => c.id));
  const kept = [...newIds].filter((id) => oldIds.has(id)).length;
  const oldRest = prev.crossings.filter((c) => !newIds.has(c.id));
  const newRest = crossings.filter((c) => !oldIds.has(c.id));
  const at = (c: { at: [number, number] }): XY => toPlane(c.at[0], c.at[1]);
  // Bipartite groups of old and new crossings at the same place.
  const n = oldRest.length + newRest.length;
  const uf = new UnionFind(n);
  oldRest.forEach((o, i) => newRest.forEach((c, j) => {
    if (dist(at(o), at(c)) <= LINEAGE_NEAR_M) uf.union(i, oldRest.length + j);
  }));
  const groups = new Map<number, { from: string[]; to: string[] }>();
  for (let k = 0; k < n; k++) {
    const r = uf.find(k);
    const g = groups.get(r) ?? groups.set(r, { from: [], to: [] }).get(r)!;
    if (k < oldRest.length) g.from.push(oldRest[k].id);
    else g.to.push(newRest[k - oldRest.length].id);
  }
  const replaced: { from: string[]; to: string[] }[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const g of groups.values()) {
    g.from.sort();
    g.to.sort();
    if (g.from.length > 0 && g.to.length > 0) replaced.push(g);
    else if (g.from.length > 0) removed.push(...g.from);
    else added.push(...g.to);
  }
  replaced.sort((a, b) => (a.from[0] < b.from[0] ? -1 : 1));
  return { fromGraphHash: prev.graphHash, kept, added: added.sort(), removed: removed.sort(), replaced };
}

// --- review ------------------------------------------------------------------

/** The places the geometry reviewer asked for, each found by its platforms' name. */
export const REVIEW_PLACES: { label: string; stops: string[] }[] = [
  { label: 'Trg bana Jelačića', stops: ['Trg bana J. Jelačića'] },
  { label: 'Branimirova tržnica', stops: ['Branim. tržnica'] },
  { label: 'Zagrepčanka / Savska', stops: ['Zagrepčanka'] },
  { label: 'Glavni kolodvor', stops: ['Glavni kolodvor'] },
  { label: 'Draškovićeva', stops: ['Draškovićeva'] },
  { label: 'Savski most', stops: ['Savski most'] },
  { label: 'Črnomerec', stops: ['Črnomerec'] },
  { label: 'Dubrava', stops: ['Dubrava'] },
];
export const REVIEW_RADIUS_M = 300;

const fmt = (x: number): string => x.toFixed(1);

/** The printed review: the build summary, then every crossing within
 *  REVIEW_RADIUS_M of each review place, with members, arms and the paths
 *  that cross it. */
export function reviewText(result: BuildResult): string {
  const { wire, report, net } = result;
  const L: string[] = [];
  const toXY = toPlane;
  L.push(`Kaj ima? crossings review -- feed ${wire.feedVersion}, rail graph ${wire.graphHash}`);
  L.push(`Rules: ${Object.entries(wire.rules).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  L.push(`Members: ${report.junctionNodes} junction nodes, ${report.diamonds} diamonds; ${report.nearTouches} near touches.`);
  L.push(`Crossings: ${report.crossings} (single-member: ${wire.crossings.filter((c) => c.nodes.length + c.diamonds.length === 1).length}).`);
  const exts = wire.crossings.map((c) => c.extentM).sort((a, b) => a - b);
  const q = (f: number): number => exts[Math.min(exts.length - 1, Math.floor(f * exts.length))];
  L.push(`Extent m: median ${fmt(q(0.5))}, p90 ${fmt(q(0.9))}, max ${fmt(exts[exts.length - 1] ?? 0)}; over ${MAX_EXTENT_M} m: ${report.wide.length}.`);
  for (const w of report.wide) L.push(`  WIDE ${w.id} ${w.name}: ${w.extentM} m -- ${w.reason}`);
  for (const s of report.split) L.push(`  SPLIT component at ${s.at.join(',')} (${s.extentM} m) into ${s.into}`);
  L.push(`Largest gap between touches inside one traversal: ${report.maxInnerGapM} m (traversal gap: 2 x extent + ${TRAVERSAL_GAP_SLACK_M} m, at least ${TRAVERSAL_GAP_MIN_M} m).`);
  L.push(`Interleaved cores: ${report.interleaved.length}${report.interleaved.length ? ` -- ${report.interleaved.slice(0, 10).join('; ')}` : ''}`);
  if (wire.lineage) {
    const l = wire.lineage;
    L.push(`Lineage from graph ${l.fromGraphHash}: kept ${l.kept}, replaced ${l.replaced.length}, added ${l.added.length}, removed ${l.removed.length}.`);
    for (const r of l.replaced) L.push(`  ${r.from.join('+')} -> ${r.to.join('+')}`);
    if (l.added.length) L.push(`  added: ${l.added.join(', ')}`);
    if (l.removed.length) L.push(`  removed: ${l.removed.join(', ')}`);
  } else L.push('Lineage: none (no previous artefact from another graph).');
  if (report.problems.length) L.push(`PROBLEMS: ${report.problems.join('; ')}`);
  for (const w of report.warnings) L.push(`WARNING: ${w}`);
  L.push('');

  const touches = touchIndex(net, wire.crossings.map((c) => ({
    extentM: c.extentM,
    nodes: c.nodes,
    diamonds: c.diamonds.map((d) => [{ edge: d[0], s: d[1] / 10 }, { edge: d[2], s: d[3] / 10 }] as const),
    near: c.near.map(([edge, s]) => ({ edge, s: s / 10 })),
  })));
  const passages: { pathIdx: number; p: PathPassage }[][] = wire.crossings.map(() => []);
  net.paths.forEach((_, pathIdx) => {
    for (const p of pathPassages(net, touches, pathIdx)) passages[p.crossing].push({ pathIdx, p });
  });

  const describe = (c: CrossingWire, i: number, from: XY): void => {
    const p = toXY(c.at[0], c.at[1]);
    L.push(`  ${c.id}  "${c.name}"  ${fmt(dist(p, from))} m ${compassOf(from, p)} of the platforms`);
    L.push(`    at ${c.at[1]},${c.at[0]} (lat,lon)  extent ${c.extentM} m  members: ${c.nodes.length} nodes [${c.nodes.join(',')}], ${c.diamonds.length} diamonds; ${c.near.length} near touches`);
    L.push(`    name from ${report.nameSource[c.id] ?? '?'}; streets: ${c.streets.length ? c.streets.join(' | ') : '(none found)'}; platform: ${c.stop ?? '-'}; routes: ${c.routes.join(' ') || '-'}`);
    for (const a of c.approaches) L.push(`    in  ${a.id.padEnd(20)} ${a.label.padEnd(36)} edges ${a.edges.map(([e, s]) => `${e}@${fmt(s / 10)}`).join(' ')}`);
    for (const a of c.exits) L.push(`    out ${a.id.padEnd(20)} ${a.label.padEnd(36)} edges ${a.edges.map(([e, s]) => `${e}@${fmt(s / 10)}`).join(' ')}`);
    const byRoute = new Map<string, { n: number; core: number }>();
    for (const { pathIdx, p: pass } of passages[i]) {
      const r = net.routes.get(net.paths[pathIdx].route)?.short ?? net.paths[pathIdx].route;
      const e = byRoute.get(r) ?? { n: 0, core: 0 };
      e.n++;
      e.core = Math.max(e.core, pass.toS - pass.fromS);
      byRoute.set(r, e);
    }
    const parts = [...byRoute].sort((a, b) => a[0].localeCompare(b[0], 'hr', { numeric: true })).map(([r, e]) => `${r}x${e.n}`);
    const core = Math.max(0, ...[...byRoute.values()].map((e) => e.core));
    L.push(`    passages: ${passages[i].length} over ${byRoute.size} routes (${parts.join(' ')}); longest core ${fmt(core)} m`);
  };

  for (const place of REVIEW_PLACES) {
    const platforms = net.stops.filter((s) => place.stops.includes(s.name) && (s.onEdge?.length ?? 0) > 0);
    L.push(`== ${place.label} (${platforms.length} platforms named ${place.stops.join(', ')})`);
    if (platforms.length === 0) {
      L.push('  no platform found');
      continue;
    }
    const from = centroidOf(platforms);
    const near = wire.crossings
      .map((c, i) => ({ c, i, d: dist(toXY(c.at[0], c.at[1]), from) }))
      .filter((x) => x.d <= REVIEW_RADIUS_M)
      .sort((a, b) => a.d - b.d);
    if (near.length === 0) L.push(`  no crossing within ${REVIEW_RADIUS_M} m`);
    for (const { c, i } of near) describe(c, i, from);
    L.push('');
  }

  L.push('== All crossings');
  for (const c of wire.crossings) {
    L.push(`  ${c.id}  ${c.name.padEnd(40)} ${String(c.nodes.length).padStart(2)}n ${String(c.diamonds.length).padStart(2)}d  ${fmt(c.extentM).padStart(5)} m  ${c.approaches.length} in / ${c.exits.length} out  ${c.at[1]},${c.at[0]}  [${report.nameSource[c.id] ?? '?'}]`);
  }
  return `${L.join('\n')}\n`;
}

/** Stable JSON: one crossing per line, so a rebuild's diff reads per crossing. */
export function serialise(wire: CrossingsWire): string {
  const head = { ...wire, crossings: undefined, lineage: undefined };
  const lines = [
    '{',
    ...Object.entries(head).filter(([, v]) => v !== undefined).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)},`),
    '"crossings":[',
    wire.crossings.map((c) => JSON.stringify(c)).join(',\n'),
    '],',
    `"lineage":${JSON.stringify(wire.lineage)}`,
    '}',
  ];
  return `${lines.join('\n')}\n`;
}
