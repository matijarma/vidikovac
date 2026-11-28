import {
  todayGapBounds, TRANSIT_TODAY_PARAMS, TRANSIT_TODAY_STALE_MS, TRANSIT_TODAY_VERSION,
  type PublicTransitToday, type TransitTodayReason,
} from '../../shared/statistika-v2-today';
import type { BoardingScope, TimeBounds } from '../../shared/transit-observations';
import { zagrebDay } from '../open/time';
import { zagrebMidnight } from '../twin/history-batch';
import { TransitQueryError } from './transit-query';

export function parseTransitToday(url: URL) {
  const params = url.searchParams;
  const keys = [...params.keys()];
  if (keys.some((k) => !(TRANSIT_TODAY_PARAMS as readonly string[]).includes(k)))
    throw new TransitQueryError('unknown-parameter');
  if (url.search.length > 1_024) throw new TransitQueryError('query-too-large');
  for (const key of TRANSIT_TODAY_PARAMS) {
    if (!params.has(key)) throw new TransitQueryError(`missing-${key}`);
    if (params.getAll(key).length > 1) throw new TransitQueryError(`duplicate-${key}`);
  }
  const platformId = params.get('platform')!, routeId = params.get('route')!;
  const direction = params.get('direction'), proxy = params.get('proxy'), mode = params.get('mode');
  if (!/^[A-Za-z0-9_.:-]{1,96}$/.test(platformId)) throw new TransitQueryError('invalid-platform');
  if (!/^[A-Za-z0-9_.:-]{1,96}$/.test(routeId)) throw new TransitQueryError('invalid-route');
  if (direction !== '0' && direction !== '1') throw new TransitQueryError('invalid-direction');
  if (proxy !== 'arrival' && proxy !== 'terminal-departure') throw new TransitQueryError('invalid-proxy');
  if (mode !== 'tram' && mode !== 'bus') throw new TransitQueryError('invalid-mode');
  const selection: BoardingScope = { mode, platformId, routeId, direction: direction === '0' ? 0 : 1, proxy };
  const cacheParams = new URLSearchParams(params);
  cacheParams.sort();
  return { selection, cacheParams };
}

export function transitTodayCivilWindow(nowMs: number) {
  const serviceDate = zagrebDay(new Date(nowMs));
  const fromMs = zagrebMidnight(serviceDate);
  const month = serviceDate.slice(0, 7);
  const utcMonth = new Date(fromMs).toISOString().slice(0, 7);
  return { serviceDate, fromMs, month, previousMonth: utcMonth === month ? null : utcMonth };
}

interface TodayEvidence {
  toMs: number;
  observedSinceMs: number | null;
  observedThroughMs: number | null;
  passageBounds: readonly TimeBounds[];
  scheduled: number | null;
  dwell: PublicTransitToday['dwell'];
  crossings: PublicTransitToday['crossings'];
  truncated: boolean;
}

export function buildTransitToday(selection: BoardingScope, nowMs: number,
  evidence: TodayEvidence | 'history-unavailable' | 'selection-unknown'): PublicTransitToday {
  const { serviceDate, fromMs } = transitTodayCivilWindow(nowMs);
  const base = { version: TRANSIT_TODAY_VERSION, generatedAtMs: nowMs, serviceDate,
    timeZone: 'Europe/Zagreb', provisional: true, selection } as const;
  if (typeof evidence === 'string') return {
    ...base, status: 'unavailable', reasons: [evidence], observedSinceMs: null, observedThroughMs: null,
    window: { fromMs, toMs: fromMs },
    passages: { observed: 0, scheduled: null, firstAtMs: null, lastAtMs: null, gaps: null },
    dwell: null, crossings: [], truncated: false,
  };

  const { toMs, observedSinceMs, observedThroughMs, passageBounds, scheduled, dwell, crossings, truncated } = evidence;
  const observed = passageBounds.length;
  const reasons: TransitTodayReason[] = [];
  if (observedSinceMs === null) reasons.push('no-observation-yet');
  if (observed === 0) reasons.push('no-passages-today');
  if (observed === 1) reasons.push('single-passage');
  if (observedThroughMs !== null && nowMs - observedThroughMs > TRANSIT_TODAY_STALE_MS) reasons.push('observation-stale');
  if (truncated) reasons.push('read-truncated');
  return {
    ...base, status: observed >= 2 ? 'ready' : 'collecting', reasons, observedSinceMs, observedThroughMs,
    window: { fromMs, toMs },
    passages: { observed, scheduled, firstAtMs: observed ? Math.min(...passageBounds.map((p) => p.lowerMs)) : null,
      lastAtMs: observed ? Math.max(...passageBounds.map((p) => p.upperMs)) : null, gaps: todayGapBounds(passageBounds) },
    dwell, crossings, truncated,
  };
}
