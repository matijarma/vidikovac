import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Gtfs from 'gtfs-realtime-bindings';
import { buildWarmup, serviceDayStartMs } from '../../scripts/qualification/warmup-corpus.mjs';
import { loadWarmup, type ReplayFrame } from '../../scripts/qualification/corpus';

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const md5 = (b: Uint8Array) => createHash('md5').update(b).digest('hex');
const dirs: string[] = [];
// Warm-up copies are read-only files; removing them needs only the directory.
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const DAY = '2026-11-26';
const feed = (headerSec: number) => Gtfs.transit_realtime.FeedMessage.encode(Gtfs.transit_realtime.FeedMessage.create({
  header: { gtfsRealtimeVersion: '2.0', timestamp: headerSec },
  entity: [{ id: 'v1', vehicle: { vehicle: { id: 'v1' }, trip: { tripId: 't1', routeId: '17', startDate: '20261126' },
    position: { latitude: 45.81, longitude: 15.97 }, timestamp: headerSec - 5 } }],
})).finish();
const name = (headerSec: number) => {
  const d = new Date(headerSec * 1000).toISOString();
  return { dir: d.slice(0, 10).split('-'), file: `${d.slice(11, 13)}${d.slice(14, 16)}${d.slice(17, 19)}-${headerSec}.pb` };
};
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'qualification-warmup-test-')); dirs.push(root);
  const release = join(root, 'release'), artefacts = join(release, 'artefacts');
  mkdirSync(artefacts, { recursive: true });
  const timetable = JSON.stringify({ version: 1, services: { wd: { start: '2026-11-26', end: '2026-12-31', weekdays: [1, 2, 3, 4, 5], exceptions: {} } }, trips: {} });
  const assets: Record<string, string> = { 'zet-network.json': '{}', 'zet-trips.json': '{}', 'zet-expect.json': '{}', 'zet-crossings.json': '{}', 'zet-observation-timetable.json': timetable };
  const keys: Record<string, string> = { 'zet-network.json': 'networkSha256', 'zet-trips.json': 'tripsSha256', 'zet-expect.json': 'expectSha256',
    'zet-crossings.json': 'crossingsSha256', 'zet-observation-timetable.json': 'observationTimetableSha256' };
  for (const [file, body] of Object.entries(assets)) writeFileSync(join(artefacts, file), body);
  writeFileSync(join(release, 'transit-release.json'), JSON.stringify({ releaseId: 'r1', feedVersion: '000398', sourceZipSha256: 'zip',
    motion: Object.fromEntries(Object.entries(assets).map(([file, body]) => [keys[file], sha(body)])) }));
  const overrides = join(root, 'overrides.json');
  writeFileSync(overrides, '[]');
  const recordings = join(root, 'recordings'), listing: object[] = [];
  const start = serviceDayStartMs(DAY) / 1000;
  const record = (headerSec: number, lagSec: number) => {
    const { dir, file } = name(headerSec), bytes = feed(headerSec), path = join(recordings, ...dir);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, file), bytes);
    listing.push({ key: `zet-rt/${dir.join('/')}/${file}`, size: bytes.length, etag: md5(bytes), last_modified: new Date((headerSec + lagSec) * 1000).toISOString() });
  };
  record(start - 600, 5);             // previous service day: outside the window
  record(start + 4 * 3600, 5);
  record(start + 4 * 3600 + 10, 40);  // too old when uploaded: not fresh
  record(start + 4 * 3600 + 20, 4);
  record(start + 20 * 3600, 6);
  writeFileSync(join(root, 'listing.json'), JSON.stringify(listing));
  return { root, corpus: join(root, 'corpus'), release, recordings, listing: join(root, 'listing.json'), overrides, start };
}

