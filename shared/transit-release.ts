/** The deployed transit release (Wave 2): ONE ZET GTFS archive, cut once by
 *  scripts/build-transit-release.mjs into every artefact and into the
 *  content-addressed departure shards, and named by this manifest. The build
 *  writes it to app/public/data/transit-release.json only after everything it
 *  cut from the archive validated, so the manifest is the commit point; the
 *  Worker reads it through ASSETS (worker/city/transit-release.ts) and lays the
 *  `zet` entry over the dynamically refreshed catalogue in place of an
 *  independently imported ZET timetable.
 *
 *  The decoder is strict on purpose: a release that does not decode is no
 *  release, and the caller serves ZET as unavailable rather than guessing at a
 *  timetable cut from some other archive. Pure, so the app, the Worker, the
 *  build script (through esbuild) and the tests all read it the same way. */
import type { CatalogueEntry } from './city/types';

export const TRANSIT_RELEASE_SCHEMA = 1 as const;
/** The catalogue source a release owns. Every other source stays dynamic. */
export const TRANSIT_RELEASE_SOURCE_ID = 'zet-schedule';
/** worker/city/schedules.ts stopShard(): 32 departure shards, '00' to '31'. */
export const TRANSIT_RELEASE_SHARDS = 32;
/** scripts/gtfs-shapes.mjs GRAPH_HASH_HEX_CHARS. */
export const GRAPH_HASH_HEX_CHARS = 16;
/** How much of the identity digest a releaseId carries after the feed version. */
export const RELEASE_DIGEST_HEX_CHARS = 16;

export interface TransitRelease {
  schema: typeof TRANSIT_RELEASE_SCHEMA;
  /** `<feedVersion>-<16 hex>`: the feed, then a digest of everything the build was given. */
  releaseId: string;
  /** feed_info.txt feed_version, as zet-network.json and zet-trips.json state it. */
  feedVersion: string;
  /** SHA-256 of the source archive's bytes. */
  sourceZipSha256: string;
  /** The archive's publication time (its Last-Modified), as every artefact states it. */
  builtAt: string;
  /** First and last service date (YYYY-MM-DD) the source calendar has any service on. */
  calendar: { start: string; end: string };
  /** zet-network.json graphHash of the same build. */
  graphHash: string;
  /** The ZET departure shards: the catalogue entry CatalogueDO would otherwise import. */
  zet: CatalogueEntry;
}

const HEX64 = /^[a-f0-9]{64}$/;
const FEED_VERSION = /^[A-Za-z0-9._-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CHUNK_BYTES = 64_000_000;
const MAX_EXTRA_CHUNKS = 64;
const TOP_KEYS = ['schema', 'releaseId', 'feedVersion', 'sourceZipSha256', 'builtAt', 'calendar', 'graphHash', 'zet'];
const ENTRY_KEYS = ['id', 'name', 'url', 'licence', 'kind', 'status', 'count', 'fetchedAt', 'updatedAt', 'etag', 'lastModified', 'chunks'];

function fail(field: string): never {
  throw new Error('transit-release-' + field);
}
function record(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(field);
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) if (!keys.includes(key)) fail(field + '-unknown-' + key.replace(/[^A-Za-z0-9]/g, '').slice(0, 32));
  return object;
}
function text(value: unknown, field: string, max = 2048): string {
  if (typeof value !== 'string' || value === '' || value.length > max) fail(field);
  return value;
}
/** A canonical ISO instant, exactly as Date#toISOString writes it. */
function instant(value: unknown, field: string): string {
  const s = text(value, field, 32), ms = Date.parse(s);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== s) fail(field);
  return s;
}
/** A real calendar date, YYYY-MM-DD. */
function day(value: unknown, field: string): string {
  const s = text(value, field, 10);
  const ms = DAY.test(s) ? Date.parse(s + 'T00:00:00Z') : NaN;
  // Some engines roll 02-30 over into March, others refuse it: both are refused here.
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== s) fail(field);
  return s;
}

