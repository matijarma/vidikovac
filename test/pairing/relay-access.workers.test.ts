import { createExecutionContext, env } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { handleAdmin } from '../../worker/routes/admin';
import { verifyAccess } from '../../worker/pairing/access';

const TEAM = 'relay-scope-test.cloudflareaccess.com';
const OWNER = 'owner-test-audience';
const RELAY = 'relay-test-audience';
const PATH = '/api/admin/transit/raw/latest';
const E = env as unknown as Env;
let privateKey: CryptoKey;
let jwks: { keys: (JsonWebKey & { kid: string })[] };
const b64 = (x: Uint8Array) => btoa(String.fromCharCode(...x)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const encode = (x: unknown) => b64(new TextEncoder().encode(JSON.stringify(x)));

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  privateKey = pair.privateKey;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey;
  jwks = { keys: [{ ...jwk, kid: 'relay-scope-key' }] };
});
beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input) !== `https://${TEAM}/cdn-cgi/access/certs`) throw new Error('unexpected network request');
    return new Response(JSON.stringify(jwks));
  });
});
afterEach(() => vi.restoreAllMocks());

async function token(aud: string | string[], override: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const input = `${encode({ alg: 'RS256', kid: 'relay-scope-key' })}.${encode({ iss: `https://${TEAM}`, aud, nbf: now - 1, exp: now + 300, ...override })}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(input));
  return `${input}.${b64(new Uint8Array(signature))}`;
}
function bindings(relay: string | undefined = RELAY): Env {
  return { ...E, APP_ENV: 'production', CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: OWNER,
    CF_ACCESS_RELAY_AUD: relay, RECORDINGS: undefined };
}
function request(jwt: string, path = PATH, method = 'GET') {
  return new Request(`https://old.test${path}`, { method, headers: { 'Cf-Access-Jwt-Assertion': jwt } });
}
async function admin(jwt: string, path = PATH, method = 'GET', e = bindings()) {
  const r = request(jwt, path, method);
  return handleAdmin(r, e, createExecutionContext(), new URL(r.url));
}

describe('separate relay audience is not an admin credential', () => {
  it('accepts a correctly signed relay audience only at its exact GET endpoint', async () => {
    const response = await admin(await token(RELAY));
    // No R2 binding in this test: reaching the relay must disclose only its safe503, not an auth404.
    expect(response?.status).toBe(503);
    expect(await response!.json()).toMatchObject({ version: 1, error: 'relay-unavailable' });
    expect(response!.headers.get('cache-control')).toBe('private, no-store');
  });
  it.each(['POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'])('does not accept the relay audience for %s', async method => {
    const response = await admin(await token(RELAY), PATH, method);
    expect(response?.status).toBe(404);
    expect(await response!.json()).toEqual({ error: 'not-found' });
  });
  it.each([
    ['/api/admin/transit/health', 'GET'], ['/api/admin/transit/baseline', 'GET'],
    ['/api/admin/transit/baseline', 'POST'], ['/api/admin/recovery/snapshots', 'POST'],
    ['/api/admin/beacons', 'GET'], ['/api/admin/beacons', 'POST'],
    ['/api/admin/history/status?month=2026-12', 'GET'], ['/api/admin/history/export?day=2026-12-01', 'POST'],
    [PATH + '/', 'GET'], [PATH + '/anything', 'GET'],
  ])('does not accept a relay token on %s (%s)', async (path, method) => {
    expect((await admin(await token(RELAY), path, method))?.status).toBe(404);
  });
  it('does not grant owner verification even when both audience variables are configured', async () => {
    const jwt = await token(RELAY);
    expect(await verifyAccess(bindings(), request(jwt, '/stats/data.json'))).toBe(false);
    expect(await verifyAccess(bindings(), request(jwt, '/api/admin/transit/baseline', 'POST'))).toBe(false);
  });
  it('preserves the owner audience on old operations and the relay', async () => {
    const jwt = await token(OWNER), e = bindings();
    const response = await admin(jwt, '/api/admin/beacons', 'GET', e);
    expect(response?.status).toBe(200);
    expect(Array.isArray((await response!.json() as { beacons: unknown[] }).beacons)).toBe(true);
    expect((await admin(jwt))?.status).toBe(503);
    expect(e.CF_ACCESS_AUD).toBe(OWNER);
  });
  it('fails closed for an unset or empty relay audience', async () => {
    const jwt = await token(RELAY);
    for (const aud of [undefined, '']) expect((await admin(jwt, PATH, 'GET', { ...bindings(), CF_ACCESS_RELAY_AUD: aud }))?.status).toBe(404);
  });
  it('keeps issuer, expiry and signature checks on the relay path', async () => {
    const good = await token(RELAY), expired = await token(RELAY, { exp: Math.floor(Date.now() / 1000) - 120 });
    const foreign = await token(RELAY, { iss: 'https://foreign.cloudflareaccess.com' });
    for (const jwt of [expired, foreign, good.slice(0, -6) + 'AAAAAA', await token('different-audience'), 'not-a-jwt']) {
      expect((await admin(jwt))?.status).toBe(404);
    }
  });
  it('does not permit a production test-bypass header to stand in for the relay credential', async () => {
    const r = new Request(`https://old.test${PATH}`, { headers: { 'x-e2e-admin-bypass': String(E.E2E_ADMIN_BYPASS) } });
    expect((await handleAdmin(r, bindings(), createExecutionContext(), new URL(r.url)))?.status).toBe(404);
  });
});
