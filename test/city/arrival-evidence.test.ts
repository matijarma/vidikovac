// The next-tram decision (shared/city/arrival-evidence.ts): every condition of
// a countdown, one at a time, the pre-promotion shadow state, passed and
// expired calls, and the public projection's closed field list.
import { describe, expect, it } from 'vitest';
import {
  ARRIVAL_METHOD_VERSIONS,
  ARRIVAL_ROWS,
  arrivalCompatibilityKey,
  arrivalHorizon,
  decideArrivals,
  shadowRecords,
  type ArrivalInputs,
  type LiveEvidence,
  type ScheduledCall,
  type VehicleObservation,
} from '../../shared/city/arrival-evidence';
import {
  PUBLIC_ARRIVAL_ROW_FIELDS,
  publicArrivalsProblems,
  type ArrivalQualification,
  type ArrivalQualificationHorizon,
  type ArrivalPredictionSource,
} from '../../shared/statistika-v2';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const DAY = '2026-12-15';
const RELEASE = '000398-0bc19f0a3fa9beba';
const KEY = arrivalCompatibilityKey('58bec3e1a395efce');
const CATALOGUE = 'catalogue-v1';
const PLATFORM = '106_1';
const TRIP = 'TRIP-0612-SECRET';

function call(over: Partial<ScheduledCall> = {}): ScheduledCall {
  return {
    tripId: TRIP, serviceDate: DAY, stopSequence: 12, routeId: '17', routeName: '17', mode: 'tram', headsign: 'Borongaj', direction: 0,
    proxy: 'arrival', terminalRole: 'none', scheduledDepartureMs: NOW + 4 * 60_000 + 20_000, scheduledArrivalMs: NOW + 4 * 60_000, pickupAllowed: true, ...over,
  };
}

function vehicle(over: Partial<VehicleObservation> = {}): VehicleObservation {
  return {
    tripId: TRIP, releaseId: RELEASE, serviceDate: DAY, nextStopId: PLATFORM, nextStopSequence: 12,
    // The twin plans 3 min 30 s ahead of its publication; ZET says 30 s late.
    nextStopEtaMs: NOW - 5_000 + 210_000, delaySeconds: 30, observedAtMs: NOW - 12_000, ...over,
  };
}

function live(over: Partial<LiveEvidence> = {}, v: VehicleObservation[] = [vehicle()]): LiveEvidence {
  return { frameObservedAtMs: NOW - 10_000, issuedAtMs: NOW - 5_000, vehicles: v, noServiceTrips: new Set(), ...over };
}

function entry(over: Partial<ArrivalQualification> = {}): ArrivalQualification {
  const source: ArrivalPredictionSource = over.source ?? 'model';
  return {
    qualificationRegistryId: 'a'.repeat(64), source, scope: { mode: 'tram', platformId: PLATFORM, routeId: '17', direction: 0, proxy: 'arrival' },
    methodVersion: ARRIVAL_METHOD_VERSIONS[source], catalogueVersion: CATALOGUE, compatibilityKey: KEY, qualificationStatus: 'qualified',
    validatedAtMs: NOW - 86_400_000, validUntilMs: NOW + 30 * 86_400_000, qualificationHorizon: '2-5m', reasons: [], ...over,
  };
}

function inputs(over: Partial<ArrivalInputs> = {}): ArrivalInputs {
  return {
    nowMs: NOW, platformId: PLATFORM, routeId: '17', direction: 0, release: { releaseId: RELEASE, compatibilityKey: KEY }, catalogueVersion: CATALOGUE,
    board: { kind: 'ok', calls: [call()] }, live: live(), registry: [], ...over,
  };
}

const first = (i: ArrivalInputs) => decideArrivals(i).public.rows[0]!;

describe('arrival horizons', () => {
  it('bins lead times into the three qualification horizons, nothing outside them', () => {
    expect(arrivalHorizon(-1)).toBeNull();
    expect(arrivalHorizon(0)).toBe('0-2m');
    expect(arrivalHorizon(119.9)).toBe('0-2m');
    expect(arrivalHorizon(120)).toBe('2-5m');
    expect(arrivalHorizon(300)).toBe('5-10m');
    expect(arrivalHorizon(600)).toBeNull();
  });
});

