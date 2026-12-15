import { spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { everyNth, main, parseArgs, parseEvery, realPathOf, refusalFor, renderReadme, SampleRefusal, selectFrames, tripIdsOf } from '../../scripts/frames-sample.mjs';
import { decodeFeed } from '../../worker/twin/feed-decode';
import { recordingKey } from '../../worker/twin/record';

// scripts/frames-sample.mjs cuts the committed tram sample
// (test/fixtures/frames/2026-09-21-1715-1744/) out of a day of recorded
// frames: an inclusive UTC window read from the recorder's own file names,
// tram entities only, re-encoded so the twin's decoder reads them as ZET's
// bytes, and a hard refusal to write anywhere .gitignore would hide
// (`recordings/` at any depth). Here on a tiny synthetic day in a temp dir.

const FeedMessage = GtfsRealtimeBindings.transit_realtime.FeedMessage;

/** 2026-09-21 at `hhmmss` UTC, in seconds: the Monday of the committed sample. */
function at(hhmmss: string): number {
  const h = Number(hhmmss.slice(0, 2));
  const m = Number(hhmmss.slice(2, 4));
  const s = Number(hhmmss.slice(4, 6));
  return Date.UTC(2026, 8, 21, h, m, s) / 1000;
}

/** One ZET-shaped frame: a tram trip update, a bus, an alert, a tram vehicle, interleaved on purpose. */
function frameBytes(headerTs: number): Uint8Array {
  const trip = (tripId: string, routeId: string) => ({ tripId, routeId, startDate: '20260921' });
  return FeedMessage.encode({
    header: { gtfsRealtimeVersion: '1.0', incrementality: 0, timestamp: headerTs },
    entity: [
      { id: 'tu-6', tripUpdate: { trip: trip('0_23_1_6_1', '6'), stopTimeUpdate: [{ stopSequence: 4, stopId: '101_1', departure: { delay: 60 } }], timestamp: headerTs - 20 } },
      { id: 'bus-220', vehicle: { trip: trip('0_23_2_220_9', '220'), position: { latitude: 45.77, longitude: 15.99 }, vehicle: { id: '195' }, timestamp: headerTs - 30 } },
      { id: 'alert', alert: { headerText: { translation: [{ text: 'Obavijest', language: 'hr' }] } } },
      { id: 'veh-6', vehicle: { trip: trip('0_23_1_6_1', '6'), position: { latitude: 45.81, longitude: 15.97 }, vehicle: { id: '2201' }, timestamp: headerTs - 5 } },
      { id: 'veh-13', vehicle: { trip: trip('0_23_1_13_7', '13'), position: { latitude: 45.8, longitude: 15.98 }, vehicle: { id: '2202' }, timestamp: headerTs - 8 } },
    ],
  }).finish();
}

/** The recorder's own file name for a header (worker/twin/record.ts), without the day prefix. */
function nameOf(headerTs: number): string {
  return recordingKey(headerTs).split('/').at(-1)!;
}

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const CLOCKS = ['151455', '151500', '151505', '154459', '154500'];
const FIXTURE = join(REPO, 'test/fixtures/frames/2026-09-21-1715-1744');

let root: string;
let input: string;
let tripsPath: string;
let networkPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'frames-sample-'));
  input = join(root, 'day');
  await mkdir(input);
  for (const clock of CLOCKS) await writeFile(join(input, nameOf(at(clock))), frameBytes(at(clock)));
  await writeFile(join(input, 'notes.txt'), 'not a frame');
  await writeFile(join(input, '151510-oops.pb'), 'not a recorder name');
  // A two-trip artefact, front-coded like zet-trips.json: '0_23_1_6_1' joins, '0_23_1_13_7' does not.
  tripsPath = join(root, 'trips.json');
  await writeFile(tripsPath, JSON.stringify({ feedVersion: '000395', trips: { idCommon: [0, 9], idSuffix: ['0_23_1_6_1', '2'] } }));
  networkPath = join(root, 'network.json');
  await writeFile(networkPath, JSON.stringify({ feedVersion: '000395', graphHash: 'd421e3a1f7b23b4f' }));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function run(argv: string[]) {
  return main({ argv, tripsPath, networkPath, log: () => {} });
}

