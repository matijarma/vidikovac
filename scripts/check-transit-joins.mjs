#!/usr/bin/env node
// Read-only activation gate: the candidate index must join recent source
// observations. It never treats an old successful build as evidence of a join.
import { spawnSync } from 'node:child_process';
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import Gtfs from 'gtfs-realtime-bindings';

const ROOT = resolve(import.meta.dirname, '..');
const BUCKET = 'vidikovac-feed';
const KEY = /^zet-rt\/\d{4}\/\d{2}\/\d{2}\/\d{6}-(\d+)\.pb$/;
export const JOIN_GATE = { overall: 0.98, route: 0.95, routeObservations: 30, frames: 10, spanSeconds: 600, observations: 100, latestAgeSeconds: 120 };

export function gradeFrame(feed, trips, inDepot = () => false) {
  const at = Number(feed.header?.timestamp);
  if (!Number.isSafeInteger(at) || at <= 0) throw new Error('invalid-frame-header');
  const routes = {}, excluded = { noTrip: 0, stale: 0, future: 0, invalid: 0, depot: 0 };
  let eligible = 0, joined = 0;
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
    eligible++; if (matched) joined++;
    const cell = routes[route] ??= { eligible: 0, joined: 0 };
    cell.eligible++; if (matched) cell.joined++;
  }
  return { at, eligible, joined, routes, excluded };
}

export function assessJoins(frames, nowSec) {
  const unique = new Map(frames.map(f => [f.at, f]));
  const ordered = [...unique.values()].sort((a, b) => a.at - b.at);
  const routes = {}, excluded = {};
  let eligible = 0, joined = 0;
  for (const f of ordered) {
    eligible += f.eligible; joined += f.joined;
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
  return { version: 1, pass: reasons.length === 0, reasons, frames: ordered.length, first, last, eligible, joined, share, routes, excluded, thresholds: JOIN_GATE };
}

export function sampleKeys(items, since, until) {
  const minutes = new Map();
  for (const item of items) {
    const match = KEY.exec(item.key ?? '');
    if (!match) continue;
    const at = Number(match[1]);
    if (at < since || at > until) continue;
    const minute = Math.floor(at / 60), old = minutes.get(minute);
    if (!old || at > old.at) minutes.set(minute, { ...item, at });
  }
  return [...minutes.values()].sort((a, b) => a.at - b.at);
}

function cf(args, binary = false) {
  const p = spawnSync('cf', args, { cwd: ROOT, env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID ?? '8c662765d8a5778fee4feb508fc6832c', CF_QUIET: '1', NO_COLOR: '1' }, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  if (p.error || p.status !== 0) throw new Error(`cloudflare-read-failed:${args.slice(0, 3).join('-')}`);
  return binary ? p.stdout : JSON.parse(p.stdout.toString('utf8'));
}

async function runtime() {
  const result = await build({ stdin: { contents: "export {decodeTripIndex} from './shared/motion/trips.ts'; export {inDepot} from './shared/motion/depots.ts';", resolveDir: ROOT }, bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
}

export async function main(argv = process.argv.slice(2)) {
  const options = { frames: null, report: '.cache/transit-join-report.json', now: new Date().toISOString() };
  for (let i = 0; i < argv.length; i += 2) {
    const key = { '--frames': 'frames', '--report': 'report', '--now': 'now' }[argv[i]];
    if (!key || !argv[i + 1]) throw new Error('usage: check-transit-joins.mjs [--frames <private directory>] [--report <file>] [--now <ISO instant>]');
    options[key] = argv[i + 1];
  }
  const nowSec = Math.floor(Date.parse(options.now) / 1000);
  if (!Number.isFinite(nowSec)) throw new Error('invalid-check-clock');
  const release = JSON.parse(await readFile(resolve(ROOT, 'app/public/data/transit-release.json'), 'utf8'));
  const bytes = await readFile(resolve(ROOT, 'app/public/data/zet-trips.json'));
  if (createHash('sha256').update(bytes).digest('hex') !== release.motion.tripsSha256) throw new Error('candidate-trip-index-hash-mismatch');
  const { decodeTripIndex, inDepot } = await runtime();
  const index = decodeTripIndex(JSON.parse(bytes.toString('utf8')));
  if (index.feedVersion !== release.feedVersion) throw new Error('candidate-feed-version-mismatch');
  const since = Math.max(nowSec - 3600, Math.floor(Date.parse(release.builtAt) / 1000));
  const frames = [];
  if (options.frames) {
    const dir = resolve(options.frames);
    for (const file of (await readdir(dir)).filter(f => f.endsWith('.pb')).sort()) {
      const feed = Gtfs.transit_realtime.FeedMessage.decode(await readFile(resolve(dir, file)));
      const at = Number(feed.header.timestamp);
      if (at >= since && at <= nowSec) frames.push(gradeFrame(feed, index.tripsById, inDepot));
    }
  } else {
    const items = [];
    const days = new Set([since, nowSec].map(t => new Date(t * 1000).toISOString().slice(0, 10).replaceAll('-', '/')));
    for (const day of days) {
      const prefix = `zet-rt/${day}/`;
      const clock = new Date(since * 1000).toISOString().slice(11, 19).replaceAll(':', '');
      let after = day === new Date(since * 1000).toISOString().slice(0, 10).replaceAll('-', '/') ? prefix + clock : prefix;
      for (let page = 0; page < 12; page++) {
        const list = cf(['r2', 'objects', 'list', '--bucket-name', BUCKET, '--prefix', prefix, '--start-after', after, '--per-page', '1000']);
        if (!Array.isArray(list)) throw new Error('invalid-recording-list');
        items.push(...list);
        if (list.length < 1000) break;
        const next = list.at(-1)?.key;
        if (typeof next !== 'string' || next <= after) throw new Error('recording-list-cursor-stalled');
        after = next;
        if (page === 11) throw new Error('recording-list-page-limit');
      }
    }
    for (const item of sampleKeys(items, since, nowSec)) {
      const started = Date.now();
      const body = cf(['r2', 'objects', 'get', item.key, '--bucket-name', BUCKET], true);
      if (body.length !== item.size) throw new Error('recording-size-mismatch');
      const feed = Gtfs.transit_realtime.FeedMessage.decode(body);
      if (Number(feed.header.timestamp) !== item.at) throw new Error('recording-header-mismatch');
      frames.push(gradeFrame(feed, index.tripsById, inDepot));
      // Leave room for the recorder-preservation job and other account API reads.
      await new Promise(done => setTimeout(done, Math.max(0, 1200 - (Date.now() - started))));
    }
  }
  const checkedAtSec = argv.includes('--now') ? nowSec : Math.floor(Date.now() / 1000);
  const report = { ...assessJoins(frames, checkedAtSec), releaseId: release.releaseId, feedVersion: release.feedVersion, checkedAt: new Date(checkedAtSec * 1000).toISOString(), source: options.frames ? 'private-recordings' : 'production-recordings' };
  const file = resolve(ROOT, options.report);
  await mkdir(dirname(file), { recursive: true }); await writeFile(file, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
  if (!report.pass) process.exitCode = 1;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
