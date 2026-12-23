// One day of trams, boiled down from the tens of thousands of records HistoryDO keeps to a file of a few kilobytes:
// what the public statistics page is made of. HistoryDO runs this every night over its own store and
// scripts/backfill-day-facts.ts over the daily exports in R2; the same records give the same file.
//
// What the measurements can and cannot say:
// - ZET's public data lacks a fifth to a quarter of the timetabled trams, whole trams at a time. Nobody outside can
//   tell whether those did not run or were silent, so a day says how many were timetabled and how many were seen,
//   and nothing here is derived from the gap between two trams.
// - GPS comes every ten to thirty seconds, so an arrival, a departure and a wait are each known between two bounds.
//   Lateness uses the middle of a departure known to within a minute; waits and dwells keep both bounds.

/** Lateness histograms: half-minute steps from 10 minutes early to 20 minutes late, one open bin at each end. */
export const LATE_FROM_SEC = -600, LATE_STEP_SEC = 30, LATE_BINS = 62;
const MAX_BOUNDS_MS = 60_000;
/** Late beyond doubt: even the earliest possible departure is this much after the timetable's. Early likewise. */
export const SURELY_LATE_SEC = 300, SURELY_EARLY_SEC = 60;
/** The hours trams run in numbers, and how much of them must have been watched for a day to count as whole. */
export const SERVICE_FROM = 5, SERVICE_TO = 23;
const WATCHED_SHARE = 0.95, SEEN_SHARE = 0.5;
/** One reading of ZET's that comes late or not at all hides nothing: a pause this short counts as watched. */
const BLINK_MS = 60_000;

/** Sparse: [first bin, counts from it on]; an empty one is [0]. */
export type Histogram = number[];

export interface LineFacts { timetabled: number; seen: number; late: Histogram; surelyLate: number; surelyEarly: number; measured: number }
/** `dwell` is [measured, sum of the shortest, sum of the longest possible seconds]. */
export interface StopFacts { timetabled: number; seen: number; late: Histogram; dwell: [number, number, number] }
/** [passages, of them timed, sum of the shortest, sum of the longest possible seconds]. */
export type CrossingFacts = [number, number, number, number];
/** Timed passages, and the seconds they stood added up: at least and at most. */
export type Waits = [timed: number, low: number, high: number];
/** One crossing's waits by Zagreb hour, by the side trams come from (N, SW, ...) and by line. */
export interface CrossingWaits { hours: Record<string, Waits>; from: Record<string, Waits>; lines: Record<string, Waits> }

export interface DayFacts {
  version: 1;
  /** Zagreb civil day. */
  day: string;
  /** The day was watched practically throughout and the timetable matched what ran. Only such days enter an average. */
  complete: boolean;
  /** Minutes with live data between 5 and 23 h, of 1080; pauses under a minute are not counted out. */
  watchedMinutes: number;
  timetabled: number;
  seen: number;
  /** By Zagreb hour. */
  hours: { timetabled: number[]; seen: number[]; late: Histogram[]; waitLowSec: number[]; waitHighSec: number[] };
  late: Histogram;
  lines: Record<string, LineFacts>;
  stops: Record<string, StopFacts>;
  crossings: Record<string, CrossingFacts>;
  /** Not in files made before 23 December 2026. */
  waits?: Record<string, CrossingWaits>;
}

interface Bounds { lowerMs: number | null; upperMs: number | null }
export interface VisitLike {
  kind: string; routeId: string | null; platformId?: string; terminal?: string; status: string;
  arrival?: Bounds | null; departure?: Bounds | null; dwell?: { lowerSec: number | null; upperSec: number | null } | null; expectedKey?: string;
}
export interface ExpectedLike { key: string; scope: { platformId: string; routeId: string; proxy: string }; originalScheduledMs: number }
export interface CellLike {
  kind: string; entityId?: string; approachId?: string | null; routeId?: string; classification?: string | null; bucketStartMs: number; samples?: number;
  counts?: { complete: number; ambiguous: number }; lowerDurationSumSec?: number; finiteUpperDurationSumSec?: number | null;
}
export interface CoverageLike { routeId: string; fromMs: number; toMs: number; fresh: boolean | number }

const HOUR_MS = 3_600_000;
const hours = (): number[] => Array.from({ length: 24 }, () => 0);
const middle = (b: Bounds | null | undefined, widest = Infinity): number | null =>
  b && typeof b.lowerMs === 'number' && typeof b.upperMs === 'number' && b.upperMs - b.lowerMs <= widest ? (b.lowerMs + b.upperMs) / 2 : null;
