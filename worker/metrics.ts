// The closed counter vocabulary, the Zagreb clock and the counter write path.
// Pure apart from recordMetric, so the unit project can load it;
// metrics-do.ts imports from here (never the other way at runtime).
//
// The write path since December 2026 (rework L9): producers send batches of
// rows that name their own Zagreb day and hour (MetricsDO.recordBatch);
// recordMetric is the one-row batch for rare counters and never throws, sync
// or async. METRICS_DO_NAME lives in the dependency-free
// worker/metrics-do-name.ts, because metrics-do.ts imports 'cloudflare:workers',
// which the `unit` vitest project cannot resolve.
import type { Env } from './env';
import type { MetricsDO } from './metrics-do';
import { logError } from './log';
import { SERVER_EVENTS, type ServerEvent } from '../shared/metric-events';

import { METRICS_DO_NAME } from './metrics-do-name';
export { METRICS_DO_NAME };

/**
 * The events that left with the screens, codes and sessions (December 2026), and with /hitno: nothing writes them any
 * more, MetricsDO refuses them, and no report reads them (the new deployment's store never held one). The vocabulary in
 * shared/metric-events.ts still names them, for the record.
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

/** The router's edge TTL for a Durable Object answer, in seconds (worker/router.ts, L7); never sent to a browser. */
export const EDGE_TTL_HEADER = 'x-kajima-ttl';

/**
 * Forwards a request to the MetricsDO singleton (its fetch: /stats*, /api/statistika, /api/statistika/v2/usage,
 * /api/admin/metrics/import) and drops the router-only TTL header from the answer. The caller has done the gates.
 */
export async function forwardToMetrics(env: Env, request: Request): Promise<Response> {
  const response = await metricsStub(env).fetch(request);
  if (!response.headers.has(EDGE_TTL_HEADER)) return response;
  const out = new Response(response.body, response);
  out.headers.delete(EDGE_TTL_HEADER);
  return out;
}

/** What a Worker invocation lends a counter write so it is not cut off when
 *  the handler returns: the `fetch` or `scheduled` handler's own context. */
export type MetricLifetime = Pick<ExecutionContext, 'waitUntil'>;

/**
 * Sends one counter increment to MetricsDO as a one-row batch of the current Zagreb hour (MetricsDO.recordBatch), for
 * producers that count rarely (the hourly timetable check, a failed history export). Returns void and never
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
    const { day, hour } = zagrebDayHour(new Date());
    write = metricsStub(env)
      .recordBatch([{ day, hour, event, dim1, dim2, count: 1 }])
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
