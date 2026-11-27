import { emptyEpisodeCheckpoint, extractEpisodeStep, type CrossingTraversal, type CrossingTraversalLookup, type EpisodeContext, type EpisodeReport, type FinalEpisode } from '../../shared/motion/episodes';

export const START = Date.parse('2026-11-23T08:00:00Z');
export function lookupOf(traversals: readonly CrossingTraversal[] = [{ crossingId: 'crossing', approachId: 'west', entryS: 100, stopLineS: 160, exitS: 200 }]): CrossingTraversalLookup {
  return { traversalsOnPath: () => traversals,
    traversalAt: (_p, s) => traversals.find((t) => s >= t.entryS && s < t.exitS) ?? null,
    traversalsBetween: (_p, from, to) => traversals.filter((t) => t.exitS >= from && t.entryS <= to) };
}
export function context(overrides: Partial<EpisodeContext> = {}): EpisodeContext {
  return { runKey: 'run', mode: 'tram', routeId: '3', direction: 0, serviceDate: '2026-11-23', serviceSpellId: 'service',
    epoch: { releaseId: 'release', methodVersion: 'transit-episodes-v1', compatibilityKey: 'physical-v1', continuityId: 'continuous' },
    serviceMatched: true, revenue: true, depot: false, pathIdx: 0, platforms: [], ...overrides };
}
export function report(sec: number, alongM: number, ctx = context()): EpisodeReport {
  return { sourceAtMs: START + sec * 1000, receivedAtMs: START + sec * 1000, alongM, context: ctx };
}
export function extract(reports: readonly EpisodeReport[], lookup = lookupOf()): FinalEpisode[] {
  let checkpoint = emptyEpisodeCheckpoint();
  const out: FinalEpisode[] = [];
  for (const report of reports) {
    const step = extractEpisodeStep(checkpoint, report, lookup, 'stream');
    checkpoint = step.checkpoint;
    out.push(...step.finalized);
  }
  return out;
}
export function stopContext(overrides: Partial<EpisodeContext> = {}): EpisodeContext {
  return context({ platforms: [{ platformId: 'platform', stopOccurrence: 1, entryS: 100, exitS: 180, terminal: 'none', pickupAllowed: true }], ...overrides });
}
