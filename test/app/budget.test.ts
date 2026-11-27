// R-L4 / R-F3: the filed promise (docs/prijava/prijedlog-projekta.md §1.10)
// is under 200 kB transferred per screen load in lightweight mode. This test
// measures it against a real production build rather than trusting anyone's
// arithmetic: it builds the app into a scratch directory with Vite's manifest
// on, walks the module graph each lightweight entry actually loads, and sums
// what the wire would carry -- the entry HTML, every JS chunk reachable by
// *static* import (never through the MapLibre or fonts dynamic imports,
// which the lightweight path never follows), and every stylesheet those
// chunks own -- each gzipped at level 6, the level a CDN edge uses.
//
// A second assertion walks the same graph and fails if the lightweight graph
// reaches for the fonts chunk, the MapLibre chunk or the network artefact at
// all: a graph that references them would fetch them on some path, and the
// budget would be an accident rather than a property.
import { build } from 'vite';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** The promise, in bytes on the wire (200 kB, decimal, as the proposal writes it). */
const BUDGET_BYTES = 200_000;
/** Reveal-pass decision 10, after one measured touch split: kiosk 201260 bytes, comparable map 603030 bytes. */
const KIOSK_BUDGET_BYTES = 210_000;
const KIOSK_MAP_BUDGET_BYTES = 620_000;
/** Decision 16 after the measured sheet split: 603102 comparable bytes, 601643 immediate map-open bytes. */
const PHONE_MAP_BUDGET_BYTES = 620_000;
const GZIP_LEVEL = 6;

/** The two screens a lightweight device loads: the public screen and the phone. */
const ENTRIES = ['kiosk/index.html', 'd/index.html'] as const;
const LIGHTWEIGHT_ENTRIES = ['index.html', ...ENTRIES] as const;
/** Optional map runtime still counted in the full-map budget after the lightweight split. */
const MAP_RUNTIME_ENTRIES = ['src/motion/integrator.ts', '../shared/motion/network.ts'] as const;
/** Keep the newly deferred, formerly static touch code in comparable map accounting. Its pre-existing dynamic
 * phone-row graph was never in that metric; report the broader touch-open graph separately below. */
const TOUCH_RUNTIME_ENTRY = 'src/kiosk/touch-content.ts';
/** Decision 16: deferred session-sheet bytes remain in the comparable phone map-open budget. */
const SESSION_RUNTIME_ENTRY = 'src/experience/session-sheet.ts';
/** The optional engagement collector: app/src/engagement-hooks.ts loads it after the page, so no screen's initial load
 *  carries it (the filed figure is HTML, CSS and JavaScript of the initial load); its deferred bytes are reported and
 *  bounded on their own instead. */
const ENGAGEMENT_COLLECTOR = 'src/engagement.ts';
const ENGAGEMENT_DEFERRED_BUDGET_BYTES = 5_000;
/** Manifest keys of the chunks the lightweight path must never reference. */
const FORBIDDEN_CHUNKS = ['src/ui/fonts.css', 'src/map/maplibre-entry.ts', 'src/motion/schema-map.ts'] as const;
const NETWORK_ARTEFACT = 'zet-network.json';
const SCHEMA_ARTEFACT = 'zet-schema.json';

interface ManifestChunk {
  file: string;
  src?: string;
  isEntry?: boolean;
  isDynamicEntry?: boolean;
  imports?: string[];
  dynamicImports?: string[];
  css?: string[];
  assets?: string[];
}
type Manifest = Record<string, ManifestChunk>;

interface Measured { path: string; bytes: number; gzip: number }

const root = resolve(import.meta.dirname, '../..');
let outDir: string;
let manifest: Manifest;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'vidikovac-budget-'));
  await build({
    configFile: resolve(root, 'vite.config.ts'),
    logLevel: 'silent',
    build: { outDir, emptyOutDir: true, manifest: true },
  });
  manifest = JSON.parse(readFileSync(join(outDir, '.vite/manifest.json'), 'utf8')) as Manifest;
}, 180_000);

