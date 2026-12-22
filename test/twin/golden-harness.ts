/// <reference types="vite/client" />
// The twin replay every storage test shares: recorded frames through a real
// TwinDO in workerd, on a fake clock, with every sibling and binding the twin
// reaches replaced by a recording fake. The golden capture (before the storage
// rewrite), the golden comparison, the budget test and the restore test all
// drive the same replay, so they measure one world.
//
// The world is fixed by the fixtures alone, never by app/public/data (which the
// transit runner rewrites):
// - frames: test/fixtures/frames/<fixture>/*.pb (or *.pb.gz), served by a fake
//   upstream that answers each fetch with the newest frame published two
//   seconds before it;
// - static assets, per feed: the trip index, network and expectation the
//   fixture's frames join (feed 000395 for the September samples, the 21
//   September fixture's own copies; feed 000398 for the 3 December sample, the
//   sealed day's release, gzipped beside its frames), no dwell overrides, a
//   pinned copy of the route list;
// - the observation release: a fixed release naming that feed and its graph,
//   the crossings cut from that graph, and an observation timetable derived
//   here from the trip index and the calendar;
// - identity: a fixed deployment id and fixed processing salts.
//
// The clock advances in 10-second steps from two seconds after the first
// frame's header, as the alarm does; `alarm()` is called by hand and the real
// alarm is replaced by a recorder, because a September clock would make every
// real alarm fire at once.

import { env, runInDurableObject } from 'cloudflare:test';
import { vi } from 'vitest';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type { Env } from '../../worker/env';
import { twinStub, type TwinDO } from '../../worker/do/twin-do';
import {
  setTwinExpectSourceForTest, setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinOverridesSourceForTest,
  setTwinRecordingBucketForTest, setTwinRoutesSourceForTest, setTwinTransitReleaseForTest, setTwinUpstreamForTest,
} from '../../worker/twin/seams';
import { setDeployedTransitReleaseForTest, type TransitReleaseState } from '../../worker/city/transit-release';
import type { TransitRelease } from '../../shared/transit-release';
import { decodeNetwork, type GraphNetwork } from '../../shared/motion/network';
import { decodeTripIndex, type TripIndex } from '../../shared/motion/trips';
import { decodeExpectIndex, type ExpectIndex } from '../../shared/motion/expect';
import type { ObservationTimetableV1 } from '../../shared/motion/observation-timetable';
import type { ZetRoutes } from '../../worker/feed/modules/zet-routes';
/** One entry of the legacy recordMany fallback (MetricsDO before lane L9 removed it). */
interface MetricsEntry { event: string; dim1?: string; dim2?: string; count?: number }
import type { HistoryBatch } from '../../worker/twin/history-batch';
import type { HistoryDelivery } from '../../worker/twin/history-delivery';
import type { HourCounterRow } from '../../worker/twin/hour-counters';
import network000395 from '../fixtures/frames/2026-09-21-1715-1744/artefacts/zet-network.json';
import trips000395 from '../fixtures/frames/2026-09-21-1715-1744/artefacts/zet-trips.json';
import expect000395 from '../fixtures/frames/zet-expect-000395.json';
import crossings000395 from '../fixtures/golden/twin/crossings-000395.json';
import goldenRoutes from '../fixtures/golden/twin/zet-routes.json';

export const GOLDEN_FIXTURES = ['2026-09-21-1715-1744', '2026-09-28-0530-0630-peak', '2026-12-03-0640-0704-all'] as const;
export type GoldenFixture = (typeof GOLDEN_FIXTURES)[number];

/** The static feed a fixture's trips join, which fixes its world. */
export type GoldenFeed = '000395' | '000398';
export const FIXTURE_FEED: Record<GoldenFixture, GoldenFeed> = {
  '2026-09-21-1715-1744': '000395',
  '2026-09-28-0530-0630-peak': '000395',
  '2026-12-03-0640-0704-all': '000398',
};

/** A frame is on ZET's server this long after its header time. */
export const AVAILABLE_AFTER_MS = 2_000;
/** The alarm's cadence. */
export const TICK_MS = 10_000;
export const GOLDEN_DEPLOYMENT = 'golden-deployment';
export const GOLDEN_ROOT_SALT = 'a'.repeat(64);
export const GOLDEN_SALT = 'b'.repeat(64);

