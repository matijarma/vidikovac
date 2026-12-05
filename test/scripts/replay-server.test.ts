import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createReplay,
  dayShiftFor,
  DEFAULT_CORPUS,
  etagMatches,
  headerTimestamp,
  hourWindow,
  listen,
  loadHour,
  parseArgs,
  selectFrame,
  shiftDate,
  shiftFeed,
} from '../../scripts/replay-server.mjs';

// scripts/replay-server.mjs serves one recorded hour of ZET's GTFS-realtime
// feed as if it were live, for local review without polling ZET. Here on tiny
// synthetic frames encoded with gtfs-realtime-bindings (the library the
// twin's decoder uses), so nothing depends on the private corpus.

const { FeedMessage } = GtfsRealtimeBindings.transit_realtime;

/** 3 Dec 2026 16:00 in Zagreb (CET, UTC+1), in epoch seconds. */
const HOUR_16 = Date.UTC(2026, 11, 3, 15) / 1000;

/** protobufjs returns 64-bit fields as Long objects that stringify to decimals. */
const num = (value: unknown): number => Number(String(value));

/** One ZET-shaped frame: a trip update with stop times, a vehicle, an alert with an active period. */
function frame(headerTs: number, startDate = '20261203'): Uint8Array {
  const trip = { tripId: '0_11_1_6_1', routeId: '6', startDate, startTime: '15:58:00' };
  return FeedMessage.encode({
    header: { gtfsRealtimeVersion: '1.0', incrementality: 0, timestamp: headerTs },
    entity: [
      {
        id: 'tu-6',
        tripUpdate: {
          trip,
          timestamp: headerTs - 20,
          stopTimeUpdate: [
            { stopSequence: 4, stopId: '101_1', arrival: { delay: -23, time: headerTs + 15 }, departure: { delay: -23, time: headerTs + 15 } },
            { stopSequence: 5, stopId: '102_1', departure: { delay: 0 } },
          ],
        },
      },
      { id: 'veh-6', vehicle: { trip, position: { latitude: 45.81, longitude: 15.97 }, vehicle: { id: '2201' }, timestamp: headerTs - 5 } },
      {
        id: 'alert',
        alert: {
          activePeriod: [{ start: headerTs - 3600, end: headerTs + 3600 }],
          informedEntity: [{ routeId: '6' }],
          headerText: { translation: [{ text: 'Obavijest', language: 'hr' }] },
        },
      },
    ],
  }).finish();
}

function decoded(bytes: Uint8Array) {
  const feed = FeedMessage.decode(bytes);
  const [tu, veh, alert] = feed.entity;
  const stops = tu.tripUpdate?.stopTimeUpdate ?? [];
  return {
    header: num(feed.header.timestamp),
    tuTs: num(tu.tripUpdate?.timestamp),
    tuStart: tu.tripUpdate?.trip.startDate,
    tuStartTime: tu.tripUpdate?.trip.startTime,
    arrival: num(stops[0]?.arrival?.time),
    departure: num(stops[0]?.departure?.time),
    delays: [stops[0]?.arrival?.delay, stops[0]?.departure?.delay, stops[1]?.departure?.delay],
    secondHasTime: Boolean(stops[1]?.departure && Object.prototype.hasOwnProperty.call(stops[1].departure, 'time')),
    stopIds: stops.map((stop) => stop.stopId),
    vehTs: num(veh.vehicle?.timestamp),
    vehStart: veh.vehicle?.trip?.startDate,
    vehId: veh.vehicle?.vehicle?.id,
    lat: veh.vehicle?.position?.latitude,
    lon: veh.vehicle?.position?.longitude,
    period: [num(alert.alert?.activePeriod?.[0]?.start), num(alert.alert?.activePeriod?.[0]?.end)],
    alertText: alert.alert?.headerText?.translation?.[0]?.text,
  };
}

