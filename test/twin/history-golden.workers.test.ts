import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { historyStub } from '../../worker/do/history-do';
import { runGoldenScenario } from './history-golden-scenario';
import { goldenDeliveries, goldenJson } from './history-golden-fixtures';
import exports from '../fixtures/golden/history/exports.json';

const ENV = env as unknown as Env;

// The goldens were captured from the month archive before its rewrite in December 2026 (test/fixtures/golden/history/). The
// archive must keep the same measured values and write byte-identical exports, which the statistics page is made of.
it('rollups and export bytes equal the pre-rewrite goldens', async () => {
  const rollups = await goldenJson<Record<string, Record<string, unknown[]>>>('rollups');
  const outputs = await runGoldenScenario(ENV, {
    deliver: (month, d) => historyStub(ENV, month).deliver(d),
    settle: async (month, nowMs) => {
      for (let turn = 0; turn < 100; turn++) if (!(await historyStub(ENV, month).tick(nowMs)).more) return;
      throw new Error('alarm work did not settle');
    },
  }, await goldenDeliveries());
  expect(Object.keys(outputs.rollups).sort()).toEqual(Object.keys(rollups).sort());
  for (const [day, bands] of Object.entries(rollups)) expect(outputs.rollups[day], `rollups ${day}`).toEqual(bands);
  const sizes = (all: Record<string, { sha256: string; size: number }>) =>
    Object.fromEntries(Object.entries(all).map(([day, e]) => [day, { sha256: e.sha256, size: e.size }]));
  expect(sizes(outputs.exports)).toEqual(sizes(exports));
}, 300_000);
