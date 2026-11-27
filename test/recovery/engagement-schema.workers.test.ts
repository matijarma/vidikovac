import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import type { MetricsDO } from '../../worker/metrics-do';
import { inspectSchema } from '../../worker/recovery/store';
const e = env as unknown as Env;
function stub() {
  const ns = e.METRICS_DO as DurableObjectNamespace<MetricsDO>;
  return ns.get(ns.idFromName('independent-layout-' + crypto.randomUUID()));
}
it('fails closed if a generated column expands the transient table', async () => {
  await runInDurableObject(stub(), async (_instance, ctx) => {
    ctx.storage.sql.exec('ALTER TABLE engagement_nonces ADD COLUMN extra TEXT GENERATED ALWAYS AS (nonce_hash) VIRTUAL');
    expect(() => inspectSchema(ctx.storage.sql, 'metrics')).toThrow();
  });
});
it('fails closed if the transient expiry index becomes UNIQUE', async () => {
  await runInDurableObject(stub(), async (_instance, ctx) => {
    ctx.storage.sql.exec('DROP INDEX engagement_nonces_expiry');
    ctx.storage.sql.exec('CREATE UNIQUE INDEX engagement_nonces_expiry ON engagement_nonces (expires_at)');
    expect(() => inspectSchema(ctx.storage.sql, 'metrics')).toThrow();
  });
});
it('fails closed if the transient expiry index becomes partial', async () => {
  await runInDurableObject(stub(), async (_instance, ctx) => {
    ctx.storage.sql.exec('DROP INDEX engagement_nonces_expiry');
    ctx.storage.sql.exec('CREATE INDEX engagement_nonces_expiry ON engagement_nonces (expires_at) WHERE milestone_bits = 1');
    expect(() => inspectSchema(ctx.storage.sql, 'metrics')).toThrow();
  });
});
it('fails closed if transient expiry cleanup has no index', async () => {
  await runInDurableObject(stub(), async (_instance, ctx) => {
    ctx.storage.sql.exec('DROP INDEX engagement_nonces_expiry');
    expect(() => inspectSchema(ctx.storage.sql, 'metrics')).toThrow();
  });
});
it('uses native rowid metadata instead of a comment resembling WITHOUT ROWID', async () => {
  await runInDurableObject(stub(), async (_instance, ctx) => {
    ctx.storage.sql.exec('DROP TABLE engagement_nonces');
    ctx.storage.sql.exec('CREATE TABLE engagement_nonces (nonce_hash TEXT NOT NULL PRIMARY KEY, milestone_bits INTEGER NOT NULL /* WITHOUT ROWID */, expires_at INTEGER NOT NULL)');
    ctx.storage.sql.exec('CREATE INDEX engagement_nonces_expiry ON engagement_nonces (expires_at)');
    expect(() => inspectSchema(ctx.storage.sql, 'metrics')).toThrow();
  });
});
