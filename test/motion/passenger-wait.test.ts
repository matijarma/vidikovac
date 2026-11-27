import { describe, expect, it } from 'vitest';
import {
  gatePassengerWaitSummary,
  meanWaitFromHeadways,
  ownsHeadway,
  PassengerWaitInputError,
  poolPassengerWait,
  prepareHeadwayEvidence,
  publicationGate,
  qualifyHeadway,
  summarizePassengerWait,
  WAIT_LIMITS,
  type HeadwayEvidence,
  type PassengerWaitSummary,
  type PossibleOpportunity,
  type PublicationGateInput,
  type ScheduledProxyTime,
  type WaitAccounting,
  type WaitCoverageSlice,
  type WaitExposureSlice,
  type WaitPartitionInput,
} from '../../shared/passenger-wait';
import type { BoardingProxy, BoardingScope, ObservationEpoch } from '../../shared/transit-observations';

// Analytic passenger-wait kernel. Every expected number below is derived by
// hand from ∫(C - t)dt; the exact-timeline oracle at the bottom of this block
// is deliberately independent of the kernel's sweep.

const S = 1000;
const SCOPE: BoardingScope = { mode: 'tram', platformId: 'platform-17', routeId: '6', direction: 0, proxy: 'arrival' };
const METHOD = 'wait-m1';
const KEY = 'cohort-A';
const SPELL = 'SPELL-SECRET-day1';

function epoch(over: Partial<ObservationEpoch> = {}): ObservationEpoch {
  return { releaseId: 'R1', methodVersion: METHOD, compatibilityKey: KEY, continuityId: 'CONT-SECRET-1', ...over };
}

function ev(id: string, lowerSec: number, upperSec = lowerSec, over: Partial<BoardingProxy> = {}): BoardingProxy {
  return {
    eventId: `EVT-SECRET-${id}`,
    scope: SCOPE,
    epoch: epoch(),
    serviceSpellId: SPELL,
    serviceDate: '2026-11-02',
    stopOccurrence: 4,
    time: { lowerMs: lowerSec * S, upperMs: upperSec * S },
    evidenceThroughMs: upperSec * S,
    qualified: upperSec - lowerSec <= 60,
    qualificationReasons: upperSec - lowerSec <= 60 ? [] : ['bracket-wide'],
    episodeStatus: 'complete',
    ...over,
  };
}

const exact = (...secs: number[]): BoardingProxy[] => secs.map((t) => ev(`x${t}`, t));

function cov(fromSec: number, toSec: number, over: Partial<WaitCoverageSlice> = {}): WaitCoverageSlice {
  return {
    fromMs: fromSec * S, toMs: toSec * S, serviceSpellId: SPELL, epoch: epoch(),
    status: 'qualified', fresh: true, joined: true, reason: 'ok', ...over,
  };
}

function expo(fromSec: number, toSec: number, over: Partial<WaitExposureSlice> = {}): WaitExposureSlice {
  return { fromMs: fromSec * S, toMs: toSec * S, serviceSpellId: SPELL, epoch: epoch(), ...over };
}

const sched = (...secs: number[]): ScheduledProxyTime[] => secs.map((t) => ({ atMs: t * S, serviceSpellId: SPELL, epoch: epoch() }));

function part(fromSec: number, toSec: number, over: Partial<WaitPartitionInput> = {}): WaitPartitionInput {
  return {
    scope: SCOPE,
    methodVersion: METHOD,
    compatibilityKey: KEY,
    query: { fromMs: fromSec * S, toMs: toSec * S },
    exposure: [expo(fromSec, toSec)],
    guaranteed: [],
    possible: [],
    coverage: [cov(-100_000, 100_000)],
    schedule: { complete: false, times: [] },
    ...over,
  };
}

/** Independent oracle: exact mean wait (s) of one concrete timeline over windows (s). */
function exactMeanWait(arrivalsSec: readonly number[], windows: readonly [number, number][]): number | null {
  const arr = [...arrivalsSec].sort((a, b) => a - b);
  let area = 0;
  let len = 0;
  for (const [f, t] of windows) {
    let cur = f;
    for (const x of arr) {
      if (x <= cur) continue;
      const end = Math.min(x, t);
      area += ((x - cur) ** 2 - (x - end) ** 2) / 2;
      cur = end;
      if (cur >= t) break;
    }
    if (cur < t) return null;
    len += t - f;
  }
  return area / len;
}

/** Headway evidence whose complete guaranteed list is the endpoints plus `over.guaranteed`. */
function headwayEvidence(endpoints: readonly BoardingProxy[], over: Record<string, unknown> = {}): HeadwayEvidence {
  const extra = (over.guaranteed as BoardingProxy[] | undefined) ?? [];
  return {
    scope: SCOPE, methodVersion: METHOD, compatibilityKey: KEY, coverage: [cov(-100, 2000)], possible: [],
    ...over, guaranteed: [...endpoints, ...extra],
  } as HeadwayEvidence;
}

const qh = (prev: BoardingProxy, next: BoardingProxy, over: Record<string, unknown> = {}) =>
  qualifyHeadway(prev, next, headwayEvidence([prev, next], over));

function expectInside(s: PassengerWaitSummary, value: number): void {
  expect(s.whole.meanLowerSec!).toBeLessThanOrEqual(value + 1e-9);
  if (s.whole.meanUpperSec !== null) expect(value).toBeLessThanOrEqual(s.whole.meanUpperSec + 1e-9);
}

describe('exact headways', () => {
  it('0, 600, 1200 over 0..1200 waits 300 s, a point on both estimands', () => {
    const s = summarizePassengerWait(part(0, 1200, { guaranteed: exact(0, 600, 1200) }));
    expect(s.whole.meanLowerSec).toBeCloseTo(300, 9);
    expect(s.whole.meanUpperSec).toBeCloseTo(300, 9);
    expect(s.whole.label).toBe('whole-declared-exposure');
    expect(s.supported.label).toBe('observed-supported-subtotal');
    expect(s.supported.exposureMs).toBe(1_200_000);
    expect(s.whole.unknownMs).toBe(0);
    expect(meanWaitFromHeadways([600, 600])).toBeCloseTo(300, 12);
  });

  it('bunched 0, 60, 1200 waits 543 s', () => {
    const s = summarizePassengerWait(part(0, 1200, { guaranteed: exact(0, 60, 1200) }));
    expect(s.whole.meanLowerSec).toBeCloseTo(543, 9);
    expect(s.whole.meanUpperSec).toBeCloseTo(543, 9);
    expect(meanWaitFromHeadways([60, 1140])).toBeCloseTo(543, 9);
    expect(meanWaitFromHeadways([])).toBeNull();
    expect(meanWaitFromHeadways([0, 0])).toBeNull();
  });

  it('next arrival 600: 0..100 → 550, 100..600 → 250, pooled by area/exposure → 300, never 400', () => {
    const a = summarizePassengerWait(part(0, 100, { guaranteed: exact(0, 600) }));
    const b = summarizePassengerWait(part(100, 600, { guaranteed: exact(0, 600) }));
    expect(a.whole.meanUpperSec).toBeCloseTo(550, 9);
    expect(b.whole.meanUpperSec).toBeCloseTo(250, 9);
    const pooled = poolPassengerWait([b, a]);
    expect(pooled.ok).toBe(true);
    if (!pooled.ok) return;
    expect(pooled.summary.whole.meanLowerSec).toBeCloseTo(300, 9);
    expect(pooled.summary.whole.meanUpperSec).toBeCloseTo(300, 9);
    expect(pooled.summary.whole.mask).toEqual([{ fromMs: 0, toMs: 600_000 }]);
  });
});

