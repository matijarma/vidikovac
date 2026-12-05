/// <reference types="vite/client" />
// The history goldens (scripts/golden-history.mjs) and their input, the twin's deliveries of the golden
// frame replays (lane L5, test/fixtures/golden/twin/), as the workers tests read them: workerd cannot read
// the host's files, so they come in through `?base64` imports (test/setup/base64-fixtures.ts).
import type { HistoryDelivery } from '../../worker/twin/history-delivery';

const GOLDEN = import.meta.glob('../fixtures/golden/history/*.json.gz', { query: '?base64', import: 'default', eager: true }) as
  Record<string, string>;
const EXPORTS = import.meta.glob('../fixtures/golden/history/exports/*.jsonl.gz', { query: '?base64', import: 'default', eager: true }) as
  Record<string, string>;
const TWIN = import.meta.glob('../fixtures/golden/twin/*.deliveries.json.gz', { query: '?base64', import: 'default', eager: true }) as
  Record<string, string>;

const bytes = (base64: string) => new Uint8Array(Buffer.from(base64, 'base64'));
const gunzip = (data: Uint8Array) => new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'))).text();

/** rollups.json.gz or reports.json.gz. */
export async function goldenJson<T>(name: 'rollups' | 'reports'): Promise<T> {
  return JSON.parse(await gunzip(bytes(GOLDEN[`../fixtures/golden/history/${name}.json.gz`]))) as T;
}

/** The private history export of a golden day, as written (gzip history-jsonl-v1). */
export function goldenExport(day: string): Uint8Array {
  return bytes(EXPORTS[`../fixtures/golden/history/exports/${day}.jsonl.gz`]);
}

/** The twin goldens the history goldens were captured from (scripts/golden-history.mjs --deliveries). A twin golden
 * added later (the December morning, 2026-12-03) is the twin's own fixture, not an input of these goldens. */
export const GOLDEN_HISTORY_INPUTS = ['2026-09-21-1715-1744', '2026-09-28-0530-0630-peak'] as const;

/** The twin's 15-minute deliveries in time order: the windows each replay closed, then the one still open. */
export async function goldenDeliveries(): Promise<HistoryDelivery[]> {
  const out: HistoryDelivery[] = [];
  for (const name of GOLDEN_HISTORY_INPUTS) {
    const path = `../fixtures/golden/twin/${name}.deliveries.json.gz`;
    if (!(path in TWIN)) throw new Error(`history goldens: missing twin deliveries ${name}`);
    const { complete, tail } = JSON.parse(await gunzip(bytes(TWIN[path]))) as { complete: HistoryDelivery[]; tail: HistoryDelivery[] };
    out.push(...complete, ...tail);
  }
  return out;
}