const FRAME_FILES = import.meta.glob(
  ['../fixtures/frames/2026-09-21-1715-1744/*.pb', '../fixtures/frames/2026-09-28-0530-0630-peak/*.pb', '../fixtures/frames/2026-12-03-0640-0704-all/*.pb.gz'],
  { query: '?base64', import: 'default', eager: true },
) as Record<string, string>;

/** Feed 000398's artefacts, gzipped beside the 3 December frames (the sealed day's release). */
const ARTEFACTS_000398 = import.meta.glob('../fixtures/frames/2026-12-03-0640-0704-all/artefacts/*.json.gz',
  { query: '?base64', import: 'default', eager: true }) as Record<string, string>;

/** A `?base64` import (test/setup/base64-fixtures.ts) as bytes. */
export function base64Bytes(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'base64'));
}

export interface ReplayFrame {
  headerTs: number;
  bytes: Uint8Array;
}

/** The fixture's frames, oldest first. */
export function fixtureFrames(fixture: GoldenFixture): ReplayFrame[] {
  const frames: ReplayFrame[] = [];
  for (const [path, url] of Object.entries(FRAME_FILES)) {
    if (!path.includes(`/${fixture}/`)) continue;
    const match = /\/\d{6}-(\d+)\.pb(\.gz)?$/.exec(path);
    if (!match) throw new Error(`golden: unexpected frame name ${path}`);
    const bytes = base64Bytes(url);
    frames.push({ headerTs: Number(match[1]), bytes: match[2] ? new Uint8Array(gunzipSync(bytes)) : bytes });
  }
  if (frames.length === 0) throw new Error(`golden: no frames for ${fixture}`);
  return frames.sort((a, b) => a.headerTs - b.headerTs);
}

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

const GOLDEN_FILES = import.meta.glob('../fixtures/golden/twin/*.json.gz', { query: '?base64', import: 'default', eager: true }) as Record<string, string>;

/** A committed golden file of test/fixtures/golden/twin/, decoded. */
export function loadGolden<T>(fixture: GoldenFixture, kind: 'twin' | 'deliveries'): T {
  const entry = Object.entries(GOLDEN_FILES).find(([path]) => path.endsWith(`/${fixture}.${kind}.json.gz`));
  if (!entry) throw new Error(`golden: no ${fixture}.${kind}`);
  return JSON.parse(new TextDecoder().decode(gunzipSync(base64Bytes(entry[1])))) as T;
}

// ---- the fixed world ----------------------------------------------------------

export interface GoldenWorld {
  net: GraphNetwork;
  index: TripIndex;
  expect: ExpectIndex;
  routes: ZetRoutes;
  release: TransitRelease;
  crossingsBytes: Uint8Array;
  timetableBytes: Uint8Array;
}

const worlds = new Map<GoldenFeed, GoldenWorld>();
/** The world installSeams set up last; goldenEnv serves its assets. */
let activeFeed: GoldenFeed = '000395';

/** The service days a feed's replays fall on: the observation timetable covers them. */
const FEED_DATES: Record<GoldenFeed, string[]> = {
  '000395': ['2026-09-20', '2026-09-21', '2026-09-22', '2026-09-27', '2026-09-28', '2026-09-29'],
  '000398': ['2026-12-02', '2026-12-03', '2026-12-04'],
};

