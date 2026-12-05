import { relative, resolve } from 'node:path';
import { build, type Plugin } from 'esbuild';
import { describe, expect, it } from 'vitest';

// The Worker is a thin router (docs/rework-2026-12.md, "Architecture"): per request an edge-cache lookup, a rate
// limit on a miss, one Durable Object call or one R2 stream, and a cache write. It reaches no parser. This builds
// worker/router.ts the way wrangler would, with the Durable Object classes left out (they run in their own
// objects, not in the request path), and reads what the bundle pulled in.

const ROOT = resolve(import.meta.dirname, '../..');
const ROUTER = resolve(ROOT, 'worker/router.ts');

/** A Durable Object class module: worker/do/<name>-do.ts and worker/metrics-do.ts. */
const DO_CLASS = /(?:^|\/)worker\/(?:do\/[a-z-]+-do|metrics-do)\.ts$/;

const FORBIDDEN = [
  'node_modules/fast-xml-parser/',
  'worker/feed/modules/',
  'worker/city/schedules.ts',
  'worker/twin/transit-report.ts',
  'worker/stats/page.ts',
];

const externalDoClasses: Plugin = {
  name: 'external-do-classes',
  setup(b) {
    b.onResolve({ filter: /.*/ }, (args) => {
      if (args.path.startsWith('cloudflare:') || args.path.startsWith('node:')) return { path: args.path, external: true };
      if (args.kind === 'entry-point' || !args.path.startsWith('.')) return undefined;
      const target = relative(ROOT, resolve(args.resolveDir, args.path)).replace(/\\/g, '/');
      const file = target.endsWith('.ts') ? target : `${target}.ts`;
      return DO_CLASS.test(file) ? { path: file, external: true } : undefined;
    });
  },
};

async function routerInputs(): Promise<string[]> {
  const result = await build({
    entryPoints: [ROUTER],
    bundle: true,
    write: false,
    metafile: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    mainFields: ['module', 'main'],
    conditions: ['workerd', 'worker', 'import'],
    logLevel: 'silent',
    plugins: [externalDoClasses],
  });
  return Object.keys(result.metafile.inputs).map((input) => input.replace(/\\/g, '/'));
}

describe('the thin Worker', () => {
  it('builds worker/router.ts without a parser, a feed module, the timetable or the report builders', async () => {
    const inputs = await routerInputs();
    expect(inputs.some((input) => input.endsWith('worker/router.ts'))).toBe(true);
    for (const forbidden of FORBIDDEN) {
      expect(inputs.filter((input) => input.includes(forbidden)), forbidden).toEqual([]);
    }
  });
});
