// Physical crossings and their approaches (recovery lane D1, November 2026).
//
// Junction waits are learned per rail-graph NODE (junction.ts). One physical
// crossing is many nodes -- every switch of every turn, on both tracks of
// both streets -- within a few tens of metres of each other, so one 40 s
// stand at Savska / Vukovarska falls inside the 60 m zones of eight nodes
// spanning 32 m, is learned as eight waits, and the planner books all eight
// (codex audit, 3). This module is the identity layer that ends that: one
// record per physical crossing, the rail directions that enter and leave it,
// and a lookup from a vehicle's place on a path to the one crossing
// traversal that place belongs to. The learner and planner move onto it in
// lane D2; nothing reads it yet.
//
// The records are built by scripts/build-crossings.mjs from the deployed rail
// network (scripts/crossings-core.ts holds the clustering rule and its
// thresholds) and served as app/public/data/zet-crossings.json. A crossing
// has three kinds of member, all positions on the rail graph:
//   - `nodes`: junction nodes (three or more edge ends, junction.ts
//     nodeDegrees), every one in exactly one crossing;
//   - `diamonds`: points where two edges cross at grade without a node;
//   - `near`: points where a track passes within a few metres of a member
//     without touching it (the opposite track of the same street).
// A path TOUCHES a crossing wherever one of its edges ends or starts at a
// member node or carries a diamond or near point. Consecutive touches of one
// crossing along a path, no further apart than the crossing's traversal gap,
// are one traversal: from the first (the STOP LINE of the approach the path
// arrives on) to the last (where the path clears it). The stop line is the
// first conflict point the track meets -- a switch or a crossing track --
// not a surveyed signal position, which the feed does not carry; a tram held
// for the crossing stands short of it. The window a waiting zone covers runs
// APPROACH_ZONE_M before the stop line to EXIT_CLEAR_M past the clearing
// point. Where two windows of one path would overlap, the downstream
// crossing's approach zone wins: the upstream window ends at its clearing
// point or where the downstream zone begins, whichever is later, so a place
// on a path belongs to at most one traversal and a tram queuing for a
// crossing is never handed to the one it has just cleared. A stand whose
// fixes straddle two windows belongs to the traversal holding its furthest
// fix (standOwner): a held tram waits for the conflict ahead of it.
//
// A crossing inside a terminus loop (role 'terminus-loop', with the terminus
// named) is where trams lay over between trips; a traversal on a loop path
// (scripts/gtfs-shapes.mjs LOOP_DIRECTION) says so too (`onLoopPath`), so a
// learner can tell layover from a wait for the crossing.
//
// Positions on the wire are decimetres along an edge, the network
// artefact's own unit for stops; along-path arcs come from the decoded
// network's own offsets (graph.ts), so they agree with every other arc the
// engine computes. The artefact names the rail graph it was cut from
// (`graphHash`), and decodeCrossings refuses one cut from another graph:
// edge and node indices mean nothing across graphs.
//
// DOM-free, no import from worker/ or app/ (R-TE15).

import { toPlane, type XY } from './geo';
import { JUNCTION_ZONE_M } from './junction';
import type { GraphNetwork } from './network';

/** The wire version this decoder reads. 2 (fix round of 27 November): roles
 *  and termini, the duplicate-edge table, approach priority at window
 *  boundaries. */
export const CROSSINGS_VERSION = 2;

/** The direction of a terminus-loop path (scripts/gtfs-shapes.mjs LOOP_DIRECTION). */
export const LOOP_DIRECTION = -1;

/** A traversal this close to a path's first or last platform counts as at
 *  that platform: on a loop path, between its arrival and departure
 *  platforms is between trips; on any other path, before its first or after
 *  its last platform is too. */
export const LOOP_PLATFORM_M = 10;

/** Where the artefact is served (app/public/data/zet-crossings.json). */
export const CROSSINGS_PATH = '/data/zet-crossings.json';

/** How far before an approach's stop line a held tram can stand and still
 *  be waiting FOR the crossing: the learner's own junction zone (60 m, about
 *  where a ZET signal stands ahead of a crossing plus two GPS scatters). */
export const APPROACH_ZONE_M = JUNCTION_ZONE_M;

/** How far past the last conflict point the traversal's window runs: a fix
 *  that reports a tram just clearing the crossing still belongs to it. */
