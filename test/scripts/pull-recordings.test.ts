// scripts/pull-recordings.mjs against a fake `cf` (test/fixtures/migrate-r2/fake-cf.mjs)
// first on PATH: the previous UTC day's batches land kept and unpacked with a
// completion marker, history exports are archived once and checked by hash,
// only list and get ever run, and a second run fetches nothing.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { batchKey, encodeRecord, type RecordingEntry } from '../../worker/twin/recording-format';
import { historyWindow, lock, mirrorDays, mirrorHistory, parseArgs, selectHistory, UsageError, zagrebDay } from '../../scripts/pull-recordings.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const SCRIPT = join(ROOT, 'scripts/pull-recordings.mjs');
const ACCOUNT = 'c'.repeat(32);
const BUCKET = 'kajima-recordings';
const OBJECT_ID = 'e'.repeat(56) + '76543210';
const FRAME = readFileSync(join(ROOT, 'test/fixtures/frames/2026-09-21-1715-1717-all/151505-1790003705.pb'));
const NOW = '2026-12-15T03:45:00Z'; // 04:45 in Zagreb
const DAY = '2026-12-14';

let work = '';
let cfRoot = '';
let bin = '';
let root = '';

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'pull-recordings-test-'));
  cfRoot = join(work, 'cf');
  bin = join(work, 'bin');
  root = join(work, 'private');
  for (const dir of [cfRoot, bin]) mkdirSync(dir);
  copyFileSync(join(ROOT, 'test/fixtures/migrate-r2/fake-cf.mjs'), join(bin, 'cf'));
  chmodSync(join(bin, 'cf'), 0o755);
  copyFileSync(join(ROOT, 'test/fixtures/migrate-r2/fake-cfa.mjs'), join(bin, 'cfa'));
  chmodSync(join(bin, 'cfa'), 0o755);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function put(key: string, bytes: Uint8Array | string, meta?: Record<string, unknown>) {
  const path = join(cfRoot, ACCOUNT, BUCKET, key);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  if (meta) {
    const metaPath = join(cfRoot, ACCOUNT, '.meta', BUCKET, `${key}.json`);
    mkdirSync(dirname(metaPath), { recursive: true });
    writeFileSync(metaPath, JSON.stringify(meta));
  }
}
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

/** One acquisition as the twin records it (see test/scripts/unpack-recordings.test.ts). */
function record(sequence: number, attemptedAtMs: number, withFrame: boolean): { entry: RecordingEntry; raw: Uint8Array } {
  const d = new Date(attemptedAtMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const base = `zet-rt/capture/${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${attemptedAtMs}-${sequence}-${OBJECT_ID}`;
  const raw = withFrame ? new Uint8Array(FRAME) : new Uint8Array(0);
  return {
    entry: {
      receipt: { version: 1, sourceObjectId: OBJECT_ID, sequence, attemptedAtMs, httpStatus: withFrame ? 200 : 304,
        rawKey: withFrame ? `${base}.pb` : null, rawBytes: raw.byteLength, rawSha256: withFrame ? sha(raw) : null },
      processing: { version: 1, outcome: withFrame ? 'accepted' : 'unchanged', processedAtMs: attemptedAtMs + 900 },
      legacyKey: null,
    },
    raw,
  };
}

/** Two real 2-minute batches of DAY, keyed as the twin keys them. */
function seedBatches(day = DAY) {
  const t0 = Date.parse(`${day}T06:10:00Z`);
  const keys: string[] = [];
  for (const [n, at] of [[41, t0 + 1_000], [53, t0 + 121_000]] as const) {
    const a = record(n, at, true);
    const b = record(n + 1, at + 10_000, false);
    const key = batchKey(at, n);
    put(key, gzipSync(Buffer.concat([encodeRecord(a.entry, a.raw), encodeRecord(b.entry, b.raw)])));
    keys.push(key);
  }
  return keys;
}

type Call = { account: string; argv: string[]; via: string; token: string | null };
function calls(): Call[] {
  const path = join(cfRoot, 'calls.ndjson');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Call);
}

function files(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    const key = prefix ? `${prefix}/${name}` : name;
    return statSync(path).isDirectory() ? files(path, key) : [key];
  }).sort();
}

