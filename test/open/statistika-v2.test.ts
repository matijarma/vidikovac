import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type { PublicTransitReport, TransitCatalogueEnvelope, TransitReportQuery } from '../../shared/statistika-v2';
import { HOUR_MS, passengerWaitCell, type WaitCell } from '../../shared/motion/transit-history';
import type { BoardingProxy, BoardingScope, StopVisit } from '../../shared/transit-observations';
import { buildTransitCatalogue, transitCatalogueEnvelope } from '../../worker/stats/transit-catalogue';
import { emptyTransitReport, parseTransitQuery } from '../../worker/stats/transit-query';
import { boardingsFromShard, loadOriginalBoardings, transitDigest, type OriginalTimetable } from '../../worker/stats/transit-timetable';
import { buildTransitReport } from '../../worker/twin/transit-report';
import { scheduledWaitPartition, type ScheduledWaitSource } from '../../worker/twin/scheduled-wait';
import { scheduleInstant, stopShard, type SchedulePart } from '../../worker/city/schedules';
import type { Env } from '../../worker/env';
import { START, context, extract, lookupOf, report, stopContext } from '../motion/episode-fixture';

const HH = HOUR_MS;
const url = (query = '') => new URL('https://stats.test/api/statistika/v2' + query);
const now = new Date('2026-11-27T12:00:00Z');
const data = (filename: string) => JSON.parse(readFileSync('app/public/data/' + filename, 'utf8'));
const scope: BoardingScope = { mode: 'tram', routeId: '3', direction: 0, platformId: 'platform', proxy: 'arrival' };
const epoch = context().epoch;
const names = { platform: (id: string) => id, crossing: (id: string) => id, approach: (id: string) => id };
const uncollected = { fromMs: null, toMs: null, persistedThroughMs: null };

describe('public report selection', () => {
  it('defaults to the prior 90 Zagreb dates and excludes the current day at local midnight', () => {
    const parsed = parseTransitQuery(url(), new Date('2026-11-26T23:01:00Z'));
    const body: PublicTransitReport = emptyTransitReport(parsed, +now, 'collecting', 'no-collected-evidence');
    expect(body.window).toMatchObject({ days: 90, fromDay: '2026-08-29', throughDay: '2026-11-26',
      timeZone: 'Europe/Zagreb', completedDaysOnly: true, toMs: Date.parse('2026-11-26T23:00:00Z') });
    expect(body.completeness).toEqual({ availableBuckets: 0, expectedBuckets: 1440, unknownBuckets: 1440,
      provisionalBuckets: 0, truncated: false });
    expect(body.collected).toEqual(uncollected);
  });

  it.each([
    ['2026-10-26T00:00Z', 169, 57, 49, '2026-10-23T22:00Z'],
    ['2026-03-30T00:00Z', 167, 55, 47, '2026-03-27T23:00Z'],
  ])('resolves Zagreb folds and gaps for the week ending at %s', (date, total, night, weekend, weekendStart) => {
    const at = new Date(date);
    const read = (filter: string) => emptyTransitReport(parseTransitQuery(url('?days=7&' + filter), at), +at, 'collecting', 'no-collected-evidence');
    expect(read('band=all').completeness.expectedBuckets).toBe(total);
    expect(read('band=night').completeness.expectedBuckets).toBe(night);
    const selected = read('band=all&day=weekend');
    expect(selected.completeness.expectedBuckets).toBe(weekend);
    expect(selected.window.windows[0].fromMs).toBe(Date.parse(weekendStart));
  });

  it.each(['?days=08', '?days=91', '?day=monday', '?band=24h', '?mode=train', '?direction=2',
    '?platform=', '?route=a%2Fb', '?platform=x&platform=y', '?vehicle=private', '?crossing=', '?proxy=departure', '?route=' + 'x'.repeat(1_025)])('rejects invalid input %s', (query) => {
    expect(() => parseTransitQuery(url(query), now)).toThrow();
  });
});

