import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { STATIC_GTFS_URL, judgeStaticFeed, staticWatchDeps, watchStaticFeed, type StaticWatchDeps, type WatchOutcome, type WatchStorage } from '../../worker/feed/static-watch';
import { delayedMetrics, holdingContext, unsettledCount } from '../open/metrics-fake';

// R-TE18: the hourly HEAD of ZET's static GTFS against the artefacts' build
// time, so drift shows on /stats the day it happens.
const BUILT_AT = '2026-09-16T00:00:00.000Z';

function deps(over: Partial<StaticWatchDeps> & { lastChecked?: number | null; lastModified?: string | null }): StaticWatchDeps & { recorded: WatchOutcome[]; saved: string[]; heads: string[] } {
  const recorded: WatchOutcome[] = [];
  const saved: string[] = [];
  const heads: string[] = [];
  return {
    recorded,
    saved,
    heads,
    builtAt: BUILT_AT,
    now: () => Date.parse('2026-09-16T12:00:00.000Z'),
    load: async () => (over.lastChecked == null ? null : String(over.lastChecked)),
    save: async (value) => { saved.push(value); },
    record: (outcome) => { recorded.push(outcome); },
    head: async (url) => {
      heads.push(url);
      return new Response(null, { status: 200, headers: over.lastModified == null ? {} : { 'last-modified': over.lastModified } });
    },
    ...over,
  };
}

describe('the static-feed watch', () => {
  it('judges Last-Modified against the build time and never guesses from a missing or garbled header', () => {
    expect(judgeStaticFeed('Wed, 16 Sep 2026 08:50:29 GMT', BUILT_AT)).toBe('newer');
    expect(judgeStaticFeed('Tue, 01 Sep 2026 08:50:29 GMT', BUILT_AT)).toBe('current');
    expect(judgeStaticFeed('Wed, 16 Sep 2026 00:00:00 GMT', BUILT_AT)).toBe('current');
    expect(judgeStaticFeed(null, BUILT_AT)).toBe('unknown');
    expect(judgeStaticFeed('yesterday-ish', BUILT_AT)).toBe('unknown');
  });

  it('runs at most hourly, remembers the check before asking (so a dead host is asked hourly, not every five minutes), and records the verdict', async () => {
    const recent = deps({ lastChecked: Date.parse('2026-09-16T11:30:00.000Z') });
    await expect(watchStaticFeed(recent)).resolves.toBe('skipped');
    expect(recent.heads).toEqual([]);

    const due = deps({ lastChecked: Date.parse('2026-09-16T10:59:59.000Z'), lastModified: 'Wed, 16 Sep 2026 08:50:29 GMT' });
    await expect(watchStaticFeed(due)).resolves.toBe('newer');
    expect(due.heads).toEqual([STATIC_GTFS_URL]);
    expect(due.recorded).toEqual(['newer']);
    expect(due.saved).toEqual([String(Date.parse('2026-09-16T12:00:00.000Z'))]);

    const first = deps({ lastChecked: null, lastModified: 'Tue, 01 Sep 2026 08:50:29 GMT' });
    await expect(watchStaticFeed(first)).resolves.toBe('current');

    const failing = deps({ lastChecked: null, head: async () => { throw new Error('upstream 503'); } });
    await expect(watchStaticFeed(failing)).resolves.toBe('error');
    expect(failing.recorded).toEqual(['error']);
    expect(failing.saved).toHaveLength(1);
  });
});

// The production wiring (staticWatchDeps) with only the HEAD and the clock row
// stood in for: its `record` is the real recordMetric with the scheduled
// handler's ctx, so the static_watch write is held until it lands.
describe('staticWatchDeps: the static_watch counter is held by the cron invocation\'s ctx', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function production(env: Env, ctx: ExecutionContext): StaticWatchDeps {
    return {
      ...staticWatchDeps(env, { get: async () => undefined, put: async () => undefined } as unknown as WatchStorage, ctx),
      head: async () => new Response(null, { status: 200, headers: { 'last-modified': 'Wed, 16 Sep 2099 08:50:29 GMT' } }),
      load: async () => null,
      save: async () => undefined,
    };
  }

  it('the watch returns its verdict while the write is in flight, and ctx holds it until MetricsDO answers', async () => {
    const { binding, writes } = delayedMetrics();
    const { ctx, held } = holdingContext();
    await expect(watchStaticFeed(production({ METRICS_DO: binding } as unknown as Env, ctx))).resolves.toBe('newer');
    expect(writes.map(({ event, dim1, dim2 }) => [event, dim1, dim2])).toEqual([['static_watch', 'newer', '']]);
    expect(writes[0]!.committed).toBe(false);
    expect(held).toHaveLength(1);
    expect(await unsettledCount(held)).toBe(1);
    writes[0]!.land();
    await Promise.all(held);
    expect(writes[0]!.committed).toBe(true);
  });

  it('a failed write: the verdict is unchanged, waiting on ctx still ends, and it is logged once', async () => {
    const { binding, writes } = delayedMetrics();
    const { ctx, held } = holdingContext();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(watchStaticFeed(production({ METRICS_DO: binding } as unknown as Env, ctx))).resolves.toBe('newer');
    writes[0]!.fail(new Error('MetricsDO overloaded'));
    await expect(Promise.all(held)).resolves.toBeDefined();
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(String(consoleError.mock.calls[0]![0])).toContain('metrics-write-failed');
    expect(String(consoleError.mock.calls[0]![0])).toContain('static_watch');
  });
});