function run(args: string[], env: Record<string, string | undefined> = {}) {
  const merged: Record<string, string | undefined> = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_CF_ROOT: cfRoot, ...env };
  for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: merged as NodeJS.ProcessEnv });
  const last = result.stdout.trim().split('\n').filter((l) => l.startsWith('{')).at(-1);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json: last ? JSON.parse(last) : null };
}
const args = (...extra: string[]) => ['--account', ACCOUNT, '--root', root, '--now', NOW, ...extra];

describe('pull-recordings helpers', () => {
  it('picks the previous UTC day plus catch-up days and the Zagreb history window', () => {
    const now = Date.parse(NOW);
    expect(mirrorDays({ day: null, nowMs: now, catchUp: 2 })).toEqual([
      { day: '2026-12-14', role: 'target' }, { day: '2026-12-13', role: 'catch-up' }, { day: '2026-12-12', role: 'catch-up' },
    ]);
    expect(mirrorDays({ day: '2026-12-01', nowMs: now, catchUp: 0 })).toEqual([{ day: '2026-12-01', role: 'target' }]);
    expect(zagrebDay(Date.parse('2026-12-14T23:30:00Z'))).toBe('2026-12-15');
    // HistoryDO exports day D once D < the Zagreb date of now - 6 h: at 04:45 Zagreb on the 15th the newest
    // export-eligible day is the 13th, and the 14-day window counts back from it (worker/do/history-do.ts exportDay).
    expect(historyWindow(now, 14)).toEqual({ from: '2026-11-30', to: '2026-12-13' });
    expect(historyWindow(Date.parse('2026-12-15T05:30:00Z'), 14)).toEqual({ from: '2026-12-01', to: '2026-12-14' });  // 06:30 Zagreb
    expect(historyWindow(Date.parse('2026-12-15T04:59:00Z'), 1)).toEqual({ from: '2026-12-13', to: '2026-12-13' });  // 05:59 Zagreb
    const item = (key: string) => ({ key, size: 1 });
    expect(selectHistory([item('private/history/2026-11-30.jsonl.gz'), item('private/history/2026-12-01.jsonl.gz'),
      item('private/history/2026-12-15.jsonl.gz'), item('private/history/reports/2026-12-02.json')], { from: '2026-12-01', to: '2026-12-14' }).map((s) => s.day))
      .toEqual(['2026-12-01']);
  });

  it('needs an account unless it only prints units', () => {
    expect(() => parseArgs([], {})).toThrow(UsageError);
    expect(() => parseArgs(['--account', 'ABC'], {})).toThrow(UsageError);
    expect(() => parseArgs(['--day', '2026-02-30'], { CLOUDFLARE_ACCOUNT_ID: ACCOUNT })).toThrow(UsageError);
    expect(parseArgs([], { CLOUDFLARE_ACCOUNT_ID: ACCOUNT })).toMatchObject({ account: ACCOUNT, catchUp: 3, historyDays: 14 });
    expect(parseArgs(['--print-units'], {})).toMatchObject({ account: null, printUnits: true });
  });
});

