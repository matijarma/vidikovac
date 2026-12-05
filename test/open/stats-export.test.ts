import { describe, expect, it } from 'vitest';
import { rowKey, summarizeRows, type MetricsDailyRow, type MetricsRowKey, type MetricsRowPage } from '../../worker/metrics-rows';
import { addCivilDays } from '../../worker/open/time';
import * as exportModule from '../../worker/stats/export';
import {
  EXPORT_CONSISTENCY,
  PUBLISH_MIN_CELL,
  PUBLISH_ROUND_TO,
  RAW_COLUMNS,
  csvField,
  exportHeaders,
  foldCells,
  rawCsv,
  streamRawCsv,
  streamRawJson,
  type ExportWindow,
  type RowPager,
} from '../../worker/stats/export';

const row = (hour: number, event: string, dim1: string, dim2: string, count: number, day = '2026-09-10'): MetricsDailyRow => ({
  day,
  hour,
  event,
  dim1,
  dim2,
  count,
});

const ROWS: MetricsDailyRow[] = [
  row(10, 'page_visible', 'statistika', 'public', 23),
  row(10, 'page_visible', 'about', 'public', 4),
  row(12, 'source_fetch', 'zet-rt', 'ok', 120),
];

describe('CSV primitives', () => {
  it('quotes fields with commas, quotes or line breaks and doubles inner quotes', () => {
    expect(csvField('plain')).toBe('plain');
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('two\nlines')).toBe('"two\nlines"');
    expect(csvField(42)).toBe('42');
  });

  it('writes the raw export with CRLF line endings and the documented header', () => {
    const csv = rawCsv(ROWS.slice(0, 2));
    expect([...RAW_COLUMNS]).toEqual(['day', 'hour', 'event', 'dim1', 'dim2', 'count']);
    expect(csv).toBe(
      'day,hour,event,dim1,dim2,count\r\n' +
        '2026-09-10,10,page_visible,statistika,public,23\r\n' +
        '2026-09-10,10,page_visible,about,public,4\r\n',
    );
  });
});

describe('the publication rule (foldCells)', () => {
  it('folds cells under the threshold into the hour\'s ostalo, then the day\'s, drops the rest and rounds to 5', () => {
    const cell = (hour: string, dim1: string, count: number, day = '2026-09-10') => ({ day, hour, event: 'page_visible', dim1, dim2: '', count });
    const out = foldCells([cell('10', 'statistika', 23), cell('10', 'about', 4), cell('10', 'sources', 3), cell('11', 'privacy', 4), cell('12', 'snimka', 2)]);
    expect(out.map((c) => [c.hour, c.dim1, c.count])).toEqual([
      ['10', 'statistika', 25],
      // about 4 + sources 3 = 7 in hour 10: under 10, so with privacy 4 (hour 11) to the day: 11 -> 10; snimka 2 too: 13 -> 15.
      ['', 'ostalo', 15],
    ]);
    for (const c of out) {
      expect(c.count).toBeGreaterThanOrEqual(PUBLISH_MIN_CELL);
      expect(c.count % PUBLISH_ROUND_TO).toBe(0);
    }
  });

  it('keeps days apart when folding', () => {
    const out = foldCells([
      { day: '2026-09-10', hour: '', event: 'page_visible', dim1: 'sources', dim2: '', count: 6 },
      { day: '2026-09-11', hour: '', event: 'page_visible', dim1: 'sources', dim2: '', count: 6 },
    ]);
    expect(out).toEqual([]);
  });

  it('has no City dataset any more: no grad.csv writer, no City columns (rework L9)', () => {
    for (const gone of ['cityCsv', 'cityCsvFromCells', 'cityRows', 'CITY_COLUMNS', 'CITY_EXCLUDED_EVENTS', 'CITY_MIN_CELL']) {
      expect(Object.keys(exportModule), gone).not.toContain(gone);
    }
  });
});

// ---- the paged raw exports -------------------------------------------------------------

const EVENTS = ['hitno_view', 'scan_fail', 'session_start', 'source_fetch', 'twin_tick'] as const;

/** n rows in ascending key order, ten cells an hour from 2025-11-27 on; count i % 97 + 1. */
function makeRows(n: number): MetricsDailyRow[] {
  const out: MetricsDailyRow[] = [];
  let i = 0;
  for (let d = 0; out.length < n; d++) {
    const day = addCivilDays('2025-11-27', d);
    for (let hour = 0; hour < 24; hour++) {
      for (const event of EVENTS) {
        for (const dim1 of ['a', 'b']) {
          if (out.length >= n) return out;
          out.push({ day, hour, event, dim1, dim2: '', count: (i % 97) + 1 });
          i += 1;
        }
      }
    }
  }
  return out;
}

