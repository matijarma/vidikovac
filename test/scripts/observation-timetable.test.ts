import { expect, it } from 'vitest';
import { crc32, deflateRawSync } from 'node:zlib';
import { buildObservationTimetable } from '../../scripts/build-observation-timetable.mjs';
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
  expect(table.trips.t.stops).toEqual([
    ['a', 90000, 90060, true],
    ['b', 90180, 90180, null],
    ['c', 90300, 90300, false],
  ]);
  expect(table.trips.b).toBeUndefined();
  expect(table.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(table.services.wd.exceptions['2026-11-23']).toBe(false);
});
