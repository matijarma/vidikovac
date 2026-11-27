// Inverted independent reviewer reproductions: require the repaired behaviour.
import { describe, expect, it } from 'vitest';
import {
  emptyEpisodeLearning,
  learnEpisode,
  learnedCrossingWait,
  type EpisodeLearningEpoch,
} from '../../shared/motion/episode-learning';
import { context, extract, lookupOf, report, START, stopContext } from '../motion/episode-fixture';

describe('extractor', () => {
  it('R3a: one backward scatter of 16 m during a stand keeps one bounded traversal', () => {
    // crossing window [100,200), stand at 140 for 60 s; the fix at t=30 reads 124 (16 m back).
    const out = extract([
      report(0, 80),
      report(10, 140),
      report(20, 140),
      report(30, 124),
      report(40, 140),
      report(50, 140),
      report(60, 140),
      report(70, 220),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].episode).toMatchObject({ wait: { upperSec: 70 } });
    expect(out[0].episode.status).not.toBe('censored');
  });
  it('R3b: the same scatter while approaching a platform INSIDE the crossing window retains the platform visit', () => {
    // crossing window [100,200); platform window [150,190). Tram at 120 (in the crossing window, short
    // of the platform), one fix reads 16 m back, then it dwells 30 s at the platform and leaves.
    const ctx = context({
      platforms: [
        { platformId: 'platform', stopOccurrence: 1, entryS: 150, exitS: 190, terminal: 'none', pickupAllowed: true },
      ],
    });
    const out = extract([
      report(0, 80, ctx),
      report(10, 120, ctx),
      report(20, 104, ctx),
      report(30, 160, ctx),
      report(40, 160, ctx),
      report(50, 160, ctx),
      report(60, 160, ctx),
      report(70, 230, ctx),
    ]);
    expect(out.filter((v) => v.episode.kind === 'stop')).toHaveLength(1); // Backward scatter must not erase platform evidence
  });
  it('R4: a tram that never stops but creeps 12 m per fix cannot certify a stopped lower bound', () => {
    const reports = [report(0, 95)];
    for (let i = 1; i <= 8; i++) reports.push(report(i * 10, 95 + i * 12));
    reports.push(report(90, 260));
    const out = extract(reports);
    expect(out[0].episode).toMatchObject({ stopped: null });
    expect((out[0].episode as any).wait.lowerSec).toBe(0);
  });
  it('R5: an 8 s stop is not overstated by edge intervals', () => {
    // true motion: arrives at s=140 at t=11, leaves at t=19. Fixes every 10 s: t=10 at 128 (still
    // rolling in), t=20 at 141 (just rolling out), t=30 at 139+ ... -> two pairs within 15 m.
    const ctx = stopContext();
    const out = extract(
      [report(0, 60, ctx), report(10, 128, ctx), report(20, 141, ctx), report(30, 152, ctx), report(40, 230, ctx)],
      lookupOf([]),
    );
    expect((out[0].episode as any).dwell.lowerSec).toBeLessThanOrEqual(8);
  });
  it('R6: platform dwell inside the approach window is excluded from the crossing learner', () => {
    // crossing window [100,200) stop line 160; platform window [100,140) inside the approach zone.
    // The tram dwells 30 s at the platform (s=120), rolls 30 m, stands 10 s at the signal (s=150), leaves.
    const ctx = context({
      platforms: [
        { platformId: 'platform', stopOccurrence: 1, entryS: 100, exitS: 140, terminal: 'none', pickupAllowed: true },
      ],
    });
    const reports = [
      report(0, 60, ctx),
      report(10, 120, ctx),
      report(20, 120, ctx),
      report(30, 120, ctx),
      report(40, 120, ctx),
      report(50, 150, ctx),
      report(60, 150, ctx),
      report(70, 230, ctx),
    ];
    const out = extract(reports);
    const crossing = out.find((v) => v.episode.kind === 'crossing')!.episode as any;
    const stop = out.find((v) => v.episode.kind === 'stop')!.episode as any;
    expect(stop.dwell).toEqual({ lowerSec: 10, upperSec: 50 });
    expect(crossing.wait).toEqual({ lowerSec: 0, upperSec: 20 }); // Includes only the signal stand brackets.
    const epoch: EpisodeLearningEpoch = {
      baselineEpoch: 2,
      method: 'transit-episodes-v1',
      activatedAtMs: START - 86_400_000,
      catalogueVersion: 'catalogue',
    };
    const state = emptyEpisodeLearning(epoch);
    for (let i = 0; i < 30; i++) learnEpisode(state, crossing);
    const planned = learnedCrossingWait(
      Object.values(state.cells).find((c) => c.kind === 'crossing'),
      START + 3_600_000,
    );
    expect(planned).toBeNull();
  });
  it('R6b: a tram held at the platform by the signal (doors open, no second stand) has unknown crossing stop status', () => {
    const ctx = context({
      platforms: [
        { platformId: 'platform', stopOccurrence: 1, entryS: 100, exitS: 160, terminal: 'none', pickupAllowed: true },
      ],
    });
    const reports = [report(0, 60, ctx), report(10, 150, ctx)];
    for (let t = 20; t <= 100; t += 10) reports.push(report(t, 150, ctx));
    reports.push(report(110, 230, ctx));
    const out = extract(reports);
    expect(out.find((v) => v.episode.kind === 'crossing')!.episode).toMatchObject({
      stopped: null,
      wait: { lowerSec: 0, upperSec: null },
    });
  });
  it('R7: first sighting inside a window (cold start, new trip id at a terminus) can never be complete', () => {
    const out = extract([report(0, 140), report(10, 140), report(20, 140), report(30, 220)]);
    expect(out[0].episode).toMatchObject({ status: 'censored', enter: null });
  });
});

