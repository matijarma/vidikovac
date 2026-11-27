import { describe, expect, it } from 'vitest';
import {
  countEpisodeStatuses,
  epochsCompatible,
  makeObservationCompatibilityKey,
  MAX_COUNTED_EPISODES,
  MAX_QUALIFIED_EVENT_BRACKET_MS,
  projectBoardingProxy,
  resolveOperationOutcome,
  sameBoardingScope,
  TRANSIT_OBSERVATION_VERSION,
  validateTransitEpisode,
  type BoardingScope,
  type CrossingVisit,
  type ObservationEpoch,
  type OperationEvidence,
  type StopVisit,
} from '../../shared/transit-observations';

// Observation adapters: structural validation, the boarding-passage proxy,
// epoch compatibility and status counts. Private vehicle/trip IDs must never
// leave a projection, a count or an error message.

const VEHICLE = 'VEH-SECRET-77';
const TRIP = 'TRIP-SECRET-42';

const SCOPE: BoardingScope = { mode: 'tram', platformId: 'P-ban-jel-1', routeId: '6', direction: 0, proxy: 'arrival' };
const KEY = makeObservationCompatibilityKey('m1', 'cat-2026-11', SCOPE);

function epochOf(over: Partial<ObservationEpoch> = {}): ObservationEpoch {
  return { releaseId: 'rel-1', methodVersion: 'm1', compatibilityKey: KEY, continuityId: 'cont-1', ...over };
}

function stop(over: Partial<StopVisit> = {}): StopVisit {
  const proxy = over.terminal === 'outbound' ? 'terminal-departure' : 'arrival';
  return {
    version: TRANSIT_OBSERVATION_VERSION,
    kind: 'stop',
    eventId: 'evt-1',
    vehicleId: VEHICLE,
    tripId: TRIP,
    mode: 'tram',
    routeId: '6',
    direction: 0,
    serviceDate: '2026-11-27',
    serviceSpellId: 'spell-1',
    epoch: epochOf({ compatibilityKey: makeObservationCompatibilityKey('m1', 'cat-2026-11', { ...SCOPE, proxy }) }),
    serviceMatched: true,
    evidenceThroughMs: 1_000_000,
    observations: 5,
    maxObservationGapMs: 30_000,
    status: 'complete',
    platformId: 'P-ban-jel-1',
    stopOccurrence: 3,
    arrival: { lowerMs: 900_000, upperMs: 930_000 },
    departure: { lowerMs: 950_000, upperMs: 970_000 },
    dwell: over.arrival === null || over.departure === null ? { lowerSec: 0, upperSec: null } : { lowerSec: 20, upperSec: 70 },
    pickupAllowed: true,
    revenue: true,
    terminal: 'none',
    ...over,
  };
}

function crossing(over: Partial<CrossingVisit> = {}): CrossingVisit {
  return {
    version: TRANSIT_OBSERVATION_VERSION,
    kind: 'crossing',
    eventId: 'x-1',
    vehicleId: VEHICLE,
    tripId: TRIP,
    mode: 'bus',
    routeId: '109',
    direction: 1,
    serviceDate: null,
    serviceSpellId: 'spell-x',
    epoch: epochOf(),
    serviceMatched: false,
    evidenceThroughMs: 500_000,
    observations: 3,
    maxObservationGapMs: 90_000,
    status: 'censored',
    canonicalCrossingId: 'X-12',
    approachId: 'X-12-north',
    enter: { lowerMs: 400_000, upperMs: 410_000 },
    exit: null,
    wait: { lowerSec: 30, upperSec: null },
    stopped: null,
    ...over,
  };
}

function evidence(over: Partial<OperationEvidence> = {}): OperationEvidence {
  return {
    eligibility: 'eligible',
    observedBoarding: false,
    observedService: false,
    trustedActiveTripNoService: false,
    genericCanceled: false,
    ...over,
  };
}

function expectNoPrivateIds(value: unknown): void {
  const json = JSON.stringify(value);
  expect(json).not.toContain(VEHICLE);
  expect(json).not.toContain(TRIP);
  expect(json).not.toContain('vehicleId');
  expect(json).not.toContain('tripId');
}