describe('interval envelopes', () => {
  it('brackets [10,20],[30,40] over 15..16: upper 24.5, lower 0; the containing event cannot cap', () => {
    const both = summarizePassengerWait(part(15, 16, { guaranteed: [ev('a', 10, 20), ev('b', 30, 40)] }));
    expect(both.whole.meanUpperSec).toBeCloseTo(24.5, 9);
    expect(both.whole.meanLowerSec).toBe(0);
    expect(Object.keys(both.whole)).not.toContain('meanSec');
    const first = summarizePassengerWait(part(15, 16, { guaranteed: [ev('a', 10, 20)] }));
    expect(first.whole.upperAreaSec2).toBeNull();
    expect(first.whole.meanUpperSec).toBeNull();
    expect(first.whole.unboundedMs).toBe(1000);
    expect(first.whole.meanLowerSec).toBe(0);
  });

  it('a masked arrival behind a source gap keeps every consistent timeline inside the bounds', () => {
    // Actual 0,300,600,900,1200; 600 is unseen because coverage drops over 400..700.
    const s = summarizePassengerWait(part(0, 1200, {
      guaranteed: exact(0, 300, 900, 1200),
      coverage: [cov(-1000, 400), cov(700, 5000)],
    }));
    expect(s.whole.exposureMs).toBe(1_200_000);
    expect(s.whole.lowerAreaSec2).toBeCloseTo(115_000, 6);
    expect(s.whole.upperAreaSec2).toBeCloseTo(270_000, 6);
    expect(s.whole.meanUpperSec).toBeCloseTo(225, 9);
    expect(s.whole.unknownMs).toBe(400_000);
    expect(s.whole.finiteUpperUnknownMs).toBe(400_000);
    expect(s.whole.freshJoinedMs).toBe(900_000);
    expect(s.supported.exposureMs).toBe(800_000);
    expect(s.supported.mask).toEqual([{ fromMs: 0, toMs: 300_000 }, { fromMs: 700_000, toMs: 1_200_000 }]);
    expect(s.supported.meanLowerSec).toBeCloseTo(137.5, 9);
    expect(s.supported.meanUpperSec).toBeCloseTo(137.5, 9);
    const W: [number, number][] = [[0, 1200]];
    for (const extra of [[600], [], [400], [699.999], [450, 500, 650], Array.from({ length: 301 }, (_, i) => 400 + i)]) {
      expectInside(s, exactMeanWait([0, 300, 900, 1200, ...extra], W)!);
    }
  });

  it('a possible run with a finite interval lowers the lower bound and blocks support until it has passed', () => {
    const possible: PossibleOpportunity[] = [{ serviceSpellId: SPELL, epoch: epoch(), time: { lowerMs: 500 * S, upperMs: 700 * S } }];
    const s = summarizePassengerWait(part(0, 1200, { guaranteed: exact(0, 1200), possible }));
    expect(s.whole.lowerAreaSec2).toBeCloseTo(250_000, 6);
    expect(s.whole.upperAreaSec2).toBeCloseTo(720_000, 6);
    expect(s.supported.mask).toEqual([{ fromMs: 700_000, toMs: 1_200_000 }]);
    expect(s.whole.unknownMs).toBe(700_000);
    for (const extra of [[], [500], [600], [700], [500, 700]]) expectInside(s, exactMeanWait([0, 1200, ...extra], [[0, 1200]])!);
  });

  it('a null-time possible run makes the whole spell lower 0 and unsupported, never schedule-bounded', () => {
    const possible: PossibleOpportunity[] = [{ serviceSpellId: SPELL, epoch: epoch(), time: null }];
    const s = summarizePassengerWait(part(0, 1200, {
      guaranteed: exact(0, 1200), possible, schedule: { complete: true, times: sched(0, 600, 1200) },
    }));
    expect(s.whole.lowerAreaSec2).toBe(0);
    expect(s.whole.meanUpperSec).toBeCloseTo(600, 9);
    expect(s.supported.exposureMs).toBe(0);
    expect(s.whole.unknownMs).toBe(1_200_000);
  });

  it('no observations at all keeps the declared exposure, unknown and unbounded', () => {
    const s = summarizePassengerWait(part(0, 1200, { coverage: [] }));
    expect(s.whole.exposureMs).toBe(1_200_000);
    expect(s.whole.unboundedMs).toBe(1_200_000);
    expect(s.whole.upperAreaSec2).toBeNull();
    expect(s.whole.meanLowerSec).toBe(0);
    expect(s.whole.unknownMs).toBe(1_200_000);
    expect(s.supported.meanLowerSec).toBeNull();
  });
});

describe('schedule comparison over the same masks', () => {
  it('a trusted non-operation stays in the planned baseline; excess is signed', () => {
    const s = summarizePassengerWait(part(0, 1200, {
      guaranteed: exact(0, 1200), schedule: { complete: true, times: sched(0, 600, 1200) },
    }));
    expect(s.whole.schedule.status).toBe('bounds');
    expect(s.whole.schedule.baselineMeanSec).toBeCloseTo(300, 9);
    expect(s.whole.schedule.excessMeanLowerSec).toBeCloseTo(300, 9);
    expect(s.whole.schedule.excessMeanUpperSec).toBeCloseTo(300, 9);
    const frequent = summarizePassengerWait(part(0, 1200, {
      guaranteed: exact(0, 300, 600, 900, 1200), schedule: { complete: true, times: sched(0, 1200) },
    }));
    expect(frequent.whole.schedule.excessMeanLowerSec).toBeCloseTo(-450, 9);
    expect(frequent.whole.schedule.excessMeanUpperSec).toBeCloseTo(-450, 9);
  });

  it('the supported baseline uses the supported mask, not a separately chosen good period', () => {
    const s = summarizePassengerWait(part(0, 1200, {
      guaranteed: exact(0, 300, 900, 1200),
      coverage: [cov(-1000, 400), cov(700, 5000)],
      schedule: { complete: true, times: sched(0, 600, 1200) },
    }));
    expect(s.whole.schedule.baselineMeanSec).toBeCloseTo(300, 9);
    expect(s.supported.schedule.baselineAreaSec2).toBeCloseTo(260_000, 6);
    expect(s.supported.schedule.baselineMeanSec).toBeCloseTo(325, 9);
    expect(s.supported.schedule.excessMeanLowerSec).toBeCloseTo(137.5 - 325, 9);
  });

  it('no next scheduled guard or an incomplete schedule never yields a false point', () => {
    const tail = summarizePassengerWait(part(0, 1300, {
      guaranteed: exact(0, 600, 1200, 1500), schedule: { complete: true, times: sched(0, 600, 1200) },
    }));
    expect(tail.whole.schedule).toMatchObject({ status: 'unavailable', reason: 'no-next-scheduled-guard', baselineAreaSec2: null, excessMeanLowerSec: null });
    expect(tail.whole.schedule.uncappedMs).toBe(100_000);
    const partial = summarizePassengerWait(part(0, 1200, {
      guaranteed: exact(0, 600, 1200), schedule: { complete: false, times: sched(0, 600, 1200) },
    }));
    expect(partial.whole.schedule).toMatchObject({ status: 'unavailable', reason: 'schedule-incomplete', baselineMeanSec: null });
  });
});

