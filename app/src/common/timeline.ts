// The "U blizini" rows as the phone draws them (city/nearby-markup.ts): the
// rows app/src/city/nearby.ts selects, each one li with its time cell, the
// spine mark, the title and the sub. Probe contract (§15.6): li.nearby-row
// [data-id][data-kind][data-when|data-always][data-live][data-source] with
// .nearby-when (<time>), .nearby-title and .nearby-sub (present, and empty
// when the row has none); data-key duplicates data-id for reconcile.ts.
//
// Whole rows, whole words: nothing is cut with an ellipsis. When the list has
// more rows than its cap, whole rows are dropped: a later day's rows first,
// then the row of the lowest value (shared/kiosk/takt.ts, brief §5.2(a): its
// kind's base value times how near its moment is). First/last trams, the ZET
// notice, the first departure and one "uvijek" row are reserved (decision 27).
//
// Honesty by selection, not by caption (principle 5): a tracked departure is
// a blue countdown ("za 4 min") or a blue clock past the countdown horizon, a
// timetable departure a grey clock; no word says which.
import type { ArrivalRow } from '../../../shared/city/arrivals';
import { CLOCK_RANGE_TAIL, type NearbyKind, type NearbyRow, type NearbyTrain, railPlaceName } from '../city/nearby';
import { candidateValue, REVEAL_IMMINENT_MS, type TaktCandidate } from '../../../shared/kiosk/takt';
import type { I18n } from '../i18n/i18n';
import { escapeAttribute as a, escapeHtml as e } from '../ui/dom/escape';
import { kindOfRoute } from './exceptions';
import { clock, dayKey, dayMonth } from './format';
import { kBadge } from '../ui/badge';
import type { ExternalTextKind } from '../../../shared/kiosk/external-text';
import { vetExternal } from '../../../shared/kiosk/external-text-boundary';
import { optionalExternal } from './external';

/**
 * A row as the timeline reads it: the S5 NearbyRow, whose departure rows
 * carry their `arrival` (the line badge leads the title), and whose
 * `titleShort` / `subShort` are the shorter complete labels the selection
 * layer offers from the source's own words (an event's own title where a
 * machine brief stands in for it, the stop's shorter name, the venue without
 * the tram to it), never a cut.
 */
export type TimelineRow = NearbyRow & {
  arrival?: Pick<ArrivalRow, 'routeId' | 'routeName'>;
};

/** The trains a rail row carries, the first being the row's own; none on any other row. */
export function railTrains(row: NearbyRow): readonly NearbyTrain[] {
  return row.kind === 'rail' && row.detail?.kind === 'rail' ? row.detail.trains : [];
}

/** Past this many minutes a tracked departure shows a clock, as shared/city/arrivals.ts does. */
export const COUNTDOWN_HORIZON_MIN = 10;

/** A row with no moment: the "uvijek" row, the pharmacy at night. */
export function isTimeless(row: Valued): boolean {
  return row.always || row.atMs === null || !Number.isFinite(row.atMs);
}

/** A row as the value order reads it: structural, so any row with a nearby kind is one. */
type Valued = Pick<NearbyRow, 'id' | 'atMs' | 'always'> & { kind: NearbyKind; untilMs?: number; detail?: NearbyRow['detail'] };

/** A row this close to its moment (or under way) is imminent: the scheduler's own number (shared/kiosk/takt.ts, R2). */
const IMMINENT_MS = REVEAL_IMMINENT_MS;

/** Each row as a takt candidate (shared/kiosk/takt.ts, brief §5.2(a)): reserved are the first and last trams, the ZET
 *  notice, the first timeless row and the first departure; a fact under way (a closure, a road
 *  state, a cut under way, a place or an exhibition open now) stands by its end, a timeless row by nothing. */
export function rowCandidates<T extends Valued>(rows: readonly T[], now: number): Map<T, TaktCandidate> {
  const reserved = new Set<T>(rows.filter((row) => row.kind === 'first' || row.kind === 'last' || row.kind === 'notice'));
  const timeless = rows.find(isTimeless);
  if (timeless) reserved.add(timeless);
  const departure = rows.find((row) => row.kind === 'departure');
  if (departure) reserved.add(departure);
  const out = new Map<T, TaktCandidate>();
  for (const row of rows) {
    let atMs: number | undefined;
    let untilMs: number | undefined;
    if (isTimeless(row)) {
      atMs = undefined;
      untilMs = undefined;
    } else if (row.kind === 'closure' || row.kind === 'road' || cutUnderWay(row) || openNow(row)) {
      untilMs = row.atMs!;
    } else {
      atMs = row.atMs!;
      untilMs = row.untilMs;
    }
    const moment = atMs ?? untilMs;
    out.set(row, {
      id: row.id,
      kind: row.kind,
      ...(atMs !== undefined ? { atMs } : {}),
      ...(untilMs !== undefined ? { untilMs } : {}),
      reserved: reserved.has(row),
      imminent: moment !== undefined && moment <= now + IMMINENT_MS,
    });
  }
  return out;
}

