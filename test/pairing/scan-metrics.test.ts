// POST /api/scan's scan_fail counters through the real route and the real
// recordMetric: the 4xx goes back while MetricsDO has not answered, the
// request's ctx holds that write until it lands, and a failed write is logged
// once and changes nothing the phone sees. The three Durable Object modules are
// mocked only because they import 'cloudflare:workers', which this node project
// cannot load; MetricsDO is replaced at its binding (./metrics-fake.ts), so
// nothing between the route and `stub.record` is a stand-in.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import type { ScanError } from '../../worker/protocol';
import { handlePairing } from '../../worker/routes/pairing';
import { brokenMetrics, delayedMetrics, holdingContext, unsettledCount } from './metrics-fake';

const seams = vi.hoisted(() => ({
  owner: null as { kind: 'kiosk' | 'phone'; ownerId: string } | null,
  refusal: 'code-used' as string,
  scope: 'venue' as 'venue' | 'evaluation' | 'dev',
}));

vi.mock('../../worker/do/index-do', () => ({
  indexStub: () => ({ resolve: async () => seams.owner }),
}));
vi.mock('../../worker/do/beacon-do', () => ({
  BEACON_ID_SHAPE: /^[0-9A-HJKMNP-TV-Z]{8}$/,
  beaconStub: () => ({
    redeem: async () => ({ ok: false, error: seams.refusal }),
    screenMetadata: async () => ({ kind: seams.scope === 'venue' ? 'venue' : 'temporary', ...(seams.scope === 'dev' ? { dev: true } : {}) }),
  }),
}));
vi.mock('../../worker/do/room-do', () => ({
  ROOM_ID_SHAPE: /^[0-9A-HJKMNP-TV-Z]{16}$/,
  roomStub: () => ({
    redeemPeer: async () => ({ ok: false, error: seams.refusal }),
    scope: async () => seams.scope,
  }),
}));

const admit: Env['RL_SCAN'] = { limit: async () => ({ success: true }) };
const deny: Env['RL_SCAN'] = { limit: async () => ({ success: false }) };

function scan(body: string): { request: Request; url: URL } {
  const request = new Request('https://vidikovac.test/api/scan', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '198.51.100.40' },
    body,
  });
  return { request, url: new URL(request.url) };
}

const KNOWN_SHAPE = JSON.stringify({ code: 'ZZZZ-ZZZZ' });

interface Case {
  name: string;
  limiter: Env['RL_SCAN'];
  body: string;
  owner: typeof seams.owner;
  scope: typeof seams.scope;
  status: number;
  error: ScanError;
  row: [string, string, string];
}

const CASES: Case[] = [
  { name: 'rate-limited', limiter: deny, body: KNOWN_SHAPE, owner: null, scope: 'venue', status: 429, error: 'rate-limited', row: ['scan_fail', 'rate-limited', 'unattributed'] },
  { name: 'bad-request', limiter: admit, body: 'not json', owner: null, scope: 'venue', status: 400, error: 'bad-request', row: ['scan_fail', 'bad-request', 'unattributed'] },
  { name: 'code-unknown', limiter: admit, body: KNOWN_SHAPE, owner: null, scope: 'venue', status: 404, error: 'code-unknown', row: ['scan_fail', 'code-unknown', 'unattributed'] },
  { name: 'a venue screen refuses the code', limiter: admit, body: KNOWN_SHAPE, owner: { kind: 'kiosk', ownerId: 'BEACON01' }, scope: 'venue', status: 409, error: 'code-used', row: ['scan_fail', 'code-used', 'kiosk'] },
  { name: 'a temporary screen\'s session refuses the code', limiter: admit, body: KNOWN_SHAPE, owner: { kind: 'phone', ownerId: 'ROOM000000000001' }, scope: 'evaluation', status: 409, error: 'code-used', row: ['evaluation', 'scan_fail', 'code-used'] },
];

beforeEach(() => {
  seams.owner = null;
  seams.refusal = 'code-used';
  seams.scope = 'venue';
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/scan: each scan failure counter outlives the response through ctx.waitUntil', () => {
  for (const c of CASES) {
    it(`${c.name}: answers ${c.status} before the write lands, and the request's ctx holds it until it does`, async () => {
      seams.owner = c.owner;
      seams.scope = c.scope;
      const { binding, writes } = delayedMetrics();
      const { ctx, held } = holdingContext();
      const { request, url } = scan(c.body);
      const response = await handlePairing(request, { RL_SCAN: c.limiter, METRICS_DO: binding } as unknown as Env, ctx, url);

      expect(response!.status).toBe(c.status);
      expect(((await response!.json()) as { error: string }).error).toBe(c.error);
      expect(writes.map(({ event, dim1, dim2 }) => [event, dim1, dim2])).toEqual([c.row]);
      expect(writes[0]!.committed).toBe(false);
      expect(held).toHaveLength(1);
      expect(await unsettledCount(held)).toBe(1);

      writes[0]!.land();
      await Promise.all(held);
      expect(writes[0]!.committed).toBe(true);
    });
  }

  it('a DEV screen refusing the code counts nothing and holds nothing', async () => {
    seams.owner = { kind: 'kiosk', ownerId: 'BEACON02' };
    seams.scope = 'dev';
    const { binding, writes } = delayedMetrics();
    const { ctx, held } = holdingContext();
    const { request, url } = scan(KNOWN_SHAPE);
    const response = await handlePairing(request, { RL_SCAN: admit, METRICS_DO: binding } as unknown as Env, ctx, url);
    expect(response!.status).toBe(409);
    expect(writes).toEqual([]);
    expect(held).toEqual([]);
  });

  it('a write MetricsDO rejects: the phone gets the same answer, waiting on ctx still ends, and it is logged once', async () => {
    const { binding, writes } = delayedMetrics();
    const { ctx, held } = holdingContext();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { request, url } = scan(KNOWN_SHAPE);
    const response = await handlePairing(request, { RL_SCAN: admit, METRICS_DO: binding } as unknown as Env, ctx, url);
    expect(response!.status).toBe(404);
    expect(consoleError).not.toHaveBeenCalled();

    writes[0]!.fail(new Error('MetricsDO overloaded'));
    await expect(Promise.all(held)).resolves.toBeDefined();
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(String(consoleError.mock.calls[0]![0])).toContain('metrics-write-failed');
    expect(String(consoleError.mock.calls[0]![0])).toContain('scan_fail');
  });

  it('a METRICS_DO binding that throws while the stub is built: the same answer, nothing held, logged once', async () => {
    const { ctx, held } = holdingContext();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { request, url } = scan('not json');
    const response = await handlePairing(request, { RL_SCAN: admit, METRICS_DO: brokenMetrics() } as unknown as Env, ctx, url);
    expect(response!.status).toBe(400);
    expect(held).toEqual([]);
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(String(consoleError.mock.calls[0]![0])).toContain('metrics-write-failed');
  });
});
