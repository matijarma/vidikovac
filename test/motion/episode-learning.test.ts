import { describe, expect, it } from 'vitest';
import { DWELL_CANDIDATES, episodeLearningKey, emptyEpisodeLearning, episodePlannerProviders, learnEpisode, learnedCrossingWait,
  learnedEpisodeDwell, stopShareLower, trimEpisodeLearning, zagrebDate, type EpisodeLearningEpoch } from '../../shared/motion/episode-learning';
import type { CrossingVisit, StopVisit } from '../../shared/transit-observations';
import { context, extract, lookupOf, report, START, stopContext } from './episode-fixture';

const epoch: EpisodeLearningEpoch = { baselineEpoch: 2, method: 'transit-episodes-v1', activatedAtMs: START - 40 * 86_400_000, catalogueVersion: 'catalogue' };
function stop(atMs = START, midpoint = 20): StopVisit {
  const ctx = stopContext();
  const e = extract([report(0, 80, ctx), report(10, 140, ctx), report(20, 220, ctx)], lookupOf([]))[0].episode as StopVisit;
  return { ...e, evidenceThroughMs: atMs, arrival: { lowerMs: atMs - 2 * midpoint * 1000, upperMs: atMs - midpoint * 1000 },
    departure: { lowerMs: atMs - midpoint * 1000, upperMs: atMs }, dwell: { lowerSec: 0, upperSec: 2 * midpoint },
    maxObservationGapMs: midpoint * 1000 };
}
function crossing(): CrossingVisit {
  return { ...(extract([report(0,80),...Array.from({length:5},(_,i)=>report(10+i*10,140)),report(60,220)])[0].episode as CrossingVisit), wait:{lowerSec:40,upperSec:60},stopped:true };
}
describe('episode planner experiment', () => {
  it('freezes exactly four candidates and rejects legacy/absent learning epochs', () => {
    expect(DWELL_CANDIDATES).toHaveLength(4);
    expect(() => emptyEpisodeLearning({ ...epoch, baselineEpoch: 0 })).toThrow();
    expect(() => emptyEpisodeLearning({ ...epoch, method: 'legacy' as typeof epoch.method })).toThrow();
    const state = emptyEpisodeLearning(epoch);
    const e = stop();
    learnEpisode(state, { ...e, epoch: { ...e.epoch, methodVersion: 'legacy' } });
    learnEpisode(state, stop(epoch.activatedAtMs - 1));
    expect(state.cells).toEqual({});
  });
  it.each(DWELL_CANDIDATES)('%s uses 30 episodes on prior complete days', (candidate) => {
    const state = emptyEpisodeLearning(epoch);
    for (let i = 0; i < 29; i++) learnEpisode(state, stop(START, i < 20 ? 10 : 30));
    const cell = Object.values(state.cells)[0];
    expect(learnedEpisodeDwell(cell, START + 86_400_000, candidate)).toBeNull();
    learnEpisode(state, stop(START, 30));
    expect(learnedEpisodeDwell(cell, START + 86_400_000, candidate)).toBe(candidate.startsWith('q50') ? 10 : 30);
    // Current-day history is never a completed day; recent precedence is
    // possible only while the actual ninety-minute window is populated.
    expect(learnedEpisodeDwell(cell, START + 2 * 3_600_000, candidate)).toBeNull();
  });
  it('recent needs ten and uses the latest thirty inside ninety minutes', () => {
    const state = emptyEpisodeLearning(epoch);
    for (let i = 0; i < 9; i++) learnEpisode(state, stop(START + i * 1000, 10));
    const cell = state.cells[episodeLearningKey(stop(), true)];
    expect(learnedEpisodeDwell(cell, START + 9000, 'q50-recent')).toBeNull();
    learnEpisode(state, stop(START + 9000, 10));
    expect(learnedEpisodeDwell(cell, START + 9000, 'q50-recent')).toBe(10);
    expect(learnedEpisodeDwell(cell, START + 9000, 'q50-history')).toBeNull();
    for (let i = 10; i < 40; i++) learnEpisode(state, stop(START + i * 1000, 40));
    expect(cell.recent).toHaveLength(30);
    expect(learnedEpisodeDwell(cell, START + 40_000, 'q50-recent')).toBe(40);
    expect(learnedEpisodeDwell(cell, START + 91 * 60_000, 'q50-recent')).toBeNull();
    expect(learnedEpisodeDwell(cell, START - 1, 'q50-recent')).toBeNull();
  });
  it('keeps short ambiguous bounds in planner samples; rejects censored/terminal/long/unknown-service dwell', () => {
    const state = emptyEpisodeLearning(epoch);
    const e = stop();
    learnEpisode(state, e);
    expect(Object.values(state.cells)[0].days['2026-11-23'].passages).toBe(1);
    for (const changed of [{ terminal: 'outbound' as const }, { revenue: null }, { pickupAllowed: null },
      { serviceMatched: false }, { serviceDate: null }, { dwell: { lowerSec: 0, upperSec: 300 } },
      { dwell: { lowerSec: 0, upperSec: null } }]) learnEpisode(state, { ...e, ...changed });
    expect(Object.values(state.cells)[0].days['2026-11-23'].passages).toBe(1);
  });
  it('requires thirty qualified passages and the lower stop-share bound', () => {
    const state = emptyEpisodeLearning(epoch);
    for (let i = 0; i < 29; i++) learnEpisode(state, crossing());
    const cell = Object.values(state.cells)[0];
    expect(learnedCrossingWait(cell, START + 86_400_000)).toBeNull();
    learnEpisode(state, crossing());
    expect(learnedCrossingWait(cell, START + 86_400_000)).toBe(50);
    expect(stopShareLower(12, 30)).toBeLessThan(0.4);
    const thin = emptyEpisodeLearning(epoch);
    for (let i = 0; i < 30; i++) learnEpisode(thin, { ...crossing(), stopped: i < 12 ? true : null, wait: i < 12 ? { lowerSec: 40, upperSec: 60 } : { lowerSec: 0, upperSec: 60 } });
    expect(learnedCrossingWait(Object.values(thin.cells)[0], START + 60_000)).toBeNull();
  });
  it('blockages remain separate from signal samples and lower stop-share', () => {
    const state = emptyEpisodeLearning(epoch);
    const reports = [report(0, 80), report(10, 140)];
    for (let sec = 60; sec <= 410; sec += 50) reports.push(report(sec, 140));
    reports.push(report(420, 220));
    const blockage = extract(reports)[0].episode;
    for (let i = 0; i < 30; i++) learnEpisode(state, blockage);
    const cell = Object.values(state.cells)[0];
    expect(cell.days['2026-11-23']).toMatchObject({ passages: 30, stopped: 0 });
    expect(learnedCrossingWait(cell, START + 320_000)).toBeNull();
  });
  it('expires history after 28 previous civil days, with Zagreb DST dates', () => {
    const state = emptyEpisodeLearning(epoch);
    for (let i = 0; i < 30; i++) learnEpisode(state, stop());
    const cell = Object.values(state.cells)[0];
    expect(learnedEpisodeDwell(cell, START + 28 * 86_400_000, 'q50-history')).toBe(20);
    expect(learnedEpisodeDwell(cell, START + 29 * 86_400_000, 'q50-history')).toBeNull();
    trimEpisodeLearning(state, START + 29 * 86_400_000);
    expect(state.cells).toEqual({});
    expect(zagrebDate(Date.parse('2026-10-25T22:30:00Z'))).toBe('2026-10-25');
    expect(zagrebDate(Date.parse('2026-10-25T23:30:00Z'))).toBe('2026-10-26');
  });
  it('restored switch preserves the exact providers; repaired switch never reads legacy histograms', () => {
    const restoredDwell = { plannedSec: () => 999 };
    const restoredJunctions = { aheadOf: () => [{ s: 160, waitSec: 999 }] };
    const input = { learning: emptyEpisodeLearning(epoch), nowMs: START, crossings: lookupOf(),
      scope: { mode: 'tram', routeId: '3', direction: 0, compatibilityKey: () => 'physical-v1' },
      restoredDwell, restoredJunctions, defaultDwell: { plannedSec: () => 20 } };
    expect(episodePlannerProviders({ ...input, experiment: 'restored' })).toEqual({ dwell: restoredDwell, junctions: restoredJunctions });
    for (const experiment of DWELL_CANDIDATES) {
      const repaired = episodePlannerProviders({ ...input, experiment });
      expect(repaired.dwell.plannedSec('platform')).toBe(20);
      expect(repaired.junctions.aheadOf(0, 0)).toEqual([]);
    }
  });
  it('recent precedence crosses a civil-hour boundary without borrowing historical cells', () => {
    const state = emptyEpisodeLearning(epoch);
    for (let i = 0; i < 10; i++) learnEpisode(state, stop(START - 5000 + i * 1000, 12));
    const provider = episodePlannerProviders({ experiment: 'q50-recent', learning: state, nowMs: START + 5000,
      scope: { mode: 'tram', routeId: '3', direction: 0, compatibilityKey: () => 'physical-v1' }, crossings: lookupOf(),
      restoredDwell: { plannedSec: () => 999 }, restoredJunctions: { aheadOf: () => [] }, defaultDwell: { plannedSec: () => 20 } });
    expect(provider.dwell.plannedSec('platform')).toBe(12);
  });
  it('corrected planner books a canonical traversal once and obeys physical scope', () => {
    const state = emptyEpisodeLearning(epoch);
    for (let i = 0; i < 30; i++) learnEpisode(state, crossing());
    const traversal = lookupOf().traversalsOnPath(0)[0];
    const input = { experiment: 'q50-history' as const, learning: state, nowMs: START + 86_400_000,
      scope: { mode: 'tram', routeId: '3', direction: 0, compatibilityKey: () => 'physical-v1' },
      crossings: lookupOf([traversal, traversal]), restoredDwell: { plannedSec: () => 999 },
      restoredJunctions: { aheadOf: () => [] }, defaultDwell: { plannedSec: () => 20 } };
    expect(episodePlannerProviders(input).junctions.aheadOf(0, 0)).toEqual([{ s: 160, waitSec: 50 }]);
    expect(episodePlannerProviders({ ...input, scope: { ...input.scope, direction: 1 } }).junctions.aheadOf(0, 0)).toEqual([]);
  });
});

