// scripts/export-learned-state.mjs over a profile-3 snapshot the old writer
// produced (test/fixtures/recovery-snapshot-p3): the import blob carries every
// learned and forecast row in capture order, each table's SHA-256 chain equals
// the snapshot manifest's, and the twin's side of the import turns it into
// the learned partitions that hold exactly those cells.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { IMPORT_FORMAT, importLearnedBlob, tableChain } from '../../worker/twin/learned-import';
import { allPartitions, ensureLearnedSchema, loadLearnedPartitions, writePartitions } from '../../worker/twin/learned-store';
import { sqliteStorage } from '../twin/sqlite-storage';

const ROOT = join(import.meta.dirname, '..', '..');
const FIXTURE = join(ROOT, 'test/fixtures/recovery-snapshot-p3');
const ID = '5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
const RECEIPT = '2e30c7b29dd43e8ce67bb2c6034d8507049fe1f6e09247f422b1505c2367f1be';
const MANIFEST = join(FIXTURE, `private/recovery/snapshots/${ID}/twin/manifest.json`);
const SCRIPT = join(ROOT, 'scripts/export-learned-state.mjs');

let work: string | null = null;
afterEach(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  work = null;
});

function exportFrom(dir: string, ...extra: string[]) {
  const out = join(work!, 'blob.json.gz');
  const run = spawnSync('node', [SCRIPT, '--dir', dir, '--out', out, ...extra], { encoding: 'utf8' });
  return { run, out };
}

describe('export-learned-state', () => {
  it('turns the newest verified snapshot into the import blob, every table chain equal to the manifest', () => {
    work = mkdtempSync(join(tmpdir(), 'export-learned-'));
    const { run, out } = exportFrom(FIXTURE);
    expect(run.status, run.stderr).toBe(0);
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { tables: { name: string; rowCount: number; contentHash: string }[] };
    expect(createHash('sha256').update(readFileSync(MANIFEST)).digest('hex')).toBe(RECEIPT);
    const blob = readFileSync(out);
    const parsed = JSON.parse(new TextDecoder().decode(gunzipSync(blob)));
    expect(parsed.format).toBe(IMPORT_FORMAT);
    expect(parsed.snapshot).toMatchObject({ id: ID, manifestSha256: RECEIPT, profileVersion: 3 });
    expect(parsed.graphHash).toBe('7ad4834435980e22');
    for (const name of ['edge_time', 'stop_dwell', 'node_wait', 'forecast_daily']) {
      const table = manifest.tables.find((t) => t.name === name)!;
      expect(parsed.tables[name].rows).toHaveLength(table.rowCount);
      expect(tableChain(name, parsed.tables[name].rows), name).toBe(table.contentHash);
    }
    expect(run.stdout).toContain(RECEIPT);

    // The twin's side: the same chains again, then partitions holding exactly the snapshot's cells.
    const imported = importLearnedBlob(new Uint8Array(blob), '7ad4834435980e22');
    expect(imported.summary).toMatchObject({ snapshotId: ID, graph: 'same', edges: 6, stops: 4, nodes: 3, forecastDaily: 3 });
    const storage = sqliteStorage();
    ensureLearnedSchema(storage.sql);
    writePartitions(storage, imported.learned, allPartitions(imported.learned));
    const back = loadLearnedPartitions(storage.sql);
    expect(back).toEqual(imported.learned);
    const edge = parsed.tables.edge_time.rows.find((r: unknown[]) => r[0] === 10 && r[1] === 17)!;
    expect(back.edges['10|17|0']).toEqual(JSON.parse(edge[3]));
    expect(back.nodePasses['5|17|0']).toBe(40);
    // On another rail graph only the stop dwells and the forecasts carry over.
    expect(importLearnedBlob(new Uint8Array(blob), 'another-graph').summary).toMatchObject({ graph: 'other', edges: 0, stops: 4, nodes: 0, forecastDaily: 3 });
  });

  it('refuses a snapshot whose chunk was altered, and a receipt that names another manifest', () => {
    work = mkdtempSync(join(tmpdir(), 'export-learned-'));
    const mirror = join(work, 'mirror');
    cpSync(FIXTURE, mirror, { recursive: true });
    expect(exportFrom(mirror, '--manifest-sha256', 'f'.repeat(64)).run.status).toBe(1);
    const chunk = join(mirror, `private/recovery/snapshots/${ID}/twin/chunks/0.bin`);
    const bytes = readFileSync(chunk);
    bytes[bytes.length - 2] ^= 1;
    writeFileSync(chunk, bytes);
    const { run } = exportFrom(mirror);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('not verified');
  });

  it('refuses a blob whose rows no longer chain to the manifest', () => {
    work = mkdtempSync(join(tmpdir(), 'export-learned-'));
    const { out } = exportFrom(FIXTURE);
    const parsed = JSON.parse(new TextDecoder().decode(gunzipSync(readFileSync(out))));
    parsed.tables.stop_dwell.rows[0][3] = '[]';
    expect(() => importLearnedBlob(new Uint8Array(gzipSync(Buffer.from(JSON.stringify(parsed)))), '7ad4834435980e22')).toThrow('import-table-mismatch');
    expect(() => importLearnedBlob(new Uint8Array(gzipSync(Buffer.from('{}'))), null)).toThrow('import-format');
    // Without a source or an output, the script prints its usage and changes nothing.
    expect(spawnSync('node', [SCRIPT], { encoding: 'utf8' }).status).toBe(2);
  });
});
