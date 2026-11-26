import type { Env } from '../env';
import type { CatalogueEntry, CatalogueManifest } from '../../shared/city/types';
import { decodeTransitRelease, TRANSIT_RELEASE_SOURCE_ID, type TransitRelease } from '../../shared/transit-release';
import { contentHash } from './normalize';
import type { SchedulePart } from './schedules';
import { REFERENCE_SOURCES, type ReferenceSource } from './sources';
/** The deployed manifest scripts/build-transit-release.mjs writes as app/public/data/transit-release.json. */
export const TRANSIT_RELEASE_URL = 'https://catalogue.internal/data/transit-release.json';
/** The note an unavailable ZET entry carries in the public manifest. */
export const TRANSIT_RELEASE_UNAVAILABLE = 'transit-release-unavailable';
/** `legacy`: no release deployed (404), CatalogueDO imports ZET as before.
 *  `release`: a decoded release owns the ZET entry.
 *  `invalid`: a release was deployed but cannot be read; ZET is unavailable,
 *  never silently served from an independently imported timetable. */
export type TransitReleaseState =
  | { mode: 'legacy' }
  | { mode: 'release'; release: TransitRelease }
  | { mode: 'invalid'; error: string };
const LEGACY: TransitReleaseState = { mode: 'legacy' };
/** Static assets are fixed for a deployment, and so for an isolate: a decoded
 *  answer (release, malformed or absent) is kept per ASSETS binding. A failed
 *  fetch is not, so a transient error never outlives the request it hit. */
const settled = new WeakMap<object, TransitReleaseState>();
export async function loadTransitRelease(env: Pick<Env, 'ASSETS'>): Promise<TransitReleaseState> {
  const assets = env.ASSETS as Fetcher | undefined;
  if (!assets) return LEGACY;
  const known = settled.get(assets);
  if (known) return known;
  let response: Response;
  try { response = await assets.fetch(new Request(TRANSIT_RELEASE_URL)); }
  catch { return { mode: 'invalid', error: 'transit-release-unreachable' }; }
  if (response.status === 404) {
    await response.body?.cancel();
    settled.set(assets, LEGACY);
    return LEGACY;
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { mode: 'invalid', error: 'transit-release-http-' + response.status };
  }
  let state: TransitReleaseState;
  try { state = { mode: 'release', release: decodeTransitRelease(await response.json()) }; }
  catch (error) { state = { mode: 'invalid', error: error instanceof Error && error.message.startsWith('transit-release-') ? error.message : 'transit-release-json' }; }
  settled.set(assets, state);
  return state;
}
/** The sources CatalogueDO refreshes. A deployed release, readable or not, owns ZET. */
export function refreshableSources(state: TransitReleaseState): readonly ReferenceSource[] {
  return state.mode === 'legacy' ? REFERENCE_SOURCES : REFERENCE_SOURCES.filter(s => s.id !== TRANSIT_RELEASE_SOURCE_ID);
}
/** Chunk hashes the deployed release references: never garbage, whatever the stored manifest says. */
export function releaseChunkHashes(state: TransitReleaseState): Set<string> {
  return new Set(state.mode === 'release' ? state.release.zet.chunks.map(c => c.hash) : []);
}
function unavailableEntry(previous: CatalogueEntry | undefined): CatalogueEntry {
  const source = REFERENCE_SOURCES.find(s => s.id === TRANSIT_RELEASE_SOURCE_ID)!;
  return { id: source.id, name: previous?.name ?? source.name, url: previous?.url ?? source.catalogue, licence: previous?.licence ?? source.licence,
    kind: 'schedules', status: 'down', count: 0, chunks: [], note: TRANSIT_RELEASE_UNAVAILABLE };
}
/** The stored (dynamically refreshed) manifest with the release over its ZET entry.
 *  Every other source, and the version the stored manifest carries, is untouched. */
export function overlayTransitRelease(manifest: CatalogueManifest, state: TransitReleaseState): CatalogueManifest {
  if (state.mode === 'legacy') return manifest;
  const index = manifest.sources.findIndex(s => s.id === TRANSIT_RELEASE_SOURCE_ID);
  const entry: CatalogueEntry = state.mode === 'release'
    ? { ...state.release.zet, chunks: state.release.zet.chunks.map(c => ({ ...c })), releaseId: state.release.releaseId }
    : unavailableEntry(index >= 0 ? manifest.sources[index] : undefined);
  const sources = [...manifest.sources];
  if (index < 0) sources.push(entry); else sources[index] = entry;
  return { ...manifest, sources };
}
/** A ZET departure shard under a release: its bytes must hash to the name the
 *  release gave it, and it must say it was cut for that release. Anything else
 *  (a stale R2 object, a shard from another build) is no shard at all. */
export async function releaseSchedulePart(state: TransitReleaseState, hash: string, body: string): Promise<SchedulePart | null> {
  if (state.mode !== 'release') return null;
  if (!state.release.zet.chunks.some(c => c.hash === hash && c.part !== undefined)) return null;
  if (await contentHash(body) !== hash) return null;
  let part: SchedulePart;
  try { part = JSON.parse(body) as SchedulePart; } catch { return null; }
  if (typeof part !== 'object' || part === null || part.schema !== 1 || part.operator !== 'zet' || part.releaseId !== state.release.releaseId) return null;
  if (!Array.isArray(part.days) || typeof part.stops !== 'object' || part.stops === null) return null;
  return part;
}
