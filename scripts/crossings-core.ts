// The derivation behind app/public/data/zet-crossings.json (recovery lane D1):
// physical crossings, their approaches and exits, their names, cut from the
// deployed rail network. scripts/build-crossings.mjs bundles this file with
// esbuild (the repo's TypeScript uses extensionless imports plain `node`
// cannot resolve) so the derivation decodes the network with the engine's own
// decoder and places every arc exactly as the engine will.
//
// MEMBERS. Every junction node (three or more edge ends once DUPLICATE edges
// are counted once: two edges between the same nodes whose drawings never
// part, or a hairpin pulled through a platform point beside a short straight
// run, are one track drawn twice -- feed 000396 has 20 such pairs and 35
// nodes that were "switches" only because of them, among them the platforms
// of Glavni kolodvor and Draškovićeva) and every DIAMOND: two edges crossing
// at grade at MIN_DIAMOND_ANGLE_DEG or more (MIN_OPPOSITE_DIAMOND_ANGLE_DEG
// for edges running opposite ways), away from any node they share, and not a
// drawing that swerves across the other track and straight back
// (PARALLEL_M / PARALLEL_PROBE_M). The filters drop the places where the
// feed's shapes are pulled through a platform point and cross the other
// track of their own street (Britanski trg, Koledovčina, Šubićeva): no tram
// waits there. A crossing with neither a junction node nor a diamond fails
// the build.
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
// A crossing starts as a connected component of that relation. Then, in order:
//   1. a component wider than MAX_EXTENT_M is split by complete linkage
//      (linked groups joined closest first, never past MAX_EXTENT_M);
//   2. scripts/crossings-overrides.json `merges` joins what it names, with
//      its reason (none is needed on feeds 000396 and 000398);
//   3. the crossings only terminus-loop paths run through, inside the loop,
//      become one crossing per loop (role 'terminus-loop', named
//      "Okretište <terminus>"): where trams lay over between trips;
//   4. APPROACH MERGES: a crossing whose stop line lies within
//      MIN_APPROACH_M of the previous crossing's clearing point on any path
//      is one place with it -- a junction's throat, 30 to 35 m from its core
//      (Savska / Vodnikova / Jukićeva, Savska / Vukovarska on feed 000398)
//      -- up to MAX_MERGED_EXTENT_M across, the reason recorded. Apart, the
//      downstream approach zone would be cut short and a tram queuing for
//      the junction handed to the fragment before it.
// An approach zone under STARVED_ZONE_M that is left after all this fails the
// build. Every junction node ends up in exactly one crossing; a crossing of
// one member is still a crossing (a lone switch).
//
// Tracks that pass within PASS_NEAR_M of a member of a crossing with two
// members or more touch it there too (`near`), so a tram on the opposite
// track of a T-junction traverses it; the other track beside a LONE switch
// does not (on feed 000398 that touch handed the northbound approach of
// Savska / Vukovarska to a merge switch on the southbound track).
//
// IDENTITY. The member hash is a hash of the members' coordinates on the
// network's own 1e-5 degree lattice, sorted: node indices renumber on every
// rebuild, coordinates do not. The id is carried over from the previous
// artefact: by member hash first, then from the one old crossing at the
// place of exactly one new one (Trg bana Jelačića keeps its id though its
// centre moved 0.6 m between 000396 and 000398); splits and merges mint
// member-hash ids, and the lineage says what they replaced.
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
// nearest tram platform. Streets are ordered longest first, so a name keeps
// its order when a rebuild changes which arms see which street. The index
// keeps only one stretch of each long street
// (Savska cesta's line lies 650 m from Vukovarska), so
// scripts/crossings-overrides.json names the streets of the crossings it
// cannot (each street checked against the index around the crossing) and the
// short forms the rule cannot derive ("Ulica grada Vukovara" is
// "Vukovarska"); an entry that no longer matches fails the build. Equal names
// are told apart by the platform, then by the side of the place
// ("Kvaternikov trg, zapad"), then by number. Two arms of a crossing that
// would read alike are told apart by the track ("lijevi kolosijek").

import { createHash } from 'node:crypto';
import { decodeStreets } from '../app/src/core/streets';
import {
  APPROACH_ZONE_M,
  COMPASS,
  CORE_HOLD_M,
  LOOP_PLATFORM_M,
  CROSSINGS_VERSION,
  decodeCrossings,
  LOOP_DIRECTION,
  pathPassages,
  touchIndex,
  traversalsOf,
  TRAVERSAL_GAP_MIN_M,
  TRAVERSAL_GAP_SLACK_M,
  type Compass,
  type CrossingArmWire,
  type CrossingRole,
  type CrossingMembers,
  type CrossingsLineage,
  type CrossingsWire,
  type CrossingWire,
  type EdgeAt,
  type PathPassage,
  type TouchIndex,
} from '../shared/motion/crossings';
import { dist, toLonLat, toPlane, type XY } from '../shared/motion/geo';
import { nodeDegrees } from '../shared/motion/junction';
import { decodeNetwork, type GraphNetwork } from '../shared/motion/network';
export { decodeCrossings } from '../shared/motion/crossings';
export { decodeNetwork } from '../shared/motion/network';
import { at, cumulative, project, projectionsWithin } from '../shared/motion/polyline';

/** Members this close are one crossing whatever the rails say. */
export const PROXIMITY_M = 8;
/** Members this close are one crossing when the rails join them... */
export const LINK_M = 30;
/** ...within this far along the rails. */
export const RAIL_LINK_M = 80;
/** A component wider than this is split; a merge (override or approach rule) may join it again. */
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
/** Lineage: an old crossing is at the place of a new one when its centre
 *  lies within this (plus half its extent, up to LINEAGE_FAR_M) of the new
 *  one's centre or of any of its members. */
export const LINEAGE_NEAR_M = 30;
export const LINEAGE_FAR_M = 60;
/** Two edges with the same endpoints whose drawings never part by more than
 *  this are one track drawn twice (feed 000396 has 18 such pairs): their
 *  ends are no switch. */
export const DUPLICATE_EDGE_M = 0.5;
/** A downstream crossing whose stop line lies closer than this behind the
 *  upstream crossing's clearing point, on some path, would have its approach
 *  zone cut below it: the two are merged when the result stays within
 *  MAX_EXTENT_M. 45 m keeps a tram 45 m short of a stop line (a 32 m tram
 *  queued behind another, or a held one reported from mid-body) inside the
 *  window of the crossing it waits for. */
export const MIN_APPROACH_M = 45;
/** ...and up to this extent such a merge is made without asking, its reason
 *  recorded: a junction's throat 30 to 35 m from its core (Savska /
 *  Vodnikova / Jukićeva, Savska / Vukovarska on feed 000398) makes it 60 to
 *  75 m across. Wider is no throat, and needs a merge override. */
export const MAX_MERGED_EXTENT_M = 80;
/** An approach zone this short anywhere fails the build: the stand would go
 *  to the crossing before (the 000398 Savska / Vukovarska fault, 24.5 m). */
