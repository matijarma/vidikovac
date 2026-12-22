import { OBSERVATION_TIMETABLE_VERSIONS } from '../../shared/motion/observation-timetable';
import type { Env } from '../env';
import type { CatalogueEntry, CatalogueManifest } from '../../shared/city/types';
import { decodeRetainedReleases, decodeTransitRelease, TRANSIT_RELEASE_MAX_DEPARTURE_DAYS, TRANSIT_RELEASE_SOURCE_ID, type TransitRelease } from '../../shared/transit-release';
import { contentHash } from './normalize';
import { scheduleInstant, type SchedulePart } from './schedules';
import { REFERENCE_SOURCES, type ReferenceSource } from './sources';
/** The deployed manifest scripts/build-transit-release.mjs writes as app/public/data/transit-release.json. */
export const TRANSIT_RELEASE_URL = 'https://catalogue.internal/data/transit-release.json';
/** The deployed motion artefacts a release names by their SHA-256 (TransitRelease.motion). */
export const TRANSIT_RELEASE_MOTION = [
  { name: 'network', url: 'https://catalogue.internal/data/zet-network.json', sha: 'networkSha256', graph: true },
  { name: 'trips', url: 'https://catalogue.internal/data/zet-trips.json', sha: 'tripsSha256', graph: false },
  { name: 'crossings', url: 'https://catalogue.internal/data/zet-crossings.json', sha: 'crossingsSha256', graph: true },
  { name: 'observation-timetable', url: 'https://catalogue.internal/data/zet-observation-timetable.json', sha: 'observationTimetableSha256', graph: false },
  { name: 'expect', url: 'https://catalogue.internal/data/zet-expect.json', sha: 'expectSha256', graph: false },
] as const;
/** The publisher's registry of releases whose chunks are never garbage (private, MAPS). */
export const RETAINED_RELEASES_KEY = 'transit/releases/retained.json';
const RETAINED_RELEASES_MAX_BYTES = 4_000_000;
/** The note an unavailable ZET entry carries in the public manifest. */
export const TRANSIT_RELEASE_UNAVAILABLE = 'transit-release-unavailable';
/** The notes of a readable release whose departure window is over, or not yet open. */
export const TRANSIT_RELEASE_EXPIRED = 'transit-release-expired';
export const TRANSIT_RELEASE_NOT_YET_VALID = 'transit-release-not-yet-valid';
/** `legacy`: no release deployed (404). The stored catalogue's ZET entry is
 *  served exactly as CatalogueDO last wrote it: release 0, the timetable that
 *  was live before the first coherent release, and the state a revert of that
 *  release returns to. CatalogueDO no longer refreshes it (refreshableSources).
 *  `release`: a decoded release, its motion artefacts verified, owns the ZET entry.
 *  `invalid`: a release is deployed but unreadable, or not the one the deployed
 *  motion artefacts were built with; ZET is unavailable, never silently served
 *  from another timetable. */
export type TransitReleaseState =
  | { mode: 'legacy' }
  | { mode: 'release'; release: TransitRelease }
  /** `transient`: this answer could not be read just now (a failed fetch of the
   *  deployment's own assets) and is not remembered; without it, the deployed
   *  bytes themselves are wrong. */
  | { mode: 'invalid'; error: string; transient?: true };
const LEGACY: TransitReleaseState = { mode: 'legacy' };
type TransitReleaseEnv = Pick<Env, 'ASSETS'>;
/** Static assets are fixed for a deployment, and so for an isolate: a settled
 *  answer (a verified release, a malformed or mismatched one, or none at all) is
 *  kept per ASSETS binding. A failed fetch is not, so a transient error never
 *  outlives the request it hit. */
const settled = new WeakMap<object, TransitReleaseState>();
/** A cold manifest and board can arrive together. Share only their small verified result, not the
 *  large artifact buffers or streams; otherwise both requests parse every artifact in one isolate. */
const verifying = new WeakMap<object, Promise<TransitReleaseState>>();
async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}
/** The deployed motion artefacts must be the very bytes the release was built
 *  with, and say so: same feed, same archive stamp, and (network) same graph. */