/** The total makeRows(n) carries, from the formula alone. */
function expectedTotal(n: number): number {
  let total = 0;
  for (let i = 0; i < n; i++) total += (i % 97) + 1;
  return total;
}

const keyText = (k: MetricsRowKey): string => `${k.day}|${k.hour}|${k.event}|${k.dim1}|${k.dim2}`;

/** MetricsDO.page over rows in hand, `size` at a time, recording every call. */
function pagerOver(rows: readonly MetricsDailyRow[], size: number, fail: (call: number) => boolean = () => false) {
  const index = new Map(rows.map((r, i) => [keyText(r), i]));
  const calls: (MetricsRowKey | null)[] = [];
  const pager: RowPager = async (after) => {
    calls.push(after);
    if (fail(calls.length)) throw new Error('store-down');
    const start = after === null ? 0 : index.get(keyText(after))! + 1;
    const page = rows.slice(start, start + size);
    const next = start + size < rows.length ? rowKey(page[page.length - 1]) : null;
    return { rows: page, next };
  };
  return { pager, calls };
}

const WINDOW: ExportWindow = {
  days: 365,
  since: '2025-11-27',
  today: '2026-11-26',
  generatedAt: '2026-11-26T22:30:00.000Z',
  provisional: { day: '2026-11-26', hour: 23 },
};

/** Reads a stream to the end, or to its error: the text it gave and the error, if any. */
async function drain(stream: ReadableStream<Uint8Array>): Promise<{ text: string; error: unknown }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text: text + decoder.decode(), error: null };
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    return { text, error };
  }
}

