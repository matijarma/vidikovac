// Position-forecast measurement, held in memory (rework L5). The grading itself
// (forecast-measure.ts) is unchanged; what changed is where its working state
// lives: the last few minutes of truth frames, the issues waiting to mature
// and the grading cursor are memory and the 2-minute checkpoint, and only the
// daily cohort rollups (forecast_daily) reach SQLite, once an hour and only the
// rows that moved.
//
// Every tick is one transaction, as it was in SQLite: a row-limit refusal
// anywhere leaves nothing of that tick behind. The rollups accumulate exactly
// as the per-tick read-modify-write did (the same cell objects, the same
// additions in the same order), so a day's body is byte-identical.
import {
  FORECAST_HORIZONS, FORECAST_METHOD, FORECAST_REPORT_MAX_AGE_MS, forecastAgeBand, forecastMaturesAt,
  type ForecastAccuracyCell, type ForecastCounts, type ForecastHorizon, type ForecastMode, type ForecastProvenance, type ForecastAccuracy,
} from '../../shared/forecast-measurement';
import { bucketOf } from '../../shared/motion/hindsight';
import { addCivilDays, isCivilDay, zagrebDay } from '../open/time';
import {
  TWIN_FORECAST_MODEL, forecastReportsByVehicle, gradeForecast, rawForecastFrame, sameForecastRelease, snapshotForecasts,
  type ForecastFrame, type ForecastGrade, type ForecastIssue, type IssuedVehicle,
} from './forecast-measure';
import type { Engine } from './engine';
import type { DecodedFeed } from './feed-decode';
import type { ZetRoutes } from '../feed/modules/zet-routes';
import type { TwinState } from './state';

export const FORECAST_SAMPLE_MS = 10_000;
export const FORECAST_DETAIL_KEEP_MS = 6 * 60 * 60_000;
export const FORECAST_DAILY_KEEP_DAYS = 90;
const TRUTH_KEEP_MS = forecastMaturesAt(60_000) + FORECAST_REPORT_MAX_AGE_MS;
const BODY_LIMIT_BYTES = 768 * 1024;

export function ensureForecastSchema(sql: SqlStorage): void {
  sql.exec('CREATE TABLE IF NOT EXISTS forecast_daily (mode TEXT NOT NULL, day TEXT NOT NULL, horizon INTEGER NOT NULL, provenance TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (mode, day, horizon, provenance))');
  sql.exec('CREATE INDEX IF NOT EXISTS forecast_daily_day ON forecast_daily (day)');
}

interface ForecastTick {
  issuedAtMs: number;
  frame: { feed: DecodedFeed; receivedAtMs: number } | null;
  state: TwinState;
  published: ReadonlySet<string>;
  engine: Engine | null;
  routes: ZetRoutes;
  releaseId: string | null;
  deploymentId: string | null;
}
type CellDimensions = Pick<ForecastAccuracyCell, 'reportAge' | 'route' | 'movement'>;
type DailyCell = CellDimensions & ForecastCounts;
type DailyCells = DailyCell[];

/** One forecast_daily row as memory holds it. */
interface DailyRow {
  mode: ForecastMode;
  day: string;
  horizon: number;
  provenance: string;
  cells: Map<string, DailyCell>;
  dirty: boolean;
}

export interface ForecastMemorySnapshot {
  truth: { receivedAtMs: number; body: string }[];
  issues: { slot: number; issuedAtMs: number; body: string }[];
  graded: [number, number][];
  latest: { slot: number; issuedAtMs: number } | null;
  /** Rows that moved since the last flush, in full. */
  daily: { mode: ForecastMode; day: string; horizon: number; provenance: string; body: string }[];
  prunedBefore: string | null;
}

function bodyOf(value: unknown): string {
  const body = JSON.stringify(value);
  if (new TextEncoder().encode(body).byteLength > BODY_LIMIT_BYTES) throw new Error('forecast-row-limit');
  return body;
}

