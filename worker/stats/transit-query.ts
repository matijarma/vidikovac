import { STATISTIKA_V2, TRANSIT_BAND_HOURS, TRANSIT_DAY_CLASSES, TRANSIT_DEFAULT_DAYS, TRANSIT_REPORT_DAYS, TRANSIT_TIME_BANDS,
  type PublicTransitReport, type PublicTransitWindow, type TransitReportQuery, type TransitReportReason, type TransitSelection } from '../../shared/statistika-v2';
import type { TimeWindow } from '../../shared/transit-observations';
import { addCivilDays, zagrebDay } from '../open/time';

const HOUR_MS = 3_600_000;
const HOUR = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zagreb', hour: '2-digit', hourCycle: 'h23' });
export const TRANSIT_QUERY_PARAMS = ['days', 'day', 'band', 'platform', 'route', 'direction', 'proxy', 'mode', 'crossing'];

export class TransitQueryError extends Error {}

function choice<const T extends string>(key: string, value: string | null, options: readonly T[], fallback: T): T {
  if (value === null) return fallback;
  const match = options.find((v) => v === value);
  if (match === undefined) throw new TransitQueryError(`invalid-${key}`);
  return match;
}

/** Civil midnight uses the offset at midnight, not GTFS's noon-minus-12 clock. */
function midnight(day: string): number {
  const utc = Date.parse(day + 'T00:00:00Z');
  const previous = utc - 3 * HOUR_MS;
  return previous + (24 - Number(HOUR.format(previous))) * HOUR_MS;
}

export function parseTransitQuery(url: URL, now: Date) {
  if (url.search.length > 1_024) throw new TransitQueryError('query-too-large');
  const p = url.searchParams;
  for (const key of p.keys()) {
    if (!TRANSIT_QUERY_PARAMS.includes(key)) throw new TransitQueryError('unknown-parameter');
    if (p.getAll(key).length > 1) throw new TransitQueryError(`duplicate-${key}`);
  }
  const days = TRANSIT_REPORT_DAYS.find((d) => String(d) === (p.get('days') ?? String(TRANSIT_DEFAULT_DAYS)));
  if (days === undefined) throw new TransitQueryError('invalid-days');
  const dayClass = choice('day', p.get('day'), TRANSIT_DAY_CLASSES, 'all');
  const timeBand = choice('band', p.get('band'), TRANSIT_TIME_BANDS, 'day');
  const selection: TransitSelection = {};
  for (const [param, property] of [['platform', 'platformId'], ['route', 'routeId'], ['crossing', 'crossingId']] as const) {
    const value = p.get(param);
    if (value === null) continue;
    if (!/^[A-Za-z0-9_.:-]{1,96}$/.test(value)) throw new TransitQueryError(`invalid-${param}`);
    selection[property] = value;
  }
  if (p.has('mode')) selection.mode = choice('mode', p.get('mode'), ['tram', 'bus'], 'tram');
  if (p.has('proxy')) selection.proxy = choice('proxy', p.get('proxy'), ['arrival', 'terminal-departure'], 'arrival');
  if (p.has('direction')) selection.direction = choice('direction', p.get('direction'), ['0', '1'], '0') === '0' ? 0 : 1;

  const today = zagrebDay(now);
  const fromDay = addCivilDays(today, -days), throughDay = addCivilDays(today, -1);
  const fromMs = midnight(fromDay), toMs = midnight(today);
  const windows: TimeWindow[] = [];
  for (let day = fromDay, start = fromMs; day < today;) {
    const next = addCivilDays(day, 1), end = midnight(next);
    const weekday = new Date(day + 'T00:00:00Z').getUTCDay();
    const weekend = weekday === 0 || weekday === 6;
    if (dayClass === 'all' || (dayClass === 'weekend') === weekend) {
      if (timeBand === 'all') add(start, end);
      else if (end - start === 24 * HOUR_MS) {
        for (const [a, b] of TRANSIT_BAND_HOURS[timeBand]) add(start + a * HOUR_MS, start + b * HOUR_MS);
      } else {
        // Both physical hours named 02 survive the autumn fold; spring has no 02.
        for (let t = start; t < end; t += HOUR_MS) {
          const hour = Number(HOUR.format(t));
          if (TRANSIT_BAND_HOURS[timeBand].some(([a, b]) => hour >= a && hour < b)) add(t, t + HOUR_MS);
        }
      }
    }
    day = next;
    start = end;
  }
  function add(fromMs: number, toMs: number) {
    const last = windows.at(-1);
    if (last?.toMs === fromMs) last.toMs = toMs;
    else windows.push({ fromMs, toMs });
  }

  const query: TransitReportQuery = { fromMs, toMs, windows, resolution: 'day', ...selection };
  const window: PublicTransitWindow = { days, fromDay, throughDay, timeZone: 'Europe/Zagreb', dayClass, timeBand,
    fromMs, toMs, windows, resolution: query.resolution, completedDaysOnly: true };
  const cacheParams = new URLSearchParams({ through: throughDay, days: String(days), day: dayClass, band: timeBand });
  for (const [key, value] of [['platform', selection.platformId], ['route', selection.routeId], ['direction', selection.direction],
    ['proxy', selection.proxy], ['mode', selection.mode], ['crossing', selection.crossingId]] as const) {
    if (value !== undefined) cacheParams.set(key, String(value));
  }
  return { query, window, selection, cacheParams };
}

export function emptyTransitReport(parsed: ReturnType<typeof parseTransitQuery>, nowMs: number, status: 'collecting' | 'unavailable', reason: TransitReportReason): PublicTransitReport {
  const expectedBuckets = parsed.query.windows.reduce((sum, w) => sum + (w.toMs - w.fromMs) / HOUR_MS, 0);
  return { version: STATISTIKA_V2, status, reasons: [reason], generatedAtMs: nowMs, requested: parsed.query,
    window: parsed.window, selection: parsed.selection, activeProvenance: null,
    collected: { fromMs: null, toMs: null, persistedThroughMs: null },
    completeness: { expectedBuckets, availableBuckets: 0, provisionalBuckets: 0, unknownBuckets: expectedBuckets, truncated: false }, rows: [] };
}
