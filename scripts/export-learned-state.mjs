#!/usr/bin/env node
// Converts the newest verified profile-3 recovery snapshot of the old twin into
// the import blob of POST /api/admin/twin/import (rework L5, cutover step 4).
//
// The snapshot is what the old account's runner captured through
// /api/admin/recovery/snapshots: under `private/recovery/snapshots/<id>/twin/`
// a manifest.json and NDJSON chunks of `[table, values]` records
// (format kajima-recovery-snapshot/1). Nothing new is triggered on the old
// account: this only lists and GETs.
//
//   node scripts/export-learned-state.mjs --dir <mirror root> --out <blob.json.gz>
//   node scripts/export-learned-state.mjs --r2 --account <id> --bucket <name> --out <blob.json.gz>
//        [--id <snapshot uuid>] [--manifest-sha256 <hex>]
//
// --dir reads a local mirror whose files sit at <root>/<R2 key>. --r2 uses the
// Cloudflare REST API (GET only) with the token in $CF_API_TOKEN. Without --id
// the newest profile-3 twin manifest whose every chunk and table hash chain
// verifies is used; --manifest-sha256 pins the runner's receipt.
//
// The blob (gzip of JSON, format kajima-twin-import/1) carries the snapshot's
// identity, its rail graph, and the rows of the learned tables (edge_time,
// stop_dwell, node_wait) and of forecast_daily in capture order with each
// table's row count and content hash from the manifest, so the twin re-checks
// every table chain before it imports anything.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

export const ROOT_PREFIX = 'private/recovery/snapshots/';
export const MANIFEST_FORMAT = 'kajima-recovery-snapshot/1';
export const IMPORT_FORMAT = 'kajima-twin-import/1';
export const CHAIN_SEED = '0'.repeat(64);
export const IMPORTED_TABLES = ['edge_time', 'stop_dwell', 'node_wait', 'forecast_daily'];

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const chainStep = (previous, record) => createHash('sha256').update(previous).update(record).digest('hex');

/** A local mirror: <root>/<key>. */
export function dirSource(root) {
  return {
    async list(prefix) {
      const dir = join(root, prefix);
      try { return readdirSync(dir).filter((name) => statSync(join(dir, name)).isDirectory()); } catch { return []; }
    },
    async get(key) {
      try { return readFileSync(join(root, key)); } catch { return null; }
    },
  };
}

