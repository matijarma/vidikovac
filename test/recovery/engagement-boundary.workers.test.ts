import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import type { MetricsDO } from '../../worker/metrics-do';
import { metricsStub } from '../../worker/metrics';
import { recoveryName } from '../../worker/recovery/access';
import { inspectSchema } from '../../worker/recovery/store';

const e = env as unknown as Env;
it('archives aggregates without transient nonce rows and restores a genuinely inert counter object', async () => {
  const source = metricsStub(e), id = crypto.randomUUID(), marker = 'a'.repeat(64);
  const expiry = Date.now() + 600_000;
  await source.record('hitno_view', 'page', 'filtered-v2');
  await runInDurableObject(source, async (_instance, ctx) => {
    ctx.storage.sql.exec('INSERT INTO engagement_nonces VALUES (?, ?, ?)', marker, 3, expiry);
    await ctx.storage.setAlarm(expiry);
  });
  let result = await source.recoverySnapshotStart(id);
  for (let n = 0; n < 20 && result.ok && result.value.phase !== 'complete'; n++) result = await source.recoverySnapshotStep(id);
  expect(result.ok).toBe(true); if (!result.ok) throw new Error(result.error);
  expect(result.value.phase).toBe('complete');
  const hash = result.value.manifestHash!;
  const prefix = `private/recovery/snapshots/${id}/metrics/`;
  const objects = await e.RECORDINGS!.list({ prefix });
  expect(objects.objects.length).toBeGreaterThan(1);
  for (const object of objects.objects) {
    const text = await (await e.RECORDINGS!.get(object.key))!.text();
    expect(text).not.toContain(marker);
    expect(text).not.toContain('engagement_nonces');
  }
  const ns = e.METRICS_DO as DurableObjectNamespace<MetricsDO>;
  const target = ns.get(ns.idFromName(recoveryName('metrics', id)));
  let restored = await target.recoveryImportStep(id, hash);
  for (let n = 0; n < 20 && restored.ok && restored.value.phase !== 'verified'; n++) restored = await target.recoveryImportStep(id, hash);
  expect(restored.ok).toBe(true); if (!restored.ok) throw new Error(restored.error);
  expect(restored.value.phase).toBe('verified');
  expect(await target.recordEngagement('not-a-token', 'engaged')).toBe('unavailable');
  await runInDurableObject(target, async (instance, ctx) => {
    await instance.alarm();
    expect(ctx.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM engagement_nonces').one().n).toBe(0);
    expect(await ctx.storage.getAlarm()).toBeNull();
    expect(ctx.storage.sql.exec<{ n: number }>('SELECT SUM(count) AS n FROM metrics_hourly').one().n).toBe(1);
  });
  await runInDurableObject(source, async (_instance, ctx) => {
    expect(ctx.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM engagement_nonces').one().n).toBe(1);
    expect(await ctx.storage.getAlarm()).toBe(expiry);
    ctx.storage.sql.exec('CREATE TABLE unrecognized_transient (payload TEXT)');
    expect(() => inspectSchema(ctx.storage.sql, 'metrics')).toThrow('unknown application table');
  });
});

it('keeps expiry cleanup active when ingestion is disabled', async () => {
  const ns = e.METRICS_DO as DurableObjectNamespace<MetricsDO>;
  const stub = ns.get(ns.idFromName('disabled-cleanup-' + crypto.randomUUID()));
  await runInDurableObject(stub, async (instance, ctx) => {
    const runtimeEnv = (instance as unknown as { env: Env }).env;
    const before = runtimeEnv.ENGAGEMENT_ENABLED;
    try {
      runtimeEnv.ENGAGEMENT_ENABLED = 'off';
      ctx.storage.sql.exec('INSERT INTO engagement_nonces VALUES (?, ?, ?)', 'b'.repeat(64), 1, Date.now() - 1);
      expect(await instance.recordEngagement('not-a-token', 'visible')).toBe('unavailable');
      await ctx.storage.deleteAlarm(); // Simulate the runtime consuming the firing alarm.
      await instance.alarm();
      expect(ctx.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM engagement_nonces').one().n).toBe(0);
      expect(await ctx.storage.getAlarm()).toBeNull();
    } finally { runtimeEnv.ENGAGEMENT_ENABLED = before; }
  });
});
