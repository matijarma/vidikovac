import type { CrossingTraversalLookup } from '../../shared/motion/episodes';
import type { DecodedFeed } from './feed-decode';
import type { TwinState } from './state';
import { TransitHistoryStore } from './transit-history-store';
import type { TransitObservationRuntime } from './transit-runtime-types';
import type { HistoryCoverage } from './history-batch';
import type { HistoryDelivery, HistoryDeliveryAck } from './history-delivery';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import { HOUR_MS } from '../../shared/motion/transit-history';
export type { TransitObservationRuntime } from './transit-runtime-types';
export { matchedTransitFrames } from './transit-frames';
export type { ResolvedEpisodeContext, EpisodeContextResolver } from './transit-frames';
import { matchedTransitFrames, type EpisodeContextResolver } from './transit-frames';

export interface ObservationServices {
  /** Hands one 15-minute delivery to the history object. */
  deliver?: (delivery: HistoryDelivery) => Promise<HistoryDeliveryAck>;
  background?: (promise: Promise<void>) => void;
  expected?: (fromMs: number, toMs: number, salt: string) => ExpectedBoardingOccurrence[];
  context?: (salt: string) => EpisodeContextResolver;
  failure?: () => void;
}

/** The runtime over an in-memory store (worker/twin/transit-history-store.ts):
 *  every tick extracts episodes from the matched frames, records coverage
 *  since the previous receipt, backfills a minute of expected boardings, and
 *  sends the deliveries a closed window left waiting. */
export function createTransitObservationRuntime(
  store: TransitHistoryStore,
  crossings: CrossingTraversalLookup,
  contextOf: EpisodeContextResolver,
  services: ObservationServices = {},
): TransitObservationRuntime {
  contextOf = services.context?.(store.rootSalt) ?? contextOf;
  let previousReceipt: number | null = store.lastReceipt();
  return {
    learning: null,
    checkpoint(state, feed, nowMs, saveState) {
      saveState();
      try {
        store.beginTick(nowMs);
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
        // Coverage is fresh within 60 s of a source clock and of the previous
        // receipt: two intervals even at the slowest ZET_POLL_INTERVAL_MS
        // (30 s), so it stays fixed and a day's coverage reads the same at any cadence.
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
        store.consumeFrame(frames, crossings, nowMs, coverage);
        // Paused while a backlog waits (TransitHistoryStore.expectationsPaused): the cursor stays put.
        if (services.expected && !store.expectationsPaused()) {
          const hour = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
          const from = store.expectedThrough() ?? hour - HOUR_MS;
          const to = Math.min(from + 60_000, hour + 2 * HOUR_MS);
          if (to > from) store.commitExpectedWindow(services.expected(from, to, store.rootSalt), to);
        }
        if (store.failures() > failures) services.failure?.();
        previousReceipt = nowMs;
        store.prune(nowMs);
        if (services.deliver) services.background?.(store.sendPending(services.deliver, nowMs));
      } catch {
        services.failure?.();
      }
    },
  };
}

/** One frame through a store, outside any runtime (tests and replays). */
export function checkpointMatchedTransit(
  store: TransitHistoryStore,
  state: TwinState,
  feed: DecodedFeed | null,
  receivedAtMs: number,
  crossings: CrossingTraversalLookup,
  contextOf: EpisodeContextResolver,
) {
  return store.consumeFrame(matchedTransitFrames(state, feed, receivedAtMs, contextOf, store.salt), crossings, receivedAtMs);
}