async function verifyMotion(assets: Fetcher, release: TransitRelease): Promise<{ error: string; transient: boolean } | null> {
  for (const artefact of TRANSIT_RELEASE_MOTION) {
    if (release.motion[artefact.sha] === undefined) continue; // pre-collection release
    const error = (what: string) => ({ error: `transit-release-motion-${artefact.name}-${what}`, transient: false });
    let response: Response;
    try { response = await assets.fetch(new Request(artefact.url)); }
    catch { return { error: 'transit-release-motion-unreachable', transient: true }; }
    if (!response.ok) {
      await response.body?.cancel();
      return response.status === 404 ? error('missing') : { error: `transit-release-motion-http-${response.status}`, transient: true };
    }
    let bytes: ArrayBuffer;
    try { bytes = await response.arrayBuffer(); }
    catch { return { error: 'transit-release-motion-unreachable', transient: true }; }
    if (await sha256Hex(bytes) !== release.motion[artefact.sha]) return error('sha256');
    let identity: unknown;
    try { identity = JSON.parse(new TextDecoder().decode(bytes)); } catch { return error('json'); }
    if (typeof identity !== 'object' || identity === null || Array.isArray(identity)) return error('json');
    const stated = identity as Record<string, unknown>;
    if (stated.feedVersion !== release.feedVersion) return error('feed-version');
    if (artefact.name === 'observation-timetable') {
      if (!OBSERVATION_TIMETABLE_VERSIONS.includes(stated.version) || stated.sourceSha256 !== release.sourceZipSha256) return error('source');
    } else if (artefact.name !== 'crossings' && stated.builtAt !== release.builtAt) return error('built-at');
    if (artefact.graph && stated.graphHash !== release.graphHash) return error('graph-hash');
  }
  return null;
}
let deployedForTest: TransitReleaseState | null = null;
/** Tests only, in the style of worker/twin/seams.ts: every runtime of the test isolate (the front Worker and the
 *  Durable Objects) reads `state` as the deployed release, whatever the test build's assets (app/dist) hold, so
 *  a test about release 0 does not depend on a candidate build lying around. null restores the assets. */
export function setDeployedTransitReleaseForTest(state: TransitReleaseState | null): void { deployedForTest = state; }
export async function loadTransitRelease(env: TransitReleaseEnv): Promise<TransitReleaseState> {
  if (deployedForTest) return deployedForTest;
  const assets = env.ASSETS as Fetcher | undefined;
  if (!assets) return LEGACY;
  const known = settled.get(assets);
  if (known) return known;
  const active = verifying.get(assets);
  if (active) return active;
  const work = verifyDeployedRelease(assets);
  verifying.set(assets, work);
  try { return await work; }
  finally { verifying.delete(assets); } // Transient failures can be retried by the next request.
}

async function verifyDeployedRelease(assets: Fetcher): Promise<TransitReleaseState> {
  let response: Response;
  try { response = await assets.fetch(new Request(TRANSIT_RELEASE_URL)); }
  catch { return { mode: 'invalid', error: 'transit-release-unreachable', transient: true }; }
  if (response.status === 404) {
    await response.body?.cancel();
    settled.set(assets, LEGACY);
    return LEGACY;
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { mode: 'invalid', error: 'transit-release-http-' + response.status, transient: true };
  }
  // Reading the body is transport: a stream that fails says nothing about the deployed bytes, so it is transient
  // and not remembered. Bytes that were read and do not decode are the deployment's, and are remembered.
  let text: string;
  try { text = await response.text(); }
  catch { return { mode: 'invalid', error: 'transit-release-body-unreadable', transient: true }; }
  let release: TransitRelease;
  try { release = decodeTransitRelease(JSON.parse(text)); }
  catch (error) {
    const state: TransitReleaseState = { mode: 'invalid', error: error instanceof Error && error.message.startsWith('transit-release-') ? error.message : 'transit-release-json' };
    settled.set(assets, state);
    return state;
  }
  const motion = await verifyMotion(assets, release);
  if (motion?.transient) return { mode: 'invalid', error: motion.error, transient: true };
  const state: TransitReleaseState = motion ? { mode: 'invalid', error: motion.error } : { mode: 'release', release };
  settled.set(assets, state);
  return state;
}
/** What one runtime (the front Worker or a Durable Object) says about the
 *  transit release its own deployment serves: read by the readiness contract
 *  (worker/routes/transit-health.ts). `releaseId` is null with no release
 *  deployed (release 0) and for an unreadable one; `error` names the latter. */
