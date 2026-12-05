import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { build as esbuild } from 'esbuild';
import { defineConfig, type Plugin } from 'vite';
import { renderIzvoriHtml } from './app/src/izvori-render';
import { markPrintStylesheets } from './app/src/print-media';

// Multi-page static build. Every HTML entry listed here becomes a real static
// asset served by Cloudflare's asset store without invoking the Worker.
// `import.meta.dirname` (not __dirname) so the config is importable from vitest.
const page = (name: string): string => resolve(import.meta.dirname, name);

/** /izvori is rendered from app/src/data/izvori.json at build time, so the
 *  attribution page works with JavaScript switched off. */
function izvoriHtmlPlugin(): Plugin {
  return {
    name: 'vidikovac-izvori',
    transformIndexHtml: {
      order: 'pre',
      handler(html: string, ctx: { path: string }): string {
        if (!ctx.path.includes('/izvori/')) return html;
        return html.replace('<!--IZVORI-->', renderIzvoriHtml());
      },
    },
  };
}

/** A stylesheet that is nothing but `@media print` (ui/print.css) is linked with media="print", so it never
 *  blocks the first render (app/src/print-media.ts). Runs after Vite has written the page's links. */
function printMediaPlugin(): Plugin {
  return {
    name: 'vidikovac-print-media',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const bundle = ctx.bundle;
        if (!bundle) return html;
        return markPrintStylesheets(html, (href) => {
          const asset = bundle[href.replace(/^\//, '')];
          return asset?.type === 'asset' ? String(asset.source) : undefined;
        });
      },
    },
  };
}

/** /sw.js (rework 2026-12, lane L10): app/src/sw/sw.ts bundled on its own, with the precache list and a build id
 *  hashed from what it precaches and its own code, so an unchanged build never looks like an update. The precache is
 *  the page at /, every chunk and stylesheet its entry can load except the map library (Karta caches that on its
 *  first open), the Manrope files and the install icons. */
function serviceWorkerPlugin(): Plugin {
  const BUILD_TOKEN = '@@KAJIMA_SW_BUILD@@';
  const publicFiles = (dir: string, pattern: RegExp): string[] => {
    const root = page('app/public');
    try {
      return readdirSync(resolve(root, dir), { recursive: true, encoding: 'utf8' })
        .filter((name) => pattern.test(name))
        .map((name) => `/${relative(root, resolve(root, dir, name)).split('\\').join('/')}`);
    } catch { return []; }
  };
  return {
    name: 'kajima-sw',
    apply: 'build',
    enforce: 'post',
    async generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).flatMap((item) => (item.type === 'chunk' ? [item] : []));
      const entry = chunks.find((chunk) => chunk.isEntry && chunk.facadeModuleId === page('app/index.html'));
      if (!entry) throw new Error('kajima-sw: the / entry chunk is missing from the bundle');
      const files = new Set<string>();
      const walk = (fileName: string): void => {
        const chunk = bundle[fileName];
        if (!chunk || chunk.type !== 'chunk' || files.has(fileName)) return;
        if (chunk.moduleIds.some((id) => id.includes('/node_modules/maplibre-gl/'))) return;
        files.add(fileName);
        for (const css of chunk.viteMetadata?.importedCss ?? []) files.add(css);
        for (const next of [...chunk.imports, ...chunk.dynamicImports]) walk(next);
      };
      walk(entry.fileName);
      const html = bundle['index.html'];
      const precache = ['/', ...[...files].sort().map((name) => `/${name}`), '/manifest.webmanifest', '/favicon.svg',
        ...publicFiles('icons', /\.png$/), ...publicFiles('fonts', /\.woff2$/)];
      const result = await esbuild({
        entryPoints: [page('app/src/sw/sw.ts')],
        bundle: true, write: false, format: 'iife', target: 'es2022', minify: true, legalComments: 'none',
        define: { __KAJIMA_SW_BUILD__: JSON.stringify(BUILD_TOKEN), __KAJIMA_SW_PRECACHE__: JSON.stringify(precache) },
      });
      const code = result.outputFiles[0]!.text;
      const id = createHash('sha256')
        .update(code).update(JSON.stringify(precache)).update(html && html.type === 'asset' ? String(html.source) : '')
        .digest('hex').slice(0, 12);
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: `// Kaj ima? service worker, build ${id}\n${code.replaceAll(BUILD_TOKEN, id)}` });
    },
  };
}

export default defineConfig({
  root: 'app',
  publicDir: 'public',
  plugins: [izvoriHtmlPlugin(), printMediaPlugin(), serviceWorkerPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        // The app itself, at / (Sada · Karta · Još).
        index: page('app/index.html'),
        izvori: page('app/izvori/index.html'),
        privatnost: page('app/privatnost/index.html'),
        pristupacnost: page('app/pristupacnost/index.html'),
        prijava: page('app/prijava/index.html'),
        statistika: page('app/statistika/index.html'),
        snimka: page('app/snimka/index.html'),
        'o-aplikaciji': page('app/o-aplikaciji/index.html'),
        // The owner's review grid (/dev/): / at phone and desk widths, linked from none.
        dev: page('app/dev/index.html'),
      },
    },
  },
});
