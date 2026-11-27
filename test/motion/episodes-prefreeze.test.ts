import { describe, expect, it } from 'vitest';
import { closeEpisodeCheckpoint, emptyEpisodeCheckpoint, extractEpisodeStep } from '../../shared/motion/episodes';
import { emptyEpisodeLearning, learnEpisode } from '../../shared/motion/episode-learning';
import { projectBoardingProxy } from '../../shared/transit-observations';
import { context, extract, lookupOf, report, START, stopContext } from './episode-fixture';

describe('pre-freeze source measurement regressions', () => {
  it.each([2, 3])('keeps a %i-fix crossing stand unknown, outside the known-pass denominator', n => {
    const e = extract([report(0, 80), ...Array.from({ length: n }, (_, i) => report(10 + i * 10, 140)), report(50, 220)])[0].episode;
    expect(e).toMatchObject({ stopped: null });
  });
  it('does not certify a pass across a moving gap over 30 seconds', () => {
    expect(extract([report(0, 80), report(31, 140), report(40, 220)])[0].episode).toMatchObject({ stopped: null });
    expect(extract([report(0, 80), report(5, 120), report(35, 160), report(45, 220)])[0].episode)
      .toMatchObject({ stopped: false, wait: { lowerSec: 0, upperSec: 30 } });
  });
  it('counts a platform-owned stand only as dwell, with no signal wait', () => {
    const c = stopContext();
    const finals = extract([report(0, 80, c), report(10, 140, c), report(130, 140, c), report(140, 220, c)]);
    expect(finals.find(f => f.episode.kind === 'stop')?.episode).toMatchObject({ dwell: { lowerSec: 120, upperSec: 140 } });
    expect(finals.find(f => f.episode.kind === 'crossing')?.episode).toMatchObject({
      stopped: false, maxObservationGapMs: 120_000, wait: { lowerSec: 0, upperSec: 10 },
    });
  });
  it('does not turn slow creep through a platform into one anchored stand', () => {
    const c = stopContext();
    const e = extract([report(0, 80, c), ...[110, 124, 138, 152, 166].map((s, i) => report(10 + i * 10, s, c)), report(60, 220, c)], lookupOf([]))[0].episode;
    expect(e).toMatchObject({ dwell: { lowerSec: 6, upperSec: 60 } });
  });
  it('unions adjacent crossing stand brackets without counting their shared interval twice', () => {
    const e = extract([report(0, 80), ...[110, 110, 110, 110, 145, 145, 145, 145].map((s, i) => report(10 + i * 10, s)), report(90, 220)])[0].episode;
    expect(e).toMatchObject({ wait: { lowerSec: 20, upperSec: 90 } });
  });
  it('keeps a crossing stand across same-place gaps and retains its own bracket', () => {
    const e = extract([report(0, 80), report(10, 140), report(20, 140), report(100, 140), report(110, 140), report(120, 220)])[0].episode;
    expect(e).toMatchObject({ wait: { lowerSec: 80, upperSec: 120 }, stopped: true });
  });
  const terminal = () => {
    const c = stopContext({ expectedKeys: ['unused', 'old-occurrence'] });
    c.platforms = c.platforms.map(p => ({ ...p, terminal: 'outbound' as const, anchorS: 140 }));
    return c;
  };
  it('keeps one stationary visit across trip changes and owns its departure under the last trip', () => {
    const c = terminal(), changed = { ...c, runKey: 'new-trip', expectedKeys: ['unused', 'new-occurrence'] };
    const finals = extract([report(0, 80, c), report(10, 140, c), report(130, 141, changed), report(140, 220, changed)], lookupOf([]));
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ expectedKey: 'new-occurrence', episode: { observations: 4, dwell: { lowerSec: 119.5, upperSec: 140 } } });
    expect(projectBoardingProxy(finals[0].episode)).toMatchObject({ kind: 'guaranteed', value: {
      qualified: true, time: { lowerMs: START + 130000, upperMs: START + 140000 },
    } });
  });
  it('retains arrival ownership through a stationary intermediate-platform trip change', () => {
    const c = stopContext({ expectedKeys: ['unused', 'old-occurrence'] });
    const changed = { ...c, runKey: 'new-trip', expectedKeys: ['unused', 'new-occurrence'] };
    const finals = extract([report(0, 80, c), report(10, 140, c), report(100, 140, changed), report(110, 220, changed)], lookupOf([]));
    expect(finals).toHaveLength(1);
    expect(finals[0].expectedKey).toBe('old-occurrence');
    expect(projectBoardingProxy(finals[0].episode)).toMatchObject({ kind: 'guaranteed', value: { qualified: true,
      time: { lowerMs: START, upperMs: START + 10000 } } });
  });
  it.each(['moved', 'scope', 'gap', 'platform', 'creep'] as const)('does not merge a trip change with %s evidence', reason => {
    const c = terminal(), changed = { ...c, runKey: 'new-trip' };
    if (reason === 'scope') changed.routeId = 'other';
    if (reason === 'platform') changed.platforms = c.platforms.map(p => ({ ...p, platformId: 'other' }));
    const pos = reason === 'moved' || reason === 'creep' ? 166 : 140;
    const at = reason === 'gap' ? 320 : 30;
    const finals = extract([report(0, 80, c), report(10, 140, c), ...(reason === 'creep' ? [report(20, 153, c)] : []),
      report(at, pos, changed), report(at + 10, 220, changed)], lookupOf([]));
    expect(finals).toHaveLength(2);
    expect(finals[0].episode).toMatchObject({ departure: null });
    expect(finals[1].episode).toMatchObject({ arrival: null });
  });
  it('witnesses departure when the same platform changes from a loop path to the outbound line', () => {
    const c = terminal();
    const changed = { ...c, pathIdx: 1, platforms: c.platforms.map(p => ({ ...p, anchorS: 40, entryS: 0, exitS: 80 })) };
    const finals = extract([report(0, 80, c), report(10, 140, c), report(130, 140, c), report(140, 120, changed)], lookupOf([]));
    expect(finals).toHaveLength(1);
    expect(finals[0].episode).toMatchObject({ departure: { lowerMs: START + 130000, upperMs: START + 140000 } });
    expect(projectBoardingProxy(finals[0].episode)).toMatchObject({ kind: 'guaranteed', value: { qualified: true } });
  });
  it('does not mistake arriving at a clipped path end for departing the terminal', () => {
    const c = terminal();
    c.platforms = c.platforms.map(p => ({ ...p, terminal: 'inbound', includesPathEnd: true }));
    let cp = emptyEpisodeCheckpoint();
    for (const r of [report(0, 80, c), report(10, 140, c), report(20, 180, c), report(100, 180, c)]) {
      const step = extractEpisodeStep(cp, r, lookupOf([]), 'path-end');
      expect(step.finalized).toHaveLength(0);
      cp = JSON.parse(JSON.stringify(step.checkpoint));
    }
    expect(closeEpisodeCheckpoint(cp, 'path-end').finalized[0].episode).toMatchObject({ departure: null, status: 'censored' });
  });
  it.each(['opened', 'closed'] as const)('never teaches a crossing passage %s on a trip change', edge => {
    const changed = context({ runKey: 'next-trip' });
    const finals = extract([report(0, 80), ...[10, 20, 30, 40, 50].map(t => report(t, 140, edge === 'opened' ? changed : context())), report(60, 220, changed)]);
    const learning = emptyEpisodeLearning({ baselineEpoch: 1, method: 'transit-episodes-v1', activatedAtMs: START, catalogueVersion: 'c' });
    for (const f of finals) learnEpisode(learning, f.episode);
    expect(finals).toHaveLength(1);
    expect(learning.cells).toEqual({});
  });
});
