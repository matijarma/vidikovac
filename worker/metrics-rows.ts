// The shapes MetricsDO hands out, with no import of anything: worker/metrics-do.ts
// needs 'cloudflare:workers', and code that only reads rows (worker/stats/*,
// the e2e fixtures) must type-check without it.

/** One row of the aggregate counter table. `day` is YYYY-MM-DD and `hour` is
 *  0-23, both Europe/Zagreb. A type alias, not an interface: SqlStorage#exec's
 *  row constraint is satisfied through the implicit index signature only
 *  aliases get. */
export type MetricsDailyRow = {
  day: string;
  hour: number;
  event: string;
  dim1: string;
  dim2: string;
  count: number;
};

/** One aggregated cell of MetricsDO.totals: `day` is '' when the window was
 *  summed across days. */
export type MetricsTotalRow = {
  day: string;
  event: string;
  dim1: string;
  dim2: string;
  count: number;
};

// ---- the operator summary (MetricsDO.summary) --------------------------------

/** One (event, dim1, dim2) counter summed over every stored hour of the window. */
export type MetricsCellTotal = {
  event: string;
  dim1: string;
  dim2: string;
  count: number;
};

/** One event summed over the stored hours of one Zagreb day. */
export type MetricsDayTotal = {
  day: string;
  event: string;
  count: number;
};

/** One event summed over every stored day at one Zagreb hour of the day (0-23). */
export type MetricsHourTotal = {
  hour: number;
  event: string;
  count: number;
};

/**
 * Which Zagreb days of the window have at least one stored counter row. This is
 * evidence that something was recorded on a day, NOT proof that every collector
 * was healthy that day: a day where one producer wrote and another was down is
 * still a covered day. A day of the window missing here has no stored rows at
 * all, so its numbers are unavailable, never zero.
 */
export type MetricsCoverage = {
  /** First and last day with a stored row, or null when the window has none. */
  firstDay: string | null;
  lastDay: string | null;
  /** Every day with a stored row, oldest first. */
  days: string[];
  /** days.length. */
  dayCount: number;
  /** Stored hourly rows in the window. */
  rowCount: number;
};

/**
 * Everything /stats draws, summed where the rows live with no row cap. The
 * three groupings are separate answers over the same rows: each table reads
 * exactly one of them, so nothing is ever counted twice by adding, say, the
 * daily sums into the window totals.
 */
export type MetricsSummary = {
  /** The window read, inclusive, YYYY-MM-DD Zagreb. */
  since: string;
  until: string;
  cells: MetricsCellTotal[];
  daily: MetricsDayTotal[];
  hourly: MetricsHourTotal[];
  coverage: MetricsCoverage;
};

// ---- the engine's observation hours (MetricsDO.observationHours) ---------------

/** The acquisition outcomes that are failures to obtain a frame (worker/twin/poll.ts FailureOutcome). */
export const ACQUISITION_FAILURES = ['rate_limited', 'http_error', 'timeout', 'network_error'] as const;

/**
 * One Zagreb hour of the tram engine's own counters, summed where the rows
 * live. Only hours holding at least one twin_tick, twin_acquisition or
 * twin_processing row appear: an hour that is absent has NO record, which is
 * not the same as a recorded hour in which nothing new arrived.
 *
 * Two methods. Before the collector repair only twin_tick was written (its
 * `ok`/`stale_index` outcomes are a new frame through the model, `error` a
 * failed fetch or processing); since then every real request writes
 * twin_acquisition and every processed response twin_processing. An hour with
 * neither of the new events is a legacy hour and is read by its ticks alone.
 */
export type ObservationHour = {
  day: string;
  hour: number;
  /** twin_tick, every outcome except `overrides_unreadable` (a fault of the object, not a tick). */
  ticks: number;
  /** twin_tick `ok` + `stale_index`: a new frame went through the model. */
  ticksFresh: number;
  /** twin_tick `error`: the legacy method's failed fetch or processing. */
  ticksError: number;
  /** twin_acquisition, every outcome: real requests to ZET. */
  attempts: number;
  /** twin_acquisition in ACQUISITION_FAILURES. */
  failures: number;
  /** twin_acquisition `rate_limited` (HTTP 429). */
  rateLimited: number;
  /** twin_processing, every outcome. */
  processed: number;
  /** twin_processing `accepted`: a new frame accepted into the model. */
  accepted: number;
};

/** The events MetricsDO.observationHours reads. */
export const OBSERVATION_EVENTS = ['twin_tick', 'twin_acquisition', 'twin_processing'] as const;

/** MetricsDO.observationHours: the window's hours, and the very first stored
 *  engine hour of the whole store (not only of the window), so an hour before
 *  the engine ever wrote is told apart from a gap after it did. */
export type ObservationRecord = {
  first: { day: string; hour: number } | null;
  hours: ObservationHour[];
};

/**
 * The reference definition of MetricsDO.observationHours over rows already in
 * hand, for tests and fixtures; the store computes the same sums in SQL.
 */