describe('frames-sample window', () => {
  it('keeps the frames whose UTC name falls inside the inclusive window, under their original names', async () => {
    const out = join(root, 'sample');
    const result = await run([input, '--from', '151500', '--to', '154459', '--out', out]);
    const expected = ['151500', '151505', '154459'].map((c) => nameOf(at(c)));
    expect(result.frames).toBe(3);
    expect(result.names).toEqual(expected);
    expect((await readdir(out)).sort()).toEqual([...expected, 'README.md'].sort());
    expect(result.firstHeaderTs).toBe(at('151500'));
    expect(result.lastHeaderTs).toBe(at('154459'));
  });

  it('selects by name only and ignores files that are not recorder frames', () => {
    const names = ['154459-1.pb', 'x.pb', '151500-2.pb', '151500-2.pb.tmp', '1515-3.pb', '154500-4.pb'];
    expect(selectFrames(names, '151500', '154459')).toEqual(['151500-2.pb', '154459-1.pb']);
  });

  it('re-encodes tram entities only, in their original order, and the twin decodes them as it decodes the source', async () => {
    const out = join(root, 'sample');
    const result = await run([input, '--from', '151500', '--to', '151500', '--out', out]);
    const name = nameOf(at('151500'));
    const bytes = new Uint8Array(await readFile(join(out, name)));
    const feed = FeedMessage.decode(bytes);
    expect(feed.entity.map((e) => e.id)).toEqual(['tu-6', 'veh-6', 'veh-13']);
    expect(Number(String(feed.header.timestamp))).toBe(at('151500'));

    const source = decodeFeed(new Uint8Array(await readFile(join(input, name))));
    const sample = decodeFeed(bytes);
    expect(sample.headerTs).toBe(source.headerTs);
    expect(sample.vehicles).toEqual(source.vehicles.filter((v) => v.routeId !== '220'));
    expect(sample.tripUpdates).toEqual(source.tripUpdates);

    expect(result.bytes).toBe(bytes.byteLength);
    expect(result.keptEntities).toBe(3);
    expect(result.sourceEntities).toBe(5);
    expect(result.vehicles).toBe(2);
    expect(result.trips).toBe(2);
    expect(result.tripsJoined).toBe(1);
    expect(result.tripReports).toBe(2);
    expect(result.tripReportsJoined).toBe(1);
    expect(result.feedVersion).toBe('000395');
  });

  it('copies the frames unchanged with --all-modes', async () => {
    const out = join(root, 'all');
    await run([input, '--from', '151505', '--to', '151505', '--out', out, '--all-modes']);
    const name = nameOf(at('151505'));
    expect(new Uint8Array(await readFile(join(out, name)))).toEqual(new Uint8Array(await readFile(join(input, name))));
  });

  it('leaves exactly one window behind: a re-run removes stale frames and rewrites the README', async () => {
    const out = join(root, 'sample');
    await run([input, '--from', '151500', '--to', '154459', '--out', out]);
    const second = await run([input, '--from', '154459', '--to', '154459', '--out', out]);
    expect(second.removed).toBe(2);
    expect((await readdir(out)).sort()).toEqual([nameOf(at('154459')), 'README.md'].sort());
    const readme = await readFile(join(out, 'README.md'), 'utf8');
    expect(readme).toContain('| frames | 1 (');
    expect(readme).toContain('--from 154459 --to 154459');
  });

  it('writes a README that says fixture only, credits ZET and states the count, bytes, window and artefact', async () => {
    const out = join(root, 'sample');
    const result = await run([input, '--from', '151500', '--to', '154459', '--out', out]);
    const readme = await readFile(join(out, 'README.md'), 'utf8');
    expect(readme).toMatch(/^# ZET GTFS-RT frame sample, 2026-09-21, 17:15–17:44 Zagreb/);
    expect(readme).toContain('**Test fixture only.**');
    expect(readme).toContain('the Worker never serves them');
    expect(readme).toContain('Public dataset by ZET provided under Open license, dataset source http://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669');
    expect(readme).toContain('| frames | 3 (3 distinct header timestamps');
    expect(readme).toContain(`**${result.bytes.toLocaleString('en-US')} B**`);
    expect(readme).toContain('| window (UTC, from the file names, inclusive) | 2026-09-21 15:15:00–15:44:59 |');
    expect(readme).toContain('| window (Zagreb, UTC+2) | 17:15:00–17:44:59 |');
    expect(readme).toContain('feed **000395**');
    expect(readme).toContain('graphHash `d421e3a1f7b23b4f`');
    expect(readme).not.toContain('—');
  });
});

describe('frames-sample refusals', () => {
  it('refuses an --out under any recordings/ directory and writes nothing', async () => {
    const out = join(root, 'recordings', '2026', 'sample');
    await expect(run([input, '--from', '151500', '--to', '154459', '--out', out])).rejects.toBeInstanceOf(SampleRefusal);
    await expect(readdir(join(root, 'recordings'))).rejects.toThrow();
    expect(refusalFor('/x/Recordings/y', '/in')).toMatch(/recordings\//);
    expect(refusalFor('/x/recordings', '/in')).toMatch(/recordings\//);
    expect(refusalFor('/x/my-recordings/y', '/in')).toBeNull();
    expect(refusalFor('test/fixtures/frames/2026-09-21-1715-1744', '/in')).toBeNull();
  });

  it('refuses to write over the input directory', async () => {
    await expect(run([input, '--from', '151500', '--to', '154459', '--out', input])).rejects.toThrow(/input directory/);
  });

  it('refuses an --out inside the input directory, as written or through a symlink', async () => {
    await expect(run([input, '--from', '151500', '--to', '154459', '--out', join(input, 'sample')])).rejects.toThrow(/inside it/);
    await symlink(input, join(root, 'alias'));
    await expect(run([input, '--from', '151500', '--to', '154459', '--out', join(root, 'alias')])).rejects.toThrow(/input directory/);
    await expect(run([input, '--from', '151500', '--to', '154459', '--out', join(root, 'alias', 'sample')])).rejects.toThrow(/inside it/);
    // The input read through the link is the input too.
    await expect(run([join(root, 'alias'), '--from', '151500', '--to', '154459', '--out', input])).rejects.toThrow(/input directory/);
    expect((await readdir(input)).sort()).toEqual([...CLOCKS.map((c) => nameOf(at(c))), '151510-oops.pb', 'notes.txt'].sort());
    expect(refusalFor(join(root, 'day-2'), input)).toBeNull();
  });

  it('refuses an --out that reaches a recordings/ directory through a symlink, itself or an ancestor', async () => {
    const hidden = join(root, 'recordings', 'real');
    await mkdir(hidden, { recursive: true });
    await symlink(hidden, join(root, 'link'));
    await expect(run([input, '--from', '151500', '--to', '154459', '--out', join(root, 'link')])).rejects.toThrow(/recordings\//);
    await expect(run([input, '--from', '151500', '--to', '154459', '--out', join(root, 'link', 'deeper', 'sample')])).rejects.toThrow(/recordings\//);
    expect(await readdir(hidden)).toEqual([]);
    expect(realPathOf(join(root, 'link', 'deeper', 'sample'))).toBe(join(realPathOf(hidden)!, 'deeper', 'sample'));
  });

  it('refuses a dangling symlink as --out', async () => {
    await symlink(join(root, 'recordings', 'gone'), join(root, 'dangling'));
    expect(realPathOf(join(root, 'dangling'))).toBeNull();
    await expect(run([input, '--from', '151500', '--to', '154459', '--out', join(root, 'dangling')])).rejects.toThrow(/symlink to nothing/);
  });

  it('refuses to write through a destination file that is a symlink, before writing or removing anything', async () => {
    const out = join(root, 'sample');
    await mkdir(out);
    const victim = join(root, 'victim.bin');
    await writeFile(victim, 'keep me');
    await symlink(victim, join(out, nameOf(at('151505'))));
    await writeFile(join(out, '120000-1789992000.pb'), 'stale');
    await expect(run([input, '--from', '151500', '--to', '154459', '--out', out])).rejects.toThrow(/is a symlink/);
    expect(await readFile(victim, 'utf8')).toBe('keep me');
    expect((await readdir(out)).sort()).toEqual(['120000-1789992000.pb', nameOf(at('151505'))].sort());

    await rm(join(out, nameOf(at('151505'))));
    await symlink(victim, join(out, 'README.md'));
    await expect(run([input, '--from', '151500', '--to', '154459', '--out', out])).rejects.toThrow(/README\.md: it is a symlink/);
    expect(await readFile(victim, 'utf8')).toBe('keep me');
  });

  it('refuses a malformed, inverted or empty window and a missing --out', async () => {
    expect(() => parseArgs([input, '--from', '156000', '--to', '154459', '--out', 'o'])).toThrow(SampleRefusal);
    expect(() => parseArgs([input, '--from', '1515', '--to', '154459', '--out', 'o'])).toThrow(SampleRefusal);
    expect(() => parseArgs([input, '--from', '154459', '--to', '151500', '--out', 'o'])).toThrow(/after/);
    expect(() => parseArgs([input, '--from', '151500', '--to', '154459'])).toThrow(/--out/);
    expect(() => parseArgs([input, '--from', '151500', '--to', '154459', '--out', 'o', '--bogus'])).toThrow(/unknown option/);
    await expect(run([input, '--from', '000000', '--to', '000100', '--out', join(root, 'none')])).rejects.toThrow(/no frame/);
  });

  it('exits non-zero from the command line when --out is under recordings/', () => {
    const out = join(root, 'recordings', 'sample');
    // A regular file also captures stderr in sandboxes where spawnSync's
    // pipe polling returns EPERM after the child has correctly exited.
    const log = join(root, 'cli-stderr.txt');
    const stderr = openSync(log, 'w');
    let status: number | null;
    try {
      status = spawnSync(process.execPath, ['scripts/frames-sample.mjs', input, '--from', '151500', '--to', '154459', '--out', out],
        { cwd: REPO, stdio: ['ignore', 'ignore', stderr] }).status;
    } finally { closeSync(stderr); }
    expect(status).toBe(2);
    expect(readFileSync(log, 'utf8')).toMatch(/refusing --out .*recordings\//);
    expect(existsSync(out)).toBe(false);
  });
});

describe('frames-sample README regeneration', () => {
  it('renderReadme owns the byte-exact grading section and verification link and reads the current artefact hash', async () => {
    const result = await run([input, '--from', '151500', '--to', '154459', '--out', join(root, 'sample')]);
    const committed = await readFile(join(FIXTURE, 'README.md'), 'utf8');
    const network = JSON.parse(await readFile(join(REPO, 'app/public/data/zet-network.json'), 'utf8'));
    const rendered = renderReadme({ ...result, graphHash: 'stale-cut-hash', outRel: 'test/fixtures/frames/2026-09-21-1715-1744' });
    expect(rendered.slice(rendered.indexOf('## How it is graded'))).toBe(committed.slice(committed.indexOf('## How it is graded')));
    expect(rendered).toContain(`graphHash \`${network.graphHash}\``);
    expect(rendered).not.toContain('stale-cut-hash');
  });

  it('the committed README cites the artefact the frames are graded on: --readme-only ran after the last network regeneration', async () => {
    // The two are regenerated by different scripts (gtfs-shapes.mjs writes the artefact, frames-sample.mjs
    // the README), so a rail-graph change merged without `--readme-only` leaves the README naming a
    // graph that no longer exists. Read both from the tree, not from a render. A fixture that keeps its
    // own copies (artefacts/, the feed its frames name) is described against those.
    const committed = await readFile(join(FIXTURE, 'README.md'), 'utf8');
    const own = join(FIXTURE, 'artefacts/zet-network.json');
    const network = JSON.parse(await readFile(existsSync(own) ? own : join(REPO, 'app/public/data/zet-network.json'), 'utf8'));
    expect(network.graphHash, 'the artefact carries a graphHash').toMatch(/^[0-9a-f]{16}$/);
    expect(committed).toContain(`graphHash \`${network.graphHash}\``);
    if (existsSync(own)) {
      const trips = JSON.parse(await readFile(join(FIXTURE, 'artefacts/zet-trips.json'), 'utf8'));
      expect(committed).toContain(`static GTFS feed **${trips.feedVersion}**`);
      expect(committed).toContain('test/fixtures/frames/2026-09-21-1715-1744/artefacts/zet-trips.json');
    }
  });

  it('describes a fixture against its own artefacts when it keeps them, and names their size', async () => {
    const out = join(root, 'sample');
    await run([input, '--from', '151500', '--to', '154459', '--out', out]);
    await mkdir(join(out, 'artefacts'));
    // The fixture's own feed: both trip ids join there, one joins the committed-looking pair above.
    await writeFile(join(out, 'artefacts/zet-trips.json'), JSON.stringify({ feedVersion: '000394', trips: { idCommon: [0, 7], idSuffix: ['0_23_1_6_1', '13_7'] } }));
    await writeFile(join(out, 'artefacts/zet-network.json'), JSON.stringify({ feedVersion: '000394', graphHash: '0123456789abcdef' }));
    const result = await main({ argv: ['--readme-only', out], tripsPath, networkPath, log: () => {} });
    expect(result.feedVersion).toBe('000394');
    expect(result.tripsJoined).toBe(2);
    const readme = await readFile(join(out, 'README.md'), 'utf8');
    expect(readme).toContain('static GTFS feed **000394**');
    expect(readme).toContain('graphHash `0123456789abcdef`');
    const bytes = (await stat(join(out, 'artefacts/zet-network.json'))).size + (await stat(join(out, 'artefacts/zet-trips.json'))).size;
    expect(readme).toContain(`**${bytes.toLocaleString('en-US')} B** together`);
    expect(readme).toContain('test/accept/wrong-turn.test.ts');
    expect(readme).not.toContain('If the artefacts are rebuilt from a newer GTFS feed');
  });

  it('--readme-only regenerates a copied fixture without touching frames, expectations or original-cut statistics', async () => {
    const out = join(root, 'sample');
    await cp(FIXTURE, out, { recursive: true });
    await writeFile(join(out, 'expect.json'), '{"preserve":"baseline"}\n');
    const own = existsSync(join(out, 'artefacts')) ? (await readdir(join(out, 'artefacts'))).map((name) => `artefacts/${name}`) : [];
    const names = [...(await readdir(out)).filter((name) => name !== 'README.md' && name !== 'artefacts'), ...own];
    const before = await Promise.all(names.map(async (name) => ({
      name, bytes: await readFile(join(out, name)), mtime: (await stat(join(out, name))).mtimeMs,
    })));
    const original = await readFile(join(out, 'README.md'), 'utf8');
    await main({ argv: ['--readme-only', out], log: () => {} });
    const readme = await readFile(join(out, 'README.md'), 'utf8');
    const network = JSON.parse(await readFile(join(own.length > 0 ? out : REPO, own.length > 0 ? 'artefacts/zet-network.json' : 'app/public/data/zet-network.json'), 'utf8'));
    expect(readme).toContain(`graphHash \`${network.graphHash}\``);
    for (const row of original.split('\n').filter((line) => line.startsWith('|'))) expect(readme).toContain(row);
    for (const file of before) {
      expect(Buffer.compare(await readFile(join(out, file.name)), file.bytes)).toBe(0);
      expect((await stat(join(out, file.name))).mtimeMs).toBe(file.mtime);
    }
    await main({ argv: ['--readme-only', out], log: () => {} });
    expect(await readFile(join(out, 'README.md'), 'utf8')).toBe(readme);
  }, 20_000);

  it('--readme-only uses the cut’s tram IDs for statistics even after a route changes mode', async () => {
    const routesPath = join(root, 'routes.json');
    const out = join(root, 'sample');
    const sample = (argv: string[]) => main({ argv, routesPath, tripsPath, networkPath, log: () => {} });
    await writeFile(routesPath, JSON.stringify({ 6: { type: 0 }, 13: { type: 0 }, 99: { type: 0 } }));
    await sample([input, '--from', '151500', '--to', '151500', '--out', out, '--keep-alerts']);
    const readme = await readFile(join(out, 'README.md'), 'utf8');

    await writeFile(routesPath, JSON.stringify({ 6: { type: 0 }, 13: { type: 3 }, 35: { type: 0 } }));
    expect(await sample(['--readme-only', out])).toMatchObject({
      tramRoutes: ['6', '13', '99'], vehicles: 2, trips: 2, tripReports: 2, tripUpdatesPerFrame: 1,
    });
    expect(await readFile(join(out, 'README.md'), 'utf8')).toBe(readme);
  });

  it('refuses mixed cutting flags, recordings paths and a symlinked README in readme-only mode', async () => {
    expect(() => parseArgs(['--readme-only', input, '--out', 'sample'])).toThrow(SampleRefusal);
    await expect(run(['--readme-only', join(root, 'recordings', 'sample')])).rejects.toThrow(/recordings\//);
    const out = join(root, 'sample');
    await mkdir(out);
    const victim = join(root, 'victim.md');
    await writeFile(victim, 'keep me');
    await symlink(victim, join(out, 'README.md'));
    await expect(run(['--readme-only', out])).rejects.toThrow(/README\.md: it is a symlink/);
    expect(await readFile(victim, 'utf8')).toBe('keep me');
  });
});

describe('frames-sample --keep-alerts and --every', () => {
  const { TripDescriptor, Alert } = GtfsRealtimeBindings.transit_realtime;
  const CANCELED = TripDescriptor.ScheduleRelationship.CANCELED;

  /** ZET's operator signals in one frame: a cancelled tram trip, its NO_SERVICE alert, a bus, a tram. */
  function signalFrame(headerTs: number): Uint8Array {
    const trip = (tripId: string, routeId: string) => ({ tripId, routeId, startDate: '20260921' });
    return FeedMessage.encode({
      header: { gtfsRealtimeVersion: '1.0', incrementality: 0, timestamp: headerTs },
      entity: [
        { id: 'tu-4-x', tripUpdate: { trip: { ...trip('0_23_1_4_9', '4'), scheduleRelationship: CANCELED }, timestamp: headerTs - 40 } },
        {
          id: 'alert-4-x',
          alert: {
            effect: Alert.Effect.NO_SERVICE,
            informedEntity: [{ routeId: '4', trip: { tripId: '0_23_1_4_9' } }],
            headerText: { translation: [{ text: 'Polazak otkazan', language: 'hr' }] },
          },
        },
        { id: 'bus-220', vehicle: { trip: trip('0_23_2_220_9', '220'), position: { latitude: 45.77, longitude: 15.99 }, vehicle: { id: '195' }, timestamp: headerTs - 30 } },
        { id: 'veh-6', vehicle: { trip: trip('0_23_1_6_1', '6'), position: { latitude: 45.81, longitude: 15.97 }, vehicle: { id: '2201' }, timestamp: headerTs - 5 } },
      ],
    }).finish();
  }

  async function signalInput(clock: string): Promise<string> {
    const name = nameOf(at(clock));
    await writeFile(join(input, name), signalFrame(at(clock)));
    return name;
  }

  const alertOf = (bytes: Uint8Array) => FeedMessage.toObject(FeedMessage.decode(bytes)).entity.find((e: { alert?: unknown }) => e.alert);

  it('drops Alert entities from a tram-only cut unless --keep-alerts keeps them unchanged, in place', async () => {
    const name = await signalInput('151502');
    const plain = join(root, 'plain');
    const kept = join(root, 'kept');
    await run([input, '--from', '151502', '--to', '151502', '--out', plain]);
    const result = await run([input, '--from', '151502', '--to', '151502', '--out', kept, '--keep-alerts']);
    const source = new Uint8Array(await readFile(join(input, name)));
    const withAlerts = new Uint8Array(await readFile(join(kept, name)));
    expect(FeedMessage.decode(new Uint8Array(await readFile(join(plain, name)))).entity.map((e) => e.id)).toEqual(['tu-4-x', 'veh-6']);
    expect(FeedMessage.decode(withAlerts).entity.map((e) => e.id)).toEqual(['tu-4-x', 'alert-4-x', 'veh-6']);
    expect(alertOf(withAlerts)).toEqual(alertOf(source));
    // The re-encode keeps ZET's scheduleRelationship: a cancellation stays a cancellation.
    expect(FeedMessage.decode(withAlerts).entity[0]!.tripUpdate?.trip?.scheduleRelationship).toBe(CANCELED);
    expect(decodeFeed(withAlerts).tripUpdates).toEqual(decodeFeed(source).tripUpdates);
    expect([result.alertEntities, result.alertIds, result.canceledUpdates, result.canceledTrips]).toEqual([1, 1, 1, 1]);

    const readme = await readFile(join(kept, 'README.md'), 'utf8');
    expect(readme).toContain('| filter | tram only, plus every Alert entity (`--keep-alerts`). An entity is kept when');
    expect(readme).toContain('or when it is an Alert, which has no route of its own');
    expect(readme).toContain('| operator signals in the kept entities | CANCELED trip updates 1 (distinct trips 1); Alert entities 1 (distinct ids 1; by effect NO_SERVICE 1) |');
    expect(readme).toMatch(/ --out \S+ --keep-alerts\n/);
    const plainReadme = await readFile(join(plain, 'README.md'), 'utf8');
    expect(plainReadme).toContain('buses, alerts and reports without a route are dropped');
    expect(plainReadme).not.toContain('operator signals');
  });

  it('--all-modes keeps the alerts as unchanged bytes; --keep-alerts adds nothing there and the README says so', async () => {
    const name = await signalInput('151502');
    const out = join(root, 'all');
    const result = await run([input, '--from', '151502', '--to', '151502', '--out', out, '--all-modes', '--keep-alerts']);
    expect(new Uint8Array(await readFile(join(out, name)))).toEqual(new Uint8Array(await readFile(join(input, name))));
    expect(result.alertEntities).toBe(1);
    const readme = await readFile(join(out, 'README.md'), 'utf8');
    expect(readme).toContain('`--keep-alerts` adds nothing here: the Alert entities are among the unchanged bytes.');
    expect(readme).toContain('| every mode, per frame | on average 2.0 vehicle reports and 1.0 trip updates |');
    expect(readme).toMatch(/ --all-modes --keep-alerts\n/);
  });

  it('--every N keeps the first frame of the window and every Nth after it, by name order', async () => {
    expect(everyNth(['a', 'b', 'c', 'd', 'e', 'f', 'g'], 3)).toEqual(['a', 'd', 'g']);
    expect(everyNth(['a', 'b'], 1)).toEqual(['a', 'b']);
    const out = join(root, 'thin');
    const result = await run([input, '--from', '151455', '--to', '154500', '--out', out, '--every', '2']);
    const expected = ['151455', '151505', '154500'].map((c) => nameOf(at(c)));
    expect(result.names).toEqual(expected);
    expect(result.windowFrames).toBe(5);
    expect((await readdir(out)).sort()).toEqual([...expected, 'README.md'].sort());
    const readme = await readFile(join(out, 'README.md'), 'utf8');
    expect(readme).toContain("| cadence | every 2nd recorded frame of the window's 5 (`--every 2`): header gap median");
    expect(readme).toContain('| frames | 3 (');
    expect(readme).toMatch(/ --out \S+ --every 2\n/);
  });

  it('refuses a malformed --every and a --lead or --use that is not one plain line', () => {
    const base = [input, '--from', '151500', '--to', '154459', '--out', 'o'];
    for (const bad of ['0', '-1', '1.5', 'x', '10000', '']) expect(() => parseArgs([...base, '--every', bad])).toThrow(SampleRefusal);
    expect(() => parseArgs([...base, '--every'])).toThrow(/needs a value/);
    expect([parseEvery('1'), parseEvery('3'), parseEvery('9999'), parseEvery('03')]).toEqual([1, 3, 9999, null]);
    for (const bad of ['', '  ', 'two\nlines', '# heading', '| row |']) {
      expect(() => parseArgs([...base, '--lead', bad])).toThrow(SampleRefusal);
      expect(() => parseArgs([...base, '--use', bad])).toThrow(SampleRefusal);
    }
    expect(parseArgs([...base, '--every', '3', '--keep-alerts', '--lead', ' Deviation fixture. '])).toMatchObject({ every: 3, keepAlerts: true, lead: 'Deviation fixture.', use: null });
  });

  it('--lead opens the README, --use replaces the grading section, and --readme-only keeps both and the thinning', async () => {
    const out = join(root, 'deviation');
    const lead = 'Deviation fixture: a synthetic day. Never a normal-behaviour replay, tuning or fixture day.';
    const use = 'Read by `test/accept/example.test.ts`: the state machine holds on it.';
    await run([input, '--from', '151455', '--to', '154500', '--out', out, '--all-modes', '--every', '2', '--lead', lead, '--use', use]);
    const readme = await readFile(join(out, 'README.md'), 'utf8');
    expect(readme.split('\n').slice(0, 3)).toEqual([lead, '', '# ZET GTFS-RT frame sample, 2026-09-21, 17:14–17:45 Zagreb']);
    expect(readme).toContain(`\n## What it is for\n\n${use}\n`);
    expect(readme).not.toContain('## How it is graded');
    expect(readme).toContain('They let the tests named under "What it is for" replay real frames');
    expect(readme).toContain('The cut also passed `--lead` and `--use` with the text of this file\'s first line and "What it is for" paragraph.');
    expect(readme).toContain('the trip ids stop joining; what that means for this sample is said under "What it is for".');
    expect(readme).not.toContain('Re-cut the sample then');
    expect(readme).not.toContain('—');
    await run(['--readme-only', out]);
    expect(await readFile(join(out, 'README.md'), 'utf8')).toBe(readme);
  });

  it('says so when the frames name trips of another feed than the committed artefacts', async () => {
    const headerTs = at('151503');
    await writeFile(join(input, nameOf(headerTs)), FeedMessage.encode({
      header: { gtfsRealtimeVersion: '1.0', incrementality: 0, timestamp: headerTs },
      entity: [{ id: 'veh-13', vehicle: { trip: { tripId: '0_30_1_13_7', routeId: '13' }, position: { latitude: 45.8, longitude: 15.98 }, vehicle: { id: '2202' }, timestamp: headerTs - 8 } }],
    }).finish());
    const out = join(root, 'other-feed');
    await run([input, '--from', '151503', '--to', '151503', '--out', out, '--all-modes']);
    const readme = await readFile(join(out, 'README.md'), 'utf8');
    expect(readme).toContain("The frames name trips of a feed other than the committed artefacts' **000395**: only 0 of 1 tram reports with a trip id (0.000 %)");
    expect(readme).toContain('Service prefixes of the tram trip ids: 0_30. The network artefact of the committed feed is');
  });

  it('dates the Zagreb window by Zagreb, not by the UTC day of the file names', async () => {
    await writeFile(join(input, nameOf(at('223000'))), frameBytes(at('223000')));
    const out = join(root, 'late');
    await run([input, '--from', '223000', '--to', '223000', '--out', out, '--all-modes']);
    const readme = await readFile(join(out, 'README.md'), 'utf8');
    expect(readme).toMatch(/^# ZET GTFS-RT frame sample, 2026-09-22, 00:30–00:30 Zagreb\n/);
    expect(readme).toContain('| window (UTC, from the file names, inclusive) | 2026-09-21 22:30:00–22:30:00 |');
    expect(readme).toContain('| window (Zagreb, UTC+2) | 2026-09-22 00:30:00–00:30:00 |');
  });
});

describe('tripIdsOf', () => {
  it('undoes the front coding of zet-trips.json', () => {
    const ids = tripIdsOf({ trips: { idCommon: [0, 9, 5], idSuffix: ['0_23_1_6_1', '2', '2_13_1'] } });
    expect([...ids]).toEqual(['0_23_1_6_1', '0_23_1_6_2', '0_23_2_13_1']);
  });
});
