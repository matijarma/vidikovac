// The nightly end of a day for the public statistics page: its file and the page's file, in R2 (kajima-maps, stats/).
// HistoryDO calls this after the day's export, in a step of its own. The page is then served from R2 alone: no
// visitor's request reaches a database (worker/router.ts, docs/free-plan-budget.md).
import type { DayFacts } from '../../shared/stats/day-facts';
import { dayTotals, foldPage, PAGE_DAYS, type AccuracyFacts, type DayTotals, type EngineFacts, type StoredDay } from '../../shared/stats/page-facts';
import type { ForecastAccuracy } from '../../shared/forecast-measurement';
import { DAY_MS } from '../../shared/motion/transit-history';
import type { Env } from '../env';
import { logError, logInfo } from '../log';

export const STATS_DAYS = 'stats/days/', STATS_PAGE = 'stats/page.json';
/** Page openings by surface, kept where the public does not see them (kajima-recordings). */
export const VISITS_DAYS = 'private/stats/visits/';
const JSON_TYPE = { httpMetadata: { contentType: 'application/json; charset=utf-8' } };
/** Days whose own numbers of accuracy and machinery are still asked for: the twin keeps its rows this long at least. */
const FILL_DAYS = 30, FILLS_A_NIGHT = 10;

export interface CounterCell { event: string; dim1: string; dim2: string; count: number }
/** Where a day's own numbers come from: TwinDO's accuracy rows and MetricsDO's counters. */
export interface DaySources { accuracy(day: string): Promise<ForecastAccuracy>; counters(day: string): Promise<CounterCell[]> }

export function accuracyFacts(measured: ForecastAccuracy): AccuracyFacts[] {
  const by = new Map<number, AccuracyFacts>();
  for (const { horizon, graded, distanceBuckets: b } of measured.cells) {
    const facts = by.get(horizon) ?? { seconds: horizon, graded: 0, lt25: 0, lt50: 0, lt100: 0 };
    facts.graded += graded; facts.lt25 += b.lt25; facts.lt50 += b.lt50; facts.lt100 += b.lt100;
    by.set(horizon, facts);
  }
  return [...by.values()].filter((f) => f.graded > 0).sort((a, b) => a.seconds - b.seconds);
}

export function engineFacts(cells: readonly CounterCell[]): EngineFacts | null {
  const count = (wanted: (c: CounterCell) => boolean) => cells.reduce((n, c) => (wanted(c) ? n + c.count : n), 0);
  const requests = count((c) => c.event === 'twin_acquisition');
  if (!requests) return null;
  return { requests, frames: count((c) => c.event === 'twin_processing' && c.dim1 === 'accepted'),
    sources: [count((c) => c.event === 'source_fetch' && (c.dim2 === 'ok' || c.dim2 === 'partial')), count((c) => c.event === 'source_fetch')] };
}

export function visitFacts(cells: readonly CounterCell[]): Record<string, { opened: number; read: number }> {
  const out: Record<string, { opened: number; read: number }> = {};
  for (const { event, dim1, count } of cells) {
    if (event !== 'page_visible' && event !== 'page_engaged') continue;
    const surface = out[dim1] ??= { opened: 0, read: 0 };
    surface[event === 'page_visible' ? 'opened' : 'read'] += count;
  }
  return out;
}

/** Adds what the day's file still lacks. Whether anything was added. */
async function complete(env: Env, day: StoredDay, sources: DaySources): Promise<boolean> {
  let added = false;
  if (!day.accuracy) {
    try {
      const accuracy = accuracyFacts(await sources.accuracy(day.day));
      if (accuracy.length) { day.accuracy = accuracy; added = true; }
    } catch (error) { logError('stats_accuracy_missing', error, { day: day.day }); }
  }
  if (!day.engine) {
    try {
      const cells = await sources.counters(day.day), engine = engineFacts(cells);
      if (engine) { day.engine = engine; added = true; }
      const visits = visitFacts(cells);
      if (Object.keys(visits).length) await env.RECORDINGS?.put(`${VISITS_DAYS}${day.day}.json`, JSON.stringify(visits), JSON_TYPE);
    } catch (error) { logError('stats_counters_missing', error, { day: day.day }); }
  }
  return added;
}

const metadataOf = (t: DayTotals): Record<string, string> => ({ seen: String(t.seen), passes: String(t.passes), frames: String(t.frames) });
const totalsIn = (day: string, m: Record<string, string> | undefined): DayTotals | null =>
  m?.seen === undefined ? null : { day, seen: Number(m.seen), passes: Number(m.passes), frames: Number(m.frames) };

/** Writes `facts` and folds the newest PAGE_DAYS day files into the page's file; of the older ones only the listing is
 *  read, so the work stops growing after that. A day short of its own numbers gets them if they can be had by now, so a
 *  night that failed half-way heals on the next. */
export async function publishDay(env: Env, facts: DayFacts, sources: DaySources, now: number): Promise<void> {
  const bucket = env.MAPS;
  if (!bucket) throw new Error('stats: maps bucket unavailable');
  const keyOf = (day: string) => `${STATS_DAYS}${day}.json`;
  const put = (day: StoredDay) => bucket.put(keyOf(day.day), JSON.stringify(day), { ...JSON_TYPE, customMetadata: metadataOf(dayTotals(day)) });
  const today: StoredDay = { ...facts };
  await complete(env, today, sources);
  await put(today);

  const totals = new Map<string, DayTotals | null>();
  let cursor: string | undefined;
  do {
    const page: R2Objects = await bucket.list({ prefix: STATS_DAYS, include: ['customMetadata'], cursor });
    for (const { key, customMetadata } of page.objects) {
      const day = key.slice(STATS_DAYS.length, -'.json'.length);
      totals.set(day, totalsIn(day, customMetadata));
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  const days: StoredDay[] = [], fillFrom = new Date(now - FILL_DAYS * DAY_MS).toISOString().slice(0, 10);
  let fills = 0;
  for (const name of [...totals.keys()].sort().reverse().slice(0, PAGE_DAYS)) {
    if (name === today.day) { days.push(today); totals.set(name, dayTotals(today)); continue; }
    const object = await bucket.get(keyOf(name)), day = object && await object.json<StoredDay>();
    if (!day || day.version !== 1) continue;
    let changed = totals.get(name) === null; // written by the backfill script, without the metadata
    if (day.day >= fillFrom && (!day.accuracy || !day.engine) && fills < FILLS_A_NIGHT) {
      fills++;
      changed = await complete(env, day, sources) || changed;
    }
    if (changed) await put(day);
    totals.set(name, dayTotals(day));
    days.push(day);
  }
  await bucket.put(STATS_PAGE, JSON.stringify(foldPage(days, [...totals.values()].filter((t) => t !== null), new Date(now).toISOString())), JSON_TYPE);
  logInfo('stats_published', { day: today.day, whole: today.complete, days: totals.size });
}
