#!/usr/bin/env node
// Cuts ONE coherent ZET transit release from one GTFS archive (Wave 2):
//
//   npm run build:transit-release -- --zip <archive.zip> --built-at <its Last-Modified> --now <release clock>
//
// Every artefact the app and the twin read is rebuilt from that archive by the
// existing builders, in dependency order -- routes, network (+ network-meta.ts),
// trips, stops, schema, expect, lastrun -- and the ZET departure shards are cut
// by the Worker's own buildSchedule (worker/city/catalogue.ts importSchedule,
// bundled with esbuild), each stamped with the releaseId. The shards are staged,
// content-addressed and immutable, in .cache/transit-releases/<releaseId>/
// (outside git) with an objects.json naming the R2 key each must be uploaded
// to; nothing is uploaded or pushed from here.
//
// The manifest binds the built motion artefacts (zet-network.json,
// zet-trips.json, zet-expect.json) by their SHA-256, which the Worker checks
// against the deployed bytes, and states the departure window the 32 shards
// actually cover, separately from the source calendar's reach.
//
// app/public/data/transit-release.json is written LAST, and only after every
// check passed: it is the commit point. A failing build leaves the previous
// manifest untouched; the builders may have rewritten interim artefacts in the
// worktree, which the failure message lists so they are restored, not shipped.
//
// Determinism: --built-at (the archive's publication time, what every artefact
// states as builtAt) and --now (the clock the rolling horizons start from) are
// both required and nothing reads the wall clock, so the same archive with the
// same two stamps builds the same bytes and the same releaseId.
//
// The schema builder matches ZET's printed artwork against the feed's topology;
// a feed whose topology moved fails it, and this build fails with it: fix
// scripts/zet-schema-overrides.json (or the artwork) and re-run.
//
// --tolerant is how the unattended build runs it (scripts/ci-release.mjs): a
// hand-kept fix that no longer fits this feed (a track connector, a crossing's
// name, the diagram) is left out and listed under `relaxed` in --report <file>,
// instead of costing the whole timetable. What makes a release unusable still
// fails: an unreadable archive, no service today, missing departure shards.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractEntry, parseCsv, readZipEntries } from './gtfs-routes.mjs';
import { servicesByDate, zagrebDayKey } from './gtfs-lastrun.mjs';

import builderVersion from './transit-builder-version.json' with { type: 'json' };
export const BUILDER_VERSION = builderVersion.version;

const ROOT = resolve(import.meta.dirname, '..');
export const MANIFEST_PATH = 'app/public/data/transit-release.json';
export const STAGING_DIR = '.cache/transit-releases';
/** The source calendar must have service on the release's day and on at least this many days after it. */
export const MIN_FUTURE_SERVICE_DAYS = 7;
/** A calendar spanning more than ten years is a data error, not a timetable (shared
 *  TRANSIT_RELEASE_MAX_CALENDAR_DAYS). ZET 000398 runs 2026-11-26 to 2030-12-31. */
export const MAX_CALENDAR_DAYS = 3660;
/** The motion artefacts a release binds by their SHA-256 (TransitRelease.motion). */
export const MOTION_ARTEFACTS = {
  networkSha256: 'app/public/data/zet-network.json',
  tripsSha256: 'app/public/data/zet-trips.json',
  expectSha256: 'app/public/data/zet-expect.json',
  crossingsSha256: 'app/public/data/zet-crossings.json',
  observationTimetableSha256: 'app/public/data/zet-observation-timetable.json',
};
/** What the builders write into the worktree: restored, not shipped, after a failed build. */
export const INTERIM_ARTEFACTS = [
  'app/src/data/zet-routes.json', 'app/public/data/zet-network.json', 'app/src/motion/network-meta.ts', 'app/public/data/zet-trips.json',
  'worker/data/zet-stops.json', 'app/public/data/stops.json', 'app/public/data/zet-schema.json', 'app/src/data/zet-line-colours.json',
  'app/public/data/zet-expect.json', 'app/public/data/zet-crossings.json',
  'app/public/data/zet-observation-timetable.json', 'app/public/data/lastrun/',
];
const USAGE = 'usage: node scripts/build-transit-release.mjs --zip <archive.zip> --built-at <archive Last-Modified, ISO> --now <release clock, ISO> [--tolerant] [--report <file>]';
const DAY_MS = 86_400_000;

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function instantArg(text, flag) {
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new Error(`${flag} ${JSON.stringify(text)} is not a time\n${USAGE}`);
  return new Date(ms).toISOString();
}

