import type { CrossingTraversalLookup } from '../../shared/motion/episodes';
import type { EpisodeLearning } from '../../shared/motion/episode-learning';
import type { DecodedFeed } from './feed-decode';
import type { TwinState } from './state';
import { TransitHistoryStore, type TransitStoreOptions } from './transit-history-store';
import type { TransitObservationRuntime } from './transit-runtime-types';
import type { HistoryBatch, HistoryCoverage } from './history-batch';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import { HOUR_MS } from '../../shared/motion/transit-history';
export type { TransitObservationRuntime } from './transit-runtime-types';
export { matchedTransitFrames } from './transit-frames';
export type { ResolvedEpisodeContext, EpisodeContextResolver } from './transit-frames';
import { matchedTransitFrames, type EpisodeContextResolver } from './transit-frames';
export interface ObservationServices {
  deploymentId?: string;
  send?: (batch: HistoryBatch) => Promise<unknown>;
  background?: (promise: Promise<void>) => void;
  expected?: (fromMs: number, toMs: number, salt: string) => ExpectedBoardingOccurrence[];
  context?: (salt: string) => EpisodeContextResolver;
  failure?: () => void;
}
export function createTransitObservationRuntime(
  storage: DurableObjectStorage,
  options: TransitStoreOptions,
  crossings: CrossingTraversalLookup,
  contextOf: EpisodeContextResolver,
  services: ObservationServices = {},
): TransitObservationRuntime {
  const prior = storage.sql
    .exec<{ value: string }>("SELECT value FROM transit_observation_meta WHERE key='configuration'")
    .toArray()[0]?.value;
  const resolved = { ...options, releaseId: options.releaseId ?? null };
  let store =
    prior && prior !== JSON.stringify(resolved)
      ? new TransitHistoryStore(storage, JSON.parse(prior) as TransitStoreOptions).transitionEpoch(resolved)
      : new TransitHistoryStore(storage, resolved);
  if (services.deploymentId !== undefined) store = new TransitHistoryStore(storage, resolved, services.deploymentId);
  const learning = store.readLearning();
  contextOf = services.context?.(store.rootSalt) ?? contextOf;
  let previousReceipt: number | null = store.lastReceipt();
  return {
    learning,
    checkpoint(state, feed, nowMs, saveState) {
      saveState();
      try {
        const frames = matchedTransitFrames(
          state,
          feed,
          nowMs,
          contextOf,
          store.salt,
          services.failure,
          (id) => store.streamKey(id),
          store.rootSalt,
        );
        const rawEligible = (feed?.vehicles ?? []).filter((r) => state.tracks[r.vehicleId]?.kind === 'tram');
        const joined = rawEligible.length > 0 && frames.length === new Set(rawEligible.map((r) => r.vehicleId)).size;
        const sources = frames
          .flatMap((f) => f.reports.map((r) => r.sourceAtMs))
          .filter((at) => at <= nowMs && nowMs - at <= 60_000);
        const fresh = feed !== null && sources.length > 0;
        const coverage: HistoryCoverage[] = [];
        const routes = new Set(
          rawEligible.map((r) => r.routeId ?? state.tracks[r.vehicleId]?.routeId).filter((r): r is string => !!r),
        );
        const routeEvidence = [...routes].map((routeId) => {
          const raw = rawEligible.filter((r) => (r.routeId ?? state.tracks[r.vehicleId]?.routeId) === routeId);
          const resolved = frames.filter((f) => f.reports.some((r) => r.context.routeId === routeId));
          const clocks = resolved
            .flatMap((f) => f.reports.map((r) => r.sourceAtMs))
            .filter((t) => t <= nowMs && nowMs - t <= 60_000);
          return {
            routeId,
            joined: resolved.length === new Set(raw.map((r) => r.vehicleId)).size,
            fresh: clocks.length > 0,
            sourceThroughMs: clocks.length ? Math.max(...clocks) : null,
          };
        });
        if (previousReceipt !== null && nowMs > previousReceipt) {
          let from = Math.max(previousReceipt, nowMs - HOUR_MS);
          while (from < nowMs) {
            const to = Math.min(nowMs, (Math.floor(from / HOUR_MS) + 1) * HOUR_MS);
            coverage.push({
              fromMs: from,
              toMs: to,
              fresh: fresh && nowMs - previousReceipt <= 60_000,
              joined,
              sourceThroughMs: sources.length ? Math.max(...sources) : null,
            });
            for (const route of routeEvidence)
              coverage.push({
                ...route,
                fromMs: from,
                toMs: to,
                fresh: route.fresh && nowMs - previousReceipt <= 60_000,
              });
            from = to;
          }
        }
        const failures = store.failures();
        store.consumeFrame(frames, crossings, nowMs, undefined, undefined, coverage);
        if (services.expected && store.outbox.pendingBatches() < 16) {
          const hour = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
          const from = store.expectedThrough() ?? hour - HOUR_MS;
          const to = Math.min(from + 60_000, hour + 2 * HOUR_MS);
          if (to > from) store.commitExpectedWindow(services.expected(from, to, store.rootSalt), to);
        }
        if (store.failures() > failures) services.failure?.();
        (learning as (EpisodeLearning & { invalidate?: () => void }) | null)?.invalidate?.();
        previousReceipt = nowMs;
        store.prune(nowMs);
        if (services.send) {
          const work = store.outbox.flush(services.send, nowMs);
          services.background?.(work);
        }
      } catch {
        services.failure?.();
      }
    },
  };
}
export function checkpointMatchedTransit(
  store: TransitHistoryStore,
  state: TwinState,
  feed: DecodedFeed | null,
  receivedAtMs: number,
  crossings: CrossingTraversalLookup,
  contextOf: EpisodeContextResolver,
  saveState: () => void,
  committedLearning?: (learning: EpisodeLearning) => void,
) {
  return store.consumeFrame(
    matchedTransitFrames(state, feed, receivedAtMs, contextOf, store.salt),
    crossings,
    receivedAtMs,
    saveState,
    committedLearning,
  );
}