export function observationHoursOf(rows: readonly MetricsDailyRow[], since: string, until: string): ObservationHour[] {
  const failures: ReadonlySet<string> = new Set(ACQUISITION_FAILURES);
  const out = new Map<string, ObservationHour>();
  for (const r of rows) {
    if (r.day < since || r.day > until) continue;
    if (!(OBSERVATION_EVENTS as readonly string[]).includes(r.event)) continue;
    const key = `${r.day}|${r.hour}`;
    let h = out.get(key);
    if (h === undefined) {
      h = { day: r.day, hour: r.hour, ticks: 0, ticksFresh: 0, ticksError: 0, attempts: 0, failures: 0, rateLimited: 0, processed: 0, accepted: 0 };
      out.set(key, h);
    }
    if (r.event === 'twin_tick') {
      if (r.dim1 !== 'overrides_unreadable') h.ticks += r.count;
      if (r.dim1 === 'ok' || r.dim1 === 'stale_index') h.ticksFresh += r.count;
      if (r.dim1 === 'error') h.ticksError += r.count;
    } else if (r.event === 'twin_acquisition') {
      h.attempts += r.count;
      if (failures.has(r.dim1)) h.failures += r.count;
      if (r.dim1 === 'rate_limited') h.rateLimited += r.count;
    } else {
      h.processed += r.count;
      if (r.dim1 === 'accepted') h.accepted += r.count;
    }
  }
  return [...out.values()].sort((a, b) => compareMetricText(a.day, b.day) || a.hour - b.hour);
}

/** The reference definition of the whole MetricsDO.observationHours answer. */
export function observationOf(rows: readonly MetricsDailyRow[], since: string, until: string): ObservationRecord {
  const all = observationHoursOf(rows, '0000-01-01', '9999-12-31');
  const first = all[0];
  return { first: first ? { day: first.day, hour: first.hour } : null, hours: observationHoursOf(rows, since, until) };
}

// ---- the raw export (MetricsDO.page) ------------------------------------------

/** A row's place in the table's primary key (day, hour, event, dim1, dim2). */
export type MetricsRowKey = {
  day: string;
  hour: number;
  event: string;
  dim1: string;
  dim2: string;
};

/** One page of raw rows in ascending primary-key order; `next` is the cursor
 *  for the following page, null when this page is the last. */
export type MetricsRowPage = {
  rows: MetricsDailyRow[];
  next: MetricsRowKey | null;
};

/** The key of a row, for the cursor. */
export function rowKey(r: MetricsRowKey): MetricsRowKey {
  return { day: r.day, hour: r.hour, event: r.event, dim1: r.dim1, dim2: r.dim2 };
}

/** SQLite's BINARY text order compares UTF-8 bytes. JavaScript's UTF-16
 * comparison disagrees for supplementary characters, so it cannot validate
 * the order of raw rows read from SQLite. */
export function compareMetricText(a: string, b: string): number {
  if (a === b) return 0;
  const encoder = new TextEncoder();
  const aa = encoder.encode(a);
  const bb = encoder.encode(b);
  for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
    if (aa[i] !== bb[i]) return aa[i] - bb[i];
  }
  return aa.length - bb.length;
}

/**
 * The reference definition of MetricsDO.summary over rows already in hand: the
 * same three groupings and the same coverage, for tests and fixtures. The store
 * computes it in SQL; this function never feeds a production page.
 */
export function summarizeRows(rows: readonly MetricsDailyRow[], since: string, until: string): MetricsSummary {
  const cells = new Map<string, MetricsCellTotal>();
  const daily = new Map<string, MetricsDayTotal>();
  const hourly = new Map<string, MetricsHourTotal>();
  const days = new Set<string>();
  let rowCount = 0;
  for (const r of rows) {
    if (r.day < since || r.day > until) continue;
    rowCount += 1;
    days.add(r.day);
    const ck = JSON.stringify([r.event, r.dim1, r.dim2]);
    const c = cells.get(ck);
    if (c) c.count += r.count;
    else cells.set(ck, { event: r.event, dim1: r.dim1, dim2: r.dim2, count: r.count });
    const dk = JSON.stringify([r.day, r.event]);
    const d = daily.get(dk);
    if (d) d.count += r.count;
    else daily.set(dk, { day: r.day, event: r.event, count: r.count });
    const hk = JSON.stringify([r.hour, r.event]);
    const h = hourly.get(hk);
    if (h) h.count += r.count;
    else hourly.set(hk, { hour: r.hour, event: r.event, count: r.count });
  }
  const sortedDays = [...days].sort(compareMetricText);
  return {
    since,
    until,
    cells: [...cells.values()].sort((a, b) => compareMetricText(a.event, b.event) || compareMetricText(a.dim1, b.dim1) || compareMetricText(a.dim2, b.dim2)),
    daily: [...daily.values()].sort((a, b) => compareMetricText(a.day, b.day) || compareMetricText(a.event, b.event)),
    hourly: [...hourly.values()].sort((a, b) => a.hour - b.hour || compareMetricText(a.event, b.event)),
    coverage: {
      firstDay: sortedDays[0] ?? null,
      lastDay: sortedDays[sortedDays.length - 1] ?? null,
      days: sortedDays,
      dayCount: sortedDays.length,
      rowCount,
    },
  };
}
