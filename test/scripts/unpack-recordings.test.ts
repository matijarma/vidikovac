// scripts/unpack-recordings.mjs: a 2-minute batch holding two acquisitions
// (a new frame, then a 304) unpacks into exactly the files the per-tick
// recorder wrote for them, byte for byte.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { batchKey, encodeRecord, type RecordingEntry } from '../../worker/twin/recording-format';

const ROOT = join(import.meta.dirname, '..', '..');
const OBJECT_ID = 'f'.repeat(56) + '01234567';
const FRAME = readFileSync(join(ROOT, 'test/fixtures/frames/2026-09-21-1715-1717-all/151505-1790003705.pb'));

function files(dir: string, prefix = ''): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const key = prefix ? `${prefix}/${name}` : name;
    if (statSync(path).isDirectory()) for (const [k, v] of files(path, key)) out.set(k, v);
    else out.set(key, readFileSync(path));
  }
  return out;
}

/** The files the per-tick recorder (worker/twin/record.ts before rework L5) wrote for one acquisition. */
function legacyFiles(sequence: number, attemptedAtMs: number, status: 200 | 304, header: number | null): { files: Map<string, Buffer>; entry: RecordingEntry; raw: Uint8Array } {
  const d = new Date(attemptedAtMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const base = `zet-rt/capture/${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${attemptedAtMs}-${sequence}-${OBJECT_ID}`;
  const bytes = status === 200 ? new Uint8Array(FRAME) : undefined;
  const receipt = { version: 1, sourceObjectId: OBJECT_ID, sequence, attemptedAtMs, responseAtMs: attemptedAtMs + 140,
    receivedAtMs: bytes ? attemptedAtMs + 190 : null, httpStatus: status, outcome: status === 304 ? 'not_modified' : 'http_success',
    nextFetchAtMs: attemptedAtMs + 10_000, retryAfterAtMs: null, artifactFeedVersion: '000398' };
  const rawKey = bytes ? `${base}.pb` : null;
  const sha256 = bytes ? createHash('sha256').update(bytes).digest('hex') : null;
  const receiptFile = { ...receipt, rawKey, rawBytes: bytes?.byteLength ?? 0, rawSha256: sha256, rawRecording: bytes ? 'stored' : 'skipped',
    forecastMethod: 'legacy-v0-mixed-mode-feed-clock' };
  const processing = { version: 1, headerSec: header, outcome: bytes ? 'accepted' : 'unchanged', processedAtMs: attemptedAtMs + 900,
    publishedAtMs: attemptedAtMs + 900, accepted: !!bytes, forecastMethod: 'legacy-v0-mixed-mode-feed-clock' };
  const out = new Map<string, Buffer>();
  out.set(`${base}.json`, Buffer.from(JSON.stringify(receiptFile)));
  out.set(`${base}.processing.json`, Buffer.from(JSON.stringify(processing)));
  let legacyKey: string | null = null;
  if (bytes && header !== null) {
    out.set(`${base}.pb`, Buffer.from(bytes));
    const h = new Date(header * 1000);
    legacyKey = `zet-rt/${h.getUTCFullYear()}/${pad(h.getUTCMonth() + 1)}/${pad(h.getUTCDate())}/${pad(h.getUTCHours())}${pad(h.getUTCMinutes())}${pad(h.getUTCSeconds())}-${header}.pb`;
    out.set(legacyKey, Buffer.from(bytes));
  }
  return {
    files: out,
    entry: { receipt: JSON.parse(out.get(`${base}.json`)!.toString('utf8')), processing: JSON.parse(out.get(`${base}.processing.json`)!.toString('utf8')), legacyKey },
    raw: bytes ?? new Uint8Array(0),
  };
}

let work: string | null = null;
afterEach(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  work = null;
});

describe('unpack-recordings', () => {
  it('turns a two-frame batch back into the per-tick files, byte for byte', () => {
    work = mkdtempSync(join(tmpdir(), 'unpack-recordings-'));
    const t0 = Date.UTC(2026, 11, 14, 6, 10, 0);
    const first = legacyFiles(41, t0 + 1_000, 200, 1790003705);
    const second = legacyFiles(42, t0 + 11_000, 304, null);
    const batch = gzipSync(Buffer.concat([encodeRecord(first.entry, first.raw), encodeRecord(second.entry, second.raw)]));
    const key = batchKey(t0 + 1_000, 41);
    expect(key).toBe('zet-rt/v2/2026/12/14/0610-41.kjr.gz');
    const input = join(work, 'in');
    mkdirSync(dirname(join(input, key)), { recursive: true });
    writeFileSync(join(input, key), batch);
    const output = join(work, 'out');
    execFileSync('node', [join(ROOT, 'scripts/unpack-recordings.mjs'), '--in', input, '--out', output], { stdio: 'pipe' });

    const expected = new Map([...first.files, ...second.files]);
    const actual = files(output);
    expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
    for (const [name, bytes] of expected) expect(Buffer.compare(actual.get(name)!, bytes), name).toBe(0);

    // A second run over the same batch finds the same bytes and changes nothing.
    const again = execFileSync('node', [join(ROOT, 'scripts/unpack-recordings.mjs'), '--in', input, '--out', output]).toString();
    expect(again).toContain('0 files written');
  });
});