describe('public catalogue', () => {
  it('projects the ten frozen selections by exact platform and direction and publishes canonical crossings', async () => {
    const network = data('zet-network.json'), trips = data('zet-trips.json'), crossings = data('zet-crossings.json');
    const cat: TransitCatalogueEnvelope = transitCatalogueEnvelope(await buildTransitCatalogue({ network, trips, crossings, releaseId: null }), +now);
    const cohort = JSON.parse(readFileSync('docs/recovery-qualification-cohort.json', 'utf8')).selections;
    for (const { platformId, routeId, direction, headsign } of cohort) {
      const p = cat.platforms.find((p) => p.id === platformId);
      expect(p?.routeDirections).toContainEqual(expect.objectContaining({ routeId, direction, headsign, pickupAllowed: trips.patterns.pickup ? true : null }));
    }
    const p1 = cat.platforms.find((p) => p.id === '106_1')!;
    const p2 = cat.platforms.find((p) => p.id === '106_2')!;
    const stops = data('stops.json') as { id: string; lat: number; lon: number }[];
    const expected = stops.find((s) => s.id === p1.id)!;
    expect(p1.lon).toBeCloseTo(expected.lon, 4);
    expect(p1.lat).toBeCloseTo(expected.lat, 4);
    expect([p1.lon, p1.lat]).not.toEqual([p2.lon, p2.lat]);
    expect(cat.platforms.find((p) => p.id === '272_3')?.routeDirections).toContainEqual(expect.objectContaining({
      routeId: '7', direction: 0, proxy: 'terminal-departure', terminalRole: 'outbound' }));
    expect(cat.platforms.find((p) => p.id === '209_2')?.routeDirections).toContainEqual(expect.objectContaining({
      routeId: '4', direction: 1, proxy: 'arrival', terminalRole: 'inbound', pickupAllowed: false }));
    const original = crossings.crossings.find((c: { name: string }) => c.name === 'Savska / Vukovarska');
    expect(cat.crossings.find((c) => c.id === original.id)).toEqual({ id: original.id, name: original.name,
      lat: original.at[1], lon: original.at[0], approaches: original.approaches.map((a: { id: string; label: string }) => ({ id: a.id, name: a.label })) });
    expect(JSON.stringify(cat)).not.toMatch(/"tripId"|"edges"|"continuityId"/);
    await expect(buildTransitCatalogue({ network, trips, crossings: { ...crossings, graphHash: 'different' }, releaseId: null })).rejects.toThrow('invalid');
  });
});

const days = ['2026-10-23', '2026-10-24', '2026-10-25', '2026-10-26'];
const calendar = new Map(days.map((day) => [day, ['service']]));
const arrival = scheduleInstant(days[1], 26 * 3_600);
const shard: SchedulePart = {
  releaseId: 'release', generatedAt: '2026-10-23T10:00:00.000Z', schema: 1, operator: 'zet',
  days, validUntil: '2026-10-27T00:00:00.000Z', stops: { platform: { name: 'Platform', lat: 45.8, lon: 16, boardingComplete: true,
    runs: [[2, 26 * 3_600 + 300, 'same-trip', '3', '3', 'Trg', 4, 0, [26 * 3_600, 'arrival', true]],
      [2, 26 * 3_600 + 600, 'same-trip', '3', '3', 'Trg', 8, 0, [26 * 3_600 + 600, 'arrival', true]],
      [2, 26 * 3_600 + 500, 'reverse', '3', '3', 'Trg', 1, 1, [26 * 3_600, 'arrival', true]],
      [2, 26 * 3_600 + 500, 'outbound', '3', '3', 'Trg', 1, 0, [26 * 3_600 + 500, 'terminal-departure', true]]] } },
};

