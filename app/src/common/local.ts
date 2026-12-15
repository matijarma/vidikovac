// What the screen knows about its own corner of the city, derived from the
// open-tier teaser (stop-scoped: the vehicle pins near the stop, every
// route's delay row, the observation, the open city rows, the headlines)
// and the screen's stop. Pure functions over ModuleSnapshot[]: no fetch, no
// DOM, no clock of their own. Every function distinguishes "no snapshot
// yet" (loading), "the source is down" (unknown) and "the source answered
// and there is nothing" (a true empty), because a public screen that prints
// zero for an outage is lying (PRODUCT.md, principle 4).
import type { FeedItem, ModuleId, ModuleSnapshot } from '../../../worker/feed/schema';
import { zagrebIso } from '../../../worker/feed/time';
import { fillAttribution } from '../attribution';
import type { ScreenStop } from '../core/contracts';
import type { I18n } from '../i18n/i18n';
import { dist, toPlane } from '../../../shared/motion/geo';
import { distanceM } from '../../../shared/city/geo';
import { weatherObservationAt, weatherSnapshotAt } from '../../../shared/city/weather-freshness';
import { dataNumber, dataText } from '../panels/panel';
import { dayKey, fmtNumber, fmtTemp, sameZagrebDay } from './format';
import { fill, type CityStrings } from './strings';

export type SourceState = 'loading' | 'live' | 'stale' | 'down';

export function byModule(modules: readonly ModuleSnapshot[]): Partial<Record<ModuleId, ModuleSnapshot>> {
  const out: Partial<Record<ModuleId, ModuleSnapshot>> = {};
  for (const snapshot of modules) out[snapshot.module] = snapshot;
  return out;
}

export function sourceState(snapshot: ModuleSnapshot | undefined): SourceState {
  if (!snapshot) return 'loading';
  return snapshot.status;
}

/** Answering means a snapshot exists and its source is not down. */
export function isLive(snapshot: ModuleSnapshot | undefined): snapshot is ModuleSnapshot {
  return snapshot !== undefined && snapshot.status !== 'down';
}

// --- Weather ----------------------------------------------------------------

export interface WeatherNow {
  state: SourceState;
  /** '12,8 °C' or null when the observation has no reading. */
  temperature: string | null;
  condition: string;
  station: string;
  details: string[];
  /** The observation's own time, for its validity deadline; the wall never prints it (§12). */
  observedMs: number | null;
  attribution: string;
}

export function weatherNow(modules: readonly ModuleSnapshot[], strings: CityStrings, locale: string, now: number): WeatherNow {
  const snapshot = weatherSnapshotAt(byModule(modules)['dhmz-now'], now);
  const observation = snapshot?.items[0];
  const state = sourceState(snapshot);
  if (!snapshot || !observation || state === 'down') {
    return { state, temperature: null, condition: '', station: '', details: [], observedMs: null, attribution: snapshot?.attribution.text ?? '' };
  }
  const temp = dataNumber(observation, 'temp');
  const humidity = dataNumber(observation, 'humidity');
  const pressure = dataNumber(observation, 'pressure');
  const windSpeed = dataNumber(observation, 'windSpeed');
  const windDir = dataText(observation, 'windDir');
  const details: string[] = [];
  if (humidity !== null) details.push(fill(strings.weather.humidity, { value: fmtNumber(locale, humidity, 0) }));
  if (windSpeed !== null) {
    // Calm is exactly zero. A speed with no usable direction is still a speed;
    // a direction reads in the catalogue's compass words, as the app's does.
    const dir = compassLabel(windDir, strings);
    const speed = fmtNumber(locale, windSpeed, 1);
    details.push(windSpeed === 0 ? strings.weather.windCalm : dir ? fill(strings.weather.wind, { dir, speed }) : fill(strings.weather.windNoDir, { speed }));
  }
  if (pressure !== null) details.push(fill(strings.weather.pressure, { value: fmtNumber(locale, pressure, 0) }));
  const observedMs = Date.parse(weatherObservationAt(snapshot) ?? '');
  return {
    state,
    temperature: temp === null ? null : fmtTemp(locale, temp),
    condition: cleanCondition(dataText(observation, 'weather')),
    station: observation.title,
    details,
    observedMs: Number.isFinite(observedMs) ? observedMs : null,
    attribution: fillAttribution(snapshot.attribution, snapshot, observation),
  };
}

/** DHMZ's compass point (its XML carries English points; 'C' or a dash for
 *  none) as one of the eight compass words the app also uses, so the screen
 *  and the phone agree: a 16-point reading rounds to the nearest eighth. */
const COMPASS_DEG: Record<string, number> = {
  N: 0, NNE: 22.5, NE: 45, ENE: 67.5, E: 90, ESE: 112.5, SE: 135, SSE: 157.5,
  S: 180, SSW: 202.5, SW: 225, WSW: 247.5, W: 270, WNW: 292.5, NW: 315, NNW: 337.5,
};
const COMPASS8 = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

