#!/usr/bin/env node
// Cloudflare's build command (Workers Builds, settings of the Worker `kajima`):
//
//   node scripts/ci-release.mjs        then the deploy command, `npx wrangler deploy`, which builds the app itself
//
// Puts a fresh ZET timetable release in place before every deploy, with nobody's help and no machine of ours:
//
//   1. look at ZET's newest archive. It is used once its timetable has started and the vehicles on the road match it at
//      least as well as the live release; otherwise the archive the live release was cut from (kept in R2) is used.
//   2. cut the release (scripts/build-transit-release.mjs --tolerant). If ZET's newest file cannot be cut, the last
//      confirmed one is. A code push reuses the live release's cut time while that has REUSE_DAYS left, so the release
//      and its files stay the same ones.
//   3. check it, upload its departure files to R2, and only then let the deploy run.
//
// Exit 1 means nothing usable could be cut: Workers Builds then never deploys, and the live version stays as it is.
// What was seen and decided goes to transit/builds/last.json (shared/transit-builds.ts) for the Worker, which starts
// these builds, watches the result in production, and confirms or rejects it.
//
// Generated files are written over the committed copies in the build's own checkout; nothing is committed. The copies
// in git are test data.
//
// Outside Workers Builds it refuses to run, except as a rehearsal: --store <dir> keeps "R2" in a local folder.
// TRANSIT_ARCHIVE_URL (a build variable) names another archive address, for rehearsing a bad ZET file.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { calendarCoverage, feedVersionOfZip, MANIFEST_PATH, MOTION_ARTEFACTS } from './build-transit-release.mjs';
import { gradeFrame } from './check-transit-joins.mjs';
import { GTFS_URL, extractEntry, parseCsv, readZipEntries } from './gtfs-routes.mjs';
import { zagrebDayKey } from './gtfs-lastrun.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const DAY_MS = 86_400_000;
const BUCKET = 'kajima-maps';
const RT_URL = 'https://www.zet.hr/gtfs-rt-protobuf';
/** A rebuild of the live release keeps its cut time while its departures still cover this many days. */
export const REUSE_DAYS = 10;
/** Reports needed before a comparison with the vehicles on the road says anything. */
export const MIN_REPORTS = 30;
/** How much worse, as a share of the reports, the new archive may match than the live release. */
export const MATCH_MARGIN = 0.005;
/** Cloudflare refuses a static file over 25 MiB, and with it the whole deploy. */
export const MAX_ASSET_BYTES = 25 * 1024 * 1024;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const md5 = (bytes) => createHash('md5').update(bytes).digest('hex');
const messageOf = (error) => (error instanceof Error ? error.message : String(error)).slice(0, 2000);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function attempt(times, waitMs, work) {
  for (let i = 1; ; i++) {
    try { return await work(); } catch (error) {
      if (i >= times) throw error;
      await sleep(waitMs * i);
    }
  }
}
/** `work` over every item, `lanes` at a time. */
async function each(items, lanes, work) {
  const queue = [...items];
  await Promise.all(Array.from({ length: lanes }, async () => { while (queue.length) await work(queue.shift()); }));
}

// ---------------------------------------------------------------------------
// What the archive itself says.

/** The first Zagreb day an archive is meant for: feed_info's feed_start_date, or the first day with service if later or alone. */
export function startsOn(zip) {
  const first = calendarCoverage(zip).start;
  const entry = readZipEntries(zip).find((e) => e.name === 'feed_info.txt' || e.name.endsWith('/feed_info.txt'));
  const rows = entry ? parseCsv(new TextDecoder().decode(extractEntry(zip, entry))) : [];
  const stated = /^(\d{4})(\d{2})(\d{2})$/.exec((rows[1]?.[rows[0]?.indexOf('feed_start_date')] ?? '').trim());
  const day = stated ? `${stated[1]}-${stated[2]}-${stated[3]}` : first;
  return day > first ? day : first;
}
export function tripIdsOf(zip) {
  const entry = readZipEntries(zip).find((e) => e.name === 'trips.txt' || e.name.endsWith('/trips.txt'));
  if (!entry) throw new Error('no trips.txt in the archive');
  const rows = parseCsv(new TextDecoder().decode(extractEntry(zip, entry)));
  const at = rows[0].indexOf('trip_id');
  if (at === -1) throw new Error('trips.txt lacks trip_id');
  return new Set(rows.slice(1).map((r) => (r[at] ?? '').trim()).filter(Boolean));
}

