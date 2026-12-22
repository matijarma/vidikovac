// One real ride through the real engine, for the statistics page's "Od signala do karte": recorded ZET frames go
// through the same runTick as in production, and after every frame each tram's report, place on the track, plan and
// neighbours are written down. scripts/build-ride.mjs picks the ride and writes app/public/data/ride.json.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { recordEvidence } from '../shared/motion/learn';
import { decodeNetwork } from '../shared/motion/network';
import { decodeTripIndex } from '../shared/motion/trips';
import { createEngine, type Engine } from '../worker/twin/engine';
import { emptyState } from '../worker/twin/state';
import { runTick } from '../worker/twin/tick';
import { joinsFor, loadFrameFiles, orderFrames } from './replay-core';

/** One frame of one tram. */
export interface RideStep {
  /** The frame's own time, epoch seconds; the tram's last report in it: time, lon, lat. */
  at: number; fix: [number, number, number];
  /** Path, metres along it, metres between the report and the track. */
  path: number; s: number; off: number;
  /** [seconds after `at`, metres along the path]. */
  plan: [number, number][];
  next: string | null; leader: string | null; trip: string | null;
}
export function loadEngine(dir: string): Engine {
  const read = (name: string): unknown => JSON.parse(gunzipSync(readFileSync(`${dir}/${name}.gz`)).toString('utf8'));
  return createEngine(decodeNetwork(read('zet-network.json')), decodeTripIndex(read('zet-trips.json')));
}
/** Every tram's steps, by vehicle, over a directory of frames. */
export async function ridesOf(dir: string, engine: Engine): Promise<Map<string, { route: string; steps: RideStep[] }>> {
  const rides = new Map<string, { route: string; steps: RideStep[] }>();
  let state = emptyState();
  for (const feed of orderFrames(await loadFrameFiles(dir)).ordered) {
    if (feed.headerTs === null) continue;
    const at = feed.headerTs, nowMs = (at + 2) * 1000, trips = new Set<string>();
    for (const t of Object.values(state.tracks)) if (t.tripId !== null) trips.add(t.tripId);
    for (const v of feed.vehicles) if (v.tripId) trips.add(v.tripId);
    const result = runTick({ state, feed, nowMs, joins: joinsFor(engine.index, trips, engine.patternPathIds), routes: {}, engine, validUntilMs: nowMs + 10_000 });
    state = result.state;
    recordEvidence(engine.learned, result.learned);
    for (const [id, t] of Object.entries(state.tracks)) {
      const fix = t.fixes.at(-1);
      if (t.kind !== 'tram' || !fix || !t.match || t.match.pathIdx === null || t.plan?.on !== 'path') continue;
      let ride = rides.get(id);
      if (!ride) rides.set(id, ride = { route: t.routeId, steps: [] });
      ride.steps.push({ at, fix: [fix.atSec, fix.lon, fix.lat], path: t.match.pathIdx, s: Math.round(t.match.s * 10) / 10, off: Math.round(t.match.residual * 10) / 10,
        plan: t.plan.knots.map(([k, m]) => [Math.round(k * 10) / 10, Math.round(m * 10) / 10]), next: t.next?.stopId ?? null, leader: t.order?.leader ?? null, trip: t.tripId });
    }
  }
  return rides;
}