export const EXIT_CLEAR_M = 10;
/** ...and how much of that it keeps when the next crossing's approach zone
 *  begins there: the conflict point itself and a metre past it. */
export const CORE_HOLD_M = 1;

/** The largest arc between two consecutive touches of one crossing that are
 *  still one traversal: twice the crossing's extent plus TRAVERSAL_GAP_SLACK_M,
 *  and never less than TRAVERSAL_GAP_MIN_M. Between two members of one
 *  crossing the rails run at most about 1.6 times the straight line (a
 *  quarter-circle curve), so a path that touches the crossing again further
 *  on than this has left it and come back: a balloon loop that crosses its
 *  own track (Ljubljanica, 95 m round) is two traversals, not one. */
export const TRAVERSAL_GAP_MIN_M = 30;
export const TRAVERSAL_GAP_SLACK_M = 20;
export function traversalGapM(extentM: number): number {
  return Math.max(TRAVERSAL_GAP_MIN_M, 2 * extentM + TRAVERSAL_GAP_SLACK_M);
}

/** Tolerance for "at an edge end", metres: positions on the wire are whole
 *  decimetres. */
const END_EPS_M = 0.06;

/** What a crossing is: a junction or crossover any tram may wait for, or the
 *  switches and crossings of a terminus loop, where trams lay over. */
export type CrossingRole = 'junction' | 'terminus-loop';

export type Compass = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW';
export const COMPASS: readonly Compass[] = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

/** A position on the rail graph: an edge and the arc along it, metres. */
export interface EdgeAt {
  edge: number;
  s: number;
}

/** One rail direction into (an approach) or out of (an exit) a crossing. */
export interface CrossingArm {
  /** Stable within the crossing: `<crossing id>:<compass>` for an approach
   *  (the side the tram comes FROM), `<crossing id>><compass>` for an exit
   *  (the side it leaves TOWARDS), with `-2`, `-3` for a second track on the
   *  same side. */
  id: string;
  compass: Compass;
  /** The street the arm runs along, as the street index names it, or null. */
  street: string | null;
  /** Croatian, for people: "Savska, sa sjevera" / "Savska, prema jugu". */
  label: string;
  /** The edges a path arrives (leaves) on, each with the arc of the first
   *  (last) conflict point on it: an approach's stop line, an exit's
   *  clearing point. */
  edges: EdgeAt[];
}

export interface Crossing {
  /** Index in CrossingIndex.crossings. */
  index: number;
  /** Content-derived and stable across rebuilds of an unchanged network. */
  id: string;
  /** Unique display name, Croatian: "Savska / Vukovarska". */
  name: string;
  /** The street-index names of the streets that meet here, most important first. */
  streets: string[];
  /** The nearest tram platform's name, for recognition. */
  stop: string | null;
  /** The routes whose paths traverse it. */
  routes: string[];
  role: CrossingRole;
  /** The terminus whose loop holds it (its platforms' name), or null. */
  terminus: string | null;
  lon: number;
  lat: number;
  /** The centroid in the motion plane (geo.ts toPlane). */
  p: XY;
  /** The largest distance between two members, metres. */
  extentM: number;
  nodes: number[];
  diamonds: [EdgeAt, EdgeAt][];
  near: EdgeAt[];
  approaches: CrossingArm[];
  exits: CrossingArm[];
}

/** One passage of a path through one crossing, before windows and arms. */
export interface PathPassage {
  crossing: number;
  /** Arc of the first touch: the stop line of the approach. */
  fromS: number;
  /** Arc of the last touch: where the path clears the crossing. */
  toS: number;
  /** The edge the path arrives on, or null when the path starts inside. */
  inEdge: number | null;
  /** The edge the path leaves on, or null when the path ends inside. */
  outEdge: number | null;
}

/** One traversal of a crossing by a path, with its waiting window. */
export interface CrossingTraversal {
  crossing: number;
  crossingId: string;
  approach: number | null;
  approachId: string | null;
  exit: number | null;
  exitId: string | null;
  /** Window start: APPROACH_ZONE_M before the stop line, clipped at the
   *  path's start and at the previous traversal's window end. */
  entryS: number;
  /** The approach's first conflict point on this path. */
  stopLineS: number;
  /** The last conflict point on this path. */
  clearS: number;
  /** Window end (exclusive): EXIT_CLEAR_M past clearS, clipped at the
   *  path's end and where the next traversal's approach zone begins (never
   *  before clearS). */
  exitS: number;
  /** The path is a terminus-loop path. */
  onLoopPath: boolean;
  /** The traversal lies between two trips: on a loop path between its
   *  arrival and departure platforms, or on a line's path before its first
   *  or after its last platform (LOOP_PLATFORM_M). Standing there is
   *  layover, not a wait for the crossing. */
  betweenTrips: boolean;
}

