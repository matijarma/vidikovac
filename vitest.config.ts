import { realpathSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { base64Fixtures } from './test/setup/base64-fixtures';

// scripts/budget-day.mjs replays a copied corpus day through test/budget/day.workers.test.ts: the copy is bound
// read-only as BUDGET_CORPUS, the run's directory writable as BUDGET_OUT, and the span as BUDGET_DAY_SPEC.
// Unset (every other run), the bindings do not exist and that test is skipped.
const budgetDay = process.env.BUDGET_DAY_DIR && process.env.BUDGET_DAY_SPEC
  ? { dir: process.env.BUDGET_DAY_DIR, spec: process.env.BUDGET_DAY_SPEC, out: JSON.parse(process.env.BUDGET_DAY_SPEC).outDir as string }
  : null;

// Three projects, selected with `npx vitest run --project unit|workers|accept`.
//   unit:    pure modules, node environment, files test/**/*.test.ts
//   workers: anything touching bindings or Durable Objects, runs inside workerd
//            with the real wrangler.jsonc, files test/**/*.workers.test.ts
//   accept:  the companion acceptance tier (test/accept/**), red by design until
//            the packages it measures land; `npm test` runs unit + workers only.
//            Fold-back rule: when every accept row is green, drop the --project
//            filters from "test" in package.json and the test/accept exclusion
//            below, so the tier becomes plain regression.
// With vitest 4 the workers pool is a Vite plugin (cloudflareTest), scoped to
// the workers project so it never touches the node project.
export default defineConfig({
  test: {
    projects: [
      {
        // Worktrees may share dependencies through a symlink. Vite must be
        // allowed to transform the real worker-URL module, not just the link.
        server: { fs: { allow: [import.meta.dirname, realpathSync(new URL('./node_modules', import.meta.url))] } },
        test: {
          name: 'unit',
          environment: 'node',
          include: ['test/**/*.test.ts'],
          exclude: ['test/**/*.workers.test.ts', 'test/accept/**', '**/node_modules/**', 'video/**', 'e2e/**'],
          // happy-dom pages sit at http://localhost:3000: a relative fetch fails there without a connection.
          setupFiles: ['test/setup/dom-offline.ts'],
        },
      },
      {
        test: {
          name: 'accept',
          environment: 'node',
          include: ['test/accept/**/*.test.ts'],
          testTimeout: 180_000,
          hookTimeout: 180_000,
        },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            // Integration tests use local bindings; never start a paid AI
            // proxy or require production credentials just to run the suite.
            remoteBindings: false,
            // Each test file gets its own storage; DO state never leaks between files.
            isolatedStorage: true,
            miniflare: {
              bindings: {
                ENGAGEMENT_SECRET: 'test-engagement-secret',
                APP_ENV: 'test',
                // Missing/reset seams and late alarms cannot become a second real ZET collector.
                ZET_RT_URL: 'http://127.0.0.1:9/gtfs-rt-protobuf',
                // Active-behaviour fixtures opt in explicitly; bootstrap tests override this per object.
                DEPLOYMENT_MODE: 'live',
                // Synthetic active fixtures predate launch; import fixtures supply their own later boundary.
                HISTORY_CANONICAL_FROM: '1970-01-01',
                E2E_ADMIN_BYPASS: 'test-admin-bypass-value-0123456789',
                ...(budgetDay ? { BUDGET_DAY_SPEC: budgetDay.spec } : {}),
              },
              ...(budgetDay ? {
                serviceBindings: {
                  BUDGET_CORPUS: { disk: { path: budgetDay.dir, writable: false } },
                  BUDGET_OUT: { disk: { path: budgetDay.out, writable: true } },
                },
              } : {}),
            },
          }),
          base64Fixtures(),
        ],
        test: {
          name: 'workers',
          include: ['test/**/*.workers.test.ts'],
          // The host is shared: two worktrees' suites at once (load 13, 24 Sep 22:44) starve workerd, and a
          // Durable Object round trip that takes 50 ms alone takes seconds. vitest's 5 s default then times a
          // test out, and its leaked work (the module seams stay installed) breaks the next test in the file.
          // A passing test returns as fast as before; only a stalled one waits longer.
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
    exclude: ['**/node_modules/**', 'app/dist/**', 'e2e/**', 'video/**'],
    // Stopping a workers-pool runner disposes its workerd; on a loaded host that outlasts the 10 s default and the
    // next file's runner failed to start ("socket hang up", two suites at once, 24 Sep 23:15).
    teardownTimeout: 60_000,
  },
});
