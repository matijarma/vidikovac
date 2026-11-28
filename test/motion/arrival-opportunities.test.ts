import { describe, expect, it } from 'vitest';
import { arrivalPartition, type ArrivalPartitionSource, type ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import { summarizePassengerWait } from '../../shared/passenger-wait';
import type { StopVisit } from '../../shared/transit-observations';
import { context, extract, lookupOf, report, START, stopContext } from './episode-fixture';

function source(): ArrivalPartitionSource {
  const ctx = stopContext();
  const episodes = [0, 600, 1200].map((sec, i) => {
    const e = extract([report(sec, 80, ctx), report(sec + 10, 140, ctx), report(sec + 20, 220, ctx)], lookupOf([]))[0].episode as StopVisit;
    return { ...e, eventId: `event-${i}`, tripId: `private-trip-${i}`, vehicleId: `private-vehicle-${i}` };
  });
  const scope = { mode: 'tram' as const, platformId: 'platform', routeId: '3', direction: 0 as const, proxy: 'arrival' as const };
  const expected = episodes.map((e, i): ExpectedBoardingOccurrence => ({ key: `expected-${i}`, scope,
    serviceDate: '2026-11-23', serviceSpellId: 'service', epoch: ctx.epoch, originalScheduledMs: START + i * 600_000,
    eventId: e.eventId, eligibility: 'eligible', observedService: true, trustedActiveTripNoService: false, genericCanceled: false }));
  return { scope, methodVersion: ctx.epoch.methodVersion, compatibilityKey: 'physical-v1', query: { fromMs: START, toMs: START + 1000_000 },
    episodes, expected, exposure: [{ fromMs: START, toMs: START + 1000_000, epoch: ctx.epoch, serviceSpellId: 'service' }],
    coverage: [{ fromMs: START, toMs: START + 1300_000, epoch: ctx.epoch, serviceSpellId: 'service', status: 'qualified', fresh: true, joined: true, reason: 'source-complete' }],
    scheduleComplete: true };
}
describe('arrival opportunities adapter', () => {
  it.each([0, 1])('keeps an uncovered scheduled hour unknown with only %i observed boarding endpoints', (count) => {
    const s = source();
    s.episodes = s.episodes.slice(0, count);
    s.coverage = [];
    const input = arrivalPartition(s);
    expect(input.accounting).toMatchObject({ qualifiedHeadways: 0, observed: count, relevantExpected: 2 });
    expect(input.possible).toHaveLength(3 - count);
    const summary = summarizePassengerWait(input);
    expect(summary.whole.unknownMs).toBe(s.query.toMs - s.query.fromMs);
    expect(summary.whole.freshJoinedMs).toBe(0);
    expect(summary.whole.meanUpperSec).toBeNull();
  });
  it('joins each expected occurrence once, qualifies adjacent headways and strips processing identities in persistence output', () => {
    const input = arrivalPartition(source());
    expect(input.guaranteed).toHaveLength(3);
    expect(input.accounting).toMatchObject({ relevantExpected: 2, observed: 2, supportedNonOperation: 0, qualifiedHeadways: 1, serviceDates: ['2026-11-23'] });
    const summary = summarizePassengerWait(input);
    const json = JSON.stringify(summary);
    for (const forbidden of ['private-trip', 'private-vehicle', 'eventId', 'serviceSpellId', 'continuityId', 'expected-']) expect(json).not.toContain(forbidden);
    expect(summary.whole.meanUpperSec).not.toBeNull();
  });
  it('a generic cancellation remains unresolved and scheduled time is not an actual bound', () => {
    const s = source();
    const missing = { ...s.expected[1], eventId: null, observedService: false, genericCanceled: true };
    s.expected = [s.expected[0], missing, s.expected[2]];
    s.episodes = [s.episodes[0], s.episodes[2]];
    const input = arrivalPartition(s);
    expect(input.accounting).toMatchObject({ relevantExpected: 2, observed: 1, supportedNonOperation: 0, qualifiedHeadways: 0 });
    expect(input.possible).toContainEqual(expect.objectContaining({ opportunityId: missing.key, time: null }));
    expect(summarizePassengerWait(input).whole.meanLowerSec).toBe(0);
  });
  it('trusted non-operation retains original schedule, while an observed passage overrides it', () => {
    const s = source();
    s.expected = s.expected.map((e) => ({ ...e, trustedActiveTripNoService: true }));
    expect(arrivalPartition(s).accounting).toMatchObject({ observed: 2, supportedNonOperation: 0 });
    s.episodes = [s.episodes[0], s.episodes[2]];
    s.expected = s.expected.map((e, i) => i === 1 ? { ...e, eventId: null, observedService: false } : e);
    const input = arrivalPartition(s);
    expect(input.accounting).toMatchObject({ observed: 1, supportedNonOperation: 1 });
    expect(input.schedule.times).toHaveLength(3);
    expect(() => summarizePassengerWait(input)).not.toThrow();
  });
  it('never uses equal compatibility keys to pool different platforms/directions', () => {
    const s = source();
    s.expected = [];
    s.episodes = s.episodes.map((e) => ({ ...e, direction: 1 }));
    expect(arrivalPartition(s).guaranteed).toEqual([]);
    s.expected = [{ ...source().expected[0], scope: { ...s.scope, platformId: 'other' } }];
    expect(() => arrivalPartition(s)).toThrow('scope mismatch');
  });
  it('retains incompatible/unknown context as possible and rejects ambiguous joins', () => {
    const s = source();
    s.expected = [];
    s.episodes = s.episodes.map((e) => ({ ...e, revenue: null }));
    expect(arrivalPartition(s).possible).toHaveLength(3);
    expect(arrivalPartition(s).guaranteed).toEqual([]);
    const duplicate = source();
    duplicate.expected = [...duplicate.expected, duplicate.expected[0]];
    expect(() => arrivalPartition(duplicate)).toThrow('duplicate original');
    duplicate.expected = [duplicate.expected[0], { ...duplicate.expected[0], key: 'other' }];
    expect(() => arrivalPartition(duplicate)).toThrow('multiply linked');
  });
  it('deduplicates identical final episodes and refuses conflicting censored revisions', () => {
    const s = source();
    s.episodes = [...s.episodes, s.episodes[0]];
    expect(arrivalPartition(s).guaranteed).toHaveLength(3);
    s.episodes = [...s.episodes, { ...s.episodes[0], status: 'ambiguous' }];
    // The original brief stop was already ambiguous; a changed permission is
    // a genuine conflict even when its event key stayed the same.
    s.episodes = [...s.episodes, { ...s.episodes[0], pickupAllowed: false }];
    expect(() => arrivalPartition(s)).toThrow('conflicting final');
  });
  it('does not qualify across missing source coverage or continuity changes', () => {
    const s = source();
    s.coverage = [];
    const input = arrivalPartition(s);
    expect(input.accounting!.qualifiedHeadways).toBe(0);
    expect(summarizePassengerWait(input).whole.freshJoinedMs).toBe(0);
    const refreshed = source();
    refreshed.episodes = refreshed.episodes.map((e, i) => i === 0 ? e : { ...e, epoch: { ...context().epoch, continuityId: 'new', releaseId: 'calendar-refresh' } });
    expect(arrivalPartition(refreshed).accounting!.qualifiedHeadways).toBe(0);
  });
});