/** `--zip`, `--built-at` and `--now`, all required; `--tolerant` and `--report <file>`, optional; nothing else accepted. */
export function parseArgs(argv) {
  const tolerant = argv.includes('--tolerant');
  argv = argv.filter((arg) => arg !== '--tolerant');
  const out = { zip: null, builtAt: null, now: null, report: null };
  const keys = { '--zip': 'zip', '--built-at': 'builtAt', '--now': 'now', '--report': 'report' };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i], value = argv[i + 1];
    if (!Object.hasOwn(keys, flag)) throw new Error(`Unknown argument ${JSON.stringify(flag)}\n${USAGE}`);
    if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value\n${USAGE}`);
    if (out[keys[flag]] !== null) throw new Error(`${flag} given twice\n${USAGE}`);
    out[keys[flag]] = value;
  }
  if (out.zip === null || out.builtAt === null || out.now === null) {
    throw new Error(`--zip, --built-at and --now are all required: the release is a function of the archive and both stamps, never of the wall clock.\n${USAGE}`);
  }
  const builtAt = instantArg(out.builtAt, '--built-at'), now = instantArg(out.now, '--now');
  if (Date.parse(now) < Date.parse(builtAt)) throw new Error(`--now ${now} is before --built-at ${builtAt}: a release cannot be cut from an archive not yet published`);
  return { zip: out.zip, builtAt, now, ...(tolerant ? { tolerant } : {}), ...(out.report === null ? {} : { report: out.report }) };
}

function zipText(buf) {
  const entries = readZipEntries(buf);
  return (name) => {
    const entry = entries.find((e) => e.name === name || e.name.endsWith('/' + name));
    return entry ? new TextDecoder('utf-8').decode(extractEntry(buf, entry)) : null;
  };
}

/** feed_info.txt feed_version; a release must name its feed. */
export function feedVersionOfZip(buf) {
  const text = zipText(buf)('feed_info.txt');
  if (text === null) throw new Error('feed_info.txt not in archive: a release must name its feed_version');
  const rows = parseCsv(text);
  const idx = rows[0]?.indexOf('feed_version') ?? -1;
  const value = idx === -1 ? '' : (rows[1]?.[idx] ?? '').trim();
  if (!value) throw new Error('feed_info.txt names no feed_version');
  return value;
}

function gtfsDay(text) {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec((text ?? '').trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
function shiftDay(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Every date the source calendar has any service on (calendar.txt weekday
 *  ranges plus calendar_dates.txt additions and removals, read by the same
 *  servicesByDate the lastrun builder uses), and its first and last. */
export function calendarCoverage(buf) {
  const textOf = zipText(buf);
  const calendarText = textOf('calendar.txt') ?? '', datesText = textOf('calendar_dates.txt') ?? '';
  const bounds = [];
  const calendar = parseCsv(calendarText);
  if (calendar.length > 1) {
    const start = calendar[0].indexOf('start_date'), end = calendar[0].indexOf('end_date');
    for (const row of calendar.slice(1)) bounds.push(gtfsDay(row[start]), gtfsDay(row[end]));
  }
  const dates = parseCsv(datesText);
  if (dates.length > 1) {
    const date = dates[0].indexOf('date');
    for (const row of dates.slice(1)) bounds.push(gtfsDay(row[date]));
  }
  const known = bounds.filter(Boolean).sort();
  if (known.length === 0) throw new Error('The archive has no dated calendar.txt or calendar_dates.txt rows: there is no service calendar to release');
  const first = known[0], last = known.at(-1);
  const span = Math.round((Date.parse(last + 'T00:00:00Z') - Date.parse(first + 'T00:00:00Z')) / DAY_MS) + 1;
  if (span > MAX_CALENDAR_DAYS) throw new Error(`The source calendar spans ${first} to ${last} (${span} days, over ${MAX_CALENDAR_DAYS}): a data error, not a timetable`);
  const window = Array.from({ length: span }, (_, i) => shiftDay(first, i));
  const active = servicesByDate(calendarText, datesText, window);
  const serviceDays = window.filter((day) => active.get(day).size > 0);
  if (serviceDays.length === 0) throw new Error(`The source calendar (${first} to ${last}) has no day with any service`);
  return { start: serviceDays[0], end: serviceDays.at(-1), serviceDays };
}

/** Service on the release's own Zagreb day and on at least MIN_FUTURE_SERVICE_DAYS after it. */
export function checkCoverage(coverage, now) {
  const today = zagrebDayKey(new Date(now));
  const future = coverage.serviceDays.filter((day) => day > today).length;
  const problems = [];
  if (!coverage.serviceDays.includes(today)) problems.push(`no service on ${today}, the Zagreb day of --now`);
  if (future < MIN_FUTURE_SERVICE_DAYS) problems.push(`${future} service day(s) after ${today}, at least ${MIN_FUTURE_SERVICE_DAYS} needed`);
  if (problems.length) {
    throw new Error(`The source calendar (${coverage.start} to ${coverage.end}) cannot carry a release at ${now}: ${problems.join('; ')}. ` +
      'Use a current archive, or a --now inside its calendar.');
  }
  return { today, futureServiceDays: future };
}

/** The releaseId: the feed, then the digest of everything the release is cut from. */
export function releaseIdOf(shared, input) {
  return shared.transitReleaseId(input.feedVersion, sha256Hex(shared.transitReleaseIdMaterial(input)));
}

/** The SHA-256 of each built motion artefact's bytes, as deployed. */
export async function motionIdentity(root) {
  const out = {};
  for (const [field, file] of Object.entries(MOTION_ARTEFACTS)) out[field] = sha256Hex(await readFile(resolve(root, file)));
  return out;
}

/** What the generated departure shards cover, as all 32 of them state it: the
 *  first and last day of their window and their validUntil. Shards that
 *  disagree are not one release. */
export function departureCoverage(chunks) {
  const parts = chunks.filter((chunk) => chunk.part !== undefined);
  if (parts.length !== 32) throw new Error(`${parts.length} departure shards, 32 needed`);
  let first = null;
  for (const chunk of parts) {
    const part = JSON.parse(chunk.body);
    if (!Array.isArray(part.days) || part.days.length === 0 || typeof part.validUntil !== 'string') throw new Error(`Shard ${chunk.part} states no departure window`);
    const window = { days: JSON.stringify(part.days), validUntil: part.validUntil };
    if (first === null) first = { ...window, from: part.days[0], through: part.days.at(-1) };
    else if (window.days !== first.days || window.validUntil !== first.validUntil) {
      throw new Error(`Shard ${chunk.part} covers ${window.days} until ${window.validUntil}, shard ${parts[0].part} ${first.days} until ${first.validUntil}: the shards are not one release`);
    }
  }
  return { from: first.from, through: first.through, validUntil: first.validUntil };
}

/** The manifest object, decoded (so validated) by the same decoder the Worker uses. */
export function assembleRelease(shared, { releaseId, feedVersion, sourceZipSha256, builtAt, calendar, graphHash, motion, departures, zet }) {
  return shared.decodeTransitRelease({
    schema: shared.TRANSIT_RELEASE_SCHEMA, builderVersion: BUILDER_VERSION, releaseId, feedVersion, sourceZipSha256, builtAt,
    calendar: { start: calendar.start, end: calendar.end }, graphHash,
    motion: { ...motion },
    departures: { from: departures.from, through: departures.through, validUntil: departures.validUntil }, zet,
  });
}

/** The Worker's schedule importer and the shared release codec, bundled from
 *  their TypeScript sources: the shards are cut by the code that serves them. */
async function loadReleaseModules(root) {
  const { build } = await import('esbuild');
  const contents = [
    "export { importSchedule, CITY_PREFIX } from './worker/city/catalogue.ts';",
    "export { REFERENCE_SOURCES } from './worker/city/sources.ts';",
    "export * from './shared/transit-release.ts';",
  ].join('\n');
  const output = await build({
    stdin: { contents, resolveDir: root, loader: 'ts', sourcefile: 'transit-release-entry.ts' },
    bundle: true, platform: 'node', format: 'esm', target: 'node22', write: false, logLevel: 'silent', legalComments: 'none',
    // The bundle's path comments are relative to this, never to the caller's cwd: builderSha256 (and so the
    // releaseId) is the same wherever the checkout lives and whichever directory the build is started from.
    absWorkingDir: root,
  });
  const text = output.outputFiles[0].text;
  const module = await import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`);
  return { module, builderSha256: sha256Hex(text) };
}