it('the extractor supplies the real Wilson denominator, including witnessed passes', () => {
  const state = emptyEpisodeLearning(epoch);
  const stood = extract([report(0, 80), ...[10, 20, 30, 40, 50].map(t => report(t, 140)), report(60, 220)])[0].episode;
  const passed = extract([report(0, 80), report(10, 140), report(20, 220)])[0].episode;
  const shortStand = extract([report(0, 80), report(10, 140), report(20, 140), report(30, 220)])[0].episode;
  expect(passed).toMatchObject({ stopped: false, wait: { lowerSec: 0, upperSec: 10 } });
  expect(shortStand).toMatchObject({ stopped: null });
  for (let i = 0; i < 30; i++) learnEpisode(state, i < 18 ? stood : passed);
  for (let i = 0; i < 100; i++) learnEpisode(state, shortStand);
  const cell = state.cells[episodeLearningKey(stood)];
  expect(cell.days['2026-11-23']).toMatchObject({ passages: 30, stopped: 18 });
  expect(learnedCrossingWait(cell, START + 3600000)).toBeNull();
  expect(learnedCrossingWait(cell, START + 86400000)).toBe(40);
  for (let i = 0; i < 30; i++) learnEpisode(state, passed);
  expect(cell.days['2026-11-23']).toMatchObject({ passages: 60, stopped: 18 });
  expect(stopShareLower(18, 60)).toBeLessThan(0.4);
  expect(learnedCrossingWait(cell, START + 86400000)).toBeNull();
});

