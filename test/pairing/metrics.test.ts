import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { EXPORT_KINDS, LAYERS, TWIN_TICK_DIMS } from '../../worker/protocol';
import { METRIC_EVENTS, isMetricEvent, metricScope, recordMetric, zagrebDayHour } from '../../worker/metrics';
import { brokenMetrics, delayedMetrics, holdingContext, settlesSoon } from './metrics-fake';

/** The console.error lines recordMetric wrote for a failed write. */
function writeFailures(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('metrics-write-failed'));
}

describe('metric vocabulary', () => {
  it('lists every server and client event exactly once', () => {
    expect([...METRIC_EVENTS].sort()).toEqual(
      ['session_start', 'session_end', 'scan_fail', 'kiosk_online', 'source_fetch', 'hitno_view', 'over_cap', 'panel_open', 'export', 'evaluation', 'twin_tick', 'twin_hindsight', 'twin_hindsight_sign', 'twin_order', 'twin_plan', 'static_watch', 'twin_acquisition', 'twin_processing', 'twin_measurement', 'page_visible', 'page_engaged'].sort(),
    );
    expect(isMetricEvent('panel_open')).toBe(true);
    expect(isMetricEvent('page_view')).toBe(false);
    expect(isMetricEvent(42)).toBe(false);
  });
  it("names every dim the twin writes under twin_tick, the tick outcomes and the one fault that is not one", () => {
    // I3: `overrides_unreadable` says the owner's stop-dwell-overrides.json
    // would not parse, so no hand-written dwell default reached the planner.
    // It rides on twin_tick because it is the same object's own health and
    // /stats already pivots that table by dim1; it is deliberately NOT a
    // TickOutcome, which is what a tick of the feed did. `regressed` and
    // `future` (October 2026, appended) are the two headers that are not a
    // new frame: older than the last one, or more than 30 s ahead of the clock.
    expect([...TWIN_TICK_DIMS]).toEqual(['ok', 'unchanged', 'error', 'stale_index', 'overrides_unreadable', 'regressed', 'future', 'deferred']);
  });
  it('export kinds and layers are closed lists', () => {
    // EXPORT_KINDS lives only in protocol.ts (R-44); metrics.ts no longer
    // duplicates it.
    expect(EXPORT_KINDS).toEqual(['copy', 'share', 'ics', 'geojson', 'print']);
    expect(LAYERS).toHaveLength(6);
  });
});

describe('zagrebDayHour', () => {
  it('uses Europe/Zagreb wall time (CEST in September)', () => {
    expect(zagrebDayHour(new Date('2026-09-11T22:30:00Z'))).toEqual({ day: '2026-09-12', hour: 0 });
    expect(zagrebDayHour(new Date('2026-09-11T10:05:00Z'))).toEqual({ day: '2026-09-11', hour: 12 });
  });
  it('uses CET in January and never reports hour 24', () => {
    expect(zagrebDayHour(new Date('2026-01-15T23:10:00Z'))).toEqual({ day: '2026-01-16', hour: 0 });
    expect(zagrebDayHour(new Date('2026-01-15T22:59:59Z'))).toEqual({ day: '2026-01-15', hour: 23 });
  });
});

