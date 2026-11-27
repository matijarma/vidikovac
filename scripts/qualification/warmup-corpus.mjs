#!/usr/bin/env node
// Learner warm-up input (decision D8): one recorded Zagreb service day before
// calibration, replayed by every comparator for learned state only and never
// scored. Offline: it copies preserved recordings into a private corpus
// directory, hashes them and fixes one causal clock per frame.
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Gtfs from 'gtfs-realtime-bindings';
import { readReplayRelease } from './release.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const md5 = bytes => createHash('md5').update(bytes).digest('hex');
const LEGACY = /^zet-rt\/(\d{4})\/(\d{2})\/(\d{2})\/(\d{6})-(\d+)\.pb$/;
/** Service days are 30 hours wide at most: GTFS noon minus 12 h, plus 30 h. */
export const WINDOW_HOURS = 30;

/** One canonical line per frame; the loader recomputes the same digest. */
export const warmupListing = frames => frames.map(f => `${f.sha256}  ${f.key}  ${f.headerSec}  ${f.receivedAtMs}  ${f.clock}\n`).join('');

/** GTFS service-day start in Europe/Zagreb: noon minus twelve elapsed hours. */
export function serviceDayStartMs(date) {
  const noon = Date.parse(date + 'T12:00:00Z');
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Zagreb', hour: '2-digit', hourCycle: 'h23' }).format(noon));
  return noon - (hour - 12) * 3_600_000 - 12 * 3_600_000;
}
function operates(timetable, date) {
  const weekday = new Date(date + 'T12:00:00Z').getUTCDay();
  return Object.values(timetable.services ?? {}).some(s => date in s.exceptions ? s.exceptions[date]
    : date >= s.start && date <= s.end && s.weekdays.includes(weekday));
}
function headerOf(bytes) {
  const t = Gtfs.transit_realtime.FeedMessage.decode(bytes).header?.timestamp;
  const n = t === undefined || t === null ? NaN : Number(t);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
const utcDays = (fromMs, toMs) => {
  const out = [];
  for (let t = Date.parse(new Date(fromMs).toISOString().slice(0, 10) + 'T00:00:00Z'); t < toMs; t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
};

/**
 * Builds <corpus>/warmup/<date>/ from preserved header-only recordings (clock:
 * the R2 upload time in their listing, an upper bound on receipt) and/or a
 * sealed corpus day (receipt frames keep their recorded receipt; legacy
 * recordings fill only headers no receipt frame has). Refuses to overwrite.
 * @param {{ date: string, corpus: string, release: string, recordings?: string | null, listing?: string | null,
 *   overrides?: string | null, sealed?: boolean, allowPartialSeal?: boolean, now?: string }} options
 */
export function buildWarmup({ date, corpus, release, recordings = null, listing = null, overrides = null, sealed = false, allowPartialSeal = false, now = new Date().toISOString() }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date + 'T12:00:00Z').toISOString().slice(0, 10) !== date) throw new Error('invalid-date');
  if (!sealed && !(recordings && listing)) throw new Error('warmup-needs-recordings-and-listing-or-sealed');
  // The owner's dwell defaults in force that day: the seal's own copy, or named explicitly.
  const overridesSource = overrides ?? (sealed ? join(resolve(corpus, date), 'release', 'stop-dwell-overrides.json') : null);
  if (!overridesSource) throw new Error('warmup-needs-dwell-overrides');
  const out = resolve(corpus, 'warmup', date);
  if (existsSync(join(out, 'manifest.json'))) throw new Error('warmup-already-built: warm-up inputs are immutable');
  const { descriptor, assets, pin } = readReplayRelease(release);
  const descriptorJson = JSON.parse(descriptor.toString('utf8'));
  const timetable = JSON.parse(assets['zet-observation-timetable.json'].toString('utf8'));
  if (!operates(timetable, date)) throw new Error('warmup-date-outside-release-calendar');
  const startMs = serviceDayStartMs(date), endMs = startMs + WINDOW_HOURS * 3_600_000;
  const inWindow = headerSec => headerSec * 1000 >= startMs && headerSec * 1000 < endMs;
  /** @type {Record<string, number>} */
  const excluded = {};
  /** @type {object[]} */
  const sources = [];
  const drop = reason => { excluded[reason] = (excluded[reason] ?? 0) + 1; };
  /** header -> candidate frame; a recorded receipt supersedes an upload clock. */
  const byHeader = new Map();
  const offer = frame => {
    const prior = byHeader.get(frame.headerSec);
    if (!prior || (prior.clock === 'r2-upload' && frame.clock === 'receipt')) { if (prior) drop('duplicate-header'); byHeader.set(frame.headerSec, frame); }
    else drop('duplicate-header');
  };
  if (recordings) {
    const objects = JSON.parse(readFileSync(listing, 'utf8'));
    const index = new Map((Array.isArray(objects) ? objects : objects.objects).map(o => [o.key, o]));
    let count = 0;
    for (const day of utcDays(startMs, endMs)) {
      const [y, m, d] = day.split('-'), dir = join(recordings, y, m, d);
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir).sort()) {
        const key = `zet-rt/${y}/${m}/${d}/${name}`, match = LEGACY.exec(key);
        if (!match) continue;
        const headerSec = Number(match[5]);
        if (!inWindow(headerSec)) { drop('outside-service-window'); continue; }
        const entry = index.get(key), source = join(dir, name);
        if (!entry?.last_modified) { drop('no-upload-time-in-listing'); continue; }
        const bytes = readFileSync(source);
        if (entry.size !== bytes.length || (!String(entry.etag).includes('-') && entry.etag !== md5(bytes))) throw new Error('recording-does-not-match-listing:' + key);
        offer({ key, source, bytes: bytes.length, sha256: sha256(bytes), headerSec, receivedAtMs: Date.parse(entry.last_modified), clock: 'r2-upload' });
        count++;
      }
    }
    sources.push({ kind: 'preserved-recordings', listingSha256: sha256(readFileSync(listing)), offered: count });
  }
  if (sealed) {
    const dayDir = resolve(corpus, date), manifestBytes = readFileSync(join(dayDir, 'manifest.json'));
    const m = JSON.parse(manifestBytes.toString('utf8'));
    if (m.serviceDate !== date || (!m.complete && !allowPartialSeal)) throw new Error('warmup-needs-a-complete-seal');
    if (m.sourceZipSha256 !== pin.sourceZipSha256 || m.feedVersion !== descriptorJson.feedVersion) throw new Error('warmup-seal-release-mismatch');
    const objects = new Map(m.objects.filter(o => o.status === 'preserved').map(o => [o.key, o]));
    const indexBytes = readFileSync(join(dayDir, 'index.json'));
    const uploads = new Map(JSON.parse(indexBytes.toString('utf8')).objects.map(o => [o.key, o]));
    const read = row => {
      const bytes = readFileSync(join(dayDir, row.file));
      if (bytes.length !== row.bytes || sha256(bytes) !== row.sha256) throw new Error('sealed-object-hash-mismatch:' + row.key);
      return bytes;
    };
    let receipts = 0, legacy = 0;
    for (const f of [...m.frames].sort((a, b) => a.receivedAtMs - b.receivedAtMs)) {
      if (!f.accepted || !f.fresh) { drop('seal-frame-not-accepted-fresh'); continue; }
      const row = objects.get(f.rawKey);
      if (!row) throw new Error('sealed-frame-raw-missing');
      read(row);
      offer({ key: f.rawKey, source: join(dayDir, row.file), bytes: row.bytes, sha256: row.sha256, headerSec: f.headerSec, receivedAtMs: f.receivedAtMs, clock: 'receipt' });
      receipts++;
    }
    for (const row of objects.values()) {
      const match = LEGACY.exec(row.key);
      if (!match) continue;
      const headerSec = Number(match[5]);
      if (!inWindow(headerSec)) { drop('outside-service-window'); continue; }
      const upload = uploads.get(row.key);
      if (!upload?.last_modified || upload.etag !== row.etag) { drop('no-upload-time-in-listing'); continue; }
      read(row);
      offer({ key: row.key, source: join(dayDir, row.file), bytes: row.bytes, sha256: row.sha256, headerSec, receivedAtMs: Date.parse(upload.last_modified), clock: 'r2-upload' });
      legacy++;
    }
    sources.push({ kind: 'sealed-corpus', manifestSha256: sha256(manifestBytes), indexSha256: sha256(indexBytes), complete: m.complete === true, receiptFrames: receipts, recordings: legacy });
  }
  const frames = [];
  let lastHeader = -Infinity;
  for (const f of [...byHeader.values()].sort((a, b) => a.receivedAtMs - b.receivedAtMs || a.headerSec - b.headerSec)) {
    const ageMs = f.receivedAtMs - f.headerSec * 1000;
    if (ageMs < 0) { drop('header-after-clock'); continue; }
    if (ageMs > 30_000) { drop('stale-header'); continue; }
    if (f.headerSec <= lastHeader) { drop('header-not-newer'); continue; }
    const bytes = readFileSync(f.source);
    if (sha256(bytes) !== f.sha256 || headerOf(bytes) !== f.headerSec) throw new Error('recording-header-mismatch:' + f.key);
    lastHeader = f.headerSec;
    frames.push({ key: f.key, file: 'objects/' + f.key, bytes: f.bytes, sha256: f.sha256, headerSec: f.headerSec, receivedAtMs: f.receivedAtMs, clock: f.clock });
  }
  if (!frames.length) throw new Error('warmup-has-no-frames');
  for (const f of frames) {
    const target = join(out, f.file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(byHeader.get(f.headerSec).source, target);
    chmodSync(target, 0o444);
  }
  const overridesBytes = readFileSync(overridesSource), overridesTarget = join(out, 'release', 'stop-dwell-overrides.json');
  mkdirSync(dirname(overridesTarget), { recursive: true });
  writeFileSync(overridesTarget, overridesBytes, { mode: 0o444, flag: 'wx' });
  /** @type {Record<string, number>} */
  const receiptClock = {};
  for (const f of frames) receiptClock[f.clock] = (receiptClock[f.clock] ?? 0) + 1;
  const manifest = { schema: 'warmup-v1', serviceDate: date, purpose: 'learner warm-up only (decision D8); never scored', scored: false, builtAt: now,
    release: { releaseId: pin.releaseId, feedVersion: descriptorJson.feedVersion, sourceZipSha256: pin.sourceZipSha256, descriptorSha256: pin.descriptorSha256 },
    overrides: { file: 'release/stop-dwell-overrides.json', sha256: sha256(overridesBytes) },
    window: { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() },
    sources, receiptClock, excluded, frameCount: frames.length, bytes: frames.reduce((n, f) => n + f.bytes, 0),
    framesDigest: sha256(warmupListing(frames)), frames };
  const path = join(out, 'manifest.json'), temp = `${path}.${process.pid}.partial`;
  writeFileSync(temp, JSON.stringify(manifest) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
  return manifest;
}

async function main() {
  const args = process.argv.slice(2), get = k => args.includes(k) ? args[args.indexOf(k) + 1] : null;
  if (!get('--date') || !get('--corpus') || !get('--release')) throw new Error('usage: warmup-corpus.mjs --date YYYY-MM-DD --corpus DIR --release DIR [--recordings DIR --listing FILE --overrides FILE] [--sealed [--allow-partial-seal]]');
  const m = buildWarmup({ date: get('--date'), corpus: resolve(get('--corpus')), release: resolve(get('--release')),
    recordings: get('--recordings') && resolve(get('--recordings')), listing: get('--listing') && resolve(get('--listing')),
    overrides: get('--overrides') && resolve(get('--overrides')),
    sealed: args.includes('--sealed'), allowPartialSeal: args.includes('--allow-partial-seal') });
  console.log(JSON.stringify({ serviceDate: m.serviceDate, frames: m.frameCount, bytes: m.bytes, receiptClock: m.receiptClock, excluded: m.excluded,
    first: m.frames[0].key, last: m.frames.at(-1).key, release: m.release.releaseId }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
