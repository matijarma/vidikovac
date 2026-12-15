#!/usr/bin/env node
// Reuse the map's normal-route ordering at build time, not on a device in lagano.
import { readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const root = new URL('../', import.meta.url);
const data = new URL('app/public/data/', root);
const destination = new URL('zet-route-stops.json', data);
const { outputFiles } = await build({
  stdin: {
    contents: `export { decodeNetwork } from './shared/motion/network.ts';
      export { routeStopSequence } from './app/src/transport/catalogue.ts';`,
    resolveDir: import.meta.dirname + '/..',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
});
const { decodeNetwork, routeStopSequence } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
const network = decodeNetwork(JSON.parse(await readFile(new URL('zet-network.json', data), 'utf8')));
if (!network.feedVersion) throw new Error('The committed ZET network has no feed version');
const stops = Object.create(null);
const routes = Object.create(null);
for (const routeId of [...network.routes.keys()].sort()) {
  routes[routeId] = routeStopSequence(network, routeId).map(({ id, name }) => {
    stops[id] = name;
    return id;
  });
}
const output = JSON.stringify({ version: 1, feedVersion: network.feedVersion, stops, routes }) + '\n';
if (process.argv.includes('--stdout')) {
  process.stdout.write(output);
} else if (process.argv.includes('--check')) {
  if (await readFile(destination, 'utf8') !== output) throw new Error('ZET route-stop index does not match the committed network');
} else {
  await writeFile(destination, output, 'utf8');
}
