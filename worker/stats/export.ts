// Two CSV shapes over the same counter rows.
//
//   export.csv  raw rows for the operator: (day, hour, event, dim1, dim2, count).
//               Streamed page by page from MetricsDO.page (streamRawCsv), as is
//               /stats/data.json (streamRawJson): every row of the window, with
//               no row cap and never the whole window in memory at once.
//   grad.csv    the City variant from design section 3: (month, day, hour,
//               event, dim1, dim2, count), counts rounded to 5, cells under 10
//               folded into "ostalo", over_cap excluded (design: overflow is not
//               part of the City dataset), source_fetch excluded (it is an
//               operations signal reported separately in the reliability report),
//               and the engine's own measurements (twin_*, static_watch) excluded:
//               the City's set is about demand, and no person is in them. They
//               are shown exactly on the public page (worker/stats/public.ts).
//
// Folding is done in three passes so that no cell under CITY_MIN_CELL can ever
// appear: (1) sub-threshold cells lose their dimensions and merge into the
// hour's "ostalo" cell; (2) an "ostalo" cell still under threshold merges into
// the day's "ostalo" cell (hour left empty); (3) whatever is still under
// threshold is dropped. Days are never merged with each other. The public
// report (/statistika/) folds with the very same foldCells, so every number it
// shows about people is a sum of cells this file would publish. The route
// writes grad.csv from the cells MetricsDO.publicCells already folded (its
// `city` part) with cityCsvFromCells, which never folds again: a second fold
// over rounded cells would round and threshold twice.
import { LEGACY_FORECAST_METHOD } from '../../shared/forecast-measurement';
import { compareMetricText, type MetricsCoverage, type MetricsDailyRow, type MetricsRowKey, type MetricsRowPage } from '../metrics-rows';

export const RAW_COLUMNS = ['day', 'hour', 'event', 'dim1', 'dim2', 'count'] as const;
export const CITY_COLUMNS = ['month', 'day', 'hour', 'event', 'dim1', 'dim2', 'count'] as const;

export const CITY_EXCLUDED_EVENTS: ReadonlySet<string> = new Set([
  'over_cap',
  'source_fetch',
  'evaluation',
  'twin_tick', 'twin_acquisition', 'twin_processing', 'twin_measurement',
  'twin_hindsight',
  'twin_hindsight_sign',
  'twin_order',
  'twin_plan',
  'twin_history_dropped',
  'twin_history_refused',
  'twin_poll_backoff',
  'static_watch',
  // Page engagement (worker/engagement.ts) is not the City's demand set: it is
  // read only, folded per cohort, through MetricsDO.engagementCells.
  'page_visible',
  'page_engaged',
]);
export const CITY_MIN_CELL = 10;
export const CITY_ROUND_TO = 5;
export const OSTALO = 'ostalo';

export interface CityRow {
  month: string;
  day: string;
  /** '0'..'23', or '' for a cell folded to the whole day. */
  hour: string;
  event: string;
  dim1: string;
  dim2: string;
  count: number;
}