function same(what, actual, expected) {
  if (actual !== expected) throw new Error(`${what} is ${JSON.stringify(actual)}, the release's is ${JSON.stringify(expected)}: the artefacts are not one feed`);
}

async function atomicWrite(file, body) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  await writeFile(temporary, body, 'utf8');
  await rename(temporary, file);
}

/** A staged file is immutable: the same path with other bytes is refused, never overwritten. */
async function stageImmutable(root, file, body) {
  const existing = await readFile(file, 'utf8').catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (existing !== null) {
    if (existing !== body) throw new Error(`${relative(root, file)} is already staged with other bytes: a staged release is immutable. Remove that release directory only if it was never shipped.`);
    return false;
  }
  await atomicWrite(file, body);
  return true;
}

async function runSchema(root) {
  const schema = await import('./zet-schema.mjs');
  try {
    await schema.main([]);
  } catch (error) {
    throw new Error(
      `zet-schema could not place this feed on ZET's printed artwork: ${error instanceof Error ? error.message : String(error)}\n` +
        'The feed\'s topology no longer matches the schematic. Update scripts/zet-schema-overrides.json (or the artwork), check with ' +
        '`npm run build:schema -- --verbose`, then re-run this build. The release is not written without a valid schema.',
    );
  }
  return JSON.parse(await readFile(resolve(root, 'app/public/data/zet-schema.json'), 'utf8'));
}

