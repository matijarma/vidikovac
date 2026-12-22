// What the app has learned about Zagreb's tram tracks by watching (shared/motion/learn.ts): how fast trams move on every
// stretch, how long they stand. Pure.
import { histogramCount, histogramMedian, mergeHistograms, parseKey, type Histogram, type LearnedAggregates } from '../motion/learn';

/** A stretch or a stop is told only from this many passages on. */
export const MIN_PASSAGES = 30;

export interface ModelFacts {
  version: 1;
  at: string;
  /** The rail graph the stretches are numbered in (zet-network.json graphHash). */
  graph: string;
  /** [stretch, km/h, passages]. */
  speeds: [number, number, number][];
  /** Everything the plans are made of. */
  learned: { stretches: number; passages: number; stops: number; stands: number; crossings: number; crossingPasses: number };
}

/** One histogram per place, over all hours and kinds of day. */
function places(table: Record<string, Histogram>): Map<string, Histogram> {
  const merged = new Map<string, Histogram>();
  for (const [key, counts] of Object.entries(table)) {
    const id = parseKey(key)?.id;
    if (id !== undefined) merged.set(id, merged.has(id) ? mergeHistograms(merged.get(id)!, counts) : counts);
  }
  return merged;
}

export function modelFacts(learned: LearnedAggregates, net: { graphHash: string; edges: readonly { len: number }[] }, at: string): ModelFacts {
  const stretches = places(learned.edges), stands = places(learned.stops), passes = new Map<string, number>();
  for (const [key, n] of Object.entries(learned.nodePasses)) { const id = parseKey(key)?.id; if (id !== undefined) passes.set(id, (passes.get(id) ?? 0) + n); }
  const speeds: ModelFacts['speeds'] = [];
  for (const [id, counts] of stretches) {
    const n = histogramCount(counts), seconds = histogramMedian(counts), edge = net.edges[Number(id)];
    if (n >= MIN_PASSAGES && seconds && edge) speeds.push([Number(id), Math.round((36 * edge.len) / seconds) / 10, n]);
  }
  const total = (tables: Iterable<Histogram>): number => [...tables].reduce((n, h) => n + histogramCount(h), 0);
  return { version: 1, at, graph: net.graphHash, speeds: speeds.sort((a, b) => a[0] - b[0]),
    learned: { stretches: stretches.size, passages: total(stretches.values()), stops: stands.size, stands: total(stands.values()), crossings: passes.size, crossingPasses: [...passes.values()].reduce((a, b) => a + b, 0) } };
}
