// The rail network, loaded once for everything on the page that needs it: the live diagram, the map of crossings, the
// tram followed step by step and the directions of platforms. The lightweight page never asks for it.
import { toLonLat } from '../../../shared/motion/geo';
import { loadNetwork, mainShapes, type GraphNetwork } from '../../../shared/motion/network';

const TRAM = 0;
export interface Direction { next: string; ends: string[] }
let loading: Promise<GraphNetwork | null> | null = null;
export const railNetwork = (): Promise<GraphNetwork | null> => loading ??= loadNetwork(fetch, false);

const tramShapes = (net: GraphNetwork): number[] => [...net.routes].filter(([, r]) => r.type === TRAM).flatMap(([id]) => mainShapes(net, id));

/** Every tram line's usual track, lon and lat. */
export async function rails(): Promise<[number, number][][]> {
  const net = await railNetwork();
  if (!net) return [];
  return tramShapes(net).map((i) => net.shapes[i].pts.map(toLonLat));
}

/** Platform to where its trams go: the stop most lines continue to, and the termini. Read from the stops a line's timetable
 *  serves. A platform also lies next to the opposite track, so closeness to the rails would give it both directions. */
export async function directions(): Promise<Map<string, Direction>> {
  const net = await railNetwork(), found = new Map<string, { next: Map<string, number>; ends: Set<string> }>();
  if (!net) return new Map();
  const usual = new Set(tramShapes(net));
  for (const path of net.paths) {
    if (path.shape === null || !usual.has(path.shape)) continue;
    const served = path.served?.map((at) => net.stops[at.stop]) ?? [], end = served.at(-1);
    served.forEach((stop, i) => {
      const next = served[i + 1];
      if (!next || !end) return;
      const entry = found.get(stop.id) ?? { next: new Map<string, number>(), ends: new Set<string>() };
      entry.next.set(next.name, (entry.next.get(next.name) ?? 0) + 1);
      entry.ends.add(end.name);
      found.set(stop.id, entry);
    });
  }
  return new Map([...found].map(([id, { next, ends }]) => [id, { next: [...next].sort((a, b) => b[1] - a[1])[0][0], ends: [...ends] }]));
}