// ---------------------------------------------------------------------------
// Decisions, pure.

/** The share of the same live reports two sets of trips know. */
export function compareLive(frames, candidate, live, inDepot = () => false) {
  let reports = 0, candidateJoined = 0, liveJoined = 0;
  for (const frame of frames) {
    const graded = gradeFrame(frame, candidate, inDepot, { deployed: live });
    reports += graded.eligible; candidateJoined += graded.joined; liveJoined += graded.deployedJoined;
  }
  return { reports, candidate: reports ? candidateJoined / reports : null, live: reports ? liveJoined / reports : null };
}

/** Whether ZET's newest archive is this build's: {decision, reason}, `used` when it is. `compare` is called only when it matters. */
export async function judgeUpstream({ sha, starts, today, liveSha, rejected, compare }) {
  // A rejected file is not used again even while it is the live one: that is what this build is replacing.
  const turnedDown = rejected.find((r) => r.sha256 === sha);
  if (turnedDown) return { decision: 'rejected', reason: turnedDown.reason };
  if (sha === liveSha) return { decision: 'same', reason: null };
  if (starts > today) return { decision: 'waiting', reason: `its timetable starts on ${starts}` };
  const seen = await compare();
  if (seen.reports < MIN_REPORTS) {
    // Nothing on the road to compare with (night, or ZET's live data is down): wait, but not past its first full day.
    if (today > starts) return { decision: 'used', reason: `in force since ${starts}; only ${seen.reports} live reports to compare` };
    return { decision: 'unproven', reason: `only ${seen.reports} live reports to compare` };
  }
  const shares = `${(seen.candidate * 100).toFixed(1)} % of ${seen.reports} live reports match it, ${(seen.live * 100).toFixed(1)} % match the live release`;
  return seen.candidate >= seen.live - MATCH_MARGIN ? { decision: 'used', reason: shares } : { decision: 'worse', reason: shares };
}

/** The clock a release from `source` is cut at: the live release's own while it has enough days left, else now. */
export function cutTime(source, live, nowMs) {
  const reusable = live && live.sourceZipSha256 === source.sha256 && live.builtAt === source.builtAt
    && Date.parse(live.departures.validUntil) - nowMs >= REUSE_DAYS * DAY_MS && Number.isFinite(Date.parse(live.zet.fetchedAt));
  return reusable ? live.zet.fetchedAt : new Date(nowMs).toISOString();
}

// ---------------------------------------------------------------------------
// The run.

/**
 * @param {{ now: () => number, log: (line: string) => void, env: Record<string, string | undefined>, shared: any,
 *   store: { get(key: string): Promise<Uint8Array | null>, put(key: string, body: Uint8Array | string, type?: string): Promise<void>,
 *     list(prefix: string): Promise<Map<string, { size: number, etag: string }>>, remove(key: string): Promise<void> },
 *   zet: { archive(): Promise<{ bytes: Uint8Array, lastModified: string | null }>, frames(): Promise<any[]> },
 *   live: { json(path: string): Promise<any>, text(path: string): Promise<string> },
 *   prepare(liveCrossings: string | null): Promise<void>,
 *   cut(args: { bytes: Uint8Array, builtAt: string, cutAt: string }): Promise<{ manifest: any, objects: { key: string, sha256: string, bytes: number, body(): Promise<Uint8Array> }[], relaxed: { kind: string, detail: string }[] }>,
 *   check(): Promise<void>, builtTrips(): Promise<{ has(id: string): boolean }> }} deps
 */
