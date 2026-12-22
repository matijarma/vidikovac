/// <reference types="vite/client" />
// The twin's private maintenance routes (worker/routes/twin-admin.ts) behind
// the Access gate of /api/admin: an on-demand checkpoint with its receipt and
// the acquisition switch.

import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { twinStub, type TwinDO } from '../../worker/do/twin-do';
import { decodeNetwork } from '../../shared/motion/network';
import { setTwinExpectSourceForTest, setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinRecordingBucketForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
import { emptySinks, fakeBucket } from './golden-harness';
import network000395 from '../fixtures/frames/2026-09-21-1715-1744/artefacts/zet-network.json';

const testEnv = env as unknown as Env;
const BYPASS = { 'x-e2e-admin-bypass': String(testEnv.E2E_ADMIN_BYPASS) };

const post = (path: string, body?: BodyInit, headers: Record<string, string> = BYPASS) =>
  SELF.fetch(`https://example.test/api/admin/twin/${path}`, { method: 'POST', headers, ...(body === undefined ? {} : { body }) });

beforeEach(() => {
  setTwinRecordingBucketForTest(fakeBucket(emptySinks()));
  setTwinNetworkSourceForTest(async () => decodeNetwork(network000395));
  setTwinIndexSourceForTest(async () => null);
  setTwinExpectSourceForTest(async () => null);
});

afterEach(() => {
  setTwinRecordingBucketForTest(null);
  setTwinNetworkSourceForTest(null);
  setTwinIndexSourceForTest(null);
  setTwinExpectSourceForTest(null);
  setTwinUpstreamForTest(null);
  vi.restoreAllMocks();
});

describe('twin admin routes', () => {
  it('answers 404 without Access and 405 to anything but POST', async () => {
    for (const path of ['checkpoint', 'acquisition']) {
      expect((await post(path, undefined, {})).status).toBe(404);
      expect((await SELF.fetch(`https://example.test/api/admin/twin/${path}`, { headers: BYPASS })).status).toBe(405);
    }
    expect((await post('nothing-here')).status).toBe(404);
  });

  it('writes a checkpoint on demand and answers its receipt', async () => {
    const response = await post('checkpoint');
    expect(response.status).toBe(200);
    const receipt = await response.json<{ key: string; sha256: string; releaseId: string | null }>();
    expect(receipt.key).toMatch(/^private\/twin\/checkpoints\/\d{4}-\d{2}-\d{2}T.+Z\.json\.gz$/);
    expect(receipt.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(receipt).toHaveProperty('releaseId');
  });

  it('switches acquisition off and on; off, the twin does not fetch', async () => {
    expect((await post('acquisition', '{"on":"no"}')).status).toBe(400);
    expect((await post('acquisition', 'not json')).status).toBe(400);
    let fetched = 0;
    setTwinUpstreamForTest(async () => { fetched++; return new Response(null, { status: 304 }); });
    expect(await (await post('acquisition', '{"on":false}')).json()).toEqual({ on: false });
    await twinStub(testEnv).tick();
    expect(fetched).toBe(0);
    expect(await (await post('acquisition', '{"on":true}')).json()).toEqual({ on: true });
    // Enabling is explicit, but its first fetch still waits for the next 5-second phase.
    await runInDurableObject(twinStub(testEnv), (instance: TwinDO) => {
      vi.spyOn(instance, 'now').mockReturnValue((Math.floor(Date.now() / 10_000) + 1) * 10_000 + 5_000);
    });
    await twinStub(testEnv).tick();
    expect(fetched).toBe(1);
  });
});