function counts(): ForecastCounts {
  return { eligible: 0, graded: 0, ungradable: 0, reasons: { 'candidate-did-not-issue': 0, 'no-later-raw-gps-within-tolerance': 0 },
    distanceSumM: 0, distanceBuckets: { lt25: 0, lt50: 0, lt100: 0, lt200: 0, ge200: 0 },
    signedCount: 0, signedSumM: 0, ahead50: 0, behind50: 0 };
}

function cellKey(c: CellDimensions): string {
  return JSON.stringify([c.route, c.movement, c.reportAge]);
}

function addGrade(c: ForecastCounts, grade: ForecastGrade): void {
  c.eligible++;
  if ('reason' in grade) {
    c.ungradable++;
    c.reasons[grade.reason]++;
    return;
  }
  c.graded++;
  c.distanceSumM += grade.distanceM;
  c.distanceBuckets[bucketOf(grade.distanceM)]++;
  if (grade.signedM !== null) {
    c.signedCount++;
    c.signedSumM += grade.signedM;
    if (grade.signedM >= 50) c.ahead50++;
    if (grade.signedM <= -50) c.behind50++;
  }
}

function mergeCounts(to: ForecastCounts, from: ForecastCounts): void {
  for (const k of ['eligible', 'graded', 'ungradable', 'distanceSumM', 'signedCount', 'signedSumM', 'ahead50', 'behind50'] as const) to[k] += from[k];
  for (const k of Object.keys(to.reasons) as (keyof ForecastCounts['reasons'])[]) to.reasons[k] += from.reasons[k];
  for (const k of Object.keys(to.distanceBuckets) as (keyof ForecastCounts['distanceBuckets'])[]) to.distanceBuckets[k] += from.distanceBuckets[k];
}

const dailyKey = (mode: string, day: string, horizon: number, provenance: string) => JSON.stringify([mode, day, horizon, provenance]);
const cellsOf = (body: string) => new Map((JSON.parse(body) as DailyCells).map((c) => [cellKey(c), c]));

function oldestDailyDay(clock: number): string {
  return addCivilDays(zagrebDay(new Date(clock)), 1 - FORECAST_DAILY_KEEP_DAYS);
}

export class ForecastStore {
  /** Truth frames by receipt, oldest first, as stored JSON. */
  private truth: { receivedAtMs: number; body: string }[] = [];
  /** Issues not yet graded at every horizon, by slot. */
  private issues = new Map<number, { issuedAtMs: number; body: string }>();
  private graded = new Map<number, number>();
  private latest: { slot: number; issuedAtMs: number } | null = null;
  private daily = new Map<string, DailyRow>();
  /** The oldest day kept; days before it are already gone from SQLite. */
  private prunedBefore: string | null = null;

  constructor(private readonly sql: SqlStorage) {}

  /** A row as memory has it, read from SQLite on its first use in this life. */
  private row(mode: ForecastMode, day: string, horizon: number, provenance: string): DailyRow {
    const key = dailyKey(mode, day, horizon, provenance);
    let row = this.daily.get(key);
    if (!row) {
      const stored = this.sql.exec<{ body: string }>('SELECT body FROM forecast_daily WHERE mode = ? AND day = ? AND horizon = ? AND provenance = ?',
        mode, day, horizon, provenance).toArray()[0];
      row = { mode, day, horizon, provenance, cells: stored ? cellsOf(stored.body) : new Map(), dirty: false };
      this.daily.set(key, row);
    }
    return row;
  }