describe('before promotion (empty registry)', () => {
  it('computes operator and model forecasts as shadow evidence and shows the valid timetable time', () => {
    const i = inputs();
    const decision = decideArrivals(i);
    const out = decision.public;
    expect(publicArrivalsProblems(out)).toEqual([]);
    expect(out).toMatchObject({ version: 2, status: 'timetable', platformId: PLATFORM, releaseId: RELEASE, catalogueVersion: CATALOGUE, reasons: ['no-qualified-forecast'] });
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toEqual({
      platformId: PLATFORM, routeId: '17', routeName: '17', direction: 0, headsign: 'Borongaj', proxy: 'arrival',
      atMs: NOW + 240_000, scheduledAtMs: NOW + 240_000, source: 'timetable', issuedAtMs: null, sourceObservedAtMs: null, validUntilMs: null,
      minutes: null, reasons: ['forecast-unqualified'], serviceDate: DAY, stopSequence: 12,
    });
    const predictions = decision.calls[0]!.predictions;
    expect(predictions.map((p) => [p.source, p.qualificationStatus, p.qualificationHorizon])).toEqual([['operator', 'shadow', '2-5m'], ['model', 'shadow', '2-5m']]);
    // Operator: the arrival clock plus ZET's delay; model: the twin's own ETA. Both from the same publication and report.
    expect(predictions[0]).toMatchObject({ atMs: NOW + 270_000, issuedAtMs: NOW - 5_000, sourceObservedAtMs: NOW - 12_000, operatorProvidedAtMs: NOW - 10_000,
      releaseId: RELEASE, compatibilityKey: KEY, catalogueVersion: CATALOGUE, methodVersion: ARRIVAL_METHOD_VERSIONS.operator, qualificationRegistryId: null });
    expect(predictions[1]).toMatchObject({ atMs: NOW + 205_000, operatorProvidedAtMs: null, methodVersion: ARRIVAL_METHOD_VERSIONS.model });
    const records = shadowRecords(decision, i);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ platform: PLATFORM, occurrence: `${DAY}/${TRIP}/12`, source: 'operator', status: 'shadow', horizon: '2-5m', live: 0 });
  });

  it('never puts a trip, vehicle or registry identity on the public wire', () => {
    const out = decideArrivals(inputs({ registry: [entry()] })).public;
    const text = JSON.stringify(out);
    expect(text).not.toContain(TRIP);
    expect(text).not.toContain('a'.repeat(64));
    for (const row of out.rows) expect(Object.keys(row).sort()).toEqual([...PUBLIC_ARRIVAL_ROW_FIELDS].sort());
    expect(Object.keys(out).sort()).toEqual(['catalogueVersion', 'generatedAtMs', 'platformId', 'reasons', 'releaseId', 'rows', 'status', 'version']);
    expect(publicArrivalsProblems({ ...out, rows: [{ ...out.rows[0], tripId: TRIP }] })).toEqual(['rows[0]: fields outside the contract: tripId']);
  });
});