/** A cut under way stands at its end (city/nearby.ts cutRows): it is now, not the day its end falls on. */
function cutUnderWay(row: Valued): boolean {
  return row.kind === 'cut' && row.untilMs !== undefined && row.atMs === row.untilMs;
}

/** A place open now, or an exhibition whose venue is open now: the row stands at its closing time. */
function openNow(row: Valued): boolean {
  return row.kind === 'open' || (row.kind === 'opening' && row.detail?.kind === 'exhibit' && row.detail.openNow);
}

/** A row about now, whatever day its time falls on: a train (a departure), a road state and a cut under way (their
 *  moment is their end, as a closure's), a place or an exhibition open now (its closing time). */
function aboutNow(row: NearbyRow): boolean {
  return row.kind === 'rail' || row.kind === 'road' || openNow(row) || cutUnderWay(row);
}

/**
 * The rows the list keeps, in their order: the reserved rows (rowCandidates; the first departure only when
 * `n > 0`), then the most valuable (byValue) up to `n`.
 */
export function fitRows<T extends NearbyRow>(rows: readonly T[], n: number, now?: number): T[] {
  if (rows.length <= n) return [...rows];
  const candidates = rowCandidates(rows, now ?? Number.NaN);
  const departure = rows.find((row) => row.kind === 'departure');
  const keep = new Set(rows.filter((row) => candidates.get(row)!.reserved && (row !== departure || n > 0)));
  for (const row of byValue(rows, now)) {
    if (keep.size >= n) break;
    keep.add(row);
  }
  return rows.filter((row) => keep.has(row));
}

/**
 * A timed row whose moment lies on a later Zagreb day than `now`: an opening or an event tomorrow, tomorrow's
 * sunrise. A closure is never later (its moment is its end, and the street is closed now), the first and last
 * trams are promises (decision 27), and a departure is the wall's first answer.
 */
export function onLaterDay(row: NearbyRow, now: number): boolean {
  if (isTimeless(row) || row.kind === 'departure' || row.kind === 'notice' || row.kind === 'closure' || row.kind === 'first' || row.kind === 'last' || aboutNow(row)) return false;
  return daysAhead(row.atMs!, now) >= 1;
}

/**
 * The row to drop when the rows do not fit, or null. Tomorrow before today (round 1, 24 Sep): the latest row for a
 * later day (onLaterDay) goes first, because at 20:35 the live wall showed one tram and two museums opening at 08:00
 * tomorrow while §11 lists the departures first and tomorrow's openings last. Then the value order (brief §5.2(a),
 * docs/reveal-2026-10-plan/R0.md §0.5 item 1): among the rows that are not reserved (rowCandidates: first/last
 * trams, the ZET notice, one timeless row and the first departure, owner decisions 10 and 27,
 * upgrade U1), the one with the lowest candidateValue (shared/kiosk/takt.ts: its kind's base value times how near its
 * moment is), a tie going to the row later in the list. Null when every row is reserved. Without `now` (older
 * callers) the later-day step is skipped and every row counts its base value.
 */
export function dropCandidate<T extends NearbyRow>(rows: readonly T[], now?: number): T | null {
  if (now !== undefined) {
    const later = rows.filter((row) => onLaterDay(row, now));
    if (later.length > 0) return later[later.length - 1]!;
  }
  const at = now ?? Number.NaN;
  const candidates = rowCandidates(rows, at);
  let drop: T | null = null;
  let lowest = Infinity;
  for (const row of rows) {
    const c = candidates.get(row)!;
    if (c.reserved) continue;
    const value = candidateValue(c, at, null);
    // A tie (within rounding) goes to the later row.
    if (value <= lowest + 1e-9) {
      drop = row;
      lowest = Math.min(lowest, value);
    }
  }
  return drop;
}

/**
 * `rows` from the most valuable to the least: the reserved rows first, then by value, the later-day rows last
 * (dropCandidate's order reversed). The estimate and the measured fit take the rows in this order.
 */
export function byValue<T extends NearbyRow>(rows: readonly T[], now?: number): T[] {
  let rest = [...rows];
  const drops: T[] = [];
  for (let drop = dropCandidate(rest, now); drop; drop = dropCandidate(rest, now)) {
    drops.push(drop);
    rest = rest.filter((row) => row !== drop);
  }
  return [...rest, ...drops.reverse()];
}

