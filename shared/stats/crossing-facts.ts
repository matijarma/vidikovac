// Every crossing on its own, for the statistics page: how long trams stand at it by hour, by the side they come from and
// by line. The whole days of page-facts.ts folded; an average that too few passages stand behind is left out.
import type { DayFacts, Waits } from './day-facts';
import { MIN_DAYS, WINDOW_DAYS } from './page-facts';

/** Passages a day, and the average seconds stood at least and at most. */
export type Wait = [passes: number, low: number, high: number];
export interface CrossingDetail { id: string; hours: (Wait | null)[]; from: [side: string, ...Wait][]; lines: [line: string, ...Wait][] }
export interface CrossingsFacts { version: 1; builtAt: string; days: number; crossings: CrossingDetail[] }

const MIN_PASSES = 700, MIN_PART = 40;

export function foldCrossings(all: readonly DayFacts[], builtAt: string): CrossingsFacts {
  const days = all.filter((d) => d.complete && d.waits).sort((a, b) => (a.day < b.day ? -1 : 1)).slice(-WINDOW_DAYS), sums = new Map<string, Record<'hours' | 'from' | 'lines', Map<string, Waits>>>();
  for (const day of days) for (const [id, waits] of Object.entries(day.waits!)) {
    let sum = sums.get(id);
    if (!sum) sums.set(id, sum = { hours: new Map(), from: new Map(), lines: new Map() });
    for (const by of ['hours', 'from', 'lines'] as const) for (const [key, w] of Object.entries(waits[by])) { const s = sum[by].get(key) ?? [0, 0, 0]; sum[by].set(key, [s[0] + w[0], s[1] + w[1], s[2] + w[2]]); }
  }
  const wait = ([n, low, high]: Waits): Wait => [Math.round((10 * n) / days.length) / 10, Math.round(low / n), Math.round(high / n)];
  const parts = (table: Map<string, Waits>): [string, ...Wait][] => [...table].filter(([, w]) => w[0] >= MIN_PART).map(([key, w]): [string, ...Wait] => [key, ...wait(w)]).sort((a, b) => b[2] + b[3] - a[2] - a[3]);
  const crossings = days.length < MIN_DAYS ? [] : [...sums].filter(([, s]) => [...s.from.values()].reduce((n, w) => n + w[0], 0) >= MIN_PASSES).map(([id, s]): CrossingDetail => ({
    id, hours: Array.from({ length: 24 }, (_, h) => { const w = s.hours.get(String(h)); return w && w[0] >= MIN_PART ? wait(w) : null; }), from: parts(s.from), lines: parts(s.lines) }));
  return { version: 1, builtAt, days: days.length, crossings: crossings.sort((a, b) => (a.id < b.id ? -1 : 1)) };
}
