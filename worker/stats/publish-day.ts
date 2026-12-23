// The nightly end of a day for the public statistics page: its file, the page's two files (the city, the app) and what
// the tram model has learned, in R2 (kajima-maps, stats/). HistoryDO calls this after the day's export, in a step of its
// own. The page is then served from R2 alone: no visitor's request reaches a database (worker/router.ts,
// docs/free-plan-budget.md).
import { dayApp, foldApp, isOpening, openingsIn, OPEN_SINCE, type CounterCell } from '../../shared/stats/app-facts';
import { foldCrossings } from '../../shared/stats/crossing-facts';
import type { DayFacts } from '../../shared/stats/day-facts';
import type { ModelFacts } from '../../shared/stats/model-facts';
import type { UsageFacts } from '../../shared/stats/usage-facts';
import type { NowFacts } from '../../shared/stats/now-facts';
import { dayTotals, foldPage, PAGE_DAYS, type AccuracyFacts, type DayTotals, type StoredDay } from '../../shared/stats/page-facts';
import type { ForecastAccuracy } from '../../shared/forecast-measurement';
import { DAY_MS } from '../../shared/motion/transit-history';
import type { Env } from '../env';
import { logError, logInfo } from '../log';
import { STATS_NOW } from './publish-now';

export const STATS_DAYS = 'stats/days/', STATS_PAGE = 'stats/page.json', STATS_APP = 'stats/app.json', STATS_MODEL = 'stats/model.json', STATS_CROSSINGS = 'stats/crossings.json';
/** Page openings of the days before OPEN_SINCE, kept where the public does not see them (kajima-recordings). */
export const VISITS_DAYS = 'private/stats/visits/';
const JSON_TYPE = { httpMetadata: { contentType: 'application/json; charset=utf-8' } };
/** Days whose own numbers of the app are still asked for: about 2,000 rows read each, so a whole month in one night. */
const FILL_DAYS = 30;
/** Days asked of Cloudflare's analytics in one night: well under the fifty outside requests a free invocation may make. */
const USAGE_A_NIGHT = 20;

/** Where a day's own numbers come from: TwinDO's accuracy rows and learned tables, MetricsDO's counters. */
export interface DaySources { accuracy(day: string): Promise<ForecastAccuracy>; counters(day: string): Promise<CounterCell[]>; model(): Promise<ModelFacts | null>; usage(day: string): Promise<UsageFacts | null> }

export function accuracyFacts(measured: ForecastAccuracy): AccuracyFacts[] {
  const by = new Map<number, AccuracyFacts>();
  for (const { horizon, graded, distanceBuckets: b, distanceSumM, signedCount, ahead50, behind50 } of measured.cells) {
    const facts = by.get(horizon) ?? { seconds: horizon, graded: 0, lt25: 0, lt50: 0, lt100: 0, sumM: 0, signed: 0, ahead50: 0, behind50: 0 };
    facts.graded += graded; facts.lt25 += b.lt25; facts.lt50 += b.lt50; facts.lt100 += b.lt100;
    facts.sumM += distanceSumM; facts.signed += signedCount; facts.ahead50 += ahead50; facts.behind50 += behind50;
    by.set(horizon, facts);
  }
  return [...by.values()].filter((f) => f.graded > 0).map((f) => ({ ...f, sumM: Math.round(f.sumM) })).sort((a, b) => a.seconds - b.seconds);
}

/** Adds what the day's file still lacks. Whether anything was added. `silent` holds the sources that failed tonight: they are not asked again for thirty days one after another. */
async function complete(env: Env, day: StoredDay, sources: DaySources, silent: Set<string>, asked: { usage: number }): Promise<boolean> {
  let added = false;
  if (!day.accuracy && !silent.has('accuracy')) {
    try {
      const accuracy = accuracyFacts(await sources.accuracy(day.day));
      if (accuracy.length) { day.accuracy = accuracy; added = true; }
    } catch (error) { silent.add('accuracy'); logError('stats_accuracy_missing', error, { day: day.day }); }
  }
  if (!day.app && !silent.has('counters')) {
    try {
      const cells = await sources.counters(day.day), app = dayApp(day.day, cells);
      if (app) { day.app = app; added = true; }
      const opened = openingsIn(cells);
      if (opened && day.day < OPEN_SINCE) await env.RECORDINGS?.put(`${VISITS_DAYS}${day.day}.json`, JSON.stringify(cells.filter((c) => isOpening(c.event))), { ...JSON_TYPE, customMetadata: { opened: String(opened) } });
    } catch (error) { silent.add('counters'); logError('stats_counters_missing', error, { day: day.day }); }
  }
  if (!day.usage && !silent.has('usage') && asked.usage < USAGE_A_NIGHT) {
    asked.usage++;
    try {
      const usage = await sources.usage(day.day);
      if (usage) { day.usage = usage; added = true; } else silent.add('usage');
    } catch (error) { silent.add('usage'); logError('stats_usage_missing', error, { day: day.day }); }
  }
  return added;
}

async function openedBefore(env: Env): Promise<number> {
  const kept = await env.RECORDINGS?.list({ prefix: VISITS_DAYS, include: ['customMetadata'] });
  return kept?.objects.reduce((n, o) => n + Number(o.customMetadata?.opened ?? 0), 0) ?? 0;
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
  const today: StoredDay = { ...facts }, state = await bucket.get(STATS_NOW).then((o) => o?.json<NowFacts>()).catch(() => null);
  if (state?.checks?.stored) today.stored = state.checks.stored;
  const silent = new Set<string>(), asked = { usage: 0 };
  await complete(env, today, sources, silent, asked);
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
  for (const name of [...totals.keys()].sort().reverse().slice(0, PAGE_DAYS)) {
    if (name === today.day) { days.push(today); totals.set(name, dayTotals(today)); continue; }
    const object = await bucket.get(keyOf(name)), day = object && await object.json<StoredDay>();
    if (!day || day.version !== 1) continue;
    let changed = totals.get(name) === null; // written by the backfill script, without the metadata
    if (day.day >= fillFrom && (!day.accuracy || !day.app || !day.usage)) changed = await complete(env, day, sources, silent, asked) || changed;
    if (changed) await put(day);
    totals.set(name, dayTotals(day));
    days.push(day);
  }
  const builtAt = new Date(now).toISOString();
  await bucket.put(STATS_PAGE, JSON.stringify(foldPage(days, [...totals.values()].filter((t) => t !== null), builtAt)), JSON_TYPE);
  await bucket.put(STATS_CROSSINGS, JSON.stringify(foldCrossings(days, builtAt)), JSON_TYPE);
  await bucket.put(STATS_APP, JSON.stringify(foldApp(days, await openedBefore(env), builtAt)), JSON_TYPE);
  try {
    const model = await sources.model();
    if (model?.speeds.length) await bucket.put(STATS_MODEL, JSON.stringify(model), JSON_TYPE);
  } catch (error) { logError('stats_model_missing', error); } // yesterday's stays
  logInfo('stats_published', { day: today.day, whole: today.complete, days: totals.size });
}
