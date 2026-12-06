#!/usr/bin/env node
// Read-only activation gate: the candidate index must join recent source
// observations. It never treats an old successful build as evidence of a join.
//
// Exit codes (the evidence-gate convention scripts/transit-maintenance.py reads):
//   0 pass                    enough current evidence, and it joins
//   1 join-regression         enough current evidence, and it does not join; or
//     candidate-inconsistent  the candidate's own files disagree (index hash, feed)
//   2 usage                   bad arguments: a configuration problem, not the candidate
//   3 insufficient-evidence   too few, too short or too old observations to judge
//   4 unavailable             the recordings could not be read (R2, auth, transport, decode)
// Only 1 is a demonstrated defect of the candidate; 3 and 4 are retried later.
// Every exit prints one JSON report naming its `outcome`.
//
// The recordings are read with --cf <bin>, else KAJIMA_CF_BIN, else `cf`
// (scripts/cf-instance.mjs). The native cf reads the account CLOUDFLARE_ACCOUNT_ID
// names and refuses to run without one; an isolated instance (cfa, the new
// account's own OAuth login, which scripts/transit-maintenance.py passes as
// KAJIMA_CF_BIN when config.json says "cfBinary": "cfa") reads its login's
// account and gets no CLOUDFLARE_* variable.
//
// What can fail the candidate (decision D11, 28 Nov 2026). A report whose trip
// is absent from the candidate's OWN source archive (trips.txt of --source)
// says nothing about the candidate: ZET ran a trip it never published. Such
// reports are `source-unscheduled`: left out of every join denominator,
// counted and listed. If they are more than 5 % of the otherwise eligible
// reports, the hour cannot judge the candidate (insufficient-evidence, 3).
// Exit 1 then needs (a) trips that ARE in the source failing to join: overall
// below 98 %, or an adequately sampled route below 95 %; or (b) with a release
// deployed (the managed clone's HEAD carries app/public/data/
// transit-release.json), the candidate joining the same reports worse than
// the deployed release's trip index by more than 0.5 percentage points.
import { spawnSync } from 'node:child_process';
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { build } from 'esbuild';
import Gtfs from 'gtfs-realtime-bindings';
import { extractEntry, parseCsv, readZipEntries } from './gtfs-routes.mjs';
import { cfCallEnv, isAuthFailure, isolatedInstance, resolveCfBin } from './cf-instance.mjs';

const ROOT = resolve(import.meta.dirname, '..');
// The twin's recordings (wrangler.jsonc RECORDINGS): 2-minute batches `zet-rt/v2/YYYY/MM/DD/HHMM-<firstSeq>.kjr.gz`
// (UTC of the first record; worker/twin/recording-format.ts), read on the account CLOUDFLARE_ACCOUNT_ID names.
const BUCKET = 'kajima-recordings';
const BATCH = /^zet-rt\/v2\/(\d{4})\/(\d{2})\/(\d{2})\/(\d{2})(\d{2})-\d+\.kjr\.gz$/;
const BATCH_SECONDS = 120;
/** How long after a boundary the twin may still be writing the batch that ended there. */
const FLUSH_GRACE_SECONDS = 30;

/** The clock the newest frame's age is measured against, for recordings listed at `listedAtSec`: the end of the
 *  newest batch that can already be in R2 (the last 2-minute boundary at least FLUSH_GRACE before the listing).
 *  Neither the open batch nor the time spent downloading counts as recorder lag. */
export function freshnessClock(listedAtSec) {
  return Math.floor((listedAtSec - FLUSH_GRACE_SECONDS) / BATCH_SECONDS) * BATCH_SECONDS;
}
export const JOIN_GATE = { overall: 0.98, route: 0.95, routeObservations: 30, frames: 10, spanSeconds: 600, observations: 100, latestAgeSeconds: 120,
  sourceUnscheduledMax: 0.05, deployedMargin: 0.005 };
export const JOIN_EXIT = { pass: 0, 'join-regression': 1, 'candidate-inconsistent': 1, usage: 2, 'insufficient-evidence': 3, unavailable: 4 };
/** Reasons that say the evidence cannot judge the candidate, not that the candidate failed it. */
export const EVIDENCE_REASONS = new Set(['too-few-frames', 'observation-span-too-short', 'latest-frame-not-current', 'too-few-observations',
  'source-unscheduled-above-5-percent']);