export async function run(deps) {
  const { log, shared, store, env } = deps;
  const startedAt = new Date(deps.now()).toISOString();
  const errors = [];
  const upstream = { decision: 'unavailable', sha256: null, feedVersion: null, lastModified: null, startsOn: null, reason: null };
  const readJson = async (key) => { const body = await store.get(key); return body === null ? null : JSON.parse(new TextDecoder().decode(body)); };
  const status = (outcome, release, relaxed) => ({
    schema: 1, buildId: env.WORKERS_CI_BUILD_UUID ?? null, commit: env.WORKERS_CI_COMMIT_SHA ?? null, startedAt, finishedAt: new Date(deps.now()).toISOString(),
    outcome, upstream, release, relaxed, errors: errors.map((e) => e.slice(0, 2000)),
  });

  try {
    const [confirmedRaw, rejectedRaw, keptRaw] = await Promise.all([readJson(shared.CONFIRMED_KEY), readJson(shared.REJECTED_KEY), readJson(shared.SOURCE_INDEX_KEY)]);
    const confirmed = shared.decodeConfirmed(confirmedRaw), rejected = shared.decodeRejected(rejectedRaw), kept = shared.decodeKeptSources(keptRaw);

    // The live release is what a new one must not be worse than, and where crossing ids carry over from.
    let live = null, liveCrossings = null;
    try {
      live = shared.decodeTransitRelease(await deps.live.json('/data/transit-release.json'));
      liveCrossings = await deps.live.text('/data/zet-crossings.json');
    } catch (error) { log(`The live release could not be read (${messageOf(error)}): the committed one stands in for the crossings' ids`); }
    log(live ? `Live: ${live.releaseId}, departures until ${live.departures.validUntil}` : 'Live: unknown');

    let archive = null;
    try {
      archive = await deps.zet.archive();
      const sha = sha256(archive.bytes);
      const modified = Date.parse(archive.lastModified ?? '');
      const lastModified = Number.isFinite(modified) ? new Date(Math.min(modified, deps.now())).toISOString() : null;
      Object.assign(upstream, { decision: 'failed', sha256: sha, lastModified });
      upstream.feedVersion = feedVersionOfZip(archive.bytes);
      upstream.startsOn = startsOn(archive.bytes);
      Object.assign(upstream, await judgeUpstream({
        sha, starts: upstream.startsOn, today: zagrebDayKey(new Date(deps.now())), liveSha: live?.sourceZipSha256 ?? null, rejected,
        compare: async () => {
          const frames = await deps.zet.frames().catch((error) => { log(`No live vehicles: ${messageOf(error)}`); return []; });
          archive.frames = frames;
          const liveTrips = live ? shared.decodeTripIndex(await deps.live.json('/data/zet-trips.json')).tripsById : new Set();
          return compareLive(frames, tripIdsOf(archive.bytes), liveTrips, shared.inDepot);
        },
      }));
    } catch (error) {
      upstream.reason = messageOf(error);
      errors.push(`ZET's newest archive: ${messageOf(error)}`);
    }
    log(`ZET's newest archive ${upstream.feedVersion ?? '?'} (${upstream.lastModified ?? 'no date'}): ${upstream.decision}${upstream.reason ? `, ${upstream.reason}` : ''}`);

    // In order: ZET's newest when it is this build's, then the last file known to work.
    const sources = [];
    if (upstream.decision === 'used' || upstream.decision === 'same') {
      const builtAt = upstream.decision === 'same' ? live.builtAt : upstream.lastModified ?? startedAt;
      sources.push({ sha256: upstream.sha256, builtAt, bytes: archive.bytes, origin: 'upstream' });
    }
    const isRejected = (sha) => rejected.some((r) => r.sha256 === sha);
    for (const known of [confirmed && { sha256: confirmed.sourceSha256, builtAt: confirmed.builtAt }, live && { sha256: live.sourceZipSha256, builtAt: live.builtAt }]) {
      if (known && !isRejected(known.sha256) && !sources.some((s) => s.sha256 === known.sha256)) sources.push({ ...known, bytes: null, origin: 'kept' });
    }

    for (const source of sources) {
      try {
        source.bytes ??= await store.get(shared.sourceKey(source.sha256));
        if (source.bytes === null) throw new Error('its archive is not in R2');
        if (sha256(source.bytes) !== source.sha256) throw new Error('its archive in R2 has other bytes');
        const cutAt = cutTime(source, live, deps.now());
        log(`Cutting from ${source.origin === 'kept' ? 'the kept' : "ZET's"} archive ${source.sha256.slice(0, 12)}, departures from ${cutAt}`);
        await deps.prepare(liveCrossings);
        const { manifest, objects, relaxed } = await deps.cut({ bytes: source.bytes, builtAt: source.builtAt, cutAt });
        await deps.check();
        if (archive?.frames?.length && source.origin === 'upstream') {
          // The archive knew these vehicles; the index cut from it must too.
          const built = compareLive(archive.frames, await deps.builtTrips(), tripIdsOf(source.bytes), shared.inDepot);
          if (built.reports >= MIN_REPORTS && built.candidate < built.live - MATCH_MARGIN) throw new Error(`the built index matches ${(built.candidate * 100).toFixed(1)} % of live reports, its own archive ${(built.live * 100).toFixed(1)} %`);
        }
        await publish({ store, shared, log, readJson, source, manifest, objects, kept, confirmed, live, at: startedAt });
        const release = { releaseId: manifest.releaseId, feedVersion: manifest.feedVersion, sourceSha256: source.sha256, builtAt: manifest.builtAt, cutAt, validUntil: manifest.departures.validUntil, origin: source.origin };
        await store.put(shared.BUILD_STATUS_KEY, JSON.stringify(status('released', release, relaxed), null, 1) + '\n');
        log(`Release ${release.releaseId} is ready to deploy; departures until ${release.validUntil}${relaxed.length ? `; ${relaxed.length} fix(es) left out or let pass` : ''}`);
        return { ok: true, release, upstream, relaxed, errors };
      } catch (error) {
        errors.push(`${source.origin} archive ${source.sha256.slice(0, 12)}: ${messageOf(error)}`);
        if (source.origin === 'upstream') Object.assign(upstream, { decision: 'failed', reason: messageOf(error) });
        log(`No release from it: ${messageOf(error)}`);
      }
    }
    if (sources.length === 0) errors.push('no archive to cut a release from');
  } catch (error) {
    errors.push(messageOf(error));
  }
  await Promise.resolve(store.put(shared.BUILD_STATUS_KEY, JSON.stringify(status('failed', null, []), null, 1) + '\n')).catch((error) => log(`The build status could not be written: ${messageOf(error)}`));
  return { ok: false, release: null, upstream, relaxed: [], errors };
}