export function compassLabel(dir: string, strings: CityStrings): string {
  const key = dir.trim().toUpperCase();
  if (!key || key === 'C' || /^[-–—]+$/.test(key)) return '';
  const deg = COMPASS_DEG[key];
  if (deg === undefined) return '';
  return strings.weather.compass[COMPASS8[Math.round(deg / 45) % 8]!] ?? '';
}

// --- Time windows: what is current right now ---------------------------------

export type ItemWindow = 'active' | 'upcoming' | 'expired';

/** Where an item's own window puts `now`. No stated start or end reads as
 *  active (an undated warning is a warning), the rule the app's safety state
 *  and the no-JS /hitno page apply too. */
export function windowOf(item: Pick<FeedItem, 'at' | 'until'>, now: number): ItemWindow {
  const start = item.at ? Date.parse(item.at) : NaN;
  const end = item.until ? Date.parse(item.until) : NaN;
  if (Number.isFinite(start) && start > now) return 'upcoming';
  if (Number.isFinite(end) && end < now) return 'expired';
  return 'active';
}

const SEVERITY_RANK: Record<string, number> = { info: 0, minor: 1, moderate: 2, severe: 3, extreme: 4 };
const bySeverityThenStart = (a: FeedItem, b: FeedItem): number => {
  const rank = (SEVERITY_RANK[b.severity ?? 'info'] ?? 0) - (SEVERITY_RANK[a.severity ?? 'info'] ?? 0);
  return rank !== 0 ? rank : (a.at ? Date.parse(a.at) : 0) - (b.at ? Date.parse(b.at) : 0);
};
/** Warnings whose window includes now, most severe first; a down or missing snapshot gives none. */
export function activeWarnings(cap: ModuleSnapshot | undefined, now: number): FeedItem[] {
  return (isLive(cap) ? cap.items : []).filter((w) => windowOf(w, now) === 'active').sort(bySeverityThenStart);
}

/** DHMZ prints a lone dash for "no phenomenon": nothing to say, not a word. */
export function cleanCondition(value: string): string {
  return value.replace(/^[-–—]+$/, '').trim();
}
// --- The weather of the area: the nearest hourly station and DHMZ's radar (R3) ---

/** A dhmz-hourly step is wet by the module's own rule: a rain word, 0.2 mm or more, or a chance of 60 % or more
 *  (worker/feed/modules/dhmz-hourly.ts WET_MM and WET_PROBABILITY; the worker module is not imported into the wall). */
const HOURLY_WET_MM = 0.2;
const HOURLY_WET_PROBABILITY = 60;

export interface HourlyStep { item: FeedItem; at: number; until: number }

export function isWetStep(item: FeedItem): boolean {
  const precip = dataNumber(item, 'precip');
  const prob = dataNumber(item, 'prob');
  return dataText(item, 'weather') !== '' || (precip !== null && precip >= HOURLY_WET_MM) || (prob !== null && prob >= HOURLY_WET_PROBABILITY);
}

/**
 * The steps of the dhmz-hourly station nearest a place, in order of time: the weather of the area, so the station is the
 * nearest one whatever the circle (the rain row's rule; the inset, the dry spell and the hourly temperature read the same).
 */
export function nearestHourlySteps(snapshot: ModuleSnapshot | undefined, place: { lon: number; lat: number }): { station: string; steps: HourlyStep[] } | null {
  if (!snapshot || snapshot.status === 'down') return null;
  let station: string | null = null;
  let nearest = Infinity;
  for (const item of snapshot.items) {
    const name = dataText(item, 'station');
    if (item.kind !== 'forecast' || !name || item.geo?.type !== 'Point') continue;
    const [lon, lat] = item.geo.coordinates as number[];
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const d = distanceM(place, { lon: lon!, lat: lat! });
    if (d < nearest) { nearest = d; station = name; }
  }
  if (station === null) return null;
  const steps = snapshot.items
    .filter((item) => item.kind === 'forecast' && dataText(item, 'station') === station)
    .map((item) => ({ item, at: Date.parse(item.at ?? ''), until: Date.parse(item.until ?? '') }))
    .filter(({ at, until }) => Number.isFinite(at) && Number.isFinite(until) && until > at)
    .sort((a, b) => a.at - b.at || a.item.id.localeCompare(b.item.id));
  return { station, steps };
}

/** Calendar arithmetic in Zagreb, including month/year rollover and 23/25-hour days. */
export function forecastDayStart(at: number, days = 0, hour = 0): number {
  if (!Number.isFinite(at)) return Number.NaN;
  const [year, month, day] = dayKey(at).split('-').map(Number);
  return Date.parse(zagrebIso(year!, month!, day! + days, hour));
}