export const lateBin = (seconds: number): number => Math.max(0, Math.min(LATE_BINS - 1, Math.floor((seconds - LATE_FROM_SEC) / LATE_STEP_SEC) + 1));

export function packHistogram(counts: ArrayLike<number>): Histogram {
  let first = 0, last = counts.length - 1;
  while (first < counts.length && !counts[first]) first++;
  if (first === counts.length) return [0];
  while (!counts[last]) last--;
  return [first, ...Array.from({ length: last - first + 1 }, (_, i) => counts[first + i])];
}
/** Adds a packed histogram into plain counts. */
export function addHistogram(into: number[], packed: Histogram): number[] {
  for (let i = 1; i < packed.length; i++) into[packed[0] + i - 1] += packed[i];
  return into;
}

/** 52 bits of a key's hash: a Map of them takes a third of the memory the 64-character keys would, and among a day's
 *  ninety thousand keys two alike turn up about once in a million days. */
const shortKey = (key: string): number => parseInt(key.slice(0, 13), 16);

interface LineCount { timetabled: number; seen: number; late: Uint32Array; surelyLate: number; surelyEarly: number; measured: number }
interface StopCount { timetabled: number; seen: number; late: Uint32Array; dwell: [number, number, number] }

/** Takes the day's records one at a time; `expected` ones before the visits that name them. */
export class DayFactsBuilder {
  private readonly scheduled = new Map<number, number>();
  private readonly lines = new Map<string, LineCount>();
  private readonly stops = new Map<string, StopCount>();
  private readonly crossings = new Map<string, CrossingFacts>();
  private readonly waits = new Map<string, CrossingWaits>();
  private readonly late = new Uint32Array(LATE_BINS);
  private readonly hourLate = Array.from({ length: 24 }, () => new Uint32Array(LATE_BINS));
  private readonly byHour = { timetabled: hours(), seen: hours(), waitLowSec: hours(), waitHighSec: hours() };
  private readonly hourNames = new Map<number, number>();
  private timetabled = 0;
  private seen = 0;
  private watchedMs = 0;
  private watchedUntil = Number.NEGATIVE_INFINITY;

  /** `junctions` are the crossings that count as crossings; terminus loops, where trams rest, do not. */
  constructor(private readonly day: string, private readonly zagrebHour: (ms: number) => number, private readonly junctions: ReadonlySet<string>) {}

  private hour(ms: number): number {
    const bucket = Math.floor(ms / HOUR_MS);
    let hour = this.hourNames.get(bucket);
    if (hour === undefined) this.hourNames.set(bucket, hour = this.zagrebHour(bucket * HOUR_MS));
    return hour;
  }
  private line(id: string): LineCount {
    let line = this.lines.get(id);
    if (!line) this.lines.set(id, line = { timetabled: 0, seen: 0, late: new Uint32Array(LATE_BINS), surelyLate: 0, surelyEarly: 0, measured: 0 });
    return line;
  }
  private stop(id: string): StopCount {
    let stop = this.stops.get(id);
    if (!stop) this.stops.set(id, stop = { timetabled: 0, seen: 0, late: new Uint32Array(LATE_BINS), dwell: [0, 0, 0] });
    return stop;
  }

  expected(e: ExpectedLike): void {
    if (e.scope.proxy !== 'arrival') return; // a departure from a terminus: the tram also arrives everywhere after it
    this.scheduled.set(shortKey(e.key), e.originalScheduledMs);
    this.timetabled++;
    this.byHour.timetabled[this.hour(e.originalScheduledMs)]++;
    this.line(e.scope.routeId).timetabled++;
    this.stop(e.scope.platformId).timetabled++;
  }

