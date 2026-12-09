#!/usr/bin/env node
// Imports legacy history days (history-jsonl-v1, the old account's private/history/<day>.jsonl.gz) into
// the month objects of the deployment, through POST /api/admin/history/import (Cloudflare Access).
//
//   node scripts/import-history.mjs --day 2026-12-13
//   node scripts/import-history.mjs --from 2026-12-04 --to 2026-12-13 [--dir <dir>] [--origin <url>] [--dry-run]
//
// At most 10 days per call. Without --dir the request carries no body and the month object reads the
// day's export from its own bucket, where scripts/migrate-r2.mjs --prefix private/history/ put it; with
// --dir it sends <dir>/<day>.jsonl.gz. Only days before the month's floor are accepted, and a day is
// imported once (the same bytes again answer with the same counts). The origin defaults to
// shared/site.json; the Access service token comes from the environment, never a file:
// CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=...
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_DAYS = 10;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The days of one call, oldest first; throws on a malformed or oversized range.
 * @param {{ day?: string, from?: string, to?: string }} range */
export function importDays({ day, from, to }) {
  if (day && (from || to)) throw new Error('use --day or --from/--to, not both');
  const first = day ?? from, last = day ?? to;
  if (!DAY.test(first ?? '') || !DAY.test(last ?? '')) throw new Error('days are YYYY-MM-DD');
  for (const day of [first, last]) {
    const at = Date.parse(day + 'T12:00:00Z');
    if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== day) throw new Error('days must be real civil dates');
  }
  if (last < first) throw new Error('--to is before --from');
  /** @type {string[]} */
  const days = [];
  for (let d = first; d <= last; d = new Date(Date.parse(d + 'T12:00:00Z') + 86_400_000).toISOString().slice(0, 10)) {
    days.push(d);
    if (days.length > MAX_DAYS) throw new Error(`at most ${MAX_DAYS} days per call`);
  }
  return days;
}

/** One POST per day, in order; stops at the first refusal.
 * @param {{ days: string[], origin: string, dir?: string, headers?: Record<string, string>,
 *   fetch?: (url: URL, init: { method: string, redirect: 'error', headers: Record<string, string>, body?: Uint8Array }) => Promise<Response>,
 *   log?: (line: string) => void }} options */
export async function importHistory({ days, origin, dir, headers = {}, fetch: send = fetch, log = console.log }) {
  /** @type {{ day: string, status: number, [key: string]: unknown }[]} */
  const results = [];
  for (const day of days) {
    const body = dir ? readFileSync(join(dir, `${day}.jsonl.gz`)) : undefined;
    const response = await send(new URL(`/api/admin/history/import?day=${day}`, origin), {
      method: 'POST', redirect: 'error', headers: { ...headers, ...(body ? { 'content-type': 'application/gzip' } : {}) }, body,
    });
    let result;
    try { result = await response.json(); } catch { result = null; }
    const count = (n) => Number.isSafeInteger(n) && n >= 0;
    const valid = response.status === 200 && result?.day === day && count(result.cells) && count(result.coverage);
    const receipt = valid ? { day, status: 200, cells: result.cells, coverage: result.coverage }
      : { day, status: response.ok ? 502 : response.status,
          error: !response.ok && typeof result?.error === 'string' ? result.error.slice(0, 200) : 'invalid-history-import-receipt' };
    log(`${day} ${receipt.status} ${JSON.stringify(receipt)}`);
    results.push(receipt);
    if (!valid) break;
  }
  return results;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = (name) => {
    const i = args.indexOf(name);
    return i < 0 ? undefined : args[i + 1];
  };
  let days;
  try {
    days = importDays({ day: option('--day'), from: option('--from'), to: option('--to') });
  } catch (error) {
    console.error(`import-history: ${error.message}`);
    console.error('usage: node scripts/import-history.mjs (--day <d> | --from <d> --to <d>) [--dir <dir>] [--origin <url>] [--dry-run]');
    process.exit(2);
  }
  const site = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../shared/site.json'), 'utf8'));
  const origin = option('--origin') ?? site.origin;
  if (args.includes('--dry-run')) {
    for (const day of days) console.log(`${day} POST ${new URL(`/api/admin/history/import?day=${day}`, origin)}${option('--dir') ? ` <- ${join(option('--dir'), `${day}.jsonl.gz`)}` : ''}`);
    process.exit(0);
  }
  const id = process.env.CF_ACCESS_CLIENT_ID, secret = process.env.CF_ACCESS_CLIENT_SECRET;
  const headers = id && secret ? { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret } : {};
  const results = await importHistory({ days, origin, dir: option('--dir'), headers });
  process.exit(results.length === days.length && results.every((r) => r.status === 200) ? 0 : 1);
}
