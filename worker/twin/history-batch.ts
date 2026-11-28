import type { HistoryCell } from '../../shared/motion/transit-history';
import type { BoardingScope, StopVisit } from '../../shared/transit-observations';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import { zagrebDate } from '../../shared/motion/episode-learning';

export interface HistoryCoverage {
  /** Missing means fleet-wide fallback; route-specific exposure takes precedence. */
  routeId?: string;
  fromMs: number;
  toMs: number;
  fresh: boolean;
  joined: boolean;
  /** Latest actual source stamp, never a receipt/header clock. */
  sourceThroughMs: number | null;
}
export interface HistoryBatch {
  version: 1;
  source: string;
  sequence: number;
  month: string;
  cells: HistoryCell[];
  visits: (StopVisit & { expectedKey?: string })[];
  coverage: HistoryCoverage[];
  expected: ExpectedBoardingOccurrence[];
}
export const HISTORY_BACKLOG_BATCHES = 64;
export const HISTORY_BATCH_BYTES = 192_000;
export const historyScopeKey = (s: BoardingScope) => JSON.stringify([s.platformId, s.routeId, s.direction, s.mode, s.proxy]);
export const historyMonth = (atMs: number) => zagrebDate(atMs).slice(0, 7);
export function historyMonths(fromMs: number, toMs: number): string[] {
  const out: string[] = [];
  let month = historyMonth(fromMs);
  const last = historyMonth(toMs - 1);
  while (month <= last) {
    out.push(month);
    const date = new Date(`${month}-01T12:00:00Z`);
    date.setUTCMonth(date.getUTCMonth() + 1);
    month = date.toISOString().slice(0, 7);
  }
  return out;
}

const CIVIL_HOUR = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zagreb', hour: '2-digit', hourCycle: 'h23' });
export const zagrebHour = (at: number) => Number(CIVIL_HOUR.format(at));
export function zagrebMidnight(day: string): number {
  const previous = Date.parse(day + 'T00:00:00Z') - 3 * 3_600_000;
  return previous + (24 - zagrebHour(previous)) * 3_600_000;
}
