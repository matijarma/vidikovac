// wrangler.jsonc against the rework's identity and its fresh account: the Worker is `kajima`, its one route is the
// host in shared/site.json, the Durable Object migrations start clean at v1 with the six classes, and only the API,
// maps, /open and /stats paths reach the Worker before the static assets.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { SITE } from '../../shared/site';

interface WranglerConfig {
  name: string;
  routes: { pattern: string; custom_domain?: boolean }[];
  assets: { run_worker_first: string[] };
  durable_objects: { bindings: { name: string; class_name: string }[] };
  migrations: { tag: string; new_sqlite_classes?: string[] }[];
  r2_buckets: { binding: string; bucket_name: string }[];
  ratelimits: { name: string; simple?: { limit: number; period: number } }[];
  triggers: { crons: string[] };
  observability: { head_sampling_rate: number };
}

function wrangler(): WranglerConfig {
  const path = fileURLToPath(new URL('../../wrangler.jsonc', import.meta.url));
  const parsed = ts.parseConfigFileTextToJson(path, readFileSync(path, 'utf8'));
  if (parsed.error) throw new Error(`wrangler.jsonc does not parse: ${String(parsed.error.messageText)}`);
  return parsed.config as WranglerConfig;
}

const SIX_CLASSES = ['TwinDO', 'HistoryDO', 'MetricsDO', 'CatalogueDO', 'FeedDO', 'CityDO'];

describe('wrangler.jsonc for the rework', () => {
  const config = wrangler();

  it('names the Worker kajima and routes the host in shared/site.json as a custom domain', () => {
    expect(config.name).toBe('kajima');
    expect(config.routes).toEqual([{ pattern: SITE.host, custom_domain: true }]);
  });

  it('starts the migrations clean: exactly one tag v1 with the six classes', () => {
    expect(config.migrations).toEqual([{ tag: 'v1', new_sqlite_classes: SIX_CLASSES }]);
    expect(config.durable_objects.bindings.map((b) => b.class_name).sort()).toEqual([...SIX_CLASSES].sort());
  });

  it('sends only the API, maps, /open and /stats to the Worker first', () => {
    expect(config.assets.run_worker_first).toEqual(['/', '/api/*', '/maps/*', '/open', '/open/*', '/stats', '/stats/*']);
  });

  it('binds the new buckets, the two rate limiters, a ten-minute watchdog cron and 20% sampling', () => {
    expect(config.r2_buckets).toEqual([
      { binding: 'MAPS', bucket_name: 'kajima-maps' },
      { binding: 'RECORDINGS', bucket_name: 'kajima-recordings' },
    ]);
    // RL_OPEN charges public API misses; RL_TILES map tile misses, a larger budget (worker/routes/maps.ts).
    expect(config.ratelimits.map((r) => [r.name, r.simple?.limit, r.simple?.period])).toEqual([['RL_OPEN', 120, 60], ['RL_TILES', 600, 60]]);
    expect(config.triggers.crons).toEqual(['*/10 * * * *']);
    expect(config.observability.head_sampling_rate).toBe(0.2);
  });
});