const WEEKDAY_HR = new Intl.DateTimeFormat('hr-HR', { timeZone: 'Europe/Zagreb', weekday: 'short' });
const WEEKDAY_EN = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zagreb', weekday: 'short' });

/** Whole Zagreb calendar days from `now` to `atMs` (0 today, 1 tomorrow). */
function daysAhead(atMs: number, now: number): number {
  const day = (ms: number): number => Date.parse(`${dayKey(ms)}T00:00:00Z`);
  return Math.round((day(atMs) - day(now)) / 86_400_000);
}

/**
 * The word over a row's time when it is not today: "sutra", then the short
 * weekday ("čet"). A departure and the evening's last departures are tonight
 * by definition (a 00:04 tram is not "sutra" at 23:50), and a closure's end
 * carries its own date.
 */
export function dayLabel(row: NearbyRow, now: number, i18n: I18n): string {
  if (isTimeless(row) || row.kind === 'departure' || row.kind === 'notice' || row.kind === 'last' || row.kind === 'closure' || aboutNow(row)) return '';
  const days = daysAhead(row.atMs!, now);
  if (days <= 0) return '';
  if (days === 1) return i18n.t('kiosk.say.tomorrow');
  return (i18n.getLocale().startsWith('en') ? WEEKDAY_EN : WEEKDAY_HR).format(new Date(row.atMs!));
}

/**
 * The row's time as the wall prints it: "uvijek"; a tracked departure inside
 * the horizon "sada" / "za 4 min"; a closure "do 18:00", or "do 25. 9." when
 * it ends on another day, "u tijeku" when its end is a rolling placeholder;
 * everything else its Zagreb clock time.
 */
export function timeLabel(row: NearbyRow, now: number, i18n: I18n): string {
  // A notice has no moment: its publish time in the time cell would read as an event then. ZET is credited instead.
  if (row.kind === 'notice') return i18n.t('kiosk.nearby.zetSays');
  if (isTimeless(row)) return i18n.t('kiosk.nearby.always');
  const atMs = row.atMs!;
  if (row.kind === 'departure' && row.live && atMs - now <= COUNTDOWN_HORIZON_MIN * 60_000) {
    const minutes = Math.max(0, Math.round((atMs - now) / 60_000));
    return minutes === 0 ? i18n.t('arrivals.now') : i18n.t('arrivals.inMinutes', { n: minutes });
  }
  // A rolling end (shared/city/closures.ts) is no end: the street is closed, "u tijeku".
  if (row.kind === 'closure' && row.endKnown === false) return i18n.t('kiosk.nearby.ongoing');
  const until = (end: number): string => `${i18n.t('kiosk.nearby.until')} ${daysAhead(end, now) === 0 ? clock(end) : dayMonth(end)}`;
  // DHMZ's radar sees rain near Zagreb now (R3): the row's moment is the image's, so the column says "sada".
  if (row.kind === 'rain' && row.detail?.kind === 'radar') return i18n.t('arrivals.now');
  if (row.kind === 'closure' || row.kind === 'road') return until(atMs);
  // A whole-day water cut has no hours to print; a cut under way says when it ends; a place open now when it closes.
  if (row.kind === 'cut' && row.detail?.kind === 'cut' && row.detail.allDay) return i18n.t('kiosk.say.allDay');
  if (cutUnderWay(row)) return until(row.untilMs!);
  if (openNow(row)) return `${i18n.t('kiosk.nearby.until')} ${clock(atMs)}`;
  return clock(atMs);
}

/**
 * Each field under the kind selectNearby vetted it with (app/src/city/nearby.ts),
 * never a name or an address as prose: "Petrinjska 50-52" is a house-number
 * range under `name`/`address` and phone-like under every prose kind. The
 * timeless rows are told apart by their ids ("always:heritage:…",
 * "always:story:…"); any other row keeps the prose reading.
 */