export interface TransitIdentity {
  apiVersion: 1;
  deploymentId: string | null;
  mode: TransitReleaseState['mode'];
  releaseId: string | null;
  feedVersion: string | null;
  graphHash: string | null;
  error?: string;
  /** The identity could not be read just now (TransitReleaseState `transient`): unknown, not wrong. */
  transient?: true;
}
export function transitIdentityOf(deploymentId: string | null, state: TransitReleaseState): TransitIdentity {
  if (state.mode === 'release') {
    const { release } = state;
    return { apiVersion: 1, deploymentId, mode: 'release', releaseId: release.releaseId, feedVersion: release.feedVersion, graphHash: release.graphHash };
  }
  return { apiVersion: 1, deploymentId, mode: state.mode, releaseId: null, feedVersion: null, graphHash: null,
    ...(state.mode === 'invalid' ? { error: state.error, ...(state.transient ? { transient: true as const } : {}) } : {}) };
}
/** Where `nowMs` falls in the release's generated departure window: from the
 *  first shard day's Zagreb midnight up to (not including) validUntil. */
export type DepartureWindow = 'current' | 'expired' | 'not-yet-valid';
export function releaseDepartureWindow(release: TransitRelease, nowMs: number): DepartureWindow {
  if (!(nowMs < Date.parse(release.departures.validUntil))) return 'expired';
  if (nowMs < scheduleInstant(release.departures.from, 0)) return 'not-yet-valid';
  return 'current';
}
/** The sources CatalogueDO refreshes: every one but ZET's timetable, in every
 *  state. The ZET timetable is the deployed release's (cut with the network
 *  and trips from one archive) or, with no release deployed, release 0 as
 *  stored; nothing activates a newer ZET timetable on its own. */
export function refreshableSources(): readonly ReferenceSource[] {
  return REFERENCE_SOURCES.filter(s => s.id !== TRANSIT_RELEASE_SOURCE_ID);
}
/** Chunk hashes the deployed release references: never garbage, whatever the stored manifest says. */
export function releaseChunkHashes(state: TransitReleaseState): Set<string> {
  return new Set(state.mode === 'release' ? state.release.zet.chunks.map(c => c.hash) : []);
}
export type RetainedReleasesState =
  | { mode: 'retained'; hashes: Set<string> }
  | { mode: 'missing' }
  | { mode: 'invalid'; error: string };
/** The publisher's retained-release registry: the chunks of every release it keeps. */
export async function loadRetainedReleases(env: Pick<Env, 'MAPS'>): Promise<RetainedReleasesState> {
  if (!env.MAPS) return { mode: 'missing' };
  let object: R2ObjectBody | null;
  try { object = await env.MAPS.get(RETAINED_RELEASES_KEY); }
  catch { return { mode: 'invalid', error: 'transit-release-retained-unreachable' }; }
  if (!object) return { mode: 'missing' };
  if (object.size > RETAINED_RELEASES_MAX_BYTES) {
    await object.body.cancel();
    return { mode: 'invalid', error: 'transit-release-retained-size' };
  }
  try {
    const registry = decodeRetainedReleases(JSON.parse(await object.text()));
    return { mode: 'retained', hashes: new Set(registry.releases.flatMap(r => r.chunks)) };
  } catch (error) {
    return { mode: 'invalid', error: error instanceof Error && error.message.startsWith('transit-release-') ? error.message : 'transit-release-retained-json' };
  }
}
/** Chunk hashes garbage collection must keep beyond the stored manifest's own,
 *  or null when it must collect nothing at all: a release that cannot be read
 *  cannot say which chunks it owns, an unreadable registry cannot say which
 *  prior releases are kept, and under a release a missing registry is the same. */
