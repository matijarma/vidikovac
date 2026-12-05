// Every outbound fetch helper of the Worker names the app the same way: the
// `userAgent` of shared/site.json, so a data owner can see who calls and reach
// the operator, and a change of domain is one edit.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SITE } from '../../shared/site';
import { USER_AGENT, makeFetchContext, upstreamFetch, upstreamFetchConditional } from '../../worker/feed/http';
import { airDetail, identifiedFetch, loadCityLive, type CachedLive } from '../../worker/city/live';
import { catalogueFetch } from '../../worker/city/catalogue';
import { defaultFetchJwks } from '../../worker/access';

const seen: string[] = [];

function stubFetch(): void {
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get('user-agent') ?? '(none)');
    return Response.json({ keys: [] });
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  seen.length = 0;
});

describe('outbound User-Agent', () => {
  it('is shared/site.json\'s, which names the app and its repository and nothing of the old operator', () => {
    expect(SITE.userAgent).toMatch(/^KajIma\/\d/);
    expect(SITE.userAgent).toContain(SITE.host);
    expect(SITE.userAgent).toContain(SITE.repo);
    expect(SITE.userAgent).not.toMatch(/aningfilm/i);
    expect(USER_AGENT).toBe(SITE.userAgent);
  });

  it('is sent by every outbound fetch helper', async () => {
    stubFetch();
    await upstreamFetch('https://example.test/a');
    await upstreamFetchConditional('https://example.test/b', '"etag"');
    await makeFetchContext().fetch('https://example.test/c');
    await identifiedFetch()('https://example.test/d');
    await airDetail('155').catch(() => undefined);
    await catalogueFetch('https://example.test/e');
    await defaultFetchJwks('https://example.test/certs');
    const store = new Map<string, CachedLive>();
    await loadCityLive({ get: async (key) => store.get(key) ?? null, put: async (key, value) => { store.set(key, value); } });
    expect(seen.length).toBeGreaterThanOrEqual(12);
    expect(new Set(seen)).toEqual(new Set([SITE.userAgent]));
  });
});