/** Scheduled times for every tram trip of the services that run on the replay days. */
function deriveTimetable(index: TripIndex, expect: ExpectIndex, sourceSha256: string, dates: string[]): ObservationTimetableV1 {
  const services: ObservationTimetableV1['services'] = {};
  const running = new Set<string>();
  for (const service of expect.services) {
    const exceptions: Record<string, boolean> = {};
    for (const date of dates) {
      const on = (expect.calendar.get(date) ?? []).includes(service);
      exceptions[date] = on;
      if (on) running.add(service);
    }
    services[service] = { start: dates[0], end: dates[dates.length - 1], weekdays: [], exceptions };
  }
  const tram = new Set(Object.entries(goldenRoutes as ZetRoutes).filter(([, r]) => Number(r.type) === 0).map(([id]) => id));
  const trips: ObservationTimetableV1['trips'] = {};
  for (const id of [...index.tripsById.keys()].sort()) {
    const record = index.tripsById.get(id)!;
    const pattern = index.patterns[record.pattern];
    if (!pattern || !tram.has(pattern.route) || !running.has(record.service)) continue;
    const band = Math.floor(record.start / 3600) % 24;
    const stops: ObservationTimetableV1['trips'][string]['stops'] = [];
    let departure = record.start;
    pattern.stops.forEach((stop, i) => {
      const arrival = i === 0 ? record.start : departure + (pattern.sched[band]?.[i - 1] ?? 60);
      departure = arrival + (pattern.dwell[i] ?? 0);
      stops.push([stop, arrival, departure, true]);
    });
    trips[id] = { service: record.service, stops };
  }
  return { version: 1, feedVersion: index.feedVersion, sourceSha256, services, trips };
}

/** One gzipped JSON artefact of feed 000398. */
function artefact000398(name: string): unknown {
  const entry = Object.entries(ARTEFACTS_000398).find(([path]) => path.endsWith(`/artefacts/${name}.gz`));
  if (!entry) throw new Error(`golden: no artefact ${name} for feed 000398`);
  return JSON.parse(new TextDecoder().decode(gunzipSync(base64Bytes(entry[1]))));
}

/** The fixed world of one feed (default: 000395, the September samples'). */
export function goldenWorld(feed: GoldenFeed = activeFeed): GoldenWorld {
  const cached = worlds.get(feed);
  if (cached) return cached;
  const sources = feed === '000395'
    ? { network: network000395 as unknown, trips: trips000395 as unknown, expect: expect000395 as unknown, crossings: crossings000395 as unknown }
    : { network: artefact000398('zet-network.json'), trips: artefact000398('zet-trips.json'), expect: artefact000398('zet-expect.json'), crossings: artefact000398('zet-crossings.json') };
  const net = decodeNetwork(sources.network as Parameters<typeof decodeNetwork>[0]);
  const index = decodeTripIndex(sources.trips as Parameters<typeof decodeTripIndex>[0]);
  const expect = decodeExpectIndex(sources.expect as Parameters<typeof decodeExpectIndex>[0]);
  const encoder = new TextEncoder();
  const sourceZipSha256 = sha256(`golden-source-${index.feedVersion}`);
  const crossingsBytes = encoder.encode(JSON.stringify(sources.crossings));
  const timetableBytes = encoder.encode(JSON.stringify(deriveTimetable(index, expect, sourceZipSha256, FEED_DATES[feed])));
  const release = {
    schema: 1,
    builderVersion: 1,
    releaseId: `${index.feedVersion}-0123456789abcdef`,
    feedVersion: index.feedVersion,
    sourceZipSha256,
    builtAt: '2026-09-01T08:50:29Z',
    calendar: { start: '2026-09-01', end: '2026-12-31' },
    graphHash: net.graphHash,
    motion: {
      networkSha256: sha256('golden-network'),
      tripsSha256: sha256('golden-trips'),
      expectSha256: sha256('golden-expect'),
      crossingsSha256: sha256(crossingsBytes),
      observationTimetableSha256: sha256(timetableBytes),
    },
    departures: { from: '2026-09-01', through: '2026-12-31', validUntil: '2026-12-31T23:00:00Z' },
    zet: {},
  } as unknown as TransitRelease;
  const world = { net, index, expect, routes: goldenRoutes as ZetRoutes, release, crossingsBytes, timetableBytes };
  worlds.set(feed, world);
  return world;
}

// ---- recording fakes ------------------------------------------------------------