/** Everything the deployed manifest will name, in R2 before it is deployed. The release is registered first, so the
 *  Worker's cleanup never sees a file it does not know the owner of. */
async function publish({ store, shared, log, readJson, source, manifest, objects, kept, confirmed, live, at }) {
  const registry = await readJson(shared.RETAINED_RELEASES_KEY) ?? { schema: 1, releases: [] };
  shared.decodeRetainedReleases(registry);
  if (!registry.releases.some((r) => r.releaseId === manifest.releaseId)) {
    registry.releases.push({ releaseId: manifest.releaseId, createdAt: at, chunks: [...new Set(objects.map((o) => o.sha256))] });
    shared.decodeRetainedReleases(registry);
    await store.put(shared.RETAINED_RELEASES_KEY, JSON.stringify(registry, null, 1) + '\n');
  }
  const stored = await store.list(`${shared.CITY_PREFIX}chunks/`);
  let uploaded = 0;
  await each(objects, 8, async (object) => {
    const body = await object.body();
    if (sha256(body) !== object.sha256) throw new Error(`${object.key} is not what its name says`);
    const there = stored.get(object.key);
    if (there && there.size === body.byteLength && there.etag === md5(body)) return;
    await store.put(object.key, body);
    uploaded++;
  });
  await store.put(`transit/releases/manifests/${manifest.releaseId}.json`, shared.encodeTransitRelease(manifest));

  let sources = kept.filter((s) => s.sha256 !== source.sha256);
  const known = kept.find((s) => s.sha256 === source.sha256);
  if (!known) await store.put(shared.sourceKey(source.sha256), source.bytes, 'application/zip');
  sources.push(known ?? { sha256: source.sha256, feedVersion: manifest.feedVersion, builtAt: source.builtAt, bytes: source.bytes.byteLength, firstSeenAt: at });
  // Never the ones a next build may fall back to, however old.
  const needed = new Set([source.sha256, confirmed?.sourceSha256, live?.sourceZipSha256]);
  const spare = sources.filter((s) => !needed.has(s.sha256)).sort((a, b) => Date.parse(b.firstSeenAt) - Date.parse(a.firstSeenAt));
  const gone = new Set(spare.slice(Math.max(0, shared.KEPT_SOURCES - (sources.length - spare.length))).map((s) => s.sha256));
  sources = sources.filter((s) => !gone.has(s.sha256));
  await store.put(shared.SOURCE_INDEX_KEY, JSON.stringify({ schema: 1, sources }, null, 1) + '\n');
  for (const sha of gone) await store.remove(shared.sourceKey(sha));
  log(`R2: ${uploaded} of ${objects.length} departure files uploaded, ${sources.length} ZET archives kept`);
}