describe('shiftFeed', () => {
  it('moves header, trip update, stop time, vehicle and alert times by the delta and nothing else', () => {
    const header = HOUR_16 + 600;
    const delta = 2 * 86400 + 7 * 3600 + 123;
    const before = decoded(frame(header));
    const after = decoded(shiftFeed(frame(header), delta));
    expect(after.header).toBe(header + delta);
    expect(after.tuTs).toBe(header - 20 + delta);
    expect(after.arrival).toBe(header + 15 + delta);
    expect(after.departure).toBe(header + 15 + delta);
    expect(after.vehTs).toBe(header - 5 + delta);
    expect(after.period).toEqual([header - 3600 + delta, header + 3600 + delta]);
    // Delays, an absent time, ids, positions, text and (with no day shift) dates stay as recorded.
    expect(after.delays).toEqual([-23, -23, 0]);
    expect(after.secondHasTime).toBe(false);
    expect({ ...after, header: 0, tuTs: 0, arrival: 0, departure: 0, vehTs: 0, period: [] })
      .toEqual({ ...before, header: 0, tuTs: 0, arrival: 0, departure: 0, vehTs: 0, period: [] });
    expect(after.tuStart).toBe('20261203');
    expect(after.tuStartTime).toBe('15:58:00');
  });

  it('leaves every other byte as it was: no shift is the identity, and shifting back restores the frame', () => {
    const bytes = frame(HOUR_16 + 600);
    expect(shiftFeed(bytes, 0, 0)).toBe(bytes);
    const there = shiftFeed(bytes, 3 * 86400 + 5, 3);
    expect(Buffer.from(there).equals(Buffer.from(bytes))).toBe(false);
    expect(Buffer.from(shiftFeed(there, -(3 * 86400 + 5), -3)).equals(Buffer.from(bytes))).toBe(true);
  });

  it('re-encodes the lengths of enclosing messages when a time grows a byte, and keeps unknown fields', () => {
    // Times of 100 fit one varint byte, 300 needs two: the vehicle, its entity and the header all grow.
    const small = frame(100);
    // An unknown field 9000 (GTFS-RT's private range) after the entities: a string "kept".
    const unknown = Uint8Array.from([0xc2, 0xb2, 0x04, 4, 0x6b, 0x65, 0x70, 0x74]);
    const bytes = Buffer.concat([small, unknown]);
    const shifted = shiftFeed(bytes, 200);
    expect(shifted.length).toBeGreaterThan(bytes.length);
    expect(Buffer.from(shifted.subarray(shifted.length - unknown.length)).equals(Buffer.from(unknown))).toBe(true);
    const after = decoded(shifted);
    expect(after.header).toBe(300);
    expect(after.vehTs).toBe(295);
    expect(after.tuTs).toBe(280);
    expect(after.arrival).toBe(315);
    expect(after.vehId).toBe('2201');
    expect(after.alertText).toBe('Obavijest');
    expect(headerTimestamp(shifted)).toBe(300);
  });

  it('throws on a truncated frame', () => {
    const bytes = frame(HOUR_16);
    expect(() => shiftFeed(bytes.subarray(0, bytes.length - 3), 60)).toThrow(RangeError);
  });
});

describe('trip start dates', () => {
  it('shiftDate moves a YYYYMMDD date by whole days across month and year ends', () => {
    expect(shiftDate('20261203', 2)).toBe('20261205');
    expect(shiftDate('20261231', 1)).toBe('20270101');
    expect(shiftDate('20270101', -1)).toBe('20261231');
    expect(shiftDate('2026-12-03', 1)).toBeNull();
  });

  it('shiftFeed moves trip and vehicle start dates across a day boundary', () => {
    const after = decoded(shiftFeed(frame(HOUR_16, '20261231'), 86400 + 60, 1));
    expect(after.tuStart).toBe('20270101');
    expect(after.vehStart).toBe('20270101');
    expect(after.header).toBe(HOUR_16 + 86400 + 60);
  });

  it('dayShiftFor counts service days, which turn over at 04:00 local', () => {
    const zagreb = (day: number, hour: number, minute = 0) => Date.UTC(2026, 11, day, hour - 1, minute) / 1000;
    expect(dayShiftFor(HOUR_16, 0)).toBe(0);
    // 16:00 on 3 Dec replayed from 23:30 on 5 Dec, and the loop after it at 00:30 on 6 Dec: still the 5th's service.
    expect(dayShiftFor(HOUR_16, zagreb(5, 23, 30) - HOUR_16)).toBe(2);
    expect(dayShiftFor(HOUR_16, zagreb(6, 0, 30) - HOUR_16)).toBe(2);
    expect(dayShiftFor(HOUR_16, zagreb(6, 4, 30) - HOUR_16)).toBe(3);
    // The 07:00 hour replayed in the evening stays on that evening's date.
    const hour07 = zagreb(3, 7);
    expect(dayShiftFor(hour07, zagreb(7, 20) - hour07)).toBe(4);
  });
});

describe('hourWindow', () => {
  it('maps a local Zagreb hour of the service day to UTC, small hours on the next date', () => {
    expect(hourWindow('2026-12-03', 16)).toEqual({ startSec: HOUR_16, endSec: HOUR_16 + 3600 });
    expect(hourWindow('2026-12-03', 7).startSec).toBe(Date.UTC(2026, 11, 3, 6) / 1000);
    expect(hourWindow('2026-12-03', 2).startSec).toBe(Date.UTC(2026, 11, 4, 1) / 1000);
    expect(hourWindow('2026-07-01', 16).startSec).toBe(Date.UTC(2026, 6, 1, 14) / 1000);
  });
});