/** What the twin sent out of itself during a replay. */
export interface GoldenSinks {
  /** recordMany batches, with the clock of the tick that sent them. */
  metricBatches: { atMs: number; entries: MetricsEntry[] }[];
  /** recordBatch calls (lane L9's MetricsDO): rows naming their own Zagreb day and hour. */
  metricRows: { atMs: number; rows: HourCounterRow[] }[];
  /** Single record() calls. */
  metricRecords: { atMs: number; event: string; dim1: string; dim2: string }[];
  /** Per-tick batches of the pre-rewrite history outbox. */
  batches: { atMs: number; batch: HistoryBatch }[];
  /** 15-minute deliveries. */
  deliveries: { atMs: number; delivery: HistoryDelivery }[];
  /** Every R2 put, with the clock of the tick that made it. */
  puts: { atMs: number; key: string; bytes: number }[];
  objects: Map<string, Uint8Array>;
}

export function emptySinks(): GoldenSinks {
  return { metricBatches: [], metricRows: [], metricRecords: [], batches: [], deliveries: [], puts: [], objects: new Map() };
}

/** The replay's clock, read by the twin's `now()` and by every fake. */
export const clock = { ms: 0 };

/** The phase of the replay's tick grid (set by installSeams from the fixture's first tick). */
export const replayPhase = { ms: AVAILABLE_AFTER_MS };
let replayFromMs = 0;

/** Answers the history object's acknowledgement; a test may make it fail. */
export const historyBehaviour: { fail: boolean } = { fail: false };

/** The fake MetricsDO's recordBatch: present (lane L9), missing (a MetricsDO before it), or never answering. */
export const metricsBehaviour: { batch: 'present' | 'missing' | 'hang' } = { batch: 'present' };

function fakeNamespace(make: (name: string) => object): DurableObjectNamespace {
  return {
    idFromName: (name: string) => ({ name, toString: () => name, equals: () => false }),
    get: (id: { name: string }) => make(id.name),
  } as unknown as DurableObjectNamespace;
}

function bodyBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value === null || value === undefined) return new Uint8Array(0);
  throw new Error('golden: fake R2 takes bytes or strings only');
}

/** Makes the fake bucket's put of a matching key fail, as a failed R2 write does; and the next
 *  `slowGets` gets of a matching key answer only after `slowMs`. */
export const bucketBehaviour: { failPut: RegExp | null; slowGet: RegExp | null; slowGets: number; slowMs: number; gets: string[] } = {
  failPut: null, slowGet: null, slowGets: 0, slowMs: 0, gets: [],
};

/** An in-memory bucket that counts its class A operations. */
export function fakeBucket(sinks: GoldenSinks): R2Bucket {
  const objectOf = (key: string, bytes: Uint8Array) => ({
    key,
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.slice().buffer,
    text: async () => new TextDecoder().decode(bytes),
    json: async () => JSON.parse(new TextDecoder().decode(bytes)),
    body: new Response(bytes).body,
  });
  return {
    put: async (key: string, value: unknown) => {
      if (bucketBehaviour.failPut?.test(key)) throw new Error(`golden: R2 put of ${key} failed`);
      const bytes = bodyBytes(value);
      sinks.objects.set(key, bytes.slice());
      sinks.puts.push({ atMs: clock.ms, key, bytes: bytes.byteLength });
      return { key, size: bytes.byteLength };
    },
    get: async (key: string) => {
      bucketBehaviour.gets.push(key);
      if (bucketBehaviour.slowGets > 0 && bucketBehaviour.slowGet?.test(key)) {
        bucketBehaviour.slowGets--;
        await new Promise((resolve) => setTimeout(resolve, bucketBehaviour.slowMs));
      }
      const bytes = sinks.objects.get(key);
      return bytes ? objectOf(key, bytes) : null;
    },
    head: async (key: string) => {
      const bytes = sinks.objects.get(key);
      return bytes ? { key, size: bytes.byteLength } : null;
    },
    delete: async (key: string | string[]) => {
      for (const k of Array.isArray(key) ? key : [key]) sinks.objects.delete(k);
    },
    list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }),
  } as unknown as R2Bucket;
}

