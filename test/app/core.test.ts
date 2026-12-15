import { describe, expect, it, vi } from 'vitest';
import { createFeedStore } from '../../app/src/core/feed-store';
import { createViewStore } from '../../app/src/core/view-store';
import { parseSelection, publicItemKey, selectionParams } from '../../worker/public-selection';
import type { ModuleSnapshot } from '../../worker/feed/schema';

const weather: ModuleSnapshot = {
  module: 'dhmz-now', tier: 'session', status: 'live', fetchedAt: '2026-09-12T12:00:00Z',
  attribution: { text: 'DHMZ', url: 'https://meteo.hr', licence: 'OD' }, items: [],
};

describe('public selection', () => {
  it('bounds arbitrary source ids without embedding their URL or search text', () => {
    const key = publicItemKey('glasnik', 'https://example.org/akt/123');
    expect(key).toMatch(/^[a-f0-9]{16}$/);
    expect(key).toBe(publicItemKey('glasnik', 'https://example.org/akt/123'));
    expect(key).not.toBe(publicItemKey('dogadanja', 'https://example.org/akt/123'));
    const selection = { kind: 'item' as const, module: 'glasnik' as const, id: key };
    expect(parseSelection(selectionParams(selection))).toEqual(selection);
  });
  it('rejects private and unknown params', () => {
    expect(parseSelection({ kind: 'stop', id: '106_1' })).toEqual({ kind: 'stop', id: '106_1' });
    expect(parseSelection({ kind: 'route', id: '6', lat: '45.8' })).toBeNull();
    expect(parseSelection({ kind: 'route', id: 'https://bad' })).toBeNull();
    expect(parseSelection({ kind: 'item', id: '0000000000000000', module: 'unknown' })).toBeNull();
  });
});

describe('feed store', () => {
  it('keeps last-good data but makes failures explicit and clears them on recovery', async () => {
    const fetchData = vi.fn().mockResolvedValueOnce(weather).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(weather);
    const store = createFeedStore({ fetchData, now: () => 1 });
    store.setModules(['dhmz-now']);
    await store.refresh();
    expect(store.snapshot().snapshots['dhmz-now']?.status).toBe('live');
    await store.refresh();
    expect(store.snapshot().snapshots['dhmz-now']?.status).toBe('stale');
    expect(store.snapshot().errors['dhmz-now']).toBe('offline');
    await store.refresh();
    expect(store.snapshot().errors['dhmz-now']).toBeUndefined();
    expect(store.snapshot().snapshots['dhmz-now']?.status).toBe('live');
  });
  it('does not repaint a paused or expired view with a late response', async () => {
    let resolve!: (v: ModuleSnapshot) => void;
    const store = createFeedStore({ fetchData: () => new Promise((r) => { resolve = r; }) });
    const request = store.refresh(['dhmz-now']);
    store.pause(true);
    resolve(weather);
    await request;
    expect(store.snapshot().snapshots['dhmz-now']).toBeUndefined();
  });
  it('resumes with a new request even while a pre-pause request is stuck', async () => {
    let release!: (v: ModuleSnapshot) => void;
    const fetchData = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
      .mockResolvedValueOnce({ ...weather, fetchedAt: '2026-09-12T12:01:00Z' });
    const store = createFeedStore({ fetchData });
    const obsolete = store.refresh(['dhmz-now']);
    store.pause(true);
    store.pause(false);
    await store.refresh(['dhmz-now']);
    release(weather);
    await obsolete;
    expect(fetchData).toHaveBeenCalledTimes(2);
    expect(store.snapshot().snapshots['dhmz-now']?.fetchedAt).toBe('2026-09-12T12:01:00Z');
    expect(store.snapshot().loading.size).toBe(0);
  });
  it('aborts active requests on pause and destroy and leaves no loading behind', async () => {
    const requests: AbortSignal[] = [];
    const store = createFeedStore({ fetchData: (_id, options) => new Promise((_resolve, reject) => {
      if (!options) { reject(new Error('missing request options')); return; }
      requests.push(options.signal);
      options.signal.addEventListener('abort', () => reject(options.signal.reason));
    }) });
    const first = store.refresh(['dhmz-now']);
    expect(requests).toHaveLength(1);
    store.pause(true);
    expect(requests[0]?.aborted).toBe(true);
    await first;
    store.pause(false);
    const second = store.refresh(['dhmz-now']);
    store.destroy();
    expect(requests[1]?.aborted).toBe(true);
    await second;
    expect(store.snapshot().loading.size).toBe(0);
    expect(store.snapshot().errors).toEqual({});
  });
  it('respects each module’s deadline across pause and resume without blocking other modules', async () => {
    let now = 1_000;
    const calls: string[] = [];
    const store = createFeedStore({ now: () => now, fetchData: async (id, options) => {
      calls.push(id);
      if (id === 'dhmz-now') options?.onRetryAfter(61_000);
      return { ...weather, module: id };
    } });
    await store.refresh(['dhmz-now']);
    store.pause(true);
    now = 60_999;
    store.pause(false);
    await store.refresh(['dhmz-now', 'dhmz-cap']);
    expect(calls).toEqual(['dhmz-now', 'dhmz-cap']);
    now = 61_000;
    await store.refresh(['dhmz-now']);
    expect(calls).toEqual(['dhmz-now', 'dhmz-cap', 'dhmz-now']);
  });
  it('marks previously successful subsources stale after the whole client request fails', async () => {
    const composite = { ...weather, sources: { observation: { status: 'live' as const, itemCount: 0, fetchedAt: weather.fetchedAt } } };
    const store = createFeedStore({
      fetchData: vi.fn().mockResolvedValueOnce(composite).mockRejectedValueOnce(new Error('offline')),
    });
    await store.refresh(['dhmz-now']);
    await store.refresh(['dhmz-now']);
    expect(store.snapshot().snapshots['dhmz-now']?.sources?.observation.status).toBe('stale');
  });
});

describe('view store', () => {
  it('retains per-layer filters, excludes private searches from history and keeps the other keys of the fragment', () => {
    const history = { pushState: vi.fn(), replaceState: vi.fn() };
    // An old link's session keys never reach the store: the entry maps the fragment first (core/legacy-fragment.ts).
    const store = createViewStore({ history, location: { pathname: '/', search: '', hash: '#room=R&secret=1' } });
    store.setFilter('search', 'my private address');
    store.navigate('kultura');
    store.navigate('grad-sada', { kind: 'route', id: '6' });
    expect(store.snapshot().filters.search).toBe('my private address');
    const url = history.pushState.mock.calls.at(-1)?.[2];
    expect(url).toContain('room=R');
    expect(url).toContain('kind=route');
    expect(url).toContain('secret=1');
    expect(url).not.toContain('private');
  });
});
