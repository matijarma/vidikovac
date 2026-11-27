// GET /api/city/arrivals (worker/routes/arrivals.ts) and its timetable side
// (worker/city/arrival-board.ts): the release-verified shard read, expiry,
// the calls a shard row yields, the route's validation, cache and shadow log,
// and a public answer with no private identity in it.
import { SELF, createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import type { ModuleSnapshot } from '../../worker/feed/schema';
import { ARRIVALS_API, handleArrivals, liveEvidence, type ArrivalsDeps } from '../../worker/routes/arrivals';
import { clearStopScheduleCache, loadStopSchedule, scheduledCalls, type StopSchedule } from '../../worker/city/arrival-board';
import { arrivalQualificationProblems, arrivalRegistry, ARRIVAL_QUALIFICATIONS } from '../../worker/city/arrival-qualifications';
import { CITY_PREFIX } from '../../worker/city/catalogue';
import { contentHash } from '../../worker/city/normalize';
import { scheduleInstant, stopShard, zagrebDay, type ScheduleRun, type SchedulePart } from '../../worker/city/schedules';
import type { TransitReleaseState } from '../../worker/city/transit-release';
import { decodeTransitRelease } from '../../shared/transit-release';
import { ARRIVAL_METHOD_VERSIONS, arrivalCompatibilityKey } from '../../shared/city/arrival-evidence';
import { PUBLIC_ARRIVAL_ROW_FIELDS, publicArrivalsProblems, type ArrivalQualification, type PublicArrivals, type TransitCatalogueEnvelope } from '../../shared/statistika-v2';

const ENV = env as unknown as Env;
afterEach(() => clearStopScheduleCache());

const DAY_MS = 86_400_000;
const NOW = Date.now();
const TODAY = zagrebDay(NOW);
const shiftDay = (day: string, n: number) => new Date(Date.parse(day + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);
const DAYS = Array.from({ length: 15 }, (_, i) => shiftDay(TODAY, i - 1));
const VALID_UNTIL = new Date(scheduleInstant(DAYS[14]!, 0) + DAY_MS).toISOString();
const FETCHED = new Date(NOW - 3_600_000).toISOString();
const RELEASE_ID = '000400-0123456789abcdef';
const GRAPH = '0123456789abcdef';
const PLATFORM = '106_1';
const TRIP = 'TRIP-17-SECRET-0001';
const VEHICLE = 'VEHICLE-SECRET-2214';
/** Seconds past the service day's noon-minus-twelve that put a call `minutes` from now, today. */
const secondsFromNow = (minutes: number) => Math.round((NOW + minutes * 60_000 - scheduleInstant(TODAY, 0)) / 1000);
const TODAY_BIT = 1 << DAYS.indexOf(TODAY);

function part(runs: ScheduleRun[], over: Partial<SchedulePart> = {}): SchedulePart {
  return { schema: 1, operator: 'zet', generatedAt: FETCHED, days: DAYS, validUntil: VALID_UNTIL, releaseId: RELEASE_ID,
    stops: { [PLATFORM]: { name: 'Trg bana J. Jelačića', lon: 15.977, lat: 45.813, runs } }, ...over };
}

async function releaseWith(body: string): Promise<TransitReleaseState> {
  const hash = await contentHash(body);
  const own = stopShard(PLATFORM);
  const chunks = Array.from({ length: 32 }, (_, i) => {
    const p = String(i).padStart(2, '0');
    return p === own ? { hash, bytes: new TextEncoder().encode(body).length, part: p } : { hash: String(i + 1).padStart(64, 'f'), bytes: 10, part: p };
  });
  const release = decodeTransitRelease({
    schema: 1, releaseId: RELEASE_ID, feedVersion: '000400', sourceZipSha256: 'd'.repeat(64), builtAt: new Date(NOW - DAY_MS).toISOString(),
    calendar: { start: shiftDay(TODAY, -30), end: shiftDay(TODAY, 365) }, graphHash: GRAPH,
    motion: { networkSha256: 'a'.repeat(64), tripsSha256: 'b'.repeat(64), expectSha256: 'c'.repeat(64) },
    departures: { from: DAYS[0], through: DAYS[14], validUntil: VALID_UNTIL },
    zet: { id: 'zet-schedule', name: 'ZET GTFS', url: 'https://www.zet.hr/', licence: 'OD', kind: 'schedules', status: 'live', count: 1, fetchedAt: FETCHED, chunks },
  });
  await ENV.MAPS!.put(`${CITY_PREFIX}chunks/${hash}.json`, body);
  return { mode: 'release', release };
}

const run17 = (minutes: number, tripId = TRIP, sequence = 12): ScheduleRun =>
  [TODAY_BIT, secondsFromNow(minutes) + 20, tripId, '17', '17', 'Borongaj', sequence, 0, [secondsFromNow(minutes), 'arrival', true]];

describe('the platform schedule under a release', () => {
  it('reads the release\'s own shard, verified, and refuses one with other bytes', async () => {
    const body = JSON.stringify(part([run17(4)]));
    const state = await releaseWith(body);
    const got = await loadStopSchedule(ENV, PLATFORM, state, NOW);
    expect(got.kind).toBe('ok');
    if (got.kind === 'ok') expect(got.schedule.stop?.runs).toHaveLength(1);
    // The same shard name with different bytes in the store is no shard at all.
    clearStopScheduleCache();
    const hash = state.mode === 'release' ? state.release.zet.chunks.find((c) => c.part === stopShard(PLATFORM))!.hash : '';
    await ENV.MAPS!.put(`${CITY_PREFIX}chunks/${hash}.json`, body.replace('Borongaj', 'Borongax'));
    expect(await loadStopSchedule(ENV, PLATFORM, state, NOW)).toEqual({ kind: 'unavailable', reason: 'arrivals-unavailable' });
  });

  it('is expired after the release\'s departure window and pending for an unreadable release', async () => {
    const state = await releaseWith(JSON.stringify(part([run17(4)])));
    expect(await loadStopSchedule(ENV, PLATFORM, state, Date.parse(VALID_UNTIL))).toEqual({ kind: 'expired' });
    expect(await loadStopSchedule(ENV, PLATFORM, { mode: 'invalid', error: 'transit-release-json' }, NOW)).toEqual({ kind: 'unavailable', reason: 'catalogue-pending' });
  });
});

const catalogue: Pick<TransitCatalogueEnvelope, 'catalogueVersion' | 'platforms' | 'routes'> = {
  catalogueVersion: 'catalogue-test',
  routes: [{ id: '17', name: '17', shortName: '17', mode: 'tram' }, { id: '14', name: '14', shortName: '14', mode: 'tram' }],
  platforms: [{ id: PLATFORM, name: 'Trg bana J. Jelačića', platformName: null, lat: 45.813, lon: 15.977, routeDirections: [
    { routeId: '17', direction: 0, headsign: 'Borongaj', terminalRole: 'none', proxy: 'arrival', pickupAllowed: true, revenue: null },
    { routeId: '14', direction: 1, headsign: 'Mihaljevac', terminalRole: 'outbound', proxy: 'terminal-departure', pickupAllowed: null, revenue: null },
  ] }],
};
const facts = { routeDirections: catalogue.platforms[0]!.routeDirections, routes: new Map(catalogue.routes.map((r) => [r.id, r])) };

describe('calls from shard rows', () => {
  it('takes the passage and arrival clock from the boarding tail, and the catalogue for an older row', () => {
    const schedule: StopSchedule = { days: DAYS, validUntil: VALID_UNTIL, releaseId: RELEASE_ID, stop: { name: 'Trg', lon: 0, lat: 0, runs: [
      run17(4),
      // An older row: no sequence, direction or tail. The catalogue says the 14 to Mihaljevac starts here.
      [TODAY_BIT, secondsFromNow(6), 't14', '14', '14', 'Mihaljevac'],
      // A route the catalogue does not list (no tram or bus mode) and a call two days ahead are left out.
      [TODAY_BIT, secondsFromNow(7), 'tF', 'F', 'F', 'Gornji grad'],
      [1 << DAYS.indexOf(shiftDay(TODAY, 2)), secondsFromNow(8), 'tLater', '17', '17', 'Borongaj', 3, 0],
    ] } };
    const calls = scheduledCalls(schedule, facts, NOW);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ tripId: TRIP, serviceDate: TODAY, stopSequence: 12, direction: 0, proxy: 'arrival', terminalRole: 'none', mode: 'tram', pickupAllowed: true });
    expect(calls[0]!.scheduledArrivalMs! + 20_000).toBe(calls[0]!.scheduledDepartureMs);
    expect(calls[1]).toMatchObject({ tripId: 't14', stopSequence: null, direction: 1, proxy: 'terminal-departure', terminalRole: 'outbound', scheduledArrivalMs: null });
  });
});