/** The twin's env with every sibling, the extra assets and the version replaced. */
export function goldenEnv(base: Env, sinks: GoldenSinks): Env {
  const w = goldenWorld();
  const metrics = fakeNamespace(() => ({
    recordMany: async (entries: MetricsEntry[]) => {
      sinks.metricBatches.push({ atMs: clock.ms, entries: structuredClone(entries) });
    },
    recordBatch: async (rows: HourCounterRow[]) => {
      if (metricsBehaviour.batch === 'missing') throw new TypeError('The RPC receiver does not implement the method "recordBatch".');
      if (metricsBehaviour.batch === 'hang') return new Promise<never>(() => {});
      sinks.metricRows.push({ atMs: clock.ms, rows: structuredClone(rows) });
      return { stored: rows.length, dropped: 0 };
    },
    record: async (event: string, dim1 = '', dim2 = '') => {
      sinks.metricRecords.push({ atMs: clock.ms, event, dim1, dim2 });
    },
  }));
  const history = fakeNamespace(() => ({
    ingest: async (batch: HistoryBatch) => {
      if (historyBehaviour.fail) throw new Error('golden: history unavailable');
      sinks.batches.push({ atMs: clock.ms, batch: structuredClone(batch) });
      return { duplicate: false };
    },
    deliver: async (delivery: HistoryDelivery) => {
      if (historyBehaviour.fail) throw new Error('golden: history unavailable');
      const duplicate = sinks.deliveries.some((d) => d.delivery.source === delivery.source && d.delivery.sequence === delivery.sequence
        && d.delivery.month === delivery.month);
      if (!duplicate) sinks.deliveries.push({ atMs: clock.ms, delivery: structuredClone(delivery) });
      return { accepted: !duplicate, duplicate };
    },
  }));
  const assets = {
    fetch: async (input: Request | string) => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      if (url.pathname === '/data/zet-crossings.json') return new Response(w.crossingsBytes);
      if (url.pathname === '/data/zet-observation-timetable.json') return new Response(w.timetableBytes);
      return new Response('not found', { status: 404 });
    },
  } as unknown as Fetcher;
  return {
    ...base,
    METRICS_DO: metrics,
    HISTORY_DO: history,
    ASSETS: assets,
    RECORDINGS: fakeBucket(sinks),
    CF_VERSION_METADATA: { id: GOLDEN_DEPLOYMENT, tag: '', timestamp: '' },
    // The twin's poll phase on the replay's own tick grid, so its alarms and validUntil fall on the ticks.
    ZET_POLL_PHASE_MS: String(replayPhase.ms),
  } as Env;
}

// ---- seams ----------------------------------------------------------------------

/** Installs every module seam for a replay of `frames` in the world of `feed`; returns the upstream's call count. */
export function installSeams(frames: ReplayFrame[], sinks: GoldenSinks, feed: GoldenFeed = '000395'): { calls: () => number } {
  activeFeed = feed;
  const w = goldenWorld(feed);
  replayFromMs = frames[0].headerTs * 1000 + AVAILABLE_AFTER_MS;
  replayPhase.ms = replayFromMs % TICK_MS;
  const deployed: TransitReleaseState = { mode: 'release', release: w.release };
  setDeployedTransitReleaseForTest(deployed);
  setTwinTransitReleaseForTest(async () => deployed);
  setTwinIndexSourceForTest(async () => w.index);
  setTwinNetworkSourceForTest(async () => w.net);
  setTwinExpectSourceForTest(async () => w.expect);
  setTwinOverridesSourceForTest(async () => ({ overrides: [], error: null }));
  setTwinRoutesSourceForTest(async () => w.routes);
  setTwinRecordingBucketForTest(fakeBucket(sinks));
  let calls = 0;
  setTwinUpstreamForTest(async (etag) => {
    calls++;
    let newest: ReplayFrame | null = null;
    for (const frame of frames) {
      if (frame.headerTs * 1000 + AVAILABLE_AFTER_MS <= clock.ms) newest = frame;
      else break;
    }
    if (!newest) return new Response(null, { status: 304 });
    const tag = `"${newest.headerTs}"`;
    if (etag === tag) return new Response(null, { status: 304 });
    return new Response(newest.bytes, { status: 200, headers: { etag: tag, 'content-type': 'application/x-protobuf' } });
  });
  return { calls: () => calls };
}

