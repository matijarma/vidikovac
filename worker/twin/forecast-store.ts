// Per-receipt evidence and immutable issues/grades, independent of the planner
// state row. Only the daily cohort rollups are updated. The transaction makes
// each grade and its rollup one write, including across a cold restart.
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
  sql.exec(`CREATE TABLE IF NOT EXISTS forecast_issues (
    slot INTEGER PRIMARY KEY, issued_at INTEGER NOT NULL, body TEXT NOT NULL
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS forecast_truth (
    received_at INTEGER PRIMARY KEY, body TEXT NOT NULL
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS forecast_grades (
    horizon INTEGER NOT NULL, slot INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (horizon, slot)
  )`);
  sql.exec('CREATE INDEX IF NOT EXISTS forecast_grades_slot ON forecast_grades (slot)');
  sql.exec(`CREATE TABLE IF NOT EXISTS forecast_daily (
    mode TEXT NOT NULL, day TEXT NOT NULL, horizon INTEGER NOT NULL, provenance TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (mode, day, horizon, provenance)
  )`);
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
type DailyCells = (CellDimensions & ForecastCounts)[];
type IssueRow = { slot: number; body: string };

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

function rollup(sql: SqlStorage, issue: ForecastIssue, horizon: ForecastHorizon, grades: readonly ForecastGrade[]): void {
  const day = zagrebDay(new Date(issue.issuedAtMs));
  const provenance = JSON.stringify(issue.provenance);
  for (const mode of ['tram', 'bus'] as const) {
    const vehicleGrades = issue.vehicles.flatMap((v, i): [IssuedVehicle, ForecastGrade][] => v.mode === mode ? [[v, grades[i]]] : []);
    if (vehicleGrades.length === 0) continue;
    const old = sql.exec<{ body: string }>('SELECT body FROM forecast_daily WHERE mode = ? AND day = ? AND horizon = ? AND provenance = ?',
      mode, day, horizon, provenance).toArray()[0];
    const cells = new Map((old === undefined ? [] : JSON.parse(old.body) as DailyCells).map(c => [cellKey(c), c]));
    for (const [v, grade] of vehicleGrades) {
      const dimensions = { route: v.route, movement: v.movement, reportAge: forecastAgeBand(v.reportAgeMs) };
      const key = cellKey(dimensions);
      let cell = cells.get(key);
      if (!cell) cells.set(key, cell = { ...dimensions, ...counts() });
      addGrade(cell, grade);
    }
    sql.exec(`INSERT INTO forecast_daily (mode, day, horizon, provenance, body) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (mode, day, horizon, provenance) DO UPDATE SET body = excluded.body`, mode, day, horizon, provenance, bodyOf([...cells.values()]));
  }
}