// ---- the route -------------------------------------------------------------------------

function snapshot(over: { frameAgoMs?: number; issuedAgoMs?: number; observedAgoMs?: number; nextStopSequence?: number } = {}): ModuleSnapshot {
  const at = (ago: number) => new Date(NOW - ago).toISOString();
  return {
    module: 'zet-rt', tier: 'session', status: 'live', fetchedAt: at(1_000), attribution: { text: 'ZET', url: 'https://www.zet.hr', licence: 'OD' },
    items: [{
      id: `vehicle:${VEHICLE}`, module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '17', at: at(over.observedAgoMs ?? 12_000),
      data: { tripId: TRIP, vehicleId: VEHICLE, releaseId: RELEASE_ID, serviceDate: TODAY, nextStopId: PLATFORM, nextStopSequence: over.nextStopSequence ?? 12,
        nextStopEtaSec: Math.round((NOW + 200_000) / 1000), delaySeconds: 30 },
    }],
    sources: { zet: { status: 'live', itemCount: 1, sourceUpdatedAt: at(over.frameAgoMs ?? 10_000),
      collector: { lastPublishedAtMs: NOW - (over.issuedAgoMs ?? 5_000) } as never, noServiceTrips: [] } },
  };
}

function entry(over: Partial<ArrivalQualification> = {}): ArrivalQualification {
  return { qualificationRegistryId: 'e'.repeat(64), source: 'model', scope: { mode: 'tram', platformId: PLATFORM, routeId: '17', direction: 0, proxy: 'arrival' },
    methodVersion: ARRIVAL_METHOD_VERSIONS.model, catalogueVersion: 'catalogue-test', compatibilityKey: arrivalCompatibilityKey(GRAPH),
    qualificationStatus: 'qualified', validatedAtMs: NOW - DAY_MS, validUntilMs: NOW + DAY_MS, qualificationHorizon: '2-5m', reasons: [], ...over };
}