describe('learner warm-up corpus (D8)', () => {
  it('copies one service day of recordings with an upload-time clock and replays them in order', async () => {
    const f = fixture();
    const m = buildWarmup({ date: DAY, corpus: f.corpus, release: f.release, recordings: f.recordings, listing: f.listing, overrides: f.overrides, now: 'fixed' });
    expect(m).toMatchObject({ schema: 'warmup-v1', serviceDate: DAY, scored: false, frameCount: 3, receiptClock: { 'r2-upload': 3 },
      excluded: { 'outside-service-window': 1, 'stale-header': 1 }, release: { releaseId: 'r1', feedVersion: '000398', sourceZipSha256: 'zip' } });
    expect(m.frames.map(x => x.headerSec)).toEqual([f.start + 4 * 3600, f.start + 4 * 3600 + 20, f.start + 20 * 3600]);
    expect(m.frames[0].receivedAtMs).toBe((f.start + 4 * 3600 + 5) * 1000);
    const warm = await loadWarmup(join(f.corpus, 'warmup', DAY));
    const frames: ReplayFrame[] = [];
    for await (const frame of warm.frames) frames.push(frame);
    expect(frames.map(x => [x.headerSec, x.receivedAtMs, x.accepted, x.fresh])).toEqual(m.frames.map(x => [x.headerSec, x.receivedAtMs, true, true]));
    expect(frames[0].feed.vehicles[0]).toMatchObject({ vehicleId: 'v1', tripId: 't1' });
    expect(frames[0].updateServiceDates).toEqual([]);
    expect(() => buildWarmup({ date: DAY, corpus: f.corpus, release: f.release, recordings: f.recordings, listing: f.listing, overrides: f.overrides }))
      .toThrow('warmup-already-built');
  });
  it('refuses a changed object, a forged clock and a day outside the release calendar', async () => {
    const f = fixture();
    buildWarmup({ date: DAY, corpus: f.corpus, release: f.release, recordings: f.recordings, listing: f.listing, overrides: f.overrides });
    const dir = join(f.corpus, 'warmup', DAY), manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    const target = join(dir, manifest.frames[1].file);
    chmodSync(target, 0o644); writeFileSync(target, feed(1));
    const warm = await loadWarmup(dir);
    await expect((async () => { for await (const _ of warm.frames) { /* drain */ } })()).rejects.toThrow('warmup-object-hash-mismatch');
    manifest.frames[0].receivedAtMs -= 10_000;
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    await expect(loadWarmup(dir)).rejects.toThrow('warmup-inventory-mismatch');
    expect(() => buildWarmup({ date: '2026-11-29', corpus: f.corpus, release: f.release, recordings: f.recordings, listing: f.listing, overrides: f.overrides }))
      .toThrow('warmup-date-outside-release-calendar');
    expect(() => buildWarmup({ date: '2026-11-27', corpus: f.corpus, release: f.release, recordings: f.recordings, listing: f.listing }))
      .toThrow('warmup-needs-dwell-overrides');
  });
  it('prefers a sealed receipt over the recording of the same header and fills only what receipts miss', () => {
    const f = fixture(), day = join(f.corpus, DAY);
    const headers = [f.start + 4 * 3600, f.start + 4 * 3600 + 20];
    mkdirSync(join(day, 'objects', 'capture'), { recursive: true }); mkdirSync(join(day, 'release'), { recursive: true });
    writeFileSync(join(day, 'release', 'stop-dwell-overrides.json'), '[]');
    const bytes = feed(headers[1]);
    writeFileSync(join(day, 'objects', 'capture', 'one.pb'), bytes);
    const legacy = feed(headers[0]), { dir, file } = name(headers[0]), legacyKey = `zet-rt/${dir.join('/')}/${file}`;
    mkdirSync(join(day, 'objects', ...legacyKey.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(day, 'objects', legacyKey), legacy);
    const duplicate = name(headers[1]), duplicateKey = `zet-rt/${duplicate.dir.join('/')}/${duplicate.file}`;
    writeFileSync(join(day, 'objects', duplicateKey), bytes);
    const objects = [
      { key: 'zet-rt/capture/one.pb', file: 'objects/capture/one.pb', bytes: bytes.length, sha256: sha(bytes), etag: md5(bytes), status: 'preserved' },
      { key: legacyKey, file: 'objects/' + legacyKey, bytes: legacy.length, sha256: sha(legacy), etag: md5(legacy), status: 'preserved' },
      { key: duplicateKey, file: 'objects/' + duplicateKey, bytes: bytes.length, sha256: sha(bytes), etag: md5(bytes), status: 'preserved' },
    ];
    writeFileSync(join(day, 'manifest.json'), JSON.stringify({ serviceDate: DAY, complete: true, sourceZipSha256: 'zip', feedVersion: '000398', objects,
      frames: [{ rawKey: 'zet-rt/capture/one.pb', headerSec: headers[1], receivedAtMs: headers[1] * 1000 + 900, accepted: true, fresh: true }] }));
    writeFileSync(join(day, 'index.json'), JSON.stringify({ objects: objects.map(o => ({ key: o.key, etag: o.etag, last_modified: new Date((headers[0] + 7) * 1000).toISOString() })) }));
    const m = buildWarmup({ date: DAY, corpus: f.corpus, release: f.release, sealed: true });
    expect(m.frames.map(x => [x.key, x.clock])).toEqual([[legacyKey, 'r2-upload'], ['zet-rt/capture/one.pb', 'receipt']]);
    expect(m.excluded['duplicate-header']).toBe(1);
    writeFileSync(join(day, 'manifest.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(day, 'manifest.json'), 'utf8')), complete: false }));
    rmSync(join(f.corpus, 'warmup'), { recursive: true, force: true });
    expect(() => buildWarmup({ date: DAY, corpus: f.corpus, release: f.release, sealed: true })).toThrow('warmup-needs-a-complete-seal');
  });
});
