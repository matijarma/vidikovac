import { describe, expect, it } from 'vitest';
import { experimentOf, TickPlanner, type CandidateFrame } from '../../scripts/qualification/candidates';
import { EpisodeReplay, ReplayLearning } from '../../scripts/qualification/episode-adapter';
import { learnedEpisodeDwell } from '../../shared/motion/episode-learning';
import { recordPassage, type Passage } from '../../scripts/qualification/arrivals';
import { createEngine } from '../../worker/twin/engine';
import { toPlane } from '../../shared/motion/geo';
import { corridorSpec, lonLatOf, syntheticNetwork } from '../motion/synthetic-network';
import { corridorIndex } from '../twin/engine-fixture';
import { extract, lookupOf, report, START, stopContext } from '../motion/episode-fixture';

describe('D2R qualification adapters', () => {
  it('maps the four frozen configurations onto the actual planner switch', () => {
    expect([experimentOf(.5, false), experimentOf(.75, false), experimentOf(.5, true), experimentOf(.75, true)])
      .toEqual(['q50-history', 'q75-history', 'q50-recent', 'q75-recent']);
    expect(() => experimentOf(.6, true)).toThrow('invalid-dwell-quantile');
  });
  it('keeps candidate learning isolated across a date boundary; current-day history cannot qualify', () => {
    const finals = extract([report(0, 80, stopContext()), report(10, 140, stopContext()), report(20, 220, stopContext())], lookupOf([]));
    const a = new ReplayLearning('catalogue', START - 1000);
    for (let i = 0; i < 30; i++) a.teach(finals[0]);
    const now = START + 86_400_000;
    const b = new ReplayLearning('catalogue', now, a);
    const cells = Object.values(b.learning.cells);
    expect(cells).toHaveLength(1);
    expect(learnedEpisodeDwell(Object.values(a.learning.cells)[0], START + 21_000, 'q50-history')).toBeNull();
    expect(learnedEpisodeDwell(cells[0], now, 'q50-history')).toBe(10);
    expect(cells[0]).not.toBe(Object.values(a.learning.cells)[0]);
    expect(cells[0].recent).toEqual([]);
  });
  it('feeds different learned quantiles into the production runTick plan', () => {
    const net = syntheticNetwork(corridorSpec()), index = corridorIndex(net, [{ tripId: 'trip', pathId: '1_0' }]);
    const lookup = lookupOf([]);
    const launch = START + 86_400_000;
    const ctx = stopContext({ routeId: '1', platforms: [{ platformId: 'T300', stopOccurrence: 1,
      entryS: 100, exitS: 180, terminal: 'none', pickupAllowed: true }] });
    const lesson = (seconds: number) => extract([
      report(0, 80, ctx), report(10, 140, ctx), report(seconds, 220, ctx),
    ], lookup)[0];
    const make = (q: .5 | .75) => {
      const learning = new ReplayLearning(net.graphHash, START - 1000);
      for (let i = 0; i < 30; i++) learning.teach(lesson(i < 20 ? 20 : 70));
      const experiment = experimentOf(q, false);
      const engine = createEngine(net, index, undefined, { episodePlanning: {
        experiment, learning: learning.learning, crossings: lookup,
        scopeOf: () => ({ mode: 'tram', direction: 0, routeId: '1', compatibilityKey: () => 'physical-v1' }),
      } });
      return new TickPlanner(experiment, experiment, engine, null, new EpisodeReplay(() => null, lookup), { learner: learning });
    };
    const models = [make(.5), make(.75)];
    let result: unknown[] = [];
    for (const [i, arc] of [100, 170, 240].entries()) {
      const coords = lonLatOf({ x: arc, y: 0 });
      const lon = Math.round(coords.lon * 1e5) / 1e5, lat = Math.round(coords.lat * 1e5) / 1e5;
      const now = launch + i * 10_000;
      const raw = { tripId: 'trip', vehicleId: 'tram', routeId: '1', lon, lat, atSec: now / 1000, startDate: '20261124' };
      const frame: CandidateFrame = { releaseId: 'fixture', day: '2026-11-24', receivedAtMs: now,
        feed: { vehicles: [raw], headerTs: now / 1000, tripUpdates: [] },
        observations: [{ raw, point: toPlane(lon, lat), previous: null, pathIdx: 0, arc,
          movement: 'moving', speedMps: 7, alongSpeedMps: 7, block: 'test', direction: 0 }] };
      result = models.map(m => m.onFrame(frame).traces.get('tram')?.knots);
    }
    expect(result.every(Boolean)).toBe(true);
    expect(result[0]).not.toEqual(result[1]);
  });
  it('uses D2R stop occurrence and uncertainty, and refuses competing passages for one occurrence', () => {
    const final = extract([report(0, 80, stopContext()), report(10, 140, stopContext()), report(20, 220, stopContext())], lookupOf([]))[0];
    const passages = new Map<string, Passage>();
    recordPassage({ ...final, expectedKey: 'ordinal' }, passages);
    expect(passages.get('ordinal')).toEqual({ lowerMs: START, upperMs: START + 10_000 });
    expect(final.episode.kind).toBe('stop');
    if (final.episode.kind !== 'stop') throw new Error('no test visit');
    recordPassage({ ...final, expectedKey: 'ordinal', episode: { ...final.episode,
      arrival: { lowerMs: START + 1000, upperMs: START + 10_000 } } }, passages);
    expect(passages.get('ordinal')?.ambiguous).toBe(true);
  });
});
