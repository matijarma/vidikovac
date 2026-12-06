// The counter rows as files, and the publication rule.
//
//   /stats/export.csv  raw rows for the operator: (day, hour, event, dim1, dim2, count).
//                      Streamed page by page from MetricsDO.page (streamRawCsv), as is
//                      /stats/data.json (streamRawJson): every row of the window, with
//                      no row cap and never the whole window in memory at once.
//
// The publication rule (foldCells) is what every public number about people
// passes: the page openings of GET /api/statistika/v2/usage
// (worker/stats/engagement.ts). Folding is done in three passes so that no cell
// under PUBLISH_MIN_CELL can ever appear: (1) sub-threshold cells lose their
// dimensions and merge into the hour's "ostalo" cell; (2) an "ostalo" cell still
// under threshold merges into the day's "ostalo" cell (hour left empty); (3)
// whatever is still under threshold is dropped. Days are never merged with each
// other, and every published count is rounded to PUBLISH_ROUND_TO.
import { LEGACY_FORECAST_METHOD } from '../../shared/forecast-measurement';
import { compareMetricText, type MetricsCoverage, type MetricsDailyRow, type MetricsRowKey, type MetricsRowPage } from '../metrics-rows';

export const RAW_COLUMNS = ['day', 'hour', 'event', 'dim1', 'dim2', 'count'] as const;

/** No published cell is smaller than this. */
export const PUBLISH_MIN_CELL = 10;
/** Every published count is a multiple of this. */
export const PUBLISH_ROUND_TO = 5;
export const OSTALO = 'ostalo';

/** A cell after the fold. */
export interface FoldedRow {
  month: string;
  day: string;
  /** '0'..'23', or '' for a cell of the whole day. */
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
export type FoldCell = Omit<FoldedRow, 'month'>;

/** One place of a cell: its day, hour and dimensions, without the event. */
function place(c: Cell): string {
  return `${c.day}|${c.hour}|${c.dim1}|${c.dim2}`;
}

/**
 * One folding pass: a cell under the threshold goes where `fold` sends it. With `together`, the cells of those
 * events at one place stand or fold as one: if any of them is under the threshold (an absent one counts 0), all of
 * them fold, so a place never shows one of the events under its own name while the other sits in "ostalo".
 */
function foldPass(cells: Map<CellKey, Cell>, together: ReadonlySet<string>, fold: (c: Cell) => Cell): Map<CellKey, Cell> {
  const small = new Set<string>();
  if (together.size > 0) {
    const counts = new Map<string, Map<string, number>>();
    for (const c of cells.values()) {
      if (!together.has(c.event)) continue;
      const at = counts.get(place(c)) ?? new Map<string, number>();
      at.set(c.event, (at.get(c.event) ?? 0) + c.count);
      counts.set(place(c), at);
    }
    for (const [at, byEvent] of counts) {
      if ([...together].some((event) => (byEvent.get(event) ?? 0) < PUBLISH_MIN_CELL)) small.add(at);
    }
  }
  const out = new Map<CellKey, Cell>();
  for (const c of cells.values()) {
    const keep = c.count >= PUBLISH_MIN_CELL && !(together.has(c.event) && small.has(place(c)));
    add(out, keep ? c : fold(c));
  }
  return out;
}

/**
 * The three folding passes over already-aggregated cells: sub-threshold cells
 * lose their dimensions into the hour's "ostalo", what is still under the
 * threshold folds into the day's "ostalo" (hour ''), and what even that cannot
 * protect is dropped; the rest is rounded to PUBLISH_ROUND_TO. An event keeps its
 * name through every pass, and days never merge.
 *
 * `together` names events that fold as a group (the usage report's openings and
 * interactions): at one place, if any of them is under the threshold, all of them
 * fold in passes 1 and 2. That folds more, never less. Pass 3 still judges each
 * cell alone: an "ostalo" with enough openings but too few interactions keeps its
 * openings and drops its interactions.
 */
export function foldCells(input: Iterable<FoldCell>, together: readonly string[] = []): FoldedRow[] {
  const cells = new Map<CellKey, Cell>();
  for (const c of input) add(cells, c);
  const group: ReadonlySet<string> = new Set(together);

  // Pass 1: sub-threshold cells (or groups) fold into the hour's ostalo cell.
  const pass1 = foldPass(cells, group, (c) => ({ ...c, dim1: OSTALO, dim2: OSTALO }));

  // Pass 2: still under threshold -> the day's ostalo cell (hour '').
  const pass2 = foldPass(pass1, group, (c) => ({ ...c, hour: '', dim1: OSTALO, dim2: OSTALO }));

  // Pass 3: drop what could not be protected, round the rest.
  const out: FoldedRow[] = [];
  for (const c of pass2.values()) {
    if (c.count < PUBLISH_MIN_CELL) continue;
    out.push({
      month: c.day.slice(0, 7),
      day: c.day,
      hour: c.hour,
      event: c.event,
      dim1: c.dim1,
      dim2: c.dim2,
      count: Math.round(c.count / PUBLISH_ROUND_TO) * PUBLISH_ROUND_TO,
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