describe('projectBoardingProxy: endpoint choice', () => {
  it('keeps an intermediate known arrival guaranteed when the departure is missing', () => {
    const p = projectBoardingProxy(stop({ departure: null, dwell: { lowerSec: 15, upperSec: null }, status: 'censored' }));
    expect(p.kind).toBe('guaranteed');
    if (p.kind !== 'guaranteed') return;
    expect(p.value.scope.proxy).toBe('arrival');
    expect(p.value.time).toEqual({ lowerMs: 900_000, upperMs: 930_000 });
    expect(p.value.episodeStatus).toBe('censored');
    expect(p.value.qualified).toBe(true);
    expect(p.value.qualificationReasons).toEqual([]);
  });

  it('uses only the departure at an outbound terminal, ignoring arrival and layover', () => {
    const p = projectBoardingProxy(
      stop({
        terminal: 'outbound',
        observations: 40,
        arrival: { lowerMs: 100_000, upperMs: 110_000 },
        departure: { lowerMs: 950_000, upperMs: 960_000 },
        dwell: { lowerSec: 840, upperSec: 860 },
      }),
    );
    expect(p.kind).toBe('guaranteed');
    if (p.kind !== 'guaranteed') return;
    expect(p.value.scope.proxy).toBe('terminal-departure');
    expect(p.value.time).toEqual({ lowerMs: 950_000, upperMs: 960_000 });
  });

  it('does not fall back to the arrival when an outbound departure is missing', () => {
    const p = projectBoardingProxy(stop({ terminal: 'outbound', departure: null, status: 'censored' }));
    expect(p.kind).toBe('possible');
    if (p.kind !== 'possible') return;
    expect(p.value.reasons).toContain('endpoint-missing');
    expect(p.value.time).toBeNull();
    expect(p.value.scope.proxy).toBe('terminal-departure');
  });
});

describe('projectBoardingProxy: exclusion and uncertainty', () => {
  it('excludes inbound terminal, no-pickup and non-revenue visits', () => {
    expect(projectBoardingProxy(stop({ terminal: 'inbound' }))).toEqual({
      kind: 'excluded',
      reason: 'inbound-terminal',
      episodeStatus: 'complete',
    });
    expect(projectBoardingProxy(stop({ pickupAllowed: false }))).toMatchObject({ kind: 'excluded', reason: 'no-pickup' });
    expect(projectBoardingProxy(stop({ revenue: false, status: 'censored' }))).toEqual({
      kind: 'excluded',
      reason: 'non-revenue',
      episodeStatus: 'censored',
    });
  });

  it('excludes on a known false even when other context is unknown', () => {
    const p = projectBoardingProxy(stop({ revenue: false, mode: null, serviceDate: null, arrival: null, status: 'censored' }));
    expect(p).toMatchObject({ kind: 'excluded', reason: 'non-revenue' });
  });

  it('returns possible with reasons for unknown fields, preserving known bounds', () => {
    const p = projectBoardingProxy(
      stop({
        revenue: null,
        pickupAllowed: null,
        mode: null,
        direction: null,
        serviceDate: null,
        stopOccurrence: null,
        serviceMatched: false,
        epoch: epochOf({ compatibilityKey: null }),
      }),
    );
    expect(p.kind).toBe('possible');
    if (p.kind !== 'possible') return;
    expect([...p.value.reasons].sort()).toEqual(
      [
        'revenue-unknown',
        'pickup-unknown',
        'mode-unknown',
        'direction-unknown',
        'service-date-unknown',
        'occurrence-unknown',
        'service-unmatched',
        'compatibility-unknown',
      ].sort(),
    );
    expect(p.value.time).toEqual({ lowerMs: 900_000, upperMs: 930_000 });
    expect(p.value.scope.mode).toBeNull();
    expect(p.value.serviceDate).toBeNull();
  });

  it('reads a legacy omitted pickup permission as unknown, not as allowed', () => {
    const legacy: Record<string, unknown> = { ...stop() };
    delete legacy.pickupAllowed;
    expect(validateTransitEpisode(legacy)).toMatchObject({ pickupAllowed: null });
    const p = projectBoardingProxy(legacy);
    expect(p.kind).toBe('possible');
    if (p.kind !== 'possible') return;
    expect(p.value.reasons).toEqual(['pickup-unknown']);
  });

  it('rejects a crossing as a boarding proxy', () => {
    expect(() => projectBoardingProxy(crossing())).toThrow(TypeError);
  });
});