export interface CrossingIndex {
  feedVersion: string;
  graphHash: string;
  crossings: readonly Crossing[];
  byId(id: string): Crossing | undefined;
  /** The crossing a junction node belongs to, or undefined. */
  crossingOfNode(node: number): Crossing | undefined;
  /** Every traversal of the path in arc order; windows never overlap. */
  traversalsOnPath(pathIdx: number): readonly CrossingTraversal[];
  /** The traversal whose window [entryS, exitS) holds arc `s` (the path's
   *  own end included, where a window reaches it), or null. O(log n) in the
   *  path's traversals: they are placed once, at decode. */
  traversalAt(pathIdx: number, s: number): CrossingTraversal | null;
  /** Every traversal whose window meets [fromS, toS], in arc order: what a
   *  vehicle that moved from fromS to toS since the last tick went through. */
  traversalsBetween(pathIdx: number, fromS: number, toS: number): CrossingTraversal[];
  /** The ONE traversal a stand whose fixes lie between fromS and toS belongs
   *  to, or null: the window holding its furthest fix, else (the stand
   *  reaches past every window) the last window it touches. Windows of one
   *  path are disjoint, so a stand that straddles a boundary still counts at
   *  one crossing: the one ahead, which a held tram waits for. */
  standOwner(pathIdx: number, fromS: number, toS: number): CrossingTraversal | null;
  /** Edges that repeat another edge's endpoints and drawing, by the edge
   *  they repeat: their ends are no switch. */
  duplicateEdges: ReadonlyMap<number, number>;
}

/** The members of a crossing, all a touch index needs. */
export interface CrossingMembers {
  /** The largest member-to-member distance, metres: sets the traversal gap. */
  extentM: number;
  nodes: readonly number[];
  diamonds: readonly (readonly [EdgeAt, EdgeAt])[];
  near: readonly EdgeAt[];
}

export interface CrossingTouch {
  crossing: number;
  s: number;
}

/** Per edge, every touch of a crossing on it, sorted by arc; and each
 *  crossing's traversal gap (traversalGapM of its extent). */
export interface TouchIndex {
  byEdge: ReadonlyMap<number, readonly CrossingTouch[]>;
  gapM: readonly number[];
}

/** Thrown by decodeCrossings for a wire it must not read: another version,
 *  another rail graph, or a record that does not fit the graph. */
export class CrossingsArtefactError extends Error {
  constructor(message: string) {
    super(`zet-crossings.json: ${message}`);
    this.name = 'CrossingsArtefactError';
  }
}

/** Builds the per-edge touch lists of a set of crossings over the network's
 *  edges: both ends of every edge at a member node, every diamond, every
 *  near point. */
export function touchIndex(net: Pick<GraphNetwork, 'edges'>, crossings: readonly CrossingMembers[]): TouchIndex {
  const nodeCrossing = new Map<number, number>();
  crossings.forEach((c, i) => {
    for (const node of c.nodes) nodeCrossing.set(node, i);
  });
  const byEdge = new Map<number, CrossingTouch[]>();
  const add = (edge: number, crossing: number, s: number): void => {
    const list = byEdge.get(edge);
    if (list) list.push({ crossing, s });
    else byEdge.set(edge, [{ crossing, s }]);
  };
  net.edges.forEach((edge, e) => {
    const from = nodeCrossing.get(edge.from);
    if (from !== undefined) add(e, from, 0);
    const to = nodeCrossing.get(edge.to);
    if (to !== undefined) add(e, to, edge.len);
  });
  crossings.forEach((c, i) => {
    for (const [a, b] of c.diamonds) {
      add(a.edge, i, a.s);
      add(b.edge, i, b.s);
    }
    for (const at of c.near) add(at.edge, i, at.s);
  });
  for (const list of byEdge.values()) list.sort((x, y) => x.s - y.s || x.crossing - y.crossing);
  return { byEdge, gapM: crossings.map((c) => traversalGapM(c.extentM)) };
}

