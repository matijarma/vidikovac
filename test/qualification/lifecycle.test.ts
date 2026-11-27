import { describe, expect, it } from 'vitest';
import { adaptCarry, createCandidates, TickPlanner, type CandidateFrame, type CandidateRelease, type PlannerCarry } from '../../scripts/qualification/candidates';
import { createEngine } from '../../worker/twin/engine';
import type { LearnedAggregates } from '../../shared/motion/learn';
import { CROSSINGS_VERSION, decodeCrossings } from '../../shared/motion/crossings';
import { corridorSpec, syntheticNetwork } from '../motion/synthetic-network';
import { simulate } from '../motion/simulator';
import { corridorIndex, frameAsFeed } from '../twin/engine-fixture';
import protocol from '../../scripts/qualification/protocol.json';

const net = syntheticNetwork(corridorSpec());
const START = 1_800_000_000;
const sim = simulate(net, ['1_0', '2_0'], { trams: 4, headwaySec: 90, cruiseMs: 10, dwellSec: 20, noiseM: 0, refreshP: 1,
  latencyMinSec: 2, latencyMaxSec: 4, tickSec: 10, durationSec: 1200, seed: 11, startSec: START });
const index = corridorIndex(net, sim.trams.map(t => ({ tripId: t.tripId, pathId: t.pathId })));
const frames: CandidateFrame[] = sim.frames.map(f => ({ day: '2027-01-15', releaseId: 'fixture', receivedAtMs: (f.headerSec + 5) * 1000,
  feed: frameAsFeed(f, sim), observations: [] }));
const empty = (receivedAtMs: number): CandidateFrame => ({ day: '2027-01-16', releaseId: 'fixture', receivedAtMs,
  feed: { headerTs: Math.floor(receivedAtMs / 1000) - 5, vehicles: [], tripUpdates: [] }, observations: [] });
/** Every learned sample in the legacy tables: histogram counts plus node passes. */
function samples(learned: LearnedAggregates): number {
  let n = 0;
  for (const table of [learned.edges, learned.stops, learned.nodes]) for (const h of Object.values(table)) for (const c of h) n += c;
  for (const c of Object.values(learned.nodePasses)) n += c;
  return n;
}
const lessons = (deferred: PlannerCarry['deferred']) => deferred.reduce((n, d) => n + (d.lessons
  ? d.lessons.edges.length + d.lessons.dwells.length + d.lessons.waits.length + d.lessons.passes.length : 0), 0);
function release(): CandidateRelease {
  const crossings = decodeCrossings({ version: CROSSINGS_VERSION, feedVersion: net.feedVersion, graphHash: net.graphHash, sources: [], rules: {},
    duplicateEdges: [], crossings: [], lineage: null }, net);
  return { net, index, expect: null, crossings, physicalKey: 'physical',
    timetable: { version: 1, feedVersion: index.feedVersion, sourceSha256: 'fixture', services: {}, trips: {} },
    manifest: { releaseId: 'fixture', feedVersion: index.feedVersion }, pin: { releaseId: 'fixture' } } as unknown as CandidateRelease;
}