afterAll(() => {
  // The directory came from mkdtemp, but resolve and verify it before a
  // recursive removal so an accidental variable change cannot leave tmp.
  if (!outDir) return;
  const target = resolve(outDir);
  const temporaryRoot = resolve(tmpdir());
  if (!target.startsWith(`${temporaryRoot}\\`) && !target.startsWith(`${temporaryRoot}/`)) {
    throw new Error('Refusing to remove a budget directory outside the OS temporary directory.');
  }
  rmSync(target, { recursive: true, force: true });
});

function measure(path: string): Measured {
  const raw = readFileSync(join(outDir, path));
  return { path, bytes: raw.byteLength, gzip: gzipSync(raw, { level: GZIP_LEVEL }).byteLength };
}

/** Static imports by default; optional runtime accounting also follows emitted dynamic-import keys. */
function staticGraph(entry: string, includeDynamic = false): string[] {
  const seen = new Set<string>();
  const walk = (key: string): void => {
    if (seen.has(key)) return;
    const chunk = manifest[key];
    if (!chunk) throw new Error(`manifest has no chunk ${key}`);
    seen.add(key);
    for (const dep of chunk.imports ?? []) walk(dep);
    if (includeDynamic) for (const dep of chunk.dynamicImports ?? []) walk(dep);
  };
  walk(entry);
  return [...seen];
}

/** The files the wire carries for one screen: the HTML, the graph's JS, its
 *  CSS, and every font file that CSS pulls in (R-L4: "fonts included"). A
 *  woff2 is already compressed, so its gzip size is its transfer size. */
function wireFiles(entry: string): string[] {
  const files = new Set<string>([entry]);
  for (const key of staticGraph(entry)) {
    const chunk = manifest[key]!;
    files.add(chunk.file);
    for (const css of chunk.css ?? []) {
      files.add(css);
      for (const font of fontFiles(join(outDir, css))) files.add(font);
    }
  }
  return [...files];
}