export function csvField(value: string | number): string {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(columns: readonly string[], rows: readonly (readonly (string | number)[])[]): string {
  const lines = [columns.map(csvField).join(',')];
  for (const r of rows) lines.push(r.map(csvField).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

export function rawCsv(rows: readonly MetricsDailyRow[]): string {
  return toCsv(
    RAW_COLUMNS,
    rows.map((r) => [r.day, r.hour, r.event, r.dim1, r.dim2, r.count]),
  );
}

type CellKey = string;

interface Cell {
  day: string;
  hour: string;
  event: string;
  dim1: string;
  dim2: string;
  count: number;
}

function key(c: Omit<Cell, 'count'>): CellKey {
  return `${c.day}|${c.hour}|${c.event}|${c.dim1}|${c.dim2}`;
}

function add(cells: Map<CellKey, Cell>, c: Cell): void {
  const k = key(c);
  const existing = cells.get(k);
  if (existing === undefined) cells.set(k, { ...c });
  else existing.count += c.count;
}

function hourSortKey(hour: string): number {
  return hour === '' ? 24 : Number(hour);
}

/** One counter cell before the fold: a row with the hour as text, the shape
 *  foldCells works in. */
export type FoldCell = Omit<CityRow, 'month'>;

/**
 * The three folding passes over already-aggregated cells: sub-threshold cells
 * lose their dimensions into the hour's "ostalo", what is still under the
 * threshold folds into the day's "ostalo" (hour ''), and what even that cannot
 * protect is dropped; the rest is rounded to CITY_ROUND_TO. An event keeps its
 * name through every pass, and days never merge.
 */
export function foldCells(input: Iterable<FoldCell>): CityRow[] {
  const cells = new Map<CellKey, Cell>();
  for (const c of input) add(cells, c);

  // Pass 1: sub-threshold cells fold into the hour's ostalo cell.
  const pass1 = new Map<CellKey, Cell>();
  for (const c of cells.values()) {
    if (c.count >= CITY_MIN_CELL) add(pass1, c);
    else add(pass1, { ...c, dim1: OSTALO, dim2: OSTALO });
  }

  // Pass 2: still under threshold -> the day's ostalo cell (hour '').
  const pass2 = new Map<CellKey, Cell>();
  for (const c of pass1.values()) {
    if (c.count >= CITY_MIN_CELL) add(pass2, c);
    else add(pass2, { ...c, hour: '', dim1: OSTALO, dim2: OSTALO });
  }

  // Pass 3: drop what could not be protected, round the rest.
  const out: CityRow[] = [];
  for (const c of pass2.values()) {
    if (c.count < CITY_MIN_CELL) continue;
    out.push({
      month: c.day.slice(0, 7),
      day: c.day,
      hour: c.hour,
      event: c.event,
      dim1: c.dim1,
      dim2: c.dim2,
      count: Math.round(c.count / CITY_ROUND_TO) * CITY_ROUND_TO,
    });
  }
  out.sort(
    (a, b) =>
      a.day.localeCompare(b.day) ||
      hourSortKey(a.hour) - hourSortKey(b.hour) ||
      a.event.localeCompare(b.event) ||
      a.dim1.localeCompare(b.dim1) ||
      a.dim2.localeCompare(b.dim2),
  );
  return out;
}

/** True for a row the City dataset may carry at all (before folding). */
export function isCityEligible(r: MetricsDailyRow): boolean {
  if (CITY_EXCLUDED_EVENTS.has(r.event)) return false;
  // Without a resolved screen, a failed scan cannot be attributed to a venue.
  return !(r.event === 'scan_fail' && r.dim2 === 'unattributed');
}

export function cityRows(rows: readonly MetricsDailyRow[]): CityRow[] {
  const cells: FoldCell[] = [];
  for (const r of rows) {
    if (!isCityEligible(r)) continue;
    cells.push({ day: r.day, hour: String(r.hour), event: r.event, dim1: r.dim1, dim2: r.dim2, count: r.count });
  }
  return foldCells(cells);
}

/** True for a cell foldCells could have published: an eligible event, at
 *  least CITY_MIN_CELL, a multiple of CITY_ROUND_TO. */
function isPublishedCell(c: CityRow): boolean {
  return (
    !CITY_EXCLUDED_EVENTS.has(c.event) &&
    !(c.event === 'scan_fail' && c.dim2 === 'unattributed') &&
    Number.isInteger(c.count) &&
    c.count >= CITY_MIN_CELL &&
    c.count % CITY_ROUND_TO === 0
  );
}

/**
 * grad.csv from cells that are ALREADY folded (MetricsDO.publicCells' `city`,
 * which is cityRows over every row of the window). Writes them as they are and
 * never folds again; a cell no fold could have produced is refused with a
 * throw rather than published, so a wrong caller fails closed.
 */
export function cityCsvFromCells(cells: readonly CityRow[]): string {
  for (const c of cells) if (!isPublishedCell(c)) throw new Error('city-cell-not-folded');
  return toCsv(
    CITY_COLUMNS,
    cells.map((r) => [r.month, r.day, r.hour, r.event, r.dim1, r.dim2, r.count]),
  );
}

/** grad.csv from raw rows: the fold, then {@link cityCsvFromCells}. */
export function cityCsv(rows: readonly MetricsDailyRow[]): string {
  return cityCsvFromCells(cityRows(rows));
}

// ---- the paged raw exports ---------------------------------------------------------

/** One page of raw rows after a cursor (null: the first page). The route binds
 *  it to MetricsDO.page for the window; tests hand in their own. */
export type RowPager = (after: MetricsRowKey | null) => Promise<MetricsRowPage>;

/** What the raw exports say about themselves besides the rows. */
export interface ExportWindow {
  days: number;
  since: string;
  today: string;
  /** When the export began, ISO 8601. */
  generatedAt: string;
  /** The Zagreb hour the export began in: that day's numbers are incomplete,
   *  and that hour's cells were still counting while the pages were read. */
  provisional: { day: string; hour: number };
}

/** The raw exports read the store in pages, each a separate read: rows of the
 *  open hour may have grown between pages. Not one atomic snapshot. */
export const EXPORT_CONSISTENCY = 'paged-as-read';

/** The additive HTTP headers export.csv carries (its columns stay RAW_COLUMNS). */
export function exportHeaders(w: ExportWindow): Record<string, string> {
  return {
    'x-stats-generated-at': w.generatedAt,
    'x-stats-time-zone': 'Europe/Zagreb',
    'x-stats-provisional-day': w.provisional.day,
    'x-stats-provisional-hour': String(w.provisional.hour),
    'x-stats-consistency': EXPORT_CONSISTENCY,
    'x-stats-hindsight-measurement-version': LEGACY_FORECAST_METHOD,
  };
}

function compareKey(a: MetricsRowKey, b: MetricsRowKey): number {
  return compareMetricText(a.day, b.day) || a.hour - b.hour || compareMetricText(a.event, b.event) || compareMetricText(a.dim1, b.dim1) || compareMetricText(a.dim2, b.dim2);
}

/** Coverage of the rows actually written, tallied as they stream (ascending by day). */
class CoverageTally {
  private readonly days: string[] = [];
  private rowCount = 0;

  add(r: MetricsDailyRow): void {
    this.rowCount += 1;
    if (this.days[this.days.length - 1] !== r.day) this.days.push(r.day);
  }

  result(): MetricsCoverage {
    return {
      firstDay: this.days[0] ?? null,
      lastDay: this.days[this.days.length - 1] ?? null,
      days: [...this.days],
      dayCount: this.days.length,
      rowCount: this.rowCount,
    };
  }
}

interface PagedFormat {
  head: string;
  /** The text of one row; `index` counts the rows written before it. */
  row(r: MetricsDailyRow, index: number): string;
  /** Written once, after the last row of the last page. */
  tail(coverage: MetricsCoverage): string;
}

export interface StreamOptions {
  /** Told about a failure after the response began (the stream then errors). */
  onError?: (error: unknown) => void;
}

/**
 * Reads the FIRST page before returning, so a store that cannot answer at all
 * rejects here and the route can still answer its fail-closed 404. Every later
 * page is read as the reader pulls, one page in memory at a time. A failure
 * after the first page errors the stream: the body is cut off without its
 * ending (no closing `]}` in JSON, an aborted transfer either way), never a
 * quiet, complete-looking partial export. Rows must arrive in strictly
 * ascending key order with a cursor that moves; anything else is a failure too.
 */
async function streamPages(pager: RowPager, format: PagedFormat, options: StreamOptions = {}): Promise<ReadableStream<Uint8Array>> {
  const first = await pager(null);
  const encoder = new TextEncoder();
  const tally = new CoverageTally();
  let pending: MetricsRowPage | null = first;
  let cursor: MetricsRowKey | null = null;
  let last: MetricsRowKey | null = null;
  let written = 0;
  let started = false;

  const pageText = (page: MetricsRowPage): string => {
    if (page.next !== null && page.rows.length === 0) throw new Error('export-page-empty-with-cursor');
    let text = '';
    for (const r of page.rows) {
      if (last !== null && compareKey(last, r) >= 0) throw new Error('export-rows-out-of-order');
      last = r;
      tally.add(r);
      text += format.row(r, written);
      written += 1;
    }
    if (page.next !== null && last !== null && compareKey(page.next, last) !== 0) throw new Error('export-cursor-mismatch');
    return text;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        let text = '';
        if (!started) {
          started = true;
          text += format.head;
        }
        const page: MetricsRowPage = pending ?? (await pager(cursor));
        pending = null;
        text += pageText(page);
        cursor = page.next;
        if (cursor === null) text += format.tail(tally.result());
        if (text !== '') controller.enqueue(encoder.encode(text));
        if (cursor === null) controller.close();
      } catch (error) {
        options.onError?.(error);
        controller.error(error);
      }
    },
  });
}