export function clearSeams(): void {
  setDeployedTransitReleaseForTest(null);
  setTwinTransitReleaseForTest(null);
  setTwinIndexSourceForTest(null);
  setTwinNetworkSourceForTest(null);
  setTwinExpectSourceForTest(null);
  setTwinOverridesSourceForTest(null);
  setTwinRoutesSourceForTest(null);
  setTwinRecordingBucketForTest(null);
  setTwinUpstreamForTest(null);
  activeFeed = '000395';
  historyBehaviour.fail = false;
  metricsBehaviour.batch = 'present';
  Object.assign(bucketBehaviour, { failPut: null, slowGet: null, slowGets: 0, slowMs: 0, gets: [] });
  alarmBehaviour.fail = false;
}

/** Pins the processing identity of a twin that keeps it in its `meta` table (the rewritten storage). */
export function pinSalts(state: DurableObjectState): void {
  for (const [key, value] of [['processing-root-salt', GOLDEN_ROOT_SALT], ['processing-salt', GOLDEN_SALT], ['processing-deployment', GOLDEN_DEPLOYMENT]]) {
    state.storage.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, value);
  }
}

// ---- the replay ------------------------------------------------------------------

export interface AlarmLog {
  /** Every setAlarm the twin asked for, with the tick clock it asked at. */
  set: { atMs: number; alarmMs: number }[];
  /** The alarm currently armed, as getAlarm() answers. */
  armed: number | null;
}

let objectSeq = 0;
const alarmLogs = new WeakMap<object, AlarmLog>();
/** Makes setAlarm throw, as it does once the free plan's daily writes are spent. */
export const alarmBehaviour: { fail: boolean } = { fail: false };

/** A fresh twin with its env swapped and its clock and alarm under the replay's control. */
export async function goldenTwin(
  sinks: GoldenSinks,
  prepare?: (instance: TwinDO, state: DurableObjectState) => void | Promise<void>,
  name = `golden-twin-${++objectSeq}`,
): Promise<{ stub: DurableObjectStub<TwinDO>; alarms: AlarmLog }> {
  const stub = twinStub(env as unknown as Env, name);
  const alarms: AlarmLog = { set: [], armed: null };
  await runInDurableObject(stub, async (instance: TwinDO, state) => {
    const twin = instance as unknown as { env: Env };
    twin.env = goldenEnv(twin.env, sinks);
    vi.spyOn(instance, 'now').mockImplementation(() => clock.ms);
    // These are already-active capture windows, not launch-startup tests. Enable before the first
    // captured tick, never at a leftover end-clock from a previous test or restore scenario.
    const savedClock = clock.ms;
    try {
      clock.ms = replayFromMs - TICK_MS;
      if (!instance.setAcquisition(true).on) throw new Error('golden: live deployment/boundary not configured');
    } finally { clock.ms = savedClock; }
    vi.spyOn(state.storage, 'setAlarm').mockImplementation(async (at: number | Date) => {
      if (alarmBehaviour.fail) throw new Error('Exceeded allowed rows written in Durable Objects free tier.');
      alarms.armed = typeof at === 'number' ? at : at.getTime();
      alarms.set.push({ atMs: clock.ms, alarmMs: alarms.armed });
    });
    vi.spyOn(state.storage, 'getAlarm').mockImplementation(async () => alarms.armed);
    await prepare?.(instance, state);
  });
  alarmLogs.set(stub, alarms);
  return { stub, alarms };
}

/** The published payload's digest: the wire less the collector's own health block. */
export function payloadDigest(payload: unknown): string {
  const copy = structuredClone(payload) as { sources?: { zet?: Record<string, unknown> }; items?: { motion?: { builtAt?: string } }[] } | null;
  if (copy?.sources?.zet) delete copy.sources.zet.collector;
  // The capture was taken with 000398's build stamp. Replaying it must not depend on
  // today's deployed asset timestamp; every other motion field remains in the byte comparison.
  for (const item of copy?.items ?? []) if (typeof item.motion?.builtAt === 'string') item.motion.builtAt = '2026-11-26T11:01:12.000Z';
  return sha256(JSON.stringify(copy));
}

