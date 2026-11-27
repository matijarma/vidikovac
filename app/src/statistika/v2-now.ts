// "Sada": the next departures of the selected platform, line and direction,
// from PublicArrivalRow fields only (no trip or vehicle identity exists on this
// wire, and none is read). The rules, per row and at the moment of drawing:
//   countdown    a fresh, registry-qualified operator/model forecast: the Worker
//                gave it minutes and a validUntilMs still ahead of now;
//   timetable    the timetable's own time, a clock and no countdown;
//   unqualified  a forecast the Worker did not qualify (no minutes): its
//                timetable time is shown, the forecast is not;
//   expired      a forecast whose validUntilMs has passed (failed polls, a tab
//                in the background): never drawn as current, its timetable
//                time stands in, marked, until fresh data arrives.
import type { PublicArrivalRow, PublicArrivals } from '../../../shared/statistika-v2';
import type { BoardingProxyKind } from '../../../shared/transit-observations';

/** How long a departure may lie in the past and still be listed (it may be at the platform). */
export const PAST_GRACE_MS = 60_000;
/** An answer older than this is announced as not fresh, whatever its rows say. */
export const ARRIVALS_STALE_MS = 60_000;
/** Polling interval while "Sada" is on screen and the tab is visible. */
export const ARRIVALS_POLL_MS = 20_000;
/** Redraw interval for countdowns and expiry between polls. */
export const ARRIVALS_TICK_MS = 10_000;

export type ArrivalKind = 'countdown' | 'timetable' | 'unqualified' | 'expired';

export interface ArrivalView {
  kind: ArrivalKind;
  routeName: string;
  headsign: string;
  proxy: BoardingProxyKind;
  source: PublicArrivalRow['source'];
  /** Whole minutes from now, countdown rows only. */
  minutes: number | null;
  /** The instant the row's clock shows (a forecast for countdown rows, the timetable otherwise). */
  clockMs: number;
  /** A generic cancellation marker without proof: the run stays listed, and says so. */
  cancellationUnconfirmed: boolean;
}

export function arrivalView(row: PublicArrivalRow, now: number): ArrivalView | null {
  const base = { routeName: row.routeName, headsign: row.headsign, proxy: row.proxy, source: row.source,
    cancellationUnconfirmed: Array.isArray(row.reasons) && row.reasons.includes('cancellation-unconfirmed') };
  if (row.source === 'timetable') {
    if (row.scheduledAtMs < now - PAST_GRACE_MS) return null;
    return { ...base, kind: 'timetable', minutes: null, clockMs: row.scheduledAtMs };
  }
  if (row.validUntilMs !== null && now >= row.validUntilMs) {
    if (row.scheduledAtMs < now - PAST_GRACE_MS) return null;
    return { ...base, kind: 'expired', minutes: null, clockMs: row.scheduledAtMs };
  }
  if (row.minutes === null || row.validUntilMs === null) {
    if (row.scheduledAtMs < now - PAST_GRACE_MS) return null;
    return { ...base, kind: 'unqualified', minutes: null, clockMs: row.scheduledAtMs };
  }
  if (row.atMs < now - PAST_GRACE_MS) return null;
  return { ...base, kind: 'countdown', minutes: Math.max(0, Math.floor((row.atMs - now) / 60_000)), clockMs: row.atMs };
}

/** The rows still worth listing, in the Worker's order. */
export function arrivalViews(arrivals: PublicArrivals, now: number): ArrivalView[] {
  const out: ArrivalView[] = [];
  for (const row of arrivals.rows) {
    const v = arrivalView(row, now);
    if (v) out.push(v);
  }
  return out;
}

export const SOURCE_LABEL: Record<PublicArrivalRow['source'], string> = {
  operator: 'prema ZET-u',
  model: 'naša procjena',
  timetable: 'vozni red',
};

export function whenText(v: ArrivalView): string {
  return v.kind === 'countdown' ? (v.minutes === 0 ? 'sada' : `za ${v.minutes} min`) : '';
}
