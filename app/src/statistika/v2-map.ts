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

export function drawMap(net: Pick<Network, 'routes' | 'shapes'>, input: MapInput): SVGSVGElement | null {
  const selected = mainShapes(net, input.routeId).map((i) => net.shapes[i]?.pts ?? []).filter((p) => p.length > 1);
  const placed = input.points.map((p) => ({ ...p, xy: toPlane(p.lon, p.lat) }));
  const f = frameOf(selected, placed.map((p) => p.xy));
  if (!f) return null;
  const w = f.maxX - f.minX;
  const h = f.maxY - f.minY;
  const step = w / 400;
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
  const r = w / 55;
  const marks = placed.map((p) => {
    const x = (p.xy.x - f.minX).toFixed(0);
    const y = (f.maxY - p.xy.y).toFixed(0);
    if (p.kind === 'platform') {
      return svg('g', { class: 'sv-map-platform' }, svg('circle', { cx: x, cy: y, r: (r * 1.15).toFixed(0), class: 'sv-map-ring' }), svg('circle', { cx: x, cy: y, r: (r * 0.55).toFixed(0) }));
    }
    const label = p.ranks ?? '';
    return svg(
      'g',
      { class: p.ranks ? 'sv-map-crossing' : 'sv-map-crossing sv-map-unranked' },
      svg('circle', { cx: x, cy: y, r: (label.length > 2 ? r * 1.35 : r).toFixed(0) }),
      label ? svg('text', { x, y, 'font-size': (r * (label.length > 2 ? 0.95 : 1.15)).toFixed(0), 'text-anchor': 'middle', 'dominant-baseline': 'central' }, label) : '',
    );
  });
  return svg(
    'svg',
    { viewBox: `0 0 ${w.toFixed(0)} ${h.toFixed(0)}`, class: 'sv-map-svg', 'aria-hidden': 'true', focusable: 'false', preserveAspectRatio: 'xMidYMid meet' },
    svg('g', {}, ...others),
    svg('g', {}, ...mine),
    svg('g', {}, ...marks),
  );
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
