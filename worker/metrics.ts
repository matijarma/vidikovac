// The closed counter vocabulary, the Zagreb clock and the counter write path.
// Pure apart from recordMetric, so the unit project can load it;
// metrics-do.ts imports from here (never the other way at runtime).
//
// Contract note (B4, then B6b — see task-B4-report.md and task-B6b-report.md
// "Rulings"): rulings.md R-14/R-17/R-20/R-24/R-29/R-31/R-42/R-44 pin a
// single-event `record(event, dim1?, dim2?)` alongside a batch `recordMany`,
// `MetricsDailyRow`/`METRICS_DO_NAME` importable from worker/metrics-do.ts, a
// void `recordMetric` that never throws (sync or async) — a Worker handler
// hands it its ExecutionContext so the write outlives the response — and
// `EXPORT_KINDS`/`ExportKind` living only in shared/metric-events.ts — never a
// second list here. Area D's task D3 (already merged) imports
// `MetricsDailyRow`/`METRICS_DO_NAME` from `../metrics-do` and calls
// `stub.query(sinceDay)` directly. `METRICS_DO_NAME` itself now lives in the
// dependency-free `worker/metrics-do-name.ts` (fix round 1, R-42 finding):
// metrics-do.ts imports 'cloudflare:workers', which the `unit` vitest
// project's plain-node environment cannot resolve, so neither metrics.ts nor
// metrics-do.ts can own the constant via a re-export of the other without
// breaking one side's project — a third, importless module resolves that
// without either file being a value re-export of the other.
import type { Env } from './env';
import type { MetricsDO } from './metrics-do';
import { logError } from './log';
import { SERVER_EVENTS, type ServerEvent } from '../shared/metric-events';

import { METRICS_DO_NAME } from './metrics-do-name';
export { METRICS_DO_NAME };

/**
 * The events that left with the screens, codes and sessions (December 2026), and with /hitno: nothing writes them any
 * more, and MetricsDO refuses them. The vocabulary in shared/metric-events.ts still names them, for the record and for
 * the stats code that reads old rows.
 */
export const RETIRED_EVENTS = [
  'session_start',
  'session_end',
  'scan_fail',
  'kiosk_online',
  'over_cap',
  'evaluation',
  'hitno_view',
] as const satisfies readonly ServerEvent[];
export type RetiredEvent = (typeof RETIRED_EVENTS)[number];
export type MetricEvent = Exclude<ServerEvent, RetiredEvent>;

const RETIRED: ReadonlySet<string> = new Set(RETIRED_EVENTS);

/** Every countable event, derived from SERVER_EVENTS less RETIRED_EVENTS (R-17/R-24): no second, hand-typed allowlist. */
export const METRIC_EVENTS: readonly MetricEvent[] = SERVER_EVENTS.filter((e): e is MetricEvent => !RETIRED.has(e));

const EVENT_SET: ReadonlySet<string> = new Set(METRIC_EVENTS);

/** Whether MetricsDO accepts a write of this event. */
export function isMetricEvent(name: unknown): name is MetricEvent {
  return typeof name === 'string' && EVENT_SET.has(name);
}

const READABLE_SET: ReadonlySet<string> = new Set(SERVER_EVENTS);

/** Whether a reader may ask for this event: the whole vocabulary, retired events included, so rows stored before they
 *  retired stay readable until their readers go. Only writes are narrowed (isMetricEvent). */
export function isReadableEvent(name: unknown): name is ServerEvent {
  return typeof name === 'string' && READABLE_SET.has(name);
}

const ZAGREB = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Zagreb',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
});

/** Calendar day and hour in Europe/Zagreb, the grain the City dataset is counted at. */
export function zagrebDayHour(at: Date): { day: string; hour: number } {
  const parts: Record<string, string> = {};
  for (const part of ZAGREB.formatToParts(at)) parts[part.type] = part.value;
  const hour = Number(parts.hour) % 24;
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour };
}

/** The one shared stub every writer and reader builds from, so the two-line
 *  namespace/idFromName lookup exists in exactly one place. */
export function metricsStub(env: Env): DurableObjectStub<MetricsDO> {
  const namespace = env.METRICS_DO as DurableObjectNamespace<MetricsDO>;
  return namespace.get(namespace.idFromName(METRICS_DO_NAME));
}

/** What a Worker invocation lends a counter write so it is not cut off when
 *  the handler returns: the `fetch` or `scheduled` handler's own context. */
export type MetricLifetime = Pick<ExecutionContext, 'waitUntil'>;

/**
 * Sends one counter increment to MetricsDO (R-29/R-42). Returns void and never
 * throws, synchronously or asynchronously; an event outside the closed
 * vocabulary is dropped silently.
 *
 * `lifetime`: a Worker `fetch` or `scheduled` handler passes its
 * ExecutionContext. The runtime may cancel work a handler left running after it
 * returned unless that work was given to `ctx.waitUntil`, so the promise handed
 * over is the RPC itself with its failure already caught: it settles when
 * MetricsDO has answered, never earlier, and never rejects. The handler still
 * returns without waiting for the counter. Durable Object callers pass nothing;
 * their calls are left exactly as they were.
 *
 * `metricsStub(env)` can throw synchronously (e.g. `namespace.idFromName(...)`
 * if `env.METRICS_DO` were ever absent or misconfigured); the try/catch logs
 * that the same way the rejection handler logs a failed write, once per call
 * either way, so an operator sees it and the request is never broken (fix
 * round 1: the R-29/R-42 finding that a synchronous throw here would otherwise
 * propagate into every bare `recordMetric(...)` call site).
 */
export function recordMetric(
  env: Env,
  event: MetricEvent,
  dim1 = '',
  dim2 = '',
  lifetime?: MetricLifetime,
): void {
  if (!isMetricEvent(event)) return;
  let write: Promise<void>;
  try {
    write = metricsStub(env)
      .record(event, dim1, dim2)
      .then(
        () => undefined,
        (error: unknown) => {
          logError('metrics-write-failed', error, { event });
        },
      );
  } catch (error) {
    logError('metrics-write-failed', error, { event });
    return;
  }
  if (lifetime === undefined) return;
  try {
    lifetime.waitUntil(write);
  } catch (error) {
    // The write is already on its way and logs its own failure; this is only
    // that the context refused to hold it.
    logError('metrics-wait-until-failed', error, { event });
  }
}