export const STARVED_ZONE_M = 35;
/** Two edges with the same endpoints, one of them a hairpin -- a drawing
 *  pulled through a platform point and back, turning more than 90 degrees
 *  between two vertices -- and the other a straight run no longer than this:
 *  one track, drawn twice (Zagrepčanka, Botanički vrt; feed 000396 edges 191
 *  and 351: 17.2 and 7.7 m between the same two nodes). */
export const SPIKE_EDGE_M = 30;
/** A merge override's point picks the crossing with a member this close. */
export const MERGE_POINT_M = 30;
const OVERRIDES_FILE = 'scripts/crossings-overrides.json';

/** The artefact's attribution: the rail graph is ZET's open data, the
 *  street names OpenStreetMap's (the street index is a derived database
 *  under the ODbL, and so is this file's naming). */
export const SOURCES = [
  'Rail network: ZET GTFS (Otvorena dozvola), via app/public/data/zet-network.json',
  'Street names: © OpenStreetMap contributors, ODbL 1.0, via app/public/data/streets-geo.json',
];

export const RULES = {
  duplicateEdgeM: DUPLICATE_EDGE_M,
  spikeEdgeM: SPIKE_EDGE_M,
  loopPlatformM: LOOP_PLATFORM_M,
  proximityM: PROXIMITY_M,
  linkM: LINK_M,
  railLinkM: RAIL_LINK_M,
  maxExtentM: MAX_EXTENT_M,
  minApproachM: MIN_APPROACH_M,
  maxMergedExtentM: MAX_MERGED_EXTENT_M,
  passNearM: PASS_NEAR_M,
  minDiamondAngleDeg: MIN_DIAMOND_ANGLE_DEG,
  minOppositeDiamondAngleDeg: MIN_OPPOSITE_DIAMOND_ANGLE_DEG,
  parallelM: PARALLEL_M,
  parallelProbeM: PARALLEL_PROBE_M,
  traversalGapMinM: TRAVERSAL_GAP_MIN_M,
  traversalGapSlackM: TRAVERSAL_GAP_SLACK_M,
} as const;

/** An override entry applies to every feed, or only to those it lists: a
 *  feed-scoped entry is checked and applied when that feed is built. */
interface FeedScoped {
  feeds?: string[];
}