describe('projectBoardingProxy: qualification', () => {
  it('qualifies a bracket of exactly 60 s', () => {
    const p = projectBoardingProxy(
      stop({ maxObservationGapMs: 60_000, arrival: { lowerMs: 900_000, upperMs: 900_000 + MAX_QUALIFIED_EVENT_BRACKET_MS } }),
    );
    expect(p).toMatchObject({ kind: 'guaranteed', value: { qualified: true } });
  });

  it('returns wide guaranteed bounds unqualified without erasing them', () => {
    const wide = { lowerMs: 800_000, upperMs: 800_000 + MAX_QUALIFIED_EVENT_BRACKET_MS + 1 };
    const p = projectBoardingProxy(stop({ observations: 9, arrival: wide, dwell: { lowerSec: 0, upperSec: 200 } }));
    expect(p.kind).toBe('guaranteed');
    if (p.kind !== 'guaranteed') return;
    expect(p.value.qualified).toBe(false);
    expect(p.value.qualificationReasons).toEqual(['bracket-wide']);
    expect(p.value.time).toEqual(wide);
  });

  it('withholds qualification for a wide observation gap or a single witness', () => {
    const gap = projectBoardingProxy(stop({ maxObservationGapMs: 60_001 }));
    expect(gap).toMatchObject({ kind: 'guaranteed', value: { qualified: false, qualificationReasons: ['observation-gap-wide'] } });
    const lone = projectBoardingProxy(stop({ observations: 1, maxObservationGapMs: 0, status: 'censored', departure: null,
      arrival: { lowerMs: 1_000_000, upperMs: 1_000_000 } }));
    expect(lone).toMatchObject({ kind: 'possible', value: { reasons: ['endpoint-insufficient-witnesses'] } });
  });

  it('requires a real witness, and qualifies exactly two witnesses at the gap limit', () => {
    expect(() => projectBoardingProxy(stop({ observations: 0 }))).toThrow('observations');
    expect(projectBoardingProxy(stop({ observations: 2, maxObservationGapMs: 60_000, evidenceThroughMs: 970_000,
      arrival: { lowerMs: 950_000, upperMs: 970_000 }, departure: { lowerMs: 950_000, upperMs: 970_000 },
      dwell: { lowerSec: 0, upperSec: 20 } })))
      .toMatchObject({ kind: 'guaranteed', value: { qualified: true } });
  });

  it('keeps the chosen endpoint definite despite ambiguity elsewhere in the episode', () => {
    expect(projectBoardingProxy(stop({ status: 'ambiguous', departure: null, dwell: { lowerSec: 0, upperSec: null } })))
      .toMatchObject({ kind: 'guaranteed', value: { qualified: true, episodeStatus: 'ambiguous' } });
  });
});

describe('scope and epoch comparison', () => {
  it('compares the actual boarding scope exactly', () => {
    expect(sameBoardingScope(SCOPE, { ...SCOPE })).toBe(true);
    expect(sameBoardingScope(SCOPE, { ...SCOPE, direction: 1 })).toBe(false);
    expect(sameBoardingScope(SCOPE, { ...SCOPE, proxy: 'terminal-departure' })).toBe(false);
    expect(sameBoardingScope(SCOPE, { ...SCOPE, platformId: 'P-ban-jel-2' })).toBe(false);
    expect(sameBoardingScope(SCOPE, { ...SCOPE, mode: 'bus' })).toBe(false);
    expect(sameBoardingScope({ ...SCOPE, mode: null }, { ...SCOPE, mode: null })).toBe(false);
    expect(sameBoardingScope({} as never, {} as never)).toBe(false);
    expect(sameBoardingScope({ ...SCOPE, proxy: undefined } as never, { ...SCOPE, proxy: undefined } as never)).toBe(false);
  });

  it('keeps a calendar-only release refresh compatible under the same key and method', () => {
    const refreshed = epochOf({ releaseId: 'rel-2', continuityId: 'cont-9' });
    expect(epochsCompatible(epochOf(), refreshed)).toBe(true);
  });

  it('never proves compatibility from null, empty or differing keys or methods', () => {
    expect(epochsCompatible(epochOf({ compatibilityKey: null }), epochOf({ compatibilityKey: null }))).toBe(false);
    expect(epochsCompatible(epochOf({ compatibilityKey: '' }), epochOf({ compatibilityKey: '' }))).toBe(false);
    expect(epochsCompatible(epochOf(), epochOf({ compatibilityKey: KEY + 'x' }))).toBe(false);
    expect(epochsCompatible(epochOf(), epochOf({ methodVersion: 'm2' }))).toBe(false);
    // Same release and continuity do not substitute for a key.
    expect(epochsCompatible(epochOf({ compatibilityKey: null }), epochOf())).toBe(false);
  });

  it('builds a deterministic, collision-free key without release or private IDs', () => {
    expect(makeObservationCompatibilityKey('m1', 'cat-2026-11', { ...SCOPE })).toBe(KEY);
    expect(JSON.parse(KEY)).toEqual(['transit-observation-compat', 1, 'm1', 'cat-2026-11', 'tram', 'P-ban-jel-1', '6', 0, 'arrival']);
    expect(KEY).not.toContain('rel-1');
    expect(makeObservationCompatibilityKey('m1', 'cat', { ...SCOPE, proxy: 'terminal-departure' })).not.toBe(
      makeObservationCompatibilityKey('m1', 'cat', SCOPE),
    );
    expect(makeObservationCompatibilityKey('a|b', 'c', SCOPE)).not.toBe(makeObservationCompatibilityKey('a', 'b|c', SCOPE));
    expect(makeObservationCompatibilityKey('a","b', 'c', SCOPE)).not.toBe(makeObservationCompatibilityKey('a', 'b","c', SCOPE));
    expect(() => makeObservationCompatibilityKey('', 'cat', SCOPE)).toThrow(TypeError);
    expect(() => validateTransitEpisode(stop({ epoch: epochOf({ compatibilityKey: KEY }) }))).not.toThrow();
  });
});

