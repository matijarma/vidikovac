import { expect, it } from 'vitest';
import { crc32, deflateRawSync } from 'node:zlib';
import { buildObservationTimetable, compactTrips } from '../../scripts/build-observation-timetable.mjs';
import { observationTrip, type ObservationTimetableV2, type ObservationTrip } from '../../shared/motion/observation-timetable';
interface ZipInput {
  name: string;
  data: string;
  method: 0 | 8;
}

/** Builds a valid zip (local headers, central directory, EOCD) with no library.
 *  Copied from test/scripts/gtfs-routes.test.ts's helper of the same shape. */
function makeZip(files: ZipInput[]): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const raw = enc.encode(f.data);
    const packed = f.method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const crc = crc32(raw);

    const local = new Uint8Array(30 + nameBytes.length + packed.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, f.method, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, packed.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    local.set(packed, 30 + nameBytes.length);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, f.method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, packed.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const parts = [...locals, ...centrals, eocd];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}
it.each([
  ['000399', ['day8', 'night35Out', 'night35Back']],
  ['000398', ['day8']],
  [undefined, ['day8']],
] as const)('selects observation trips using archive feed %s, not the supplied output stamp', async (archiveFeed, expectedTrips) => {
  const zip = makeZip([
    ...(archiveFeed ? [{ name: 'feed_info.txt', method: 8 as const, data: `feed_version\n${archiveFeed}\n` }] : []),
    { name: 'routes.txt', method: 8, data: 'route_id,route_short_name,route_long_name,route_type\n8,8,Mihaljevac-Zapruđe,0\n35,35,Kvatern.trg - Hrelić,3\n101,101,Brit.trg-Šestine,3\n' },
    { name: 'trips.txt', method: 8, data: 'route_id,service_id,trip_id,trip_headsign,direction_id\n8,wd,day8,Mihaljevac,1\n35,wd,night35Out,Hrelić,0\n35,wd,night35Back,Kvat. trg,1\n101,wd,bus101,Šestine,0\n' },
    { name: 'calendar_dates.txt', method: 8, data: 'service_id,date,exception_type\nwd,20261215,1\n' },
    {
      name: 'stop_times.txt',
      method: 8,
      data: 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n' +
        'night35Out,25:00:00,25:00:00,185_4,1\nnight35Out,25:05:00,25:05:00,2118_4,2\n' +
        'night35Back,25:15:00,25:15:00,2118_3,1\nnight35Back,25:40:00,25:40:00,236_13,2\n',
    },
  ]);
  const table = await buildObservationTimetable(zip, '000399');
  expect(Object.keys(table.trips)).toEqual(expectedTrips);
  if (archiveFeed === '000399') {
    expect(observationTrip(table, 'night35Out')!.stops.map(([id]) => id)).toEqual(['185_4', '2118_4']);
    expect(observationTrip(table, 'night35Back')!.stops.map(([id]) => id)).toEqual(['2118_3', '236_13']);
  }
});

it.each(['', '   '])('rejects a blank route type (%j) rather than including it as a tram', async (type) => {
  const zip = makeZip([
    { name: 'routes.txt', method: 8, data: `route_id,route_type\n35,${type}\n` },
    { name: 'trips.txt', method: 8, data: 'route_id,service_id,trip_id\n35,wd,t\n' },
    { name: 'calendar_dates.txt', method: 8, data: 'service_id,date,exception_type\nwd,20261215,1\n' },
    { name: 'stop_times.txt', method: 8, data: 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\nt,25:00:00,25:00:00,2118_4,1\n' },
  ]);
  await expect(buildObservationTimetable(zip, 'test')).rejects.toThrow(/route 35 has a non-integer route_type/);
});

it('resolves GTFS default/conditional/no pickup in the source and preserves original times/calendar', async () => {
  const zip = makeZip([
    { name: 'routes.txt', method: 8, data: 'route_id,route_type\n3,0\n109,3\n' },
    { name: 'trips.txt', method: 8, data: 'route_id,service_id,trip_id\n3,wd,t\n109,wd,b\n' },
    {
      name: 'calendar.txt',
      method: 8,
      data: 'service_id,start_date,end_date,monday,tuesday,wednesday,thursday,friday,saturday,sunday\nwd,20261101,20261231,1,1,1,1,1,0,0\n',
    },
    { name: 'calendar_dates.txt', method: 8, data: 'service_id,date,exception_type\nwd,20261123,2\n' },
    {
      name: 'stop_times.txt',
      method: 8,
      data: 'trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type\nt,25:00:00,25:01:00,a,1,\nt,25:03:00,25:03:00,b,2,2\nt,25:05:00,25:05:00,c,3,1\n',
    },
  ]);
  const table = await buildObservationTimetable(zip, 'test');
  expect(observationTrip(table, 't')).toEqual({ service: 'wd', stops: [
    ['a', 90000, 90060, true],
    ['b', 90180, 90180, null],
    ['c', 90300, 90300, false],
  ] });
  expect(observationTrip(table, 'b')).toBeUndefined();
  expect(observationTrip(table, 'constructor')).toBeUndefined();
  expect(table.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(table.services.wd.exceptions['2026-11-23']).toBe(false);
});

it('stores what trips share once and reads every trip back as it was', () => {
  const at = (start: number, wait = 0): ObservationTrip['stops'] => [['a', start, start + wait, true], ['b', start + 90, start + 90, null], ['c', start + 200, start + 200, false]];
  const trips: Record<string, ObservationTrip> = {
    early: { service: 'wd', stops: at(18_000) },
    late: { service: 'we', stops: at(90_000) },
    waits: { service: 'wd', stops: at(20_000, 30) },
    boards: { service: 'wd', stops: at(18_000).map(([id, a, d]): ObservationTrip['stops'][number] => [id, a, d, true]) },
    back: { service: 'wd', stops: [...at(18_000)].reverse().map(([id], i): ObservationTrip['stops'][number] => [id, 30_000 + i * 60, 30_000 + i * 60, true]) },
  };
  const compact = compactTrips(trips);
  expect([compact.patterns.length, compact.pickups.length, compact.profiles.length]).toEqual([2, 2, 3]);
  const table: ObservationTimetableV2 = { version: 2, feedVersion: 'test', sourceSha256: 'a'.repeat(64), services: {}, ...compact };
  for (const id of Object.keys(trips)) expect(observationTrip(JSON.parse(JSON.stringify(table)) as ObservationTimetableV2, id)).toEqual(trips[id]);
});