describe('a countdown needs every condition', () => {
  const qualified = () => inputs({ registry: [entry()] });

  it('all met: the model countdown, its provenance and the earliest expiry of its evidence', () => {
    const out = decideArrivals(qualified()).public;
    expect(publicArrivalsProblems(out)).toEqual([]);
    expect(out.status).toBe('ready');
    expect(out.reasons).toEqual([]);
    expect(out.rows[0]).toMatchObject({ source: 'model', atMs: NOW + 205_000, scheduledAtMs: NOW + 240_000, minutes: 3, issuedAtMs: NOW - 5_000,
      sourceObservedAtMs: NOW - 12_000, reasons: [] });
    // Issued 5 s ago (20 s limit), report 12 s old and frame 10 s old (30 s limit): the issuance expires first.
    expect(out.rows[0]!.validUntilMs).toBe(NOW + 15_000);
  });

  it('only the operator cohort qualified: the operator countdown', () => {
    expect(first(inputs({ registry: [entry({ source: 'operator' })] }))).toMatchObject({ source: 'operator', atMs: NOW + 270_000, minutes: 4 });
  });

  const cases: [string, (i: ArrivalInputs) => ArrivalInputs, string[]][] = [
    ['no release pinned (release 0)', (i) => ({ ...i, release: null }), []],
    ['a vehicle joined under another release', (i) => ({ ...i, live: live({}, [vehicle({ releaseId: '000399-ffffffffffffffff' })]) }), []],
    ['a vehicle on another service date', (i) => ({ ...i, live: live({}, [vehicle({ serviceDate: '2026-12-14' })]) }), []],
    ['a vehicle with no release identity', (i) => ({ ...i, live: live({}, [vehicle({ releaseId: null })]) }), []],
    ['an operator frame 31 s old', (i) => ({ ...i, live: live({ frameObservedAtMs: NOW - 31_000 }) }), ['forecast-stale']],
    ['a vehicle report 31 s old', (i) => ({ ...i, live: live({}, [vehicle({ observedAtMs: NOW - 31_000 })]) }), ['forecast-stale']],
    ['a prediction issued 21 s ago', (i) => ({ ...i, live: live({ issuedAtMs: NOW - 21_000 }) }), ['forecast-stale']],
    ['no issuance clock', (i) => ({ ...i, live: live({ issuedAtMs: null }) }), []],
    ['a report newer than the issuance it fed', (i) => ({ ...i, live: live({}, [vehicle({ observedAtMs: NOW - 1_000 })]) }), ['forecast-stale']],
    ['a cohort qualified for another horizon only', (i) => ({ ...i, registry: [entry({ qualificationHorizon: '0-2m' })] }), ['horizon-not-qualified']],
    ['a cohort past its validity', (i) => ({ ...i, registry: [entry({ validUntilMs: NOW })] }), ['forecast-unqualified']],
    ['a revoked cohort', (i) => ({ ...i, registry: [entry({ qualificationStatus: 'revoked' })] }), ['forecast-unqualified']],
    ['a cohort of another catalogue', (i) => ({ ...i, registry: [entry({ catalogueVersion: 'catalogue-v0' })] }), ['forecast-unqualified']],
    ['a cohort of another geometry', (i) => ({ ...i, registry: [entry({ compatibilityKey: arrivalCompatibilityKey('ffff') })] }), ['forecast-unqualified']],
    ['a cohort of another method', (i) => ({ ...i, registry: [entry({ methodVersion: 'other-v9' })] }), ['forecast-unqualified']],
    ['a cohort of another platform', (i) => ({ ...i, registry: [entry({ scope: { mode: 'tram', platformId: '106_2', routeId: '17', direction: 0, proxy: 'arrival' } })] }), ['forecast-unqualified']],
    ['a predicted moment already past (its 0-2m horizon is not the qualified one)', (i) => ({ ...i, live: live({}, [vehicle({ nextStopEtaMs: NOW - 1_000, delaySeconds: null })]) }), ['horizon-not-qualified']],
    ['a qualified forecast whose moment passed', (i) => ({ ...i, registry: [entry({ qualificationHorizon: '0-2m' })], live: live({}, [vehicle({ nextStopEtaMs: NOW - 1_000, delaySeconds: null })]) }), ['forecast-stale']],
    ['the twin\'s next stop is another call of the trip (a loop)', (i) => ({ ...i, live: live({}, [vehicle({ nextStopSequence: 4, delaySeconds: null })]) }), []],
    ['a lead time beyond ten minutes', (i) => ({ ...i, live: live({}, [vehicle({ nextStopEtaMs: NOW + 11 * 60_000, delaySeconds: null })]) }), ['horizon-not-qualified']],
  ];
  for (const [name, change, reasons] of cases) {
    it(`${name}: the timetable time, no countdown`, () => {
      const out = decideArrivals(change(qualified())).public;
      expect(publicArrivalsProblems(out)).toEqual([]);
      const row = out.rows[0]!;
      expect(row).toMatchObject({ source: 'timetable', minutes: null, issuedAtMs: null, validUntilMs: null, atMs: NOW + 240_000 });
      expect(row.reasons).toEqual(reasons);
      expect(out.status).toBe('timetable');
    });
  }

  it('the limits themselves still count: a 30 s frame and report, a 20 s issuance', () => {
    const row = first({ ...qualified(), live: live({ frameObservedAtMs: NOW - 30_000, issuedAtMs: NOW - 20_000 }, [vehicle({ observedAtMs: NOW - 30_000 })]) });
    expect(row.minutes).toBe(3);
    expect(row.validUntilMs).toBe(NOW);
  });

  it('names the missing live evidence and the pending release on the envelope', () => {
    expect(decideArrivals({ ...qualified(), live: null }).public.reasons).toEqual(['forecast-source-unavailable']);
    expect(decideArrivals({ ...qualified(), live: live({ frameObservedAtMs: NOW - 45_000 }) }).public.reasons).toEqual(['forecast-source-unavailable']);
    expect(decideArrivals({ ...qualified(), release: null }).public.reasons).toEqual(['catalogue-pending', 'no-qualified-forecast']);
  });
});