/** The release's zet entry, rebuilt key by key: nothing the decoder did not check reaches the catalogue. */
function entry(value: unknown): CatalogueEntry {
  const e = record(value, 'zet', ENTRY_KEYS);
  if (e.id !== TRANSIT_RELEASE_SOURCE_ID) fail('zet-id');
  if (e.kind !== 'schedules') fail('zet-kind');
  if (e.status !== 'live') fail('zet-status');
  if (typeof e.count !== 'number' || !Number.isSafeInteger(e.count) || e.count < 1) fail('zet-count');
  if (!Array.isArray(e.chunks)) fail('zet-chunks');
  const hashes = new Set<string>(), parts = new Set<string>();
  let extra = 0;
  const chunks = e.chunks.map((raw: unknown) => {
    const c = record(raw, 'zet-chunk', ['hash', 'bytes', 'part']);
    if (typeof c.hash !== 'string' || !HEX64.test(c.hash) || hashes.has(c.hash)) fail('zet-chunk-hash');
    if (typeof c.bytes !== 'number' || !Number.isSafeInteger(c.bytes) || c.bytes < 1 || c.bytes > MAX_CHUNK_BYTES) fail('zet-chunk-bytes');
    hashes.add(c.hash);
    if (c.part === undefined) {
      if (++extra > MAX_EXTRA_CHUNKS) fail('zet-chunks');
      return { hash: c.hash, bytes: c.bytes };
    }
    if (typeof c.part !== 'string' || !/^\d{2}$/.test(c.part) || Number(c.part) >= TRANSIT_RELEASE_SHARDS || parts.has(c.part)) fail('zet-chunk-part');
    parts.add(c.part);
    return { hash: c.hash, bytes: c.bytes, part: c.part };
  });
  // Every stop hashes to one of the shards: a release missing one would serve
  // a whole slice of the city's platforms as if they had no departures.
  if (parts.size !== TRANSIT_RELEASE_SHARDS) fail('zet-shards');
  const out: CatalogueEntry = {
    id: TRANSIT_RELEASE_SOURCE_ID, name: text(e.name, 'zet-name', 200), url: text(e.url, 'zet-url'), licence: text(e.licence, 'zet-licence'),
    kind: 'schedules', status: 'live', count: e.count, fetchedAt: instant(e.fetchedAt, 'zet-fetched-at'), chunks,
  };
  if (e.updatedAt !== undefined) out.updatedAt = text(e.updatedAt, 'zet-updated-at', 64);
  if (e.etag !== undefined) out.etag = text(e.etag, 'zet-etag', 256);
  if (e.lastModified !== undefined) out.lastModified = text(e.lastModified, 'zet-last-modified', 64);
  return out;
}

/** The release, or a thrown `transit-release-<field>` naming the first thing wrong. */
export function decodeTransitRelease(value: unknown): TransitRelease {
  const r = record(value, 'manifest', TOP_KEYS);
  if (r.schema !== TRANSIT_RELEASE_SCHEMA) fail('schema');
  const feedVersion = text(r.feedVersion, 'feed-version', 64);
  if (!FEED_VERSION.test(feedVersion)) fail('feed-version');
  const releaseId = text(r.releaseId, 'release-id', 128);
  if (!releaseId.startsWith(feedVersion + '-') || !new RegExp(`^[a-f0-9]{${RELEASE_DIGEST_HEX_CHARS}}$`).test(releaseId.slice(feedVersion.length + 1))) fail('release-id');
  const sourceZipSha256 = text(r.sourceZipSha256, 'source-zip-sha256', 64);
  if (!HEX64.test(sourceZipSha256)) fail('source-zip-sha256');
  const graphHash = text(r.graphHash, 'graph-hash', GRAPH_HASH_HEX_CHARS);
  if (!new RegExp(`^[a-f0-9]{${GRAPH_HASH_HEX_CHARS}}$`).test(graphHash)) fail('graph-hash');
  const builtAt = instant(r.builtAt, 'built-at');
  const c = record(r.calendar, 'calendar', ['start', 'end']);
  const calendar = { start: day(c.start, 'calendar-start'), end: day(c.end, 'calendar-end') };
  if (calendar.start > calendar.end) fail('calendar-order');
  const zet = entry(r.zet);
  // The bounds a coherent build cannot break: an archive is not published after
  // its own last service day, and nothing is cut from it before it was published
  // or once its calendar has run out.
  if (builtAt.slice(0, 10) > calendar.end) fail('built-at-after-calendar');
  if (Date.parse(zet.fetchedAt!) < Date.parse(builtAt)) fail('zet-fetched-before-built');
  if (zet.fetchedAt!.slice(0, 10) > calendar.end) fail('zet-fetched-after-calendar');
  return { schema: TRANSIT_RELEASE_SCHEMA, releaseId, feedVersion, sourceZipSha256, builtAt, calendar, graphHash, zet };
}

/** Everything a release is cut from, as one canonical string: the build hashes
 *  it (SHA-256) into the releaseId, so the same archive, stamps, graph and
 *  builder code always name the same release and anything else a new one. */
export function transitReleaseIdMaterial(input: {
  feedVersion: string; sourceZipSha256: string; builtAt: string; generatedAt: string;
  calendar: { start: string; end: string }; graphHash: string; builderSha256: string;
}): string {
  return JSON.stringify([TRANSIT_RELEASE_SCHEMA, input.feedVersion, input.sourceZipSha256, input.builtAt, input.generatedAt,
    input.calendar.start, input.calendar.end, input.graphHash, input.builderSha256]);
}

/** `<feedVersion>-<first 16 hex of the identity digest>`. */
export function transitReleaseId(feedVersion: string, digestHex: string): string {
  if (!FEED_VERSION.test(feedVersion)) fail('feed-version');
  if (!HEX64.test(digestHex)) fail('release-digest');
  return `${feedVersion}-${digestHex.slice(0, RELEASE_DIGEST_HEX_CHARS)}`;
}

/** The deployed file's bytes: the decoded release in its canonical key order,
 *  so encoding is a function of the release alone. */
export function encodeTransitRelease(release: TransitRelease): string {
  return JSON.stringify(decodeTransitRelease(release), null, 1) + '\n';
}
