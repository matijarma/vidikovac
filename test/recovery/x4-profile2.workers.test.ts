import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { twinStub } from '../../worker/do/twin-do';
import { recoveryName } from '../../worker/recovery/access';
import { SnapshotStore, SNAPSHOT_PROFILES } from '../../worker/recovery/store';
import { TRANSIT_TABLE_SPECS } from '../../worker/twin/transit-schema';
import { FORECAST_TABLE_SPECS } from '../../worker/twin/forecast-schema';

it('imports an immutable profile-2 archive into a fresh profile-3 Twin object in workerd', async () => {
  const bindings = env as unknown as Env;
  const source = twinStub(bindings);
  const id = crypto.randomUUID();
  const root = await runInDurableObject(source, async (_instance, ctx) => {
    ctx.storage.sql.exec("INSERT INTO legacy_learning_state VALUES (7, 1, NULL, 'quarantined')");
    const store = new SnapshotStore(ctx, bindings.RECORDINGS!, 'twin', source.id.toString());
    await store.start(id);
    // Reproduce the persisted capture layout from the previous deployment.
    // Its profile-2 manifest and roots are then exported without relabelling.
    const keep = SNAPSHOT_PROFILES[2].twin.length;
    ctx.storage.transactionSync(() => {
      for (const spec of SNAPSHOT_PROFILES[3].twin.slice(keep)) {
        ctx.storage.sql.exec('DROP TABLE __recovery_copy_' + spec.name);
        ctx.storage.sql.exec('DROP TABLE ' + spec.name);
      }
      ctx.storage.sql.exec('DELETE FROM __recovery_export_tables WHERE job_id=? AND table_index>=?', id, keep);
      ctx.storage.sql.exec('UPDATE __recovery_export_jobs SET profile_version=2,rows_total=(SELECT sum(row_count) FROM __recovery_export_tables WHERE job_id=?) WHERE id=?', id, id);
    });
    for (let step = 0; step < 100; step++) {
      const result = await store.step(id);
      if (result.phase === 'complete') { expect(result.profileVersion).toBe(2); return result.manifestHash!; }
    }
    throw new Error('export did not finish');
  });
  const target = twinStub(bindings, recoveryName('twin', id));
  let verified = false;
  for (let step = 0; step < 100; step++) {
    const result = await target.recoveryImportStep(id, root);
    expect(result.ok).toBe(true);
    if (result.ok && result.value.phase === 'verified') {
      expect(result.value).toMatchObject({ profileVersion: 2, manifestHash: root, verified: true });
      verified = true; break;
    }
  }
  expect(verified).toBe(true);
  await runInDurableObject(target, (_instance, ctx) => {
    expect(ctx.storage.sql.exec('SELECT body FROM legacy_learning_state').toArray()).toEqual([{ body: 'quarantined' }]);
    for (const table of [...TRANSIT_TABLE_SPECS, ...FORECAST_TABLE_SPECS])
      expect(ctx.storage.sql.exec('SELECT * FROM ' + table.name).toArray()).toEqual([]);
  });
});