export function rowTextKinds(row: TimelineRow): { title: ExternalTextKind; sub: ExternalTextKind } {
  switch (row.kind) {
    case 'departure': return { title: 'headsign', sub: 'summary' };
    case 'notice': return { title: 'title', sub: 'summary' };
    case 'closure': return { title: 'name', sub: 'summary' };
    case 'event': return { title: 'title', sub: 'name' };
    case 'opening': return row.detail?.kind === 'exhibit' ? { title: 'title', sub: 'name' } : { title: 'name', sub: 'summary' };
    case 'pharmacy': return { title: 'title', sub: 'address' };
    case 'rail': return { title: 'headsign', sub: 'name' };
    case 'rain': return { title: 'title', sub: 'summary' };
    case 'cut': return { title: 'address', sub: 'summary' };
    case 'road': return { title: 'name', sub: 'summary' };
    case 'open': return { title: 'name', sub: 'summary' };
    case 'always':
      if (row.id.startsWith('always:heritage:')) return { title: 'name', sub: 'address' };
      if (row.id.startsWith('always:story:')) return { title: 'name', sub: 'register-text' };
      return { title: 'title', sub: 'summary' };
    default: return { title: 'title', sub: 'summary' };
  }
}

export function vettedTimelineRow(row: TimelineRow): boolean {
  const { title: kind, sub: subKind } = rowTextKinds(row);
  const sub = (value: string | undefined): boolean => {
    // Internally composed last/first boards contain several route/time pairs.
    // Validate the complete grammar and EACH external route, never mistake
    // "12 23:45" for a phone number or allow arbitrary prose under this kind.
    if ((row.kind === 'last' || row.kind === 'first') && value
      && /^(?:[A-Za-z0-9]{1,6} (?:[01]\d|2[0-3]):[0-5]\d)(?: · [A-Za-z0-9]{1,6} (?:[01]\d|2[0-3]):[0-5]\d)*$/u.test(value)) {
      return value.split(' · ').every(pair => vetExternal('headsign', pair.split(' ')[0], 'row') !== null);
    }
    // A cut's sub is our own words and our own clock range ("bez struje 08:00–14:00"): the words are read as prose,
    // the range by its grammar, never as a phone number.
    if (row.kind === 'cut' && value && CLOCK_RANGE_TAIL.test(value)) return optionalExternal(subKind, value.replace(CLOCK_RANGE_TAIL, ''));
    return optionalExternal(subKind, value);
  };
  return vetExternal(kind, row.title, 'row') !== null
    && optionalExternal(kind, row.titleShort)
    && sub(row.sub) && sub(row.subShort)
    && (!row.arrival || vetExternal('headsign', row.arrival.routeName, 'row') !== null)
    // The rail row's later trains print their destinations too (the line's cells, the phone's "zatim").
    && railTrains(row).every((train) => vetExternal('headsign', train.to, 'row') !== null);
}

/** A rail row drawn as a row: its later trains after "zatim" on the sub-line, "Glavni kolodvor · zatim 14:12 Dugo Selo, 14:20 Harmica". */
function railSub(row: NearbyRow, sub: string, i18n: I18n): string {
  const later = railTrains(row).slice(1);
  if (later.length === 0) return sub;
  const then = later.map((train) => `${clock(train.atMs)} ${railPlaceName(train.to)}`).join(', ');
  return `${sub ? `${sub} · ` : ''}${i18n.t('kiosk.nearby.zatim')} ${then}`;
}

/** One row's markup: time cell (the time, the day word under it), the spine mark, title and sub (always present, empty when there is none). */
export function rowMarkup(row: TimelineRow, now: number, i18n: I18n): string {
  if (!vettedTimelineRow(row)) return '';
  const timeless = isTimeless(row);
  const text = e(timeLabel(row, now, i18n));
  const iso = timeless ? '' : new Date(row.atMs!).toISOString();
  const attrs = [
    'class="nearby-row"',
    `data-id="${a(row.id)}"`,
    `data-key="${a(row.id)}"`,
    `data-kind="${a(row.kind)}"`,
    timeless ? 'data-always="1"' : `data-when="${iso}"`,
    row.live ? 'data-live="1"' : '',
    `data-source="${a(row.source)}"`,
  ].filter(Boolean).join(' ');
  const when = timeless ? `<span class="nearby-when">${text}</span>` : `<time class="nearby-when" datetime="${iso}">${text}</time>`;
  const day = dayLabel(row, now, i18n);
  // A train's badge is never a tram's or a bus's colour, whatever its route id reads in ZET's table.
  const badge = row.arrival?.routeName ? `${kBadge(row.arrival.routeName, row.kind === 'rail' ? 'other' : kindOfRoute(row.arrival.routeId))} ` : '';
  return `<li ${attrs}><span class="k-nearby-at">${when}${day ? `<span class="k-nearby-day">${e(day)}</span>` : ''}</span>`
    + `<span class="k-nearby-mark" aria-hidden="true"></span>`
    + `<span class="k-nearby-text"><span class="nearby-title">${badge}${e(row.title)}</span><span class="nearby-sub">${e(row.kind === 'rail' ? railSub(row, row.sub, i18n) : row.sub)}</span></span></li>`;
}
