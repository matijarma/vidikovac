import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

describe('/api/health (workers project smoke)', () => {
  it('answers with ok and version, and no network mode', async () => {
    const res = await SELF.fetch('https://vidikovac.test/api/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; version: string; networkCheck?: string };
    expect(body.ok).toBe(true);
    expect(body.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(body.networkCheck).toBeUndefined();
  });
  it('returns JSON 404 for unknown api paths', async () => {
    const res = await SELF.fetch('https://vidikovac.test/api/nothing');
    expect(res.status).toBe(404);
  });
  it('answers 404 for every screen-era endpoint', async () => {
    for (const [path, method] of [
      ['/api/scan', 'POST'], ['/api/screens', 'POST'], ['/api/dev/screen', 'POST'], ['/api/dev/session', 'POST'],
      ['/api/teaser', 'GET'], ['/api/data', 'GET'], ['/api/admin/beacons', 'GET'],
    ] as const) {
      const res = await SELF.fetch(`https://vidikovac.test${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });
});
