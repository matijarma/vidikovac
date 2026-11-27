// Integration seam for TwinDO.advance after matching and before saveState.
// Upstream release/permission metadata is mandatory: old derived artifacts
// omitted pickup/revenue, and their absence must remain unknown.
import { createHash } from 'node:crypto';
import type { CrossingTraversalLookup, EpisodeContext, EpisodeReport } from '../../shared/motion/episodes';
import { gtfsServiceDate } from '../../shared/motion/episodes';
import type { Track } from '../../shared/motion/track';
import { trimEpisodeLearning, type EpisodeLearning } from '../../shared/motion/episode-learning';
import type { DecodedFeed, RawFix } from './feed-decode';
import type { TwinState } from './state';
import { TransitHistoryStore, transitStreamKey, type TransitFrame, type TransitStoreOptions } from './transit-history-store';
import type { TransitObservationRuntime } from './transit-runtime-types';
export type { TransitObservationRuntime } from './transit-runtime-types';

export type ResolvedEpisodeContext = Omit<EpisodeContext, 'runKey' | 'pathIdx' | 'serviceDate'>;
export type EpisodeContextResolver = (raw: RawFix, track: Track, pathIdx: number) => ResolvedEpisodeContext | null;
/** Wire once after profile-3 schema adoption and the pinned catalogue load. */
export function createTransitObservationRuntime(storage: DurableObjectStorage, options: TransitStoreOptions,
  crossings: CrossingTraversalLookup, contextOf: EpisodeContextResolver): TransitObservationRuntime {
  const store = new TransitHistoryStore(storage, options);
  const learning = store.readLearning();
  let lastPruneDay = -1;
  return { learning, checkpoint(state, feed, nowMs, saveState) {
    checkpointMatchedTransit(store, state, feed, nowMs, crossings, contextOf, saveState, (updated) => {
      if (learning) { Object.assign(learning.cells, updated.cells); trimEpisodeLearning(learning, nowMs); }
    });
    const day = Math.floor(nowMs / 86_400_000);
    if (day !== lastPruneDay) { store.prune(nowMs); lastPruneDay = day; }
  } };
}

export function matchedTransitFrames(state: TwinState, feed: DecodedFeed | null, receivedAtMs: number,
  contextOf: EpisodeContextResolver): TransitFrame[] {
  const byStream = new Map<string, EpisodeReport[]>();
  for (const raw of feed?.vehicles ?? []) {
    // Matching's header fallback is useful for display, never for evidence.
    if (raw.atSec === null || !Number.isSafeInteger(raw.atSec * 1000)) continue;
    const track = state.tracks[raw.vehicleId];
    if (!track || track.tripId !== (raw.tripId ?? null)) continue;
    const fix = track.fixes.find((f) => f.atSec === raw.atSec);
    if (!fix?.arc || !fix.arc.key.startsWith('p') || fix.lon !== raw.lon || fix.lat !== raw.lat) continue;
    const pathIdx = Number(fix.arc.key.slice(1));
    const resolved = contextOf(raw, track, pathIdx);
    if (!resolved) continue;
    const key = transitStreamKey(raw.vehicleId);
    const reports = byStream.get(key) ?? [];
    reports.push({ sourceAtMs: raw.atSec * 1000, receivedAtMs, alongM: fix.arc.s,
      context: { ...resolved, pathIdx, serviceDate: gtfsServiceDate(raw.startDate),
        runKey: createHash('sha256').update(JSON.stringify([raw.tripId ?? null, raw.startDate ?? null, pathIdx])).digest('hex') } });
    byStream.set(key, reports);
  }
  return [...byStream].map(([streamKey, reports]) => ({ streamKey, reports }));
}

/** On an outage call with feed=null: the same path censors pending evidence.
 * Loading the store afresh is supported; no in-memory checkpoint is needed. */
export function checkpointMatchedTransit(store: TransitHistoryStore, state: TwinState, feed: DecodedFeed | null,
  receivedAtMs: number, crossings: CrossingTraversalLookup, contextOf: EpisodeContextResolver, saveState: () => void,
  committedLearning?: (learning: EpisodeLearning) => void) {
  return store.consumeFrame(matchedTransitFrames(state, feed, receivedAtMs, contextOf), crossings, receivedAtMs, saveState, committedLearning);
}
