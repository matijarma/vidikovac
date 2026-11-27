import { describe, expect, it } from 'vitest';
import { meanWaitFromHeadways, poolPassengerWait, prepareHeadwayEvidence, publicationGate, qualifyHeadway, summarizePassengerWait, type WaitPartitionInput } from '../../shared/passenger-wait';
import { makeObservationCompatibilityKey, type BoardingProxy, type BoardingScope, type ObservationEpoch } from '../../shared/transit-observations';

const scope: BoardingScope = { mode: 'tram', platformId: 'p', routeId: '6', direction: 0, proxy: 'arrival' };
const epoch: ObservationEpoch = { releaseId: 'r', methodVersion: 'm', compatibilityKey: 'k', continuityId: 'continuity-secret' };
const BASE = 1_790_000_000_000;
const ms = (s: number) => BASE + s * 1000;
const event = (s: number): BoardingProxy => ({ eventId: `event-secret-${s}`, serviceSpellId: 'spell-secret', serviceDate: '2026-11-27',
  epoch, scope, stopOccurrence: 0, time: { lowerMs: ms(s), upperMs: ms(s) }, evidenceThroughMs: ms(s), qualified: true,
  qualificationReasons: [], episodeStatus: 'complete' });
function input(from = 0, to = 10): WaitPartitionInput {
  return { scope, methodVersion: 'm', compatibilityKey: 'k', query: { fromMs: ms(from), toMs: ms(to) },
    exposure: [{ fromMs: ms(from), toMs: ms(to), epoch, serviceSpellId: 'spell-secret' }], guaranteed: [event(0), event(10), event(20)], possible: [],
    coverage: [{ fromMs: ms(0), toMs: ms(30), epoch, serviceSpellId: 'spell-secret', status: 'qualified', fresh: true, joined: true, reason: 'complete' }],
    schedule: { complete: true, times: [10, 20].map(s => ({ atMs: ms(s), epoch, serviceSpellId: 'spell-secret' })) } };
}

