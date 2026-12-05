// worker/feed/cache.ts's source_fetch counters through the default sink: with no
// recordMetric in deps, every outcome (ok, partial, stale, error) goes to the real
// recordMetric with the caller's ctx attached, so the write is held by
// ctx.waitUntil until MetricsDO answers. An injected sink keeps its old shape and
// is called as it is. In node: the Cache API is a no-op, KV a stub, the upstream
// the registry's own fetcher seam, and MetricsDO is replaced at its binding.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { getModule } from '../../worker/feed/cache';
import { MODULES, clearFetcherOverrides, setFetcherForTest } from '../../worker/feed/registry';
import type { ModuleSnapshot } from '../../worker/feed/schema';
import type { ServerEvent } from '../../shared/metric-events';
import { delayedMetrics, holdingContext, unsettledCount } from '../open/metrics-fake';

const NOW = new Date('2026-09-11T10:00:00.000Z');
const now = () => NOW;
const spec = MODULES.emsc;

function fetched(over: Partial<ModuleSnapshot> = {}): Omit<ModuleSnapshot, 'status' | 'staleSince'> {
  return {
    module: 'emsc',
    tier: spec.tier,
    fetchedAt: NOW.toISOString(),
    attribution: spec.attribution,
    items: [{ id: 'q1', module: 'emsc', kind: 'quake', tier: spec.tier, title: 'Potres' }],
    ...over,
  };
}

/** KV holding `saved` as the last good copy (or nothing). */
function feedKv(saved: ModuleSnapshot | null): Env['FEED'] {
  return { get: async () => saved, put: async () => undefined } as unknown as Env['FEED'];
}

beforeEach(() => {
  vi.stubGlobal('caches', { default: { match: async () => undefined, put: async () => undefined } });
});

afterEach(() => {
  clearFetcherOverrides();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const OUTCOMES: [string, () => void, ModuleSnapshot | null][] = [
  ['ok', () => setFetcherForTest('emsc', async () => fetched()), null],
  ['partial', () => setFetcherForTest('emsc', async () => fetched({ sources: { a: { status: 'live', itemCount: 1 }, b: { status: 'down', itemCount: 0 } } })), null],
  ['stale', () => setFetcherForTest('emsc', async () => { throw new Error('upstream 503'); }), { ...fetched({ fetchedAt: new Date(NOW.getTime() - 60_000).toISOString() }), status: 'live' }],
  ['error', () => setFetcherForTest('emsc', async () => { throw new Error('upstream 503'); }), null],
];

describe('getModule: source_fetch through the default sink is held by the caller\'s ctx', () => {
  it.each(OUTCOMES)('%s: the snapshot is returned while the write is in flight, and ctx holds it until it lands', async (outcome, arrange, saved) => {
    arrange();
    const { binding, writes } = delayedMetrics();
    const { ctx, held } = holdingContext();
    const env = { FEED: feedKv(saved), METRICS_DO: binding } as unknown as Env;

    const snapshot = await getModule(env, ctx, 'emsc', { now });
    expect(snapshot.module).toBe('emsc');
    expect(writes.map(({ event, dim1, dim2 }) => [event, dim1, dim2])).toEqual([['source_fetch', 'emsc', outcome]]);
    expect(writes[0]!.committed).toBe(false);
    // The Cache API and KV writes are held as well and have settled; only the counter has not.
    expect(await unsettledCount(held)).toBe(1);

    writes[0]!.land();
    await Promise.all(held);
    expect(writes[0]!.committed).toBe(true);
  });

  it('a failed write is logged once and changes nothing the caller gets', async () => {
    setFetcherForTest('emsc', async () => fetched());
    const { binding, writes } = delayedMetrics();
    const { ctx, held } = holdingContext();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const snapshot = await getModule({ FEED: feedKv(null), METRICS_DO: binding } as unknown as Env, ctx, 'emsc', { now });
    expect(snapshot.status).toBe('live');
    writes[0]!.fail(new Error('MetricsDO overloaded'));
    await expect(Promise.all(held)).resolves.toBeDefined();
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(String(consoleError.mock.calls[0]![0])).toContain('metrics-write-failed');
    expect(String(consoleError.mock.calls[0]![0])).toContain('source_fetch');
  });

  it('an injected sink keeps its four-argument shape, is called as it is, and nothing reaches MetricsDO', async () => {
    setFetcherForTest('emsc', async () => fetched());
    const { binding, writes } = delayedMetrics();
    const { ctx, held } = holdingContext();
    const events: [ServerEvent, string | undefined, string | undefined][] = [];
    const sink = (_env: Env, event: ServerEvent, dim1?: string, dim2?: string) => {
      events.push([event, dim1, dim2]);
    };
    await getModule({ FEED: feedKv(null), METRICS_DO: binding } as unknown as Env, ctx, 'emsc', { now, recordMetric: sink });
    expect(events).toEqual([['source_fetch', 'emsc', 'ok']]);
    expect(writes).toEqual([]);
    expect(await unsettledCount(held)).toBe(0);
  });
});