interface Hit {
  crossing: number;
  arc: number;
  k: number;
  atStart: boolean;
  atEnd: boolean;
}

/**
 * The passages of one path through the crossings of a touch index, in arc
 * order of their first touch. Every touch of a crossing on the path's edges
 * becomes a hit at its arc along the path; a crossing's hits split into
 * passages wherever two consecutive ones lie further apart than the
 * crossing's traversal gap (traversalGapM). The
 * edge a passage arrives on is the path edge that holds its first touch
 * (the previous edge when the touch is the node the edge starts at); the
 * edge it leaves on is the one that holds its last.
 */
export function pathPassages(net: Pick<GraphNetwork, 'edges' | 'paths'>, touches: TouchIndex, pathIdx: number): PathPassage[] {
  const path = net.paths[pathIdx];
  if (!path) return [];
  const perCrossing = new Map<number, Hit[]>();
  path.edges.forEach((e, k) => {
    const list = touches.byEdge.get(e);
    if (!list) return;
    const len = net.edges[e]?.len ?? 0;
    for (const t of list) {
      const hit: Hit = { crossing: t.crossing, arc: path.offsets[k] + t.s, k, atStart: t.s <= END_EPS_M, atEnd: t.s >= len - END_EPS_M };
      const hits = perCrossing.get(t.crossing);
      if (hits) hits.push(hit);
      else perCrossing.set(t.crossing, [hit]);
    }
  });
  const out: PathPassage[] = [];
  for (const [crossing, hits] of perCrossing) {
    hits.sort((a, b) => a.arc - b.arc || a.k - b.k);
    const gapM = touches.gapM[crossing] ?? TRAVERSAL_GAP_MIN_M;
    let start = 0;
    for (let i = 1; i <= hits.length; i++) {
      if (i < hits.length && hits[i].arc - hits[i - 1].arc <= gapM) continue;
      const run = hits.slice(start, i);
      start = i;
      const fromS = run[0].arc;
      const toS = run[run.length - 1].arc;
      const first = run.filter((h) => h.arc <= fromS + END_EPS_M);
      const last = run.filter((h) => h.arc >= toS - END_EPS_M);
      const inside = first.filter((h) => !h.atStart).sort((a, b) => a.k - b.k)[0];
      const k0 = Math.min(...first.map((h) => h.k));
      const inEdge = inside ? path.edges[inside.k] : k0 > 0 ? path.edges[k0 - 1] : null;
      const leaving = last.filter((h) => !h.atEnd).sort((a, b) => b.k - a.k)[0];
      const k1 = Math.max(...last.map((h) => h.k));
      const outEdge = leaving ? path.edges[leaving.k] : k1 + 1 < path.edges.length ? path.edges[k1 + 1] : null;
      out.push({ crossing, fromS, toS, inEdge, outEdge });
    }
  }
  out.sort((a, b) => a.fromS - b.fromS || a.crossing - b.crossing);
  return out;
}

/** Places passages on a path as traversals with their windows: the approach
 *  zone before each stop line and the clearing margin after it, clipped so
 *  that consecutive windows never overlap. `arms` names the approach and the
 *  exit of a passage. */
export function traversalsOf(
  passages: readonly PathPassage[],
  pathLen: number,
  arms: (p: PathPassage) => { crossingId: string; approach: number | null; approachId: string | null; exit: number | null; exitId: string | null },
  onLoopPath = false,
): CrossingTraversal[] {
  // Where each approach zone may begin: APPROACH_ZONE_M before the stop line,
  // but never before the previous passage clears its crossing.
  const zoneStart = passages.map((p, i) => Math.max(0, p.fromS - APPROACH_ZONE_M, i > 0 ? passages[i - 1].toS : 0));
  const out: CrossingTraversal[] = [];
  let prevExit = 0;
  passages.forEach((p, i) => {
    const entryS = Math.max(zoneStart[i], prevExit);
    // The clearing margin gives way to the next approach zone, never the core:
    // a window always reaches CORE_HOLD_M past its last conflict point (a path
    // that starts on a crossing has a core of one point).
    const nextZone = i + 1 < passages.length ? Math.max(zoneStart[i + 1], p.toS + CORE_HOLD_M) : Number.POSITIVE_INFINITY;
    let exitS = Math.min(pathLen, p.toS + EXIT_CLEAR_M, nextZone);
    // Interleaved cores (never on the deployed network; the build checks):
    // keep the window ordered rather than overlapping.
    if (exitS < entryS) exitS = entryS;
    prevExit = exitS;
    out.push({ crossing: p.crossing, ...arms(p), entryS, stopLineS: p.fromS, clearS: p.toS, exitS, onLoopPath, betweenTrips: false });
  });
  return out;
}