  /** One tick's measurement. Throws (and changes nothing) where the SQLite transaction would have rolled back. */
  collect(input: ForecastTick): void {
    const clock = input.issuedAtMs;
    const release = { releaseId: input.releaseId, feedVersion: input.engine?.index.feedVersion ?? null,
      graphHash: input.engine?.net.graphHash || null };
    const provenance: ForecastProvenance = { ...release, measurementVersion: FORECAST_METHOD,
      modelVersion: TWIN_FORECAST_MODEL, deploymentId: input.deploymentId };

    // Staged writes: applied only if the whole tick succeeds.
    let truthInsert: { receivedAtMs: number; body: string } | null = null;
    let issueInsert: { slot: number; issuedAtMs: number; body: string } | null = null;
    const graded = new Map(this.graded);
    const touched = new Map<string, DailyRow>();
    const stagedRow = (mode: ForecastMode, day: string, horizon: number, provenanceText: string): DailyRow => {
      const key = dailyKey(mode, day, horizon, provenanceText);
      let row = touched.get(key);
      if (!row) {
        const live = this.row(mode, day, horizon, provenanceText);
        row = { ...live, cells: new Map([...live.cells].map(([k, c]) => [k, structuredClone(c)])) };
        touched.set(key, row);
      }
      return row;
    };

    const frame = input.frame === null ? null : rawForecastFrame(input.frame.feed, input.frame.receivedAtMs, input.engine, input.routes, release);
    const latestIssue = this.latest;
    const slot = input.frame === null ? null : Math.floor(input.frame.receivedAtMs / FORECAST_SAMPLE_MS);
    const shouldIssue = frame !== null && frame.reports.length > 0 && slot !== null && (latestIssue === null || slot > latestIssue.slot && clock >= latestIssue.issuedAtMs);
    let cachedFrames: ForecastFrame[] | undefined;
    const loadReports = () => cachedFrames ??= [...this.truth, ...(truthInsert ? [truthInsert] : [])]
      .sort((a, b) => a.receivedAtMs - b.receivedAtMs).map((t) => JSON.parse(t.body) as ForecastFrame);

    if (input.frame !== null && frame !== null && frame.reports.length > 0) {
      // Prepare this issue before storing the frame as possible truth. The
      // same frame can grade earlier issues, but it cannot see itself as history.
      const issue = shouldIssue ? snapshotForecasts(frame, forecastReportsByVehicle(loadReports(), provenance), input.state, input.published,
        clock, input.frame.receivedAtMs, provenance, input.engine) : null;
      const body = bodyOf(frame);
      // Only persisted evidence can grade, including on a replay of the same receipt.
      if (!this.truth.some((t) => t.receivedAtMs === input.frame!.receivedAtMs)) {
        truthInsert = { receivedAtMs: input.frame.receivedAtMs, body };
        cachedFrames?.push(frame);
      }
      if (slot !== null && issue !== null && issue.vehicles.length > 0) {
        if (this.issues.has(slot)) throw new Error('forecast-issue-exists');
        issueInsert = { slot, issuedAtMs: clock, body: bodyOf(issue) };
      }
    }

    const reportsByRelease = new Map<string, ReturnType<typeof forecastReportsByVehicle>>();
    for (const h of FORECAST_HORIZONS) {
      const last = graded.get(h) ?? -1;
      const threshold = clock - forecastMaturesAt(h * 1000);
      const due = [...this.issues.entries()].filter(([s, row]) => s > last && row.issuedAtMs < threshold).sort(([a], [b]) => a - b);
      for (const [dueSlot, row] of due) {
        const issue = JSON.parse(row.body) as ForecastIssue;
        const issueRelease = issue.provenance;
        const key = JSON.stringify([issueRelease.releaseId, issueRelease.feedVersion, issueRelease.graphHash]);
        let reports = reportsByRelease.get(key);
        if (!reports) reportsByRelease.set(key, reports = forecastReportsByVehicle(loadReports(), issueRelease));
        const geometry = sameForecastRelease(provenance, issueRelease) && issueRelease.graphHash !== null ? input.engine : null;
        const grades = issue.vehicles.map(v => gradeForecast(issue.issuedAtMs, v, h, reports.get(v.vehicle) ?? [], geometry));
        bodyOf(grades);
        graded.set(h, dueSlot);
        this.rollup(stagedRow, issue, h, grades);
      }
    }

    // Commit, then expire after grading, so an outage and restart count as
    // missing only where they actually lost truth.
    if (truthInsert) {
      this.truth.push(truthInsert);
      this.truth.sort((a, b) => a.receivedAtMs - b.receivedAtMs);
    }
    if (issueInsert) {
      this.issues.set(issueInsert.slot, { issuedAtMs: issueInsert.issuedAtMs, body: issueInsert.body });
      this.latest = { slot: issueInsert.slot, issuedAtMs: issueInsert.issuedAtMs };
    }
    this.graded = graded;
    for (const [key, row] of touched) this.daily.set(key, row);

    const expiredSlot = Math.floor((clock - FORECAST_DETAIL_KEEP_MS) / FORECAST_SAMPLE_MS);
    const allGraded = Math.min(...FORECAST_HORIZONS.map((h) => this.graded.get(h) ?? -1));
    for (const s of [...this.issues.keys()]) if (s < expiredSlot || s <= allGraded) this.issues.delete(s);
    if (this.latest && this.latest.slot < expiredSlot) this.latest = null;
    for (const [h, s] of [...this.graded]) if (s < expiredSlot) this.graded.delete(h);
    this.truth = this.truth.filter((t) => t.receivedAtMs >= clock - TRUTH_KEEP_MS);
    const oldest = oldestDailyDay(clock);
    for (const [key, row] of [...this.daily]) if (row.day < oldest) this.daily.delete(key);
  }