describe('frame selection', () => {
  const offsets = [4_000, 15_000, 26_000, 3_590_000];

  it('picks the latest frame at or before now within the hour', () => {
    expect(selectFrame(offsets, 4_000)).toEqual({ index: 0, loop: 0 });
    expect(selectFrame(offsets, 14_999)).toEqual({ index: 0, loop: 0 });
    expect(selectFrame(offsets, 15_000)).toEqual({ index: 1, loop: 0 });
    expect(selectFrame(offsets, 3_599_999)).toEqual({ index: 3, loop: 0 });
  });

  it('loops after the hour, and before the first frame serves the previous loop\'s last', () => {
    expect(selectFrame(offsets, 3_600_000)).toEqual({ index: 3, loop: 0 });
    expect(selectFrame(offsets, 3_604_000)).toEqual({ index: 0, loop: 1 });
    expect(selectFrame(offsets, 2 * 3_600_000 + 20_000)).toEqual({ index: 1, loop: 2 });
    expect(selectFrame(offsets, 0)).toEqual({ index: 3, loop: -1 });
  });

  it('createReplay shifts the chosen frame so its header is the moment it is served', () => {
    const serverStartSec = Date.UTC(2026, 11, 5, 13) / 1000;
    const frames = [4, 15, 26].map((x) => ({ headerSec: HOUR_16 + x, bytes: frame(HOUR_16 + x) }));
    const replay = createReplay({ frames, hourStartSec: HOUR_16, serverStartSec });
    const first = replay.at((serverStartSec + 15) * 1000 + 500);
    expect(first.index).toBe(1);
    expect(first.shiftedSec).toBe(serverStartSec + 15);
    expect(decoded(first.bytes).header).toBe(serverStartSec + 15);
    expect(decoded(first.bytes).tuStart).toBe('20261205');
    expect(replay.at((serverStartSec + 25) * 1000).etag).toBe(first.etag);
    const looped = replay.at((serverStartSec + 3600 + 4) * 1000);
    expect([looped.index, looped.loop]).toEqual([0, 1]);
    expect(decoded(looped.bytes).header).toBe(serverStartSec + 3604);
    expect(looped.etag).not.toBe(first.etag);
  });
});

