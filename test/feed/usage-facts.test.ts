import { describe, expect, it } from 'vitest';
import { foldTraffic } from '../../shared/stats/usage-facts';
import { cloudflareUsage, usageFacts, type UsageAnswer } from '../../worker/stats/cloudflare-usage';
import type { Env } from '../../worker/env';

const answer: UsageAnswer = {
  accounts: [{ workers: [{ sum: { requests: 1500, errors: 2 }, quantiles: { cpuTimeP50: 900, cpuTimeP99: 5000 }, dimensions: { scriptName: 'kajima' } }, { sum: { requests: 100, errors: 0 }, quantiles: { cpuTimeP50: 1, cpuTimeP99: 1 }, dimensions: { scriptName: 'other' } }],
    objects: [{ sum: { rowsRead: 280_000, rowsWritten: 2700, activeTime: 1_000_000_000 } }], calls: [{ sum: { requests: 9700 } }],
    storage: [['PutObject', 1500], ['GetObject', 300], ['HeadObject', 200], ['DeleteObject', 50], ['ListObjects', 10]].map(([actionType, requests]) => ({ sum: { requests: requests as number }, dimensions: { actionType: actionType as string } })) }],
  zones: [{ traffic: [['HR', 400, 6], ['US', 900, 20], ['TW', 9, 1], ['T1', 30, 2]].map(([clientCountryName, count, visits]) => ({ count: count as number, sum: { edgeResponseBytes: 1000, visits: visits as number }, dimensions: { clientCountryName: clientCountryName as string } })) }],
};
const env = { CF_ANALYTICS: JSON.stringify({ token: 'key', account: 'a', zone: 'z' }) } as Env;

describe('Cloudflare’s own count of a day', () => {
  it('counts the whole account against the limits, and names no country with few requests', () => {
    expect(usageFacts(answer)).toEqual({ requests: 1339, visits: 29, bytes: 4000, countries: { HR: 400, US: 900, XX: 39 }, errors: 2, cpuMs: [0.9, 5],
      used: { workerRequests: 1600, doRequests: 9700, doGbSeconds: 128, rowsRead: 280_000, rowsWritten: 2700, r2Writes: 1510, r2Reads: 500 } });
    expect(usageFacts({ accounts: [], zones: [] })).toBeNull();
  });
  it('asks once a day with the key in the header only, not at all without it, and fails loudly', async () => {
    const asked: RequestInit[] = [], good = (async (_url: string, init: RequestInit) => { asked.push(init); return Response.json({ data: { viewer: answer }, errors: null }); }) as unknown as typeof fetch;
    expect((await cloudflareUsage(env, '2026-12-20', good))?.requests).toBe(1339);
    expect(asked).toHaveLength(1);
    expect(new Headers(asked[0].headers).get('authorization')).toBe('Bearer key');
    expect(JSON.parse(String(asked[0].body)).variables).toMatchObject({ day: '2026-12-20', from: '2026-12-20T00:00:00Z', to: '2026-12-21T00:00:00Z' });
    expect(String(asked[0].body)).not.toContain('key"');
    expect(await cloudflareUsage({} as Env, '2026-12-20', good)).toBeNull();
    await expect(cloudflareUsage(env, '2026-12-20', (async () => new Response('', { status: 403 })) as unknown as typeof fetch)).rejects.toThrow('403');
    await expect(cloudflareUsage(env, '2026-12-20', (async () => Response.json({ data: null, errors: [{ message: 'no access' }] })) as unknown as typeof fetch)).rejects.toThrow('no access');
  });
  it('folds the days, leaving unknown ones empty', () => {
    const day = usageFacts(answer)!;
    expect(foldTraffic([undefined, day, day])).toMatchObject({ requests: [null, 1339, 1339], countries: [['US', 1800], ['HR', 800], ['XX', 78]], cpuMs: [0.9, 5], errors: 4 });
    expect(foldTraffic([undefined])).toBeNull();
  });
});