/** A failure with its gate outcome (JOIN_EXIT). */
export class GateError extends Error {
  constructor(outcome, message) { super(message); this.outcome = outcome; }
}
/** pass, or insufficient-evidence whenever any evidence reason holds (a low share on too little evidence is
 *  not yet a demonstrated regression), else join-regression. */
export function outcomeOf(report) {
  if (report.pass) return 'pass';
  return report.reasons.some(r => EVIDENCE_REASONS.has(r)) ? 'insufficient-evidence' : 'join-regression';
}

/** One frame graded against the candidate's `trips`. `source` (the trip ids of the candidate's own source
 *  archive) sets aside reports of trips ZET never published as source-unscheduled; `deployed` (the deployed
 *  release's trips) counts how many of the same eligible reports the deployed index joins.
 *  @param {any} feed
 *  @param {{ has(id: string): boolean }} trips
 *  @param {(lon: number, lat: number) => boolean} [inDepot]
 *  @param {{ source?: { has(id: string): boolean } | null, deployed?: { has(id: string): boolean } | null }} [options] */
export function gradeFrame(feed, trips, inDepot = () => false, { source = null, deployed = null } = {}) {
  const at = Number(feed.header?.timestamp);
  if (!Number.isSafeInteger(at) || at <= 0) throw new Error('invalid-frame-header');
  const routes = {}, excluded = { noTrip: 0, stale: 0, future: 0, invalid: 0, depot: 0, sourceUnscheduled: 0 }, unscheduled = {};
  let eligible = 0, joined = 0, deployedJoined = 0;
  const vehicles = new Map();
  for (const entity of feed.entity ?? []) {
    const v = entity.vehicle;
    if (!v) continue;
    const id = v.vehicle?.id || entity.id;
    if (!id) { excluded.invalid++; continue; }
    const stamp = Number(v.timestamp);
    // Invalid reports must not displace a usable report of the same vehicle.
    if (!Number.isFinite(stamp) || !Number.isFinite(v.position?.longitude) || !Number.isFinite(v.position?.latitude)) { excluded.invalid++; continue; }
    if (stamp < at - 180) { excluded.stale++; continue; }
    if (stamp > at + 30) { excluded.future++; continue; }
    const old = vehicles.get(id);
    if (!old || stamp > Number(old.timestamp)) vehicles.set(id, v);
  }
  for (const v of vehicles.values()) {
    const trip = v.trip?.tripId, route = v.trip?.routeId || '(unknown)';
    if (!trip) { excluded.noTrip++; continue; }
    const stamp = Number(v.timestamp), lon = v.position?.longitude, lat = v.position?.latitude;
    if (inDepot(lon, lat)) { excluded.depot++; continue; }
    const matched = trips.has(trip);
    if (!matched && source && !source.has(trip)) {
      excluded.sourceUnscheduled++;
      const u = unscheduled[trip] ??= { route, reports: 0, startDates: [], first: stamp, last: stamp };
      u.reports++; u.first = Math.min(u.first, stamp); u.last = Math.max(u.last, stamp);
      const date = v.trip?.startDate;
      if (date && !u.startDates.includes(date)) u.startDates.push(date);
      continue;
    }
    eligible++; if (matched) joined++;
    if (deployed && deployed.has(trip)) deployedJoined++;
    const cell = routes[route] ??= { eligible: 0, joined: 0 };
    cell.eligible++; if (matched) cell.joined++;
  }
  return { at, eligible, joined, routes, excluded, unscheduled, ...(deployed ? { deployedJoined } : {}) };
}