describe('spells, epochs and releases', () => {
  it('separate service spells never bridge overnight; a declared unobserved night stays unknown', () => {
    const B = 'SPELL-SECRET-day2';
    const N = 'SPELL-SECRET-night';
    const s = summarizePassengerWait({
      ...part(0, 3000),
      exposure: [expo(0, 1000), expo(1000, 2000, { serviceSpellId: B }), expo(2000, 3000, { serviceSpellId: N })],
      guaranteed: [...exact(0, 500), ev('b1', 1500, 1500, { serviceSpellId: B }), ev('b2', 2000, 2000, { serviceSpellId: B })],
      coverage: [cov(0, 1000), cov(1000, 2000, { serviceSpellId: B })],
    });
    expect(s.whole.exposureMs).toBe(3_000_000);
    expect(s.whole.unboundedMs).toBe(1_500_000);
    expect(s.whole.upperAreaSec2).toBeNull();
    expect(s.whole.unknownMs).toBe(1_500_000);
    expect(s.supported.mask).toEqual([{ fromMs: 0, toMs: 500_000 }, { fromMs: 1_000_000, toMs: 2_000_000 }]);
  });

  it('UTC midnight and a 25 h DST service day are just resolved masks', () => {
    const M = Date.UTC(2026, 10, 28) / S;
    const midnight = summarizePassengerWait({
      ...part(M - 600, M + 600),
      guaranteed: exact(M - 600, M, M + 600),
      coverage: [cov(M - 5000, M + 5000)],
    });
    expect(midnight.whole.meanUpperSec).toBeCloseTo(300, 6);
    const d0 = Date.UTC(2026, 9, 24, 22) / S;
    const d1 = Date.UTC(2026, 9, 25, 23) / S; // 25 h
    const hourly = Array.from({ length: 26 }, (_, i) => d0 + i * 3600);
    const dst = summarizePassengerWait({ ...part(d0, d1), guaranteed: exact(...hourly), coverage: [cov(d0 - 1, d1 + 1)] });
    expect(dst.whole.exposureMs).toBe(25 * 3_600_000);
    expect(dst.whole.meanLowerSec).toBeCloseTo(1800, 6);
    expect(dst.whole.meanUpperSec).toBeCloseTo(1800, 6);
  });

  it('a compatible calendar refresh caps the upper bound but stays an unqualified boundary', () => {
    // Exposure line R1 is covered only until 600; R2 completeness never vouches
    // for R1, so an unseen R1 event at 600 stays possible: lower 300, upper 600.
    const s = summarizePassengerWait(part(0, 600, {
      guaranteed: [ev('r1', 0), ev('r2', 900, 900, { epoch: epoch({ releaseId: 'R2' }) })],
      coverage: [cov(-1000, 600), cov(600, 5000, { epoch: epoch({ releaseId: 'R2' }) })],
    }));
    expect(s.whole.meanUpperSec).toBeCloseTo(600, 9);
    expect(s.whole.meanLowerSec).toBeCloseTo(300, 9);
    expect(s.supported.exposureMs).toBe(0);
    expect(s.whole.finiteUpperUnknownMs).toBe(600_000);
    expect(s.whole.freshJoinedMs).toBe(600_000);
    expect(s.releaseIds).toEqual(['R1', 'R2']);
    for (const extra of [[], [600], [700]]) expectInside(s, exactMeanWait([0, 900, ...extra], [[0, 600]])!);
  });

  it('foreign-line coverage alone gives no absence, freshness or support; foreign events still cap', () => {
    const r2 = epoch({ releaseId: 'R2' });
    const s = summarizePassengerWait(part(0, 600, {
      exposure: [expo(0, 600, { epoch: r2 })],
      guaranteed: exact(0, 600),
      coverage: [cov(-1000, 5000)], // R1 only
    }));
    expect(s.whole.lowerAreaSec2).toBe(0);
    expect(s.whole.meanLowerSec).toBe(0);
    expect(s.whole.freshJoinedMs).toBe(0);
    expect(s.supported.exposureMs).toBe(0);
    expect(s.whole.meanUpperSec).toBeCloseTo(300, 9);
    expect(s.whole.finiteUpperUnknownMs).toBe(600_000);
  });

  it('an explicit outage of any epoch still overrides the exposure line', () => {
    const s = summarizePassengerWait(part(0, 1200, {
      guaranteed: exact(0, 600, 1200),
      coverage: [cov(-1000, 5000), cov(200, 300, { status: 'unknown', epoch: epoch({ releaseId: 'R9', continuityId: 'CONT-SECRET-9' }) })],
    }));
    expect(s.whole.lowerAreaSec2).toBeCloseTo(245_000, 6);
    expect(s.whole.freshJoinedMs).toBe(1_100_000);
    expect(s.releaseIds).toEqual(['R1', 'R9']);
  });

  it('a point outage at a segment end caps the lower bound; one already in the past does not taint', () => {
    // Outage points at 0 (past for every t > 0) and 300; events 0, 600.
    const s = summarizePassengerWait(part(0, 600, {
      guaranteed: exact(0, 600),
      coverage: [cov(-1000, 5000), cov(0, 0, { status: 'unknown' }), cov(300, 300, { status: 'unknown' })],
    }));
    // [0,300): E = 300 → 45 000; [300,600): next 600 → 45 000.
    expect(s.whole.lowerAreaSec2).toBeCloseTo(90_000, 6);
    expect(s.whole.freshJoinedMs).toBe(600_000);
    expect(s.supported.mask).toEqual([{ fromMs: 300_000, toMs: 600_000 }]);
  });

  it('a changed method or compatibility key cannot cap the upper bound', () => {
    for (const changed of [epoch({ compatibilityKey: 'cohort-B' }), epoch({ methodVersion: 'wait-m2' }), epoch({ compatibilityKey: null })]) {
      const s = summarizePassengerWait(part(0, 600, { guaranteed: [ev('a', 0), ev('b', 900, 900, { epoch: changed })] }));
      expect(s.whole.upperAreaSec2).toBeNull();
      expect(s.whole.meanLowerSec).toBeCloseTo(600, 9); // still a possible opportunity
      expect(s.supported.exposureMs).toBe(0);
    }
  });

  it('a wide guaranteed event caps the upper bound but never supports it', () => {
    const s = summarizePassengerWait(part(0, 600, { guaranteed: [ev('a', 0), ev('w', 700, 900)] }));
    expect(s.whole.meanUpperSec).toBeCloseTo(600, 9);
    expect(s.whole.meanLowerSec).toBeCloseTo(400, 9);
    expect(s.supported.exposureMs).toBe(0);
  });
});

describe('pooling', () => {
  const base = (fromSec: number, toSec: number, over: Partial<WaitPartitionInput> = {}): PassengerWaitSummary =>
    summarizePassengerWait(part(fromSec, toSec, { guaranteed: exact(0, 600, 1200), ...over }));

  it('refuses incompatible methods, proxies, keys and overlapping masks', () => {
    const a = base(0, 600);
    const m2 = { ...base(600, 1200), methodVersion: 'wait-m2' };
    const dep = { ...base(600, 1200), scope: { ...SCOPE, proxy: 'terminal-departure' as const } };
    const k2 = { ...base(600, 1200), compatibilityKey: 'cohort-B' };
    expect(poolPassengerWait([a, m2])).toEqual({ ok: false, reason: 'method-mismatch' });
    expect(poolPassengerWait([a, dep])).toEqual({ ok: false, reason: 'proxy-mismatch' });
    expect(poolPassengerWait([a, k2])).toEqual({ ok: false, reason: 'compatibility-mismatch' });
    expect(poolPassengerWait([a, base(500, 900)])).toEqual({ ok: false, reason: 'overlapping-masks' });
    expect(poolPassengerWait([])).toEqual({ ok: false, reason: 'empty' });
  });

  it('pools releases, dates and owned counts; unbounded parts stay null', () => {
    // Counts are supported by the evidence each query owns: one owned event each.
    const acc = (dates: string[]) => ({ qualifiedHeadways: 1, serviceDates: dates, relevantExpected: 2, observed: 1, supportedNonOperation: 1 });
    const a = base(0, 600, { accounting: acc(['2026-11-02']) });
    const b = summarizePassengerWait(part(600, 1300, {
      guaranteed: [ev('c', 600, 600, { epoch: epoch({ releaseId: 'R2' }) })],
      exposure: [expo(600, 1300, { epoch: epoch({ releaseId: 'R2' }) })],
      accounting: acc(['2026-11-02', '2026-11-03']),
    }));
    const p = poolPassengerWait([a, b]);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.summary.releaseIds).toEqual(['R1', 'R2']);
    expect(p.summary.accounting).toEqual({ qualifiedHeadways: 2, serviceDates: ['2026-11-02', '2026-11-03'], relevantExpected: 4, observed: 2, supportedNonOperation: 2 });
    expect(p.summary.ownershipMask).toEqual([{ fromMs: 0, toMs: 1_300_000 }]);
    expect(p.summary.whole.upperAreaSec2).toBeNull();
    expect(p.summary.whole.meanLowerSec).not.toBeNull();
    expect(p.summary.whole.exposureMs).toBe(1_300_000);
  });

  it('refuses overlapping accounting owners even when exposure masks are disjoint', () => {
    // queryA [0,100) exposure [0,40]; queryB [50,150) exposure [100,140]: both own the headway ending at 75.
    const acc = { qualifiedHeadways: 1, serviceDates: ['2026-11-02'], relevantExpected: 1, observed: 1, supportedNonOperation: 0 };
    const a = summarizePassengerWait(part(0, 100, { exposure: [expo(0, 40)], guaranteed: exact(0, 75, 150), accounting: acc }));
    const b = summarizePassengerWait(part(50, 150, { exposure: [expo(100, 140)], guaranteed: exact(0, 75, 150), accounting: acc }));
    expect(a.ownershipMask).toEqual([{ fromMs: 0, toMs: 100_000 }]);
    expect(b.ownershipMask).toEqual([{ fromMs: 50_000, toMs: 150_000 }]);
    expect(poolPassengerWait([a, b])).toEqual({ ok: false, reason: 'overlapping-ownership' });
    // Without combined counts the ownership union is retained, never dropped.
    const p = poolPassengerWait([{ ...a, accounting: null }, b]);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.summary.accounting).toBeNull();
    expect(p.summary.ownershipMask).toEqual([{ fromMs: 0, toMs: 150_000 }]);
    // Touching half-open owners combine.
    const c = summarizePassengerWait(part(100, 200, { exposure: [expo(150, 160)], guaranteed: exact(0, 75, 150), accounting: acc }));
    const q = poolPassengerWait([a, c]);
    expect(q.ok && q.summary.accounting?.qualifiedHeadways).toBe(2);
  });
});