function rawLine(r: MetricsDailyRow): string {
  return `${[r.day, r.hour, r.event, r.dim1, r.dim2, r.count].map(csvField).join(',')}\r\n`;
}

/** export.csv, every row of the window: RAW_COLUMNS, CRLF, exactly as rawCsv writes. */
export async function streamRawCsv(pager: RowPager, options?: StreamOptions): Promise<ReadableStream<Uint8Array>> {
  return streamPages(
    pager,
    { head: `${RAW_COLUMNS.map(csvField).join(',')}\r\n`, row: rawLine, tail: () => '' },
    options,
  );
}

/**
 * /stats/data.json, every row of the window. The top level keeps its fields
 * (days, since, today, timeZone, rows) and adds: generatedAt, provisional (the
 * Zagreb day and hour still counting), consistency (EXPORT_CONSISTENCY),
 * and forecast measurement versions. After the rows come coverage and
 * `complete: true`: a reader holding a document without it holds a cut one.
 */
export async function streamRawJson(pager: RowPager, w: ExportWindow, options?: StreamOptions): Promise<ReadableStream<Uint8Array>> {
  const head =
    `{"days":${JSON.stringify(w.days)},"since":${JSON.stringify(w.since)},"today":${JSON.stringify(w.today)},"timeZone":"Europe/Zagreb",` +
    `"generatedAt":${JSON.stringify(w.generatedAt)},"provisional":${JSON.stringify({ day: w.provisional.day, hour: w.provisional.hour })},` +
    `"consistency":${JSON.stringify(EXPORT_CONSISTENCY)},"measurementVersions":{"twin_hindsight":"${LEGACY_FORECAST_METHOD}","twin_hindsight_sign":"${LEGACY_FORECAST_METHOD}"},"rows":[`;
  return streamPages(
    pager,
    {
      head,
      row: (r, index) =>
        `${index === 0 ? '' : ','}${JSON.stringify({ day: r.day, hour: r.hour, event: r.event, dim1: r.dim1, dim2: r.dim2, count: r.count })}`,
      tail: (coverage) => `],"coverage":${JSON.stringify(coverage)},"complete":true}`,
    },
    options,
  );
}