// --- the wire ------------------------------------------------------------

/** [edge, decimetres] */
type WireAt = [number, number];

export interface CrossingArmWire {
  id: string;
  compass: Compass;
  street: string | null;
  label: string;
  edges: WireAt[];
}

export interface CrossingWire {
  /** Stable: carried over from the previous artefact where the place is the
   *  same (scripts/crossings-core.ts assignIds), else the member hash. */
  id: string;
  /** A hash of the members' coordinates: what a rebuild matches first. */
  memberHash: string;
  name: string;
  streets: string[];
  stop: string | null;
  routes: string[];
  role: CrossingRole;
  terminus: string | null;
  /** Centroid [lon, lat], six decimals. */
  at: [number, number];
  extentM: number;
  nodes: number[];
  /** [edgeA, dmA, edgeB, dmB] */
  diamonds: [number, number, number, number][];
  near: WireAt[];
  approaches: CrossingArmWire[];
  exits: CrossingArmWire[];
  /** Why the crossing is one place beyond the clustering rule (a merge
   *  override, a terminus loop), for the review. */
  reasons: string[];
}

/** What changed against the artefact this one replaced, when the rail graph
 *  changed: D2's aggregates keyed by a crossing id carry over where the id
 *  survived and are re-keyed or dropped where it did not. */
export interface CrossingsLineage {
  /** The graph the previous artefact was cut from. */
  fromGraphHash: string;
  /** Ids present in both. */
  kept: number;
  /** New ids with no predecessor. */
  added: string[];
  /** Old ids with no successor. */
  removed: string[];
  /** Old ids replaced by new ones at the same place: a split or a merge. A
   *  crossing that is one-to-one with an old one at the same place keeps the
   *  old id even when its members moved. */
  replaced: { from: string[]; to: string[] }[];
}

