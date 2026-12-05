import { describe, expect, it, vi } from 'vitest';
import { handleMaps } from '../../worker/routes/maps';
import type { Env } from '../../worker/env';

const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
const environment = (assets = vi.fn()) => ({ ASSETS: { fetch: assets } }) as unknown as Env;
const call = (path: string, env = environment(), method = 'GET') => {
  const url = new URL(path, 'https://zagreb.aningfilm.hr');
  return handleMaps(new Request(url, { method }), env, ctx, url);
};

describe('bounded versioned map route', () => {
  it('declines unrelated routes and denies unsupported methods', async () => {
    expect(await call('/api/health')).toBeNull();
    expect((await call('/maps/zagreb-v1/12/2000/1000.mvt', environment(), 'POST'))?.status).toBe(405);
  });
  it('rejects arbitrary archive keys and invalid or noncanonical tile coordinates before R2', async () => {
    for (const path of [
      '/maps/private.pmtiles', '/maps/other/0/0/0.mvt',
      '/maps/zagreb-v1/15/0/0.mvt', '/maps/zagreb-v1/3/8/0.mvt',
      '/maps/zagreb-v1/3/0/8.mvt', '/maps/zagreb-v1/03/0/0.mvt',
      '/maps/zagreb-v1/3/00/0.mvt', '/maps/zagreb-v1/3/0/-1.mvt',
    ]) expect((await call(path))?.status, path).toBe(404);
  });
  it('reports absent map storage as unavailable rather than an empty geographic result', async () => {
    const response = await call('/maps/zagreb-v1/13/4459/2920.mvt');
    expect(response?.status).toBe(503);
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expect(await response?.json()).toEqual({ error: 'map-unavailable' });
  });
  it('serves same-origin glyph data with an explicit binary media type', async () => {
    const fetchAssets = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3])));
    const response = await call('/maps/fonts/Noto%20Sans%20Regular/0-255.pbf', environment(fetchAssets));
    expect(fetchAssets).toHaveBeenCalledTimes(1);
    expect(response?.headers.get('content-type')).toBe('application/x-protobuf');
    expect(new Uint8Array(await response!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe('the tile budget, charged on a miss only', () => {
  const tile = '/maps/zagreb-v1/13/4459/2920.mvt';
  const tileEnv = (allow: boolean, get = vi.fn()) => {
    const limit = vi.fn().mockResolvedValue({ success: allow });
    const open = vi.fn().mockResolvedValue({ success: true });
    return { env: { ASSETS: { fetch: vi.fn() }, MAPS: { get }, RL_TILES: { limit }, RL_OPEN: { limit: open } } as unknown as Env, limit, open, get };
  };
  it('refuses a cold tile over the budget with an uncached 429 before any R2 work', async () => {
    vi.stubGlobal('caches', { default: { match: vi.fn().mockResolvedValue(undefined), put: vi.fn() } });
    try {
      const { env, limit, open, get } = tileEnv(false);
      const response = await call(tile, env);
      expect(response?.status).toBe(429);
      expect(response?.headers.get('retry-after')).toBe('60');
      expect(response?.headers.get('cache-control')).toBe('no-store');
      expect(limit).toHaveBeenCalledTimes(1);
      expect(limit.mock.calls[0]![0]).toEqual({ key: 'tiles:' });
      expect(open).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('serves a cached tile without charging the budget', async () => {
    vi.stubGlobal('caches', { default: { match: vi.fn().mockResolvedValue(new Response(new Uint8Array([7]), { headers: { 'content-type': 'application/x-protobuf' } })), put: vi.fn() } });
    try {
      const { env, limit, get } = tileEnv(false);
      const response = await call(tile, env);
      expect(response?.status).toBe(200);
      expect(new Uint8Array(await response!.arrayBuffer())).toEqual(new Uint8Array([7]));
      expect(limit).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
