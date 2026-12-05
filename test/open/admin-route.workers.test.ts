import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import * as adminRoute from '../../worker/routes/admin';

const testEnv = env as unknown as Env;
const BYPASS = String(testEnv.E2E_ADMIN_BYPASS);

function admin(path: string, init: { method?: string; body?: unknown; bypass?: boolean } = {}): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.bypass !== false) headers['x-e2e-admin-bypass'] = BYPASS;
  return SELF.fetch(`https://vidikovac.test${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

const OLD_BEACON = { venueType: 'kafic', area: 'Donji grad', operatorLabel: 'Kavana Velebit' };

describe('the admin gate', () => {
  it('has a bypass value long enough to be a token', () => {
    expect(BYPASS.length).toBeGreaterThanOrEqual(32);
  });

  it('answers one uniform 404 to every admin path without the bypass', async () => {
    for (const response of [
      await admin('/api/admin/beacons', { method: 'POST', body: OLD_BEACON, bypass: false }),
      await admin('/api/admin/transit/health', { bypass: false }),
      await admin('/api/admin/nepoznato', { bypass: false }),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not-found' });
    }
  });
});

describe('screen provisioning is gone', () => {
  it('answers the same 404 to every beacon path, even past the gate', async () => {
    for (const response of [
      await admin('/api/admin/beacons', { method: 'POST', body: OLD_BEACON }),
      await admin('/api/admin/beacons'),
      await admin('/api/admin/beacons/ABCDEFGH/revoke', { method: 'POST' }),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not-found' });
    }
  });

  it('mints no kiosk URL: the provisioning origin and the area parser are gone', () => {
    expect(Object.keys(adminRoute).sort()).toEqual(['TRANSIT_HEALTH_PATH', 'handleAuthorizedAdmin']);
  });
});