export async function main({ argv = process.argv.slice(2), root = ROOT, log = console.log } = {}) {
  const args = parseArgs(argv);
  const zipPath = resolve(process.cwd(), args.zip);
  const bytes = new Uint8Array(await readFile(zipPath));
  const sourceZipSha256 = sha256Hex(bytes);
  const feedVersion = feedVersionOfZip(bytes);
  const coverage = calendarCoverage(bytes);
  const window = checkCoverage(coverage, args.now);
  log(`Feed ${feedVersion}, archive sha256 ${sourceZipSha256}, built ${args.builtAt}; calendar ${coverage.start} to ${coverage.end}, ` +
    `${window.futureServiceDays} service days after ${window.today}; release clock ${args.now}`);

  // The artefact builders, each from the same bytes and stamps, each checked to name the same feed.
  log('-- routes');
  await (await import('./gtfs-routes.mjs')).main({ zipPath, cwd: root, log });
  log('-- network');
  const shapes = await import('./gtfs-shapes.mjs');
  const tolerant = args.tolerant === true;
  const relaxed = [];
  relaxed.push(...(await shapes.main({ zipPath, builtAt: args.builtAt, cwd: root, log, tolerant })).report.relaxed);
  const network = JSON.parse(await readFile(resolve(root, shapes.OUTPUT_PATH), 'utf8'));
  same('zet-network.json feedVersion', network.feedVersion, feedVersion);
  same('zet-network.json builtAt', network.builtAt, args.builtAt);
  log('-- crossings');
  const crossings = await (await import('./build-crossings.mjs')).main({ cwd: root, log, tolerant });
  relaxed.push(...crossings.relaxed);
  same('zet-crossings.json graphHash', crossings.wire.graphHash, network.graphHash);
  same('zet-crossings.json feedVersion', crossings.wire.feedVersion, feedVersion);
  log('-- observation timetable');
  const timetable = await (await import('./build-observation-timetable.mjs')).buildObservationTimetable(bytes, feedVersion);
  same('observation timetable source', timetable.sourceSha256, sourceZipSha256);
  await atomicWrite(resolve(root, MOTION_ARTEFACTS.observationTimetableSha256), JSON.stringify(timetable) + '\n');
  log('-- trips');
  const trips = await (await import('./gtfs-trips.mjs')).main({ zipPath, cwd: root, log, now: () => new Date(args.builtAt) });
  same('zet-trips.json feedVersion', trips.feedVersion, feedVersion);
  same('zet-trips.json builtAt', trips.builtAt, args.builtAt);
  log('-- stops');
  const stops = (await import('./gtfs-stops.mjs')).writeStopCatalogue(root, log);
  same('stops.json feedVersion', stops.feedVersion, feedVersion);
  log('-- schema');
  if (tolerant) relaxed.push(...await (await import('./zet-schema.mjs')).mainTolerant());
  const schema = tolerant ? JSON.parse(await readFile(resolve(root, 'app/public/data/zet-schema.json'), 'utf8')) : await runSchema(root);
  same('zet-schema.json feedVersion', schema.feedVersion, feedVersion);
  same('zet-schema.json builtAt', schema.builtAt, args.builtAt);
  log('-- expect');
  const expectIndex = await (await import('./gtfs-expect.mjs')).main({ zipPath, builtAt: args.builtAt, cwd: root, log });
  same('zet-expect.json feedVersion', expectIndex.feedVersion, feedVersion);
  same('zet-expect.json builtAt', expectIndex.builtAt, args.builtAt);
  log('-- lastrun');
  const lastrun = await (await import('./gtfs-lastrun.mjs')).main({ zipPath, cwd: root, log, now: () => new Date(args.now) });
  same('lastrun feedVersion', lastrun.feedVersion, feedVersion);

  // The motion artefacts the release is bound to, byte for byte as deployed.
  const motion = await motionIdentity(root);
  log(`Motion: network ${motion.networkSha256}, trips ${motion.tripsSha256}, expect ${motion.expectSha256}`);

  // The departure shards, by the Worker's own importer, stamped with the release.
  log('-- departure shards');
  const { module: shared, builderSha256 } = await loadReleaseModules(root);
  const calendar = { start: coverage.start, end: coverage.end };
  const releaseId = releaseIdOf(shared, { builderVersion: BUILDER_VERSION, feedVersion, sourceZipSha256, builtAt: args.builtAt, generatedAt: args.now, calendar, graphHash: network.graphHash, builderSha256, motion });
  const source = shared.REFERENCE_SOURCES.find((s) => s.id === shared.TRANSIT_RELEASE_SOURCE_ID);
  const nowMs = Date.parse(args.now);
  const imported = await shared.importSchedule(source, bytes, nowMs, { updatedAt: new Date(args.builtAt).toUTCString(), releaseId });
  for (const chunk of imported.chunks) {
    if (sha256Hex(chunk.body) !== chunk.hash) throw new Error(`Shard ${chunk.part ?? 'catalogue'} does not hash to its name ${chunk.hash}`);
    if (chunk.part === undefined) continue;
    const part = JSON.parse(chunk.body);
    same(`Shard ${chunk.part} releaseId`, part.releaseId, releaseId);
    same(`Shard ${chunk.part} operator`, part.operator, 'zet');
    same(`Shard ${chunk.part} generatedAt`, part.generatedAt, args.now);
    if (!(Date.parse(part.validUntil) >= nowMs + MIN_FUTURE_SERVICE_DAYS * DAY_MS)) {
      throw new Error(`Shard ${chunk.part} is valid until ${part.validUntil}, short of ${MIN_FUTURE_SERVICE_DAYS} days past ${args.now}`);
    }
  }
  const departures = departureCoverage(imported.chunks);
  log(`Departures ${departures.from} to ${departures.through}, valid until ${departures.validUntil}`);
  const release = assembleRelease(shared, { releaseId, feedVersion, sourceZipSha256, builtAt: args.builtAt, calendar, graphHash: network.graphHash, motion, departures, zet: imported.entry });
  const text = shared.encodeTransitRelease(release);
  same('re-encoded manifest', shared.encodeTransitRelease(shared.decodeTransitRelease(JSON.parse(text))), text);

  // Stage the immutable objects outside git, then read them back.
  const stage = resolve(root, STAGING_DIR, releaseId);
  const objects = [];
  let written = 0;
  for (const chunk of imported.chunks) {
    const file = resolve(stage, 'chunks', `${chunk.hash}.json`);
    if (await stageImmutable(root, file, chunk.body)) written++;
    objects.push({ key: `${shared.CITY_PREFIX}chunks/${chunk.hash}.json`, file: relative(root, file), bytes: Buffer.byteLength(chunk.body, 'utf8'), sha256: chunk.hash });
  }
  for (const [object, entry] of objects.map((o, i) => [o, release.zet.chunks[i]])) {
    const body = await readFile(resolve(root, object.file));
    if (sha256Hex(body) !== object.sha256 || body.byteLength !== entry.bytes || entry.hash !== object.sha256) throw new Error(`Staged ${object.file} does not match the manifest`);
  }
  const artefacts = [];
  for (const [field, path] of Object.entries(MOTION_ARTEFACTS)) {
    const body = await readFile(resolve(root, path), 'utf8');
    const file = resolve(stage, 'artefacts', path.split('/').at(-1));
    await stageImmutable(root, file, body);
    artefacts.push({ key: `transit/releases/artefacts/${releaseId}/${path.split('/').at(-1)}`, file: relative(root, file), bytes: Buffer.byteLength(body), sha256: motion[field] });
  }
  await stageImmutable(root, resolve(stage, 'artefacts.json'), JSON.stringify({ releaseId, artefacts }, null, 1) + '\n');
  await stageImmutable(root, resolve(stage, 'objects.json'), JSON.stringify({ releaseId, contentType: 'application/json', cacheControl: 'public, max-age=31536000, immutable', objects }, null, 1) + '\n');
  await stageImmutable(root, resolve(stage, 'transit-release.json'), text);

  // The commit point, only while the motion artefacts are still the bytes the release names.
  const motionNow = await motionIdentity(root);
  for (const field of Object.keys(MOTION_ARTEFACTS)) same(`${MOTION_ARTEFACTS[field]} sha256`, motionNow[field], release.motion[field]);
  await atomicWrite(resolve(root, MANIFEST_PATH), text);
  log(`Release ${releaseId}: ${release.zet.count} stops in ${release.zet.chunks.length} chunks (${written} newly staged) -> ${relative(root, stage)}; ` +
    `graph ${release.graphHash}; manifest -> ${MANIFEST_PATH}`);
  log(`Upload every object in ${relative(root, resolve(stage, 'objects.json'))} to its R2 key BEFORE deploying the manifest: until then ZET boards are down, never legacy.`);
  if (args.report) await atomicWrite(resolve(process.cwd(), args.report), JSON.stringify({ releaseId, stage, relaxed }, null, 1) + '\n');
  return { release, stage, objects, relaxed };
}

const invokedDirectly = typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(`\nThe release manifest ${MANIFEST_PATH} was NOT written. The builders may have rewritten interim artefacts in this worktree; ` +
      `restore them before committing (git checkout -- ${INTERIM_ARTEFACTS.join(' ')}; git clean -n app/public/data/lastrun/).`);
    process.exitCode = 1;
  });
}
