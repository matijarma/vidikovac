import { createHash } from 'node:crypto';
import type { Env } from '../env';
import type { Engine } from './engine';
import { decodeCrossings } from '../../shared/motion/crossings';
import type { ObservationTimetable } from '../../shared/motion/observation-timetable';
import {
  createProductionContext,
  expectedOpportunities,
  observationCrossings,
  type ObservationRelease,
} from './transit-context';
import { createTransitObservationRuntime } from './transit-runtime';
import { historyStub } from '../do/history-do';
import { recordMetric } from '../metrics';

/** B may replace just this resolver with its verified vehicleReleaseId.
 * During integration this checks the pinned manifest against BOTH loaded
 * motion assets, and rejects a timetable built from another source archive. */
export async function loadObservationRelease(
  env: Env,
  engine: Engine,
): Promise<{ release: ObservationRelease; crossings: ReturnType<typeof decodeCrossings> } | null> {
  const get = async (path: string) => {
    const r = await env.ASSETS.fetch(new Request('https://assets.internal/data/' + path));
    if (!r.ok) throw new Error('observation asset unavailable');
    return r;
  };
  let manifest: {
    releaseId: string;
    feedVersion: string;
    graphHash: string;
    sourceZipSha256: string;
    motion: { networkSha256: string; tripsSha256: string };
  };
  try {
    manifest = await (await get('transit-release.json')).json();
  } catch {
    return null;
  }
  if (
    !manifest.releaseId ||
    manifest.feedVersion !== engine.net.feedVersion ||
    manifest.feedVersion !== engine.index.feedVersion ||
    manifest.graphHash !== engine.net.graphHash
  )
    return null;
  for (const [path, expected] of [
    ['zet-network.json', manifest.motion.networkSha256],
    ['zet-trips.json', manifest.motion.tripsSha256],
  ]) {
    const bytes = new Uint8Array(await (await get(path)).arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== expected)
      throw new Error('observation release identity mismatch');
  }
  const crossings = decodeCrossings(await (await get('zet-crossings.json')).json(), engine.net);
  let timetable: ObservationTimetable | null = null;
  try {
    timetable = await (await get('zet-observation-timetable.json')).json();
  } catch {
    /* Legacy omissions remain unknown. */
  }
  if (
    timetable &&
    (timetable.version !== 1 ||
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
export async function wireProductionObservations(ctx: DurableObjectState, env: Env, engine: Engine): Promise<void> {
  if (!env.HISTORY_DO) return;
  const loaded = await loadObservationRelease(env, engine);
  if (!loaded) return;
  const { release, crossings } = loaded;
  engine.transitObservation = createTransitObservationRuntime(
    ctx.storage,
    {
      learningVersion: 'restored',
      catalogueVersion: crossings.graphHash,
      releaseId: release.releaseId,
      learningEpoch: null,
    },
    observationCrossings(crossings),
    () => null,
    {
      deploymentId: env.CF_VERSION_METADATA?.id,
      context: (salt) => createProductionContext(engine.net, engine.index, release, salt),
      expected: (from, to, salt) => expectedOpportunities(engine.index, release, salt, from, to),
      send: async (batch) => {
        try {
          return await historyStub(env, batch.month).ingest(batch);
        } catch (error) {
          recordMetric(env, 'twin_measurement', 'history', 'failed');
          throw error;
        }
      },
      background: (promise) => ctx.waitUntil(promise),
      failure: () => recordMetric(env, 'twin_measurement', 'episodes', 'failed'),
    },
  );
}