describe('publication gate', () => {
  const pass: PublicationGateInput = {
    qualifiedHeadways: 30, uniqueServiceDates: 3, exposureMs: 100, freshJoinedMs: 95,
    relevantExpected: 10, observed: 8, supportedNonOperation: 1, meanLowerSec: 100, meanUpperSec: 160,
  };

  it('passes exactly at 30 / 3 / 95 % / 90 % and reports a range, not a midpoint', () => {
    const d = publicationGate(pass);
    expect(d.status).toBe('range');
    expect(d.reasons).toEqual([]);
    expect([d.meanLowerSec, d.meanUpperSec]).toEqual([100, 160]);
    expect(publicationGate({ ...pass, meanUpperSec: 100 }).status).toBe('point');
  });

  it('fails one step below each boundary and still retains the raw bounds', () => {
    const cases: [Partial<PublicationGateInput>, string][] = [
      [{ qualifiedHeadways: 29 }, 'too-few-qualified-headways'],
      [{ uniqueServiceDates: 2 }, 'too-few-service-dates'],
      [{ freshJoinedMs: 94.99 }, 'fresh-joined-coverage-below-95'],
      [{ observed: 7 }, 'accounted-opportunities-below-90'],
      [{ relevantExpected: 0, observed: 0, supportedNonOperation: 0 }, 'no-relevant-expected-opportunities'],
      [{ meanUpperSec: null }, 'unbounded-upper'],
    ];
    for (const [over, reason] of cases) {
      const d = publicationGate({ ...pass, ...over });
      expect(d.status).toBe('insufficient');
      expect(d.reasons).toEqual([reason]);
      expect(d.meanLowerSec).toBe(100);
    }
    const wide = publicationGate({ ...pass, meanLowerSec: 0, meanUpperSec: 3000 });
    expect(wide).toMatchObject({ status: 'range', meanLowerSec: 0, meanUpperSec: 3000 });
  });

  it('a summary without accounting is insufficient but keeps its bounds', () => {
    const s = summarizePassengerWait(part(0, 1200, { guaranteed: exact(0, 600, 1200) }));
    const d = gatePassengerWaitSummary(s);
    expect(d.status).toBe('insufficient');
    expect(d.reasons[0]).toBe('missing-accounting');
    expect(d.meanUpperSec).toBeCloseTo(300, 9);
  });
});

describe('qualified headways and bucket ownership', () => {
  it('an exact adjacent pair is eligible and owned by its right upper stamp', () => {
    const q = qh(ev('p', 0), ev('n', 600));
    expect(q).toEqual({ eligible: true, reasons: [], lowerSec: 600, upperSec: 600, ownerStampMs: 600_000 });
    expect(ownsHeadway({ fromMs: 0, toMs: 600_000 }, q)).toBe(false);
    expect(ownsHeadway({ fromMs: 600_000, toMs: 1_200_000 }, q)).toBe(true);
  });

  it('refuses wide, cross-release, cross-spell, gapped, unresolved and non-adjacent pairs', () => {
    const r = (prev: BoardingProxy, next: BoardingProxy, over: Record<string, unknown> = {}) => qh(prev, next, over).reasons;
    expect(r(ev('p', 0, 120), ev('n', 600))).toEqual(['previous-unqualified']);
    expect(r(ev('p', 0), ev('n', 600, 600, { epoch: epoch({ releaseId: 'R2' }) }))).toContain('release-or-continuity-change');
    // Spells are time-disjoint, so the cross-spell pair has its own disjoint coverage.
    expect(r(ev('p', 0), ev('n', 600, 600, { serviceSpellId: 'SPELL-SECRET-x' }), {
      coverage: [cov(-100, 300), cov(300, 2000, { serviceSpellId: 'SPELL-SECRET-x' })],
    })).toContain('service-spell-change');
    expect(r(ev('p', 0), ev('n', 600), { coverage: [cov(-100, 300), cov(400, 2000)] })).toEqual(['coverage-gap']);
    expect(r(ev('p', 0), ev('n', 600), { possible: [{ serviceSpellId: SPELL, epoch: epoch(), time: null }] })).toEqual(['unresolved-opportunity']);
    expect(r(ev('p', 0), ev('n', 600), { possible: [{ serviceSpellId: SPELL, epoch: epoch(), time: { lowerMs: 600_000, upperMs: 700_000 } }] }))
      .toEqual(['unresolved-opportunity']);
    expect(r(ev('p', 0), ev('n', 600), { guaranteed: [ev('m', 300)] })).toEqual(['intervening-event']);
    expect(r(ev('p', 0), ev('n', 600), { guaranteed: [ev('w', 500, 700)] })).toEqual(['intervening-event']);
    expect(r(ev('p', 0), ev('n', 600), { guaranteed: [ev('m', 300, 300, { epoch: epoch({ compatibilityKey: 'cohort-B' }) })] }))
      .toEqual(['intervening-event']);
    expect(r(ev('p', 0), ev('n', 600), { guaranteed: [ev('o', 300, 300, { scope: { ...SCOPE, platformId: 'other' } })] })).toEqual([]);
    expect(r(ev('p', 0), ev('n', 600), { guaranteed: [ev('before', -50), ev('after', 650)] })).toEqual([]);
    expect(r(ev('p', 0), ev('n', 600, 600, { epoch: epoch({ compatibilityKey: 'cohort-B' }) }))).toContain('incompatible-method');
  });

  it('a prepared index answers many pairs and validates its endpoints', () => {
    const events = exact(...Array.from({ length: 2001 }, (_, i) => i * 600));
    const coverage = [cov(-100, 2001 * 600)];
    const index = prepareHeadwayEvidence({ scope: SCOPE, methodVersion: METHOD, compatibilityKey: KEY, coverage, possible: [], guaranteed: events });
    let eligible = 0;
    for (let i = 1; i < events.length; i++) if (index.qualify(events[i - 1], events[i]).eligible) eligible++;
    expect(eligible).toBe(2000);
    expect(index.qualify(events[0], events[2]).reasons).toEqual(['intervening-event']);
    expect(index.qualify(events[5], events[5]).reasons).toContain('same-event');
    // Endpoints must be listed with identical content.
    expect(() => index.qualify(ev('stranger', 100), events[1])).toThrow(PassengerWaitInputError);
    expect(() => index.qualify({ ...events[0], time: { lowerMs: 1, upperMs: 1 }, evidenceThroughMs: 1 }, events[1])).toThrow(PassengerWaitInputError);
    // The complete list is required; a missing list is an error, not assumed adjacency.
    const noList = { scope: SCOPE, methodVersion: METHOD, compatibilityKey: KEY, coverage, possible: [] } as unknown as HeadwayEvidence;
    expect(() => prepareHeadwayEvidence(noList)).toThrow(PassengerWaitInputError);
    expect(() => qualifyHeadway(events[0], events[1], noList)).toThrow(PassengerWaitInputError);
  });

  it('headway evidence obeys the spell-envelope rule', () => {
    const other = 'SPELL-SECRET-other';
    expect(() => qh(ev('p', 0), ev('n', 600), { guaranteed: [ev('o', 300, 300, { serviceSpellId: other })] })).toThrow(PassengerWaitInputError);
    expect(() => qh(ev('p', 0), ev('n', 600), { possible: [{ serviceSpellId: other, epoch: epoch(), time: null }] })).toThrow(PassengerWaitInputError);
  });
});

