#!/usr/bin/env node
// Offline source builder: run on the SAME immutable ZIP as motion/departures.
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createInflateRaw } from 'node:zlib';
import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { readZipEntries, extractEntry, parseCsv, localFileDataOffset, routesFromZip } from './gtfs-routes.mjs';
import { parseGtfsTime } from './gtfs-trips.mjs';
/** Trips as `{ service, stops: [id, arrival, departure, pickup][] }` -> the version 2 tables, each stop list, pickup row
 *  and running-time profile stored once (shared/motion/observation-timetable.ts reads them back). */
export function compactTrips(trips) {
  const table = () => {
    const rows = [], seen = new Map();
    return {
      rows,
      add(row) {
        const key = JSON.stringify(row);
        if (!seen.has(key)) seen.set(key, rows.push(row) - 1);
        return seen.get(key);
      },
    };
  };
  const patterns = table(), pickups = table(), profiles = table(), out = {};
  for (const [id, { service, stops }] of Object.entries(trips)) {
    const start = stops[0]?.[1] ?? 0;
    const arrivals = stops.map((s) => s[1] - start), departures = stops.map((s) => s[2] - start);
    out[id] = [
      service,
      patterns.add(stops.map((s) => s[0])),
      pickups.add(stops.map((s) => (s[3] === null ? '?' : s[3] ? '1' : '0')).join('')),
      profiles.add([arrivals, departures.every((d, i) => d === arrivals[i]) ? null : departures]),
      start,
    ];
  }
  return { patterns: patterns.rows, pickups: pickups.rows, profiles: profiles.rows, trips: out };
}
export async function buildObservationTimetable(zip, feedVersion) {
  const entries = readZipEntries(zip),
    entry = (name) => entries.find((e) => e.name === name);
  const records = (name) => {
    const e = entry(name);
    if (!e) return [];
    const rows = parseCsv(new TextDecoder().decode(extractEntry(zip, e)));
    return rows
      .slice(1)
      .filter((r) => r.length > 1)
      .map((r) => Object.fromEntries(rows[0].map((h, i) => [h, r[i] ?? ''])));
  };
  const date = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  const routes = routesFromZip(zip, { entries, requiredNameColumns: [] });
  const services = {},
    trips = {};
  for (const r of records('calendar.txt'))
    services[r.service_id] = {
      start: date(r.start_date),
      end: date(r.end_date),
      weekdays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].flatMap((d, i) =>
        r[d] === '1' ? [i] : [],
      ),
      exceptions: {},
    };
  for (const r of records('calendar_dates.txt')) {
    const s = (services[r.service_id] ??= { start: '9999-12-31', end: '0001-01-01', weekdays: [], exceptions: {} });
    s.exceptions[date(r.date)] = r.exception_type === '1';
  }
  for (const r of records('trips.txt'))
    if (routes[r.route_id]?.type === 0) trips[r.trip_id] = { service: r.service_id, stops: [] };
  const e = entry('stop_times.txt');
  if (!e) throw new Error('missing stop_times');
  const start = localFileDataOffset(zip, e),
    input = Readable.from([zip.subarray(start, start + e.compressedSize)]);
  const lines = createInterface({
    input: e.method === 8 ? input.pipe(createInflateRaw()) : input,
    crlfDelay: Infinity,
  });
  let header;
  for await (const line of lines) {
    const row = parseCsv(line)[0];
    if (!row) continue;
    if (!header) {
      header = row;
      continue;
    }
    const r = Object.fromEntries(header.map((h, i) => [h, row[i] ?? '']));
    const trip = trips[r.trip_id];
    if (!trip) continue;
    // GTFS default belongs HERE, at the source; conditional pickup stays unknown.
    const pickup = r.pickup_type === '' || r.pickup_type === '0' ? true : r.pickup_type === '1' ? false : null;
    trip.stops.push([
      r.stop_id,
      parseGtfsTime(r.arrival_time),
      parseGtfsTime(r.departure_time),
      pickup,
      Number(r.stop_sequence),
    ]);
  }
  for (const trip of Object.values(trips)) {
    trip.stops.sort((a, b) => a[4] - b[4]);
    trip.stops = trip.stops.map((s) => s.slice(0, 4));
  }
  if (!Object.keys(trips).length || !Object.keys(services).length) throw new Error('observation timetable empty');
  return { version: 2, feedVersion, sourceSha256: createHash('sha256').update(zip).digest('hex'), services, ...compactTrips(trips) };
}
if (process.argv[1]?.endsWith('build-observation-timetable.mjs')) {
  const [zip, network, out] = process.argv.slice(2);
  if (!out) throw new Error('usage: build-observation-timetable.mjs source.zip zet-network.json output.json');
  const n = JSON.parse(await readFile(network, 'utf8'));
  await writeFile(out, JSON.stringify(await buildObservationTimetable(await readFile(zip), n.feedVersion)) + '\n');
}
