import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { decodeNetwork } from '../../shared/motion/network';
import { routeStopSequence } from '../../app/src/transport/catalogue';
import { loadRouteStops } from '../../app/src/core/route-stops';

const dataFile = (name: string) => readFile(new URL(`../../app/public/data/${name}`, import.meta.url), 'utf8');

it('ships the exact normal-route stop order of the committed feed, without geometry', async () => {
  const net = decodeNetwork(JSON.parse(await dataFile('zet-network.json')));
  // The publisher's tests run after the candidate network is written and before the build.
  // Read the builder's output for that network without relying on or writing a public asset.
  const script = fileURLToPath(new URL('../../scripts/build-route-stops.mjs', import.meta.url));
  const { stdout: serialized } = await promisify(execFile)(process.execPath, [script, '--stdout']);
  const loaded = await loadRouteStops(async () => new Response(serialized));
  expect(loaded).not.toBeNull();
  const index = loaded!;
  expect(Object.keys(index).sort()).toEqual(['feedVersion', 'routes', 'stops', 'version']);
  expect(index.version).toBe(1);
  expect(index.feedVersion).toBe(net.feedVersion);
  expect(Object.keys(index.routes).sort()).toEqual([...net.routes.keys()].sort());
  for (const routeId of net.routes.keys()) {
    const stops = routeStopSequence(net, routeId);
    expect(index.routes[routeId]).toEqual(stops.map(({ id }) => id));
    expect(index.routes[routeId].map((id: string) => index.stops[id])).toEqual(stops.map(({ name }) => name));
  }
  expect(gzipSync(serialized).length).toBeLessThan(45_000);
});