/** @param {any[]} frames @param {number} nowSec */
export function assessJoins(frames, nowSec) {
  const unique = new Map(frames.map(f => [f.at, f]));
  const ordered = [...unique.values()].sort((a, b) => a.at - b.at);
  /** @type {Record<string, { eligible: number, joined: number, share?: number | null }>} */
  const routes = {};
  /** @type {Record<string, number>} */
  const excluded = {};
  /** @type {Record<string, any>} */
  const unscheduled = {};
  let eligible = 0, joined = 0, deployedJoined = 0;
  const compared = ordered.length > 0 && ordered.every(f => typeof f.deployedJoined === 'number');
  for (const f of ordered) {
    eligible += f.eligible; joined += f.joined;
    if (compared) deployedJoined += f.deployedJoined;
    for (const [trip, u] of Object.entries(f.unscheduled ?? {})) {
      const t = unscheduled[trip] ??= { trip, route: u.route, reports: 0, startDates: [], first: u.first, last: u.last };
      t.reports += u.reports; t.first = Math.min(t.first, u.first); t.last = Math.max(t.last, u.last);
      for (const d of u.startDates) if (!t.startDates.includes(d)) t.startDates.push(d);
    }
    for (const [route, v] of Object.entries(f.routes)) {
      const c = routes[route] ??= { eligible: 0, joined: 0 };
      c.eligible += v.eligible; c.joined += v.joined;
    }
    for (const [reason, n] of Object.entries(f.excluded)) excluded[reason] = (excluded[reason] ?? 0) + n;
  }
  const first = ordered[0]?.at ?? null, last = ordered.at(-1)?.at ?? null;
  const share = eligible ? joined / eligible : null, reasons = [];
  if (ordered.length < JOIN_GATE.frames) reasons.push('too-few-frames');
  if (first === null || last - first < JOIN_GATE.spanSeconds) reasons.push('observation-span-too-short');
  if (last === null || nowSec - last > JOIN_GATE.latestAgeSeconds || last > nowSec + 30) reasons.push('latest-frame-not-current');
  if (eligible < JOIN_GATE.observations) reasons.push('too-few-observations');
  if (share === null || share < JOIN_GATE.overall) reasons.push('overall-join-below-98-percent');
  for (const [route, c] of Object.entries(routes)) {
    c.share = c.eligible ? c.joined / c.eligible : null;
    if (c.eligible >= JOIN_GATE.routeObservations && c.share < JOIN_GATE.route) reasons.push(`route-join-below-95-percent:${route}`);
  }
  // Reports of trips the source never published: out of every denominator, counted, listed, and bounded.
  const unscheduledReports = excluded.sourceUnscheduled ?? 0;
  const unscheduledShare = eligible + unscheduledReports ? unscheduledReports / (eligible + unscheduledReports) : 0;
  if (unscheduledShare > JOIN_GATE.sourceUnscheduledMax) reasons.push('source-unscheduled-above-5-percent');
  const sourceUnscheduled = { reports: unscheduledReports, share: unscheduledShare,
    trips: Object.values(unscheduled).sort((a, b) => b.reports - a.reports || a.trip.localeCompare(b.trip)).slice(0, 50)
      .map(t => ({ ...t, startDates: [...t.startDates].sort(), first: new Date(t.first * 1000).toISOString(), last: new Date(t.last * 1000).toISOString() })) };
  // With a release deployed, the candidate may not join the same reports worse than the deployed index does.
  const deployed = compared ? { joined: deployedJoined, share: eligible ? deployedJoined / eligible : null } : null;
  if (deployed && share !== null && deployed.share !== null && share < deployed.share - JOIN_GATE.deployedMargin) reasons.push('joins-worse-than-deployed');
  const report = { version: 1, pass: reasons.length === 0, reasons, frames: ordered.length, first, last, eligible, joined, share, routes, excluded,
    sourceUnscheduled, deployed, thresholds: JOIN_GATE };
  return { ...report, outcome: outcomeOf(report) };
}