describe('recordMetric', () => {
  // Fix round 1, R-29/R-42 finding: the brief's given body only `.catch()`es
  // the async rejection from `metricsStub(env).record(...)`, so a
  // *synchronous* throw from `metricsStub` (e.g. `namespace.idFromName(...)`
  // throwing because `env.METRICS_DO` is absent or misconfigured) used to
  // propagate uncaught into every bare `void recordMetric(...)` call site.
  // This exercises exactly that path with no DO binding at all needed — a
  // unit test, not a workers-pool one — since the guarantee under test is
  // "recordMetric never throws", which must hold with a plain Node `env`.
  it('never throws when metricsStub(env) throws synchronously, and logs the failure', () => {
    const throwingNamespace = {
      idFromName(): never {
        throw new Error('boom: METRICS_DO not configured');
      },
      get(): never {
        throw new Error('unreachable: idFromName always throws first');
      },
    };
    const brokenEnv = { METRICS_DO: throwingNamespace } as unknown as Env;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let result: void;
      expect(() => {
        result = recordMetric(brokenEnv, 'kiosk_online', 'donji-grad');
      }).not.toThrow();
      expect(result).toBeUndefined();
      expect(consoleError).toHaveBeenCalledTimes(1);
      const [line] = consoleError.mock.calls[0] as [string];
      expect(line).toContain('metrics-write-failed');
      expect(line).toContain('kiosk_online');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('is a no-op for an event outside the closed vocabulary: no stub is built, nothing is logged', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // No METRICS_DO on this env at all — if metricsStub were reached, this
      // would throw (and be caught/logged); it must never be reached because
      // isMetricEvent rejects the event first.
      expect(() => recordMetric({} as Env, 'not_an_event' as never)).not.toThrow();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('recordMetric with a Worker handler\'s lifetime', () => {
  it('hands ctx.waitUntil the write itself: still void to the caller, held unsettled until MetricsDO answers', async () => {
    const { binding, writes } = delayedMetrics();
    const { ctx, held } = holdingContext();
    expect(recordMetric({ METRICS_DO: binding } as Env, 'hitno_view', 'page', '', ctx)).toBeUndefined();
    expect(writes.map(({ event, dim1, dim2 }) => [event, dim1, dim2])).toEqual([['hitno_view', 'page', '']]);
    expect(held).toHaveLength(1);
    // A Promise.resolve() handed over before the RPC finished would settle here.
    expect(await settlesSoon(held[0]!)).toBe(false);
    expect(writes[0]!.committed).toBe(false);
    writes[0]!.land();
    await expect(held[0]).resolves.toBeUndefined();
    expect(writes[0]!.committed).toBe(true);
  });

  it('a failed write: the held promise still resolves (never rejects) and the failure is logged once', async () => {
    const { binding, writes } = delayedMetrics();
    const { ctx, held } = holdingContext();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      recordMetric({ METRICS_DO: binding } as Env, 'scan_fail', 'bad-request', 'unattributed', ctx);
      expect(await settlesSoon(held[0]!)).toBe(false);
      expect(consoleError).not.toHaveBeenCalled();
      writes[0]!.fail(new Error('MetricsDO overloaded'));
      await expect(held[0]).resolves.toBeUndefined();
      expect(writeFailures(consoleError)).toHaveLength(1);
      expect(writeFailures(consoleError)[0]).toContain('scan_fail');
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('a stub that throws synchronously: no throw, nothing to hold, logged once', () => {
    const { ctx, held } = holdingContext();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(recordMetric({ METRICS_DO: brokenMetrics() } as Env, 'static_watch', 'newer', '', ctx)).toBeUndefined();
      expect(held).toEqual([]);
      expect(writeFailures(consoleError)).toHaveLength(1);
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('a context that refuses waitUntil: no throw, the write is still sent, the refusal logged under its own slug', async () => {
    const { binding, writes } = delayedMetrics();
    const refusing = { waitUntil: () => { throw new Error('context closed'); } };
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => recordMetric({ METRICS_DO: binding } as Env, 'source_fetch', 'emsc', 'ok', refusing)).not.toThrow();
      expect(writes).toHaveLength(1);
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(String(consoleError.mock.calls[0]![0])).toContain('metrics-wait-until-failed');
      writes[0]!.land();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('without a lifetime (the Durable Object callers) the write is sent and nothing else changes', () => {
    const { binding, writes } = delayedMetrics();
    expect(recordMetric({ METRICS_DO: binding } as Env, 'kiosk_online', 'donji-grad')).toBeUndefined();
    expect(writes.map(({ event, dim1, dim2 }) => [event, dim1, dim2])).toEqual([['kiosk_online', 'donji-grad', '']]);
    writes[0]!.land();
  });
});

describe('metricScope: where a screen\'s person-events are counted', () => {
  it('a venue screen under its own names, a temporary one under evaluation, a DEV screen nowhere (worker/routes/dev.ts)', () => {
    expect(metricScope({ kind: 'venue' })).toBe('venue');
    expect(metricScope(undefined)).toBe('venue');
    expect(metricScope(null)).toBe('venue');
    expect(metricScope({ kind: 'temporary' })).toBe('evaluation');
    // A DEV screen is a temporary screen by kind; the flag wins, so it never lands under evaluation either.
    expect(metricScope({ kind: 'temporary', dev: true })).toBe('dev');
    expect(metricScope({ kind: 'venue', dev: true })).toBe('dev');
  });
});