describe('HTTP', () => {
  const serverStartSec = Date.UTC(2026, 11, 5, 13) / 1000;
  let clockMs = serverStartSec * 1000;
  let close: () => Promise<void>;
  let base: string;

  beforeAll(async () => {
    const frames = [4, 15, 26].map((x) => ({ headerSec: HOUR_16 + x, bytes: frame(HOUR_16 + x) }));
    const replay = createReplay({ frames, hourStartSec: HOUR_16, serverStartSec });
    const { server, port } = await listen({ replay, port: 0, now: () => clockMs, info: { corpus: 'synthetic', hour: 16 } });
    expect((server.address() as AddressInfo).address).toBe('127.0.0.1');
    base = `http://127.0.0.1:${port}`;
    close = () => new Promise((done) => { server.close(() => done()); server.closeAllConnections(); });
  });

  afterAll(async () => {
    await close();
  });

  it('serves the current frame with a strong ETag and answers 304 to If-None-Match', async () => {
    clockMs = (serverStartSec + 5) * 1000;
    const first = await fetch(`${base}/gtfs-rt-protobuf`);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('application/x-protobuf');
    const etag = first.headers.get('etag') ?? '';
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(decoded(new Uint8Array(await first.arrayBuffer())).header).toBe(serverStartSec + 4);

    const again = await fetch(`${base}/gtfs-rt-protobuf`, { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
    expect(again.headers.get('etag')).toBe(etag);
    expect((await again.arrayBuffer()).byteLength).toBe(0);

    clockMs = (serverStartSec + 16) * 1000;
    const next = await fetch(`${base}/gtfs-rt-protobuf`, { headers: { 'if-none-match': etag } });
    expect(next.status).toBe(200);
    expect(next.headers.get('etag')).not.toBe(etag);
    expect(decoded(new Uint8Array(await next.arrayBuffer())).header).toBe(serverStartSec + 15);
  });

  it('reports health and answers 404 to anything else', async () => {
    clockMs = (serverStartSec + 30) * 1000;
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    const body = await health.json();
    expect(body).toMatchObject({ ok: true, corpus: 'synthetic', hour: 16, frames: 3 });
    expect(body.current).toMatchObject({ index: 2, originalSec: HOUR_16 + 26, shiftedSec: serverStartSec + 26 });
    expect(body.current.original).toBe('2026-12-03T15:00:26.000Z');

    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/gtfs-rt-protobuf/x`)).status).toBe(404);
    expect((await fetch(`${base}/gtfs-rt-protobuf`, { method: 'POST' })).status).toBe(404);
  });

  it('etagMatches compares weakly, lists and *', () => {
    expect(etagMatches('"a"', '"a"')).toBe(true);
    expect(etagMatches('W/"a"', '"a"')).toBe(true);
    expect(etagMatches('"b", "a"', '"a"')).toBe(true);
    expect(etagMatches('*', '"a"')).toBe(true);
    expect(etagMatches('"b"', '"a"')).toBe(false);
    expect(etagMatches(undefined, '"a"')).toBe(false);
  });
});

describe('loadHour', () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'replay-server-'));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const hhmmss = (sec: number) => new Date(sec * 1000).toISOString().slice(11, 19).replaceAll(':', '');

  it('reads only the hour from the header-named layout, ignoring the capture mirror', () => {
    const corpus = join(root, 'legacy');
    const dir = join(corpus, 'objects', 'zet-rt', '2026', '12', '03');
    const mirror = join(corpus, 'objects', 'zet-rt', 'capture', '2026', '12', '03');
    mkdirSync(dir, { recursive: true });
    mkdirSync(mirror, { recursive: true });
    writeFileSync(join(corpus, 'manifest.json'), JSON.stringify({ schema: 1, serviceDate: '2026-12-03', objects: [] }));
    for (const x of [-1, 4, 15, 3598, 3600]) {
      writeFileSync(join(dir, `${hhmmss(HOUR_16 + x)}-${HOUR_16 + x}.pb`), frame(HOUR_16 + x));
      writeFileSync(join(mirror, `${(HOUR_16 + x + 4) * 1000}-1-${'a'.repeat(64)}.pb`), frame(HOUR_16 + x));
    }
    writeFileSync(join(dir, `${hhmmss(HOUR_16 + 20)}-${HOUR_16 + 20}.pb`), Uint8Array.from([0x0a, 0x7f]));
    const loaded = loadHour({ corpus, hour: 16 });
    expect(loaded.serviceDate).toBe('2026-12-03');
    expect(loaded.layout).toBe('legacy');
    expect(loaded.frames.map((f) => f.headerSec - HOUR_16)).toEqual([4, 15, 3598]);
    expect(loaded.unreadable).toBe(1);
  });

  it('falls back to the capture layout and places each frame by its header, not its fetch time', () => {
    const corpus = join(root, 'only-capture', '2026-12-03');
    const dir = join(corpus, 'objects', 'zet-rt', 'capture', '2026', '12', '03');
    mkdirSync(dir, { recursive: true });
    // Fetched two seconds into the hour but published before it; fetched after the hour but published inside it.
    const cases = [
      { fetchMs: (HOUR_16 + 2) * 1000 + 680, header: HOUR_16 - 2 },
      { fetchMs: (HOUR_16 + 14) * 1000 + 680, header: HOUR_16 + 10 },
      { fetchMs: (HOUR_16 + 3601) * 1000 + 680, header: HOUR_16 + 3597 },
    ];
    for (const [i, c] of cases.entries()) {
      writeFileSync(join(dir, `${c.fetchMs}-${i}-${'b'.repeat(64)}.pb`), frame(c.header));
      writeFileSync(join(dir, `${c.fetchMs}-${i}-${'b'.repeat(64)}.json`), '{}');
    }
    const loaded = loadHour({ corpus, hour: 16 });
    expect(loaded.serviceDate).toBe('2026-12-03');
    expect(loaded.layout).toBe('capture');
    expect(loaded.frames.map((f) => f.headerSec - HOUR_16)).toEqual([10, 3597]);
  });
});

describe('parseArgs', () => {
  it('defaults to the sealed 3 Dec corpus, 16:00 and port 18726', () => {
    expect(parseArgs([])).toEqual({ corpus: DEFAULT_CORPUS, hour: 16, port: 18726, verbose: false, help: false });
  });

  it('reads the flags and refuses bad values', () => {
    expect(parseArgs(['--corpus', '/tmp/c', '--hour', '07', '--port=0', '--verbose']))
      .toEqual({ corpus: '/tmp/c', hour: 7, port: 0, verbose: true, help: false });
    expect(() => parseArgs(['--hour', '24'])).toThrow(/--hour/);
    expect(() => parseArgs(['--port', 'x'])).toThrow(/--port/);
    expect(() => parseArgs(['--live'])).toThrow(/unknown argument/);
  });
});
