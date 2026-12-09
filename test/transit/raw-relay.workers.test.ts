import { createHash } from 'node:crypto';
import { env, SELF, createExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Gtfs from 'gtfs-realtime-bindings';
import type { Env } from '../../worker/env';
import { handleAdmin } from '../../worker/routes/admin';

const E = env as unknown as Env;
const PATH = '/api/admin/transit/raw/latest', NOW = Date.UTC(2026, 11, 10, 0, 0, 15), SOURCE = 'c'.repeat(64);
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
beforeEach(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  // R2 persists between cases inside this file. Remove only this suite's synthetic acquisitions.
  const listed = await E.RECORDINGS!.list({ prefix: 'zet-rt/capture/' });
  const owned = listed.objects.filter(o => o.key.includes(SOURCE)).map(o => o.key);
  if (owned.length) await E.RECORDINGS!.delete(owned);
});
afterEach(() => { vi.restoreAllMocks(); });
function request(method = 'GET', auth = true, headers: Record<string,string> = {}, search = '') {
  return new Request(`https://vidikovac.test${PATH}${search}`, { method, headers: { ...(auth ? { 'x-e2e-admin-bypass': String(E.E2E_ADMIN_BYPASS) } : {}), ...headers } });
}
function admin(req: Request, bindings: Env = E) { return handleAdmin(req, bindings, createExecutionContext(), new URL(req.url)); }
async function seed(age = 10_000, sequence = 7, withRaw = true, sourceAge = 20_000) {
  const at = NOW - age, id = `zet-rt/capture/${new Date(at).toISOString().slice(0,10).replaceAll('-','/')}/${at}-${sequence}-${SOURCE}`;
  const raw = Gtfs.transit_realtime.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0', timestamp: (NOW - sourceAge) / 1000 }, entity: [] }).finish();
  const receipt = { version: 1, sourceObjectId: SOURCE, sequence, attemptedAtMs: at, responseAtMs: at + 1, receivedAtMs: at + 2,
    httpStatus: 200, outcome: 'http_success', nextFetchAtMs: at + 10_000, retryAfterAtMs: null, artifactFeedVersion: '000399',
    rawKey: `${id}.pb`, rawBytes: raw.length, rawSha256: sha(raw), rawRecording: 'stored', forecastMethod: 'original-method', extra: { keep: true } };
  const text = JSON.stringify(receipt, null, 2);
  await E.RECORDINGS!.put(`${id}.json`, text);
  if (withRaw) await E.RECORDINGS!.put(receipt.rawKey, raw);
  return { id, raw, receipt, text };
}

