import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { CITY_PREFIX, MANIFEST_KEY } from '../../worker/city/catalogue';
import { contentHash } from '../../worker/city/normalize';
import { scheduleInstant, zagrebDay } from '../../worker/city/schedules';
import { transitIdentityOf, type TransitIdentity, type TransitReleaseState } from '../../worker/city/transit-release';
import { catalogueEntryCheck, departuresCheck, learningFields, learningOf, readinessContract, READINESS_CAPABILITIES, type ReadinessInputs } from '../../worker/routes/transit-health';
import { deploymentReadiness } from '../../worker/twin/readiness';
import type { TwinTransitIdentity } from '../../worker/twin/transit-identity';
import { decodeTransitRelease } from '../../shared/transit-release';

const testEnv = env as unknown as Env;
const URL_ = 'https://vidikovac.test/api/admin/transit/health';
const RELEASE_ID = '000398-0123456789abcdef';
const DAY_MS = 86_400_000;
const NOW = Date.now();
const TODAY = zagrebDay(NOW);
const shift = (day: string, n: number) => new Date(Date.parse(day + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);
const DAYS = Array.from({ length: 15 }, (_, i) => shift(TODAY, i - 1));
const WINDOW = { from: DAYS[0], through: DAYS[14], validUntil: new Date(scheduleInstant(DAYS[14], 0) + DAY_MS).toISOString() };
const FETCHED = new Date(NOW).toISOString();
const hex = (n: number) => n.toString(16).padStart(64, '0');

function releaseOf(chunks: { hash: string; bytes: number; part: string }[]) {
  return decodeTransitRelease({
    schema: 1, releaseId: RELEASE_ID, feedVersion: '000398', sourceZipSha256: 'd'.repeat(64), builtAt: new Date(NOW - DAY_MS).toISOString(),
    calendar: { start: shift(TODAY, -30), end: shift(TODAY, 365) }, graphHash: '0123456789abcdef',
    motion: { networkSha256: 'a'.repeat(64), tripsSha256: 'b'.repeat(64), expectSha256: 'c'.repeat(64) }, departures: { ...WINDOW },
    zet: { id: 'zet-schedule', name: 'ZET GTFS', url: 'https://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669', licence: 'OD', kind: 'schedules', status: 'live', count: 1, fetchedAt: FETCHED, chunks },
  });
}
/** 32 stored shards: '00' a real one cut for the release, the rest only their declared size. */
async function storedRelease(): Promise<TransitReleaseState> {
  const body = JSON.stringify({ schema: 1, operator: 'zet', generatedAt: FETCHED, days: DAYS, validUntil: WINDOW.validUntil, releaseId: RELEASE_ID, stops: {} });
  const chunks = [{ hash: await contentHash(body), bytes: new TextEncoder().encode(body).length, part: '00' }];
  await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${chunks[0].hash}.json`, body);
  for (let i = 1; i < 32; i++) {
    chunks.push({ hash: hex(i), bytes: 2, part: String(i).padStart(2, '0') });
    await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${hex(i)}.json`, '{}');
  }
  return { mode: 'release', release: releaseOf(chunks) };
}

const fulfilled = <T>(value: T): PromiseSettledResult<T> => ({ status: 'fulfilled', value });
const ready = (id: string) => ({ deploymentId: id, apiVersion: 1 as const, statsPaging: true });
function inputs(state: TransitReleaseState, over: Partial<ReadinessInputs> = {}): ReadinessInputs {
  const identity = transitIdentityOf('v2', state);
  return {
    deployment: deploymentReadiness('v2', fulfilled(ready('v2')), fulfilled(ready('v2')), true, fulfilled(ready('v2'))),
    front: identity,
    twin: fulfilled<TwinTransitIdentity>({ ...identity, loaded: null, consistent: true }),
    catalogue: fulfilled<TransitIdentity>(identity),
    catalogueEntry: { ok: true, releaseId: identity.releaseId },
    departures: { ok: true },
    ...over,
  };
}
const release: TransitReleaseState = { mode: 'release', release: releaseOf(Array.from({ length: 32 }, (_, i) => ({ hash: hex(i + 1), bytes: 2, part: String(i).padStart(2, '0') }))) };

