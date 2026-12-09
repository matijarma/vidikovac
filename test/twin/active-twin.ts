import { runInDurableObject } from 'cloudflare:test';
import type { Env } from '../../worker/env';
import { twinStub, type TwinDO } from '../../worker/do/twin-do';

/** Active collector fixtures opt in through the same persisted switch as an operator.
 * Fresh/bootstrap tests deliberately use twinStub directly instead. */
export async function activeTwin(env: Env, name: string): Promise<DurableObjectStub<TwinDO>> {
  const stub = twinStub(env, name);
  await runInDurableObject(stub, (instance: TwinDO) => {
    // Already-active fixtures begin after enablement. Bootstrap/phase tests use the raw stub instead.
    const now = instance.now;
    instance.now = () => now.call(instance) - 10_000;
    try {
      if (!instance.setAcquisition(true).on) throw new Error('active twin fixture requires a live mode and canonical boundary');
    } finally { instance.now = now; }
  });
  return stub;
}