describe('original timetable and private evidence', () => {
  it('takes exact arrivals, preserves loop occurrences, and owns overnight service by its GTFS date across DST', () => {
    const window = { fromMs: arrival, toMs: arrival + 600_000 };
    expect(boardingsFromShard(shard, calendar, scope, window)).toEqual({ complete: true, releaseId: 'release',
      occurrences: [{ tripId: 'same-trip', stopSequence: 4, serviceDate: '2026-10-24', atMs: Date.parse('2026-10-25T00:00:00Z') }] });
    const larger = { ...window, toMs: window.toMs + 1 };
    expect(boardingsFromShard(shard, calendar, scope, larger).occurrences.map((o) => o.stopSequence)).toEqual([4, 8]);
    expect(boardingsFromShard(shard, calendar, { ...scope, proxy: 'terminal-departure' }, larger)
      .occurrences.map((o) => [o.tripId, o.atMs])).toEqual([['outbound', arrival + 500_000]]);
  });

  it('never counts a missing calendar, unauthoritative shard or departure-only record as exact zero', () => {
    const window = { fromMs: arrival, toMs: arrival + HH };
    expect(boardingsFromShard(shard, new Map(), scope, window)).toMatchObject({ complete: false, occurrences: [] });
    expect(boardingsFromShard({ ...shard, releaseId: undefined }, calendar, scope, window)).toMatchObject({ complete: false });
    const legacy = structuredClone(shard);
    legacy.stops.platform.runs = [[2, 26 * 3_600, 'same-trip', '3', '3', 'Trg']];
    expect(boardingsFromShard(legacy, calendar, scope, window)).toMatchObject({ complete: false, occurrences: [] });
    expect(boardingsFromShard(shard, calendar, scope, { fromMs: scheduleInstant(days[0], 100), toMs: scheduleInstant(days[0], 200) }))
      .toMatchObject({ complete: false });
  });

  it('uses only hash-matched shard and expectation bytes from the original release', async () => {
    const encoder = new TextEncoder();
    const body = JSON.stringify(shard);
    const actualExpectation = readFileSync('app/public/data/zet-expect.json', 'utf8');
    const fixture = JSON.parse(actualExpectation);
    const expected = JSON.stringify({ ...fixture, calendar: Object.fromEntries(days.map((d) => [d, [0]])) });
    const original: OriginalTimetable = {
      releaseId: 'release', feedVersion: fixture.feedVersion,
      departures: { from: days[0], through: days[3], validUntil: shard.validUntil },
      motion: { expectSha256: await transitDigest(encoder.encode(expected)) },
      zet: { fetchedAt: shard.generatedAt, chunks: [{ part: stopShard('platform'),
        hash: await transitDigest(encoder.encode(body)), bytes: encoder.encode(body).length }] },
    };
    const fetcher = (expectBody: string) => ({ ASSETS: { fetch: async (req: Request) =>
      new Response(new URL(req.url).pathname.endsWith('zet-expect.json') ? expectBody : body) } }) as unknown as Pick<Env, 'ASSETS' | 'MAPS'>;
    const window = { fromMs: arrival, toMs: arrival + 600_000 };
    expect(await loadOriginalBoardings(fetcher(expected), original, scope, window)).toMatchObject({ complete: true,
      occurrences: [expect.objectContaining({ stopSequence: 4 })] });
    expect(await loadOriginalBoardings(fetcher(actualExpectation), original, scope, window)).toMatchObject({ complete: false, occurrences: [] });
    expect(await loadOriginalBoardings(fetcher(expected), { ...original, releaseId: 'other' }, scope, window))
      .toMatchObject({ complete: false, occurrences: [] });
  });

  it('keeps CANCELED unresolved, gives observed service priority over conflicting NO_SERVICE and excludes depot passes', () => {
    const c = stopContext();
    const d = stopContext({ runKey: 'depot', depot: true, revenue: false });
    const [service] = extract([report(0, 90, c), report(10, 130, c), report(30, 130, c), report(40, 220, c)], lookupOf([]));
    const [depot] = extract([report(100, 90, d), report(110, 130, d), report(130, 130, d), report(140, 220, d)], lookupOf([]));
    expect(depot).toBeUndefined();
    const query = { fromMs: START, toMs: START + HH };
    const source: ScheduledWaitSource = { scope, methodVersion: epoch.methodVersion, compatibilityKey: 'physical-v1', epoch, query,
      episodes: [{ ...service.episode, eventId: 'non-revenue', revenue: false }, service.episode] as StopVisit[],
      exposure: [{ ...query, epoch, serviceSpellId: 'service' }], coverage: [],
      plan: { releaseId: 'release', complete: true, occurrences: [{ tripId: 'private-service', stopSequence: 1, atMs: START + 15_000, serviceDate: '2026-11-23' },
        { tripId: 'private-canceled', stopSequence: 1, atMs: START + 30_000, serviceDate: '2026-11-23' }] },
      link: (o) => ({ serviceSpellId: 'service', evidence: o.tripId === 'private-service'
        ? { eventId: service.episode.eventId, observedService: true, trustedActiveTripNoService: true, genericCanceled: true }
        : { eventId: null, observedService: false, trustedActiveTripNoService: false, genericCanceled: true } }),
    };
    const result = scheduledWaitPartition(source);
    expect(result.accounting).toMatchObject({ relevantExpected: 2, observed: 1, supportedNonOperation: 0 });
    expect(result.guaranteed).toHaveLength(1);
    expect(result.possible).toHaveLength(1);
    expect(result.possible[0].time).toBeNull();
    expect(result.schedule.times).toHaveLength(2);
    const stored = passengerWaitCell(result, { catalogueVersion: 'c', learningVersion: 'l' }, query.toMs);
    expect(JSON.stringify(stored)).not.toMatch(/private-service|private-canceled|eventId|serviceSpellId|continuityId/);
    expect(scheduledWaitPartition({ ...source, plan: { ...source.plan, complete: false } }).accounting).toBeNull();
    expect(() => scheduledWaitPartition({ ...source, plan: { ...source.plan, releaseId: 'old' } })).toThrow('compatibility');
  });
});