describe('the transit readiness contract', () => {
  it('serves deployment and collector as before, and the contract beside them, for release 0', async () => {
    const response = await SELF.fetch(URL_, { headers: { 'x-e2e-admin-bypass': String(testEnv.E2E_ADMIN_BYPASS) } });
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown> & ReturnType<typeof readinessContract>;
    expect(Object.keys(body).slice(0, 2)).toEqual(['deployment', 'collector']);
    expect(body).toMatchObject({ deployment: { state: 'ready' }, collector: { version: 1 }, schema: 1, ready: true });
    const versions = new Set(Object.values(body.components).map((c) => c.version));
    expect(versions.size).toBe(1);expect([...versions][0]).toEqual(expect.any(String));
    for (const c of Object.values(body.components)) expect(c.releaseId).toBeNull();
    for (const name of READINESS_CAPABILITIES) expect(body.capabilities[name]).toMatchObject({ ok: true, releaseId: null });
    // The learning epoch for /stats: until lane A's TwinDO.learningBaseline is on this base the Twin cannot say,
    // and that is reported as such, never as legacy learning.
    if ('learning' in body) expect(body.learning === null || typeof body.learning === 'object').toBe(true);
    else expect(body.learningError).toBe('runtime-api-updating');
  });

  it('carries the learning epoch as lane A\'s Twin reports it, null for legacy learning, and an error when it cannot say', () => {
    expect(learningOf({ status: 'legacy' })).toBeNull();
    expect(learningOf({ status: 'active', epoch: 1, method: 'learn-histograms-v1', activatedAt: 1795780000000, snapshotId: null, quarantines: 1 }))
      .toEqual({ epoch: 1, method: 'learn-histograms-v1', activatedAt: 1795780000000 });
    expect(learningOf({ status: 'active', epoch: 2, method: 'm', activatedAt: 1, checkpointAtMs: 2 })).toEqual({ epoch: 2, method: 'm', activatedAt: 1, checkpointAtMs: 2 });
    for (const bad of [null, 'legacy', {}, { status: 'active', epoch: 0, method: 'm', activatedAt: 1 }, { status: 'active', epoch: 1, activatedAt: 1 }])
      expect(learningOf(bad)).toBeUndefined();
    expect(learningFields(fulfilled({ status: 'legacy' }))).toEqual({ learning: null });
    expect(learningFields(fulfilled({ status: 'active', epoch: 1, method: 'm', activatedAt: 5 }))).toEqual({ learning: { epoch: 1, method: 'm', activatedAt: 5 } });
    expect(learningFields(fulfilled({ status: 'weird' }))).toEqual({ learningError: 'learning-baseline-invalid' });
    expect(learningFields({ status: 'rejected', reason: new Error('The RPC receiver does not implement the method "learningBaseline".') })).toEqual({ learningError: 'runtime-api-updating' });
    expect(learningFields({ status: 'rejected', reason: new Error('boom') })).toEqual({ learningError: 'runtime-unavailable' });
  });

  it('is ready under a release only when every runtime serves it, and says which one does not', () => {
    const all = readinessContract(inputs(release));
    expect(all.ready).toBe(true);
    for (const c of Object.values(all.components)) expect(c).toMatchObject({ version: 'v2', releaseId: RELEASE_ID });
    for (const name of READINESS_CAPABILITIES) expect(all.capabilities[name]).toMatchObject({ ok: true, releaseId: RELEASE_ID });

    // A twin still on the old code: another version, no identity, not ready.
    const deployment = deploymentReadiness('v2', fulfilled(ready('v1')), fulfilled(ready('v2')), true, fulfilled(ready('v2')));
    const oldTwin = readinessContract(inputs(release, { deployment, twin: { status: 'rejected', reason: new Error('The RPC receiver does not implement the method "transitIdentity".') } }));
    expect(oldTwin.ready).toBe(false);
    expect(oldTwin.components.twin).toEqual({ version: 'v1', releaseId: null, error: 'runtime-api-updating' });
    expect(oldTwin.capabilities.twin).toMatchObject({ ok: false, releaseId: null, reason: 'runtime-api-updating' });

    // One version everywhere, but the catalogue object reads release 0 and the twin loaded another feed.
    const catalogue = fulfilled<TransitIdentity>(transitIdentityOf('v2', { mode: 'legacy' }));
    const twin = fulfilled<TwinTransitIdentity>({ ...transitIdentityOf('v2', release), releaseId: null, loaded: { feedVersion: '000396', graphHash: null }, consistent: false, error: 'twin-loaded-other-release' });
    const split = readinessContract(inputs(release, { catalogue, twin }));
    expect(split.ready).toBe(false);
    expect(split.components.catalogue).toMatchObject({ version: 'v2', releaseId: null, mode: 'legacy' });
    expect(split.capabilities.catalogue.ok).toBe(false);
    expect(split.capabilities.twin).toMatchObject({ ok: false, releaseId: null, reason: 'twin-loaded-other-release' });

    // Shards missing from the store.
    const shards = readinessContract(inputs(release, { departures: { ok: false, reason: 'departures-shard-missing' } }));
    expect(shards.ready).toBe(false);expect(shards.capabilities.departures).toMatchObject({ ok: false, releaseId: RELEASE_ID, reason: 'departures-shard-missing' });
  });

  it('is never ready on an unreadable release, and release 0 is ready with null identities', () => {
    const broken: TransitReleaseState = { mode: 'invalid', error: 'transit-release-motion-trips-sha256' };
    const invalid = readinessContract(inputs(broken, { departures: { ok: false, reason: 'transit-release-invalid' }, catalogueEntry: { ok: false, releaseId: null } }));
    expect(invalid.ready).toBe(false);
    expect(invalid.components.front).toMatchObject({ releaseId: null, mode: 'invalid', error: 'transit-release-motion-trips-sha256' });
    expect(invalid.capabilities['transit-release']).toMatchObject({ ok: false, reason: 'transit-release-motion-trips-sha256' });
    const legacy = readinessContract(inputs({ mode: 'legacy' }));
    expect(legacy.ready).toBe(true);
    for (const c of Object.values(legacy.components)) expect(c.releaseId).toBeNull();
    // A deployment still converging is not ready, whatever the transit state.
    const converging = readinessContract(inputs({ mode: 'legacy' }, { deployment: deploymentReadiness('v2', fulfilled(ready('v1')), fulfilled(ready('v2')), true, fulfilled(ready('v2'))) }));
    expect(converging.ready).toBe(false);expect(converging.components.twin.version).toBe('v1');
  });

  it('checks the release\'s shards in the store and its catalogue entry', async () => {
    const state = await storedRelease();
    expect(await departuresCheck(testEnv, state, NOW)).toEqual({ ok: true });
    expect(await departuresCheck(testEnv, state, Date.parse(WINDOW.validUntil))).toEqual({ ok: false, reason: 'departures-expired' });
    expect(await departuresCheck(testEnv, { mode: 'legacy' }, NOW)).toEqual({ ok: true });
    await testEnv.MAPS!.delete(`${CITY_PREFIX}chunks/${hex(7)}.json`);
    expect(await departuresCheck(testEnv, state, NOW)).toEqual({ ok: false, reason: 'departures-shard-missing' });
    const probe = (state as Extract<TransitReleaseState, { mode: 'release' }>).release.zet.chunks[0];
    await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${hex(7)}.json`, '{}');
    await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${probe.hash}.json`, 'x'.repeat(probe.bytes));
    expect(await departuresCheck(testEnv, state, NOW)).toEqual({ ok: false, reason: 'departures-shard-invalid' });

    await testEnv.MAPS!.put(MANIFEST_KEY, JSON.stringify({ schema: 1, version: 'stored', generatedAt: FETCHED, sources: [] }));
    expect(await catalogueEntryCheck(testEnv, state, NOW)).toEqual({ ok: true, releaseId: RELEASE_ID });
    expect(await catalogueEntryCheck(testEnv, state, Date.parse(WINDOW.validUntil))).toEqual({ ok: false, releaseId: RELEASE_ID, reason: 'transit-release-expired' });
    expect(await catalogueEntryCheck(testEnv, { mode: 'legacy' }, NOW)).toEqual({ ok: true, releaseId: null });
  });
});