async function deps(over: Partial<ArrivalsDeps> = {}): Promise<{ deps: ArrivalsDeps; logs: { event: string; fields: Record<string, string | number> }[]; calls: { live: number } }> {
  const state = await releaseWith(JSON.stringify(part([run17(4), run17(15, 'TRIP-17-SECRET-0002', 12)])));
  const logs: { event: string; fields: Record<string, string | number> }[] = [];
  const calls = { live: 0 };
  return {
    logs, calls,
    deps: { now: () => NOW, catalogue: async () => catalogue, release: async () => state, live: async () => { calls.live++; return snapshot(); },
      registry: [], log: (event, fields) => logs.push({ event, fields }), ...over },
  };
}

async function get(host: string, query: string, d: ArrivalsDeps, init?: RequestInit): Promise<Response> {
  const request = new Request(`https://${host}.test${ARRIVALS_API}${query}`, init);
  const ctx = createExecutionContext();
  const response = await handleArrivals(request, ENV, ctx, new URL(request.url), d);
  await waitOnExecutionContext(ctx);
  return response;
}

describe('GET /api/city/arrivals', () => {
  it('before promotion: timetable times, shadow forecasts logged, five seconds at the edge, no private identity', async () => {
    const { deps: d, logs, calls } = await deps();
    const response = await get('arrivals-shadow', `?platform=${PLATFORM}&route=17&direction=0`, d);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=5');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    const text = await response.text();
    const body = JSON.parse(text) as PublicArrivals;
    expect(publicArrivalsProblems(body)).toEqual([]);
    expect(body).toMatchObject({ status: 'timetable', releaseId: RELEASE_ID, catalogueVersion: 'catalogue-test', reasons: ['no-qualified-forecast'] });
    expect(body.rows).toHaveLength(2);
    expect(body.rows[0]).toMatchObject({ source: 'timetable', minutes: null, reasons: ['forecast-unqualified'], serviceDate: TODAY, stopSequence: 12 });
    expect(body.rows[1]!.reasons).toEqual([]);
    for (const row of body.rows) expect(Object.keys(row).sort()).toEqual([...PUBLIC_ARRIVAL_ROW_FIELDS].sort());
    for (const secret of [TRIP, VEHICLE, 'TRIP-17-SECRET-0002']) expect(text).not.toContain(secret);
    // The shadow record carries the join keys the gate needs, privately.
    expect(logs).toHaveLength(1);
    expect(logs[0]!.event).toBe('arrival_shadow');
    const records = JSON.parse(String(logs[0]!.fields.predictions)) as Record<string, unknown>[];
    expect(records.map((r) => [r.source, r.status, r.horizon])).toEqual([['operator', 'shadow', '2-5m'], ['model', 'shadow', '2-5m']]);
    expect(records[0]).toMatchObject({ occurrence: `${TODAY}/${TRIP}/12`, releaseId: RELEASE_ID, issuedAtMs: NOW - 5_000, sourceObservedAtMs: NOW - 12_000 });
    // A second read within five seconds is the edge's copy.
    await get('arrivals-shadow', `?direction=0&route=17&platform=${PLATFORM}`, d);
    expect(calls.live).toBe(1);
  });

  it('a qualified cohort with fresh evidence counts down; the same with a stale frame does not', async () => {
    const live = await get('arrivals-live', `?platform=${PLATFORM}&route=17&direction=0`, (await deps({ registry: [entry()] })).deps);
    const body = await live.json<PublicArrivals>();
    expect(body.status).toBe('ready');
    expect(body.rows[0]).toMatchObject({ source: 'model', minutes: 3, issuedAtMs: NOW - 5_000, sourceObservedAtMs: NOW - 12_000, validUntilMs: NOW + 15_000 });
    const stale = await get('arrivals-stale', `?platform=${PLATFORM}&route=17&direction=0`,
      (await deps({ registry: [entry()], live: async () => snapshot({ frameAgoMs: 40_000 }) })).deps);
    const staleBody = await stale.json<PublicArrivals>();
    expect(staleBody.rows[0]).toMatchObject({ source: 'timetable', minutes: null, reasons: ['forecast-stale'] });
    expect(staleBody.reasons).toEqual(['forecast-source-unavailable']);
  });

  it('drops a call the tram has passed and answers an expired timetable as unavailable', async () => {
    const passed = await (await get('arrivals-passed', `?platform=${PLATFORM}&route=17&direction=0`,
      (await deps({ live: async () => snapshot({ nextStopSequence: 13 }) })).deps)).json<PublicArrivals>();
    expect(passed.rows).toHaveLength(1);
    expect(passed.rows[0]!.atMs).toBeGreaterThan(NOW + 14 * 60_000);
    const expired = await (await get('arrivals-expired', `?platform=${PLATFORM}`, (await deps({ now: () => Date.parse(VALID_UNTIL) + 1 })).deps)).json<PublicArrivals>();
    expect(expired).toMatchObject({ status: 'unavailable', reasons: ['board-expired'], rows: [] });
  });

  it('keeps the timetable when the twin cannot be read, and says so', async () => {
    const body = await (await get('arrivals-no-twin', `?platform=${PLATFORM}`, (await deps({ live: async () => { throw new Error('twin down'); } })).deps)).json<PublicArrivals>();
    expect(body.status).toBe('timetable');
    expect(body.reasons).toEqual(['no-qualified-forecast', 'forecast-source-unavailable']);
    expect(body.rows.length).toBeGreaterThan(0);
  });

  it('rejects what it cannot answer before reading anything', async () => {
    const d = (await deps({ catalogue: async () => { throw new Error('must not load'); } })).deps;
    expect((await get('arrivals-bad', '?route=17', d)).status).toBe(400);
    expect((await get('arrivals-bad', `?platform=${PLATFORM}&direction=2`, d)).status).toBe(400);
    expect((await get('arrivals-bad', `?platform=${PLATFORM}&stop=x`, d)).status).toBe(400);
    expect((await get('arrivals-bad', '?platform=a%20b', d)).status).toBe(400);
    const known = (await deps()).deps;
    expect((await get('arrivals-unknown', '?platform=999_9', known)).status).toBe(404);
    expect((await get('arrivals-unknown', `?platform=${PLATFORM}&route=6`, known)).status).toBe(400);
    expect((await get('arrivals-unknown', `?platform=${PLATFORM}`, known, { method: 'POST' })).status).toBe(405);
  });

  it('answers an unreadable catalogue with a typed unavailable body', async () => {
    const body = await (await get('arrivals-no-catalogue', `?platform=${PLATFORM}`, (await deps({ catalogue: async () => { throw new Error('assets'); } })).deps)).json<PublicArrivals>();
    expect(body).toMatchObject({ status: 'unavailable', reasons: ['arrivals-unavailable'], rows: [] });
  });

  it('is routed through the whole Worker', async () => {
    const response = await SELF.fetch('https://arrivals-self.test/api/city/arrivals?direction=7');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid-platform' });
  });
});