export function collectForecasts(storage: DurableObjectStorage, input: ForecastTick): void {
  const sql = storage.sql;
  // Lazy on this branch so instrumenting an empty object does not mutate its
  // existing snapshot schema. Integration must register the four tables and
  // initialize the schema for new-profile captures before shipping the lane.
  const initialized = hasSchema(sql);
  if (!initialized && input.frame === null) return;
  const clock = input.issuedAtMs;
  const release = { releaseId: input.releaseId, feedVersion: input.engine?.index.feedVersion ?? null,
    graphHash: input.engine?.net.graphHash || null };
  const provenance: ForecastProvenance = { ...release, measurementVersion: FORECAST_METHOD,
    modelVersion: TWIN_FORECAST_MODEL, deploymentId: input.deploymentId };
  storage.transactionSync(() => {
    if (!initialized) ensureForecastSchema(sql);
    const frame = input.frame === null ? null : rawForecastFrame(input.frame.feed, input.frame.receivedAtMs, input.engine, input.routes, release);
    const latestIssue = sql.exec<{ slot: number; issued_at: number }>('SELECT slot, issued_at FROM forecast_issues ORDER BY slot DESC LIMIT 1').toArray()[0];
    const slot = input.frame === null ? null : Math.floor(input.frame.receivedAtMs / FORECAST_SAMPLE_MS);
    const shouldIssue = frame !== null && frame.reports.length > 0 && slot !== null && (latestIssue === undefined || slot > latestIssue.slot && clock >= latestIssue.issued_at);
    let cachedFrames: ForecastFrame[] | undefined;
    const loadReports = () => cachedFrames ??= sql.exec<{ body: string }>('SELECT body FROM forecast_truth ORDER BY received_at')
      .toArray().map(r => JSON.parse(r.body) as ForecastFrame);

    if (input.frame !== null && frame !== null && frame.reports.length > 0) {
      // Prepare this issue before storing the frame as possible truth. The
      // same frame can grade earlier issues, but it cannot see itself as history.
      const issue = shouldIssue ? snapshotForecasts(frame, forecastReportsByVehicle(loadReports(), provenance), input.state, input.published,
        clock, input.frame.receivedAtMs, provenance, input.engine) : null;
      const write = sql.exec('INSERT OR IGNORE INTO forecast_truth (received_at, body) VALUES (?, ?)', input.frame.receivedAtMs, bodyOf(frame));
      // Only persisted evidence can grade, including on a replay of the same receipt.
      if (write.rowsWritten > 0) cachedFrames?.push(frame);
      if (slot !== null && issue !== null && issue.vehicles.length > 0) {
        sql.exec('INSERT INTO forecast_issues (slot, issued_at, body) VALUES (?, ?, ?)', slot, clock, bodyOf(issue));
      }
    }

    const reportsByRelease = new Map<string, ReturnType<typeof forecastReportsByVehicle>>();
    for (const h of FORECAST_HORIZONS) {
      const last = sql.exec<{ slot: number | null }>('SELECT MAX(slot) AS slot FROM forecast_grades WHERE horizon = ?', h).one().slot;
      const due = sql.exec<IssueRow>('SELECT slot, body FROM forecast_issues WHERE slot > ? AND issued_at < ? ORDER BY slot',
        last ?? -1, clock - forecastMaturesAt(h * 1000)).toArray();
      for (const row of due) {
        const issue = JSON.parse(row.body) as ForecastIssue;
        const release = issue.provenance;
        const key = JSON.stringify([release.releaseId, release.feedVersion, release.graphHash]);
        let reports = reportsByRelease.get(key);
        if (!reports) reportsByRelease.set(key, reports = forecastReportsByVehicle(loadReports(), release));
        const geometry = sameForecastRelease(provenance, release) && release.graphHash !== null ? input.engine : null;
        const grades = issue.vehicles.map(v => gradeForecast(issue.issuedAtMs, v, h, reports.get(v.vehicle) ?? [], geometry));
        sql.exec('INSERT INTO forecast_grades (horizon, slot, body) VALUES (?, ?, ?)', h, row.slot, bodyOf(grades));
        rollup(sql, issue, h, grades);
      }
    }

    // Expire after grading, so an outage and restart count as missing only
    // where they actually lost truth. Ordinary clock progress bounds the
    // working truth set to about seven minutes.
    const expiredSlot = Math.floor((clock - FORECAST_DETAIL_KEEP_MS) / FORECAST_SAMPLE_MS);
    sql.exec('DELETE FROM forecast_grades WHERE slot < ?', expiredSlot);
    sql.exec('DELETE FROM forecast_issues WHERE slot < ?', expiredSlot);
    sql.exec('DELETE FROM forecast_truth WHERE received_at < ?', clock - TRUTH_KEEP_MS);
    sql.exec('DELETE FROM forecast_daily WHERE day < ?', oldestDailyDay(clock));
  });
}

function hasSchema(sql: SqlStorage): boolean {
  return sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'forecast_issues'").toArray().length > 0;
}

function oldestDailyDay(clock: number): string {
  return addCivilDays(zagrebDay(new Date(clock)), 1 - FORECAST_DAILY_KEEP_DAYS);
}

/** Read-only, independent of the live engine. No vehicle identifiers or
 * coordinates leave the store. Keep modes separate even for operator reads. */
export function readForecastAccuracy(sql: SqlStorage, mode: ForecastMode, sinceDay: string, untilDay: string, clock: number): ForecastAccuracy {
  if (mode !== 'tram' && mode !== 'bus') throw new Error('invalid-forecast-mode');
  if (!isCivilDay(sinceDay) || !isCivilDay(untilDay) || sinceDay > untilDay) throw new Error('invalid-forecast-window');
  const daysWithEvidence = new Set<string>();
  const cells = new Map<string, ForecastAccuracyCell>();
  const retainedSince = oldestDailyDay(clock);
  const since = sinceDay < retainedSince ? retainedSince : sinceDay;
  if (hasSchema(sql)) {
    for (const row of sql.exec<{ day: string; horizon: number; provenance: string; body: string }>(
      'SELECT day, horizon, provenance, body FROM forecast_daily WHERE mode = ? AND day BETWEEN ? AND ? ORDER BY day, horizon, provenance',
      mode, since, untilDay,
    )) {
      const provenance = JSON.parse(row.provenance) as ForecastProvenance;
      if (provenance.measurementVersion !== FORECAST_METHOD) continue;
      daysWithEvidence.add(row.day);
      for (const cell of JSON.parse(row.body) as DailyCells) {
        const key = JSON.stringify([row.horizon, row.provenance, cellKey(cell)]);
        const existing = cells.get(key);
        if (existing === undefined) cells.set(key, { ...cell, ...provenance, horizon: row.horizon as ForecastHorizon });
        else mergeCounts(existing, cell);
      }
    }
  }
  return { mode, measurementVersion: FORECAST_METHOD, sinceDay, untilDay, daysWithEvidence: [...daysWithEvidence], cells: [...cells.values()] };
}