describe('resolveOperationOutcome', () => {
  it('lets an observed boarding override a trusted NO_SERVICE marker', () => {
    expect(
      resolveOperationOutcome(evidence({ observedBoarding: true, observedService: true, trustedActiveTripNoService: true })),
    ).toBe('observed');
  });

  it('supports non-operation only from trusted NO_SERVICE without observed service', () => {
    expect(resolveOperationOutcome(evidence({ trustedActiveTripNoService: true }))).toBe('supported-non-operation');
    expect(resolveOperationOutcome(evidence({ trustedActiveTripNoService: true, observedService: true }))).toBe('unresolved');
  });

  it('never treats a generic CANCELED as proof of non-operation', () => {
    expect(resolveOperationOutcome(evidence({ genericCanceled: true }))).toBe('unresolved');
    expect(resolveOperationOutcome(evidence({ genericCanceled: true, observedBoarding: true, observedService: true }))).toBe(
      'observed',
    );
  });

  it('applies eligibility first', () => {
    expect(resolveOperationOutcome(evidence({ eligibility: 'ineligible', trustedActiveTripNoService: true }))).toBe('excluded');
    expect(resolveOperationOutcome(evidence({ eligibility: 'unknown', trustedActiveTripNoService: true }))).toBe('unresolved');
    expect(
      resolveOperationOutcome(evidence({ eligibility: 'unknown', observedBoarding: true, observedService: true })),
    ).toBe('unresolved');
  });

  it('rejects contradictory or non-boolean evidence', () => {
    expect(() => resolveOperationOutcome(evidence({ observedBoarding: true, observedService: false }))).toThrow(TypeError);
    expect(() => resolveOperationOutcome({ ...evidence(), genericCanceled: 'yes' } as unknown as OperationEvidence)).toThrow(
      TypeError,
    );
    expect(() => resolveOperationOutcome({ ...evidence(), eligibility: 'maybe' } as unknown as OperationEvidence)).toThrow(
      TypeError,
    );
    const missing: Record<string, unknown> = { ...evidence() };
    delete missing.trustedActiveTripNoService;
    expect(() => resolveOperationOutcome(missing as unknown as OperationEvidence)).toThrow(TypeError);
  });
});