  private rollup(rowOf: (mode: ForecastMode, day: string, horizon: number, provenance: string) => DailyRow, issue: ForecastIssue, horizon: ForecastHorizon, grades: readonly ForecastGrade[]): void {
    const day = zagrebDay(new Date(issue.issuedAtMs));
    const provenance = JSON.stringify(issue.provenance);
    for (const mode of ['tram', 'bus'] as const) {
      const vehicleGrades = issue.vehicles.flatMap((v, i): [IssuedVehicle, ForecastGrade][] => v.mode === mode ? [[v, grades[i]]] : []);
      if (vehicleGrades.length === 0) continue;
      const row = rowOf(mode, day, horizon, provenance);
      for (const [v, grade] of vehicleGrades) {
        const dimensions = { route: v.route, movement: v.movement, reportAge: forecastAgeBand(v.reportAgeMs) };
        const key = cellKey(dimensions);
        let cell = row.cells.get(key);
        if (!cell) row.cells.set(key, cell = { ...dimensions, ...counts() });
        addGrade(cell, grade);
      }
      bodyOf([...row.cells.values()]);
      row.dirty = true;
    }
  }

  /** The rows that moved since the last flush, and the days past retention, to SQLite. Returns the statements that wrote. */
  flush(storage: DurableObjectStorage, nowMs: number): number {
    const dirty = [...this.daily.values()].filter((row) => row.dirty);
    const oldest = oldestDailyDay(nowMs);
    const prune = this.prunedBefore !== oldest;
    if (dirty.length === 0 && !prune) return 0;
    let writes = 0;
    storage.transactionSync(() => {
      for (const row of dirty) {
        storage.sql.exec(`INSERT INTO forecast_daily (mode, day, horizon, provenance, body) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (mode, day, horizon, provenance) DO UPDATE SET body = excluded.body`, row.mode, row.day, row.horizon, row.provenance,
          JSON.stringify([...row.cells.values()]));
        writes++;
      }
      if (prune) storage.sql.exec('DELETE FROM forecast_daily WHERE day < ?', oldest);
    });
    for (const row of dirty) row.dirty = false;
    this.prunedBefore = oldest;
    // Rows of days the grading can no longer reach are read again if ever needed.
    const yesterday = addCivilDays(zagrebDay(new Date(nowMs)), -1);
    for (const [key, row] of [...this.daily]) if (!row.dirty && row.day < yesterday) this.daily.delete(key);
    return writes;
  }

  /** The rows as SQLite holds them after a flush, with memory's unflushed rows over them; ordered like the table. */
  rows(): { mode: string; day: string; horizon: number; provenance: string; body: string }[] {
    const out = new Map<string, { mode: string; day: string; horizon: number; provenance: string; body: string }>();
    for (const row of this.sql.exec<{ mode: string; day: string; horizon: number; provenance: string; body: string }>(
      'SELECT mode, day, horizon, provenance, body FROM forecast_daily').toArray()) out.set(dailyKey(row.mode, row.day, row.horizon, row.provenance), { ...row });
    for (const [key, row] of this.daily) {
      if (row.cells.size === 0 && !row.dirty) continue;
      out.set(key, { mode: row.mode, day: row.day, horizon: row.horizon, provenance: row.provenance, body: JSON.stringify([...row.cells.values()]) });
    }
    return [...out.values()].sort((a, b) => a.mode.localeCompare(b.mode) || (a.day < b.day ? -1 : a.day > b.day ? 1 : 0) || a.horizon - b.horizon
      || (a.provenance < b.provenance ? -1 : a.provenance > b.provenance ? 1 : 0));
  }