export function protectedReleaseHashes(state: TransitReleaseState, retained: RetainedReleasesState): Set<string> | null {
  if (state.mode === 'invalid' || retained.mode === 'invalid') return null;
  if (retained.mode === 'missing' && state.mode === 'release') return null;
  const hashes = releaseChunkHashes(state);
  if (retained.mode === 'retained') for (const hash of retained.hashes) hashes.add(hash);
  return hashes;
}
function unavailableEntry(previous: CatalogueEntry | undefined, note: string): CatalogueEntry {
  const source = REFERENCE_SOURCES.find(s => s.id === TRANSIT_RELEASE_SOURCE_ID)!;
  return { id: source.id, name: previous?.name ?? source.name, url: previous?.url ?? source.catalogue, licence: previous?.licence ?? source.licence,
    kind: 'schedules', status: 'down', count: 0, chunks: [], note };
}
/** The stored (dynamically refreshed) manifest with the release over its ZET
 *  entry. Every other source is untouched; the served version is the stored
 *  one composed with what the overlay put there, so a client sees a new
 *  catalogue when the release or its status changes, while the stored
 *  manifest's own version is never rewritten. */
export function overlayTransitRelease(manifest: CatalogueManifest, state: TransitReleaseState, nowMs = Date.now()): CatalogueManifest {
  if (state.mode === 'legacy') return manifest;
  const index = manifest.sources.findIndex(s => s.id === TRANSIT_RELEASE_SOURCE_ID);
  const previous = index >= 0 ? manifest.sources[index] : undefined;
  let entry: CatalogueEntry, tag: string;
  if (state.mode === 'release') {
    const { release } = state, window = releaseDepartureWindow(release, nowMs);
    if (window === 'current') {
      entry = { ...release.zet, chunks: release.zet.chunks.map(c => ({ ...c })), releaseId: release.releaseId };
      tag = `zet:${release.releaseId}`;
    } else {
      entry = { ...unavailableEntry(previous, window === 'expired' ? TRANSIT_RELEASE_EXPIRED : TRANSIT_RELEASE_NOT_YET_VALID), releaseId: release.releaseId };
      tag = `zet:${release.releaseId}:${window}`;
    }
  } else {
    entry = unavailableEntry(previous, TRANSIT_RELEASE_UNAVAILABLE);
    tag = 'zet:unavailable';
  }
  const sources = [...manifest.sources];
  if (index < 0) sources.push(entry); else sources[index] = entry;
  return { ...manifest, version: `${manifest.version}+${tag}`, sources };
}
const DAY_MS = 86_400_000;
/** A ZET departure shard under a release: inside the release's departure
 *  window, its bytes as many and hashing to the name the release gave them,
 *  and itself saying it was cut for that release, at that moment, over that
 *  window. Anything else (a stale R2 object, a shard from another build, an
 *  expired release) is no shard at all. */
export async function releaseSchedulePart(state: TransitReleaseState, hash: string, body: string, nowMs: number): Promise<SchedulePart | null> {
  if (state.mode !== 'release') return null;
  const { release } = state;
  if (releaseDepartureWindow(release, nowMs) !== 'current') return null;
  const declared = release.zet.chunks.find(c => c.hash === hash && c.part !== undefined);
  if (!declared) return null;
  if (new TextEncoder().encode(body).byteLength !== declared.bytes) return null;
  if (await contentHash(body) !== hash) return null;
  let part: SchedulePart;
  try { part = JSON.parse(body) as SchedulePart; } catch { return null; }
  if (typeof part !== 'object' || part === null || part.schema !== 1 || part.operator !== 'zet' || part.releaseId !== release.releaseId) return null;
  if (part.generatedAt !== release.zet.fetchedAt || part.validUntil !== release.departures.validUntil) return null;
  if (typeof part.stops !== 'object' || part.stops === null || Array.isArray(part.stops)) return null;
  const { from, through } = release.departures;
  if (!Array.isArray(part.days) || part.days.length < 1 || part.days.length > TRANSIT_RELEASE_MAX_DEPARTURE_DAYS) return null;
  if (part.days[0] !== from || part.days[part.days.length - 1] !== through) return null;
  const start = Date.parse(from + 'T00:00:00Z');
  for (let i = 0; i < part.days.length; i++) {
    if (part.days[i] !== new Date(start + i * DAY_MS).toISOString().slice(0, 10)) return null;
  }
  return part;
}