describe('robustness and privacy', () => {
  const messy = (): WaitPartitionInput => part(0, 1200, {
    guaranteed: exact(0, 300, 900, 1200),
    possible: [{ serviceSpellId: SPELL, epoch: epoch(), time: { lowerMs: 1000 * S, upperMs: 1100 * S } }],
    coverage: [cov(-1000, 400), cov(700, 5000)],
    schedule: { complete: true, times: sched(0, 600, 1200) },
  });

  it('is invariant to input order and exact duplicates', () => {
    const a = summarizePassengerWait(messy());
    const m = messy();
    const twice = <T>(xs: readonly T[]): T[] => [...xs, ...xs].reverse();
    const b = summarizePassengerWait({
      ...m,
      exposure: [expo(600, 1200), expo(0, 700)],
      guaranteed: twice(m.guaranteed),
      possible: twice(m.possible),
      coverage: twice(m.coverage),
      schedule: { complete: true, times: twice(m.schedule.times) },
    });
    expect(b).toEqual(a);
  });

  it('rejects malformed, non-finite, oversized and partition-violating input', () => {
    const bad: WaitPartitionInput[] = [
      { ...messy(), guaranteed: [ev('n', 0, 0, { time: { lowerMs: Number.NaN, upperMs: 0 } })] },
      { ...messy(), guaranteed: [ev('n', 10, 5)] },
      { ...messy(), query: { fromMs: 0, toMs: Infinity } },
      { ...messy(), exposure: Array(WAIT_LIMITS.exposureSlices + 1).fill(expo(0, 10)) },
      { ...messy(), guaranteed: Array(WAIT_LIMITS.guaranteed + 1).fill(ev('z', 0)) },
      { ...messy(), exposure: [expo(0, 700), expo(600, 1200, { epoch: epoch({ releaseId: 'R2' }) })] },
      { ...messy(), exposure: [expo(0, 1200, { epoch: epoch({ compatibilityKey: 'cohort-B' }) })] },
      { ...messy(), guaranteed: [ev('s', 0, 0, { scope: { ...SCOPE, platformId: 'other' } })] },
      { ...messy(), guaranteed: [ev('d', 0), { ...ev('d', 5) }] },
      { ...messy(), accounting: { qualifiedHeadways: 1, serviceDates: ['2026-11-02'], relevantExpected: 1, observed: 2, supportedNonOperation: 0 } },
    ];
    for (const input of bad) expect(() => summarizePassengerWait(input)).toThrow(PassengerWaitInputError);
  });

  it('persistable outputs carry no event, trip, vehicle, spell or continuity IDs', () => {
    // Owned evidence: qualified events 0, 300, 900 in [0,1200) and one possible run.
    const s = summarizePassengerWait({ ...messy(), accounting: { qualifiedHeadways: 3, serviceDates: ['2026-11-02'], relevantExpected: 4, observed: 3, supportedNonOperation: 0 } });
    const pooled = poolPassengerWait([s]);
    const outputs = [s, pooled, gatePassengerWaitSummary(s), qh(ev('p', 0), ev('n', 300), { coverage: [cov(-1, 400)] })];
    for (const o of outputs) expect(JSON.stringify(o)).not.toMatch(/SECRET/);
    expect(s.ownershipMask).toEqual([{ fromMs: 0, toMs: 1_200_000 }]);
  });
});

describe('time-disjoint service spells', () => {
  const B = 'SPELL-SECRET-B';
  // Spell A: exposure 0..10, coverage 0..50, events 0 and 10.
  const spellA = (over: Partial<WaitPartitionInput> = {}): WaitPartitionInput => part(0, 10, {
    guaranteed: exact(0, 10), coverage: [cov(0, 50)], ...over,
  });

  it('rejects another spell inside a spell envelope (event, coverage overhang, schedule, possible)', () => {
    const bad: WaitPartitionInput[] = [
      spellA({ guaranteed: [...exact(0, 10), ev('b5', 5, 5, { serviceSpellId: B })] }),
      spellA({ guaranteed: [...exact(0, 10), ev('b20', 20, 20, { serviceSpellId: B })] }), // inside A's coverage 0..50
      spellA({ coverage: [cov(0, 50)], schedule: { complete: true, times: [...sched(10), { atMs: 5 * S, serviceSpellId: B, epoch: epoch() }] } }),
      spellA({ possible: [{ serviceSpellId: B, epoch: epoch(), time: { lowerMs: 30 * S, upperMs: 31 * S } }] }),
      spellA({ coverage: [cov(0, 50), cov(40, 60, { serviceSpellId: B })] }),
      spellA({ exposure: [expo(0, 10), expo(20, 30, { serviceSpellId: B })], query: { fromMs: 0, toMs: 30 * S } }),
    ];
    for (const input of bad) expect(() => summarizePassengerWait(input)).toThrow(PassengerWaitInputError);
  });

  it('rejects a null-time possible in a spell with no bounded evidence', () => {
    expect(() => summarizePassengerWait(spellA({ possible: [{ serviceSpellId: B, epoch: epoch(), time: null }] }))).toThrow(PassengerWaitInputError);
    // In a bounded spell it is allowed (and makes that spell's lower bound 0).
    expect(summarizePassengerWait(spellA({ possible: [{ serviceSpellId: SPELL, epoch: epoch(), time: null }] })).whole.lowerAreaSec2).toBe(0);
  });

  it('allows touching envelopes and ignores outage-only slices of other spells', () => {
    const s = summarizePassengerWait(spellA({
      guaranteed: [...exact(0, 10), ev('b50', 50, 50, { serviceSpellId: B }), ev('b60', 60, 60, { serviceSpellId: B })],
      coverage: [cov(0, 50), cov(50, 70, { serviceSpellId: B }), cov(5, 6, { serviceSpellId: 'SPELL-SECRET-C', status: 'unknown' })],
    }));
    expect(s.whole.meanUpperSec).toBeCloseTo(5, 9);
    expect(s.supported.exposureMs).toBe(10_000);
  });
});

