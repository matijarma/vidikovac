/** The deployed transit release (Wave 2): ONE ZET GTFS archive, cut once by
 *  scripts/build-transit-release.mjs into every artefact and into the
 *  content-addressed departure shards, and named by this manifest. The build
 *  writes it to app/public/data/transit-release.json only after everything it
 *  cut from the archive validated, so the manifest is the commit point; the
 *  Worker reads it through ASSETS (worker/city/transit-release.ts) and lays the
 *  `zet` entry over the dynamically refreshed catalogue in place of an
 *  independently imported ZET timetable.
 *
 *  The manifest also binds the deployed motion artefacts by SHA-256 and states
 *  the generated departure window apart from the source calendar's reach.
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
/** A source calendar spanning more than ten years is a data error, not a timetable.
 *  ZET publishes multi-year calendars (000398: 2026-11-26 to 2030-12-31). */
export const TRANSIT_RELEASE_MAX_CALENDAR_DAYS = 3660;
/** The generated departure window (worker/city/schedules.ts SCHEDULE_DAYS + 1, with room). */
export const TRANSIT_RELEASE_MAX_DEPARTURE_DAYS = 31;

export interface TransitRelease {
  schema: typeof TRANSIT_RELEASE_SCHEMA;
  /** Absent only on releases built before observation collection. */
  builderVersion?: number;
  /** `<feedVersion>-<16 hex>`: the feed, then a digest of everything the build was given. */
  releaseId: string;
  /** feed_info.txt feed_version, as zet-network.json and zet-trips.json state it. */
  feedVersion: string;
  /** SHA-256 of the source archive's bytes. */
  sourceZipSha256: string;
  /** The archive's publication time (its Last-Modified), as every artefact states it. */
  builtAt: string;
  /** First and last service date (YYYY-MM-DD) the source calendar has any service on.
   *  The archive's reach, NOT what the release serves: see `departures`. */
  calendar: { start: string; end: string };
  /** zet-network.json graphHash of the same build. */
  graphHash: string;
  /** SHA-256 of the deployed motion artefacts' bytes, as the build wrote them. */
  motion: { networkSha256: string; tripsSha256: string; expectSha256: string; crossingsSha256?: string; observationTimetableSha256?: string };
  /** What the generated departure shards actually cover, as all 32 of them state it:
   *  their first and last service day and their common validUntil. Past
   *  validUntil the release has no ZET departures, whatever the calendar says. */
  departures: { from: string; through: string; validUntil: string };
  /** The ZET departure shards: the catalogue entry CatalogueDO would otherwise import. */
  zet: CatalogueEntry;
}

const HEX64 = /^[a-f0-9]{64}$/;
const FEED_VERSION = /^[A-Za-z0-9._-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const MAX_CHUNK_BYTES = 64_000_000;
const MAX_EXTRA_CHUNKS = 64;
const TOP_KEYS = ['builderVersion', 'schema', 'releaseId', 'feedVersion', 'sourceZipSha256', 'builtAt', 'calendar', 'graphHash', 'motion', 'departures', 'zet'];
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
/** Days from `a` to `b` (both YYYY-MM-DD, already checked). */
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY_MS);
}
function shiftDay(value: string, n: number): string {
  return new Date(Date.parse(value + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);
}
function sha(value: unknown, field: string): string {
  if (typeof value !== 'string' || !HEX64.test(value)) fail(field);
  return value;
}
/** `<feedVersion>-<16 hex>`, the shape every releaseId has. */
function isReleaseId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128) return false;
  const cut = value.lastIndexOf('-');
  return cut > 0 && FEED_VERSION.test(value.slice(0, cut)) && new RegExp(`^[a-f0-9]{${RELEASE_DIGEST_HEX_CHARS}}$`).test(value.slice(cut + 1));
}