/** The old account's bucket through the Cloudflare REST API, GET only. */
export function r2Source(account, bucket, token) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}/objects`;
  const headers = { authorization: `Bearer ${token}` };
  return {
    async list(prefix) {
      // As scripts/qualification/seal-corpus.py lists: pages of 1,000 after the last key seen.
      const ids = new Set();
      let after = '';
      for (;;) {
        const params = new URLSearchParams({ prefix, per_page: '1000', ...(after ? { start_after: after } : {}) });
        const response = await fetch(`${base}?${params}`, { headers });
        if (!response.ok) throw new Error(`list ${prefix}: HTTP ${response.status}`);
        const body = await response.json();
        if (body.success === false) throw new Error(`list ${prefix}: failed`);
        const batch = Array.isArray(body.result) ? body.result : body.result?.objects ?? [];
        for (const row of batch) {
          const match = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^/]+)/twin/manifest\\.json$`).exec(row.key);
          if (match) ids.add(match[1]);
        }
        if (batch.length === 0 || (batch.length < 1000 && !body.result_info?.is_truncated)) break;
        const next = batch.map((row) => row.key).sort().at(-1);
        if (next <= after) throw new Error('listing stalled');
        after = next;
      }
      return [...ids];
    },
    async get(key) {
      const response = await fetch(`${base}/${key.split('/').map(encodeURIComponent).join('/')}`, { headers });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`get ${key}: HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

/** Every profile-3 twin manifest under the root, newest capture first. */
export async function candidates(source) {
  const out = [];
  for (const id of await source.list(ROOT_PREFIX)) {
    const bytes = await source.get(`${ROOT_PREFIX}${id}/twin/manifest.json`);
    if (!bytes) continue;
    let manifest;
    try { manifest = JSON.parse(bytes.toString('utf8')); } catch { continue; }
    if (manifest.format !== MANIFEST_FORMAT || manifest.kind !== 'twin' || manifest.profileVersion !== 3 || manifest.id !== id) continue;
    out.push({ id, manifest, manifestSha256: sha256(bytes) });
  }
  return out.sort((a, b) => b.manifest.captureAt - a.manifest.captureAt);
}

/** Reads and verifies one snapshot: every chunk against the manifest, every table chain and count. Throws on any mismatch. */
export async function readSnapshot(source, candidate) {
  const { manifest } = candidate;
  const chunks = [];
  for (const chunk of [...manifest.chunks].sort((a, b) => a.index - b.index)) {
    const bytes = await source.get(chunk.key);
    if (!bytes) throw new Error(`chunk ${chunk.index} missing`);
    if (bytes.length !== chunk.bytes || sha256(bytes) !== chunk.sha256) throw new Error(`chunk ${chunk.index} does not match the manifest`);
    chunks.push(bytes);
  }
  const stream = Buffer.concat(chunks);
  const tables = new Map(manifest.tables.map((t) => [t.name, { spec: t, chain: CHAIN_SEED, rows: [] }]));
  let at = 0;
  while (at < stream.length) {
    const end = stream.indexOf(0x0a, at);
    if (end < 0) throw new Error('unterminated record');
    const record = stream.subarray(at, end);
    at = end + 1;
    const [name, values] = JSON.parse(record.toString('utf8'));
    const table = tables.get(name);
    if (!table) throw new Error(`record of unknown table ${name}`);
    table.chain = chainStep(table.chain, record);
    table.rows.push(values);
  }
  for (const { spec, chain, rows } of tables.values()) {
    if (rows.length !== spec.rowCount || chain !== spec.contentHash) throw new Error(`table ${spec.name} does not match the manifest`);
  }
  return tables;
}

/** The import blob's JSON for a verified snapshot. */
export function importBlob(candidate, tables) {
  const meta = new Map((tables.get('meta')?.rows ?? []).map(([key, value]) => [key, value]));
  const out = {};
  for (const name of IMPORTED_TABLES) {
    const table = tables.get(name);
    if (!table) throw new Error(`snapshot has no ${name}`);
    out[name] = { columns: table.spec.columns.map((c) => c[0]), rowCount: table.spec.rowCount, contentHash: table.spec.contentHash, rows: table.rows };
  }
  return {
    format: IMPORT_FORMAT,
    snapshot: {
      id: candidate.id,
      manifestSha256: candidate.manifestSha256,
      captureAt: candidate.manifest.captureAt,
      sourceObjectId: candidate.manifest.sourceObjectId,
      profileVersion: candidate.manifest.profileVersion,
    },
    graphHash: meta.get('graph_hash') ?? null,
    tables: out,
  };
}

function arg(name) {
  const at = process.argv.indexOf(name);
  return at < 0 ? null : process.argv[at + 1] ?? null;
}

async function main() {
  const out = arg('--out');
  const dir = arg('--dir');
  const wantId = arg('--id');
  const wantRoot = arg('--manifest-sha256');
  if (!out || (!dir && !process.argv.includes('--r2'))) {
    console.error('usage: node scripts/export-learned-state.mjs (--dir <mirror root> | --r2 --account <id> --bucket <name>) --out <blob.json.gz> [--id <uuid>] [--manifest-sha256 <hex>]');
    process.exit(2);
  }
  let source;
  if (dir) source = dirSource(dir);
  else {
    const token = process.env.CF_API_TOKEN;
    const account = arg('--account');
    const bucket = arg('--bucket');
    if (!token || !account || !bucket) throw new Error('--r2 needs --account, --bucket and $CF_API_TOKEN');
    source = r2Source(account, bucket, token);
  }
  const list = (await candidates(source)).filter((c) => (!wantId || c.id === wantId) && (!wantRoot || c.manifestSha256 === wantRoot));
  if (list.length === 0) throw new Error('no profile-3 twin snapshot matches');
  for (const candidate of list) {
    let tables;
    try {
      tables = await readSnapshot(source, candidate);
    } catch (error) {
      console.error(`export-learned-state: ${candidate.id} not verified: ${error.message}`);
      continue;
    }
    const json = JSON.stringify(importBlob(candidate, tables));
    const blob = gzipSync(Buffer.from(json), { level: 9 });
    writeFileSync(out, blob);
    const counts = IMPORTED_TABLES.map((name) => `${name} ${tables.get(name).rows.length}`).join(', ');
    console.log(`export-learned-state: snapshot ${candidate.id} (captured ${new Date(candidate.manifest.captureAt).toISOString()}, manifest ${candidate.manifestSha256})`);
    console.log(`export-learned-state: ${counts}; wrote ${out} (${blob.length} bytes, sha256 ${sha256(blob)})`);
    return;
  }
  throw new Error('no candidate snapshot verified');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`export-learned-state: ${error.message}`);
    process.exit(1);
  });
}