export interface CrossingsWire {
  version: number;
  feedVersion: string;
  graphHash: string;
  /** Where the data comes from, for attribution (docs/izvori.md). */
  sources: string[];
  /** The clustering rule's thresholds as built (scripts/crossings-core.ts). */
  rules: Record<string, number>;
  /** [edge, the edge it repeats]: same endpoints, same drawing. */
  duplicateEdges: [number, number][];
  crossings: CrossingWire[];
  lineage: CrossingsLineage | null;
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/**
 * Decodes the artefact against the network it was cut from and builds the
 * traversal index: every path's traversals are placed once, here, so a
 * query costs a binary search. Throws CrossingsArtefactError for another
 * version, another graph, or a record that does not fit the graph.
 */
export function decodeCrossings(raw: unknown, net: GraphNetwork): CrossingIndex {
  if (typeof raw !== 'object' || raw === null) throw new CrossingsArtefactError('not an object');
  const w = raw as Partial<CrossingsWire>;
  if (w.version !== CROSSINGS_VERSION) throw new CrossingsArtefactError(`unsupported version ${JSON.stringify(w.version)}, expected ${CROSSINGS_VERSION}`);
  if (w.graphHash !== net.graphHash) {
    throw new CrossingsArtefactError(`cut from rail graph ${JSON.stringify(w.graphHash)}, the network is ${JSON.stringify(net.graphHash)}: rebuild with npm run build:crossings`);
  }
  if (!Array.isArray(w.crossings)) throw new CrossingsArtefactError('no crossings');
  const nodeCount = new Set<number>();
  for (const e of net.edges) {
    nodeCount.add(e.from);
    nodeCount.add(e.to);
  }
  const edgeAt = (pair: unknown, what: string): EdgeAt => {
    if (!Array.isArray(pair) || pair.length !== 2 || !isInt(pair[0]) || !isInt(pair[1])) throw new CrossingsArtefactError(`${what}: not an [edge, dm] pair`);
    const edge = net.edges[pair[0]];
    if (!edge) throw new CrossingsArtefactError(`${what}: no edge ${pair[0]}`);
    return { edge: pair[0], s: Math.min(edge.len, Math.max(0, pair[1] / 10)) };
  };
  const arm = (a: CrossingArmWire, what: string): CrossingArm => {
    if (typeof a?.id !== 'string' || !(COMPASS as readonly string[]).includes(a.compass) || typeof a.label !== 'string' || !Array.isArray(a.edges)) {
      throw new CrossingsArtefactError(`${what}: malformed arm`);
    }
    return { id: a.id, compass: a.compass, street: typeof a.street === 'string' ? a.street : null, label: a.label, edges: a.edges.map((p) => edgeAt(p, a.id)) };
  };
  const ids = new Map<string, Crossing>();
  const ofNode = new Map<number, Crossing>();
  const crossings: Crossing[] = w.crossings.map((c, index) => {
    if (typeof c?.id !== 'string' || typeof c.name !== 'string' || !Array.isArray(c.at) || !Array.isArray(c.nodes)) throw new CrossingsArtefactError(`crossing ${index}: malformed`);
    if (typeof c.extentM !== 'number' || !Number.isFinite(c.extentM) || c.extentM < 0) throw new CrossingsArtefactError(`${c.id}: extent ${JSON.stringify(c.extentM)} is not a distance`);
    if (c.role !== 'junction' && c.role !== 'terminus-loop') throw new CrossingsArtefactError(`${c.id}: unknown role ${JSON.stringify(c.role)}`);
    if (ids.has(c.id)) throw new CrossingsArtefactError(`duplicate crossing id ${c.id}`);
    for (const node of c.nodes) {
      if (!isInt(node) || !nodeCount.has(node)) throw new CrossingsArtefactError(`${c.id}: no node ${node}`);
      if (ofNode.has(node)) throw new CrossingsArtefactError(`node ${node} is in ${ofNode.get(node)!.id} and ${c.id}`);
    }
    const [lon, lat] = c.at;
    const crossing: Crossing = {
      index,
      id: c.id,
      name: c.name,
      streets: Array.isArray(c.streets) ? c.streets : [],
      stop: typeof c.stop === 'string' ? c.stop : null,
      routes: Array.isArray(c.routes) ? c.routes : [],
      role: c.role,
      terminus: typeof c.terminus === 'string' ? c.terminus : null,
      lon,
      lat,
      p: toPlane(lon, lat),
      extentM: c.extentM,
      nodes: c.nodes,
      diamonds: (c.diamonds ?? []).map((d) => [edgeAt([d[0], d[1]], c.id), edgeAt([d[2], d[3]], c.id)] as [EdgeAt, EdgeAt]),
      near: (c.near ?? []).map((p) => edgeAt(p, c.id)),
      approaches: (c.approaches ?? []).map((a) => arm(a, c.id)),
      exits: (c.exits ?? []).map((a) => arm(a, c.id)),
    };
    ids.set(c.id, crossing);
    for (const node of c.nodes) ofNode.set(node, crossing);
    return crossing;
  });

  const touches = touchIndex(net, crossings);
  const approachOf = new Map<string, number>();
  const exitOf = new Map<string, number>();
  for (const c of crossings) {
    c.approaches.forEach((a, i) => {
      for (const at of a.edges) approachOf.set(`${c.index}|${at.edge}`, i);
    });
    c.exits.forEach((a, i) => {
      for (const at of a.edges) exitOf.set(`${c.index}|${at.edge}`, i);
    });
  }
  const arms = (p: PathPassage) => {
    const c = crossings[p.crossing];
    const approach = p.inEdge === null ? null : approachOf.get(`${p.crossing}|${p.inEdge}`) ?? null;
    const exit = p.outEdge === null ? null : exitOf.get(`${p.crossing}|${p.outEdge}`) ?? null;
    return {
      crossingId: c.id,
      approach,
      approachId: approach === null ? null : c.approaches[approach].id,
      exit,
      exitId: exit === null ? null : c.exits[exit].id,
    };
  };
  const duplicateEdges = new Map<number, number>();
  for (const pair of w.duplicateEdges ?? []) {
    if (!Array.isArray(pair) || !net.edges[pair[0]] || !net.edges[pair[1]]) throw new CrossingsArtefactError(`duplicate edge pair ${JSON.stringify(pair)} does not fit the graph`);
    duplicateEdges.set(pair[0], pair[1]);
  }
  const byPath: CrossingTraversal[][] = net.paths.map((path, pathIdx) => {
    const list = traversalsOf(pathPassages(net, touches, pathIdx), path.len, arms, path.direction === LOOP_DIRECTION);
    const served = net.stopsOnPath(pathIdx);
    if (served.length > 0 || path.direction === LOOP_DIRECTION) {
      // Loop paths are built from an arrival/departure pair, but one of
      // those platforms can fall off the clipped path. Using the sole
      // projected platform for BOTH ends mislabels the layover preceding
      // it as a signal wait (notably Sarajevska, east). The missing side is
      // the path boundary; this is classification, never an event witness.
      const first = path.direction === LOOP_DIRECTION
        ? served.find(s => s.stop.id === path.stops?.[0])?.s ?? 0 : served[0].s;
      const last = path.direction === LOOP_DIRECTION
        ? served.find(s => s.stop.id === path.stops?.at(-1))?.s ?? path.len : served[served.length - 1].s;
      for (const t of list) {
        t.betweenTrips = path.direction === LOOP_DIRECTION
          ? t.exitS >= first - LOOP_PLATFORM_M && t.entryS <= last + LOOP_PLATFORM_M
          : t.entryS <= first + LOOP_PLATFORM_M || t.exitS >= last - LOOP_PLATFORM_M;
      }
    }
    // An empty window is a catalogue fault (interleaved cores): refuse the
    // artefact here, once, rather than let a per-tick consumer meet it.
    for (const t of list) if (!(t.exitS > t.entryS)) throw new CrossingsArtefactError(`${path.id}: empty window at ${t.crossingId}`);
    return list;
  });

  /** Index of the last traversal whose window starts at or before s, or -1. */
  const lastStartingBy = (list: readonly CrossingTraversal[], s: number): number => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].entryS <= s) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  };

  const traversalAt = (pathIdx: number, s: number): CrossingTraversal | null => {
    const list = byPath[pathIdx];
    if (!list || !Number.isFinite(s)) return null;
    const i = lastStartingBy(list, s);
    if (i < 0) return null;
    const t = list[i];
    // Half-open, except that the path's own end belongs to a window that
    // reaches it (a terminus whose last node is a crossing member).
    const pathLen = net.paths[pathIdx].len;
    return s < t.exitS || (s === t.exitS && t.exitS >= pathLen) ? t : null;
  };
  const traversalsBetween = (pathIdx: number, fromS: number, toS: number): CrossingTraversal[] => {
    const list = byPath[pathIdx];
    if (!list || !Number.isFinite(fromS) || !Number.isFinite(toS)) return [];
    const lo = Math.min(fromS, toS);
    const hi = Math.max(fromS, toS);
    let i = Math.max(0, lastStartingBy(list, lo));
    const out: CrossingTraversal[] = [];
    const pathLen = net.paths[pathIdx].len;
    for (; i < list.length && list[i].entryS <= hi; i++) if (list[i].exitS > lo || (list[i].exitS === lo && lo >= pathLen)) out.push(list[i]);
    return out;
  };

  return {
    feedVersion: typeof w.feedVersion === 'string' ? w.feedVersion : '',
    graphHash: w.graphHash,
    crossings,
    byId: (id) => ids.get(id),
    crossingOfNode: (node) => ofNode.get(node),
    traversalsOnPath: (pathIdx) => byPath[pathIdx] ?? [],
    traversalAt,
    traversalsBetween,
    standOwner(pathIdx, fromS, toS) {
      const ahead = traversalAt(pathIdx, Math.max(fromS, toS));
      if (ahead) return ahead;
      const touched = traversalsBetween(pathIdx, fromS, toS);
      return touched.length > 0 ? touched[touched.length - 1] : null;
    },
    duplicateEdges,
  };
}

/**
 * Fetches /data/zet-crossings.json and decodes it against `net`. Null on
 * any failure -- a bad status, a network error, another version, another
 * rail graph -- so a caller keeps one fallback: no crossing identities, the
 * behaviour before this layer.
 */
export async function loadCrossings(net: GraphNetwork, fetchImpl: typeof fetch = fetch): Promise<CrossingIndex | null> {
  try {
    const res = await fetchImpl(CROSSINGS_PATH);
    if (!res.ok) return null;
    return decodeCrossings(await res.json(), net);
  } catch {
    return null;
  }
}
