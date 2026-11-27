import { env, SELF } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { CITY_PREFIX, MANIFEST_KEY } from '../../worker/city/catalogue';
import { contentHash } from '../../worker/city/normalize';
import { scheduleInstant, zagrebDay } from '../../worker/city/schedules';
import { loadTransitRelease, setDeployedTransitReleaseForTest, transitIdentityOf, type TransitIdentity, type TransitReleaseState } from '../../worker/city/transit-release';
import { catalogueEntryCheck, departuresCheck, learningFields, learningOf, readinessContract, READINESS_CAPABILITIES, transitHealthResponse, type ReadinessContract, type ReadinessInputs } from '../../worker/routes/transit-health';
import contractFixtures from '../fixtures/transit-readiness-contract.json';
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
  afterEach(() => setDeployedTransitReleaseForTest(null));
  it('serves deployment and collector as before, and the contract beside them, for release 0', async () => {
    // Release 0 whatever a previous build left in app/dist: every runtime of this isolate reads no release.
    setDeployedTransitReleaseForTest({ mode: 'legacy' });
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

    // A twin still on the old code: no identity, so no version either (the runner reads that as converging), and unknown.
    const deployment = deploymentReadiness('v2', fulfilled(ready('v1')), fulfilled(ready('v2')), true, fulfilled(ready('v2')));
    const oldTwin = readinessContract(inputs(release, { deployment, twin: { status: 'rejected', reason: new Error('The RPC receiver does not implement the method "transitIdentity".') } }));
    expect(oldTwin.ready).toBe(false);
    expect(oldTwin.components.twin).toEqual({ version: null, releaseId: null, error: 'runtime-api-updating' });
    expect(oldTwin.capabilities.twin).toEqual({ ok: false, releaseId: null, reason: 'runtime-api-updating', unknown: true });
    expect(oldTwin.unknown).toEqual(['twin']);

    // One version everywhere, but the catalogue object reads release 0 and the twin loaded another feed.
    const catalogue = fulfilled<TransitIdentity>(transitIdentityOf('v2', { mode: 'legacy' }));
    const twin = fulfilled<TwinTransitIdentity>({ ...transitIdentityOf('v2', release), releaseId: null, loaded: { feedVersion: '000396', graphHash: null }, consistent: false, error: 'twin-loaded-other-release' });
    const split = readinessContract(inputs(release, { catalogue, twin }));
    expect(split.ready).toBe(false);
    expect(split.components.catalogue).toMatchObject({ version: 'v2', releaseId: null, mode: 'legacy' });
    expect(split.capabilities.catalogue.ok).toBe(false);
    expect(split.capabilities.twin).toEqual({ ok: false, releaseId: null, reason: 'twin-loaded-other-release' });
    expect(split.unknown).toEqual([]);

    // Shards missing from the store.
    const shards = readinessContract(inputs(release, { departures: { ok: false, reason: 'departures-shard-missing' } }));
    expect(shards.ready).toBe(false);expect(shards.capabilities.departures).toEqual({ ok: false, releaseId: RELEASE_ID, reason: 'departures-shard-missing' });
    expect(shards.unknown).toEqual([]);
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
    // The twin's version is its own transit identity's deployment id, not that of a separate health call.
    const older = transitIdentityOf('v1', { mode: 'legacy' });
    const converging = readinessContract(inputs({ mode: 'legacy' }, { deployment: deploymentReadiness('v2', fulfilled(ready('v1')), fulfilled(ready('v2')), true, fulfilled(ready('v2'))),
      twin: fulfilled<TwinTransitIdentity>({ ...older, loaded: null, consistent: true }) }));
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

// The reviewer's three reproductions (review B2), now requiring the fixed contract.
describe('transient readiness evidence is unknown, never a contradiction', () => {
  it('reads an R2 transport failure as unknown departures, with the HTTP status still the deployment\'s', async () => {
    const throwing = { MAPS: { head: async () => { throw new Error('temporary R2 transport failure'); } } } as unknown as Env;
    const departure = await departuresCheck(throwing, release, NOW);
    expect(departure).toEqual({ ok: false, reason: 'departures-store-unavailable', unknown: true });
    const contract = readinessContract(inputs(release, { departures: departure }));
    expect(contract.ready).toBe(false);
    expect(contract.unknown).toEqual(['departures']);
    expect(contract.capabilities.departures).toEqual({ ok: false, releaseId: RELEASE_ID, reason: 'departures-store-unavailable', unknown: true });
  });
  it('gives a component whose transit identity could not be read no version, rather than the health call\'s', () => {
    const contract = readinessContract(inputs(release, { twin: { status: 'rejected', reason: new Error('RPC unavailable') } }));
    expect(contract.components.twin).toEqual({ version: null, releaseId: null, error: 'runtime-unavailable' });
    expect(contract.capabilities.twin).toEqual({ ok: false, releaseId: null, reason: 'runtime-unavailable', unknown: true });
    expect(contract.ready).toBe(false);
  });
  it('takes each version from the identity observation itself, so a Durable Object on the old deployment is never ready', () => {
    const identity = transitIdentityOf('v1', release);
    const contract = readinessContract(inputs(release, { twin: fulfilled<TwinTransitIdentity>({ ...identity, loaded: null, consistent: true }) }));
    expect(contract.components.twin.version).toBe('v1');
    expect(contract.ready).toBe(false);
  });
});

// The Worker's contract joined to the publisher's decision (review B2). Each scenario runs the real checks
// (departuresCheck, catalogueEntryCheck over a store that answers, refuses or loses objects) and the real
// readinessContract; the result must equal test/fixtures/transit-readiness-contract.json byte for byte, and
// test/maintenance/test_transit_maintenance.py feeds the very same documents to the runner's verdict and to a
// full publish. Change either side and one of the two suites fails.
describe('the readiness contract the runner decides on', () => {
  const CANDIDATE = '000399-0123456789abcdef';  // the runner tests' candidate release
  const FIXED = Date.parse('2026-11-27T12:00:00.000Z');
  const day = zagrebDay(FIXED);
  const days = Array.from({ length: 15 }, (_, i) => shift(day, i - 1));
  const window = { from: days[0], through: days[14], validUntil: new Date(scheduleInstant(days[14], 0) + DAY_MS).toISOString() };
  const fetchedAt = new Date(FIXED).toISOString();
  type Store = { headThrows?: boolean; getThrows?: boolean; manifestThrows?: boolean; missing?: string; corrupt?: boolean };
  async function world(store: Store = {}) {
    const body = JSON.stringify({ schema: 1, operator: 'zet', generatedAt: fetchedAt, days, validUntil: window.validUntil, releaseId: CANDIDATE, stops: {} });
    const chunks = [{ hash: await contentHash(body), bytes: new TextEncoder().encode(body).length, part: '00' },
      ...Array.from({ length: 31 }, (_, i) => ({ hash: hex(i + 1), bytes: 2, part: String(i + 1).padStart(2, '0') }))];
    const release = decodeTransitRelease({
      schema: 1, releaseId: CANDIDATE, feedVersion: '000399', sourceZipSha256: 'd'.repeat(64), builtAt: '2026-11-26T11:01:12.000Z',
      calendar: { start: '2026-11-26', end: '2030-12-31' }, graphHash: '0123456789abcdef',
      motion: { networkSha256: 'a'.repeat(64), tripsSha256: 'b'.repeat(64), expectSha256: 'c'.repeat(64) }, departures: { ...window },
      zet: { id: 'zet-schedule', name: 'ZET GTFS', url: 'https://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669', licence: 'OD', kind: 'schedules', status: 'live', count: 1, fetchedAt, chunks },
    });
    const sizes = new Map(chunks.map((c) => [`${CITY_PREFIX}chunks/${c.hash}.json`, c.bytes]));
    const stored = { schema: 1, version: 'stored', generatedAt: fetchedAt, sources: [] };
    const MAPS = {
      head: async (key: string) => {
        if (store.headThrows) throw new Error('R2 transport failure');
        return sizes.has(key) && !key.includes(store.missing ?? '#') ? { size: sizes.get(key)! } : null;
      },
      get: async (key: string) => {
        if (key === MANIFEST_KEY) { if (store.manifestThrows) throw new Error('R2 transport failure'); return { json: async () => stored }; }
        if (store.getThrows) throw new Error('R2 transport failure');
        return key.includes(chunks[0].hash) ? { text: async () => (store.corrupt ? 'x'.repeat(chunks[0].bytes) : body) } : null;
      },
    };
    const env = { MAPS, ASSETS: { fetch: async () => new Response('not found', { status: 404 }) } } as unknown as Env;
    return { env, state: { mode: 'release', release } as TransitReleaseState };
  }
  async function contract(store: Store = {}, over: (base: ReadinessInputs) => Partial<ReadinessInputs> = () => ({}), frontState?: TransitReleaseState): Promise<ReadinessContract> {
    const { env, state } = await world(store);
    const front = frontState ?? state;
    const identity = transitIdentityOf('v2', front);
    const base: ReadinessInputs = {
      deployment: deploymentReadiness('v2', fulfilled(ready('v2')), fulfilled(ready('v2')), true, fulfilled(ready('v2'))), front: identity,
      twin: fulfilled<TwinTransitIdentity>({ ...transitIdentityOf('v2', front), loaded: null, consistent: true }),
      catalogue: fulfilled<TransitIdentity>(transitIdentityOf('v2', front)),
      catalogueEntry: await catalogueEntryCheck(env, front, FIXED), departures: await departuresCheck(env, front, FIXED),
    };
    return readinessContract({ ...base, ...over(base) });
  }
  const scenarios: Record<string, () => Promise<ReadinessContract>> = {
    'release-ready': () => contract(),
    'release-departures-store-unavailable': () => contract({ headThrows: true }),
    'release-departures-read-unavailable': () => contract({ getThrows: true }),
    'release-catalogue-store-unavailable': () => contract({ manifestThrows: true }),
    'release-twin-identity-rejected': () => contract({}, () => ({ twin: { status: 'rejected', reason: new Error('RPC unavailable') } })),
    'release-twin-older-deployment': () => contract({}, (b) => ({ twin: fulfilled<TwinTransitIdentity>({ ...(b.twin as PromiseFulfilledResult<TwinTransitIdentity>).value, deploymentId: 'v1' }) })),
    'release-front-assets-transient': () => contract({}, () => ({}), { mode: 'invalid', error: 'transit-release-motion-http-503', transient: true }),
    // The front's manifest body fails mid-stream (the real loader reads it), while the Durable Objects read theirs.
    'release-front-body-unreadable': async () => {
      const failing = { fetch: async () => new Response(new ReadableStream({ start(c) { c.error(new Error('body transport failure')); } }), { status: 200 }) };
      const front = await loadTransitRelease({ ASSETS: failing as unknown as Fetcher });
      const { state } = await world();
      return contract({}, () => ({ front: transitIdentityOf('v2', front),
        twin: fulfilled<TwinTransitIdentity>({ ...transitIdentityOf('v2', state), loaded: null, consistent: true }), catalogue: fulfilled<TransitIdentity>(transitIdentityOf('v2', state)) }), front);
    },
    'release-shard-missing': () => contract({ missing: hex(7) }),
    'release-shard-corrupt': () => contract({ corrupt: true }),
    'release-catalogue-object-on-release-0': () => contract({}, () => ({ catalogue: fulfilled<TransitIdentity>(transitIdentityOf('v2', { mode: 'legacy' })) })),
    'legacy-ready': () => contract({}, () => ({ catalogueEntry: { ok: true, releaseId: null }, departures: { ok: true } }), { mode: 'legacy' }),
  };
  it('answers every scenario exactly as the shared fixture the runner decides on', async () => {
    const { _comment: _, ...fixtures } = contractFixtures as unknown as Record<string, { release: string | null; verdict: string; contract: ReadinessContract }>;
    const got: Record<string, ReadinessContract> = {};
    for (const [name, make] of Object.entries(scenarios)) got[name] = await make();
    expect(Object.keys(fixtures).sort()).toEqual(Object.keys(scenarios).sort());
    for (const [name, doc] of Object.entries(got)) expect(doc, name).toEqual(fixtures[name].contract);
  });
});

describe('the real route when the manifest body cannot be read', () => {
  afterEach(() => setDeployedTransitReleaseForTest(null));
  it('answers HTTP 200 naming the release unknown, never a contradiction, and the same binding recovers', async () => {
    // Review B2 residual through transitHealthResponse itself: ASSETS resolves, the manifest body stream errors once.
    let broken = true;
    const flaky = { fetch: async (request: Request) => {
      if (broken && new URL(request.url).pathname === '/data/transit-release.json') {
        broken = false;
        return new Response(new ReadableStream({ start(c) { c.error(new Error('temporary body transport failure')); } }), { status: 200 });
      }
      return (testEnv.ASSETS as Fetcher).fetch(request);
    } } as unknown as Fetcher;
    const first = await transitHealthResponse({ ...testEnv, ASSETS: flaky } as Env);
    const doc = await first.json() as ReadinessContract & { deployment: { state: string }; components: Record<string, { error?: string; mode?: string }> };
    expect(first.status).toBe(doc.deployment.state === 'ready' ? 200 : 503);
    expect(doc.ready).toBe(false);
    expect(doc.unknown).toContain('transit-release');
    expect(doc.components.front).toMatchObject({ releaseId: null, mode: 'invalid', error: 'transit-release-body-unreadable' });
    expect(doc.capabilities['transit-release']).toMatchObject({ ok: false, unknown: true });
    // Not remembered: the next call on the same binding reads the deployed manifest again.
    const second = await (await transitHealthResponse({ ...testEnv, ASSETS: flaky } as Env)).json() as ReadinessContract & { components: Record<string, { mode?: string }> };
    expect(second.components.front.mode).not.toBe('invalid');
    expect(second.unknown).not.toContain('transit-release');
  });
});