describe('pull-recordings CLI', () => {
  it.each([false, true])('verifies a metadata-less pre-floor import against existing provenance (initial partial: %s)', async (initialPartial) => {
    const day = '2026-12-09', key = `private/history/${day}.jsonl.gz`;
    const bytes = gzipSync('original\n');
    const archive = join(root, 'history-archive', `${day}.jsonl.gz`);
    mkdirSync(dirname(archive), { recursive: true });
    writeFileSync(archive, bytes);
    writeFileSync(`${archive}.source-receipt.json`, JSON.stringify({ schema: 1, day, compressedBytes: bytes.length, sha256: sha(bytes),
      ...(initialPartial ? { partialSourceObservation: true, eligibleWaitsClaimed: false } : { sourceKey: key, closedSourceDay: true }) }));
    const options = { root, canonicalFrom: '2026-12-10', window: { from: day, to: day },
      cf: async () => JSON.stringify([{ key, size: bytes.length }]), getHistory: async () => { throw new Error('unexpected download'); } };
    expect(await mirrorHistory(options)).toMatchObject({ present: 1, failed: [] });
    const altered = Buffer.from(bytes); altered[altered.length - 1] ^= 1;
    writeFileSync(archive, altered);
    expect(await mirrorHistory(options)).toMatchObject({ present: 0, failed: [{ day, reason: expect.stringContaining('SHA-256') }] });
  });

  it('does not overlap two live mirrors for the same root', async () => {
    mkdirSync(root);
    const release = await lock(root);
    try { await expect(lock(root)).rejects.toThrow('another mirror holds the archive lock'); }
    finally { await release(); }
    await (await lock(root))();
  });

  it('does not install gzip bytes when partial-day provenance is invalid', () => {
    seedBatches();
    const day = '2026-12-13', bytes = gzipSync('{"test":1}\n');
    put(`private/history/${day}.jsonl.gz`, bytes, { custom_metadata: {
      sha256: sha(bytes), format: 'history-jsonl-v1', day, canonicalFrom: '2026-12-12', partialCollection: 'true',
    } });
    const result = run(args('--catch-up', '0'));
    expect(result.status).toBe(1);
    expect(result.json.history.failed).toEqual([{ day, reason: 'invalid partial history provenance' }]);
    expect(files(join(root, 'history-archive'))).toEqual([]);
  });
  it('keeps a hash-bound partial-day provenance sidecar next to the immutable export', () => {
    seedBatches();
    const day = '2026-12-13', bytes = gzipSync('{"test":1}\n');
    put(`private/history/${day}.jsonl.gz`, bytes, { custom_metadata: {
      sha256: sha(bytes), format: 'history-jsonl-v1', day, canonicalFrom: day, partialCollection: 'true', ignore: 'not provenance',
    } });
    expect(run(args('--catch-up', '0')).status).toBe(0);
    const side = join(root, 'history-archive', `${day}.jsonl.gz.metadata.json`);
    expect(JSON.parse(readFileSync(side, 'utf8'))).toEqual({ schema: 1, day, sha256: sha(bytes), format: 'history-jsonl-v1', canonicalFrom: day, partialCollection: true });
    expect(statSync(side).mode & 0o077).toBe(0);
    expect(run(args('--catch-up', '0')).status).toBe(0);
  });

  it('mirrors the previous UTC day and the history window, then a second run fetches nothing', () => {
    const keys = seedBatches();
    const e13 = gzipSync('{"day":"2026-12-13"}\n');
    const e12 = gzipSync('{"day":"2026-12-12"}\n');
    put('private/history/2026-12-13.jsonl.gz', e13, { custom_metadata: { sha256: sha(e13), day: '2026-12-13', format: 'history-jsonl-v1' } });
    put('private/history/2026-12-12.jsonl.gz', e12); // no sha256 metadata: size check only
    put('private/history/2026-11-20.jsonl.gz', 'outside the window');
    put('private/history/reports/2026-12-13.json', '{}');

    const first = run(args('--catch-up', '1'));
    expect(first.status, first.stdout + first.stderr).toBe(0);
    const dayDir = join(root, 'corpus-v2', DAY);
    const names = keys.map((k) => k.split('/').at(-1)!);
    expect(files(join(dayDir, 'batches'))).toEqual(names.sort());
    for (const key of keys) expect(sha(readFileSync(join(dayDir, 'batches', key.split('/').at(-1)!)))).toBe(sha(readFileSync(join(cfRoot, ACCOUNT, BUCKET, key))));
    const unpacked = files(join(dayDir, 'zet-rt'));
    expect(unpacked.filter((f) => f.endsWith('.pb'))).toHaveLength(2);
    expect(unpacked.filter((f) => f.endsWith('.processing.json'))).toHaveLength(4);
    expect(unpacked.every((f) => f.startsWith('capture/2026/12/14/'))).toBe(true);
    const marker = JSON.parse(readFileSync(join(dayDir, '.complete.json'), 'utf8'));
    expect(marker).toMatchObject({ day: DAY, batches: 2, bytes: keys.reduce((n, k) => n + statSync(join(cfRoot, ACCOUNT, BUCKET, k)).size, 0) });
    expect(typeof marker.mirroredAt).toBe('string');
    expect(existsSync(join(root, 'corpus-v2', '.staging', DAY))).toBe(false);
    expect(existsSync(join(root, 'corpus-v2', '2026-12-13'))).toBe(false); // the empty catch-up day

    expect(files(join(root, 'history-archive'))).toEqual(['2026-12-12.jsonl.gz', '2026-12-13.jsonl.gz']);
    expect(Buffer.compare(readFileSync(join(root, 'history-archive', '2026-12-13.jsonl.gz')), e13)).toBe(0);
    expect(gunzipSync(readFileSync(join(root, 'history-archive', '2026-12-12.jsonl.gz'))).toString()).toBe('{"day":"2026-12-12"}\n');
    expect(statSync(join(root, 'history-archive', '2026-12-13.jsonl.gz')).mode & 0o777).toBe(0o600);
    expect(first.json).toMatchObject({ bucket: BUCKET, account: ACCOUNT, ok: true,
      days: [{ day: DAY, role: 'target', status: 'mirrored', batches: 2 }, { day: '2026-12-13', role: 'catch-up', status: 'empty' }],
      history: { from: '2026-11-30', to: '2026-12-13', archived: ['2026-12-12', '2026-12-13'], present: 0, failed: [] } });

    expect(new Set(calls().map((c) => c.argv[2]))).toEqual(new Set(['list', 'get']));
    expect(calls().every((c) => c.account === ACCOUNT && c.argv[c.argv.indexOf('--bucket-name') + 1] === BUCKET)).toBe(true);
    expect(calls().filter((c) => c.argv[2] === 'get').map((c) => c.argv[3]).sort())
      .toEqual([...keys, 'private/history/2026-12-12.jsonl.gz', 'private/history/2026-12-13.jsonl.gz'].sort());

    const snapshot = files(root).map((f) => [f, sha(readFileSync(join(root, f)))]);
    rmSync(join(cfRoot, 'calls.ndjson'));
    const second = run(args('--catch-up', '1'));
    expect(second.status, second.stdout).toBe(0);
    expect(second.json.days[0]).toMatchObject({ day: DAY, status: 'complete' });
    expect(second.json.history).toMatchObject({ archived: [], present: 2 });
    expect(calls().some((c) => c.argv[2] === 'get')).toBe(false);
    expect(calls().every((c) => c.argv[2] === 'list')).toBe(true);
    expect(files(root).map((f) => [f, sha(readFileSync(join(root, f)))])).toEqual(snapshot);
  });

  it('reconciles completed days of the last 3 against R2: a late batch rebuilds the day, an expired one never shrinks it', () => {
    const keys = seedBatches();
    expect(run(args('--catch-up', '0')).status).toBe(0);
    const dayDir = join(root, 'corpus-v2', DAY);
    expect(JSON.parse(readFileSync(join(dayDir, '.complete.json'), 'utf8')).listing).toEqual(
      keys.map((k) => [k.split('/').at(-1), statSync(join(cfRoot, ACCOUNT, BUCKET, k)).size]).sort());

    // A batch the twin flushed late (after the first mirror) appears in R2.
    const at = Date.parse(`${DAY}T23:58:00Z`);
    const late = record(99, at, true);
    const lateKey = batchKey(at, 99);
    put(lateKey, gzipSync(Buffer.from(encodeRecord(late.entry, late.raw))));
    rmSync(join(cfRoot, 'calls.ndjson'));
    const rebuilt = run(args('--catch-up', '0'));
    expect(rebuilt.status, rebuilt.stdout).toBe(0);
    expect(rebuilt.json.days[0]).toMatchObject({ day: DAY, status: 'rebuilt', batches: 3 });
    expect(files(join(dayDir, 'batches'))).toHaveLength(3);
    expect(files(join(dayDir, 'zet-rt')).filter((f) => f.endsWith('.pb'))).toHaveLength(3);
    expect(JSON.parse(readFileSync(join(dayDir, '.complete.json'), 'utf8'))).toMatchObject({ batches: 3 });
    expect(files(join(root, 'corpus-v2', '.staging'))).toEqual([]);  // no staging copy or set-aside old day left
    expect(readdirSync(join(root, 'corpus-v2')).filter((n) => n !== '.staging' && n !== DAY)).toEqual([]);

    // R2 expires a batch: the mirror keeps what it has, nothing is fetched.
    rmSync(join(cfRoot, ACCOUNT, BUCKET, keys[0]));
    rmSync(join(cfRoot, 'calls.ndjson'));
    const expired = run(args('--catch-up', '0'));
    expect(expired.json.days[0]).toMatchObject({ day: DAY, status: 'complete' });
    expect(files(join(dayDir, 'batches'))).toHaveLength(3);
    expect(calls().some((c) => c.argv[2] === 'get')).toBe(false);

    // A completed day older than the last three is not listed again.
    const old = '2026-12-10';
    mkdirSync(join(root, 'corpus-v2', old), { recursive: true });
    writeFileSync(join(root, 'corpus-v2', old, '.complete.json'), JSON.stringify({ day: old, batches: 1, bytes: 1 }));
    rmSync(join(cfRoot, 'calls.ndjson'));
    run(args('--catch-up', '4'));
    expect(calls().some((c) => c.argv[2] === 'list' && c.argv.includes('zet-rt/v2/2026/12/10/'))).toBe(false);
  });

  it('preserves an expired local batch when a late batch causes a rebuild', () => {
    const [expired] = seedBatches();
    expect(run(args('--catch-up', '0')).status).toBe(0);
    rmSync(join(cfRoot, ACCOUNT, BUCKET, expired));
    const at = Date.parse(`${DAY}T23:58:00Z`);
    const late = record(99, at, true);
    put(batchKey(at, 99), gzipSync(Buffer.from(encodeRecord(late.entry, late.raw))));
    const rebuilt = run(args('--catch-up', '0'));
    expect(rebuilt.status).toBe(0);
    expect(rebuilt.json.days[0]).toMatchObject({ status: 'rebuilt', batches: 3 });
    expect(files(join(root, 'corpus-v2', DAY, 'batches'))).toContain(expired.split('/').at(-1));
  });

  it('a history export whose bytes miss custom_metadata.sha256 fails and is not written', () => {
    seedBatches();
    const good = gzipSync('good\n');
    put('private/history/2026-12-10.jsonl.gz', good, { custom_metadata: { sha256: sha(good) } });
    put('private/history/2026-12-11.jsonl.gz', gzipSync('tampered\n'), { custom_metadata: { sha256: sha('something else') } });
    const result = run(args('--catch-up', '0'));
    expect(result.status).toBe(1);
    expect(result.json.ok).toBe(false);
    expect(result.json.history.failed).toEqual([{ day: '2026-12-11', reason: expect.stringMatching(/SHA-256/) }]);
    expect(readdirSync(join(root, 'history-archive'))).toEqual(['2026-12-10.jsonl.gz']);
  });

  it('never replaces an archived export; a size mismatch is reported with exit 1', () => {
    seedBatches();
    put('private/history/2026-12-09.jsonl.gz', gzipSync('the bucket copy\n'));
    mkdirSync(join(root, 'history-archive'), { recursive: true });
    writeFileSync(join(root, 'history-archive', '2026-12-09.jsonl.gz'), 'local');
    const result = run(args('--catch-up', '0'));
    expect(result.status).toBe(1);
    expect(result.json.history.failed).toEqual([{ day: '2026-12-09', reason: expect.stringMatching(/archive is kept/) }]);
    expect(readFileSync(join(root, 'history-archive', '2026-12-09.jsonl.gz'), 'utf8')).toBe('local');
    expect(calls().some((c) => c.argv[2] === 'get' && c.argv[3].startsWith('private/history/'))).toBe(false);
  });

  it('an empty target day is an alarm with exit 1', () => {
    seedBatches();
    const result = run(args('--day', '2026-12-20', '--catch-up', '0'));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('ALARM');
    expect(result.json.days).toEqual([{ day: '2026-12-20', role: 'target', status: 'empty', batches: 0, bytes: 0 }]);
    expect(existsSync(join(root, 'corpus-v2', '2026-12-20'))).toBe(false);
    expect(calls().every((c) => c.argv[2] === 'list')).toBe(true);
  });

  it('a batch whose download is short leaves no day behind', () => {
    const [key] = seedBatches();
    const metaPath = join(cfRoot, ACCOUNT, '.meta', BUCKET, `${key}.json`);
    mkdirSync(dirname(metaPath), { recursive: true });
    writeFileSync(metaPath, JSON.stringify({ size: 999_999 }));
    const result = run(args('--catch-up', '0'));
    expect(result.status).toBe(1);
    expect(result.json.days[0]).toMatchObject({ status: 'failed', reason: expect.stringMatching(/listing says 999999/) });
    expect(readdirSync(join(root, 'corpus-v2')).filter((n) => !n.startsWith('.'))).toEqual([]);
    expect(existsSync(join(root, 'corpus-v2', '.staging', DAY))).toBe(false);
  });

  it('without an account it exits 2 and calls nothing', () => {
    const result = run(['--root', root], { CLOUDFLARE_ACCOUNT_ID: undefined });
    expect(result.status).toBe(2);
    expect(calls()).toEqual([]);
  });

  it('reads the new account through cfa, its own login: no CLOUDFLARE_* variable ever reaches it', () => {
    const keys = seedBatches();
    // The caller's environment carries an account and a token; the fake cfa refuses any call that gets one.
    const env = { FAKE_CFA_ACCOUNT: ACCOUNT, CLOUDFLARE_ACCOUNT_ID: 'f'.repeat(32), CLOUDFLARE_API_TOKEN: 'caller-token-SECRET-0123456789' };
    for (const [how, extra, flags] of [['--cf', {}, ['--cf', 'cfa']], ['KAJIMA_CF_BIN', { KAJIMA_CF_BIN: 'cfa' }, []]] as const) {
      rmSync(root, { recursive: true, force: true });
      rmSync(join(cfRoot, 'calls.ndjson'), { force: true });
      const result = run(args('--catch-up', '0', '--history-days', '1', ...flags), { ...env, ...extra });
      expect(result.status, `${how}: ${result.stdout}${result.stderr}`).toBe(0);
      expect(result.json).toMatchObject({ ok: true, days: [{ day: DAY, status: 'mirrored', batches: 2 }] });
      expect(calls().length).toBeGreaterThan(0);
      expect(calls().every((c) => c.via === 'cfa' && c.account === ACCOUNT && c.token === null)).toBe(true);
      expect(calls().filter((c) => c.argv[2] === 'get').map((c) => c.argv[3]).sort()).toEqual([...keys].sort());
    }
    expect(() => parseArgs(['--cf', 'cfa --profile x'], { CLOUDFLARE_ACCOUNT_ID: ACCOUNT })).toThrow(UsageError);
    expect(parseArgs([], { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }).cf).toBe('cf');
  });

  it('names a refused login as such: the day fails with a pointer to auth whoami', () => {
    seedBatches();
    const result = run(args('--catch-up', '0', '--history-days', '1', '--cf', 'cfa'), { FAKE_CFA_ACCOUNT: undefined });
    expect(result.status).toBe(1);
    expect(result.json.days[0]).toMatchObject({ status: 'failed' });
    expect(result.json.days[0].reason).toContain('credential refused: check `cfa auth whoami`');
  });

  it('--print-units with --cf cfa passes the account and the CLI on the command line, never as CLOUDFLARE_ACCOUNT_ID', () => {
    const result = run(['--print-units', '--account', ACCOUNT, '--cf', 'cfa', '--root', root]);
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('CLOUDFLARE_ACCOUNT_ID');
    expect(result.stdout).toContain(`ExecStart=${process.execPath} ${SCRIPT} --account ${ACCOUNT} --cf cfa --root ${root}`);
    expect(result.stdout).toContain(`Environment=PATH=${bin}:`);  // cfa and the cf it runs
    expect(result.stdout).not.toContain('was not found on PATH');
    expect(calls()).toEqual([]);
  });

  it('--print-units prints the service and the 04:45 Zagreb timer without a cf call', () => {
    const result = run(['--print-units', '--account', ACCOUNT, '--root', root]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('OnCalendar=*-*-* 04:45:00 Europe/Zagreb');
    expect(result.stdout).toContain('Persistent=true');
    expect(result.stdout).toContain('WantedBy=timers.target');
    expect(result.stdout).toContain('Type=oneshot');
    expect(result.stdout).toContain(`Environment=CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}`);
    expect(result.stdout).toContain(`ExecStart=${process.execPath} ${SCRIPT} --root ${root}`);
    expect(result.stdout).toContain('UMask=0077');
    expect(result.stdout).toContain('Nice=10');
    expect(result.stdout).toContain(`Environment=PATH=${bin}:`);
    const anonymous = run(['--print-units', '--root', root], { CLOUDFLARE_ACCOUNT_ID: undefined });
    expect(anonymous.status).toBe(0);
    expect(anonymous.stdout).not.toContain('CLOUDFLARE_ACCOUNT_ID');
    expect(calls()).toEqual([]);
    expect(existsSync(root)).toBe(false);
  });
});