describe('the qualification registry', () => {
  it('ships empty until promotion, and a malformed entry qualifies nothing', () => {
    expect(arrivalQualificationProblems(ARRIVAL_QUALIFICATIONS)).toEqual([]);
    expect(arrivalQualificationProblems([entry()])).toEqual([]);
    const bad = [entry({ qualificationRegistryId: 'nope' }), entry({ qualificationRegistryId: 'f'.repeat(64), methodVersion: 'other' }), entry({ qualificationRegistryId: '1'.repeat(64), validUntilMs: NOW - 2 * DAY_MS })];
    expect(arrivalQualificationProblems(bad)).toHaveLength(3);
    expect(arrivalRegistry([entry(), ...bad]).entries).toEqual([]);
  });

  it('reads the twin payload as decision inputs', () => {
    const evidence = liveEvidence(snapshot())!;
    expect(evidence).toMatchObject({ frameObservedAtMs: NOW - 10_000, issuedAtMs: NOW - 5_000 });
    expect(evidence.vehicles[0]).toMatchObject({ tripId: TRIP, releaseId: RELEASE_ID, serviceDate: TODAY, nextStopSequence: 12, delaySeconds: 30, observedAtMs: NOW - 12_000 });
    expect(liveEvidence({ ...snapshot(), status: 'down' })).toBeNull();
  });
});