  visit(v: VisitLike): void {
    if (v.kind !== 'stop' || v.terminal !== 'none' || !v.platformId || !v.routeId) return;
    const arrived = middle(v.arrival);
    if (arrived === null) return;
    const line = this.line(v.routeId), stop = this.stop(v.platformId);
    this.seen++;
    this.byHour.seen[this.hour(arrived)]++;
    line.seen++;
    stop.seen++;
    if (v.status === 'complete' && typeof v.dwell?.lowerSec === 'number' && typeof v.dwell.upperSec === 'number') {
      stop.dwell[0]++;
      stop.dwell[1] += v.dwell.lowerSec;
      stop.dwell[2] += v.dwell.upperSec;
    }
    const left = middle(v.departure, MAX_BOUNDS_MS), due = v.expectedKey === undefined ? undefined : this.scheduled.get(shortKey(v.expectedKey));
    if (left === null || due === undefined) return;
    const bin = lateBin((left - due) / 1000);
    this.late[bin]++;
    this.hourLate[this.hour(due)][bin]++;
    line.late[bin]++;
    stop.late[bin]++;
    line.measured++;
    if (v.departure!.lowerMs! - due > SURELY_LATE_SEC * 1000) line.surelyLate++;
    if (due - v.departure!.upperMs! > SURELY_EARLY_SEC * 1000) line.surelyEarly++;
  }

  cell(c: CellLike): void {
    if (c.kind !== 'crossing-wait' || c.classification === 'terminal-layover' || !c.entityId || !this.junctions.has(c.entityId)) return;
    let crossing = this.crossings.get(c.entityId);
    if (!crossing) this.crossings.set(c.entityId, crossing = [0, 0, 0, 0]);
    const low = c.lowerDurationSumSec ?? 0, high = c.finiteUpperDurationSumSec ?? 0, hour = this.hour(c.bucketStartMs);
    crossing[0] += c.samples ?? 0;
    crossing[1] += (c.counts?.complete ?? 0) + (c.counts?.ambiguous ?? 0);
    crossing[2] += low;
    crossing[3] += high;
    this.byHour.waitLowSec[hour] += low;
    this.byHour.waitHighSec[hour] += high;
    const timed = (c.counts?.complete ?? 0) + (c.counts?.ambiguous ?? 0);
    if (!timed) return;
    let waits = this.waits.get(c.entityId);
    if (!waits) this.waits.set(c.entityId, waits = { hours: {}, from: {}, lines: {} });
    for (const [table, key] of [[waits.hours, String(hour)], [waits.from, c.approachId?.split(':')[1] ?? ''], [waits.lines, c.routeId ?? '']] as const) {
      if (!key) continue;
      const sum = table[key] ??= [0, 0, 0];
      sum[0] += timed; sum[1] += low; sum[2] += high;
    }
  }

  /** The fleet-wide slices only, in time order: when the app had live data at all. */
  coverage(c: CoverageLike): void {
    if (c.routeId !== '' || !c.fresh) return;
    const start = c.fromMs - this.watchedUntil <= BLINK_MS ? Math.min(c.fromMs, this.watchedUntil) : c.fromMs;
    this.watchedUntil = Math.max(this.watchedUntil, c.toMs);
    for (let from = start; from < c.toMs;) {
      const to = Math.min(c.toMs, (Math.floor(from / HOUR_MS) + 1) * HOUR_MS), hour = this.hour(from);
      if (hour >= SERVICE_FROM && hour < SERVICE_TO) this.watchedMs += to - from;
      from = to;
    }
  }

  finish(): DayFacts {
    const named = <T, U>(map: Map<string, T>, value: (v: T) => U): Record<string, U> =>
      Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, v]) => [key, value(v)]));
    const whole = (values: number[]) => values.map(Math.round);
    const watchedMinutes = Math.round(this.watchedMs / 60_000);
    return {
      version: 1, day: this.day,
      complete: watchedMinutes >= WATCHED_SHARE * (SERVICE_TO - SERVICE_FROM) * 60 && this.seen >= SEEN_SHARE * this.timetabled && this.seen > 0,
      watchedMinutes, timetabled: this.timetabled, seen: this.seen,
      hours: { timetabled: this.byHour.timetabled, seen: this.byHour.seen, late: this.hourLate.map(packHistogram),
        waitLowSec: whole(this.byHour.waitLowSec), waitHighSec: whole(this.byHour.waitHighSec) },
      late: packHistogram(this.late),
      lines: named(this.lines, (l) => ({ ...l, late: packHistogram(l.late) })),
      stops: named(this.stops, (s) => ({ ...s, late: packHistogram(s.late), dwell: whole(s.dwell) as StopFacts['dwell'] })),
      crossings: named(this.crossings, (c) => whole(c) as CrossingFacts),
      waits: named(this.waits, (w) => { const round = (t: Record<string, Waits>) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, whole(v) as Waits])); return { hours: round(w.hours), from: round(w.from), lines: round(w.lines) }; }),
    };
  }
}