  /** Read-only, independent of the live engine. No vehicle identifiers or
   *  coordinates leave the store. Keep modes separate even for operator reads. */
  readAccuracy(mode: ForecastMode, sinceDay: string, untilDay: string, clock: number): ForecastAccuracy {
    if (mode !== 'tram' && mode !== 'bus') throw new Error('invalid-forecast-mode');
    if (!isCivilDay(sinceDay) || !isCivilDay(untilDay) || sinceDay > untilDay) throw new Error('invalid-forecast-window');
    const daysWithEvidence = new Set<string>();
    const cells = new Map<string, ForecastAccuracyCell>();
    const retainedSince = oldestDailyDay(clock);
    const since = sinceDay < retainedSince ? retainedSince : sinceDay;
    const rows = new Map<string, { day: string; horizon: number; provenance: string; body: string }>();
    for (const row of this.sql.exec<{ day: string; horizon: number; provenance: string; body: string }>(
      'SELECT day, horizon, provenance, body FROM forecast_daily WHERE mode = ? AND day BETWEEN ? AND ?', mode, since, untilDay,
    ).toArray()) rows.set(dailyKey(mode, row.day, row.horizon, row.provenance), { ...row });
    for (const [key, row] of this.daily) {
      if (row.mode !== mode || row.day < since || row.day > untilDay || (row.cells.size === 0 && !row.dirty)) continue;
      rows.set(key, { day: row.day, horizon: row.horizon, provenance: row.provenance, body: JSON.stringify([...row.cells.values()]) });
    }
    const ordered = [...rows.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0) || a.horizon - b.horizon
      || (a.provenance < b.provenance ? -1 : a.provenance > b.provenance ? 1 : 0));
    for (const row of ordered) {
      const rowProvenance = JSON.parse(row.provenance) as ForecastProvenance;
      if (rowProvenance.measurementVersion !== FORECAST_METHOD) continue;
      daysWithEvidence.add(row.day);
      for (const cell of JSON.parse(row.body) as DailyCells) {
        const key = JSON.stringify([row.horizon, row.provenance, cellKey(cell)]);
        const existing = cells.get(key);
        if (existing === undefined) cells.set(key, { ...cell, ...rowProvenance, horizon: row.horizon as ForecastHorizon });
        else mergeCounts(existing, cell);
      }
    }
    return { mode, measurementVersion: FORECAST_METHOD, sinceDay, untilDay, daysWithEvidence: [...daysWithEvidence], cells: [...cells.values()] };
  }

  toJSON(): ForecastMemorySnapshot {
    return {
      truth: this.truth,
      issues: [...this.issues.entries()].map(([slot, row]) => ({ slot, ...row })),
      graded: [...this.graded.entries()],
      latest: this.latest,
      daily: [...this.daily.values()].filter((row) => row.dirty)
        .map((row) => ({ mode: row.mode, day: row.day, horizon: row.horizon, provenance: row.provenance, body: JSON.stringify([...row.cells.values()]) })),
      prunedBefore: this.prunedBefore,
    };
  }

  static fromJSON(sql: SqlStorage, saved: ForecastMemorySnapshot | null | undefined): ForecastStore {
    const store = new ForecastStore(sql);
    if (!saved) return store;
    store.truth = [...saved.truth].sort((a, b) => a.receivedAtMs - b.receivedAtMs);
    for (const issue of saved.issues) store.issues.set(issue.slot, { issuedAtMs: issue.issuedAtMs, body: issue.body });
    store.graded = new Map(saved.graded);
    store.latest = saved.latest;
    for (const row of saved.daily) {
      store.daily.set(dailyKey(row.mode, row.day, row.horizon, row.provenance), { ...row, cells: cellsOf(row.body), dirty: true });
    }
    store.prunedBefore = saved.prunedBefore;
    return store;
  }
}
