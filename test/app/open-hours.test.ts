import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OsmHoursFile } from '../../shared/city/osm-hours';

const NOW = Date.parse('2026-12-14T12:00:00Z');
const DAY = 86_400_000;
const wire = (name = 'Lokalna knjižnica'): OsmHoursFile => ({
  version: 1, builtAt: '2026-12-13T00:00:00Z', osmDate: '2026-12-12T00:00:00Z',
  licence: 'ODbL 1.0', attribution: '© OpenStreetMap contributors', count: 1, venues: 0, dropped: 0,
  origin: [1_597_700, 4_581_200], kinds: ['knjiznica'], name: [name], kind: [0], lon: [0], lat: [0],
  week: ['0800-2000|0800-2000|0800-2000|0800-2000|0800-2000||'],
});

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe('opening-hours artifact cache', () => {
  it('revalidates a successful artifact at most daily and shares pending requests', async () => {
    const { loadOpenHours, openHoursIndex } = await import('../../app/src/core/open-hours');
    const asked: { url: string; cache?: RequestCache }[] = [];
    const fetcher: typeof fetch = async (url, init) => {
      asked.push({ url: String(url), cache: init?.cache });
      return new Response(JSON.stringify(wire(`Knjižnica ${asked.length}`)));
    };
    const first = loadOpenHours(fetcher, NOW);
    expect(loadOpenHours(fetcher, NOW)).toBe(first);
    const index = await first;
    expect(index?.size).toBe(1);
    expect(await loadOpenHours(fetcher, NOW + DAY - 1)).toBe(index);
    expect(asked).toHaveLength(1);
    const next = await loadOpenHours(fetcher, NOW + DAY);
    expect(next).not.toBe(index);
    expect(openHoursIndex()).toBe(next);
    expect(asked).toEqual([
      { url: '/data/osm-hours.json', cache: 'no-cache' },
      { url: '/data/osm-hours.json', cache: 'no-cache' },
    ]);
  });

  it('retains last-good venue data on a failed revalidation and waits an hour before retry', async () => {
    const { loadOpenHours, openHoursIndex } = await import('../../app/src/core/open-hours');
    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls++;
      return calls === 2 ? new Response('unavailable', { status: 503 }) : new Response(JSON.stringify(wire()));
    };
    const first = await loadOpenHours(fetcher, NOW);
    expect(await loadOpenHours(fetcher, NOW + DAY)).toBe(first);
    expect(calls).toBe(2);
    expect(openHoursIndex()).toBe(first);
    expect(await loadOpenHours(fetcher, NOW + DAY + 3_599_999)).toBe(first);
    expect(calls).toBe(2);
    expect(await loadOpenHours(fetcher, NOW + DAY + 3_600_000)).not.toBe(first);
    expect(calls).toBe(3);
  });

  it('makes no new request while hidden or explicitly paused, then revalidates on return', async () => {
    const { loadOpenHours } = await import('../../app/src/core/open-hours');
    let calls = 0;
    const fetcher: typeof fetch = async () => { calls++; return new Response(JSON.stringify(wire())); };
    vi.stubGlobal('document', { hidden: true });
    expect(await loadOpenHours(fetcher, NOW)).toBeNull();
    expect(calls).toBe(0);
    vi.stubGlobal('document', { hidden: false });
    expect(await loadOpenHours(fetcher, NOW, { paused: true })).toBeNull();
    expect(calls).toBe(0);
    const first = await loadOpenHours(fetcher, NOW);
    expect(first?.size).toBe(1);
    expect(calls).toBe(1);
    expect(await loadOpenHours(fetcher, NOW + DAY, { paused: true })).toBe(first);
    expect(calls).toBe(1);
    expect(await loadOpenHours(fetcher, NOW + DAY)).not.toBe(first);
    expect(calls).toBe(2);
  });

  it('the visible feed revalidates a held artifact without repainting unchanged cached data in a loop', async () => {
    const { loadOpenHours } = await import('../../app/src/core/open-hours');
    const { askNearby } = await import('../../app/src/city/feed');
    const { createDefaultI18n } = await import('../../app/src/i18n/create-default-i18n');
    let calls = 0;
    const fetcher: typeof fetch = async () => { calls++; return new Response(JSON.stringify(wire())); };
    vi.stubGlobal('fetch', fetcher);
    await loadOpenHours(fetcher, NOW);
    const onLocalData = vi.fn();
    const ctx = { now: NOW + DAY, snapshots: {}, i18n: createDefaultI18n('hr'), onLocalData };
    const place = { kind: 'address' as const, name: 'Odabrano mjesto', lon: 15.977, lat: 45.812, stop: null, departuresStop: null };
    askNearby(ctx, place);
    expect(calls).toBe(2);
    await loadOpenHours(fetcher, ctx.now);
    expect(onLocalData).toHaveBeenCalledTimes(1);
    askNearby(ctx, place);
    await Promise.resolve();
    expect(calls).toBe(2);
    expect(onLocalData).toHaveBeenCalledTimes(1);
  });

  it('backs off a cold malformed response instead of refetching on each paint', async () => {
    const { loadOpenHours } = await import('../../app/src/core/open-hours');
    let calls = 0;
    const fetcher: typeof fetch = async () => { calls++; return new Response('{}'); };
    expect(await loadOpenHours(fetcher, NOW)).toBeNull();
    expect(await loadOpenHours(fetcher, NOW + 1)).toBeNull();
    expect(calls).toBe(1);
    await loadOpenHours(fetcher, NOW + 3_600_000);
    expect(calls).toBe(2);
  });
});