export interface CrossingsOverrides {
  /** Short form of a street-index name: "Ulica grada Vukovara" -> "Vukovarska". */
  streetShort?: Record<string, string>;
  /** The streets of the crossing whose centroid lies within NAME_OVERRIDE_M
   *  of `at`, most important first, where the street index's lines do not
   *  reach them (it keeps one stretch of each long street, so Savska cesta's
   *  line lies 650 m from Vukovarska). Each must be a street of the index whose
   *  box, grown by NAME_OVERRIDE_BOX_M, holds the crossing. An entry that
   *  matches no crossing, or names a street that is not there, fails the
   *  build: a stale override must be seen, not skipped. */
  names?: ({ at: [number, number]; streets: string[]; reason: string } & FeedScoped)[];
  /** Places that are one crossing although the rule makes several: every
   *  point picks the crossing with a member within MERGE_POINT_M, and all the
   *  crossings picked become one, wider than MAX_EXTENT_M if need be, with
   *  the reason recorded. A point that picks nothing fails the build. */
  merges?: ({ at: [number, number][]; reason: string } & FeedScoped)[];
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
  /** Nodes with three or more edge ends once duplicate edges are collapsed. */
  junctionNodes: number;
  /** Nodes that looked like junctions only because an edge was drawn twice. */
  phantomNodes: number[];
  duplicateEdges: number;
  diamonds: number;
  nearTouches: number;
  crossings: number;
  /** Components split for exceeding MAX_EXTENT_M, by the members' centroid. */
  split: { at: [number, number]; extentM: number; into: number }[];
  /** Crossings merged because one would starve the other's approach zone. */
  approachMerges: { names: string[]; gapM: number; path: string }[];
  /** Approach zones still shorter than MIN_APPROACH_M (not at a path start). */
  starved: { path: string; crossing: string; zoneM: number }[];
  /** Crossings wider than MAX_EXTENT_M, and why they are one place. */
  wide: { id: string; name: string; extentM: number; reason: string }[];
  /** The largest arc between two consecutive touches inside one traversal. */
  maxInnerGapM: number;
  /** Paths whose consecutive traversal cores overlap (must be empty). */
  interleaved: string[];
  /** Hard failures: the artefact must not be written. */
  problems: string[];
  /** The hand-kept entries (names, merges) that do not fit this feed; each is also a problem. An unattended build leaves them out. */
  staleOverrides: object[];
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

// "sa" before s- and z- (sa sjevera, sa sjeveroistoka, sa zapada), "s" otherwise.
const FROM_WORD: Record<Compass, string> = {
  N: 'sa sjevera', NE: 'sa sjeveroistoka', E: 's istoka', SE: 's jugoistoka', S: 's juga', SW: 's jugozapada', W: 'sa zapada', NW: 'sa sjeverozapada',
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

/** The largest distance from a vertex of `b` to the polyline of `a`. */
function departure(a: GraphNetwork['edges'][number], b: GraphNetwork['edges'][number]): number {
  let worst = 0;
  for (const p of b.pts) worst = Math.max(worst, project(a.pts, a.cum, p).d);
  return worst;
}

/** True when the drawing turns back on itself somewhere: two consecutive
 *  segments more than 90 degrees apart, which no tram track does. */
function hairpin(e: GraphNetwork['edges'][number]): boolean {
  for (let i = 1; i + 1 < e.pts.length; i++) {
    const a = { x: e.pts[i].x - e.pts[i - 1].x, y: e.pts[i].y - e.pts[i - 1].y };
    const b = { x: e.pts[i + 1].x - e.pts[i].x, y: e.pts[i + 1].y - e.pts[i].y };
    if (a.x * b.x + a.y * b.y < 0) return true;
  }
  return false;
}

/** Edges that repeat another edge between the same two nodes: drawings that
 *  never part by more than DUPLICATE_EDGE_M either way, or a hairpin beside a
 *  short straight run (SPIKE_EDGE_M). Each maps to the shortest of its group,
 *  the cleanest drawing; ties by index. Their ends are counted once, so a
 *  track drawn twice makes no switch (feed 000396: 18 pairs, 31 phantom
 *  junction nodes, among them the "crossings" at the Glavni kolodvor and
 *  Draškovićeva platforms). */
export function findDuplicateEdges(net: Pick<GraphNetwork, 'edges'>): Map<number, number> {
  const byEnds = new Map<string, number[]>();
  net.edges.forEach((e, i) => (byEnds.get(`${e.from}>${e.to}`) ?? byEnds.set(`${e.from}>${e.to}`, []).get(`${e.from}>${e.to}`)!).push(i));
  const out = new Map<number, number>();
  for (const group of byEnds.values()) {
    if (group.length < 2) continue;
    const order = [...group].sort((a, b) => net.edges[a].len - net.edges[b].len || a - b);
    for (let k = 0; k < order.length; k++) {
      if (out.has(order[k])) continue;
      for (let m = k + 1; m < order.length; m++) {
        if (out.has(order[m])) continue;
        const a = net.edges[order[k]];
        const b = net.edges[order[m]];
        const same = departure(a, b) <= DUPLICATE_EDGE_M && departure(b, a) <= DUPLICATE_EDGE_M;
        const spike = a.len <= SPIKE_EDGE_M && !hairpin(a) && hairpin(b);
        if (same || spike) out.set(order[m], order[k]);
      }
    }
  }
  return out;
}

/** Edge ends per node, every duplicate edge counted once: junction.ts
 *  nodeDegrees over the graph the rails actually draw. */
export function effectiveDegrees(net: Pick<GraphNetwork, 'edges'>, duplicates: ReadonlyMap<number, number>): Map<number, number> {
  const degrees = new Map<number, number>();
  net.edges.forEach((e, i) => {
    if (duplicates.has(i)) return;
    degrees.set(e.from, (degrees.get(e.from) ?? 0) + 1);
    degrees.set(e.to, (degrees.get(e.to) ?? 0) + 1);
  });
  return degrees;
}

/** Every at-grade crossing of two edges away from the nodes they share,
 *  duplicate edges skipped (their crossings are their originals'). */
function findDiamonds(net: GraphNetwork, duplicates: ReadonlyMap<number, number>): { a: EdgeAt; b: EdgeAt; p: XY }[] {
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
    if (duplicates.has(i)) continue;
    for (let j = i + 1; j < net.edges.length; j++) {
      if (duplicates.has(j)) continue;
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
  const applies = (o: FeedScoped): boolean => !o.feeds || o.feeds.includes(net.feedVersion);
  const problems: string[] = [];
  const staleOverrides = new Set<object>();
  const toXY = toPlane;

  // Members: junction nodes of the graph with duplicate edges collapsed, and diamonds.
  const duplicates = findDuplicateEdges(net);
  const degrees = effectiveDegrees(net, duplicates);
  const rawDegrees = nodeDegrees(net);
  const nodeP = new Map<number, XY>();
  for (const e of net.edges) {
    nodeP.set(e.from, e.pts[0]);
    nodeP.set(e.to, e.pts[e.pts.length - 1]);
  }
  const junctions = [...degrees].filter(([, d]) => d > 2).map(([n]) => n).sort((a, b) => a - b);
  const junctionSet = new Set(junctions);
  const phantomNodes = [...rawDegrees].filter(([n, d]) => d > 2 && !junctionSet.has(n)).map(([n]) => n).sort((a, b) => a - b);
  const members: Member[] = junctions.map((node) => ({ kind: 'node', node, p: nodeP.get(node)!, key: `n${unitKey(nodeP.get(node)!)}` }));
  const diamonds = findDiamonds(net, duplicates);
  for (const d of diamonds) members.push({ kind: 'diamond', a: d.a, b: d.b, p: d.p, key: `d${unitKey(d.p)}` });

  // Links: proximity, or distance AND rail connectivity.
  const adj = new Map<number, { to: number; len: number }[]>();
  net.edges.forEach((e, i) => {
    if (duplicates.has(i)) return;
    (adj.get(e.from) ?? adj.set(e.from, []).get(e.from)!).push({ to: e.to, len: e.len });
    (adj.get(e.to) ?? adj.set(e.to, []).get(e.to)!).push({ to: e.from, len: e.len });
  });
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

  // Extent: what is too wide is split; a merge override may join it again.
  let clusters: Cluster[] = [];
  const split: BuildReport['split'] = [];
  for (const idx of [...components.values()].sort((a, b) => a[0] - b[0])) {
    const ms = idx.map((i) => members[i]);
    const ext = extentOf(ms);
    if (ext <= MAX_EXTENT_M) {
      clusters.push({ idx, reasons: [], role: 'junction', terminus: null });
      continue;
    }
    const parts = splitByExtent(idx, members, linked, MAX_EXTENT_M);
    split.push({ at: lonLat6(centroidOf(ms)), extentM: round(ext, 1), into: parts.length });
    for (const part of parts) clusters.push({ idx: part, reasons: [], role: 'junction', terminus: null });
  }
  const join = (picked: readonly number[], patch: Partial<Cluster> & { reason?: string }): void => {
    const set = new Set(picked);
    const into: Cluster = {
      idx: picked.flatMap((ci) => clusters[ci].idx).sort((a, b) => a - b),
      reasons: [...new Set([...picked.flatMap((ci) => clusters[ci].reasons), ...(patch.reason ? [patch.reason] : [])])],
      role: patch.role ?? 'junction',
      terminus: patch.terminus ?? null,
    };
    clusters = [...clusters.filter((_, ci) => !set.has(ci)), into].sort((a, b) => a.idx[0] - b.idx[0]);
  };

  // Merge overrides: places that are one crossing although the rule splits them.
  for (const m of (overrides.merges ?? []).filter(applies)) {
    const picked = new Set<number>();
    for (const pt of m.at) {
      const q = toXY(pt[0], pt[1]);
      let best = -1;
      let bestD = Infinity;
      clusters.forEach((c, ci) => {
        for (const i of c.idx) {
          const d = dist(members[i].p, q);
          if (d < bestD) [best, bestD] = [ci, d];
        }
      });
      if (bestD > MERGE_POINT_M) problems.push(`merge override point ${pt.join(',')} picks no crossing (nearest member ${round(bestD, 1)} m): update ${OVERRIDES_FILE}`);
      else picked.add(best);
      if (bestD > MERGE_POINT_M) staleOverrides.add(m);
    }
    if (picked.size === 1) {
      problems.push(`merge override "${m.reason.slice(0, 60)}..." joins nothing on feed ${net.feedVersion}: its points all pick one crossing`);
      staleOverrides.add(m);
    }
    if (picked.size > 1) join([...picked], { reason: m.reason });
  }

  // Terminus loops: the crossings only loop paths run through, inside the
  // loop, are one crossing per loop (G-4).
  {
    const mat = materialise(net, clusters, members, duplicates);
    const loops = terminusLoops(net, mat);
    for (const group of loops) join(group.clusters, { role: 'terminus-loop', terminus: group.terminus, reason: `terminus loop ${group.terminus}` });
  }

  // Approach merges: a crossing whose stop line lies within MIN_APPROACH_M of
  // the previous crossing's clearing point on some path is one place with it,
  // as long as the two stay within MAX_EXTENT_M (G-2).
  const approachMerges: BuildReport['approachMerges'] = [];
  for (;;) {
    const mat = materialise(net, clusters, members, duplicates);
    const candidates: { a: number; b: number; gap: number; path: string }[] = [];
    mat.passages.forEach((list, pi) => {
      for (let k = 1; k < list.length; k++) {
        const a = list[k - 1].crossing;
        const b = list[k].crossing;
        if (a === b || clusters[a].role !== 'junction' || clusters[b].role !== 'junction') continue;
        // The zone the decoder will leave: up to the stop line from a metre
        // past the previous crossing's last conflict point (CORE_HOLD_M).
        const gap = list[k].fromS - list[k - 1].toS;
        if (gap - CORE_HOLD_M < MIN_APPROACH_M) candidates.push({ a, b, gap, path: net.paths[pi].id });
      }
    });
    candidates.sort((x, y) => x.gap - y.gap || (x.path < y.path ? -1 : x.path > y.path ? 1 : 0) || x.a - y.a || x.b - y.b);
    const pick = candidates.find((c) => extentOf([...clusters[c.a].idx, ...clusters[c.b].idx].map((i) => members[i])) <= MAX_MERGED_EXTENT_M);
    if (!pick) break;
    const merged = extentOf([...clusters[pick.a].idx, ...clusters[pick.b].idx].map((i) => members[i]));
    approachMerges.push({ names: [pick.a, pick.b].map((ci) => lonLat6(centroidOf(clusters[ci].idx.map((i) => members[i]))).join(',')), gapM: round(pick.gap, 1), path: pick.path });
    join([pick.a, pick.b], { reason: merged > MAX_EXTENT_M ? `one place with the crossing ${round(pick.gap, 1)} m before it on ${pick.path}: apart, its approach zone would be cut below ${MIN_APPROACH_M} m` : undefined });
  }

  const mat = materialise(net, clusters, members, duplicates);
  const { drafts, touches } = mat;
  const passagesByPath = mat.passages;

  // Every junction node in exactly one crossing; every crossing a real conflict.
  const seen = new Map<number, number>();
  drafts.forEach((d, i) => {
    for (const n of d.nodes) {
      if (seen.has(n)) problems.push(`junction node ${n} is in two crossings`);
      seen.set(n, i);
    }
    if (!d.nodes.some((n) => junctionSet.has(n)) && d.diamonds.length === 0) problems.push(`a crossing at ${lonLat6(d.centroid).join(',')} has no switch and no crossing track`);
  });
  for (const n of junctions) if (!seen.has(n)) problems.push(`junction node ${n} is in no crossing`);

  const interleaved: string[] = [];
  let maxInnerGapM = 0;
  passagesByPath.forEach((list, i) => {
    const path = net.paths[i];
    for (let k = 1; k < list.length; k++) {
      if (list[k].fromS < list[k - 1].toS) interleaved.push(`${path.id}: crossings at ${lonLat6(drafts[list[k - 1].crossing].centroid).join(',')} and ${lonLat6(drafts[list[k].crossing].centroid).join(',')}`);
    }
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
  passagesByPath.forEach((list, pi) => {
    for (const t of traversalsOf(list, net.paths[pi].len, () => ({ crossingId: '', approach: null, approachId: null, exit: null, exitId: null }))) {
      if (!(t.exitS > t.entryS)) problems.push(`${net.paths[pi].id}: an empty window at ${lonLat6(drafts[t.crossing].centroid).join(',')}`);
    }
  });

  // Streets for names.
  let streets: PlaneStreet[] = [];
  if (input.streets !== undefined && input.streets !== null) {
    const rows = decodeStreets(input.streets) as StreetGeoRow[];
    streets = planeStreets(rows, toXY);
  }
  const tramStops = net.stops.filter((s) => (s.onEdge?.length ?? 0) > 0);

  // Arms per crossing.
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
          arm = { edges: new Map(), samples: [], far: sampleAt(p.fromS - 40), at: sampleAt(p.fromS) };
          map.set(p.inEdge, arm);
        }
        arm.edges.set(p.inEdge, firstTouchOn(touches, p.inEdge, p.crossing, net.edges[p.inEdge].len, 'first'));
        for (const off of NAME_SAMPLES_M) if (p.fromS - off >= 0) arm.samples.push(armSample(p.fromS - off));
      }
      if (p.outEdge !== null) {
        const map = armsOut[p.crossing];
        let arm = map.get(p.outEdge);
        if (!arm) {
          arm = { edges: new Map(), samples: [], far: sampleAt(p.toS + 40), at: sampleAt(p.toS) };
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
   *  being an arm of its own only when it meets the crossing elsewhere.
   *  Two arms that would read alike are told apart by the track: "lijevi
   *  kolosijek", "desni kolosijek", as the tram sees them (G-5). */
  const groupArms = (crossingId: string, centroid: XY, map: Map<number, ArmDraft>, kind: 'in' | 'out'): CrossingArmWire[] => {
    const entries = [...map.entries()].sort((a, b) => a[0] - b[0]);
    const groupsArm: { compass: Compass; arms: ArmDraft[] }[] = [];
    for (const [, arm] of entries) {
      const compass = compassOf(centroid, arm.far);
      const same = groupsArm.find((g) => g.compass === compass && g.arms.some((o) => dist(o.at, arm.at) <= 15 && dist(o.far, arm.far) <= 15));
      if (same) same.arms.push(arm);
      else groupsArm.push({ compass, arms: [arm] });
    }
    groupsArm.sort((a, b) => COMPASS.indexOf(a.compass) - COMPASS.indexOf(b.compass) || a.arms[0].at.x - b.arms[0].at.x || a.arms[0].at.y - b.arms[0].at.y);
    const count = new Map<Compass, number>();
    const out = groupsArm.map((g) => {
      const n = (count.get(g.compass) ?? 0) + 1;
      count.set(g.compass, n);
      const id = `${crossingId}${kind === 'in' ? ':' : '>'}${g.compass}${n > 1 ? `-${n}` : ''}`;
      const street = streetOfSamples(g.arms.flatMap((a) => a.samples));
      const word = kind === 'in' ? FROM_WORD[g.compass] : TO_WORD[g.compass];
      const label = street ? `${shortStreet(street, shortTable)}, ${word}` : word;
      const edges = g.arms
        .flatMap((a) => [...a.edges.entries()])
        .sort((x, y) => x[0] - y[0])
        .map(([edge, s]) => [edge, dm(s)] as [number, number]);
      return { id, compass: g.compass, street, label, edges, at: g.arms[0].at, far: g.arms[0].far };
    });
    const byLabel = new Map<string, typeof out>();
    for (const a of out) (byLabel.get(a.label) ?? byLabel.set(a.label, []).get(a.label)!).push(a);
    for (const same of byLabel.values()) {
      if (same.length < 2) continue;
      // The tram's heading at the crossing, and its left: tracks ordered left to right.
      const heading = same.reduce((acc, a) => {
        const d = kind === 'in' ? { x: a.at.x - a.far.x, y: a.at.y - a.far.y } : { x: a.far.x - a.at.x, y: a.far.y - a.at.y };
        const l = Math.hypot(d.x, d.y) || 1;
        return { x: acc.x + d.x / l, y: acc.y + d.y / l };
      }, { x: 0, y: 0 });
      const left = { x: -heading.y, y: heading.x };
      const ordered = [...same].sort((a, b) => b.at.x * left.x + b.at.y * left.y - (a.at.x * left.x + a.at.y * left.y));
      const words = ordered.length === 2 ? ['lijevi kolosijek', 'desni kolosijek'] : ordered.length === 3 ? ['lijevi kolosijek', 'srednji kolosijek', 'desni kolosijek'] : ordered.map((_, k) => `${k + 1}. kolosijek slijeva`);
      ordered.forEach((a, k) => (a.label = `${a.label}, ${words[k]}`));
    }
    return out.map(({ at: _at, far: _far, ...arm }) => arm);
  };

  // Names.
  const squares = streets.filter((st) => /^Trg\b/.test(st.name) && !st.line);
  const nameOverrides = (overrides.names ?? []).filter(applies);
  const usedOverrides = new Set<number>();
  const inBox = (st: PlaneStreet, c: XY, margin: number): boolean =>
    c.x >= st.box.minX - margin && c.x <= st.box.maxX + margin && c.y >= st.box.minY - margin && c.y <= st.box.maxY + margin;
  const lengthOf = (name: string): number => Math.max(0, ...streets.filter((st) => st.name === name).map((st) => st.lengthM));
  interface Named {
    streets: string[];
    stop: string | null;
    base: string;
    source: 'override' | 'terminus' | 'square' | 'streets' | 'street+platform' | 'platform';
  }
  const memberHashes = drafts.map((d) => `x${createHash('sha256').update(d.members.map((m) => m.key).sort().join(';')).digest('hex').slice(0, 10)}`);
  const named: Named[] = drafts.map((d, i) => {
    // Streets in a fixed order -- the longest first -- so a name keeps its
    // order when a rebuild changes which arms see which street (G-3).
    const tally = new Set<string>();
    for (const map of [armsIn[i], armsOut[i]]) for (const arm of map.values()) {
      const st = streetOfSamples(arm.samples);
      if (st) tally.add(st);
    }
    let ranked = [...tally].sort((a, b) => lengthOf(b) - lengthOf(a) || (a < b ? -1 : 1));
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
      if (missing.length > 0) {
        problems.push(`name override at ${o.at.join(',')}: ${missing.join(', ')} is not a street of the index around the crossing`);
        staleOverrides.add(o);
      } else override = o.streets;
    }
    const square = squares.find((st) => inBox(st, d.centroid, SQUARE_MARGIN_M));
    if (override) ranked = override;
    else if (square && !ranked.includes(square.name)) ranked = [square.name, ...ranked];
    const shorts = [...new Set(ranked.map((s) => shortStreet(s, shortTable)))];
    let base: string;
    let source: Named['source'];
    if (override && shorts.length >= 2) [base, source] = [shorts.join(' / '), 'override'];
    else if (override && shorts.length === 1) [base, source] = [stop && shorts[0] !== stop ? `${shorts[0]} (${stop})` : shorts[0], 'override'];
    else if (d.role === 'terminus-loop') [base, source] = [`Okretište ${d.terminus}`, 'terminus'];
    else if (square) [base, source] = [shortStreet(square.name, shortTable), 'square'];
    else if (shorts.length >= 2) [base, source] = [`${shorts[0]} / ${shorts[1]}`, 'streets'];
    else if (shorts.length === 1 && stop && shorts[0] !== stop) [base, source] = [`${shorts[0]} (${stop})`, 'street+platform'];
    else if (shorts.length === 1) [base, source] = [shorts[0], 'streets'];
    else [base, source] = [stop ?? `Raskrižje ${memberHashes[i]}`, 'platform'];
    return { streets: ranked, stop, base, source };
  });
  nameOverrides.forEach((o, k) => {
    if (usedOverrides.has(k)) return;
    problems.push(`name override at ${o.at.join(',')} matches no crossing within ${NAME_OVERRIDE_M} m on feed ${net.feedVersion}: update ${OVERRIDES_FILE}`);
    staleOverrides.add(o);
  });

  // Unique display names: the platform first, then the side of the place.
  const names = named.map((n) => n.base);
  const groupsOf = (): number[][] => {
    const byName = new Map<string, number[]>();
    names.forEach((nm, i) => (byName.get(nm) ?? byName.set(nm, []).get(nm)!).push(i));
    return [...byName.values()].filter((idx) => idx.length > 1);
  };
  for (const idx of groupsOf()) {
    const stops = new Set(idx.map((i) => named[i].stop));
    if (stops.size < 2) continue;
    for (const i of idx) {
      const stop = named[i].stop;
      if (stop && !names[i].includes(`(${stop})`) && names[i] !== stop) names[i] = `${names[i]} (${stop})`;
    }
  }
  for (const idx of groupsOf()) {
    const mid = centroidOf(idx.map((i) => ({ p: drafts[i].centroid })));
    for (const i of idx) names[i] = `${names[i]}, ${SIDE_WORD[compassOf(mid, drafts[i].centroid)]}`;
  }
  for (const idx of groupsOf()) {
    const mid = centroidOf(idx.map((i) => ({ p: drafts[i].centroid })));
    const base = names[idx[0]];
    [...idx].sort((a, b) => dist(drafts[a].centroid, mid) - dist(drafts[b].centroid, mid) || (memberHashes[a] < memberHashes[b] ? -1 : 1))
      .forEach((i, n) => (names[i] = `${base} ${n + 1}`));
  }
  if (new Set(names).size !== names.length) problems.push('display names are not unique');

  // Approach zones still cut below MIN_APPROACH_M by the crossing before
  // (where merging would have made one wider than MAX_EXTENT_M).
  const starved: BuildReport['starved'] = [];
  passagesByPath.forEach((list, pi) => {
    const path = net.paths[pi];
    for (const t of traversalsOf(list, path.len, () => ({ crossingId: '', approach: null, approachId: null, exit: null, exitId: null }))) {
      const zone = t.stopLineS - t.entryS;
      if (t.entryS > 0 && t.entryS > t.stopLineS - APPROACH_ZONE_M && zone < MIN_APPROACH_M) starved.push({ path: path.id, crossing: names[t.crossing], zoneM: round(zone, 1) });
    }
  });
  const hungry = starved.filter((x) => x.zoneM < STARVED_ZONE_M);
  if (hungry.length > 0) problems.push(`${hungry.length} approach zone(s) under ${STARVED_ZONE_M} m: ${[...new Set(hungry.map((x) => `${x.crossing} ${x.zoneM} m`))].slice(0, 5).join('; ')}: add a merge override`);

  // Ids: carried over from the previous artefact where the place is the same (G-3).
  const { ids, lineage } = assignIds(input.previous, net.graphHash, drafts.map((d, i) => ({ memberHash: memberHashes[i], at: lonLat6(d.centroid), extentM: round(d.extentM, 1), points: d.members.map((m) => m.p) })));
  if (new Set(ids).size !== ids.length) problems.push('crossing ids are not unique');

  const crossings: CrossingWire[] = drafts.map((d, i) => ({
    id: ids[i],
    memberHash: memberHashes[i],
    name: names[i],
    streets: named[i].streets,
    stop: named[i].stop,
    routes: [...routesOf[i]].sort((a, b) => a.localeCompare(b, 'hr', { numeric: true })),
    role: d.role,
    terminus: d.terminus,
    at: lonLat6(d.centroid),
    extentM: round(d.extentM, 1),
    nodes: d.nodes,
    diamonds: d.diamonds.map((x) => [x.a.edge, dm(x.a.s), x.b.edge, dm(x.b.s)] as [number, number, number, number]).sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]),
    near: d.near.map((x) => [x.edge, dm(x.s)] as [number, number]),
    approaches: groupArms(ids[i], d.centroid, armsIn[i], 'in'),
    exits: groupArms(ids[i], d.centroid, armsOut[i], 'out'),
    reasons: d.reasons,
  }));
  crossings.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const wide: BuildReport['wide'] = crossings
    .filter((c) => c.extentM > MAX_EXTENT_M)
    .map((c) => ({ id: c.id, name: c.name, extentM: c.extentM, reason: c.reasons.join('; ') || 'no reason' }));
  for (const w of wide) if (w.reason === 'no reason') problems.push(`${w.id} ${w.name} is ${w.extentM} m across with no reason`);

  const wire: CrossingsWire = {
    version: CROSSINGS_VERSION,
    feedVersion: net.feedVersion,
    graphHash: net.graphHash,
    sources: SOURCES,
    rules: { ...RULES },
    duplicateEdges: [...duplicates].sort((a, b) => a[0] - b[0]),
    crossings,
    lineage,
  };

  return {
    wire,
    net,
    report: {
      junctionNodes: junctions.length,
      phantomNodes,
      duplicateEdges: duplicates.size,
      diamonds: diamonds.length,
      nearTouches: drafts.reduce((s, d) => s + d.near.length, 0),
      crossings: crossings.length,
      split,
      approachMerges,
      starved,
      wide,
      maxInnerGapM: round(maxInnerGapM, 1),
      interleaved,
      problems,
      staleOverrides: [...staleOverrides],
      nameSource: Object.fromEntries(drafts.map((_, i) => [ids[i], named[i].source])),
    },
  };
}

/** A cluster of members on its way to becoming a crossing. */
interface Cluster {
  idx: number[];
  /** Why it is one place beyond the rule: a merge override, a terminus loop. */
  reasons: string[];
  role: CrossingRole;
  terminus: string | null;
}

interface Draft {
  members: Member[];
  nodes: number[];
  diamonds: { a: EdgeAt; b: EdgeAt }[];
  near: EdgeAt[];
  centroid: XY;
  extentM: number;
  role: CrossingRole;
  terminus: string | null;
  reasons: string[];
}

interface ArmDraft {
  edges: Map<number, number>;
  /** Outward samples along the paths that use the arm. */
  samples: ArmSample[];
  /** The point 40 m out along the first path seen, for the compass. */
  far: XY;
  /** Where the arm meets the crossing: stop line or clearing point. */
  at: XY;
}

interface Materialised {
  drafts: Draft[];
  touches: TouchIndex;
  passages: PathPassage[][];
}

/** Clusters as crossings: members, near touches, every path's passages.
 *  A track passing within PASS_NEAR_M of a member touches the crossing only
 *  when the crossing has two members or more: the other track beside a lone
 *  switch does not traverse it (G-2). A duplicate copy of a diamond's edge
 *  always carries the diamond. */
function materialise(net: GraphNetwork, clusters: readonly Cluster[], members: readonly Member[], duplicates: ReadonlyMap<number, number>): Materialised {
  const copiesOf = new Map<number, number[]>();
  for (const [dup, canon] of duplicates) (copiesOf.get(canon) ?? copiesOf.set(canon, []).get(canon)!).push(dup);
  const drafts: Draft[] = clusters.map((c) => {
    const ms = c.idx.map((i) => members[i]);
    return {
      members: ms,
      nodes: ms.flatMap((m) => (m.kind === 'node' ? [m.node] : [])).sort((a, b) => a - b),
      diamonds: ms.flatMap((m) => (m.kind === 'diamond' ? [{ a: m.a, b: m.b }] : [])),
      near: [],
      centroid: centroidOf(ms),
      extentM: extentOf(ms),
      role: c.role,
      terminus: c.terminus,
      reasons: c.reasons,
    };
  });
  for (const d of drafts) {
    const own = new Map<number, number[]>();
    const add = (edge: number, s: number): void => {
      (own.get(edge) ?? own.set(edge, []).get(edge)!).push(s);
    };
    const nodes = new Set(d.nodes);
    net.edges.forEach((e, i) => {
      if (nodes.has(e.from)) add(i, 0);
      if (nodes.has(e.to)) add(i, e.len);
    });
    for (const x of d.diamonds) {
      add(x.a.edge, x.a.s);
      add(x.b.edge, x.b.s);
    }
    const found: EdgeAt[] = [];
    const offer = (edge: number, s: number): void => {
      const already = [...(own.get(edge) ?? []), ...found.filter((f) => f.edge === edge).map((f) => f.s)];
      if (!already.some((t) => Math.abs(t - s) <= 2)) found.push({ edge, s });
    };
    for (const x of d.diamonds) {
      for (const pos of [x.a, x.b]) {
        const p = at(net.edges[pos.edge].pts, net.edges[pos.edge].cum, pos.s);
        for (const copy of copiesOf.get(pos.edge) ?? []) offer(copy, project(net.edges[copy].pts, net.edges[copy].cum, p).s);
      }
    }
    if (d.members.length >= 2) {
      for (const m of d.members) {
        for (const hit of net.edgesNear(m.p, PASS_NEAR_M)) {
          const e = net.edges[hit.edge];
          for (const proj of projectionsWithin(e.pts, e.cum, m.p, 0, e.len, PASS_NEAR_M)) offer(hit.edge, proj.s);
        }
      }
    }
    found.sort((a, b) => a.edge - b.edge || a.s - b.s);
    d.near = found;
  }
  // Touches as the decoder will read them back from the wire (whole decimetres).
  const wireAt = (x: EdgeAt): EdgeAt => ({ edge: x.edge, s: Math.min(net.edges[x.edge].len, Math.max(0, dm(x.s) / 10)) });
  const membersOf: CrossingMembers[] = drafts.map((d) => ({ extentM: round(d.extentM, 1), nodes: d.nodes, diamonds: d.diamonds.map((x) => [wireAt(x.a), wireAt(x.b)] as const), near: d.near.map(wireAt) }));
  const touches = touchIndex(net, membersOf);
  return { drafts, touches, passages: net.paths.map((_, i) => pathPassages(net, touches, i)) };
}

/** The terminus loops: crossings that loop paths (LOOP_DIRECTION) run
 *  through between their arrival and departure platforms, and that no other
 *  path runs through between its own first and last platform (both within
 *  LOOP_PLATFORM_M: Ljubljanica's arrival platform stands on the loop's own
 *  crossing). Those of one
 *  loop -- joined by a loop path -- are one crossing, named after the
 *  terminus whose platform lies nearest. */
function terminusLoops(net: GraphNetwork, mat: Materialised): { clusters: number[]; terminus: string }[] {
  const loopPaths = new Map<number, Set<number>>();
  const through = new Set<number>();
  mat.passages.forEach((list, pi) => {
    const path = net.paths[pi];
    const served = net.stopsOnPath(pi);
    if (served.length === 0) {
      for (const p of list) through.add(p.crossing);
      return;
    }
    const first = served[0].s;
    const last = served[served.length - 1].s;
    for (const p of list) {
      if (path.direction === LOOP_DIRECTION) {
        if (p.fromS >= first - LOOP_PLATFORM_M && p.toS <= last + LOOP_PLATFORM_M) (loopPaths.get(p.crossing) ?? loopPaths.set(p.crossing, new Set()).get(p.crossing)!).add(pi);
      } else if (p.toS > first + LOOP_PLATFORM_M && p.fromS < last - LOOP_PLATFORM_M) through.add(p.crossing);
    }
  });
  const inLoop = [...loopPaths.keys()].filter((c) => !through.has(c)).sort((a, b) => a - b);
  const uf = new UnionFind(mat.drafts.length);
  const byPath = new Map<number, number>();
  for (const c of inLoop) {
    for (const pi of loopPaths.get(c)!) {
      const seenAt = byPath.get(pi);
      if (seenAt === undefined) byPath.set(pi, c);
      else uf.union(seenAt, c);
    }
  }
  const groups = new Map<number, number[]>();
  for (const c of inLoop) (groups.get(uf.find(c)) ?? groups.set(uf.find(c), []).get(uf.find(c))!).push(c);
  const terminals = net.stops.filter((s) => s.terminal && (s.onEdge?.length ?? 0) > 0);
  return [...groups.values()].map((cs) => {
    const centre = centroidOf(cs.flatMap((c) => mat.drafts[c].members));
    let name = '';
    let best = Infinity;
    for (const s of terminals) {
      const d = dist(s.p, centre);
      if (d < best || (d === best && s.name < name)) [name, best] = [s.name, d];
    }
    return { clusters: cs, terminus: name };
  });
}

/** Carries ids over from the previous artefact (G-3): a crossing whose
 *  members hash as before keeps its id; one that is the only new crossing at
 *  the place of exactly one old crossing keeps that one's id though its
 *  members moved; splits and merges mint member-hash ids, and the lineage
 *  says what they replaced. An artefact rebuilt over one cut from the same
 *  graph keeps that artefact's lineage, so a rebuild of an unchanged network
 *  writes identical bytes. */
export function assignIds(
  previous: unknown,
  graphHash: string,
  fresh: readonly { memberHash: string; at: [number, number]; extentM: number; points?: readonly XY[] }[],
): { ids: string[]; lineage: CrossingsLineage | null } {
  const ids = fresh.map((c) => c.memberHash);
  if (typeof previous !== 'object' || previous === null) return { ids, lineage: null };
  const prev = previous as Partial<CrossingsWire>;
  if (!Array.isArray(prev.crossings) || typeof prev.graphHash !== 'string') return { ids, lineage: null };
  const old = prev.crossings.map((c) => ({ id: c.id, hash: c.memberHash ?? c.id, at: c.at, extentM: c.extentM ?? 0 }));
  const taken = new Set<number>();
  const kept = new Set<number>();
  fresh.forEach((c, i) => {
    const j = old.findIndex((o, k) => !taken.has(k) && o.hash === c.memberHash);
    if (j < 0) return;
    taken.add(j);
    kept.add(i);
    ids[i] = old[j].id;
  });
  const oldRest = old.map((o, k) => ({ o, k })).filter(({ k }) => !taken.has(k));
  const newRest = fresh.map((c, i) => ({ c, i })).filter(({ i }) => !kept.has(i));
  // An old crossing is at the place of a new one when its centre lies near
  // the new one's centre or any of its members: a crossing absorbed by a
  // merge links to what absorbed it.
  const near = (o: { at: [number, number]; extentM: number }, c: (typeof fresh)[number]): boolean => {
    const p = toPlane(o.at[0], o.at[1]);
    const reach = Math.min(LINEAGE_FAR_M, LINEAGE_NEAR_M + o.extentM / 2);
    const centre = toPlane(c.at[0], c.at[1]);
    return dist(p, centre) <= Math.max(reach, Math.min(LINEAGE_FAR_M, c.extentM / 2)) || (c.points ?? []).some((m) => dist(p, m) <= reach);
  };
  const n = oldRest.length + newRest.length;
  const uf = new UnionFind(n);
  oldRest.forEach(({ o }, a) => newRest.forEach(({ c }, b) => {
    if (near(o, c)) uf.union(a, oldRest.length + b);
  }));
  const groups = new Map<number, { from: number[]; to: number[] }>();
  for (let k = 0; k < n; k++) {
    const r = uf.find(k);
    const g = groups.get(r) ?? groups.set(r, { from: [], to: [] }).get(r)!;
    if (k < oldRest.length) g.from.push(k);
    else g.to.push(k - oldRest.length);
  }
  const replaced: { from: string[]; to: string[] }[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const g of groups.values()) {
    if (g.from.length === 1 && g.to.length === 1) {
      const i = newRest[g.to[0]].i;
      ids[i] = oldRest[g.from[0]].o.id;
      kept.add(i);
    } else if (g.from.length > 0 && g.to.length > 0) {
      replaced.push({ from: g.from.map((k) => oldRest[k].o.id).sort(), to: g.to.map((k) => ids[newRest[k].i]).sort() });
    } else if (g.from.length > 0) removed.push(...g.from.map((k) => oldRest[k].o.id));
    else added.push(...g.to.map((k) => ids[newRest[k].i]));
  }
  replaced.sort((a, b) => (a.from[0] < b.from[0] ? -1 : 1));
  if (prev.graphHash === graphHash) return { ids, lineage: prev.lineage ?? null };
  return { ids, lineage: { fromGraphHash: prev.graphHash, kept: kept.size, added: added.sort(), removed: removed.sort(), replaced } };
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
  const index = decodeCrossings(wire, net);
  const L: string[] = [];
  const toXY = toPlane;
  const loops = wire.crossings.filter((c) => c.role === 'terminus-loop');
  L.push(`Kaj ima? crossings review -- feed ${wire.feedVersion}, rail graph ${wire.graphHash}`);
  L.push(`Rules: ${Object.entries(wire.rules).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  L.push(`Duplicate edges collapsed: ${report.duplicateEdges}; nodes that were junctions only by a duplicate edge: ${report.phantomNodes.length}.`);
  L.push(`Members: ${report.junctionNodes} junction nodes, ${report.diamonds} diamonds; ${report.nearTouches} near touches.`);
  L.push(`Crossings: ${report.crossings} (junctions ${report.crossings - loops.length}, terminus loops ${loops.length}; single-member: ${wire.crossings.filter((c) => c.nodes.length + c.diamonds.length === 1).length}).`);
  const exts = wire.crossings.filter((c) => c.role === 'junction').map((c) => c.extentM).sort((a, b) => a - b);
  const q = (list: number[], f: number): number => list[Math.min(list.length - 1, Math.floor(f * list.length))] ?? 0;
  L.push(`Junction extent m: median ${fmt(q(exts, 0.5))}, p90 ${fmt(q(exts, 0.9))}, max ${fmt(exts[exts.length - 1] ?? 0)}; wider than ${MAX_EXTENT_M} m (any role): ${report.wide.length}.`);
  for (const w of report.wide) L.push(`  WIDE ${w.id} ${w.name}: ${w.extentM} m -- ${w.reason}`);
  for (const sp of report.split) L.push(`  SPLIT component at ${sp.at.join(',')} (${sp.extentM} m) into ${sp.into}`);
  L.push(`Approach merges (stop line within ${MIN_APPROACH_M} m of the previous crossing's clearing point): ${report.approachMerges.length}.`);
  for (const m of report.approachMerges) L.push(`  MERGED ${m.names.join(' + ')} (gap ${m.gapM} m on ${m.path})`);
  L.push(`Largest gap between touches inside one traversal: ${report.maxInnerGapM} m (traversal gap: 2 x extent + ${TRAVERSAL_GAP_SLACK_M} m, at least ${TRAVERSAL_GAP_MIN_M} m).`);
  L.push(`Interleaved cores: ${report.interleaved.length}${report.interleaved.length ? ` -- ${report.interleaved.slice(0, 10).join('; ')}` : ''}`);

  // Windows, as the decoder places them.
  let traversals = 0;
  let noApproach = 0;
  let onLoop = 0;
  const zones: number[] = [];
  let back45Elsewhere = 0;
  const elsewhere = new Set<string>();
  let platformsInZone = 0;
  net.paths.forEach((path, pi) => {
    for (const t of index.traversalsOnPath(pi)) {
      traversals++;
      if (t.onLoopPath) onLoop++;
      if (t.approachId === null) {
        noApproach++;
        continue;
      }
      if (t.entryS > 0) zones.push(t.stopLineS - t.entryS);
      const back = t.stopLineS - 45;
      if (back >= 0 && index.traversalAt(pi, back) !== t) {
        back45Elsewhere++;
        elsewhere.add(t.approachId);
      }
    }
    for (const sv of path.served ?? []) {
      const t = index.traversalAt(pi, sv.s);
      if (t && sv.s < t.stopLineS) platformsInZone++;
    }
  });
  zones.sort((a, b) => a - b);
  L.push(`Traversals: ${traversals} (on terminus-loop paths ${onLoop}); without an approach because the path starts on the crossing: ${noApproach}.`);
  L.push(`Approach zones (not cut by a path start), m: p05 ${fmt(q(zones, 0.05))}, p10 ${fmt(q(zones, 0.1))}, p50 ${fmt(q(zones, 0.5))}; under 35 m: ${zones.filter((z) => z < 35).length}; under ${MIN_APPROACH_M} m: ${zones.filter((z) => z < MIN_APPROACH_M).length}.`);
  L.push(`A tram 45 m short of the stop line lies in another window on ${back45Elsewhere} traversals (${elsewhere.size} approaches)${elsewhere.size ? `: ${[...elsewhere].slice(0, 12).join(', ')}` : ''}.`);
  L.push(`Approach zones still under ${MIN_APPROACH_M} m because merging would pass ${MAX_MERGED_EXTENT_M} m: ${report.starved.length}${report.starved.length ? ` -- ${[...new Set(report.starved.map((x) => `${x.crossing} ${x.zoneM} m`))].slice(0, 12).join('; ')}` : ''}.`);
  L.push(`Served platforms inside an approach zone (a dwell there is the platform's, not the crossing's): ${platformsInZone} path occurrences.`);
  if (wire.lineage) {
    const l = wire.lineage;
    L.push(`Lineage from graph ${l.fromGraphHash}: kept ${l.kept}, replaced ${l.replaced.length}, added ${l.added.length}, removed ${l.removed.length}.`);
    for (const r of l.replaced) L.push(`  ${r.from.join('+')} -> ${r.to.join('+')}`);
    if (l.added.length) L.push(`  added: ${l.added.join(', ')}`);
    if (l.removed.length) L.push(`  removed: ${l.removed.join(', ')}`);
  } else L.push('Lineage: none (no previous artefact from another graph).');
  if (report.problems.length) L.push(`PROBLEMS: ${report.problems.join('; ')}`);
  L.push('');

  const describe = (c: CrossingWire, from: XY): void => {
    const crossing = index.byId(c.id)!;
    const p = toXY(c.at[0], c.at[1]);
    L.push(`  ${c.id}  "${c.name}"  ${fmt(dist(p, from))} m ${compassOf(from, p)} of the platforms${c.role === 'terminus-loop' ? `  [terminus loop: ${c.terminus}]` : ''}`);
    L.push(`    at ${c.at[1]},${c.at[0]} (lat,lon)  extent ${c.extentM} m  members: ${c.nodes.length} nodes [${c.nodes.join(',')}], ${c.diamonds.length} diamonds; ${c.near.length} near touches`);
    if (c.reasons.length) L.push(`    one place because: ${c.reasons.join('; ')}`);
    L.push(`    name from ${report.nameSource[c.id] ?? '?'}; streets: ${c.streets.length ? c.streets.join(' | ') : '(none found)'}; platform: ${c.stop ?? '-'}; routes: ${c.routes.join(' ') || '-'}`);
    const zoneOf = new Map<string, number[]>();
    const byRoute = new Map<string, number>();
    let passes = 0;
    let core = 0;
    net.paths.forEach((path, pi) => {
      for (const t of index.traversalsOnPath(pi)) {
        if (t.crossing !== crossing.index) continue;
        passes++;
        core = Math.max(core, t.clearS - t.stopLineS);
        const r = net.routes.get(path.route)?.short ?? path.route;
        byRoute.set(r, (byRoute.get(r) ?? 0) + 1);
        if (t.approachId) (zoneOf.get(t.approachId) ?? zoneOf.set(t.approachId, []).get(t.approachId)!).push(t.stopLineS - t.entryS);
      }
    });
    for (const a of c.approaches) {
      const z = zoneOf.get(a.id) ?? [];
      L.push(`    in  ${a.id.padEnd(20)} ${a.label.padEnd(44)} zone ${z.length ? `${fmt(Math.min(...z))}-${fmt(Math.max(...z))} m` : '-'}  edges ${a.edges.map(([e, s]) => `${e}@${fmt(s / 10)}`).join(' ')}`);
    }
    for (const a of c.exits) L.push(`    out ${a.id.padEnd(20)} ${a.label.padEnd(44)} edges ${a.edges.map(([e, s]) => `${e}@${fmt(s / 10)}`).join(' ')}`);
    const parts = [...byRoute].sort((a, b) => a[0].localeCompare(b[0], 'hr', { numeric: true })).map(([r, n]) => `${r}x${n}`);
    L.push(`    traversals: ${passes} over ${byRoute.size} routes (${parts.join(' ')}); longest core ${fmt(core)} m`);
  };

  for (const place of REVIEW_PLACES) {
    const platforms = net.stops.filter((st) => place.stops.includes(st.name) && (st.onEdge?.length ?? 0) > 0);
    L.push(`== ${place.label} (${platforms.length} platforms named ${place.stops.join(', ')})`);
    if (platforms.length === 0) {
      L.push('  no platform found');
      continue;
    }
    const from = centroidOf(platforms);
    const near = wire.crossings
      .map((c) => ({ c, d: dist(toXY(c.at[0], c.at[1]), from) }))
      .filter((x) => x.d <= REVIEW_RADIUS_M)
      .sort((a, b) => a.d - b.d);
    if (near.length === 0) L.push(`  no crossing within ${REVIEW_RADIUS_M} m`);
    for (const { c } of near) describe(c, from);
    L.push('');
  }

  L.push('== All crossings');
  for (const c of wire.crossings) {
    L.push(`  ${c.id}  ${c.name.padEnd(40)} ${String(c.nodes.length).padStart(2)}n ${String(c.diamonds.length).padStart(2)}d  ${fmt(c.extentM).padStart(6)} m  ${c.approaches.length} in / ${c.exits.length} out  ${c.at[1]},${c.at[0]}  [${report.nameSource[c.id] ?? '?'}${c.role === 'terminus-loop' ? ', terminus loop' : ''}]`);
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