// ---------------------------------------------------------------------------
// The real world.

/** R2 through Cloudflare's API, with the token Workers Builds gives the build. */
export function r2Store({ base, account, token, bucket = BUCKET, fetchImpl = fetch }) {
  const root = `${base}/accounts/${account}/r2/buckets/${bucket}/objects`;
  const call = (path, init = {}) => attempt(4, 1500, async () => {
    const response = await fetchImpl(root + path, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers }, signal: AbortSignal.timeout(120_000) });
    if (response.status === 404 && (init.method ?? 'GET') === 'GET') return null;
    if (!response.ok) throw new Error(`R2 ${init.method ?? 'GET'} ${path.split('?')[0]}: HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  });
  const at = (key) => '/' + key.split('/').map(encodeURIComponent).join('/');
  return {
    get: (key) => call(at(key)),
    async put(key, body, type = 'application/json') {
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
      const immutable = key.includes('/chunks/') ? { 'cache-control': 'public, max-age=31536000, immutable' } : {};
      await call(at(key), { method: 'PUT', body: bytes, headers: { 'content-type': type, ...immutable } });
    },
    async list(prefix) {
      const found = new Map();
      for (let cursor = ''; ;) {
        const page = await call(`?prefix=${encodeURIComponent(prefix)}&per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        const { result, result_info: info } = JSON.parse(new TextDecoder().decode(page));
        for (const o of result ?? []) found.set(o.key, { size: Number(o.size), etag: String(o.etag).replaceAll('"', '') });
        if (!info?.is_truncated || !info.cursor) return found;
        cursor = info.cursor;
      }
    },
    remove: async (key) => { await call(at(key), { method: 'DELETE' }); },
  };
}

/** The same in a local folder, for rehearsals. */
export function folderStore(dir) {
  const at = (key) => join(dir, key);
  return {
    get: (key) => readFile(at(key)).then((b) => new Uint8Array(b), (error) => (error.code === 'ENOENT' ? null : Promise.reject(error))),
    async put(key, body) { await mkdir(dirname(at(key)), { recursive: true }); await writeFile(at(key), body); },
    async list(prefix) {
      const names = await readdir(at(prefix)).catch(() => []);
      return new Map(await Promise.all(names.map(async (n) => { const b = await readFile(at(prefix + n)); return [prefix + n, { size: b.byteLength, etag: md5(b) }]; })));
    },
    remove: (key) => rm(at(key), { force: true }),
  };
}

const { userAgent } = JSON.parse(await readFile(resolve(ROOT, 'shared/site.json'), 'utf8'));
async function get(url, seconds = 60) {
  return attempt(3, 3000, async () => {
    const response = await fetch(url, { headers: { 'user-agent': userAgent }, redirect: 'follow', signal: AbortSignal.timeout(seconds * 1000) });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return { bytes: new Uint8Array(await response.arrayBuffer()), lastModified: response.headers.get('last-modified') };
  });
}

async function sharedModules() {
  const { build } = await import('esbuild');
  const out = await build({
    stdin: { resolveDir: ROOT, loader: 'ts', contents: [
      "export * from './shared/transit-builds.ts';", "export * from './shared/transit-release.ts';",
      "export { decodeTripIndex } from './shared/motion/trips.ts';", "export { inDepot } from './shared/motion/depots.ts';",
      "export { CITY_PREFIX } from './worker/city/catalogue.ts';", "export { RETAINED_RELEASES_KEY } from './worker/city/transit-release.ts';",
    ].join('\n') },
    bundle: true, platform: 'node', format: 'esm', target: 'node22', write: false, logLevel: 'silent',
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

/** A script of this repo in its own process, its output passed on. */
function node(args) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'inherit', 'pipe'] });
    let tail = '';
    child.stderr.on('data', (chunk) => { process.stderr.write(chunk); tail = (tail + chunk).slice(-1500); });
    child.on('error', fail);
    child.on('close', (code) => (code === 0 ? done() : fail(new Error(tail.trim() || `${args[0]} exited with ${code}`))));
  });
}

async function largestAssets(dir) {
  const files = await readdir(dir, { recursive: true, withFileTypes: true });
  const sizes = await Promise.all(files.filter((f) => f.isFile()).map(async (f) => ({ file: join(f.parentPath, f.name), bytes: (await stat(join(f.parentPath, f.name))).size })));
  return sizes.filter((f) => f.bytes > MAX_ASSET_BYTES);
}