/** Every `url(...)` a stylesheet points at a font file, as a dist-relative path. */
function fontFiles(cssPath: string): string[] {
  const css = readFileSync(cssPath, 'utf8');
  return [...css.matchAll(/url\((['"]?)([^'")]+\.woff2?)\1\)/g)].map((m) => m[2]!.replace(/^\//, ''));
}

function breakdown(entry: string): { rows: Measured[]; total: number } {
  const rows = wireFiles(entry).map(measure);
  return { rows, total: rows.reduce((sum, r) => sum + r.gzip, 0) };
}

function print(entry: string, rows: Measured[], total: number, budget: number): void {
  const lines = rows.map((r) => `  ${r.gzip.toString().padStart(7)} gz  ${r.bytes.toString().padStart(8)} raw  ${r.path}`);
  console.log(`[budget] /${entry.replace('index.html', '')} lightweight graph\n${lines.join('\n')}\n  ${total.toString().padStart(7)} gz  total (budget ${budget})`);
}

describe('lightweight transfer: 200 kB, kiosk 210 kB under reveal-pass decision 10', () => {
  it('keeps optional sentence HTTP and presented-view code out of the initial screen graphs', () => {
    for (const module of ['src/city/sentence-api.ts', 'src/kiosk/paired.ts', 'src/kiosk/touch-content.ts', ...MAP_RUNTIME_ENTRIES]) {
      expect(manifest[module]?.isDynamicEntry, module).toBe(true);
      for (const entry of LIGHTWEIGHT_ENTRIES) expect(staticGraph(entry), entry).not.toContain(module);
    }
  });
  it('loads the phone’s U blizini selection and sentence templates after the first paint (city/feed.ts)', () => {
    // city/nearby.ts carries the external-text policy and the kiosk's helpers; the phone reaches it
    // only through the city/nearby-markup.ts chunk, never on its first screen.
    expect(manifest['src/city/nearby-markup.ts']?.isDynamicEntry).toBe(true);
    const graph = staticGraph('d/index.html');
    expect(graph).not.toContain('src/city/nearby-markup.ts');
    for (const key of graph) {
      const js = readFileSync(join(outDir, manifest[key]!.file), 'utf8');
      // Row ids only city/nearby.ts writes.
      expect(js, `${key} carries the U blizini selection`).not.toContain('always:heritage:');
    }
  });
  it('loads the optional engagement collector after the page, never on a screen\u2019s initial load, and keeps it small', () => {
    expect(manifest[ENGAGEMENT_COLLECTOR]?.isDynamicEntry).toBe(true);
    for (const entry of [...LIGHTWEIGHT_ENTRIES, 'snimka/index.html', 'statistika/index.html', 'prijava/index.html', 's/index.html']) {
      expect(staticGraph(entry), entry).not.toContain(ENGAGEMENT_COLLECTOR);
    }
    for (const entry of LIGHTWEIGHT_ENTRIES) {
      const initial = new Set(staticGraph(entry));
      const deferred = staticGraph(ENGAGEMENT_COLLECTOR).filter((key) => !initial.has(key));
      const total = deferred.reduce((sum, key) => sum + measure(manifest[key]!.file).gzip, 0);
      console.log(`[budget] /${entry.replace('index.html', '')} engagement collector, loaded after the page (diagnostic): ${total} gzip bytes`);
      expect(total, `the deferred engagement collector of ${entry}`).toBeLessThan(ENGAGEMENT_DEFERRED_BUDGET_BYTES);
    }
  });
  it('defers the phone session sheet without hiding its bytes from comparable map accounting', () => {
    expect(manifest[SESSION_RUNTIME_ENTRY]?.isDynamicEntry).toBe(true);
    expect(staticGraph('d/index.html')).not.toContain(SESSION_RUNTIME_ENTRY);
  });
  for (const entry of LIGHTWEIGHT_ENTRIES) {
    const budget = entry === 'kiosk/index.html' ? KIOSK_BUDGET_BYTES : BUDGET_BYTES;
    it(`/${entry.replace('index.html', '')} transfers under ${budget} bytes gzipped`, () => {
      expect(existsSync(join(outDir, entry)), `${entry} must be built`).toBe(true);
      const { rows, total } = breakdown(entry);
      print(entry, rows, total, budget);
      expect(total, `the lightweight graph of ${entry} is ${total} bytes gzipped`).toBeLessThan(budget);
    });

    it(`/${entry.replace('index.html', '')} never statically references fonts, MapLibre, the schema renderer or either geometry artefact`, () => {
      const graph = staticGraph(entry);
      for (const forbidden of FORBIDDEN_CHUNKS) {
        expect(graph, `${entry} statically imports ${forbidden}`).not.toContain(forbidden);
      }
      // The HTML must not preload or link them either: Vite writes a
      // <link> for every static CSS and a modulepreload for every static
      // chunk, so the wire graph is what the HTML says it is.
      const html = readFileSync(join(outDir, entry), 'utf8');
      for (const forbidden of FORBIDDEN_CHUNKS) {
        const file = manifest[forbidden]?.file;
        if (file) expect(html, `${entry} links ${file}`).not.toContain(file);
        for (const css of manifest[forbidden]?.css ?? []) expect(html, `${entry} links ${css}`).not.toContain(css);
      }
      expect(html).not.toContain(NETWORK_ARTEFACT);
      expect(html).not.toContain(SCHEMA_ARTEFACT);
      expect(html).not.toContain('.woff2');
      // Nor may any stylesheet on the wire carry a webfont: the system stack
      // is the lightweight typography (R-F3). The one @font-face allowed is a
      // local() alias of a system font (tokens.css 'Manrope Fallback', the
      // metric-matched stand-in the modern path shows while Manrope loads):
      // it names no file, so nothing is downloaded.
      for (const file of wireFiles(entry).filter((f) => f.endsWith('.css'))) {
        const css = readFileSync(join(outDir, file), 'utf8');
        for (const face of css.match(/@font-face\s*\{[^}]*\}/g) ?? []) {
          expect(face, `${file} declares a webfont`).not.toMatch(/url\(/);
          expect(face, `${file} declares a face that is not a local system font`).toMatch(/src:\s*local\(/);
        }
        expect(css, `${file} references a font file`).not.toContain('.woff2');
      }
      // And the artefact is never a build-time asset of any chunk on the graph.
      for (const key of graph) {
        for (const asset of manifest[key]?.assets ?? []) {
          expect(asset, `${key} bundles ${asset}`).not.toContain(NETWORK_ARTEFACT);
          expect(asset, `${key} bundles ${asset}`).not.toContain(SCHEMA_ARTEFACT);
        }
        const js = readFileSync(join(outDir, manifest[key]!.file), 'utf8');
        expect(js, `${key} carries the schema geometry loader`).not.toContain(SCHEMA_ARTEFACT);
      }
    });
  }
});

describe('full map JavaScript budget, including the separate MapLibre v6 worker', () => {
  for (const entry of ENTRIES) {
    const budget = entry === 'kiosk/index.html' ? KIOSK_MAP_BUDGET_BYTES : PHONE_MAP_BUDGET_BYTES;
    it(`/${entry.replace('index.html', '')} stays under ${budget / 1000} kB compressed when the map opens`, () => {
      const keys = new Set([...staticGraph(entry), ...staticGraph('src/map/maplibre-entry.ts'),
        ...MAP_RUNTIME_ENTRIES.flatMap((module) => staticGraph(module)),
        ...(entry === 'kiosk/index.html' ? staticGraph(TOUCH_RUNTIME_ENTRY) : staticGraph(SESSION_RUNTIME_ENTRY))]);
      const files = new Set([...keys].map((key) => manifest[key]!.file).filter((file) => /\.m?js$/.test(file)));
      // Vite emits ?worker&url as an asset, not as a manifest import.
      // Omitting this file would undercount the real initial map payload.
      const workers = readdirSync(join(outDir, 'assets')).filter((file) => /^maplibre-gl-worker-.*\.js$/.test(file));
      expect(workers.length, 'the real map worker must be measured').toBeGreaterThan(0);
      for (const worker of workers) files.add(`assets/${worker}`);
      const rows = [...files].map(measure);
      const total = rows.reduce((sum, row) => sum + row.gzip, 0);
      console.log(`[budget] /${entry.replace('index.html', '')} full-map JS + worker: ${total} gzip bytes`);
      if (entry === 'd/index.html') {
        const coldKeys = new Set([...staticGraph(entry), ...staticGraph('src/map/maplibre-entry.ts'), ...MAP_RUNTIME_ENTRIES.flatMap((module) => staticGraph(module))]);
        const coldFiles = new Set([...coldKeys].map((key) => manifest[key]!.file).filter((file) => /\.m?js$/.test(file)));
        for (const worker of workers) coldFiles.add(`assets/${worker}`);
        const coldTotal = [...coldFiles].reduce((sum, file) => sum + measure(file).gzip, 0);
        const extended = new Set([...files, ...staticGraph(SESSION_RUNTIME_ENTRY, true).map((key) => manifest[key]!.file)]);
        const extendedTotal = [...extended].filter((file) => /\.m?js$/.test(file)).reduce((sum, file) => sum + measure(file).gzip, 0);
        console.log(`[budget] /d/ immediate map-open JS + worker: ${coldTotal} gzip bytes; newly deferred static graph: ${total - coldTotal}`);
        console.log(`[budget] /d/ extended session-sheet graph (pre-existing optional dynamic loads, diagnostic): ${extendedTotal} gzip bytes`);
      }
      if (entry === 'kiosk/index.html') {
        const extended = new Set([...files, ...staticGraph(TOUCH_RUNTIME_ENTRY, true).map((key) => manifest[key]!.file)]);
        const extendedTotal = [...extended].filter((file) => /\.m?js$/.test(file)).reduce((sum, file) => sum + measure(file).gzip, 0);
        console.log(`[budget] /kiosk/ extended touch-open graph (includes pre-existing optional dynamic loads, diagnostic): ${extendedTotal} gzip bytes`);
      }
      expect(total, 'page, map library, shared chunks, newly deferred static code and worker together').toBeLessThan(budget);
    });
  }
});

// /snimka/ (docs/snimka-2026-10.md section 8): the entry graph under 200,000 bytes gzipped with no static
// reference to the map library, the fonts or the network file; the open-map graph (the entry, the map layer the
// stage imports on demand, MapLibre and its worker) under 620,000. The replay model replaces the integrator
// (city-map.ts CityMapDeps.createModel), so the integrator chunk is on neither graph.
describe('/snimka/: the replay page', () => {
  const ENTRY = 'snimka/index.html';
  const MAP_LAYER = 'src/snimka/map-layer.ts';
  const SNIMKA_MAP_BUDGET_BYTES = 620_000;

  it('transfers its entry graph under 200 kB gzipped and never statically references the map library, the fonts or the network file', () => {
    expect(existsSync(join(outDir, ENTRY)), `${ENTRY} must be built`).toBe(true);
    const { rows, total } = breakdown(ENTRY);
    print(ENTRY, rows, total, BUDGET_BYTES);
    expect(total, `the entry graph of ${ENTRY} is ${total} bytes gzipped`).toBeLessThan(BUDGET_BYTES);
    const graph = staticGraph(ENTRY);
    for (const forbidden of FORBIDDEN_CHUNKS) expect(graph, `${ENTRY} statically imports ${forbidden}`).not.toContain(forbidden);
    expect(manifest[MAP_LAYER]?.isDynamicEntry, 'the map layer is loaded on demand').toBe(true);
    expect(graph).not.toContain(MAP_LAYER);
    // Lane V2 (snimka v2, plan section 8): the minimaps and the director ride the map graph; the living network's pure
    // part may sit on the entry graph but never carries the network module with it.
    expect(graph).not.toContain('src/snimka/minimap.ts');
    expect(graph).not.toContain('src/snimka/director.ts');
    expect(graph).not.toContain('src/ui/snimka-minimap.css');
    expect(graph).not.toContain('src/map/city-map.ts');
    expect(graph).not.toContain('src/motion/integrator.ts');
    expect(graph).not.toContain('../shared/motion/network.ts');
    const html = readFileSync(join(outDir, ENTRY), 'utf8');
    for (const forbidden of FORBIDDEN_CHUNKS) {
      const file = manifest[forbidden]?.file;
      if (file) expect(html, `${ENTRY} links ${file}`).not.toContain(file);
    }
    expect(html).not.toContain(NETWORK_ARTEFACT);
    expect(html).not.toContain('.woff2');
    for (const key of graph) {
      const js = readFileSync(join(outDir, manifest[key]!.file), 'utf8');
      expect(js, `${key} names the network artefact`).not.toContain(NETWORK_ARTEFACT);
      expect(js, `${key} names the schema artefact`).not.toContain(SCHEMA_ARTEFACT);
    }
  });

  it('stays under 620 kB compressed when the map opens, without the integrator', () => {
    const mapGraph = staticGraph(MAP_LAYER);
    expect(mapGraph, 'the replay model stands in for the integrator').not.toContain('src/motion/integrator.ts');
    const keys = new Set([...staticGraph(ENTRY), ...mapGraph, ...staticGraph('src/map/maplibre-entry.ts')]);
    const files = new Set([...keys].map((key) => manifest[key]!.file).filter((file) => /\.m?js$/.test(file)));
    const workers = readdirSync(join(outDir, 'assets')).filter((file) => /^maplibre-gl-worker-.*\.js$/.test(file));
    expect(workers.length, 'the real map worker must be measured').toBeGreaterThan(0);
    for (const worker of workers) files.add(`assets/${worker}`);
    const rows = [...files].map(measure);
    const total = rows.reduce((sum, row) => sum + row.gzip, 0);
    console.log(`[budget] /snimka/ open-map JS + worker: ${total} gzip bytes`);
    expect(total, 'the entry, the map layer, MapLibre, the shared chunks and the worker together').toBeLessThan(SNIMKA_MAP_BUDGET_BYTES);
  });
});

// ui/print.css is nothing but `@media print`: the build links it with media="print" (vite.config.ts,
// app/src/print-media.ts), so it is still on the wire (and counted above) but never blocks the first render.
describe('the print sheet never blocks rendering', () => {
  for (const entry of ['d/index.html', 'izvori/index.html'] as const) {
    it(`/${entry.replace('index.html', '')} links its print-only stylesheet with media="print", every other stylesheet without`, () => {
      const html = readFileSync(join(outDir, entry), 'utf8');
      const links = html.match(/<link rel="stylesheet"[^>]*>/g) ?? [];
      const print = links.filter((tag) => tag.includes('media="print"'));
      expect(print, `${entry} links one print-only sheet`).toHaveLength(1);
      const href = /href="\/([^"]+)"/.exec(print[0]!)![1]!;
      expect(readFileSync(join(outDir, href), 'utf8').trim()).toMatch(/^@media print\s*\{[\s\S]*\}$/);
      expect(links.length - print.length, `${entry} keeps its screen stylesheets`).toBeGreaterThan(0);
    });
  }
});
