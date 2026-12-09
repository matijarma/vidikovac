/// <reference types="vite/client" />
// The twin's private maintenance routes (worker/routes/twin-admin.ts) behind
// the Access gate of /api/admin: an on-demand checkpoint with its receipt,
// the acquisition switch, and the one-time import of the old twin's learned
// state (scripts/export-learned-state.mjs's blob, built here from the same
// profile-3 snapshot fixture).

import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { Env } from '../../worker/env';
import { twinStub, type TwinDO } from '../../worker/do/twin-do';
import { decodeNetwork } from '../../shared/motion/network';
import { setTwinExpectSourceForTest, setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinRecordingBucketForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
import { loadLearnedPartitions } from '../../worker/twin/learned-store';
import { emptySinks, fakeBucket } from './golden-harness';
import network000395 from '../fixtures/frames/2026-09-21-1715-1744/artefacts/zet-network.json';

const testEnv = env as unknown as Env;
const BYPASS = { 'x-e2e-admin-bypass': String(testEnv.E2E_ADMIN_BYPASS) };
// The manifest is ASCII JSON (Vite's ?raw keeps its exact bytes); the chunk is binary (?base64).
const MANIFEST = import.meta.glob('../fixtures/recovery-snapshot-p3/**/manifest.json', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const CHUNKS = import.meta.glob('../fixtures/recovery-snapshot-p3/**/*.bin', { query: '?base64', import: 'default', eager: true }) as Record<string, string>;

/** What scripts/export-learned-state.mjs writes for the fixture snapshot. */
function importBlob(): Uint8Array {
  const manifestBytes = Buffer.from(Object.values(MANIFEST)[0], 'utf8');
  const file = (suffix: string) => Buffer.from(Object.entries(CHUNKS).find(([path]) => path.endsWith(suffix))![1], 'base64');
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as { id: string; captureAt: number; sourceObjectId: string; profileVersion: number;
    tables: { name: string; columns: [string][]; rowCount: number; contentHash: string }[] };
  const rows = new Map<string, unknown[][]>();
  for (const line of file('/twin/chunks/0.bin').toString('utf8').split('\n').filter(Boolean)) {
    const [table, values] = JSON.parse(line) as [string, unknown[]];
    rows.set(table, [...(rows.get(table) ?? []), values]);
  }
  const tables: Record<string, unknown> = {};
  for (const name of ['edge_time', 'stop_dwell', 'node_wait', 'forecast_daily']) {
    const spec = manifest.tables.find((t) => t.name === name)!;
    tables[name] = { columns: spec.columns.map((c) => c[0]), rowCount: spec.rowCount, contentHash: spec.contentHash, rows: rows.get(name) ?? [] };
  }
  const graphHash = (rows.get('meta') ?? []).find((r) => r[0] === 'graph_hash')?.[1] ?? null;
  return new Uint8Array(gzipSync(Buffer.from(JSON.stringify({ format: 'kajima-twin-import/1',
    snapshot: { id: manifest.id, manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'), captureAt: manifest.captureAt,
      sourceObjectId: manifest.sourceObjectId, profileVersion: manifest.profileVersion }, graphHash, tables }))));
}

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
    for (const path of ['checkpoint', 'import', 'acquisition']) {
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

  it('imports the old twin learned state once: every table chain checked, cells merged, partitions written', async () => {
    const blob = importBlob();
    const response = await post('import', blob);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ snapshotId: '5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f', graph: 'same', edges: 6, stops: 4, nodes: 3, forecastDaily: 3 });
    const stored = await runInDurableObject(twinStub(testEnv), (instance: TwinDO, state) => ({
      learned: instance.learnedForTest(),
      partitions: loadLearnedPartitions(state.storage.sql),
      forecastRows: state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM forecast_daily').one().n,
    }));
    expect(stored.learned).toMatchObject({ edgeKeys: 6, stopKeys: 4 });
    expect(Object.keys(stored.partitions.edges)).toHaveLength(6);
    expect(stored.partitions.nodePasses['5|17|0']).toBe(40);
    expect(stored.forecastRows).toBe(3);
    // Once: a second import is refused and changes nothing.
    const again = await post('import', blob);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'already-imported' });
    // A blob whose rows do not chain to its manifest is refused before anything is written.
    const other = twinStub(testEnv, 'twin-admin-tampered');
    const tampered = JSON.parse(new TextDecoder().decode((await import('node:zlib')).gunzipSync(blob)));
    tampered.tables.edge_time.rows[0][3] = '[]';
    const refused = await other.importLearned(new Uint8Array(gzipSync(Buffer.from(JSON.stringify(tampered)))));
    expect(refused).toEqual({ ok: false, error: 'import-table-mismatch' });
    expect((await post('import', new Uint8Array(0))).status).toBe(400);
  });
});