/** The release's zet entry, rebuilt key by key: nothing the decoder did not check reaches the catalogue. */
function entry(value: unknown): CatalogueEntry {
  const e = record(value, 'zet', ENTRY_KEYS);
  if (e.id !== TRANSIT_RELEASE_SOURCE_ID) fail('zet-id');
  if (e.kind !== 'schedules') fail('zet-kind');
  if (e.status !== 'live') fail('zet-status');
  if (typeof e.count !== 'number' || !Number.isSafeInteger(e.count) || e.count < 1) fail('zet-count');
  if (!Array.isArray(e.chunks)) fail('zet-chunks');
  const hashes = new Map<string, { bytes: number; partitioned: boolean }>(), parts = new Set<string>();
  let extra = 0;
  const chunks = e.chunks.map((raw: unknown) => {
    const c = record(raw, 'zet-chunk', ['hash', 'bytes', 'part']);
    if (typeof c.hash !== 'string' || !HEX64.test(c.hash)) fail('zet-chunk-hash');
    if (typeof c.bytes !== 'number' || !Number.isSafeInteger(c.bytes) || c.bytes < 1 || c.bytes > MAX_CHUNK_BYTES) fail('zet-chunk-bytes');
    const prior = hashes.get(c.hash);
    // Empty partitions can have identical bytes. Their part IDs still cover
    // distinct buckets, while content addressing intentionally shares the object.
    if (prior && (prior.bytes !== c.bytes || !prior.partitioned || c.part === undefined)) fail('zet-chunk-hash');
    hashes.set(c.hash, { bytes: c.bytes, partitioned: c.part !== undefined });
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
  if (daysBetween(calendar.start, calendar.end) + 1 > TRANSIT_RELEASE_MAX_CALENDAR_DAYS) fail('calendar-span');
  if (r.builderVersion !== undefined && (!Number.isSafeInteger(r.builderVersion) || (r.builderVersion as number) < 2)) fail('builder-version');
  const m = record(r.motion, 'motion', ['networkSha256', 'tripsSha256', 'expectSha256', 'crossingsSha256', 'observationTimetableSha256']);
  const motion: TransitRelease['motion'] = { networkSha256: sha(m.networkSha256, 'motion-network-sha256'), tripsSha256: sha(m.tripsSha256, 'motion-trips-sha256'), expectSha256: sha(m.expectSha256, 'motion-expect-sha256') };
  if (r.builderVersion !== undefined || m.crossingsSha256 !== undefined || m.observationTimetableSha256 !== undefined) {
    motion.crossingsSha256 = sha(m.crossingsSha256, 'motion-crossings-sha256');
    motion.observationTimetableSha256 = sha(m.observationTimetableSha256, 'motion-observation-timetable-sha256');
  }
  const d = record(r.departures, 'departures', ['from', 'through', 'validUntil']);
  const departures = { from: day(d.from, 'departures-from'), through: day(d.through, 'departures-through'), validUntil: instant(d.validUntil, 'departures-valid-until') };
  if (departures.from > departures.through) fail('departures-order');
  if (daysBetween(departures.from, departures.through) + 1 > TRANSIT_RELEASE_MAX_DEPARTURE_DAYS) fail('departures-span');
  const zet = entry(r.zet);
  // The bounds a coherent build cannot break: an archive is not published after
  // its own last service day, and nothing is cut from it before it was published
  // or once its calendar has run out.
  if (builtAt.slice(0, 10) > calendar.end) fail('built-at-after-calendar');
  if (Date.parse(zet.fetchedAt!) < Date.parse(builtAt)) fail('zet-fetched-before-built');
  if (zet.fetchedAt!.slice(0, 10) > calendar.end) fail('zet-fetched-after-calendar');
  // The departure window is cut at fetchedAt (from the Zagreb day before it) out
  // of the source calendar, and stops being valid at most two days (GTFS times
  // run to 48:00) after its last service day, which the calendar must contain.
  if (departures.from > calendar.end || departures.through < calendar.start) fail('departures-outside-calendar');
  const cutDay = zet.fetchedAt!.slice(0, 10);
  if (cutDay < departures.from || cutDay > departures.through) fail('departures-not-cut-at-fetch');
  if (Date.parse(departures.validUntil) <= Date.parse(zet.fetchedAt!)) fail('departures-valid-until');
  const lastServed = departures.through < calendar.end ? departures.through : calendar.end;
  if (departures.validUntil.slice(0, 10) > shiftDay(lastServed, 2) || departures.validUntil.slice(0, 10) < departures.from) fail('departures-valid-until');
  return { schema: TRANSIT_RELEASE_SCHEMA, ...(r.builderVersion === undefined ? {} : { builderVersion: r.builderVersion as number }), releaseId, feedVersion, sourceZipSha256, builtAt, calendar, graphHash, motion, departures, zet };
}

/** Everything a release is cut from, as one canonical string: the build hashes
 *  it (SHA-256) into the releaseId, so the same archive, stamps, graph, motion
 *  artefact bytes and builder code always name the same release and anything
 *  else a new one. */
export function transitReleaseIdMaterial(input: {
  builderVersion?: number;
  feedVersion: string; sourceZipSha256: string; builtAt: string; generatedAt: string;
  calendar: { start: string; end: string }; graphHash: string; builderSha256: string;
  motion: { networkSha256: string; tripsSha256: string; expectSha256: string; crossingsSha256?: string; observationTimetableSha256?: string };
}): string {
  return JSON.stringify([TRANSIT_RELEASE_SCHEMA, input.feedVersion, input.sourceZipSha256, input.builtAt, input.generatedAt,
    input.calendar.start, input.calendar.end, input.graphHash, input.builderSha256,
    input.motion.networkSha256, input.motion.tripsSha256, input.motion.expectSha256,
    ...(input.builderVersion === undefined ? [] : [input.builderVersion, input.motion.crossingsSha256, input.motion.observationTimetableSha256])]);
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

/** The retained-release registry (private R2 key transit/releases/retained.json),
 *  maintained by the publisher: every release whose chunks must outlive the
 *  deployed one (release 0, every release of the last 30 days, the latest 3).
 *  CatalogueDO never collects a chunk it names. */
export const RETAINED_RELEASES_SCHEMA = 1 as const;
export const RETAINED_RELEASES_MAX = 512;
/** 32 shards and at most MAX_EXTRA_CHUNKS catalogue chunks per release. */
export const RETAINED_CHUNKS_MAX = TRANSIT_RELEASE_SHARDS + MAX_EXTRA_CHUNKS;
export interface RetainedReleases {
  schema: typeof RETAINED_RELEASES_SCHEMA;
  releases: { releaseId: string; createdAt: string; chunks: string[] }[];
}
/** The registry, or a thrown `transit-release-retained-<field>`. */
export function decodeRetainedReleases(value: unknown): RetainedReleases {
  const r = record(value, 'retained', ['schema', 'releases']);
  if (r.schema !== RETAINED_RELEASES_SCHEMA) fail('retained-schema');
  if (!Array.isArray(r.releases) || r.releases.length > RETAINED_RELEASES_MAX) fail('retained-releases');
  const ids = new Set<string>();
  const releases = r.releases.map((raw: unknown) => {
    const e = record(raw, 'retained-release', ['releaseId', 'createdAt', 'chunks']);
    const releaseId = e.releaseId;
    if (!isReleaseId(releaseId) || ids.has(releaseId)) fail('retained-release-id');
    ids.add(releaseId);
    const createdAt = instant(e.createdAt, 'retained-created-at');
    if (!Array.isArray(e.chunks) || e.chunks.length === 0 || e.chunks.length > RETAINED_CHUNKS_MAX) fail('retained-chunks');
    const chunks = e.chunks.map((hash: unknown) => sha(hash, 'retained-chunk-hash'));
    if (new Set(chunks).size !== chunks.length) fail('retained-chunk-hash');
    return { releaseId, createdAt, chunks };
  });
  return { schema: RETAINED_RELEASES_SCHEMA, releases };
}