describe('validateTransitEpisode', () => {
  it('accepts well-formed stop and crossing visits and drops nothing definite', () => {
    const s = validateTransitEpisode(stop({ status: 'censored', departure: null }));
    expect(s).toMatchObject({ kind: 'stop', arrival: { lowerMs: 900_000, upperMs: 930_000 }, departure: null });
    const c = validateTransitEpisode(crossing());
    expect(c).toMatchObject({ kind: 'crossing', enter: { lowerMs: 400_000, upperMs: 410_000 }, exit: null, serviceDate: null });
  });

  it('rejects structurally invalid and nonfinite values', () => {
    const bad: unknown[] = [
      null,
      [],
      'episode',
      { ...stop(), version: 2 },
      { ...stop(), kind: 'platform' },
      stop({ evidenceThroughMs: Number.NaN }),
      stop({ evidenceThroughMs: Number.POSITIVE_INFINITY }),
      stop({ evidenceThroughMs: Number.MAX_SAFE_INTEGER + 2 }),
      stop({ arrival: { lowerMs: Number.NaN, upperMs: 930_000 } }),
      stop({ arrival: { lowerMs: 940_000, upperMs: 930_000 } }),
      stop({ arrival: { lowerMs: 900_000, upperMs: 1_000_001 } }),
      stop({ arrival: { lowerMs: 980_000, upperMs: 990_000 }, departure: { lowerMs: 950_000, upperMs: 970_000 } }),
      stop({ dwell: { lowerSec: -1, upperSec: 10 } }),
      stop({ dwell: { lowerSec: 20, upperSec: 10 } }),
      stop({ dwell: { lowerSec: 20, upperSec: Number.POSITIVE_INFINITY } }),
      stop({ serviceDate: '2026-02-30' }),
      stop({ serviceDate: '20261127' }),
      stop({ serviceDate: '2026-13-01' }),
      { ...stop(), serviceDate: undefined },
      { ...stop(), direction: 2 },
      { ...stop(), direction: undefined },
      { ...stop(), mode: 'metro' },
      stop({ observations: 1.5 }),
      stop({ observations: -1 }),
      stop({ maxObservationGapMs: Number.NaN }),
      stop({ stopOccurrence: -1 }),
      stop({ stopOccurrence: 0.5 }),
      { ...stop(), status: 'partial' },
      { ...stop(), terminal: 'depot' },
      { ...stop(), revenue: 'true' },
      { ...stop(), serviceMatched: null },
      stop({ eventId: '' }),
      stop({ routeId: 'x'.repeat(201) }),
      stop({ platformId: 'P\n1' }),
      stop({ epoch: { ...epochOf(), methodVersion: '' } }),
      crossing({ wait: { lowerSec: -5, upperSec: null } }),
      crossing({ exit: { lowerMs: 300_000, upperMs: 350_000 } }),
      { ...crossing(), stopped: 0 },
    ];
    for (const value of bad) expect(() => validateTransitEpisode(value)).toThrow(TypeError);
  });

  it('accepts a leap day and keeps a null date null', () => {
    expect(validateTransitEpisode(stop({ serviceDate: '2028-02-29' })).serviceDate).toBe('2028-02-29');
    expect(validateTransitEpisode(stop({ serviceDate: null })).serviceDate).toBeNull();
  });

  it('rejects unset or fractional report clocks and accepts exact evidence boundaries', () => {
    expect(() => validateTransitEpisode(stop({ evidenceThroughMs: 0, arrival: null, departure: null }))).toThrow('evidenceThroughMs');
    expect(() => validateTransitEpisode(stop({ arrival: { lowerMs: 900_000.5, upperMs: 930_000 } }))).toThrow('arrival');
    expect(() => validateTransitEpisode(stop({ departure: { lowerMs: 970_000, upperMs: 1_000_000 } }))).not.toThrow();
    expect(() => validateTransitEpisode(stop({ arrival: { lowerMs: 970_000, upperMs: 970_000 }, dwell: { lowerSec: 0, upperSec: 0 } }))).not.toThrow();
  });

  it('rejects impossible complete statuses and duration evidence without narrowing valid loose bounds', () => {
    expect(() => validateTransitEpisode(stop({ arrival: null, departure: null }))).toThrow('complete episode');
    expect(() => validateTransitEpisode(stop({ dwell: { lowerSec: 0, upperSec: null } }))).toThrow('complete episode');
    expect(() => validateTransitEpisode(stop({ dwell: { lowerSec: 5000, upperSec: 6000 } }))).toThrow('duration consistency');
    expect(() => validateTransitEpisode(stop({ dwell: { lowerSec: 0, upperSec: 10 } }))).toThrow('duration consistency');
    expect(() => validateTransitEpisode(stop({ dwell: { lowerSec: 0, upperSec: 100 } }))).not.toThrow();
    expect(() => validateTransitEpisode(crossing({ observations: 5, exit: { lowerMs: 450_000, upperMs: 460_000 }, wait: { lowerSec: 0, upperSec: 0 } }))).not.toThrow();
  });

  it('requires witnessed brackets and keeps censored durations open', () => {
    expect(() => validateTransitEpisode(stop({ observations: 2 }))).toThrow('fewer witnesses');
    expect(() => validateTransitEpisode(stop({ departure: null, status: 'censored', dwell: { lowerSec: 0, upperSec: 1 } }))).toThrow('censored duration');
    expect(() => validateTransitEpisode(stop({ departure: null, status: 'censored', dwell: { lowerSec: 101, upperSec: null } }))).toThrow('duration consistency');
  });

  it('rejects a narrow claimed max gap that the known source stamps and report count cannot support', () => {
    const censored = stop({ arrival: { lowerMs: 900_000, upperMs: 930_000 }, departure: null,
      evidenceThroughMs: 1_000_000, observations: 3, maxObservationGapMs: 60_000, status: 'censored' });
    expect(() => projectBoardingProxy(censored)).toThrow('observation gap consistency');
    expect(projectBoardingProxy({ ...censored, maxObservationGapMs: 70_000 }))
      .toMatchObject({ kind: 'guaranteed', value: { qualified: false } });
    expect(projectBoardingProxy({ ...censored, observations: 4 }))
      .toMatchObject({ kind: 'guaranteed', value: { qualified: true } });
    expect(() => projectBoardingProxy({ ...censored, maxObservationGapMs: 0 })).toThrow('observation gap consistency');
    const sameStamp = stop({ observations: 2, maxObservationGapMs: 0, status: 'censored', departure: null,
      arrival: { lowerMs: 1_000_000, upperMs: 1_000_000 } });
    expect(() => projectBoardingProxy(sameStamp)).toThrow('observation gap consistency');
    expect(() => projectBoardingProxy({ ...sameStamp, observations: 1, maxObservationGapMs: 1 })).toThrow('observation gap consistency');
  });

  it('does not copy private IDs into error messages', () => {
    const secretVehicle = `${VEHICLE}\u0001`;
    try {
      validateTransitEpisode({ ...stop(), vehicleId: secretVehicle });
      expect.unreachable();
    } catch (err) {
      expect(String((err as Error).message)).not.toContain(VEHICLE);
    }
    try {
      validateTransitEpisode({ ...stop(), tripId: TRIP, eventId: 'x'.repeat(500) });
      expect.unreachable();
    } catch (err) {
      expect(String((err as Error).message)).not.toContain(TRIP);
      expect(String((err as Error).message)).not.toContain('xxxx');
    }
  });
});

