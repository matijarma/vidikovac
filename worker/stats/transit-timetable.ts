/** Stats' only access to deployed timetable artefacts. The legacy static
 * catalogue has no pinned release identity. Collection takes an explicitly
 * verified original release and never substitutes the mutable city manifest. */
import { CROSSINGS_PATH, type CrossingsWire } from '../../shared/motion/crossings';
import { BUS_ROUTE_TYPE, TRAM_ROUTE_TYPE } from '../../shared/motion/expect';
import type { TripIndexWire } from '../../shared/motion/trips';
import type { Env } from '../env';
import { loadTransitRelease } from '../city/transit-release';

export interface PublicNetworkWire {
  version: number;
  feedVersion: string;
  graphHash: string;
  origin: [number, number];
  scale: number;
  routes: { id: string[]; short: string[]; type: number[] };
  stops: { id: string[]; name: string[]; p: [number, number][] };
}

export const timetableMode = (type: number) => type === TRAM_ROUTE_TYPE ? 'tram' as const : type === BUS_ROUTE_TYPE ? 'bus' as const : null;
const ASSET_ORIGIN = 'https://catalogue.internal';
const MAX_ARTEFACT_BYTES = 5_000_000;
const MAX_SHARD_ROWS = 8_000;

async function asset<T>(env: Pick<Env, 'ASSETS'>, path: string): Promise<T> {
  const r = await env.ASSETS.fetch(new Request(ASSET_ORIGIN + path));
  if (!r.ok || Number(r.headers.get('content-length')) > MAX_ARTEFACT_BYTES) {
    await r.body?.cancel();
    throw new Error('transit-timetable-asset-unavailable');
  }
  const data = await r.arrayBuffer();
  if (data.byteLength > MAX_ARTEFACT_BYTES) throw new Error('transit-timetable-asset-too-large');
  return JSON.parse(new TextDecoder().decode(data)) as T;
}

export async function loadTimetableCatalogue(env: Pick<Env, 'ASSETS'>) {
  const [network, trips, crossings] = await Promise.all([
    asset<PublicNetworkWire>(env, '/data/zet-network.json'),
    asset<TripIndexWire>(env, '/data/zet-trips.json'),
    asset<CrossingsWire>(env, CROSSINGS_PATH),
  ]);
  const release = await loadTransitRelease(env);
  if (release.mode === 'invalid') throw new Error(release.error);
  return { network, trips, crossings, releaseId: release.mode === 'release' ? release.release.releaseId : null };
}

export async function transitDigest(data: BufferSource) {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