function waitCell(fromMs: number, compatibilityKey: string): WaitCell {
  const e = { ...epoch, compatibilityKey };
  const query = { fromMs, toMs: fromMs + HH };
  return passengerWaitCell({ scope, methodVersion: epoch.methodVersion, compatibilityKey, query,
    exposure: [{ ...query, epoch: e, serviceSpellId: 'service' }], coverage: [], guaranteed: [], possible: [],
    schedule: { complete: false, times: [] } },
  { catalogueVersion: 'c', learningVersion: 'l' }, query.toMs);
}

describe('history aggregation', () => {
  it('keeps incompatible epochs separate and preserves unknown exposure and null upper bounds', () => {
    const query: TransitReportQuery = { fromMs: START, toMs: START + 3 * HH,
      windows: [{ fromMs: START, toMs: START + 3 * HH }], resolution: 'day' };
    const result = buildTransitReport([waitCell(START, 'a'), waitCell(START + HH, 'b')], query, START + 4 * HH, uncollected, names);
    expect(result).toMatchObject({ status: 'collecting', completeness: { expectedBuckets: 3, availableBuckets: 0, unknownBuckets: 3 } });
    expect(result.rows.map((r) => r.provenance.compatibilityKey)).toEqual(['a', 'b']);
    expect(result.rows[0]).toMatchObject({ status: 'collecting', reasons: expect.arrayContaining(['missing-hourly-evidence', 'unbounded-upper']),
      coverage: { exposureMs: HH, unknownMs: HH, unboundedMs: HH, freshMs: null, joinedMs: null },
      summary: { whole: { meanLowerSec: 0, meanUpperSec: null } }, completeness: { availableBuckets: 0, unknownBuckets: 3 } });
  });

  it('publishes a qualified whole-exposure comparison and retains the bounds of a partial selection', () => {
    const key = 'matched';
    const e = { ...epoch, compatibilityKey: key };
    const hours = Array.from({ length: 3 }, (_, i) => ({
      fromMs: START + i * 24 * HH, toMs: START + i * 24 * HH + HH,
    }));
    const cells = hours.map((query, i) => {
      const serviceDate = new Date(query.fromMs).toISOString().slice(0, 10);
      const guaranteed = Array.from({ length: 13 }, (_, j): BoardingProxy => {
        const at = query.fromMs + j * 300_000;
        return { eventId: `event:${i}:${j}`, scope, epoch: e, serviceSpellId: 'service', serviceDate, stopOccurrence: 1,
          time: { lowerMs: at, upperMs: at }, evidenceThroughMs: at, qualified: true, qualificationReasons: [], episodeStatus: 'complete' };
      });
      const exposure = [{ ...query, epoch: e, serviceSpellId: 'service' }];
      return passengerWaitCell({ scope, methodVersion: e.methodVersion, compatibilityKey: key, query, exposure, guaranteed, possible: [],
        coverage: exposure.map((w) => ({ ...w, status: 'qualified', fresh: true, joined: true, reason: '' })),
        schedule: { complete: true, times: guaranteed.map((g) => ({ atMs: g.time.upperMs, epoch: e, serviceSpellId: 'service' })) },
        accounting: { qualifiedHeadways: 11, serviceDates: [serviceDate], relevantExpected: 12, observed: 12, supportedNonOperation: 0 } },
      { catalogueVersion: 'c', learningVersion: 'l' }, query.toMs);
    });
    const end = hours.at(-1)!.toMs;
    const request: TransitReportQuery = { fromMs: START, toMs: end, resolution: 'day', windows: hours };
    const ready = buildTransitReport(cells, request, end, uncollected, names);
    expect(ready).toMatchObject({ status: 'ready', rows: [{ status: 'ready', publication: {
      status: 'point', meanLowerSec: 150, meanUpperSec: 150, qualifiedHeadways: 33,
      uniqueServiceDates: 3, freshJoinedPercent: 100, accountedPercent: 100 } }] });
    const wider = { ...request, toMs: end + HH, windows: [...hours, { fromMs: end, toMs: end + HH }] };
    const incomplete = buildTransitReport(cells, wider, end + HH, uncollected, names);
    expect(incomplete).toMatchObject({ status: 'collecting', rows: [{ status: 'collecting', reasons: ['missing-hourly-evidence'],
      completeness: { unknownBuckets: 1 }, publication: { status: 'insufficient', meanLowerSec: 150, meanUpperSec: 150 } }] });
  });

  it('pools 2,000 hourly cells within a CPU budget with gaps that grow the masks', () => {
    const cells = Array.from({ length: 2_000 }, (_, i) => waitCell(START + (i + Math.floor(i / 14)) * HH, 'key'));
    const fromMs = START, toMs = cells.at(-1)!.bucketEndMs;
    const windows = cells.flatMap((cell, i) => i % 14 === 0 ? [{ fromMs: cell.bucketStartMs,
      toMs: cells[Math.min(i + 13, cells.length - 1)].bucketEndMs }] : []);
    const cpu = process.cpuUsage();
    const began = performance.now();
    const result = buildTransitReport(cells, { fromMs, toMs, windows, resolution: 'day' }, toMs + HH, uncollected, names);
    const elapsed = process.cpuUsage(cpu);
    expect((elapsed.user + elapsed.system) / 1_000, `wall time ${Math.round(performance.now() - began)} ms`).toBeLessThan(250);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ coverage: { exposureMs: 2_000 * HH }, completeness: { availableBuckets: 0, unknownBuckets: 2_000 } });
  });
});