describe('countEpisodeStatuses', () => {
  it('retains censored and ambiguous counts and deduplicates identical eventIds', () => {
    const counts = countEpisodeStatuses([
      stop({ eventId: 'a', status: 'complete' }),
      stop({ eventId: 'a', status: 'complete' }),
      stop({ eventId: 'b', status: 'censored', departure: null }),
      crossing({ eventId: 'c', status: 'censored' }),
      stop({ eventId: 'd', status: 'ambiguous', stopOccurrence: null }),
    ]);
    expect(counts).toEqual({ complete: 1, ambiguous: 1, censored: 2 });
    expect(Object.keys(counts).sort()).toEqual(['ambiguous', 'censored', 'complete']);
  });

  it('rejects a conflicting episode under the same eventId', () => {
    expect(() =>
      countEpisodeStatuses([stop({ eventId: 'a', status: 'censored' }), stop({ eventId: 'a', status: 'complete' })]),
    ).toThrow(TypeError);
  });

  it('rejects oversized input instead of truncating', () => {
    const many = new Array<StopVisit>(MAX_COUNTED_EPISODES + 1).fill(stop());
    expect(() => countEpisodeStatuses(many)).toThrow(TypeError);
  });

  it('rejects invalid members and non-arrays', () => {
    expect(() => countEpisodeStatuses([stop(), { ...stop(), eventId: 'z', status: 'done' }])).toThrow(TypeError);
    expect(() => countEpisodeStatuses('nope' as unknown as unknown[])).toThrow(TypeError);
  });
});

describe('no private identifiers in outputs', () => {
  it('strips vehicle and trip IDs from every projection kind and from counts', () => {
    expectNoPrivateIds(projectBoardingProxy(stop()));
    expectNoPrivateIds(projectBoardingProxy(stop({ revenue: null })));
    expectNoPrivateIds(projectBoardingProxy(stop({ terminal: 'inbound' })));
    expectNoPrivateIds(countEpisodeStatuses([stop(), crossing()]));
  });
});