describe('independent adversarial review cases', () => {
  it('does not let a broad positive coverage assertion erase a declared blind gap', () => {
    const v = input();
    v.coverage = [...v.coverage, { ...v.coverage[0], fromMs: ms(3), toMs: ms(5), status: 'unknown', fresh: false, reason: 'outage' }];
    const s = summarizePassengerWait(v);
    expect(s.whole.meanLowerSec!).toBeLessThanOrEqual(2.6); // An unobserved event at 4 s is consistent with the gap.
    expect(s.whole.unknownMs).toBeGreaterThan(0);
    expect(s.whole.freshJoinedMs).toBe(8_000);
  });

  it('retains qualification of a definite chosen endpoint when another endpoint is censored', () => {
    const v = input();
    v.guaranteed = v.guaranteed.map(g => ({ ...g, episodeStatus: 'censored' }));
    expect(summarizePassengerWait(v).supported.exposureMs).toBe(10_000);
  });

  it('never counts an event paired with itself as a qualified headway', () => {
    const v = input();
    const g = event(10);
    expect(qualifyHeadway(g, g, { scope, methodVersion: 'm', compatibilityKey: 'k', coverage: v.coverage, possible: [], guaranteed: [g] }).eligible).toBe(false);
  });

  it('requires real service dates and source evidence in the kernel boundary too', () => {
    const v = input();
    v.accounting = { qualifiedHeadways: 30, serviceDates: ['2026-99-01', '2026-99-02', '2026-99-03'], relevantExpected: 30, observed: 30, supportedNonOperation: 0 };
    expect(() => summarizePassengerWait(v)).toThrow();
    const bad = input();
    bad.guaranteed = [{ ...event(10), evidenceThroughMs: ms(9) }];
    expect(() => summarizePassengerWait(bad)).toThrow();
  });

  it('accepts keys produced by the public contract at its documented dimensions limit', () => {
    const v = input();
    const longScope = { ...scope, platformId: 'p'.repeat(200), routeId: 'r'.repeat(200) };
    const key = makeObservationCompatibilityKey('m', 'catalogue', longScope);
    const longEpoch = { ...epoch, compatibilityKey: key };
    v.scope = longScope; v.compatibilityKey = key;
    v.exposure = v.exposure.map(x => ({ ...x, epoch: longEpoch }));
    v.guaranteed = v.guaranteed.map(x => ({ ...x, scope: longScope, epoch: longEpoch }));
    v.coverage = v.coverage.map(x => ({ ...x, epoch: longEpoch }));
    v.schedule = { complete: true, times: v.schedule.times.map(x => ({ ...x, epoch: longEpoch })) };
    expect(summarizePassengerWait(v).whole.meanUpperSec).toBe(5);
  });

  it('computes representable huge headway means without an artificial wait cap', () => {
    expect(meanWaitFromHeadways([1e308])).toBe(5e307);
    expect(meanWaitFromHeadways([1e308, 1e308])).toBe(5e307);
  });

  it('rejects negative actual wait publication values', () => {
    expect(() => publicationGate({ qualifiedHeadways: 30, uniqueServiceDates: 3, exposureMs: 1000, freshJoinedMs: 1000,
      relevantExpected: 30, observed: 30, supportedNonOperation: 0, meanLowerSec: -1, meanUpperSec: -1 })).toThrow();
  });

  it('validates pooled exposure arithmetic and emits only public scope fields', () => {
    const a = summarizePassengerWait(input());
    const bad = structuredClone(a);
    bad.whole.exposureMs += 10_000;
    expect(poolPassengerWait([bad]).ok).toBe(false);
    const injected = structuredClone(a);
    Object.assign(injected.scope, { vehicleId: 'private-vehicle' });
    const result = poolPassengerWait([injected]);
    expect(JSON.stringify(result)).not.toContain('private-vehicle');
    expect(JSON.stringify(result)).not.toContain('vehicleId');
  });

  it('retains releases that affect lower bounds and the original timetable too', () => {
    const v = input();
    v.guaranteed = [...v.guaranteed, { ...event(0), eventId: 'wide-other-release', epoch: { ...epoch, releaseId: 'r-lower' },
      time: { lowerMs: ms(0), upperMs: ms(20) }, evidenceThroughMs: ms(20) }];
    v.schedule = { complete: true, times: v.schedule.times.map(x => ({ ...x, epoch: { ...epoch, releaseId: 'r-plan' } })) };
    const summary = summarizePassengerWait(v);
    expect(summary.whole.meanLowerSec).toBe(0);
    expect(summary.releaseIds).toEqual(['r', 'r-lower', 'r-plan']);
  });

  it('rejects overlapping spells instead of ignoring another possible boarding', () => {
    const v = input();
    v.guaranteed = [...v.guaranteed, { ...event(5), serviceSpellId: 'other-spell' }];
    expect(() => summarizePassengerWait(v)).toThrow();
    const overhang = input();
    overhang.guaranteed = [event(0), { ...event(20), serviceSpellId: 'other-spell' }];
    expect(() => summarizePassengerWait(overhang)).toThrow();
    const schedule = input();
    schedule.schedule = { complete: true, times: [...schedule.schedule.times, { atMs: ms(5), epoch, serviceSpellId: 'other-spell' }] };
    expect(() => summarizePassengerWait(schedule)).toThrow();
  });

  it('allows a compatible foreign release to cap upper without certifying absence or freshness', () => {
    const v = input();
    v.exposure = v.exposure.map(x => ({ ...x, epoch: { ...epoch, releaseId: 'new-release' } }));
    const s = summarizePassengerWait(v);
    expect(s.whole.meanUpperSec).toBe(5);
    expect(s.whole.meanLowerSec).toBe(0);
    expect(s.whole.freshJoinedMs).toBe(0);
    expect(s.supported.exposureMs).toBe(0);
  });

  it('keeps a known outage at the future guard out of supported exposure', () => {
    const v = input();
    v.coverage = [...v.coverage, { ...v.coverage[0], fromMs: ms(10), toMs: ms(10), status: 'unknown', reason: 'guard-outage' }];
    const s = summarizePassengerWait(v);
    expect(s.whole.meanUpperSec).toBe(5);
    expect(s.supported.exposureMs).toBe(0);
  });

  it('does not combine overlapping ownership windows merely because exposure is disjoint', () => {
    const a = input(0, 100), b = input(50, 150);
    for (const v of [a, b]) {
      v.guaranteed = [event(0), event(75), event(150)];
      v.coverage = [{ ...v.coverage[0], toMs: ms(200) }];
      v.accounting = { qualifiedHeadways: 1, serviceDates: ['2026-11-27'], relevantExpected: 1, observed: 1, supportedNonOperation: 0 };
    }
    a.exposure = [{ ...a.exposure[0], toMs: ms(40) }];
    b.exposure = [{ ...b.exposure[0], fromMs: ms(100), toMs: ms(140) }];
    expect(poolPassengerWait([summarizePassengerWait(a), summarizePassengerWait(b)]).ok).toBe(false);
  });

  it('requires evidence for unresolved and qualified accounting', () => {
    const v = input();
    v.accounting = { qualifiedHeadways: 0, serviceDates: ['2026-11-27'], relevantExpected: 1, observed: 0, supportedNonOperation: 0 };
    expect(() => summarizePassengerWait(v)).toThrow();
    v.possible = [{ serviceSpellId: 'spell-secret', epoch, time: null }];
    expect(() => summarizePassengerWait(v)).not.toThrow();
    v.accounting.qualifiedHeadways = 30;
    expect(() => summarizePassengerWait(v)).toThrow();
  });

  it('keeps distinct unresolved expected runs even when both have unconstrained time', () => {
    const v = input();
    v.accounting = { qualifiedHeadways: 0, serviceDates: ['2026-11-27'], relevantExpected: 2, observed: 0, supportedNonOperation: 0 };
    v.possible = [
      { opportunityId: 'expected-private-1', serviceSpellId: 'spell-secret', epoch, time: null },
      { opportunityId: 'expected-private-2', serviceSpellId: 'spell-secret', epoch, time: null },
    ];
    const s = summarizePassengerWait(v);
    expect(s.whole.meanLowerSec).toBe(0);
    expect(JSON.stringify(s)).not.toContain('expected-private');
    v.possible = [v.possible[0], v.possible[0]];
    expect(() => summarizePassengerWait(v)).toThrow();
    v.possible = [v.possible[0], { ...v.possible[0], time: { lowerMs: ms(2), upperMs: ms(3) } }];
    expect(() => summarizePassengerWait(v)).toThrow('conflicting evidence');
  });

  it('checks actual adjacency in a reusable evidence index', () => {
    const v = input();
    const guaranteed = [event(0), event(5), event(10)];
    const evidence = { scope, methodVersion: 'm', compatibilityKey: 'k', coverage: v.coverage, possible: [], guaranteed };
    const index = prepareHeadwayEvidence(evidence);
    expect(index.qualify(guaranteed[0], guaranteed[2]).eligible).toBe(false);
    expect(index.qualify(guaranteed[0], guaranteed[1]).eligible).toBe(true);
    expect(() => qualifyHeadway(guaranteed[0], guaranteed[1], { ...evidence, guaranteed: undefined } as never)).toThrow();
  });

  it('qualifies many adjacent headways without rebuilding the full evidence for each pair', () => {
    const guaranteed = Array.from({ length: 10_000 }, (_, i) => event(i));
    const v = input();
    const index = prepareHeadwayEvidence({ scope, methodVersion: 'm', compatibilityKey: 'k',
      coverage: [{ ...v.coverage[0], toMs: ms(10_001) }], possible: [], guaranteed });
    let qualified = 0;
    for (let i = 1; i < guaranteed.length; i++) if (index.qualify(guaranteed[i - 1], guaranteed[i]).eligible) qualified++;
    expect(qualified).toBe(9_999);
  });

  it('rejects nonzero integrals on empty exposure and contradictory integrals on identical masks', () => {
    const v = input(10, 20);
    v.exposure = [];
    const empty = summarizePassengerWait(v);
    empty.whole.lowerAreaSec2 = 1000;
    empty.whole.upperAreaSec2 = 1000;
    expect(poolPassengerWait([empty, summarizePassengerWait(input(0, 1))]).ok).toBe(false);
    const same = summarizePassengerWait(input());
    same.whole.lowerAreaSec2 += 1;
    same.whole.upperAreaSec2! += 1;
    expect(poolPassengerWait([same]).ok).toBe(false);
  });

  it('rejects finite persisted area whose mean would overflow', () => {
    const v = input();
    v.query = { fromMs: 0, toMs: 0.001 };
    v.exposure = [{ ...v.exposure[0], ...v.query }];
    v.guaranteed = [{ ...event(0), time: { lowerMs: 1, upperMs: 1 }, evidenceThroughMs: 1 }];
    v.coverage = [{ ...v.coverage[0], fromMs: 0, toMs: 2 }];
    v.schedule = { complete: false, times: [] };
    const s = summarizePassengerWait(v);
    for (const e of [s.whole, s.supported]) e.lowerAreaSec2 = e.upperAreaSec2 = 1e308;
    expect(poolPassengerWait([s]).ok).toBe(false);
  });

  it('keeps publication percentages and thresholds finite at extreme aggregate exposure', () => {
    const gate = publicationGate({ qualifiedHeadways: 30, uniqueServiceDates: 3, exposureMs: Number.MAX_VALUE,
      freshJoinedMs: Number.MAX_VALUE / 2, relevantExpected: 30, observed: 30, supportedNonOperation: 0,
      meanLowerSec: 1, meanUpperSec: 1 });
    expect(gate.status).toBe('insufficient');
    expect(gate.reasons).toContain('fresh-joined-coverage-below-95');
    expect(gate.freshJoinedPercent).toBe(50);
  });

  it('rejects a pooled mean that overflows after rounding despite finite singleton means', () => {
    const durations = [21.356183639727533, 25.17971475608647, 88.31117211375386];
    const summaries = durations.map((duration, i) => {
      const v = input();
      v.query = { fromMs: i * 1000, toMs: i * 1000 + duration };
      v.exposure = [{ ...v.exposure[0], ...v.query }];
      v.guaranteed = [{ ...event(0), time: { lowerMs: v.query.toMs, upperMs: v.query.toMs }, evidenceThroughMs: v.query.toMs }];
      v.coverage = [{ ...v.coverage[0], fromMs: v.query.fromMs - 1, toMs: v.query.toMs + 1 }];
      v.schedule = { complete: false, times: [] };
      const s = summarizePassengerWait(v);
      for (const e of [s.whole, s.supported]) e.lowerAreaSec2 = e.upperAreaSec2 = Number.MAX_VALUE * (s.whole.exposureMs / 1000);
      const single = poolPassengerWait([s]);
      expect(single.ok).toBe(true);
      if (single.ok) expect(Number.isFinite(single.summary.whole.meanUpperSec)).toBe(true);
      return s;
    });
    expect(poolPassengerWait(summaries)).toEqual({ ok: false, reason: 'unsafe-total' });
  });
});
