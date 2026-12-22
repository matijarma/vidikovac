import { loadTransitRelease } from '../city/transit-release';
import { vehicleReleaseId } from './transit-identity';
import type { Env } from '../env';
import type { Engine } from './engine';
import { decodeCrossings } from '../../shared/motion/crossings';
import { OBSERVATION_TIMETABLE_VERSIONS, type ObservationTimetable } from '../../shared/motion/observation-timetable';
import {
  createProductionContext,
  expectedOpportunities,
  observationCrossings,
  type ObservationRelease,
} from './transit-context';
import { createTransitObservationRuntime } from './transit-runtime';
import { TransitHistoryStore, type ObservationSalts, type ObservationSnapshot, type TransitStoreOptions } from './transit-history-store';
import type { HistoryDelivery, HistoryDeliveryAck } from './history-delivery';

/** Collection starts only with the verified release and its bound source timetable. */
export async function loadObservationRelease(
  env: Env,
  engine: Engine,
): Promise<{ release: ObservationRelease; crossings: ReturnType<typeof decodeCrossings> } | null> {
  const get = async (path: string) => {
    const r = await env.ASSETS.fetch(new Request('https://assets.internal/data/' + path));
    if (!r.ok) throw new Error('observation asset unavailable');
    return r;
  };
  const verified = await loadTransitRelease(env);
  if (verified.mode !== 'release') return null;
  const manifest = verified.release;
  if (!vehicleReleaseId(verified, engine.index, engine.net)
    || !manifest.motion.crossingsSha256 || !manifest.motion.observationTimetableSha256) return null;
  const crossings = decodeCrossings(await (await get('zet-crossings.json')).json(), engine.net);
  let timetable: ObservationTimetable | null = null;
  try {
    timetable = await (await get('zet-observation-timetable.json')).json();
  } catch {
    /* Legacy omissions remain unknown. */
  }
  if (
    timetable &&
    (!OBSERVATION_TIMETABLE_VERSIONS.includes(timetable.version) ||
      timetable.feedVersion !== manifest.feedVersion ||
      timetable.sourceSha256 !== manifest.sourceZipSha256)
  )
    throw new Error('observation timetable source mismatch');
  return {
    crossings,
    release: {
      releaseId: manifest.releaseId,
      physicalVersion: 'platform-windows-25m-v1',
      continuityId: 'transit-episodes-v1',
      timetable,
    },
  };
}

export interface ObservationWiring {
  salts: ObservationSalts;
  /** The store as the last checkpoint left it, if any. */
  restored: ObservationSnapshot | null;
  nowMs: number;
  deliver: (delivery: HistoryDelivery) => Promise<HistoryDeliveryAck>;
  background: (promise: Promise<void>) => void;
  failure: () => void;
}

/** Wires episode extraction into the engine; the store it runs on, or null without a verified release. */
export async function wireProductionObservations(env: Env, engine: Engine, wiring: ObservationWiring): Promise<TransitHistoryStore | null> {
  if (!env.HISTORY_DO) return null;
  const loaded = await loadObservationRelease(env, engine);
  if (!loaded) return null;
  const { release, crossings } = loaded;
  const options: TransitStoreOptions = {
    learningVersion: 'restored',
    catalogueVersion: crossings.graphHash,
    releaseId: release.releaseId,
    learningEpoch: null,
  };
  const store = wiring.restored ? TransitHistoryStore.fromJSON(wiring.restored, wiring.salts) : new TransitHistoryStore(options, wiring.salts);
  // A release or catalogue change closes every open visit first (a no-op when unchanged).
  store.transitionEpoch(options, wiring.nowMs);
  engine.transitObservation = createTransitObservationRuntime(store, observationCrossings(crossings), () => null, {
    context: (salt) => createProductionContext(engine.net, engine.index, release, salt),
    expected: (from, to, salt) => expectedOpportunities(engine.index, release, salt, from, to),
    deliver: wiring.deliver,
    background: wiring.background,
    failure: wiring.failure,
  });
  return store;
}
