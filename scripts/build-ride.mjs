#!/usr/bin/env node
// The ride the statistics page takes apart ("Od signala do karte"), once, by hand:
//
//   node scripts/build-ride.mjs <dir of .pb frames> <dir of artefacts> <vehicle id>
//
// Writes app/public/data/ride.json, and centre.json with every tram that used the same tracks in those minutes. Both are
// committed: they are recordings, not something that changes.
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..'), [frames, artefacts, vehicle] = process.argv.slice(2);
if (!vehicle) { console.error('usage: build-ride.mjs <frames> <artefacts> <vehicle>'); process.exit(2); }
const { outputFiles } = await build({ stdin: { contents: `export * from './scripts/ride-core'; export { toLonLat, toPlane } from './shared/motion/geo';`, resolveDir: root, loader: 'ts' },
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022', external: ['cloudflare:*'], logLevel: 'error' });
const { loadEngine, ridesOf, toLonLat, toPlane } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
const engine = loadEngine(artefacts), net = engine.net, rides = await ridesOf(frames, engine), ride = rides.get(vehicle);
if (!ride) throw new Error('no such tram on rails');
const r1 = (v) => Math.round(v * 10) / 10, r5 = (v) => Math.round(v * 1e5) / 1e5;
const middle = ride.steps[ride.steps.length >> 1], steps = ride.steps.filter((s) => s.path === middle.path && s.trip === middle.trip), t0 = steps[0].at;
const from = Math.max(0, Math.min(...steps.map((s) => s.s)) - 150), to = Math.min(net.paths[middle.path].len, Math.max(...steps.map((s) => s.s)) + 400);
// The track itself, a point every 15 m: enough for a street-level drawing.
const line = [];
for (let s = from; s <= to; s += 15) { const [lon, lat] = toLonLat(net.toPathPoint(middle.path, s)); line.push([r5(lon), r5(lat)]); }
// Every other track within sight of it.
const rails = [], own = new Set(net.paths[middle.path].edges);
net.edges.forEach((edge, i) => { if (!own.has(i) && edge.pts.some((p) => { const hit = net.projectOntoPath(middle.path, p); return hit.d > 4 && hit.d < 450 && hit.s > from && hit.s < to; })) rails.push(edge.pts.map((p) => { const [lon, lat] = toLonLat(p); return [r5(lon), r5(lat)]; })); });
const reports = [];
for (const s of steps) if (!reports.length || s.fix[0] !== reports.at(-1).key) reports.push({ key: s.fix[0], row: [s.fix[0] - t0, r5(s.fix[1]), r5(s.fix[2]), s.s, s.off, s.at - t0] });
// The trams it stood behind, where they were on this same track.
const ahead = {};
for (const id of new Set(steps.map((s) => s.leader).filter(Boolean))) {
  const other = rides.get(id);
  if (!other) continue;
  const at = [];
  for (const s of other.steps) { const p = toPlane(s.fix[1], s.fix[2]), hit = net.projectOntoPath(middle.path, p); if (hit.d < 30 && hit.s >= from && hit.s <= to && (!at.length || at.at(-1)[2] !== s.fix[0])) at.push([s.fix[0] - t0, r1(hit.s), s.fix[0]]); }
  if (at.length > 1) ahead[id] = { line: other.route, at: at.map(([t, s]) => [t, s]) };
}
const names = Object.keys(ahead);
const out = { version: 1, line: ride.route, headsign: null, start: t0, from, step: 15, track: line, rails,
  stops: net.stopsOnPath(middle.path).filter(({ s }) => s >= from && s <= to).map(({ stop, s }) => [stop.name, r1(s)]),
  // [report time, lon, lat, metres along the track, metres off it, when the frame with it arrived]; seconds from the start.
  reports: reports.map((r) => r.row),
  // [frame time, tram ahead (index into `ahead`) or -1, [seconds after the frame, metres], ...].
  plans: steps.map((s) => [s.at - t0, names.indexOf(s.leader ?? ''), s.plan]), ahead: names.map((id) => ahead[id]) };
writeFileSync(join(root, 'app/public/data/ride.json'), JSON.stringify(out) + '\n');
console.log(`line ${out.line}, ${Math.round(to - from)} m, ${out.stops.length} stops, ${out.reports.length} reports, ${out.plans.length} plans, ${names.length} trams ahead, ${JSON.stringify(out).length} bytes`);

// Every tram on the same street, both ways, as [seconds, metres] between reports; a minute without one is a gap.
const trams = [];
for (const [, { route, steps: all }] of rides) {
  let part = [], seen = null;
  const close = () => { if (part.length > 4 && Math.abs(part.at(-1)[1] - part[0][1]) > 250) trams.push([route, part.at(-1)[1] > part[0][1] ? 1 : 0, part]); part = []; };
  for (const s of all) {
    if (s.fix[0] === seen) continue;
    seen = s.fix[0];
    const hit = net.projectOntoPath(middle.path, toPlane(s.fix[1], s.fix[2])), row = [s.fix[0] - t0, Math.round(hit.s)];
    if (hit.d > 25 || hit.s < from || hit.s > to) { close(); continue; }
    // A jump no tram makes is another street that crosses this one, or a gap.
    if (part.length && (row[0] - part.at(-1)[0] > 60 || Math.abs(row[1] - part.at(-1)[1]) > 25 * (row[0] - part.at(-1)[0]) + 60)) close();
    part.push(row);
  }
  close();
}
const centre = { version: 1, start: t0, length: steps.at(-1).at - t0, stops: out.stops, trams };
writeFileSync(join(root, 'app/public/data/centre.json'), JSON.stringify(centre) + '\n');
console.log(`centre: ${trams.length} passages, ${new Set(trams.map((t) => t[0])).size} lines, ${JSON.stringify(centre).length} bytes`);