/** The same day word on the weather page and in its header fact. */
export function forecastDayWord(i18n: I18n, at: number, now: number): string {
  if (sameZagrebDay(at, now)) return i18n.t('city.say.today');
  if (sameZagrebDay(at, forecastDayStart(now, 1))) return i18n.t('city.say.tomorrow');
  const locale = i18n.getLocale();
  const word = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'Europe/Zagreb' }).format(at);
  return locale.startsWith('en') ? word : word.toLocaleLowerCase('hr');
}

export interface WaveDay { id: string; wave: 'heat' | 'cold'; level: number; at: number; until: number }

/** R3 D-G: only today's or yesterday's run, and only danger days inside that item's validity. */
export function waveDays(snapshot: ModuleSnapshot | undefined, now: number): WaveDay[] {
  if (!snapshot || snapshot.status === 'down' || !Number.isFinite(now)) return [];
  const out: WaveDay[] = [];
  const today = forecastDayStart(now);
  const yesterday = forecastDayStart(now, -1);
  for (const wave of ['heat', 'cold'] as const) {
    const item = snapshot.items.find(entry => entry.kind === 'forecast' && dataText(entry, 'wave') === wave);
    const first = Date.parse(item?.at ?? '');
    const end = Date.parse(item?.until ?? '');
    if (!item || !Number.isFinite(first) || !(end > now)
      || (!sameZagrebDay(first, today) && !sameZagrebDay(first, yesterday))) continue;
    const raw = dataText(item, 'levels');
    if (!/^[0-3](?:,[0-3])*$/.test(raw)) continue;
    raw.split(',').map(Number).forEach((level, i) => {
      const at = forecastDayStart(first, i);
      if (level === 0 || at < today || at >= end) return;
      out.push({ id: `dhmz-waves:${wave}:${dayKey(at)}`, wave, level, at,
        until: Math.min(forecastDayStart(at, 1), end) });
    });
  }
  return out;
}

/** Today's bio forecast only while its own interval holds, shared by the page and sentence. */
export function bioForecastToday(snapshot: ModuleSnapshot | undefined, now: number): FeedItem | undefined {
  if (!snapshot || snapshot.status === 'down' || !Number.isFinite(now)) return undefined;
  return snapshot.items.find(item => item.kind === 'forecast' && sameZagrebDay(item.at ?? '', now)
    && Date.parse(item.at ?? '') <= now && Date.parse(item.until ?? '') > now);
}

export interface RadarState { src: string; rainNear: boolean; atMs: number; untilMs: number }

/** The fresh radar item of the teaser (until > now, not down), as the inset and the row read it; null otherwise. */
export function radarNow(modules: readonly ModuleSnapshot[], now: number): RadarState | null {
  const snapshot = byModule(modules)['dhmz-radar'];
  if (!snapshot || snapshot.status === 'down') return null;
  let best: RadarState | null = null;
  for (const item of snapshot.items) {
    const epoch = /^dhmz-radar:(\d+)$/.exec(item.id)?.[1];
    const atMs = Date.parse(item.at ?? '');
    const untilMs = Date.parse(item.until ?? '');
    if (item.kind !== 'radar' || !epoch || !Number.isFinite(atMs) || !(untilMs > now) || atMs > now) continue;
    if (best && best.atMs >= atMs) continue;
    best = { src: `/api/radar/zagreb.png?v=${epoch}`, rainNear: item.data?.rainNear === true, atMs, untilMs };
  }
  return best;
}

// --- Closures ----------------------------------------------------------

function closureDistance(item: FeedItem, stop: ScreenStop): number | null {
  if (!item.geo) return null;
  const origin = toPlane(stop.lon, stop.lat);
  // A Polygon (the radar's square, R3) is measured by its outer ring.
  const coords = item.geo.type === 'Point' ? [item.geo.coordinates as number[]]
    : item.geo.type === 'Polygon' ? (item.geo.coordinates as number[][][])[0] ?? [] : (item.geo.coordinates as number[][]);
  let best: number | null = null;
  for (const [lon, lat] of coords) {
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const d = dist(toPlane(lon!, lat!), origin);
    if (best === null || d < best) best = d;
  }
  return best;
}

export interface ClosureAtDistance { item: FeedItem; distanceM: number | null }

/** Every closure whose window includes now, with its distance from the stop,
 *  nearest first (unknown distances last, in feed order). Ended and announced
 *  closures are not closures right now. */
export function closuresByDistance(snap: ModuleSnapshot | undefined, stop: ScreenStop | null, now: number): ClosureAtDistance[] {
  const items = isLive(snap) ? snap.items.filter((item) => item.kind === 'closure' && windowOf(item, now) === 'active') : [];
  const out = items.map((item) => ({ item, distanceM: stop ? closureDistance(item, stop) : null }));
  if (stop) out.sort((a, b) => (a.distanceM ?? Infinity) - (b.distanceM ?? Infinity));
  return out;
}