async function realDeps(env, storeDir) {
  const shared = await sharedModules();
  const site = JSON.parse(await readFile(resolve(ROOT, 'shared/site.json'), 'utf8'));
  const origin = `https://${site.host}`;
  const work = await mkdtemp(join(tmpdir(), 'ci-release-'));
  const readBuilt = async (path) => JSON.parse(await readFile(resolve(ROOT, path), 'utf8'));
  return {
    now: () => Date.now(), log: (line) => console.log(`[timetable] ${line}`), env, shared,
    store: storeDir ? folderStore(resolve(storeDir)) : r2Store({ base: env.CLOUDFLARE_API_BASE_URL || 'https://api.cloudflare.com/client/v4', account: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN }),
    zet: {
      archive: () => get(env.TRANSIT_ARCHIVE_URL || GTFS_URL, 120),
      async frames() {
        const { default: Gtfs } = await import('gtfs-realtime-bindings');
        const frames = [];
        for (let i = 0; i < 3; i++) {
          if (i) await sleep(15_000);
          frames.push(Gtfs.transit_realtime.FeedMessage.decode((await get(RT_URL, 20)).bytes));
        }
        return frames;
      },
    },
    live: {
      text: async (path) => new TextDecoder().decode((await get(`${origin}${path}`)).bytes),
      json: async (path) => JSON.parse(new TextDecoder().decode((await get(`${origin}${path}`)).bytes)),
    },
    async prepare(liveCrossings) {
      if (liveCrossings !== null) await writeFile(resolve(ROOT, MOTION_ARTEFACTS.crossingsSha256), liveCrossings);
    },
    async cut({ bytes, builtAt, cutAt }) {
      const zip = join(work, 'archive.zip'), report = join(work, 'report.json');
      await writeFile(zip, bytes);
      await node(['scripts/build-transit-release.mjs', '--zip', zip, '--built-at', builtAt, '--now', cutAt, '--tolerant', '--report', report]);
      const { releaseId, stage, relaxed } = JSON.parse(await readFile(report, 'utf8'));
      const manifest = shared.decodeTransitRelease(await readBuilt(MANIFEST_PATH));
      if (manifest.releaseId !== releaseId) throw new Error(`the manifest names ${manifest.releaseId}, the build ${releaseId}`);
      const { objects } = JSON.parse(await readFile(join(stage, 'objects.json'), 'utf8'));
      return { manifest, relaxed, objects: objects.map((o) => ({ ...o, body: async () => new Uint8Array(await readFile(resolve(ROOT, o.file))) })) };
    },
    async check() {
      await node(['scripts/check-artefacts.mjs', '--offline']);
      const over = await largestAssets(resolve(ROOT, 'app/public'));
      if (over.length) throw new Error(`over Cloudflare's 25 MiB for one file: ${over.map((f) => `${f.file} (${(f.bytes / 1048576).toFixed(1)} MiB)`).join(', ')}`);
    },
    builtTrips: async () => shared.decodeTripIndex(await readBuilt(MOTION_ARTEFACTS.tripsSha256)).tripsById,
  };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const at = argv.indexOf('--store');
  const storeDir = at === -1 ? null : argv[at + 1];
  if (at !== -1 && !storeDir) throw new Error('--store needs a folder');
  if (!storeDir) {
    if (env.WORKERS_CI !== '1') throw new Error('This is the Cloudflare build\'s command. For a rehearsal: node scripts/ci-release.mjs --store <folder>');
    if (env.WORKERS_CI_BRANCH && env.WORKERS_CI_BRANCH !== 'main') { console.log(`[timetable] ${env.WORKERS_CI_BRANCH} is not deployed: the committed timetable is used`); return true; }
    if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) throw new Error('The build has no Cloudflare token: departure files cannot be uploaded');
  }
  const result = await run(await realDeps(env, storeDir));
  if (!result.ok) console.error(`[timetable] No usable release; the live version stays. ${result.errors.join(' | ')}`);
  return result.ok;
}

if (typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((ok) => { process.exitCode = ok ? 0 : 1; }, (error) => { console.error(`[timetable] ${messageOf(error)}`); process.exitCode = 1; });
}