it('R8: path changes in the same service run keep the physical traversal identity', () => {
  const first = context({ pathIdx: 0 }),
    changed = context({ pathIdx: 1 });
  const out = extract([
    report(0, 80, first),
    report(10, 140, first),
    report(20, 140, first),
    report(30, 140, changed),
    report(40, 140, changed),
    report(50, 140, changed),
    report(60, 230, changed),
  ]);
  expect(out).toHaveLength(1);
  expect(out[0].episode.status).not.toBe('censored');
});
it('R9: one boundary stand contributes to at most one adjacent crossing', () => {
  const crossings = lookupOf([
    { crossingId: 'upstream', approachId: 'a', entryS: 100, stopLineS: 150, exitS: 180 },
    { crossingId: 'downstream', approachId: 'b', entryS: 180, stopLineS: 230, exitS: 260 },
  ]);
  const out = extract(
    [
      report(0, 60),
      report(10, 177),
      report(20, 176),
      report(30, 178),
      report(40, 179),
      report(50, 183),
      report(60, 181),
      report(70, 182),
      report(80, 184),
      report(90, 280),
    ],
    crossings,
  );
  expect(out.filter((e) => e.episode.kind === 'crossing' && e.episode.stopped === true)).toHaveLength(1);
});
it('R10: a catalogue terminus loop is layover even outside its platform', () => {
  const traversal = { ...lookupOf().traversalsOnPath(0)[0], terminal: true };
  const out = extract(
    [report(0, 80), report(10, 140), report(20, 140), report(30, 140), report(40, 140), report(50, 220)],
    lookupOf([traversal]),
  );
  expect(out[0].classification).toBe('terminal-layover');
});

it('R11: a returning report cannot bypass the five-minute resume deadline', () => {
  const out = extract([report(0, 80), report(10, 140), report(20, 140), report(330, 140), report(340, 230)]);
  expect(out).toHaveLength(1);
  expect(out[0].episode).toMatchObject({ status: 'censored', evidenceThroughMs: START + 20000 });
});