/** The batches whose two minutes overlap [since, until] (seconds), by key; anything else under the prefix is ignored. */
export function batchesInWindow(items, since, until) {
  const out = [];
  for (const item of items) {
    const m = BATCH.exec(item.key ?? '');
    if (!m) continue;
    const at = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000;
    if (at + BATCH_SECONDS <= since || at > until) continue;
    out.push({ ...item, at });
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** The raw frames of one gzip batch (records [u32 jsonLen][JSON][u32 rawLen][raw], big-endian; a 304 has no raw). */
export function batchFrames(gz) {
  const bytes = gunzipSync(gz), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), frames = [];
  let at = 0;
  while (at < bytes.byteLength) {
    if (at + 4 > bytes.byteLength) throw new Error('truncated record');
    const jsonLength = view.getUint32(at);
    at += 4 + jsonLength;
    if (at + 4 > bytes.byteLength) throw new Error('truncated record');
    const rawLength = view.getUint32(at);
    if (at + 4 + rawLength > bytes.byteLength) throw new Error('truncated record');
    if (rawLength > 0) frames.push(bytes.subarray(at + 4, at + 4 + rawLength));
    at += 4 + rawLength;
  }
  return frames;
}

/** One frame per minute (its latest) within [since, until], by the frame's own header time. */
export function sampleFrames(frames, since, until) {
  const minutes = new Map();
  for (const frame of frames) {
    if (!Number.isFinite(frame.at) || frame.at < since || frame.at > until) continue;
    const minute = Math.floor(frame.at / 60), old = minutes.get(minute);
    if (!old || frame.at > old.at) minutes.set(minute, frame);
  }
  return [...minutes.values()].sort((a, b) => a.at - b.at);
}

/** The production adapter: the native `cf` on the account the runner configured, never a guessed one; or an
 *  isolated instance (cfa) on its own login's account, with no CLOUDFLARE_* variable. */
export function cf(args, binary = false, bin = 'cf') {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? '';
  if (!isolatedInstance(bin) && !/^[a-f0-9]{32}$/.test(account)) throw new GateError('unavailable', 'no-cloudflare-account');
  const p = spawnSync(bin, args, { cwd: ROOT, env: cfCallEnv(bin, account || null), timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  if (p.error || p.status !== 0) {
    const auth = !p.error && isAuthFailure(p.stderr?.toString('utf8') ?? '');
    throw new GateError('unavailable', `cloudflare-${auth ? 'auth' : 'read'}-failed:${args.slice(0, 3).join('-')}`);
  }
  try { return binary ? p.stdout : JSON.parse(p.stdout.toString('utf8')); }
  catch { throw new GateError('unavailable', `cloudflare-read-unparsable:${args.slice(0, 3).join('-')}`); }
}

async function runtime() {
  const result = await build({ stdin: { contents: "export {decodeTripIndex} from './shared/motion/trips.ts'; export {inDepot} from './shared/motion/depots.ts';", resolveDir: ROOT }, bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
}

/** The candidate's own files, read and cross-checked; any failure is the candidate's (candidate-inconsistent). */
async function candidateOf(root) {
  let release, bytes;
  try {
    release = JSON.parse(await readFile(resolve(root, 'app/public/data/transit-release.json'), 'utf8'));
    bytes = await readFile(resolve(root, 'app/public/data/zet-trips.json'));
  } catch (error) { throw new GateError('candidate-inconsistent', `candidate-unreadable:${error instanceof Error ? error.message : String(error)}`); }
  if (createHash('sha256').update(bytes).digest('hex') !== release?.motion?.tripsSha256) throw new GateError('candidate-inconsistent', 'candidate-trip-index-hash-mismatch');
  const { decodeTripIndex, inDepot } = await runtime();
  let index;
  try { index = decodeTripIndex(JSON.parse(bytes.toString('utf8'))); }
  catch (error) { throw new GateError('candidate-inconsistent', `candidate-trip-index-invalid:${error instanceof Error ? error.message : String(error)}`); }
  if (index.feedVersion !== release.feedVersion) throw new GateError('candidate-inconsistent', 'candidate-feed-version-mismatch');
  return { release, index, inDepot };
}

/** The trip ids of the candidate's own source archive (trips.txt), after checking it IS that archive. */
async function sourceTrips(path, release) {
  let bytes;
  try { bytes = new Uint8Array(await readFile(path)); }
  catch (error) { throw new GateError('usage', `source-unreadable:${error instanceof Error ? error.message : String(error)}`); }
  if (createHash('sha256').update(bytes).digest('hex') !== release.sourceZipSha256) throw new GateError('usage', 'source-archive-is-not-the-candidates');
  try {
    const entry = readZipEntries(bytes).find(e => e.name === 'trips.txt' || e.name.endsWith('/trips.txt'));
    if (!entry) throw new Error('no trips.txt');
    const rows = parseCsv(new TextDecoder('utf-8').decode(extractEntry(bytes, entry)));
    const column = rows[0].indexOf('trip_id');
    if (column < 0) throw new Error('no trip_id column');
    return new Set(rows.slice(1).map(r => (r[column] ?? '').trim()).filter(Boolean));
  } catch (error) { throw new GateError('candidate-inconsistent', `source-trips-unreadable:${error instanceof Error ? error.message : String(error)}`); }
}

/** The release the managed clone's HEAD (main, what is deployed) carries, or null when none is: the first activation,
 *  or a checkout that is no git work tree. Its trip index is what the candidate is compared with. */
async function deployedOf(root) {
  const show = (path) => {
    const p = spawnSync('git', ['-C', root, 'show', `HEAD:${path}`], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
    return p.status === 0 ? p.stdout : null;
  };
  const manifest = show('app/public/data/transit-release.json');
  if (manifest === null) return null;
  const trips = show('app/public/data/zet-trips.json');
  const { decodeTripIndex } = await runtime();
  try {
    const release = JSON.parse(manifest.toString('utf8'));
    return { releaseId: release.releaseId ?? null, index: decodeTripIndex(JSON.parse(trips.toString('utf8'))) };
  } catch (error) { throw new GateError('unavailable', `deployed-release-unreadable:${error instanceof Error ? error.message : String(error)}`); }
}

/** Recorded frames read and graded; a frame that cannot be read or decoded is unavailable evidence. */
function graded(read, index, inDepot, grading = {}) {
  try { return gradeFrame(read(), index.tripsById, inDepot, grading); }
  catch (error) { throw new GateError('unavailable', `recording-unreadable:${error instanceof Error ? error.message : String(error)}`); }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const root = deps.root ?? ROOT, clock = deps.clock ?? (() => Date.now() / 1000);
  const options = { frames: null, report: '.cache/transit-join-report.json', now: new Date(clock() * 1000).toISOString(), source: null, cf: null };
  for (let i = 0; i < argv.length; i += 2) {
    const key = { '--frames': 'frames', '--report': 'report', '--now': 'now', '--source': 'source', '--cf': 'cf' }[argv[i]];
    if (!key || !argv[i + 1]) throw new GateError('usage', 'usage: check-transit-joins.mjs [--source <the candidate\'s source zip>] [--frames <private directory>] [--report <file>] [--now <ISO instant>] [--cf <bin>]');
    options[key] = argv[i + 1];
  }
  let bin;
  try { bin = resolveCfBin(options.cf, deps.env ?? process.env); } catch (error) { throw new GateError('usage', `--cf: ${error instanceof Error ? error.message : String(error)}`); }
  const cfRead = deps.cf ?? ((args, binary) => cf(args, binary, bin));
  const nowSec = Math.floor(Date.parse(options.now) / 1000);
  if (!Number.isFinite(nowSec)) throw new GateError('usage', 'invalid-check-clock');
  const { release, index, inDepot } = await candidateOf(root);
  const source = options.source ? await sourceTrips(resolve(options.source), release) : null;
  const deployedRelease = await deployedOf(root);
  const grading = { source, deployed: deployedRelease?.index.tripsById ?? null };
  const since = Math.max(nowSec - 3600, Math.floor(Date.parse(release.builtAt) / 1000));
  const frames = [];
  let listedAtSec = null;
  if (options.frames) {
    const dir = resolve(options.frames);
    let files;
    try { files = (await readdir(dir)).filter(f => f.endsWith('.pb')).sort(); }
    catch (error) { throw new GateError('unavailable', `recordings-unreadable:${error instanceof Error ? error.message : String(error)}`); }
    for (const file of files) {
      let feed;
      try { feed = Gtfs.transit_realtime.FeedMessage.decode(await readFile(resolve(dir, file))); }
      catch (error) { throw new GateError('unavailable', `recording-unreadable:${file}`); }
      const at = Number(feed.header?.timestamp);
      if (at >= since && at <= nowSec) frames.push(graded(() => feed, index, inDepot, grading));
    }
  } else {
    const items = [];
    const from = since - BATCH_SECONDS;  // the batch that holds `since` started up to two minutes before it
    const ymd = (t) => new Date(t * 1000).toISOString().slice(0, 10).replaceAll('-', '/');
    for (const day of new Set([ymd(from), ymd(nowSec)])) {
      const prefix = `zet-rt/v2/${day}/`;
      let after = day === ymd(from) ? prefix + new Date(from * 1000).toISOString().slice(11, 16).replace(':', '') : prefix;
      for (let page = 0; page < 12; page++) {
        const list = cfRead(['r2', 'objects', 'list', '--bucket-name', BUCKET, '--prefix', prefix, '--start-after', after, '--per-page', '1000']);
        if (!Array.isArray(list)) throw new GateError('unavailable', 'invalid-recording-list');
        items.push(...list);
        if (list.length < 1000) break;
        const next = list.at(-1)?.key;
        if (typeof next !== 'string' || next <= after) throw new GateError('unavailable', 'recording-list-cursor-stalled');
        after = next;
        if (page === 11) throw new GateError('unavailable', 'recording-list-page-limit');
      }
    }
    listedAtSec = argv.includes('--now') ? nowSec : Math.floor(clock());
    const decoded = [];
    for (const item of batchesInWindow(items, since, nowSec)) {
      const started = Date.now();
      const body = cfRead(['r2', 'objects', 'get', item.key, '--bucket-name', BUCKET], true);
      if (body.length !== item.size) throw new GateError('unavailable', 'recording-size-mismatch');
      let raws;
      try { raws = batchFrames(body); }
      catch { throw new GateError('unavailable', `recording-unreadable:${item.key}`); }
      for (const raw of raws) {
        let feed;
        try { feed = Gtfs.transit_realtime.FeedMessage.decode(raw); }
        catch { throw new GateError('unavailable', `recording-unreadable:${item.key}`); }
        decoded.push({ at: Number(feed.header?.timestamp), feed });
      }
      // Leave room for other account API reads.
      if (!deps.cf) await new Promise(done => setTimeout(done, Math.max(0, 1200 - (Date.now() - started))));
    }
    for (const { feed } of sampleFrames(decoded, since, nowSec)) frames.push(graded(() => feed, index, inDepot, grading));
  }
  // Recordings from R2: freshness at the listing, against the batch boundary; recorded frames: at the given clock.
  const checkedAtSec = listedAtSec !== null ? freshnessClock(listedAtSec) : argv.includes('--now') ? nowSec : Math.floor(clock());
  const assessed = assessJoins(frames, checkedAtSec);
  const report = { ...assessed, ...(assessed.deployed ? { deployed: { releaseId: deployedRelease.releaseId, ...assessed.deployed } } : {}),
    sourceArchive: source ? release.sourceZipSha256 : null, releaseId: release.releaseId, feedVersion: release.feedVersion,
    checkedAt: new Date(checkedAtSec * 1000).toISOString(), ...(listedAtSec !== null ? { listedAt: new Date(listedAtSec * 1000).toISOString() } : {}), source: options.frames ? 'private-recordings' : 'production-recordings' };
  const file = resolve(root, options.report);
  await mkdir(dirname(file), { recursive: true }); await writeFile(file, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
  return report;
}

/** main as a process: one JSON report on stdout and the exit code of its outcome (JOIN_EXIT). Anything that is
 *  not a GateError is unexplained, and so unavailable evidence, never a demonstrated candidate defect. */
export async function run(argv = process.argv.slice(2), deps = {}) {
  try {
    const report = await main(argv, deps);
    return { code: JOIN_EXIT[report.outcome], report };
  } catch (error) {
    const outcome = error instanceof GateError ? error.outcome : 'unavailable';
    const reason = error instanceof Error ? error.message : String(error);
    const report = { version: 1, pass: false, outcome, reason };
    console.log(JSON.stringify(report));
    console.error(reason);
    return { code: JOIN_EXIT[outcome], report };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run().then(({ code }) => { process.exitCode = code; });
}
