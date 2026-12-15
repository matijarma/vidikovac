import { describe, expect, it, vi } from 'vitest';
import * as api from '../../app/src/api';
import { DataError, fetchData } from '../../app/src/api';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('fetchData', () => {
  it('reads a snapshot the service worker served from its cache as stale since the copy was stored (lane L10)', async () => {
    const live = { module: 'zet-rt', tier: 'session', status: 'live', fetchedAt: '2026-12-05T12:00:00.000Z', attribution: { text: 'a', url: 'u', licence: 'l' }, items: [] };
    const cached = async () => new Response(JSON.stringify(live), { headers: { 'content-type': 'application/json', 'x-kajima-stale': '1', 'x-kajima-cached-at': '2026-12-05T12:00:05.000Z' } });
    const s = await fetchData('zet-rt', cached as unknown as typeof fetch);
    expect(s.status).toBe('stale');
    expect(s.staleSince).toBe('2026-12-05T12:00:05.000Z');
    const down = async () => new Response(JSON.stringify({ ...live, status: 'down' }), { headers: { 'content-type': 'application/json', 'x-kajima-stale': '1' } });
    expect((await fetchData('zet-rt', down as unknown as typeof fetch)).status).toBe('down');
    const fresh = async () => new Response(JSON.stringify(live), { headers: { 'content-type': 'application/json' } });
    expect((await fetchData('zet-rt', fresh as unknown as typeof fetch)).status).toBe('live');
  });
  it('aborts a hanging feed request and does not leave a permanent loading state', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('request-timeout')));
      }));
      const request = fetchData('zet-rt', fetchImpl as unknown as typeof fetch);
      const assertion = expect(request).rejects.toThrow('request-timeout');
      await vi.advanceTimersByTimeAsync(15_000);
      await assertion;
    } finally { vi.useRealTimers(); }
  });
  it('cancels a pending feed request when its owner pauses', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('owner-paused')));
      setTimeout(() => resolve(json({})), 0);
    }));
    const request = fetchData('zet-rt', fetchImpl as typeof fetch, { signal: controller.signal });
    controller.abort();
    await expect(request).rejects.toThrow('owner-paused');
  });
  it('passes transport retry hints without treating cache writes as source observations', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-05T12:00:00Z') });
    try {
      const onRetryAfter = vi.fn();
      const base = { module: 'zet-rt', status: 'live', fetchedAt: '2026-12-05T11:59:00Z', sourceUpdatedAt: '2026-12-05T11:58:00Z', items: [] };
      const fromCache = async () => Response.json(base, { headers: {
        'x-kajima-stale': '1', 'x-kajima-cached-at': 'invalid', 'retry-after': '60',
      } });
      expect(await fetchData('zet-rt', fromCache as typeof fetch, { onRetryAfter })).toMatchObject({
        status: 'stale', staleSince: base.fetchedAt, fetchedAt: base.fetchedAt, sourceUpdatedAt: base.sourceUpdatedAt,
      });
      expect(onRetryAfter).toHaveBeenCalledWith(Date.parse('2026-12-05T12:01:00Z'));
      const refused = async () => Response.json({}, { status: 429, headers: { 'retry-after': 'Sat, 05 Dec 2026 12:03:00 GMT' } });
      await expect(fetchData('zet-rt', refused as typeof fetch, { onRetryAfter })).rejects.toMatchObject({ status: 429 });
      expect(onRetryAfter).toHaveBeenLastCalledWith(Date.parse('2026-12-05T12:03:00Z'));
    } finally { vi.useRealTimers(); }
  });
  it('does not promote backend-stale snapshots on an HTTP 200', async () => {
    const snapshot = { module: 'dhmz-now', status: 'stale', fetchedAt: '2026-12-05T12:00:00Z', items: [] };
    expect(await fetchData('dhmz-now', (async () => json(snapshot)) as typeof fetch)).toEqual(snapshot);
  });
  it('asks the public data API with no credential and returns the snapshot (rework 2026-12)', async () => {
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/api/data/zet-rt');
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      expect(init?.credentials).toBeUndefined();
      return json({ module: 'zet-rt', tier: 'session', status: 'live', fetchedAt: 'x', attribution: { text: 'a', url: 'u', licence: 'l' }, items: [] });
    });
    const s = await fetchData('zet-rt', f as unknown as typeof fetch);
    expect(s.module).toBe('zet-rt');
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('throws DataError with the status on a refusal', async () => {
    await expect(fetchData('zet-rt', (async () => json({ error: 'rate-limited' }, 429)) as unknown as typeof fetch)).rejects.toMatchObject({ name: 'DataError', status: 429 });
    expect(new DataError(401).status).toBe(401);
    await expect(fetchData('zet-rt', (async () => new Response('Access denied', { status: 403 })) as typeof fetch))
      .rejects.toMatchObject({ name: 'DataError', status: 403 });
  });
  it('does not mistake an HTML page for a data snapshot', async () => {
    await expect(fetchData('zet-rt', (async () => new Response('<html>Login</html>', { headers: { 'content-type': 'text/html' } })) as typeof fetch))
      .rejects.toMatchObject({ name: 'DataError', status: 502 });
  });
  it('offers no code redemption, no teaser and no model sentences any more', () => {
    expect(Object.keys(api).sort()).toEqual(['DataError', 'dataPriority', 'fetchData', 'requestJson', 'retryAfterAt']);
  });
});