describe('accounting is reconciled with owned evidence', () => {
  const acc = (over: Partial<WaitAccounting> = {}): WaitAccounting => ({
    qualifiedHeadways: 0, serviceDates: ['2026-11-02'], relevantExpected: 0, observed: 0, supportedNonOperation: 0, ...over,
  });
  // Query [0,1200): owned compatible events 0, 300 (qualified) and 900 (wide, unqualified); 1200 is not owned.
  const input = (over: Partial<WaitPartitionInput> = {}): WaitPartitionInput => part(0, 1200, {
    guaranteed: [...exact(0, 300, 1200), ev('wide', 820, 900)], ...over,
  });

  it('accepts counts the evidence can support', () => {
    expect(() => summarizePassengerWait(input({ accounting: acc({ qualifiedHeadways: 2, relevantExpected: 3, observed: 3 }) }))).not.toThrow();
    const possible: PossibleOpportunity[] = [{ serviceSpellId: SPELL, epoch: epoch(), time: { lowerMs: 500 * S, upperMs: 600 * S } }];
    expect(() => summarizePassengerWait(input({ possible: [...possible, ...possible],
      accounting: acc({ relevantExpected: 5, observed: 3, supportedNonOperation: 1 }) }))).not.toThrow();
  });

  it('throws on counts beyond the supporting evidence; a schedule never substitutes', () => {
    const possible: PossibleOpportunity[] = [{ serviceSpellId: SPELL, epoch: epoch(), time: { lowerMs: 500 * S, upperMs: 600 * S } }];
    const bad: WaitPartitionInput[] = [
      input({ accounting: acc({ qualifiedHeadways: 3, relevantExpected: 3, observed: 3 }) }),
      input({ accounting: acc({ relevantExpected: 4, observed: 4 }) }),
      input({ accounting: acc({ relevantExpected: 4, observed: 3 }) }),
      input({ accounting: acc({ relevantExpected: 4, observed: 3 }), schedule: { complete: true, times: sched(0, 300, 600, 900) } }),
      // Identical possible descriptors count once.
      input({ possible: [...possible, ...possible], accounting: acc({ relevantExpected: 5, observed: 3 }) }),
      // An incompatible event is not an observed compatible one.
      input({ guaranteed: [ev('k', 100, 100, { epoch: epoch({ compatibilityKey: 'cohort-B' }) })], accounting: acc({ relevantExpected: 1, observed: 1 }) }),
    ];
    for (const v of bad) expect(() => summarizePassengerWait(v)).toThrow(PassengerWaitInputError);
  });

  it('the standalone gate still takes aggregate totals', () => {
    const d = publicationGate({ qualifiedHeadways: 300, uniqueServiceDates: 30, exposureMs: 1, freshJoinedMs: 1,
      relevantExpected: 300, observed: 300, supportedNonOperation: 0, meanLowerSec: 1, meanUpperSec: 2 });
    expect(d.status).toBe('range');
  });
});

describe('release provenance', () => {
  it('retains releases of lower-bound events, possible runs, outages and the original plan', () => {
    const s = summarizePassengerWait(part(0, 1200, {
      guaranteed: [...exact(0, 1200), ev('low', 100, 100, { epoch: epoch({ releaseId: 'R-low' }) })],
      possible: [{ serviceSpellId: SPELL, epoch: epoch({ releaseId: 'R-pos' }), time: { lowerMs: 500 * S, upperMs: 600 * S } }],
      coverage: [cov(-1000, 5000), cov(700, 710, { status: 'unknown', epoch: epoch({ releaseId: 'R-out' }) })],
      schedule: { complete: true, times: sched(0, 600, 1200).map((t) => ({ ...t, epoch: epoch({ releaseId: 'R-plan' }) })) },
    }));
    expect(s.releaseIds).toEqual(['R-low', 'R-out', 'R-plan', 'R-pos', 'R1']);
  });
});

describe('declared outages override positive coverage', () => {
  // Exact 0, 600, 1200 over 0..1200 under one broad positive claim, plus a
  // declared non-positive slice over 200..300. Hand-derived:
  //   lower: [0,200) cap 200 → 20 000; [200,300) → 0; [300,600) → 45 000; [600,1200) → 180 000
  //   upper: 2 × 180 000 = 360 000 (the 600 event still caps across the outage)
  //   supported: [300,1200) only; fresh+joined: everything but the outage.
  const outages: [string, Partial<WaitCoverageSlice>][] = [
    ['unknown', { status: 'unknown', reason: 'outage' }],
    ['stale', { fresh: false }],
    ['unjoined', { joined: false }],
    ['incompatible', { epoch: epoch({ compatibilityKey: 'cohort-B' }) }],
    ['other-method', { epoch: epoch({ methodVersion: 'wait-m2' }) }],
  ];
  for (const [name, over] of outages) {
    it(`a declared ${name} slice is not erased by an overlapping positive claim`, () => {
      const s = summarizePassengerWait(part(0, 1200, {
        guaranteed: exact(0, 600, 1200),
        coverage: [cov(-1000, 5000), cov(200, 300, over)],
      }));
      expect(s.whole.lowerAreaSec2).toBeCloseTo(245_000, 6);
      expect(s.whole.upperAreaSec2).toBeCloseTo(360_000, 6);
      expect(s.whole.freshJoinedMs).toBe(1_100_000);
      expect(s.whole.unknownMs).toBe(300_000);
      expect(s.whole.finiteUpperUnknownMs).toBe(300_000);
      expect(s.supported.mask).toEqual([{ fromMs: 300_000, toMs: 1_200_000 }]);
      for (const extra of [[], [200], [250], [300], [200, 250, 300]]) expectInside(s, exactMeanWait([0, 600, 1200, ...extra], [[0, 1200]])!);
    });
  }

  it('a zero-length point outage splits a positive claim', () => {
    const s = summarizePassengerWait(part(0, 1200, {
      guaranteed: exact(0, 600, 1200),
      coverage: [cov(-1000, 5000), cov(450, 450, { status: 'unknown' })],
    }));
    expect(s.whole.freshJoinedMs).toBe(1_200_000); // measure zero
    expect(s.whole.unknownMs).toBe(450_000); // no claim spans 450 → 600 is not certainly next before it
    expect(s.whole.lowerAreaSec2).toBeCloseTo(101_250 + 11_250 + 180_000, 6);
    expectInside(s, exactMeanWait([0, 450, 600, 1200], [[0, 1200]])!);
  });

  it('an outage in another spell, or before/after the claim, changes nothing', () => {
    const base = summarizePassengerWait(part(0, 1200, { guaranteed: exact(0, 600, 1200) }));
    const other = summarizePassengerWait(part(0, 1200, {
      guaranteed: exact(0, 600, 1200),
      coverage: [cov(-100_000, 100_000), cov(200, 300, { status: 'unknown', serviceSpellId: 'SPELL-SECRET-other' }), cov(-200_000, -150_000, { fresh: false })],
    }));
    expect(other).toEqual(base);
  });

  it('qualifyHeadway applies the same conflict rule', () => {
    const r = (coverage: WaitCoverageSlice[]) => qh(ev('p', 0), ev('n', 600), { coverage });
    for (const [, over] of outages) {
      expect(r([cov(-100, 2000), cov(200, 300, over)]).reasons).toEqual(['coverage-gap']);
    }
    expect(r([cov(-100, 2000), cov(300, 300, { status: 'unknown' })]).reasons).toEqual(['coverage-gap']);
    expect(r([cov(-100, 2000), cov(200, 300, { status: 'unknown', serviceSpellId: 'SPELL-SECRET-other' })]).eligible).toBe(true);
    expect(r([cov(-100, 2000), cov(700, 900, { fresh: false })]).eligible).toBe(true);
    // Only the pair's own release/continuity line can vouch for completeness.
    expect(r([cov(-100, 2000, { epoch: epoch({ releaseId: 'R2' }) })]).reasons).toEqual(['coverage-gap']);
  });
});

