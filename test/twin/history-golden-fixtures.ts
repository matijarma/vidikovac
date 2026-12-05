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

/** The twin's 15-minute deliveries in time order: the windows each replay closed, then the one still open. */
export async function goldenDeliveries(): Promise<HistoryDelivery[]> {
  const out: HistoryDelivery[] = [];
  for (const path of Object.keys(TWIN).sort()) {
    const { complete, tail } = JSON.parse(await gunzip(bytes(TWIN[path]))) as { complete: HistoryDelivery[]; tail: HistoryDelivery[] };
    out.push(...complete, ...tail);
  }
  return out;
}