it('teaches bounded stop visits across all three former 60-second gates', () => {
  const state = emptyEpisodeLearning(epoch), ctx = stopContext();
  const visit = extract([report(0, 80, ctx), report(70, 140, ctx), report(140, 140, ctx), report(210, 220, ctx)], lookupOf([]))[0];
  expect(visit.episode).toMatchObject({ dwell: { lowerSec: 70, upperSec: 210 }, maxObservationGapMs: 70000 });
  learnEpisode(state, visit.episode);
  expect(state.cells[episodeLearningKey(visit.episode)].days['2026-11-23']).toMatchObject({ passages: 1, histogram: { 140: 1 } });
});

it('pools platform history across routes/directions while recent windows remain scoped', () => {
  const state = emptyEpisodeLearning(epoch);
  for (let i = 0; i < 30; i++) learnEpisode(state, { ...stop(START, i < 20 ? 10 : 30), routeId: i < 20 ? '3' : '7', direction: i < 20 ? 0 : 1 });
  const pool = state.cells[episodeLearningKey(stop())];
  expect(pool).toMatchObject({ routeId: null, direction: null, recent: [] });
  expect(pool.days['2026-11-23'].passages).toBe(30);
  const input = { learning: state, nowMs: START + 1000, crossings: lookupOf([]),
    restoredDwell: { plannedSec: () => 999 }, restoredJunctions: { aheadOf: () => [] }, defaultDwell: { plannedSec: () => 20 } };
  const provider = (routeId: string, direction: number, experiment: 'q50-recent' | 'q75-history', nowMs = input.nowMs) =>
    episodePlannerProviders({ ...input, nowMs, experiment, scope: { mode: 'tram', routeId, direction, compatibilityKey: () => 'physical-v1' } });
  expect(provider('3', 0, 'q50-recent').dwell.plannedSec('platform')).toBe(10);
  expect(provider('7', 1, 'q50-recent').dwell.plannedSec('platform')).toBe(30);
  expect(provider('7', 0, 'q50-recent').dwell.plannedSec('platform')).toBe(20);
  expect(provider('9', 1, 'q75-history', START + 86400000).dwell.plannedSec('platform')).toBe(30);
  expect(provider('9', 1, 'q75-history', START + 86400000).dwell.plannedSec('other-platform')).toBe(20);
});