describe('individually certified endpoints', () => {
  it('a censored or ambiguous episode keeps a qualified chosen endpoint qualified', () => {
    for (const episodeStatus of ['censored', 'ambiguous'] as const) {
      const guaranteed = exact(0, 600, 1200).map((g) => ({ ...g, episodeStatus }));
      const s = summarizePassengerWait(part(0, 1200, { guaranteed }));
      expect(s.supported.exposureMs).toBe(1_200_000);
      const q = qh(ev('p', 0, 0, { episodeStatus }), ev('n', 600, 600, { episodeStatus: 'censored' }));
      expect(q.eligible).toBe(true);
    }
  });

  it('the adapter flag still decides; contradictions and wide brackets never become certainty', () => {
    const unq = ev('p', 0, 0, { qualified: false, qualificationReasons: ['insufficient-witnesses'] });
    expect(qh(unq, ev('n', 600)).reasons).toEqual(['previous-unqualified']);
    const forged = ev('p', 0, 0, { qualified: true, qualificationReasons: ['insufficient-witnesses'] });
    expect(() => qh(forged, ev('n', 600))).toThrow(PassengerWaitInputError);
    expect(() => qualifyHeadway(forged, ev('n', 600), headwayEvidence([ev('n', 600)]))).toThrow(PassengerWaitInputError);
    expect(() => summarizePassengerWait(part(0, 600, { guaranteed: [forged] }))).toThrow(PassengerWaitInputError);
    const wide = ev('p', 0, 120, { qualified: true, qualificationReasons: [] });
    expect(qh(wide, ev('n', 600)).reasons).toEqual(['previous-unqualified']);
    for (const bad of [{ qualificationReasons: 'x' }, { qualificationReasons: [''] }, { qualificationReasons: Array(33).fill('r'), qualified: false }]) {
      expect(() => qh(ev('p', 0, 0, bad as unknown as Partial<BoardingProxy>), ev('n', 600))).toThrow(PassengerWaitInputError);
    }
  });

  it('never pairs an event with itself', () => {
    const g = ev('same', 600);
    const q = qualifyHeadway(g, g, headwayEvidence([g]));
    expect(q.eligible).toBe(false);
    expect(q.reasons).toContain('same-event');
  });

  it('validates headway evidence like summary evidence', () => {
    const evidence = (over: Record<string, unknown>) => headwayEvidence([ev('p', 0), ev('n', 600)], over);
    const bad: Record<string, unknown>[] = [
      { coverage: [cov(-100, 2000, { status: 'maybe' as unknown as 'unknown' })] },
      { coverage: [cov(-100, 2000, { fresh: 'yes' as unknown as boolean })] },
      { coverage: [cov(-100, 2000, { reason: 7 as unknown as string })] },
      { possible: [{ serviceSpellId: SPELL, epoch: null, time: null }] },
      { possible: [{ serviceSpellId: SPELL, time: null }] },
      { guaranteed: [ev('m', 300, 300, { serviceDate: '2026-02-30' })] },
    ];
    for (const over of bad) expect(() => qualifyHeadway(ev('p', 0), ev('n', 600), evidence(over))).toThrow(PassengerWaitInputError);
  });
});

describe('kernel boundary validation', () => {
  it('requires real dates, a valid occurrence and evidence through the upper endpoint; synthetic times stay allowed', () => {
    for (const over of [{ serviceDate: '2026-02-30' }, { serviceDate: '2026-13-01' }, { serviceDate: '0000-01-01' }, { stopOccurrence: -1 },
      { stopOccurrence: 1.5 }, { evidenceThroughMs: 599_999 }]) {
      expect(() => summarizePassengerWait(part(0, 1200, { guaranteed: [ev('x', 600, 600, over as unknown as Partial<BoardingProxy>)] }))).toThrow(PassengerWaitInputError);
    }
    expect(() => summarizePassengerWait(part(0, 1200, { guaranteed: [ev('leap', 600, 600, { serviceDate: '2024-02-29' })] }))).not.toThrow();
    // Zero-relative and negative synthetic kernel times are valid here.
    const s = summarizePassengerWait(part(-600, 600, { guaranteed: [ev('neg', -600), ev('zero', 0), ev('pos', 600)] }));
    expect(s.whole.meanUpperSec).toBeCloseTo(300, 9);
    const acc = { qualifiedHeadways: 1, relevantExpected: 1, observed: 1, supportedNonOperation: 0 };
    const guaranteed = exact(0, 600); // owns the qualified event at 0
    expect(() => summarizePassengerWait(part(0, 600, { guaranteed, accounting: { ...acc, serviceDates: ['2026-11-31'] } }))).toThrow(PassengerWaitInputError);
    expect(() => summarizePassengerWait(part(0, 600, { guaranteed, accounting: { ...acc, serviceDates: ['2028-02-29'] } }))).not.toThrow();
  });

  it('accepts compatibility keys up to the shared 2048-character limit, not beyond', () => {
    for (const [len, ok] of [[2048, true], [2049, false]] as const) {
      const key = 'k'.repeat(len);
      const e = epoch({ compatibilityKey: key });
      const run = () => summarizePassengerWait(part(0, 600, {
        compatibilityKey: key, exposure: [expo(0, 600, { epoch: e })], coverage: [cov(-1000, 1000, { epoch: e })],
        guaranteed: [ev('a', 0, 0, { epoch: e }), ev('b', 600, 600, { epoch: e })],
      }));
      if (ok) expect(run().whole.meanUpperSec).toBeCloseTo(300, 9);
      else expect(run).toThrow(PassengerWaitInputError);
    }
    expect(() => summarizePassengerWait(part(0, 600, { methodVersion: 'm'.repeat(257) }))).toThrow(PassengerWaitInputError);
  });

  it('exact headway means stay finite for huge representable headways', () => {
    expect(meanWaitFromHeadways([1e308])).toBe(5e307);
    expect(meanWaitFromHeadways([1e308, 1e308])).toBe(5e307);
    expect(meanWaitFromHeadways([Number.MAX_VALUE, 0])).toBe(Number.MAX_VALUE / 2);
    expect(meanWaitFromHeadways([1e-300, 1e-300])).toBe(5e-301);
  });

  it('the gate refuses negative actual bounds and re-validates summaries', () => {
    const pass: PublicationGateInput = {
      qualifiedHeadways: 30, uniqueServiceDates: 3, exposureMs: 100, freshJoinedMs: 100,
      relevantExpected: 10, observed: 10, supportedNonOperation: 0, meanLowerSec: 0, meanUpperSec: 10,
    };
    expect(publicationGate(pass).status).toBe('range');
    expect(() => publicationGate({ ...pass, meanLowerSec: -1 })).toThrow(PassengerWaitInputError);
    expect(() => publicationGate({ ...pass, meanLowerSec: -2, meanUpperSec: -1 })).toThrow(PassengerWaitInputError);

    // 31 exact arrivals every 600 s; the query [0, 18000) owns the 30 headways ending 600..17400 s
    // and the 30 events 0..17400 s, which are therefore the most it can count.
    const s = summarizePassengerWait(part(0, 18_000, {
      guaranteed: exact(...Array.from({ length: 31 }, (_, i) => i * 600)),
      accounting: { qualifiedHeadways: 30, serviceDates: ['2026-11-02', '2026-11-03', '2026-11-04'], relevantExpected: 30, observed: 30, supportedNonOperation: 0 },
    }));
    expect(gatePassengerWaitSummary(s).status).toBe('point');
    const datesForged = structuredClone(s);
    (datesForged.accounting!.serviceDates as string[]).splice(0, 3, '2026-99-01', '2026-99-02', '2026-99-03');
    expect(() => gatePassengerWaitSummary(datesForged)).toThrow(PassengerWaitInputError);
    const countsForged = structuredClone(s);
    countsForged.accounting!.observed = 31;
    expect(() => gatePassengerWaitSummary(countsForged)).toThrow(PassengerWaitInputError);
    const ownerForged = structuredClone(s);
    (ownerForged as { ownershipMask: unknown }).ownershipMask = [{ fromMs: 0, toMs: 1_000_000 }];
    expect(() => gatePassengerWaitSummary(ownerForged)).toThrow(PassengerWaitInputError);
    expect(() => summarizePassengerWait(part(0, 18_000, {
      guaranteed: exact(...Array.from({ length: 31 }, (_, i) => i * 600)),
      accounting: { qualifiedHeadways: 31, serviceDates: ['2026-11-02'], relevantExpected: 30, observed: 30, supportedNonOperation: 0 },
    }))).toThrow(PassengerWaitInputError);
    const meanForged = structuredClone(s);
    meanForged.whole.meanUpperSec = 1;
    meanForged.whole.meanLowerSec = 1;
    expect(gatePassengerWaitSummary(meanForged).meanUpperSec).toBeCloseTo(300, 9); // recomputed from areas
    const freshForged = structuredClone(s);
    freshForged.whole.freshJoinedMs = 50_000_000;
    expect(() => gatePassengerWaitSummary(freshForged)).toThrow(PassengerWaitInputError);
  });
});