export interface TickTrace {
  atMs: number;
  outcome: string;
  digest: string;
}

export interface ReplayOptions {
  /** First and last tick clock; default: the fixture's first and last frame plus the availability lag (plus one tick). */
  fromMs?: number;
  throughMs?: number;
  /** Runs inside the object after every tick. */
  afterTick?: (instance: TwinDO, state: DurableObjectState, atMs: number) => void | Promise<void>;
}

export function replaySpan(frames: ReplayFrame[]): { fromMs: number; throughMs: number } {
  return { fromMs: frames[0].headerTs * 1000 + AVAILABLE_AFTER_MS, throughMs: frames[frames.length - 1].headerTs * 1000 + AVAILABLE_AFTER_MS + TICK_MS };
}

/** Fires the alarm once per tick of the span and records each tick's outcome and payload digest. */
export async function replayTicks(stub: DurableObjectStub<TwinDO>, frames: ReplayFrame[], options: ReplayOptions = {}): Promise<TickTrace[]> {
  const span = replaySpan(frames);
  const fromMs = options.fromMs ?? span.fromMs;
  const throughMs = options.throughMs ?? span.throughMs;
  const trace: TickTrace[] = [];
  for (let t = fromMs; t <= throughMs; t += TICK_MS) {
    clock.ms = t;
    // The alarm that fires now is no longer armed.
    const log = alarmLogs.get(stub);
    if (log) log.armed = null;
    trace.push(await runInDurableObject(stub, async (instance: TwinDO, state) => {
      await instance.alarm();
      const twin = instance as unknown as { payload: unknown };
      const report = instance.lastReportForTest();
      await options.afterTick?.(instance, state, t);
      return { atMs: t, outcome: report?.outcome ?? 'none', digest: payloadDigest(twin.payload) };
    }));
  }
  return trace;
}

/** Sums of every counter the twin sent, by `event|dim1|dim2`, keys sorted. */
export function metricSums(sinks: GoldenSinks): Record<string, number> {
  const sums = new Map<string, number>();
  const add = (event: string, dim1 = '', dim2 = '', n = 1) => {
    const key = `${event}|${dim1}|${dim2}`;
    sums.set(key, (sums.get(key) ?? 0) + n);
  };
  for (const { entries } of sinks.metricBatches) for (const e of entries) add(e.event, e.dim1, e.dim2, e.count ?? 1);
  for (const { rows } of sinks.metricRows) for (const r of rows) add(r.event, r.dim1, r.dim2, r.count);
  for (const r of sinks.metricRecords) add(r.event, r.dim1, r.dim2);
  return Object.fromEntries([...sums.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** A value with every object's keys sorted, for a stable JSON form. */
export function canonical<T>(value: T): T {
  if (Array.isArray(value)) return value.map(canonical) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])])) as T;
  }
  return value;
}

/** What the golden files hold for one fixture (besides the deliveries). */
export interface TwinGolden {
  fixture: GoldenFixture;
  ticks: TickTrace[];
  /** twin_hindsight, twin_hindsight_sign, twin_order and twin_plan sums. */
  hindsight: Record<string, number>;
  /** Every other counter the twin wrote. */
  events: Record<string, number>;
  forecastDaily: { mode: string; day: string; horizon: number; provenance: string; body: string }[];
  learned: unknown;
}

export interface DeliveryGolden {
  fixture: GoldenFixture;
  /** Windows a later tick closed: what the twin delivers during the replay. */
  complete: HistoryDelivery[];
  /** The window still open at the last tick, for consumers that want every item. */
  tail: HistoryDelivery[];
}

const HINDSIGHT_EVENTS = new Set(['twin_hindsight', 'twin_hindsight_sign', 'twin_order', 'twin_plan']);

export function splitMetricSums(sums: Record<string, number>): { hindsight: Record<string, number>; events: Record<string, number> } {
  const hindsight: Record<string, number> = {};
  const events: Record<string, number> = {};
  for (const [key, n] of Object.entries(sums)) (HINDSIGHT_EVENTS.has(key.split('|')[0]) ? hindsight : events)[key] = n;
  return { hindsight, events };
}
