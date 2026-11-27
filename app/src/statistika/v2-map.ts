// "Na karti": where the selected platform and the report's crossings are.
// The lines come from the network artefact the app already ships
// (/data/zet-network.json, the routes' main shapes, decoded by
// shared/motion/network.ts); the points are the catalogue's own coordinates.
// Nothing is guessed: a crossing the catalogue cannot place is left off and
// counted in the caption. The map is a picture of positions only; the tables
// beside it hold every value, and the caption says so. Loaded with a dynamic
// import when the details come near, never in lightweight mode.
import { toPlane, type XY } from '../../../shared/motion/geo';
import { loadNetwork, mainShapes, type Network } from '../../../shared/motion/network';

export interface MapPoint {
  kind: 'platform' | 'crossing';
  label: string;
  /** The crossing's place(s) in the crossing table, "1" or "1, 3"; null when unranked. */
  ranks: string | null;
  lat: number;
  lon: number;
}

export interface MapInput {
  routeId: string;
  routeName: string;
  points: MapPoint[];
  /** Crossings in the report the catalogue gives no position for. */
  unplaced: number;
}

const SVG = 'http://www.w3.org/2000/svg';
/* An SVG builder for the lines; the marks are HTML (drawMap). */
const TRAM = 0;

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, ...children: (Node | string)[]): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  el.append(...children);
  return el;
}

interface Frame {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** The frame: the selected line and every placed point, padded, never narrower than 1.5 km. */
export function frameOf(lines: readonly (readonly XY[])[], points: readonly XY[]): Frame | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const take = (p: XY): void => {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  };
  for (const l of lines) for (const p of l) take(p);
  for (const p of points) take(p);
  if (!Number.isFinite(minX)) return null;
  const grow = (lo: number, hi: number): [number, number] => {
    const span = Math.max(hi - lo, 1500);
    const mid = (lo + hi) / 2;
    return [mid - span * 0.56, mid + span * 0.56];
  };
  [minX, maxX] = grow(minX, maxX);
  [minY, maxY] = grow(minY, maxY);
  return { minX, minY, maxX, maxY };
}

/** Every point at least `step` metres from the last one kept, both ends kept. */
function thin(pts: readonly XY[], step: number): XY[] {
  const out: XY[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= step) out.push(p);
  }
  const end = pts[pts.length - 1];
  if (end && out[out.length - 1] !== end) out.push(end);
  return out;
}

function pathData(pts: readonly XY[], f: Frame): string {
  return pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${(p.x - f.minX).toFixed(0)} ${(f.maxY - p.y).toFixed(0)}`).join('');
}

/** Keeps the frame between a wide strip and a near square, so the map reads on a phone and a wall alike. */
function shape(f: Frame): Frame {
  const w = f.maxX - f.minX;
  const h = f.maxY - f.minY;
  const cx = (f.minX + f.maxX) / 2;
  const cy = (f.minY + f.maxY) / 2;
  if (h > w * 0.75) return { minX: cx - h / 1.5, maxX: cx + h / 1.5, minY: f.minY, maxY: f.maxY };
  if (h < w * 0.45) return { minX: f.minX, maxX: f.maxX, minY: cy - w * 0.225, maxY: cy + w * 0.225 };
  return f;
}

/**
 * The lines as one SVG that scales with its box, the points as HTML marks laid
 * over it at the same proportional positions, so a mark keeps a readable size
 * on a phone and on a wall. The whole stage is hidden from assistive
 * technology: it shows positions only, and the caption and tables say the rest.
 */
export function drawMap(net: Pick<Network, 'routes' | 'shapes'>, input: MapInput): HTMLElement | null {
  const selected = mainShapes(net, input.routeId).map((i) => net.shapes[i]?.pts ?? []).filter((p) => p.length > 1);
  const placed = input.points.map((p) => ({ ...p, xy: toPlane(p.lon, p.lat) }));
  const framed = frameOf(selected, placed.map((p) => p.xy));
  if (!framed) return null;
  const f = shape(framed);
  const w = f.maxX - f.minX;
  const h = f.maxY - f.minY;
  const step = w / 500;
  const inFrame = (pts: readonly XY[]): boolean => pts.some((p) => p.x >= f.minX && p.x <= f.maxX && p.y >= f.minY && p.y <= f.maxY);
  const others: SVGPathElement[] = [];
  for (const [id, r] of net.routes) {
    if (r.type !== TRAM || id === input.routeId) continue;
    for (const i of mainShapes(net, id)) {
      const pts = net.shapes[i]?.pts;
      if (pts && pts.length > 1 && inFrame(pts)) others.push(svg('path', { d: pathData(thin(pts, step), f), class: 'sv-map-other' }));
    }
  }
  const mine = selected.map((pts) => svg('path', { d: pathData(thin(pts, step), f), class: 'sv-map-line' }));
  const stage = document.createElement('div');
  stage.className = 'sv-map-stage';
  stage.setAttribute('aria-hidden', 'true');
  stage.style.setProperty('aspect-ratio', `${w.toFixed(0)} / ${h.toFixed(0)}`);
  stage.append(svg('svg', { viewBox: `0 0 ${w.toFixed(0)} ${h.toFixed(0)}`, class: 'sv-map-svg', focusable: 'false', preserveAspectRatio: 'none' }, svg('g', {}, ...others), svg('g', {}, ...mine)));
  for (const p of placed) {
    const mark = document.createElement('span');
    mark.className = p.kind === 'platform' ? 'sv-map-mark sv-map-platform' : p.ranks ? 'sv-map-mark sv-map-crossing' : 'sv-map-mark sv-map-crossing sv-map-unranked';
    mark.style.setProperty('left', `${(((p.xy.x - f.minX) / w) * 100).toFixed(2)}%`);
    mark.style.setProperty('top', `${(((f.maxY - p.xy.y) / h) * 100).toFixed(2)}%`);
    if (p.kind === 'crossing' && p.ranks) mark.textContent = p.ranks;
    stage.append(mark);
  }
  return stage;
}

/**
 * Fetches the network once (the browser caches it) and draws into `slot`. The
 * slot is left out of the page entirely when the network cannot be read: the
 * tables already say everything the map would.
 */
let network: Promise<Network | null> | null = null;
export async function mountMap(slot: HTMLElement, input: MapInput, fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a)): Promise<void> {
  network ??= loadNetwork(fetchImpl, false);
  const net = await network;
  if (!slot.isConnected) return;
  const drawn = net ? drawMap(net, input) : null;
  const figure = slot.querySelector('[data-sv="map-figure"]');
  if (!drawn || !figure) {
    slot.remove();
    return;
  }
  figure.replaceChildren(drawn);
  slot.hidden = false;
}