describe('pool validation and canonical output', () => {
  const base = (fromSec: number, toSec: number, over: Partial<WaitPartitionInput> = {}): PassengerWaitSummary =>
    summarizePassengerWait(part(fromSec, toSec, { guaranteed: exact(0, 600, 1200), ...over }));
  /** Forge one field of an untrusted (JSON-like) summary by dotted path. */
  const forge = (s: PassengerWaitSummary, path: string, value: unknown): PassengerWaitSummary => {
    const c = structuredClone(s) as unknown as Record<string, unknown>;
    const keys = path.split('.');
    let o = c;
    for (const k of keys.slice(0, -1)) o = o[k] as Record<string, unknown>;
    o[keys[keys.length - 1]] = value;
    return c as unknown as PassengerWaitSummary;
  };

  it('refuses forged arithmetic, masks, bounds, schedule and accounting with a reason instead of throwing', () => {
    const ref = base(0, 600, { accounting: { qualifiedHeadways: 1, serviceDates: ['2026-11-02'], relevantExpected: 2, observed: 1, supportedNonOperation: 1 } });
    expect(ref.whole.lowerAreaSec2).toBeCloseTo(180_000, 6);
    expect(ref.supported.exposureMs).toBe(600_000);
    expect(poolPassengerWait([ref]).ok).toBe(true);
    const forged: [string, unknown][] = [
      ['whole.exposureMs', 601_000],
      ['supported.exposureMs', 0],
      ['whole.mask', [{ fromMs: 0, toMs: 300_000 }, { fromMs: 200_000, toMs: 500_000 }]],
      ['whole.mask', [{ fromMs: 300_000, toMs: 600_000 }, { fromMs: 0, toMs: 300_000 }]],
      ['supported.mask', [{ fromMs: 1_000_000, toMs: 1_600_000 }]],
      ['whole.unknownMs', 1],
      ['whole.finiteUpperUnknownMs', 1],
      ['whole.freshJoinedMs', 2_000_000],
      ['whole.freshJoinedMs', 0],
      ['whole.lowerAreaSec2', -1],
      ['whole.lowerAreaSec2', Number.NaN],
      ['whole.upperAreaSec2', null],
      ['whole.upperAreaSec2', 1],
      ['whole.unboundedMs', 100],
      ['supported.lowerAreaSec2', 179_999 * 2],
      ['whole.schedule.scheduleComplete', true],
      ['whole.schedule.baselineAreaSec2', 5],
      ['whole.schedule.uncappedMs', 10_000_000],
      ['whole.schedule', null],
      ['whole.label', 'observed-supported-subtotal'],
      ['whole.mask', null],
      ['scope.direction', 2],
      ['compatibilityKey', ''],
      ['releaseIds', [7]],
      ['accounting.serviceDates', ['2026-99-01']],
      ['accounting.serviceDates', 'x'],
      ['accounting.observed', 5],
      ['accounting.qualifiedHeadways', -1],
      ['accounting', undefined],
      ['accounting', { serviceDates: null }],
      ['ownershipMask', null],
      ['ownershipMask', []],
      ['ownershipMask', [{ fromMs: 0, toMs: 300_000 }]],
      ['ownershipMask', [{ fromMs: 0, toMs: 600_000 }, { fromMs: 500_000, toMs: 900_000 }]],
      ['ownershipMask', [{ fromMs: 0, toMs: 0 }, { fromMs: 0, toMs: 600_000 }]],
    ];
    for (const [path, value] of forged) {
      expect([path, poolPassengerWait([forge(ref, path, value)])]).toEqual([path, { ok: false, reason: 'malformed' }]);
    }
    const unboundedSupported = forge(forge(ref, 'supported.unboundedMs', 1), 'supported.upperAreaSec2', null);
    expect(poolPassengerWait([unboundedSupported])).toEqual({ ok: false, reason: 'malformed' });
    expect(poolPassengerWait([null as unknown as PassengerWaitSummary])).toEqual({ ok: false, reason: 'malformed' });
    expect(poolPassengerWait([forge(ref, 'version', 2)])).toEqual({ ok: false, reason: 'version-mismatch' });
  });

  it('refuses unsafe totals', () => {
    // Persisted (untrusted) aggregate counts: pooling checks arithmetic only.
    const big = { qualifiedHeadways: 0, serviceDates: ['2026-11-02'], relevantExpected: Number.MAX_SAFE_INTEGER, observed: 0, supportedNonOperation: 0 };
    const withBig = (s: PassengerWaitSummary): PassengerWaitSummary => ({ ...structuredClone(s), accounting: big });
    expect(poolPassengerWait([withBig(base(0, 600)), withBig(base(600, 1200))])).toEqual({ ok: false, reason: 'unsafe-total' });
    const huge = (s: PassengerWaitSummary): PassengerWaitSummary => {
      const c = structuredClone(s);
      c.whole.lowerAreaSec2 = 1e308;
      c.whole.upperAreaSec2 = 1e308;
      c.supported.lowerAreaSec2 = 1e308;
      c.supported.upperAreaSec2 = 1e308;
      return c;
    };
    expect(poolPassengerWait([huge(base(0, 600)), huge(base(600, 1200))])).toEqual({ ok: false, reason: 'unsafe-total' });
  });

  it('emits only public contract fields, whatever extra fields arrive', () => {
    const s = structuredClone(base(0, 600)) as PassengerWaitSummary & Record<string, unknown>;
    Object.assign(s.scope, { vehicleId: 'private-vehicle' });
    Object.assign(s.whole, { tripId: 'private-trip' });
    Object.assign(s.whole.mask[0], { eventId: 'private-event' });
    Object.assign(s, { continuityId: 'private-continuity' });
    const p = poolPassengerWait([s]);
    expect(p.ok).toBe(true);
    expect(JSON.stringify(p)).not.toMatch(/private|vehicleId|tripId|eventId|continuityId/);
    if (!p.ok) return;
    expect(Object.keys(p.summary.scope).sort()).toEqual(['direction', 'mode', 'platformId', 'proxy', 'routeId']);
  });

  it('keeps empty summaries and uneven pooling valid; pooled output re-pools and re-gates', () => {
    const empty = base(0, 600, { exposure: [] });
    expect(empty.whole.exposureMs).toBe(0);
    expect(poolPassengerWait([empty]).ok).toBe(true);
    const a = base(0, 100);
    const b = base(100, 600);
    const p = poolPassengerWait([empty, b, a]);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.summary.whole.meanUpperSec).toBeCloseTo(300, 9);
    expect(p.summary.whole.mask).toEqual([{ fromMs: 0, toMs: 600_000 }]);
    const again = poolPassengerWait([p.summary]);
    expect(again).toEqual(p);
    expect(() => gatePassengerWaitSummary(p.summary)).not.toThrow();
  });

  it('accepts a summary with a declared outage and a long public key', () => {
    const key = 'k'.repeat(2048);
    const e = epoch({ compatibilityKey: key });
    const s = summarizePassengerWait(part(0, 1200, {
      compatibilityKey: key, exposure: [expo(0, 1200, { epoch: e })],
      guaranteed: exact(0, 600, 1200).map((g) => ({ ...g, epoch: e })),
      coverage: [cov(-1000, 5000, { epoch: e }), cov(200, 300, { epoch: e, status: 'unknown' })],
    }));
    const p = poolPassengerWait([s]);
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.summary.whole.unknownMs).toBe(300_000);
  });
});