describe('C-2: one learned-state lifecycle for every learning comparator', () => {
  it('carries the restored legacy tables across a day boundary as of the next day\'s first receipt', () => {
    // Split where half of the day's lessons have been received.
    const probe = new TickPlanner('probe', 'probe', createEngine(net, index), null, null);
    const taught = frames.map(frame => { probe.onFrame(frame); const a = probe.audit; return a.edges + a.dwells + a.waits + a.passes; });
    const split = frames[taught.findIndex(n => n >= taught.at(-1)! / 2)].receivedAtMs;
    const engine = createEngine(net, index);
    const day1 = new TickPlanner('restored-planner', 'restored', engine, null, null, { legacyLearning: true, carryBeforeMs: split });
    for (const frame of frames) day1.onFrame(frame);
    const live = samples(engine.learned);
    const carry = day1.finish(() => {})!;
    expect(day1.audit.dwells).toBeGreaterThan(0);
    expect(day1.audit.edges).toBeGreaterThan(0);
    // The snapshot holds only what was received before the next day began;
    // everything later waits in receipt order.
    const snapshot = samples(carry.legacy!.learned);
    expect(snapshot).toBeGreaterThan(0);
    expect(snapshot).toBeLessThan(live);
    expect(snapshot + lessons(carry.deferred)).toBe(live);
    expect(carry.deferred.every(d => d.receipt >= split)).toBe(true);
    expect(carry.deferred.map(d => d.receipt)).toEqual([...carry.deferred.map(d => d.receipt)].sort((a, b) => a - b));
    expect(Object.keys(carry.legacy!.dwellRecent).length).toBeGreaterThan(0);
    // The snapshot is a copy: the old day's engine cannot reach the next day.
    expect(carry.legacy!.learned).not.toBe(engine.learned);

    const nextEngine = createEngine(net, index, carry.legacy!.learned, { dwellRecent: carry.legacy!.dwellRecent });
    const day2 = new TickPlanner('restored-planner', 'restored', nextEngine, null, null, { legacyLearning: true, deferred: carry.deferred });
    expect(samples(nextEngine.learned)).toBe(snapshot);
    const middle = carry.deferred[Math.floor(carry.deferred.length / 2)].receipt;
    day2.onFrame(empty(middle));
    const due = lessons(carry.deferred.filter(d => d.receipt < middle));
    expect(samples(nextEngine.learned)).toBe(snapshot + due);
    day2.onFrame(empty(carry.deferred.at(-1)!.receipt + 1));
    expect(samples(nextEngine.learned)).toBe(live);
  });

  it('hands every learning comparator its own carried state through createCandidates; defaults-only never learns', () => {
    const firstReceiptMs = frames[0].receivedAtMs, episodeEpochMs = firstReceiptMs - 180_000;
    const day1 = createCandidates(release(), [], { firstReceiptMs, carryBeforeMs: Infinity, priors: new Map(), episodeEpochMs, score: false });
    expect(day1.candidates.map(c => c.id)).toEqual(protocol.candidates.map(c => c.id).sort((a, b) =>
      day1.candidates.findIndex(c => c.id === a) - day1.candidates.findIndex(c => c.id === b)));
    expect(day1.learning.map(p => p.id)).toEqual(['restored-planner', ...protocol.candidates.filter(c => !c.fixedBaseline && !c.reportedOnly).map(c => c.id)]);
    for (const frame of frames) for (const planner of [...day1.learning, day1.defaultsOnly]) planner.onFrame(frame);
    expect(day1.defaultsOnly.audit.edges + day1.defaultsOnly.audit.dwells).toBe(0);
    expect(day1.defaultsOnly.finish(() => {})).toBeNull();
    const priors = new Map(day1.learning.map(p => [p.id, p.finish(() => {})!]));
    const learnedBy = new Map([...priors].map(([id, carry]) => [id, samples(carry.legacy!.learned)]));
    for (const [id, n] of learnedBy) expect(n, id).toBeGreaterThan(0);
    // Every corrected planner and the restored comparator learn the same
    // legacy evidence from the same frames.
    expect(new Set(learnedBy.values()).size).toBe(1);

    const day2 = createCandidates(release(), [], { firstReceiptMs: frames.at(-1)!.receivedAtMs + 3_600_000, carryBeforeMs: Infinity,
      priors, episodeEpochMs, score: false });
    for (const planner of day2.learning) {
      const carried = planner.finish(() => {})!;
      expect(samples(carried.legacy!.learned), planner.id).toBe(learnedBy.get(planner.id));
      if (planner.id !== 'restored-planner') expect(carried.episodes?.learning.epoch.activatedAtMs).toBe(episodeEpochMs);
      else expect(carried.episodes).toBeNull();
    }
  });

  it('drops edge-keyed and episode state only when the graph or catalogue changes', () => {
    const carry: PlannerCarry = { legacy: { learned: { edges: { '1|8|0': [1] }, stops: { 's|8|0': [1] }, nodes: {}, nodePasses: {} }, dwellRecent: { s: [[1, 20]] } },
      episodes: null, deferred: [{ receipt: 1, lessons: { edges: [{ edge: 1, atSec: 1, seconds: 3 }], dwells: [], waits: [], passes: [] } as never }] };
    expect(adaptCarry(carry, { graph: false, physical: false })).toBe(carry);
    const moved = adaptCarry(carry, { graph: true, physical: true });
    expect(moved.legacy!.learned.edges).toEqual({});
    expect(moved.legacy!.learned.stops).toEqual(carry.legacy!.learned.stops);
    expect(moved.legacy!.dwellRecent).toEqual(carry.legacy!.dwellRecent);
    expect(moved.deferred[0].lessons!.edges).toEqual([]);
  });
});