describe('Access-protected old raw relay', () => {
  it('retains uniform unauthorized404 before accessing R2, including a test bypass presented in production', async () => {
    let reads = 0;
    const bindings = new Proxy({ ...E, APP_ENV: 'production', CF_ACCESS_AUD: undefined, CF_ACCESS_TEAM_DOMAIN: undefined } as Env,
      { get(target, p, receiver) { if (p === 'RECORDINGS') { reads++; throw new Error('must not inspect evidence without Access'); } return Reflect.get(target,p,receiver); } });
    for (const auth of [false,true]) {
      const response = await admin(request('GET',auth),bindings);
      expect(response!.status).toBe(404); expect(await response!.json()).toEqual({ error: 'not-found' });
    }
    expect(reads).toBe(0);
  });

  it('reads real R2 pairs but never consults Twin/other bindings, fetches upstream, or writes/deletes R2', async () => {
    const p = await seed(), forbidden: string[] = [];
    const recordings = new Proxy(E.RECORDINGS!, { get(target, prop) {
      if (prop === 'put' || prop === 'delete') { forbidden.push(String(prop)); throw new Error('read only'); }
      const value = Reflect.get(target,prop,target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const bindings = new Proxy({ ...E, RECORDINGS: recordings }, { get(target,prop,receiver) {
      if (String(prop).endsWith('_DO') || ['ASSETS','FEED','AI'].includes(String(prop))) { forbidden.push(String(prop)); throw new Error('no collector/publisher invocation'); }
      return Reflect.get(target,prop,receiver);
    } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('relay cannot acquire'));
    const r = await admin(request(), bindings); expect(r!.status).toBe(200);
    const body = await r!.json() as { version: number; acquisitionId: string; receipt: unknown; receiptSha256: string;
      frame: { data: string; rawSha256: string; rawBytes: number; sourceHeaderSec: number }; servedAtMs: number; freshness: unknown };
    expect(body).toMatchObject({ version: 1, kind: 'zet-raw-relay', acquisitionId: p.id, receipt: p.receipt,
      receiptSha256: sha(p.text), servedAtMs: NOW, freshness: { receiptAgeMs: 9998, sourceAgeMs: 20_000, stale: false } });
    expect(Buffer.from(body.frame.data,'base64')).toEqual(Buffer.from(p.raw)); expect(body.frame.rawSha256).toBe(sha(p.raw)); expect(body.frame.rawBytes).toBe(p.raw.length);
    expect(r!.headers.get('cache-control')).toBe('private, no-store'); expect(r!.headers.get('vary')).toBe('If-None-Match');
    expect(r!.headers.get('x-content-type-options')).toBe('nosniff'); expect(r!.headers.get('access-control-allow-origin')).toBeNull();
    expect(forbidden).toEqual([]); expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('dispatches the exact path through the real Worker and rejects other methods and queries', async () => {
    await seed();
    const r = await SELF.fetch(request()); expect(r.status).toBe(200);
    for (const method of ['POST','PUT','DELETE','HEAD','OPTIONS']) {
      const r = await admin(request(method)); expect(r!.status).toBe(405); expect(r!.headers.get('allow')).toBe('GET');
    }
    for (const query of ['?key=private/secret','?ignored=1']) {
      const r = await admin(request('GET',true,{},query)); expect(r!.status).toBe(400); expect(await r!.json()).toEqual({ version: 1, error: 'relay-query-not-supported' });
    }
    const other = new Request('https://vidikovac.test'+PATH+'/elsewhere', { headers: {'x-e2e-admin-bypass':String(E.E2E_ADMIN_BYPASS)} });
    expect((await admin(other))!.status).toBe(404);
  });

  it('304 responses retain original identity/clocks and disclose ageing, including weak/list/* validators', async () => {
    const p = await seed(), first = (await admin(request()))!, etag = first.headers.get('etag')!;
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    await first.arrayBuffer();
    vi.spyOn(Date,'now').mockReturnValue(NOW + 25_000);
    for (const validator of [etag, `W/${etag}`, `"other", W/${etag}`, '*']) {
      const r = (await admin(request('GET',true,{'if-none-match':validator})))!;
      expect(r.status).toBe(304); expect(await r.text()).toBe('');
      expect(r.headers.get('etag')).toBe(etag); expect(r.headers.get('x-kajima-acquisition-id')).toBe(p.id);
      expect(r.headers.get('x-kajima-received-at-ms')).toBe(String(NOW - 9998));
      expect(r.headers.get('x-kajima-source-header-sec')).toBe(String((NOW-20_000)/1000));
      expect(r.headers.get('x-kajima-served-at-ms')).toBe(String(NOW+25_000));
      expect(r.headers.get('x-kajima-receipt-age-ms')).toBe('34998'); expect(r.headers.get('x-kajima-source-age-ms')).toBe('45000');
      expect(r.headers.get('x-kajima-frame-stale')).toBe('true');
      expect(r.headers.get('x-kajima-raw-sha256')).toBe(sha(p.raw)); expect(r.headers.get('x-kajima-receipt-sha256')).toBe(sha(p.text));
      expect(r.headers.get('cache-control')).toBe('private, no-store');
    }
    for (const validator of ['"other"',etag.slice(1,-1),`"${etag.slice(1,-2)}"`, `garbage${etag}`]) {
      const r = (await admin(request('GET',true,{'if-none-match':validator})))!; expect(r.status).toBe(200); await r.arrayBuffer();
    }
  });

  it('uses response time in200 and304 headers when R2 reads cross the30s freshness boundary', async () => {
    const p = await seed(29_000, 7, true, 29_000), initial = (await admin(request()))!;
    const etag = initial.headers.get('etag')!; await initial.arrayBuffer();
    const recordings = new Proxy(E.RECORDINGS!, { get(target, prop) {
      if (prop === 'get') return async (key: string) => {
        const value = await target.get(key);
        if (key.endsWith('.pb')) vi.spyOn(Date,'now').mockReturnValue(NOW + 2000);
        return value;
      };
      const value = Reflect.get(target,prop,target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    for (const validator of [null, etag]) {
      vi.spyOn(Date,'now').mockReturnValue(NOW);
      const r = (await admin(request('GET',true,validator ? {'if-none-match':validator} : {}),{...E,RECORDINGS:recordings}))!;
      expect(r.status).toBe(validator ? 304 : 200); expect(r.headers.get('etag')).toBe(etag);
      expect(r.headers.get('x-kajima-served-at-ms')).toBe(String(NOW + 2000));
      expect(r.headers.get('x-kajima-received-at-ms')).toBe(String(p.receipt.receivedAtMs));
      expect(r.headers.get('x-kajima-source-header-sec')).toBe(String((NOW - 29_000) / 1000));
      expect(r.headers.get('x-kajima-source-age-ms')).toBe('31000'); expect(r.headers.get('x-kajima-receipt-age-ms')).toBe('30998');
      expect(r.headers.get('x-kajima-frame-stale')).toBe('true');
      if (validator) expect(await r.text()).toBe('');
      else expect(await r.json()).toMatchObject({ servedAtMs: NOW + 2000, receipt: p.receipt, freshness: { stale: true, sourceAgeMs: 31_000, receiptAgeMs: 30_998 } });
    }
  });

  it('timestamps a503 at the budget expiry rather than at request admission', async () => {
    const recordings = new Proxy(E.RECORDINGS!, { get(target, prop) {
      if (prop === 'list') return async (options: R2ListOptions) => {
        const value = await target.list(options); vi.spyOn(Date,'now').mockReturnValue(NOW + 3100); return value;
      };
      const value = Reflect.get(target,prop,target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const r = (await admin(request(), {...E,RECORDINGS:recordings}))!;
    expect(r.status).toBe(503);expect(await r.json()).toEqual({version:1,error:'relay-unavailable',servedAtMs:NOW+3100});
  });

  it('returns200 for a newer acquisition even if protobuf bytes are identical', async () => {
    await seed(); const previous = (await admin(request()))!;const etag=previous.headers.get('etag')!;await previous.arrayBuffer();
    const next=await seed(1000,8);const r=(await admin(request('GET',true,{'if-none-match':etag})))!;
    expect(r.status).toBe(200); expect(r.headers.get('etag')).not.toBe(etag); expect((await r.json() as {acquisitionId:string}).acquisitionId).toBe(next.id);
  });

  it('falls back only to an existing complete pair, then returns503 without refreshing when it expires', async () => {
    const good=await seed(30_000,7);await seed(1000,8,false);
    const r=(await admin(request()))!;expect(r.status).toBe(200);expect((await r.json() as {acquisitionId:string}).acquisitionId).toBe(good.id);
    vi.spyOn(Date,'now').mockReturnValue(NOW+181_000);
    const old=(await admin(request('GET',true,{'if-none-match':'*'})))!;
    expect(old.status).toBe(503);expect(old.headers.get('retry-after')).toBe('10');
    expect(await old.json()).toEqual({version:1,error:'relay-no-complete-frame',servedAtMs:NOW+181_000});
  });

  it('returns sanitized no-store503 for missing storage without asking another binding or upstream', async () => {
    const r=(await admin(request(),{...E, RECORDINGS: undefined}))!;
    expect(r.status).toBe(503);expect(r.headers.get('cache-control')).toBe('private, no-store');expect(r.headers.get('retry-after')).toBe('10');
    expect(await r.json()).toEqual({version:1,error:'relay-unavailable',servedAtMs:NOW});
  });
});
