import type { TableSpec } from '../recovery/store';

/** Pinned layouts. Profile 3 captures only forecast_daily; the other three
 * tables are transient working state (at most six hours of grading lost). */
export const FORECAST_TABLE_SPECS: readonly TableSpec[] = [
  { name: 'forecast_issues', columns: [['slot', 'INTEGER', 0, 1], ['issued_at', 'INTEGER', 1, 0], ['body', 'TEXT', 1, 0]] },
  { name: 'forecast_truth', columns: [['received_at', 'INTEGER', 0, 1], ['body', 'TEXT', 1, 0]] },
  { name: 'forecast_grades', columns: [['horizon', 'INTEGER', 1, 1], ['slot', 'INTEGER', 1, 2], ['body', 'TEXT', 1, 0]] },
  { name: 'forecast_daily', columns: [['mode', 'TEXT', 1, 1], ['day', 'TEXT', 1, 2], ['horizon', 'INTEGER', 1, 3], ['provenance', 'TEXT', 1, 4], ['body', 'TEXT', 1, 0]] },
];

export function ensureForecastSchema(sql: SqlStorage): void {
  sql.exec('CREATE TABLE IF NOT EXISTS forecast_issues (slot INTEGER PRIMARY KEY, issued_at INTEGER NOT NULL, body TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS forecast_truth (received_at INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS forecast_grades (horizon INTEGER NOT NULL, slot INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (horizon, slot))');
  sql.exec('CREATE INDEX IF NOT EXISTS forecast_grades_slot ON forecast_grades (slot)');
  sql.exec('CREATE TABLE IF NOT EXISTS forecast_daily (mode TEXT NOT NULL, day TEXT NOT NULL, horizon INTEGER NOT NULL, provenance TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (mode, day, horizon, provenance))');
  sql.exec('CREATE INDEX IF NOT EXISTS forecast_daily_day ON forecast_daily (day)');
}
