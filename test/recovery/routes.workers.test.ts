import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { twinStub, type TwinDO } from '../../worker/do/twin-do';
import { metricsStub } from '../../worker/metrics';
import type { MetricsDO } from '../../worker/metrics-do';
import { recoveryName } from '../../worker/recovery/access';
import { TABLE_SPECS } from '../../worker/recovery/store';
import { handleAuthorizedRecovery } from '../../worker/routes/recovery';

const testEnv = env as unknown as Env;
const PREFIX = '/api/admin/recovery/snapshots';
const bypass = String(testEnv.E2E_ADMIN_BYPASS);
interface Reply {
  snapshotId: string;
  exported: boolean;
  verified: boolean;
  receipt?: { version: 1; profileVersion: 1 | 2 | 3; snapshotId: string; roots: { twin: string; metrics: string } };
  exports: Record<string, { ok: boolean; error?: string; activeId?: string; value?: Record<string, unknown> }>;
  imports?: Record<string, { ok: boolean; error?: string; value?: Record<string, unknown> }>;
}

function call(path: string, options: { method?: string; id?: string; body?: unknown; auth?: boolean; origin?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.auth !== false) headers['x-e2e-admin-bypass'] = bypass;
  if (options.id) headers['idempotency-key'] = options.id;
  if (options.origin) headers.origin = options.origin;
  return SELF.fetch('https://vidikovac.test' + path, { method: options.method ?? 'GET', headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
}
async function finishExport(id: string): Promise<Reply> {
  let body: Reply | undefined;
  for (let i = 0; i < 300; i++) {
    const response = await call(`${PREFIX}/${id}/step`, { method: 'POST' });
    body = await response.json() as Reply;
    expect(response.status, JSON.stringify(body)).toBe(200);
    if (body.exported) return body;
  }
  throw new Error('export-did-not-finish: ' + JSON.stringify(body));
}
async function finishVerify(id: string, receipt: NonNullable<Reply['receipt']>): Promise<Reply> {
  let body: Reply | undefined;
  for (let i = 0; i < 400; i++) {
    const response = await call(`${PREFIX}/${id}/verify`, { method: 'POST', body: { receipt } });
    body = await response.json() as Reply;
    expect(response.status, JSON.stringify(body)).toBe(200);
    if (body.verified) return body;
  }
  throw new Error('verification-did-not-finish: ' + JSON.stringify(body));
}

describe('private recovery maintenance HTTP boundary', () => {
  it('retains the uniform Access failure and refuses methods, arbitrary targets, oversized bodies and cross-origin writes', async () => {
    const id = crypto.randomUUID();
    for (const path of [PREFIX, `${PREFIX}/${id}`, `${PREFIX}/${id}/step`, `${PREFIX}/${id}/verify`]) {
      const response = await call(path, { auth: false });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not-found' });
    }
    expect((await call(PREFIX)).status).toBe(405);
    expect((await call(PREFIX, { method: 'POST', body: {} })).status).toBe(400);
    expect((await call(PREFIX, { method: 'POST', id, body: { target: 'zet' } })).status).toBe(400);
    expect((await call(PREFIX, { method: 'POST', id, body: { sql: 'DELETE FROM state' } })).status).toBe(400);
    expect((await call(PREFIX, { method: 'POST', id, body: { padding: 'x'.repeat(1024) } })).status).toBe(413);
    expect((await call(PREFIX, { method: 'POST', id, origin: 'https://elsewhere.test' })).status).toBe(403);
    expect((await call(`${PREFIX}/not-a-uuid/step`, { method: 'POST' })).status).toBe(404);
    expect((await call(`${PREFIX}/${id}/verify`, { method: 'POST', body: { receipt: { target: 'global' } } })).status).toBe(400);
    const empty = await call(`${PREFIX}/${id}`);
    expect(empty.headers.get('cache-control')).toBe('no-store');
    expect((await empty.json() as Reply).exported).toBe(false);
  });

  it('starts or continues no capture while a Durable Object still runs another deployment', async () => {
    const id = crypto.randomUUID();
    const converging = async () => ({ state: 'updating' as const, expectedDeploymentId: 'new', settleWithinSeconds: 360,
      twin: { state: 'updating' as const, deploymentId: 'old', reason: 'runtime-version-updating' }, metrics: { state: 'ready' as const, deploymentId: 'new' } });
    for (const path of [PREFIX, `${PREFIX}/${id}/step`]) {
      const url = 'https://vidikovac.test' + path;
      const response = await handleAuthorizedRecovery(new Request(url, { method: 'POST', headers: { 'idempotency-key': id, 'content-type': 'application/json' }, body: '{}' }), testEnv, new URL(url), converging);
      expect(response!.status).toBe(503);
      expect(await response!.json()).toMatchObject({ error: 'snapshot-runtime-updating', deployment: { state: 'updating' } });
    }
    const status = await (await call(`${PREFIX}/${id}`)).json() as Reply;
    expect(status.exported).toBe(false);
    expect(status.exports.twin).toMatchObject({ ok: false, error: 'not_found' });
  });

  it('starts or continues no capture while only CatalogueDO still answers for an older deployment (the health verdict)', async () => {
    const older = { ...testEnv, CATALOGUE_DO: {
      idFromName: () => 'catalogue',
      get: () => ({ runtimeIdentity: async () => ({ version: 1, deploymentId: 'older-catalogue' }) }),
    } } as unknown as Env;
    const id = crypto.randomUUID();
    for (const path of [PREFIX, `${PREFIX}/${id}/step`]) {
      const url = 'https://vidikovac.test' + path;
      const response = await handleAuthorizedRecovery(new Request(url, { method: 'POST', headers: { 'idempotency-key': id, 'content-type': 'application/json' }, body: '{}' }), older, new URL(url));
      expect(response!.status).toBe(503);
      expect(await response!.json()).toMatchObject({ error: 'snapshot-runtime-updating',
        deployment: { state: 'updating', twin: { state: 'ready' }, metrics: { state: 'ready' }, catalogue: { state: 'updating', deploymentId: 'older-catalogue' } } });
    }
    const status = await (await call(`${PREFIX}/${id}`)).json() as Reply;
    expect(status.exports.twin).toMatchObject({ ok: false, error: 'not_found' });
    expect(status.exports.metrics).toMatchObject({ ok: false, error: 'not_found' });
  });

  // Review finding A2: older (profile-1) code captured Twin under a UUID and
  // never reached Metrics. After the upgrade that UUID must neither form a
  // receipt nor hold the capture lock for ever.
  async function leaveProfile1TwinCapture(id: string): Promise<void> {
    expect((await twinStub(testEnv).recoverySnapshotStart(id)).ok).toBe(true);
    // The exact unfinished ledger and copies profile-1 code leaves behind.
    await runInDurableObject(twinStub(testEnv), (_instance: TwinDO, state) => {
      state.storage.transactionSync(() => {
        for (const spec of TABLE_SPECS.twin.slice(9)) state.storage.sql.exec(`DROP TABLE __recovery_copy_${spec.name}`);
        state.storage.sql.exec('DELETE FROM __recovery_export_tables WHERE job_id = ? AND table_index >= 9', id);
        state.storage.sql.exec('UPDATE __recovery_export_jobs SET profile_version = 1, rows_total = (SELECT sum(row_count) FROM __recovery_export_tables WHERE job_id = ?) WHERE id = ?', id, id);
      });
    });
  }
  async function stepUntilSettled(id: string): Promise<Reply & { error?: string }> {
    let body: (Reply & { error?: string }) | undefined;
    for (let n = 0; n < 40; n++) {
      const response = await call(`${PREFIX}/${id}/step`, { method: 'POST' });
      body = await response.json() as Reply & { error?: string };
      expect(response.status, JSON.stringify(body)).toBe(409);
      expect(body).toMatchObject({ error: 'snapshot-profile-mismatch', exported: false, verified: false });
      expect(body.receipt).toBeUndefined();
      if (!Object.values(body.exports).some(outcome => outcome.value?.phase === 'exporting')) return body;
    }
    throw new Error('incompatible capture did not settle: ' + JSON.stringify(body));
  }
  async function captureAfterwards(): Promise<void> {
    const next = crypto.randomUUID();
    const created = await call(PREFIX, { method: 'POST', id: next });
    expect(created.status, JSON.stringify(await created.clone().json())).toBe(202);
    const done = await finishExport(next);
    expect(done.receipt?.profileVersion).toBe(3);
    expect((await finishVerify(next, done.receipt!)).verified).toBe(true);
  }

  it('finishes a Twin-only profile-1 capture as profile 1 through the route, opens no Metrics capture beside it, releases the lock, then captures profile 3', async () => {
    const id = crypto.randomUUID();
    await leaveProfile1TwinCapture(id);
    const blocked = await call(PREFIX, { method: 'POST', id: crypto.randomUUID() });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ exports: { twin: { error: 'export_conflict', activeId: id } } });
    const create = await call(PREFIX, { method: 'POST', id });
    expect([create.status, (await create.json() as { error?: string }).error]).toEqual([409, 'snapshot-profile-mismatch']);
    const settled = await stepUntilSettled(id);
    expect(settled.exports.twin.value).toMatchObject({ phase: 'complete', profileVersion: 1 });
    expect(settled.exports.metrics).toMatchObject({ ok: false, error: 'not_found' });
    // Further steps are idempotent: the same terminal refusal, still no receipt.
    expect((await stepUntilSettled(id)).exports.twin.value).toMatchObject({ phase: 'complete', profileVersion: 1 });
    expect((await call(`${PREFIX}/${id}`)).status).toBe(200);
    await captureAfterwards();
  }, 120_000);

  it('also finishes a profile-3 Metrics capture already opened beside such a Twin capture, then captures profile 3', async () => {
    const id = crypto.randomUUID();
    await leaveProfile1TwinCapture(id);
    expect((await metricsStub(testEnv).recoverySnapshotStart(id)).ok).toBe(true);
    const settled = await stepUntilSettled(id);
    expect(settled.exports.twin.value).toMatchObject({ phase: 'complete', profileVersion: 1 });
    expect(settled.exports.metrics.value).toMatchObject({ phase: 'complete', profileVersion: 3 });
    const status = await call(`${PREFIX}/${id}`);
    expect([status.status, (await status.json() as { error?: string }).error]).toEqual([409, 'snapshot-profile-mismatch']);
    await captureAfterwards();
  }, 120_000);

  it('resumes the same create after a lost response and reports an active capture on a conflicting request', async () => {
    const id = crypto.randomUUID();
    expect((await call(PREFIX, { method: 'POST', id })).status).toBe(202);
    expect((await call(PREFIX, { method: 'POST', id })).status).toBe(202);
    const other = await call(PREFIX, { method: 'POST', id: crypto.randomUUID() });
    expect(other.status).toBe(409);
    const conflict = await other.json() as Reply;
    expect(conflict.exports.twin.ok).toBe(false);
    expect(conflict.exports.twin.activeId).toBe(id);
    const completed = await finishExport(id);
    // New captures are profile 3: learning, transit history and forecast tables are included.
    expect(completed.receipt?.profileVersion).toBe(3);
    expect(completed.receipt?.roots.twin).toMatch(/^[0-9a-f]{64}$/);
    expect(completed.receipt?.roots.metrics).toMatch(/^[0-9a-f]{64}$/);
    expect(completed.verified).toBe(false);
    expect((await finishVerify(id, completed.receipt!)).verified).toBe(true);
    expect((await finishVerify(id, completed.receipt!)).verified).toBe(true);
  });

  it('resumes the same UUID when only the first source could be captured', async () => {
    const id = crypto.randomUUID(), source = metricsStub(testEnv);
    await runInDurableObject(source, (_instance: MetricsDO, state) => {
      state.storage.sql.exec('CREATE TABLE unrecognized_authoritative_data (value TEXT)');
    });
    const first = await call(PREFIX, { method: 'POST', id });
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({ snapshotId: id, exported: false,
      exports: { twin: { ok: true }, metrics: { ok: false, error: 'schema_unknown_table' } } });
    await runInDurableObject(source, (_instance: MetricsDO, state) => {
      state.storage.sql.exec('DROP TABLE unrecognized_authoritative_data');
    });
    const result = await finishExport(id);
    expect(result.exported).toBe(true);
    expect((await finishVerify(id, result.receipt!)).verified).toBe(true);
  });

  it('captures all stored Twin evidence and more than 50,000 metrics rows consistently, then verifies an inert recovery copy', async () => {
    const sourceTwin = twinStub(testEnv), sourceMetrics = metricsStub(testEnv);
    const alarmAt = Date.now() + 3_600_000;
    const body = JSON.stringify({ pendingLearned: { stops: { sample: [1, 2, 3] } }, dwellRecent: { station: [[123, 17]] }, payload: '"'.repeat(650_000) });
    // Escaping this stored JSON again for a row wrapper exceeds a SQLite
    // row's cap. Capture must copy native columns and fragment in transit.
    await runInDurableObject(sourceTwin, async (_instance: TwinDO, state) => {
      await state.storage.setAlarm(alarmAt);
      state.storage.transactionSync(() => {
        state.storage.sql.exec('INSERT INTO state (tick_at, header_ts, etag, body) VALUES (?, ?, ?, ?)', 100, 99, 'etag', body);
        state.storage.sql.exec("INSERT INTO meta VALUES ('audit', 'before')");
        state.storage.sql.exec("INSERT INTO patterns VALUES (1, '1', 0, 'shape', 'End', '[]', '[]', '[]')");
        state.storage.sql.exec("INSERT INTO trips VALUES ('trip', 1, 'block', 100, 'weekday')");
        state.storage.sql.exec("INSERT INTO blocks VALUES ('block', '[\"trip\"]')");
        state.storage.sql.exec("INSERT INTO edge_time VALUES (1, 2, 0, '[1]', 1)");
        state.storage.sql.exec("INSERT INTO stop_dwell VALUES ('station', 2, 0, '[2]', 2)");
        state.storage.sql.exec("INSERT INTO node_wait VALUES (1, 2, 0, '[3]', 3, 7)");
        state.storage.sql.exec("INSERT INTO stop_dwell_recent VALUES ('station', 123, 17)");
      });
    });
    await runInDurableObject(sourceMetrics, (_instance: MetricsDO, state) => {
      state.storage.sql.exec(`WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM rows WHERE n < 50025)
        INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count)
        SELECT '2026-11-26', n % 24, 'twin_tick', 'ok', printf('%06d', n), 1 FROM rows`);
    });
    const id = crypto.randomUUID();
    expect((await call(PREFIX, { method: 'POST', id })).status).toBe(202);
    await runInDurableObject(sourceTwin, (_instance: TwinDO, state) => state.storage.sql.exec("UPDATE meta SET value = 'after' WHERE key = 'audit'").toArray());
    await runInDurableObject(sourceMetrics, (_instance: MetricsDO, state) => state.storage.sql.exec("INSERT INTO metrics_hourly VALUES ('2026-11-27', 1, 'hitno_view', '', '', 1)").toArray());
    // Two clients retrying progress must not duplicate chunks or rows.
    const concurrent = await Promise.all([call(`${PREFIX}/${id}/step`, { method: 'POST' }), call(`${PREFIX}/${id}/step`, { method: 'POST' })]);
    expect(concurrent.map(response => response.status)).toEqual([200, 200]);
    const exported = await finishExport(id);
    expect(await runInDurableObject(sourceTwin, (_instance: TwinDO, state) => state.storage.getAlarm())).toBe(alarmAt);
    const result = await finishVerify(id, exported.receipt!);
    expect(result.verified).toBe(true);
    const namespace = testEnv.TWIN_DO as DurableObjectNamespace<TwinDO>;
    const restoredTwin = namespace.get(namespace.idFromName(recoveryName('twin', id)));
    const restoredMetrics = (testEnv.METRICS_DO as DurableObjectNamespace<MetricsDO>).get(testEnv.METRICS_DO.idFromName(recoveryName('metrics', id)));
    await runInDurableObject(restoredTwin, async (instance: TwinDO, state) => {
      expect(state.storage.sql.exec<{ body: string }>('SELECT body FROM state WHERE tick_at = 100').one().body).toBe(body);
      expect(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'audit'").one().value).toBe('before');
      for (const table of ['state', 'patterns', 'trips', 'blocks', 'edge_time', 'stop_dwell', 'node_wait', 'stop_dwell_recent']) {
        expect(state.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n).toBe(1);
      }
      expect(await state.storage.getAlarm()).toBeNull();
      await expect(instance.publish()).rejects.toThrow('recovery-object-inert');
      await expect(instance.ensureRunning()).rejects.toThrow('recovery-object-inert');
      await expect(instance.tick()).rejects.toThrow('recovery-object-inert');
      await instance.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
    });
    await runInDurableObject(restoredMetrics, async (instance: MetricsDO, state) => {
      expect(state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM metrics_hourly').one().n).toBe(50025);
      await expect(instance.record('hitno_view')).rejects.toThrow('recovery-object-inert');
    });
    const objects = await testEnv.RECORDINGS!.list({ prefix: `private/recovery/snapshots/${id}/` });
    expect(objects.objects.length).toBeGreaterThan(10);
    expect(objects.objects.every(object => object.key.startsWith(`private/recovery/snapshots/${id}/`))).toBe(true);
  }, 120_000);

  it('uses the independently saved root to reject a changed R2 manifest and never imports into the live singleton', async () => {
    const id = crypto.randomUUID();
    await call(PREFIX, { method: 'POST', id });
    const completed = await finishExport(id);
    const manifestKey = `private/recovery/snapshots/${id}/twin/manifest.json`;
    const saved = await testEnv.RECORDINGS!.get(manifestKey);
    expect(saved).not.toBeNull();
    await testEnv.RECORDINGS!.put(manifestKey, (await saved!.text()) + ' ');
    const checked = await call(`${PREFIX}/${id}/verify`, { method: 'POST', body: { receipt: completed.receipt } });
    expect(checked.status).toBe(503);
    expect((await checked.json() as Reply).verified).toBe(false);
    const forbidden = await twinStub(testEnv).recoveryImportStep(id, completed.receipt!.roots.twin);
    expect(forbidden).toMatchObject({ ok: false, error: 'recovery-target-forbidden' });
  });

  it('captures a legal state row at the Worker SQLite row-size boundary without adding a sequence payload column', async () => {
    const body = JSON.stringify({ text: 'x'.repeat(2_097_125) });
    expect(new TextEncoder().encode(body).length).toBe(2_097_136);
    await runInDurableObject(twinStub(testEnv), (_instance: TwinDO, state) => {
      state.storage.sql.exec('INSERT INTO state VALUES (1, NULL, NULL, ?)', body);
    });
    const id = crypto.randomUUID();
    const started = await call(PREFIX, { method: 'POST', id });
    expect(started.status, JSON.stringify(await started.clone().json())).toBe(202);
    const capture = await finishExport(id);
    expect((await finishVerify(id, capture.receipt!)).verified).toBe(true);
    const namespace = testEnv.TWIN_DO as DurableObjectNamespace<TwinDO>;
    const target = namespace.get(namespace.idFromName(recoveryName('twin', id)));
    await runInDurableObject(target, (_instance: TwinDO, state) => {
      expect(state.storage.sql.exec<{ body: string }>('SELECT body FROM state WHERE tick_at = 1').one().body).toBe(body);
    });
  }, 120_000);

  it('preserves a conflicting immutable R2 chunk instead of overwriting it', async () => {
    const id = crypto.randomUUID();
    expect((await call(PREFIX, { method: 'POST', id })).status).toBe(202);
    const key = `private/recovery/snapshots/${id}/twin/chunks/0.bin`;
    await testEnv.RECORDINGS!.put(key, 'unrelated archive bytes');
    const progress = await call(`${PREFIX}/${id}/step`, { method: 'POST' });
    expect(progress.status).toBe(503);
    expect(await progress.json()).toMatchObject({ exported: false, verified: false, exports: { twin: { ok: false, error: 'object_conflict' } } });
    expect(await (await testEnv.RECORDINGS!.get(key))!.text()).toBe('unrelated archive bytes');
    expect(await testEnv.RECORDINGS!.head(`private/recovery/snapshots/${id}/twin/manifest.json`)).toBeNull();
  });
});