describe('export.csv and data.json, paged and streamed', () => {
  const N = 23_456;
  const SIZE = 1_000;
  const ALL = makeRows(N);

  it('writes every row of a many-page window as CSV, byte for byte what rawCsv writes', async () => {
    const { pager, calls } = pagerOver(ALL, SIZE);
    const stream = await streamRawCsv(pager);
    expect(calls).toHaveLength(1); // the first page is read before the response exists
    const { text, error } = await drain(stream);
    expect(error).toBeNull();
    expect(calls).toHaveLength(Math.ceil(N / SIZE));
    expect(text).toBe(rawCsv(ALL));
    const lines = text.trimEnd().split('\r\n');
    expect(lines[0]).toBe('day,hour,event,dim1,dim2,count');
    expect(lines).toHaveLength(N + 1);
    expect(lines[1]).toBe('2025-11-27,0,hitno_view,a,,1'); // the oldest row is there
    expect(lines.slice(1).reduce((t, l) => t + Number(l.slice(l.lastIndexOf(',') + 1)), 0)).toBe(expectedTotal(N));
  });

  it('writes every row as JSON, keeps the old top level, and adds coverage, provisional and an end marker', async () => {
    const { pager, calls } = pagerOver(ALL, SIZE);
    const { text, error } = await drain(await streamRawJson(pager, WINDOW));
    expect(error).toBeNull();
    expect(calls).toHaveLength(Math.ceil(N / SIZE));
    const body = JSON.parse(text) as Record<string, unknown> & { rows: MetricsDailyRow[] };
    expect(body).toMatchObject({ days: 365, since: '2025-11-27', today: '2026-11-26', timeZone: 'Europe/Zagreb' });
    expect(body.generatedAt).toBe('2026-11-26T22:30:00.000Z');
    expect(body.provisional).toEqual({ day: '2026-11-26', hour: 23 });
    expect(body.consistency).toBe(EXPORT_CONSISTENCY);
    expect(body.rows).toEqual(ALL);
    expect(body.rows.reduce((t, r) => t + r.count, 0)).toBe(expectedTotal(N));
    expect(body.coverage).toEqual(summarizeRows(ALL, WINDOW.since, WINDOW.today).coverage);
    expect(body.complete).toBe(true);
    expect(text.endsWith('"complete":true}')).toBe(true);
  });

  it('an empty window is a header alone, or an empty row list with empty coverage', async () => {
    expect((await drain(await streamRawCsv(pagerOver([], SIZE).pager))).text).toBe('day,hour,event,dim1,dim2,count\r\n');
    const body = JSON.parse((await drain(await streamRawJson(pagerOver([], SIZE).pager, WINDOW))).text) as Record<string, unknown>;
    expect(body.rows).toEqual([]);
    expect(body.coverage).toEqual({ firstDay: null, lastDay: null, days: [], dayCount: 0, rowCount: 0 });
    expect(body.complete).toBe(true);
  });

  it('rejects before any response when the first page cannot be read', async () => {
    await expect(streamRawCsv(pagerOver(ALL, SIZE, (call) => call === 1).pager)).rejects.toThrow(/store-down/);
    await expect(streamRawJson(pagerOver(ALL, SIZE, (call) => call === 1).pager, WINDOW)).rejects.toThrow(/store-down/);
  });

  it('errors the stream when a later page fails: never a complete-looking partial export', async () => {
    const failures: unknown[] = [];
    const json = await streamRawJson(pagerOver(ALL, SIZE, (call) => call === 3).pager, WINDOW, { onError: (e) => failures.push(e) });
    const cut = await drain(json);
    expect(String(cut.error)).toMatch(/store-down/);
    expect(cut.text).toContain('"rows":[');
    expect(cut.text).not.toContain('"complete"');
    expect(() => JSON.parse(cut.text)).toThrow();
    expect(failures).toHaveLength(1);

    const csv = await drain(await streamRawCsv(pagerOver(ALL, SIZE, (call) => call === 3).pager));
    expect(String(csv.error)).toMatch(/store-down/);
    expect(csv.text.trimEnd().split('\r\n').length - 1).toBe(2 * SIZE); // the two pages read, and an error after them
  });

  it('errors the stream when a pager repeats rows, goes backwards or stalls', async () => {
    const page = (rows: MetricsDailyRow[], next: MetricsRowKey | null): MetricsRowPage => ({ rows, next });
    const a = ALL.slice(0, 3);
    const repeat: RowPager = async () => page(a, rowKey(a[2]));
    expect(String((await drain(await streamRawCsv(repeat))).error)).toMatch(/export-rows-out-of-order/);
    const stalled: RowPager = async (after) => (after === null ? page(a, rowKey(a[2])) : page([], rowKey(a[2])));
    expect(String((await drain(await streamRawCsv(stalled))).error)).toMatch(/export-page-empty-with-cursor/);
    const wrongCursor: RowPager = async () => page(a, rowKey(a[0]));
    expect(String((await drain(await streamRawCsv(wrongCursor))).error)).toMatch(/export-cursor-mismatch/);
  });

  it('accepts SQLite UTF-8 BINARY order across page boundaries, including supplementary Unicode', async () => {
    const rows: MetricsDailyRow[] = ['\uE000', '\u{10000}'].map((dim1) => ({
      day: WINDOW.since, hour: 0, event: 'hitno_view', dim1, dim2: '', count: 1,
    }));
    // In UTF-8 U+E000 precedes U+10000; JavaScript's UTF-16 comparison reverses them.
    expect(rows[0].dim1 < rows[1].dim1).toBe(false);
    const json = await drain(await streamRawJson(pagerOver(rows, 1).pager, WINDOW));
    expect(json.error).toBeNull();
    expect(JSON.parse(json.text).rows).toEqual(rows);
    const csv = await drain(await streamRawCsv(pagerOver(rows, 1).pager));
    expect(csv.error).toBeNull();
    expect(csv.text).toBe(rawCsv(rows));
    expect(summarizeRows(rows, WINDOW.since, WINDOW.today).cells.map((r) => r.dim1)).toEqual(rows.map((r) => r.dim1));
  });

  it('does not merge distinct dimension tuples containing delimiters in the reference summary', () => {
    const first: MetricsDailyRow = { day: WINDOW.since, hour: 0, event: 'hitno_view', dim1: 'a\u0000b', dim2: 'c', count: 3 };
    const second = { ...first, dim1: 'a', dim2: 'b\u0000c', count: 7 };
    const summary = summarizeRows([first, second], WINDOW.since, WINDOW.today);
    expect(summary.cells).toHaveLength(2);
    expect(summary.cells.map((r) => r.count).sort()).toEqual([3, 7]);
  });

  it('tells a CSV reader in additive headers when it was made and which hour was still counting', () => {
    expect(exportHeaders(WINDOW)).toEqual({
      'x-stats-generated-at': '2026-11-26T22:30:00.000Z',
      'x-stats-time-zone': 'Europe/Zagreb',
      'x-stats-provisional-day': '2026-11-26',
      'x-stats-provisional-hour': '23',
      'x-stats-consistency': 'paged-as-read',
      'x-stats-hindsight-measurement-version': 'legacy-v0-mixed-mode-feed-clock',
    });
  });
});
