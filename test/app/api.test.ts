import { describe, expect, it, vi } from 'vitest';
import * as api from '../../app/src/api';
import { DataError, fetchData } from '../../app/src/api';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('fetchData', () => {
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
    expect(Object.keys(api).sort()).toEqual(['DataError', 'dataPriority', 'fetchData', 'requestJson']);
  });
});