describe('what is listed', () => {
  it('removes a call the vehicle has passed, even when the timetable still has it ahead, never as 0 min', () => {
    const passed = decideArrivals(inputs({ registry: [entry()], live: live({}, [vehicle({ nextStopSequence: 13 })]) }));
    expect(passed.public.rows).toEqual([]);
    expect(passed.calls[0]).toMatchObject({ passage: 'passed', passedObservedAtMs: NOW - 12_000, predictions: [] });
    // The same sequence is still upcoming; an unknown one stays listed on the timetable.
    expect(decideArrivals(inputs({ live: live({}, [vehicle({ nextStopSequence: 12 })]) })).calls[0]!.passage).toBe('upcoming');
    expect(decideArrivals(inputs({ live: live({}, [vehicle({ nextStopSequence: null })]) })).public.rows).toHaveLength(1);
  });

  it('keeps a timetable call a minute past its time, then lets it go', () => {
    const at = (ms: number) => inputs({ live: null, board: { kind: 'ok', calls: [call({ scheduledArrivalMs: NOW + ms })] } });
    expect(decideArrivals(at(-59_000)).public.rows).toHaveLength(1);
    expect(decideArrivals(at(-61_000)).public.rows).toHaveLength(0);
  });

  it('an expired timetable is unavailable, with no rows', () => {
    expect(decideArrivals(inputs({ board: { kind: 'expired' } })).public).toMatchObject({ status: 'unavailable', reasons: ['board-expired'], rows: [] });
    expect(decideArrivals(inputs({ board: { kind: 'unavailable', reason: 'catalogue-pending' } })).public).toMatchObject({ status: 'unavailable', reasons: ['catalogue-pending'], rows: [] });
  });

  it('keeps an unconfirmed cancellation listed, and says when only the departure clock is known', () => {
    const out = decideArrivals(inputs({ live: live({ noServiceTrips: new Set([TRIP]) }, []), board: { kind: 'ok', calls: [call({ scheduledArrivalMs: null })] } })).public;
    expect(out.rows[0]).toMatchObject({ atMs: NOW + 260_000, reasons: ['scheduled-arrival-unknown', 'cancellation-unconfirmed'] });
    // A terminal departure is timed by its departure; it needs no arrival clock.
    const start = decideArrivals(inputs({ live: null, board: { kind: 'ok', calls: [call({ proxy: 'terminal-departure', terminalRole: 'outbound', scheduledArrivalMs: null })] } })).public;
    expect(start.rows[0]).toMatchObject({ proxy: 'terminal-departure', atMs: NOW + 260_000, reasons: [] });
  });

  it('filters by route and direction, folds a repeated call, sorts by time and caps the list', () => {
    const calls = [
      call({ tripId: 'b', scheduledArrivalMs: NOW + 9 * 60_000 }),
      call({ tripId: 'a', scheduledArrivalMs: NOW + 2 * 60_000 }),
      call({ tripId: 'a', scheduledArrivalMs: NOW + 2 * 60_000 }),
      call({ tripId: 'c', direction: 1, scheduledArrivalMs: NOW + 60_000 }),
      call({ tripId: 'd', routeId: '14', routeName: '14', scheduledArrivalMs: NOW + 60_000 }),
      call({ tripId: 'e', direction: null, scheduledArrivalMs: NOW + 60_000 }),
      ...Array.from({ length: 12 }, (_, k) => call({ tripId: `x${k}`, scheduledArrivalMs: NOW + (20 + k) * 60_000 })),
    ];
    const out = decideArrivals(inputs({ live: null, board: { kind: 'ok', calls } })).public;
    expect(out.rows).toHaveLength(ARRIVAL_ROWS);
    expect(out.rows.slice(0, 2).map((r) => r.atMs)).toEqual([NOW + 2 * 60_000, NOW + 9 * 60_000]);
    const all = decideArrivals(inputs({ live: null, routeId: null, direction: null, board: { kind: 'ok', calls: calls.slice(0, 6) } })).public;
    expect(all.rows.map((r) => r.routeId)).toEqual(['14', '17', '17', '17', '17']);
  });

  it('shows a depot pull-in as its depot, never as the line it left', () => {
    const out = decideArrivals(inputs({ live: null, board: { kind: 'ok', calls: [call({ headsign: 'Spr.Dubrava' })] } })).public;
    expect(out.rows[0]).toMatchObject({ routeId: '17', routeName: 'SD', headsign: 'Spremište Dubrava' });
  });
});

describe('horizons of a live countdown', () => {
  for (const [lead, horizon] of [[60, '0-2m'], [240, '2-5m'], [420, '5-10m']] as [number, ArrivalQualificationHorizon][]) {
    it(`a forecast ${lead} s after its issuance belongs to ${horizon}`, () => {
      const v = vehicle({ nextStopEtaMs: NOW - 5_000 + lead * 1000, delaySeconds: null });
      const row = first(inputs({ registry: [entry({ qualificationHorizon: horizon })], live: live({}, [v]) }));
      expect(row.source).toBe('model');
    });
  }
});
