// One-off capture of test/fixtures/recovery-snapshot-p3/: a small synthetic
// twin, exported by the profile-3 recovery snapshot writer
// (worker/recovery/store.ts) exactly as production's runner triggers it, so
// scripts/export-learned-state.mjs is tested against the writer's real bytes.
// The writer is removed by the storage rewrite (rework L5); this file goes
// with it, and the fixture README names the commit that produced the bytes.
// Skipped unless VITE_RECOVERY_SNAPSHOT_CAPTURE is set.

import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import type { Env } from '../../worker/env';
import { twinStub, type TwinDO } from '../../worker/do/twin-do';
import { SnapshotStore } from '../../worker/recovery/store';

const CAPTURE = Boolean(import.meta.env.VITE_RECOVERY_SNAPSHOT_CAPTURE);
const ID = '5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f';

const hist = (seed: number) => Array.from({ length: 32 }, (_, i) => ((i * 7 + seed * 13) % 11 === 0 ? (i % 5) + seed : 0));
const total = (h: number[]) => h.reduce((a, b) => a + b, 0);

describe.skipIf(!CAPTURE)('recovery snapshot fixture capture', () => {
  it('exports a synthetic profile-3 twin', async ({ task }) => {
    const objects = new Map<string, Uint8Array>();
    const bucket = {
      put: async (key: string, value: ArrayBuffer | Uint8Array | string) => {
        const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value instanceof Uint8Array ? value : new Uint8Array(value));
        objects.set(key, bytes.slice());
        return { key };
      },
      head: async (key: string) => (objects.has(key) ? { key } : null),
      get: async (key: string) => {
        const bytes = objects.get(key);
        return bytes ? { arrayBuffer: async () => bytes.slice().buffer, text: async () => new TextDecoder().decode(bytes) } : null;
      },
    } as unknown as R2Bucket;
    const stub = twinStub(env as unknown as Env, 'recovery-snapshot-fixture');
    const result = await runInDurableObject(stub, async (_instance: TwinDO, state) => {
      const sql = state.storage.sql;
      const meta: [string, string][] = [['graph_hash', '7ad4834435980e22'], ['feed_version', '000395'], ['learn_flushed_at', '1796480000000']];
      for (const [key, value] of meta) sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, value);
      const edges: [number, number, number, number][] = [[10, 17, 0, 1], [11, 17, 0, 2], [12, 17, 0, 3], [10, 8, 1, 4], [40, 7, 0, 5], [41, 7, 0, 6]];
      for (const [edge, band, daytype, seed] of edges) {
        const h = hist(seed);
        sql.exec('INSERT INTO edge_time (edge, band, daytype, hist, n) VALUES (?, ?, ?, ?, ?)', edge, band, daytype, JSON.stringify(h), total(h));
      }
      const stops: [string, number, number, number][] = [['106_1', 17, 0, 7], ['106_2', 17, 0, 8], ['106_1', 8, 1, 9], ['214_3', 7, 0, 10]];
      for (const [stop, band, daytype, seed] of stops) {
        const h = hist(seed);
        sql.exec('INSERT INTO stop_dwell (stop, band, daytype, hist, n) VALUES (?, ?, ?, ?, ?)', stop, band, daytype, JSON.stringify(h), total(h));
      }
      const nodes: [number, number, number, number, number][] = [[5, 17, 0, 11, 40], [6, 17, 0, 12, 12], [5, 8, 1, 13, 9]];
      for (const [node, band, daytype, seed, passes] of nodes) {
        const h = hist(seed);
        sql.exec('INSERT INTO node_wait (node, band, daytype, hist, n, passes) VALUES (?, ?, ?, ?, ?, ?)', node, band, daytype, JSON.stringify(h), total(h), passes);
      }
      for (const [stop, at, seconds] of [['106_1', 1796480000, 24], ['106_1', 1796480100, 31], ['214_3', 1796480050, 18]] as const) {
        sql.exec('INSERT INTO stop_dwell_recent (stop, at, seconds) VALUES (?, ?, ?)', stop, at, seconds);
      }
      const provenance = JSON.stringify({ releaseId: '000398-641206be24f23aaa', feedVersion: '000398', graphHash: 'b0ac946be55f8f79',
        measurementVersion: 'receipt-physical-v1', modelVersion: 'twin-planner-v1', deploymentId: '0b9e2a4c-1d3f-4e5a-8b6c-7d8e9f0a1b2c' });
      const cell = (route: string, movement: string, reportAge: string, n: number) => ({ route, movement, reportAge, eligible: n + 2, graded: n,
        ungradable: 2, reasons: { 'candidate-did-not-issue': 1, 'no-later-raw-gps-within-tolerance': 1 }, distanceSumM: n * 23.5,
        distanceBuckets: { lt25: n - 1, lt50: 1, lt100: 0, lt200: 0, ge200: 0 }, signedCount: n, signedSumM: n * -4.5, ahead50: 0, behind50: 1 });
      for (const [day, horizon] of [['2026-12-03', 10], ['2026-12-03', 30], ['2026-12-04', 10]] as const) {
        sql.exec('INSERT INTO forecast_daily (mode, day, horizon, provenance, body) VALUES (?, ?, ?, ?, ?)', 'tram', day, horizon, provenance,
          JSON.stringify([cell('6', 'moving', '0-15s', 40 + horizon), cell('17', 'stopped', '15-30s', 12)]));
      }
      sql.exec("INSERT INTO transit_observation_meta (key, value) VALUES ('processing-root-salt', ?)", 'c'.repeat(64));
      const store = new SnapshotStore(state, bucket, 'twin', state.id.toString());
      let status = await store.start(ID);
      while (status.phase === 'exporting') status = await store.step(ID);
      return { phase: status.phase, manifestHash: status.manifestHash };
    });
    expect(result.phase).toBe('complete');
    (task.meta as Record<string, unknown>).snapshot = {
      id: ID,
      manifestHash: result.manifestHash,
      objects: Object.fromEntries([...objects.entries()].map(([key, bytes]) => [key, Buffer.from(bytes).toString('base64')])),
    };
  });
});
