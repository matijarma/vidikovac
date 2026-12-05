import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { historyStub } from '../../worker/do/history-do';
import { runGoldenScenario } from './history-golden-scenario';
import { goldenDeliveries, goldenJson } from './history-golden-fixtures';
// The capture entry runs the same scenario against the pre-rewrite tree; importing its type keeps it typechecked.
import type { GoldenHistoryDO } from './history-golden-entry';
import type sealedDayEntry from './history-sealed-day-entry';
import today from '../fixtures/golden/history/today.json';
import exports from '../fixtures/golden/history/exports.json';

const ENV = env as unknown as Env;
export type { GoldenHistoryDO };
export type SealedDayEntry = typeof sealedDayEntry;

// The goldens were captured from the pre-rewrite month archive (test/fixtures/golden/history/, see
// scripts/golden-history.mjs). The rewritten storage must answer every read with the same values and
// write byte-identical exports.
it('rollups, reports, today and export bytes equal the pre-rewrite goldens', async () => {
  const rollups = await goldenJson<Record<string, Record<string, unknown[]>>>('rollups');
  const reports = await goldenJson<Record<string, unknown>>('reports');
  const outputs = await runGoldenScenario(ENV, {
    deliver: (month, d) => historyStub(ENV, month).deliver(d),
    settle: async (month, nowMs) => {
      for (let turn = 0; turn < 100; turn++) if (!(await historyStub(ENV, month).tick(nowMs)).more) return;
      throw new Error('alarm work did not settle');
    },
  }, await goldenDeliveries());
  expect(Object.keys(outputs.rollups).sort()).toEqual(Object.keys(rollups).sort());
  for (const [day, bands] of Object.entries(rollups)) expect(outputs.rollups[day], `rollups ${day}`).toEqual(bands);
  expect(Object.keys(outputs.reports).sort()).toEqual(Object.keys(reports).sort());
  for (const [name, report] of Object.entries(reports)) expect(outputs.reports[name], `report ${name}`).toEqual(report);
  expect(outputs.today).toEqual(today);
  const sizes = (all: Record<string, { sha256: string; size: number }>) =>
    Object.fromEntries(Object.entries(all).map(([day, e]) => [day, { sha256: e.sha256, size: e.size }]));
  expect(sizes(outputs.exports)).toEqual(sizes(exports));
}, 300_000);
