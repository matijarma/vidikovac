#!/usr/bin/env node
// Builds app/public/data/zet-crossings.json: the physical crossings of the
// tram network, their approaches and exits, and their names (recovery lane
// D1). The rule, its thresholds and the naming live in
// scripts/crossings-core.ts; the decoder and the traversal lookup in
// shared/motion/crossings.ts.
//
//   npm run build:crossings                       # network + streets -> zet-crossings.json
//   npm run build:crossings -- --review [file]    # also print the review report (or write it to file)
//   npm run build:crossings -- --out <file>       # write elsewhere (a determinism check touches nothing)
//   npm run build:crossings -- --check            # build in memory, fail if the committed file differs
//   npm run build:crossings -- --network <file[.gz]> --previous <file|none> --out <file>
//                                                 # another network; ids and lineage against another
//                                                 # artefact, or none
//
// Inputs are repo artefacts only: app/public/data/zet-network.json (the rail
// graph, scripts/gtfs-shapes.mjs), app/public/data/streets-geo.json (street
// names, scripts/streets-geo.mjs; optional -- without it the names fall back to
// platforms) and scripts/crossings-overrides.json. The artefact being replaced
// is read first: ids carry over where the place is the same, and the new one
// records what changed when the rail graph did (`lineage`); a rebuild over
// the same graph writes identical bytes. Deterministic: no clock, no
// environment.
//
// Run it after every `npm run build:network`: the artefact names the rail
// graph it was cut from, and the decoder refuses it against any other. The
// committed artefact is cut from feed 000398, the network the W2 release
// deploys; until that release lands here, `--check` needs
// `--network test/fixtures/networks/zet-network-000398.json.gz`.
//
// Bundling: as scripts/replay-twin.mjs does, esbuild bundles the TypeScript
// core with everything it imports into one throwaway .mjs and imports it.

import { build } from 'esbuild';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');

export const NETWORK_PATH = 'app/public/data/zet-network.json';
export const STREETS_PATH = 'app/public/data/streets-geo.json';
export const OVERRIDES_PATH = 'scripts/crossings-overrides.json';
export const OUTPUT_PATH = 'app/public/data/zet-crossings.json';

/** Bundles scripts/crossings-core.ts, and everything it imports, into a
 *  throwaway, self-contained .mjs and imports it. */
export async function loadCore() {
  const tmpDir = await mkdtemp(join(tmpdir(), 'build-crossings-'));
  const outfile = join(tmpDir, 'crossings-core.mjs');
  try {
    await build({
      entryPoints: [join(here, 'crossings-core.ts')],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node18',
      logLevel: 'silent',
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

/** A JSON file, gunzipped first when its name ends in .gz (the test fixtures). */
async function readJson(path, { optional = false } = {}) {
  try {
    const bytes = await readFile(path);
    return JSON.parse((path.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8'));
  } catch (error) {
    if (optional && error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Builds the artefact. Options: `cwd` (repo root), `network`, `streets`,
 * `overrides`, `out`, `previousPath` (paths relative to cwd), `previous` (the
 * artefact itself to record lineage against; by default the file at
 * `previousPath`, else the current output file), `write` (false builds in
 * memory), `tolerant` (the unattended build: hand-kept entries that do not fit
 * this feed are left out, and any other complaint is let pass as long as the
 * app's own decoder accepts the result; both are listed in `relaxed`), `review` (also return the review text), `log`, `core` (the
 * derivation module, bundled here when absent). Returns { text, wire,
 * report, review, relaxed }.
 */
export async function main(opts = {}) {
  const cwd = opts.cwd ?? ROOT;
  const log = opts.log ?? ((line) => console.log(line));
  const at = (p) => resolve(cwd, p);
  const out = at(opts.out ?? OUTPUT_PATH);
  const core = opts.core ?? (await loadCore());
  const network = await readJson(at(opts.network ?? NETWORK_PATH));
  const streets = opts.streets === null ? undefined : await readJson(at(opts.streets ?? STREETS_PATH), { optional: true });
  const overrides = (await readJson(at(opts.overrides ?? OVERRIDES_PATH), { optional: true })) ?? {};
  const previous = opts.previous !== undefined ? opts.previous : await readJson(at(opts.previousPath ?? OUTPUT_PATH), { optional: true });
  let result = core.buildCrossings({ network, streets, previous, overrides });
  const relaxed = [];
  if (opts.tolerant && result.report.problems.length > 0) {
    const stale = new Set(result.report.staleOverrides);
    relaxed.push(...result.report.problems.map((detail) => ({ kind: 'crossing', detail })));
    const fits = (list) => (list ?? []).filter((entry) => !stale.has(entry));
    if (stale.size > 0) result = core.buildCrossings({ network, streets, previous, overrides: { ...overrides, names: fits(overrides.names), merges: fits(overrides.merges) } });
    for (const detail of result.report.problems) if (!relaxed.some((r) => r.detail === detail)) relaxed.push({ kind: 'crossing', detail });
    core.decodeCrossings(JSON.parse(core.serialise(result.wire)), core.decodeNetwork(network));
  }
  const { wire, report } = result;
  const text = core.serialise(wire);
  log(`build-crossings: ${report.crossings} crossings from ${report.junctionNodes} junction nodes and ${report.diamonds} diamonds ` +
    `(feed ${wire.feedVersion}, graph ${wire.graphHash})${streets === undefined ? '; no street index, names from platforms' : ''}`);
  for (const r of relaxed) log(`build-crossings: relaxed: ${r.detail}`);
  if (report.problems.length > 0 && !opts.tolerant) {
    throw new Error(`build-crossings: refusing to write:\n  ${report.problems.join('\n  ')}`);
  }
  if (opts.write !== false) {
    await writeFile(out, text);
    log(`build-crossings: wrote ${out} (${Buffer.byteLength(text)} bytes)`);
  }
  return { text, wire, report, relaxed, review: opts.review ? core.reviewText(result) : null };
}

const invokedDirectly = typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const i = args.indexOf(name);
    if (i === -1) return undefined;
    const value = args[i + 1];
    return value !== undefined && !value.startsWith('--') ? value : null;
  };
  const reviewFlag = flag('--review');
  const check = args.includes('--check');
  Promise.resolve()
    .then(async () => {
      const path = (name) => {
        const value = flag(name);
        return typeof value === 'string' ? resolve(process.cwd(), value) : undefined;
      };
      const noPrevious = flag('--previous') === 'none';
      const result = await main({
        out: path('--out'),
        network: path('--network'),
        ...(noPrevious ? { previous: null } : { previousPath: path('--previous') }),
        write: !check,
        review: reviewFlag !== undefined,
      });
      if (check) {
        const committed = await readFile(resolve(ROOT, OUTPUT_PATH), 'utf8').catch(() => '');
        if (committed !== result.text) throw new Error(`build-crossings: ${OUTPUT_PATH} is not what the inputs build; run npm run build:crossings`);
        console.log(`build-crossings: ${OUTPUT_PATH} is current`);
      }
      if (result.review !== null) {
        if (typeof reviewFlag === 'string') {
          await writeFile(resolve(process.cwd(), reviewFlag), result.review);
          console.log(`build-crossings: review written to ${reviewFlag}`);
        } else process.stdout.write(result.review);
      }
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
