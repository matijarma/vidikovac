// scripts/migrate-r2.mjs against a fake `cf` (test/fixtures/migrate-r2/fake-cf.mjs)
// first on PATH: the old account is only ever listed and read, a dry run writes
// nothing, a real run copies what is missing or different and verifies by hash.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  allowed, createCf, listAll, migratePrefix, parseArgs, planCopy, PREFIXES, selectKeys, UsageError,
} from '../../scripts/migrate-r2.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const SCRIPT = join(ROOT, 'scripts/migrate-r2.mjs');
const OLD = 'a'.repeat(32);
const NEW = 'b'.repeat(32);
const NEW_TOKEN = 'new-account-token-SECRET-0123456789';  // scoped to NEW only (FAKE_CF_TOKENS)
const OLD_TOKEN = 'old-account-token-SECRET-9876543210';  // scoped to OLD only

let work = '';
let cfRoot = '';
let bin = '';
let tmp = '';
let newEnv = '';
const savedRoot = process.env.FAKE_CF_ROOT;
process.env.FAKE_CF_TOKENS = JSON.stringify({ [NEW_TOKEN]: NEW, [OLD_TOKEN]: OLD });  // the in-process cf calls inherit it

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'migrate-r2-test-'));
  cfRoot = join(work, 'cf');
  bin = join(work, 'bin');
  tmp = join(work, 'tmp');
  for (const dir of [cfRoot, bin, tmp]) mkdirSync(dir);
  newEnv = join(work, 'new-account.env');
  writeFileSync(newEnv, `# the new account\nCF_NEW_ACCOUNT_ID=${NEW}\nCF_NEW_API_TOKEN=${NEW_TOKEN}\n`, { mode: 0o600 });
  copyFileSync(join(ROOT, 'test/fixtures/migrate-r2/fake-cf.mjs'), join(bin, 'cf'));
  chmodSync(join(bin, 'cf'), 0o755);
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
  if (savedRoot === undefined) delete process.env.FAKE_CF_ROOT;
  else process.env.FAKE_CF_ROOT = savedRoot;
});

function put(account: string, bucket: string, key: string, bytes: string | Buffer, meta?: Record<string, unknown>) {
  const path = join(cfRoot, account, bucket, key);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  if (meta) {
    const metaPath = join(cfRoot, account, '.meta', bucket, `${key}.json`);
    mkdirSync(dirname(metaPath), { recursive: true });
    writeFileSync(metaPath, JSON.stringify(meta));
  }
}
const object = (account: string, bucket: string, key: string) => readFileSync(join(cfRoot, account, bucket, key));
const has = (account: string, bucket: string, key: string) => existsSync(join(cfRoot, account, bucket, key));

/** Every file under a dir with its SHA-256, for byte-for-byte tree comparisons. */
function tree(dir: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const key = prefix ? `${prefix}/${name}` : name;
    if (statSync(path).isDirectory()) Object.assign(out, tree(path, key));
    else out[key] = createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  return out;
}

type Call = { account: string; token: string | null; argv: string[]; via: string };
function calls(): Call[] {
  const path = join(cfRoot, 'calls.ndjson');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Call);
}
const verbs = (account: string) => [...new Set(calls().filter((c) => c.account === account).map((c) => c.argv[2]))].sort();

function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_CF_ROOT: cfRoot, TMPDIR: tmp,
      FAKE_CF_TOKENS: JSON.stringify({ [NEW_TOKEN]: NEW, [OLD_TOKEN]: OLD }), CLOUDFLARE_API_TOKEN: NEW_TOKEN, ...env },
  });
  const json = result.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json };
}
// The caller's own CLOUDFLARE_API_TOKEN is the new one (run() sets it): it must never reach a source call.
const accounts = () => ['--from-account', OLD, '--to-account', NEW, '--new-env', newEnv];

describe('migrate-r2 helpers', () => {
  it('parses arguments and refuses what the table does not allow', () => {
    expect(parseArgs([...accounts(), '--prefix', 'city/v1/', '--prefix', 'transit/', '--jobs', '2'])).toMatchObject({
      fromAccount: OLD, toAccount: NEW, prefixes: ['city/v1/', 'transit/'], before: null, dryRun: false, jobs: 2,
    });
    expect(parseArgs([...accounts(), '--prefix', 'private/history/', '--before', '2026-12-14', '--dry-run'])).toMatchObject({ before: '2026-12-14', dryRun: true, jobs: 4 });
    const refused = [
      [...accounts(), '--prefix', 'city/'],
      ['--from-account', OLD, '--to-account', OLD, '--prefix', 'transit/'],
      ['--from-account', OLD.toUpperCase(), '--to-account', NEW, '--prefix', 'transit/'],
      ['--from-account', 'abc', '--to-account', NEW, '--prefix', 'transit/'],
      [...accounts(), '--prefix', 'private/history/'],
      [...accounts(), '--prefix', 'transit/', '--before', '2026-12-14'],
      [...accounts(), '--prefix', 'private/history/', '--prefix', 'transit/', '--before', '2026-12-14'],
      [...accounts(), '--prefix', 'private/history/', '--before', '2026-13-01'],
      [...accounts()],
      [...accounts(), '--prefix', 'transit/', '--jobs', '0'],
      [...accounts(), '--prefix', 'transit/', '--delete'],
    ];
    for (const argv of refused) expect(() => parseArgs(argv), argv.join(' ')).toThrow(UsageError);
  });

  it('allows the old side list and get only, the new side no delete, a dry run list only', () => {
    expect(allowed('from', 'list', false)).toBe(true);
    expect(allowed('from', 'get', false)).toBe(true);
    expect(allowed('from', 'put', false)).toBe(false);
    expect(allowed('from', 'delete', false)).toBe(false);
    expect(allowed('to', 'put', false)).toBe(true);
    expect(allowed('to', 'delete', false)).toBe(false);
    expect(allowed('to', 'get', true)).toBe(false);
    expect(allowed('to', 'put', true)).toBe(false);
    expect(allowed('from', 'list', true)).toBe(true);
    expect(allowed('other', 'list', false)).toBe(false);
  });

  it('selects exact keys, legacy history days and plans by size', () => {
    const item = (key: string, size = 1) => ({ key, size });
    expect(selectKeys('zagreb-v1.pmtiles', [item('zagreb-v1.pmtiles'), item('zagreb-v1.pmtiles.bak')], null))
      .toEqual({ selected: [item('zagreb-v1.pmtiles')], excluded: 1 });
    const history = selectKeys('private/history/', [
      item('private/history/2026-12-13.jsonl.gz'), item('private/history/2026-12-14.jsonl.gz'), item('private/history/reports/2026-12-01.json'),
    ], '2026-12-14');
    expect(history.selected.map((i) => i.key)).toEqual(['private/history/2026-12-13.jsonl.gz']);
    expect(history.excluded).toBe(2);
    const plan = planCopy([item('a', 1), item('b', 2), item('c', 3)], [item('a', 1), item('b', 5)]);
    expect(plan.present.map((p) => p.src.key)).toEqual(['a']);
    expect(plan.toCopy.map((p) => [p.src.key, p.dst?.size ?? null])).toEqual([['b', 5], ['c', null]]);
    expect(Object.keys(PREFIXES).sort()).toEqual(['archive/strike-2026-09/public/', 'city/v1/', 'private/history/', 'transit/', 'zagreb-v1.pmtiles']);
  });

  it('pages a listing with --start-after and the enforced cf refuses a put on the old side', async () => {
    process.env.FAKE_CF_ROOT = cfRoot;
    for (let i = 0; i < 7; i++) put(OLD, 'vidikovac-maps', `transit/f${i}.json`, `{"i":${i}}`);
    put(OLD, 'vidikovac-maps', 'transitx', 'not under the prefix');
    const cf = createCf({ accounts: { from: OLD, to: NEW }, credentials: { to: NEW_TOKEN, from: null }, dryRun: false, bin: join(bin, 'cf') });
    const items = await listAll(cf, 'from', 'vidikovac-maps', 'transit/', 2);
    expect(items.map((i) => i.key)).toEqual(Array.from({ length: 7 }, (_, i) => `transit/f${i}.json`));
    const lists = calls().filter((c) => c.argv[2] === 'list');
    expect(lists).toHaveLength(4);
    expect(lists.map((c) => c.argv[c.argv.indexOf('--start-after') + 1] ?? null).slice(1)).toEqual(['transit/f1.json', 'transit/f3.json', 'transit/f5.json']);
    await expect(cf('from', 'put', { bucket: 'vidikovac-maps', key: 'transit/x', file: '/dev/null' })).rejects.toThrow(/policy/);
    await expect(cf('to', 'delete' as 'put', { bucket: 'kajima-maps', key: 'transit/x' })).rejects.toThrow(/policy/);
    expect(calls().every((c) => c.argv[2] === 'list')).toBe(true);
  });

  it('copies a paged prefix in process', async () => {
    process.env.FAKE_CF_ROOT = cfRoot;
    for (let i = 0; i < 5; i++) put(OLD, 'vidikovac-maps', `city/v1/t${i}.json`, `tile ${i}`);
    put(NEW, 'kajima-maps', 'city/v1/t0.json', 'tile 0');
    const cf = createCf({ accounts: { from: OLD, to: NEW }, credentials: { to: NEW_TOKEN, from: null }, dryRun: false, bin: join(bin, 'cf') });
    const lines: string[] = [];
    const result = await migratePrefix({ cf, prefix: 'city/v1/', accounts: { from: OLD, to: NEW }, before: null, dryRun: false, jobs: 2, tmp, perPage: 2, log: (l: string) => lines.push(l) });
    expect(result).toMatchObject({ source: { objects: 5 }, present: { objects: 1 }, toCopy: { objects: 4 }, same: { objects: 1 }, copied: { objects: 4 }, failed: [] });
    for (let i = 0; i < 5; i++) expect(object(NEW, 'kajima-maps', `city/v1/t${i}.json`).toString()).toBe(`tile ${i}`);
    expect(readdirSync(tmp)).toEqual([]);
  });
});

describe('migrate-r2 CLI', () => {
  it('refuses bad usage with exit 2 and no cf call', () => {
    for (const args of [
      [...accounts(), '--prefix', 'city/'],
      ['--from-account', NEW, '--to-account', NEW, '--prefix', 'transit/'],
      ['--from-account', 'not-an-account', '--to-account', NEW, '--prefix', 'transit/'],
      [...accounts(), '--prefix', 'private/history/'],
      [...accounts(), '--prefix', 'transit/', '--before', '2026-12-14'],
    ]) {
      const result = run(args);
      expect(result.status, args.join(' ')).toBe(2);
      expect(result.stderr).toContain('usage:');
    }
    expect(calls()).toEqual([]);
  });

  it('a dry run of every table prefix lists, counts and writes nothing', () => {
    put(OLD, 'vidikovac-maps', 'zagreb-v1.pmtiles', 'PMTILES-v3', { contentType: 'application/vnd.pmtiles' });
    put(OLD, 'vidikovac-maps', 'zagreb-v1.pmtiles.old', 'old');
    put(OLD, 'vidikovac-maps', 'city/v1/a.json', 'aaaa');
    put(OLD, 'vidikovac-maps', 'city/v1/b.json', 'bb');
    put(NEW, 'kajima-maps', 'city/v1/a.json', 'aaaa');
    put(NEW, 'kajima-maps', 'city/v1/b.json', 'bbbbbb');
    put(OLD, 'vidikovac-maps', 'transit/x.json', 'xxx');
    put(OLD, 'vidikovac-feed', 'archive/strike-2026-09/public/f.pb', 'ffff');
    put(OLD, 'vidikovac-feed', 'private/history/2026-12-12.jsonl.gz', 'day12');
    put(OLD, 'vidikovac-feed', 'private/history/2026-12-14.jsonl.gz', 'day14');
    put(OLD, 'vidikovac-feed', 'private/history/reports/r.json', 'r');
    put(NEW, 'kajima-recordings', 'private/history/2026-12-14.jsonl.gz', 'new14');
    const before = { old: tree(join(cfRoot, OLD)), new: tree(join(cfRoot, NEW)) };

    const maps = run([...accounts(), '--dry-run', '--prefix', 'zagreb-v1.pmtiles', '--prefix', 'city/v1/', '--prefix', 'transit/', '--prefix', 'archive/strike-2026-09/public/']);
    expect(maps.status, maps.stderr).toBe(0);
    const history = run([...accounts(), '--dry-run', '--prefix', 'private/history/', '--before', '2026-12-14']);
    expect(history.status, history.stderr).toBe(0);
    const byPrefix = Object.fromEntries([...maps.json, ...history.json].map((j) => [j.prefix, j]));
    expect(Object.keys(byPrefix).sort()).toEqual(Object.keys(PREFIXES).sort());
    expect(byPrefix['zagreb-v1.pmtiles']).toMatchObject({ dryRun: true, from: { account: OLD, bucket: 'vidikovac-maps' }, to: { account: NEW, bucket: 'kajima-maps' },
      source: { objects: 1, bytes: 10 }, excluded: 1, toCopy: { objects: 1, bytes: 10 }, present: { objects: 0, bytes: 0 } });
    expect(byPrefix['city/v1/']).toMatchObject({ source: { objects: 2, bytes: 6 }, present: { objects: 1, bytes: 4 }, toCopy: { objects: 1, bytes: 2 }, copied: { objects: 0 }, same: { objects: 0 }, failed: [] });
    expect(byPrefix['transit/']).toMatchObject({ source: { objects: 1, bytes: 3 }, toCopy: { objects: 1, bytes: 3 } });
    expect(byPrefix['archive/strike-2026-09/public/']).toMatchObject({ to: { bucket: 'kajima-recordings' }, source: { objects: 1, bytes: 4 }, toCopy: { objects: 1, bytes: 4 } });
    expect(byPrefix['private/history/']).toMatchObject({ before: '2026-12-14', source: { objects: 1, bytes: 5 }, excluded: 2, toCopy: { objects: 1, bytes: 5 } });
    expect(maps.stdout).toContain('would be copied');

    expect(calls().length).toBeGreaterThan(0);
    expect(calls().every((c) => c.argv[2] === 'list')).toBe(true);
    expect({ old: tree(join(cfRoot, OLD)), new: tree(join(cfRoot, NEW)) }).toEqual(before);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('keeps destination objects with other bytes unless --overwrite: the new side may have written them', () => {
    put(OLD, 'vidikovac-maps', 'city/v1/manifest.json', 'old catalogue');
    put(NEW, 'kajima-maps', 'city/v1/manifest.json', 'new catalogue written by CatalogueDO');
    put(OLD, 'vidikovac-maps', 'city/v1/same.json', 'AAAA');
    put(NEW, 'kajima-maps', 'city/v1/same.json', 'BBBB');
    put(OLD, 'vidikovac-maps', 'city/v1/chunks/c.json', 'chunk');
    const kept = run([...accounts(), '--prefix', 'city/v1/']);
    expect(kept.status).toBe(1);
    expect(kept.json[0]).toMatchObject({ overwrite: false, copied: { objects: 1 }, failed: [], otherSize: { objects: 1 },
      differs: ['city/v1/same.json'], held: ['city/v1/manifest.json'] });  // a differing payload holds the manifest back
    expect(object(NEW, 'kajima-maps', 'city/v1/manifest.json').toString()).toBe('new catalogue written by CatalogueDO');
    expect(object(NEW, 'kajima-maps', 'city/v1/same.json').toString()).toBe('BBBB');
    expect(calls().filter((c) => c.argv[2] === 'put').map((c) => c.argv[3])).toEqual(['city/v1/chunks/c.json']);
    const dry = run([...accounts(), '--dry-run', '--prefix', 'city/v1/']);
    expect(dry.stdout).toContain('only --overwrite replaces them');
    // With every payload in place, the new side's own catalogue manifest is reported and kept.
    put(NEW, 'kajima-maps', 'city/v1/same.json', 'AAAA');
    const again = run([...accounts(), '--prefix', 'city/v1/']);
    expect(again.status).toBe(1);
    expect(again.json[0]).toMatchObject({ differs: ['city/v1/manifest.json'], held: [] });
    expect(object(NEW, 'kajima-maps', 'city/v1/manifest.json').toString()).toBe('new catalogue written by CatalogueDO');
  });

  it('copies missing objects, skips equal ones, with --overwrite re-copies other bytes, reads back', () => {
    put(OLD, 'vidikovac-maps', 'transit/missing.json', 'missing!', { contentType: 'application/json' });
    put(OLD, 'vidikovac-maps', 'transit/equal.json', 'equal');
    put(NEW, 'kajima-maps', 'transit/equal.json', 'equal');
    put(OLD, 'vidikovac-maps', 'transit/same-size.bin', 'AAAA');
    put(NEW, 'kajima-maps', 'transit/same-size.bin', 'BBBB');
    put(OLD, 'vidikovac-maps', 'transit/longer.bin', 'long bytes');
    put(NEW, 'kajima-maps', 'transit/longer.bin', 'short');
    put(NEW, 'kajima-maps', 'transit/only-new.json', 'kept');

    const result = run([...accounts(), '--prefix', 'transit/', '--jobs', '2', '--overwrite']);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.json[0]).toMatchObject({ dryRun: false, overwrite: true, source: { objects: 4 }, present: { objects: 2 }, toCopy: { objects: 2 },
      same: { objects: 1, bytes: 5 }, copied: { objects: 3 }, differs: [], failed: [] });
    expect(object(NEW, 'kajima-maps', 'transit/missing.json').toString()).toBe('missing!');
    expect(object(NEW, 'kajima-maps', 'transit/same-size.bin').toString()).toBe('AAAA');
    expect(object(NEW, 'kajima-maps', 'transit/longer.bin').toString()).toBe('long bytes');
    expect(object(NEW, 'kajima-maps', 'transit/only-new.json').toString()).toBe('kept');

    const puts = calls().filter((c) => c.argv[2] === 'put').map((c) => c.argv[3]).sort();
    expect(puts).toEqual(['transit/longer.bin', 'transit/missing.json', 'transit/same-size.bin']);
    const missingPut = calls().find((c) => c.argv[2] === 'put' && c.argv[3] === 'transit/missing.json')!;
    expect(missingPut.argv[missingPut.argv.indexOf('--content-type') + 1]).toBe('application/json');
    // Every copied object is read back from the new account.
    for (const key of puts) expect(calls().filter((c) => c.account === NEW && c.argv[2] === 'get' && c.argv[3] === key).length).toBeGreaterThan(0);
    expect(verbs(OLD)).toEqual(['get', 'list']);
    expect(verbs(NEW)).toEqual(['get', 'list', 'put']);
    expect(calls().every((c) => c.account === OLD || c.account === NEW)).toBe(true);
    expect(readdirSync(tmp)).toEqual([]);

    // A second run finds everything equal and puts nothing.
    rmSync(join(cfRoot, 'calls.ndjson'));
    const again = run([...accounts(), '--prefix', 'transit/']);
    expect(again.status).toBe(0);
    expect(again.json[0]).toMatchObject({ same: { objects: 4 }, copied: { objects: 0 } });
    expect(calls().some((c) => c.argv[2] === 'put')).toBe(false);
  });

  it('private/history/ copies only the legacy days before --before', () => {
    for (const day of ['2026-12-10', '2026-12-13', '2026-12-14', '2026-12-15'])
      put(OLD, 'vidikovac-feed', `private/history/${day}.jsonl.gz`, `export ${day}`, { contentType: 'application/x-ndjson', custom_metadata: { sha256: 'x' } });
    put(OLD, 'vidikovac-feed', 'private/history/reports/2026-12-01.json', '{}');
    put(OLD, 'vidikovac-feed', 'private/history/2026-12-11.jsonl', 'not gz');
    put(NEW, 'kajima-recordings', 'private/history/2026-12-14.jsonl.gz', 'the new HistoryDO export');

    const result = run([...accounts(), '--prefix', 'private/history/', '--before', '2026-12-14']);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.json[0]).toMatchObject({ from: { bucket: 'vidikovac-feed' }, to: { bucket: 'kajima-recordings' }, before: '2026-12-14',
      source: { objects: 2 }, excluded: 4, copied: { objects: 2 }, failed: [] });
    expect(object(NEW, 'kajima-recordings', 'private/history/2026-12-10.jsonl.gz').toString()).toBe('export 2026-12-10');
    expect(object(NEW, 'kajima-recordings', 'private/history/2026-12-13.jsonl.gz').toString()).toBe('export 2026-12-13');
    expect(object(NEW, 'kajima-recordings', 'private/history/2026-12-14.jsonl.gz').toString()).toBe('the new HistoryDO export');
    expect(has(NEW, 'kajima-recordings', 'private/history/2026-12-15.jsonl.gz')).toBe(false);
    expect(has(NEW, 'kajima-recordings', 'private/history/reports/2026-12-01.json')).toBe(false);
    expect(has(NEW, 'kajima-recordings', 'private/history/2026-12-11.jsonl')).toBe(false);
    expect(calls().filter((c) => c.argv[2] !== 'list').every((c) => /^private\/history\/2026-12-1[03]\.jsonl\.gz$/.test(c.argv[3]))).toBe(true);
    expect(verbs(OLD)).toEqual(['get', 'list']);
  });

  it('zagreb-v1.pmtiles copies only the exact key, with its content-type', () => {
    put(OLD, 'vidikovac-maps', 'zagreb-v1.pmtiles', 'PMTiles\x03 archive', { contentType: 'application/vnd.pmtiles' });
    put(OLD, 'vidikovac-maps', 'zagreb-v1.pmtiles.bak', 'backup');
    put(OLD, 'vidikovac-maps', 'zagreb-v1.pmtiles-old/x', 'other');
    put(OLD, 'vidikovac-maps', 'zagreb-v2.pmtiles', 'v2');

    const result = run([...accounts(), '--prefix', 'zagreb-v1.pmtiles']);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.json[0]).toMatchObject({ source: { objects: 1 }, excluded: 2, copied: { objects: 1 } });
    expect(object(NEW, 'kajima-maps', 'zagreb-v1.pmtiles').toString()).toBe('PMTiles\x03 archive');
    expect(readdirSync(join(cfRoot, NEW, 'kajima-maps'))).toEqual(['zagreb-v1.pmtiles']);
    const meta = JSON.parse(readFileSync(join(cfRoot, NEW, '.meta', 'kajima-maps', 'zagreb-v1.pmtiles.json'), 'utf8'));
    expect(meta.contentType).toBe('application/vnd.pmtiles');
    expect(verbs(OLD)).toEqual(['get', 'list']);
  });

  it('a bad read-back and an object over the put limit fail with exit 1, the rest still copies', () => {
    put(OLD, 'vidikovac-feed', 'archive/strike-2026-09/public/a.pb', 'aaa');
    put(OLD, 'vidikovac-feed', 'archive/strike-2026-09/public/b.pb', 'bbb');
    put(OLD, 'vidikovac-feed', 'archive/strike-2026-09/public/huge.pb', 'pretends to be big', { size: 400_000_000 });
    const result = run([...accounts(), '--prefix', 'archive/strike-2026-09/public/'], { FAKE_CF_CORRUPT_PUT: 'archive/strike-2026-09/public/a.pb' });
    expect(result.status).toBe(1);
    const json = result.json[0];
    expect(json.copied).toEqual({ objects: 1, bytes: 3 });
    expect(json.overLimit).toEqual(['archive/strike-2026-09/public/huge.pb']);
    // Other bytes read back after our put: another write landed (or the upload broke). Never counted as copied.
    expect(json.conflicts).toEqual([{ key: 'archive/strike-2026-09/public/a.pb', reason: expect.stringMatching(/read-back/) }]);
    expect(json.failed.map((f: { key: string }) => f.key)).toEqual(['archive/strike-2026-09/public/huge.pb']);
    expect(json.failed.find((f: { key: string }) => f.key.endsWith('huge.pb')).reason).toMatch(/put limit/);
    expect(calls().some((c) => c.argv[3]?.endsWith('huge.pb'))).toBe(false);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('without --overwrite a put is create-only: a key written since the listing is a conflict, never overwritten', () => {
    put(OLD, 'vidikovac-maps', 'city/v1/chunks/race.json', 'old bytes');
    put(OLD, 'vidikovac-maps', 'city/v1/chunks/calm.json', 'calm');
    const result = run([...accounts(), '--prefix', 'city/v1/'], { FAKE_CF_APPEAR: 'city/v1/chunks/race.json' });
    expect(result.status).toBe(1);
    expect(result.json[0]).toMatchObject({ copied: { objects: 1 }, failed: [], differs: [] });
    expect(result.json[0].conflicts).toEqual([{ key: 'city/v1/chunks/race.json', reason: expect.stringMatching(/appeared/) }]);
    expect(object(NEW, 'kajima-maps', 'city/v1/chunks/race.json').toString()).toBe('written by another writer');
    expect(calls().filter((c) => c.argv[2] === 'put').map((c) => c.argv[3])).toEqual(['city/v1/chunks/calm.json']);
    // With --overwrite there is no create-only check: replacing is what was asked for.
    rmSync(join(cfRoot, 'calls.ndjson'));
    const forced = run([...accounts(), '--prefix', 'city/v1/', '--overwrite']);
    expect(forced.status).toBe(0);
    expect(object(NEW, 'kajima-maps', 'city/v1/chunks/race.json').toString()).toBe('old bytes');
  });

  it('publishes a manifest only after every payload it names is copied and verified', () => {
    const base = 'archive/strike-2026-09/public/v2/';
    for (const name of ['series/a.json', 'motion/b.bin', 'motion/c.bin']) put(OLD, 'vidikovac-feed', base + name, `payload ${name}`);
    put(OLD, 'vidikovac-feed', base + 'manifest.json', '{"version":2}', { contentType: 'application/json' });
    const clean = run([...accounts(), '--prefix', 'archive/strike-2026-09/public/']);
    expect(clean.status, clean.stdout).toBe(0);
    const order = calls().filter((c) => c.account === NEW && (c.argv[2] === 'put' || c.argv[2] === 'get')).map((c) => `${c.argv[2]} ${c.argv[3]}`);
    const manifestPut = order.indexOf(`put ${base}manifest.json`);
    expect(manifestPut).toBe(order.length - 2);  // then only its own read-back
    expect(order.slice(0, manifestPut).filter((o) => o.startsWith('get ')).length).toBe(3);  // every payload read back first

    // One payload fails: the manifest is held back, the destination never names a missing payload.
    rmSync(join(cfRoot, NEW), { recursive: true, force: true });
    rmSync(join(cfRoot, 'calls.ndjson'));
    const broken = run([...accounts(), '--prefix', 'archive/strike-2026-09/public/'], { FAKE_CF_GET_MISSING: base + 'motion/b.bin' });
    expect(broken.status).toBe(1);
    expect(broken.json[0].held).toEqual([base + 'manifest.json']);
    expect(has(NEW, 'kajima-recordings', base + 'manifest.json')).toBe(false);
    expect(has(NEW, 'kajima-recordings', base + 'motion/c.bin')).toBe(true);
  });

  it('orders transit/ and city/v1/ the same way: chunks, then release manifests, then the registry and catalogue', () => {
    put(OLD, 'vidikovac-maps', 'transit/releases/retained.json', '{"schema":1}');
    put(OLD, 'vidikovac-maps', 'transit/releases/manifests/r1.json', '{"r":1}');
    put(OLD, 'vidikovac-maps', 'transit/releases/artefacts/r1/zet-trips.json', '{}');
    expect(run([...accounts(), '--prefix', 'transit/']).status).toBe(0);
    const puts = calls().filter((c) => c.argv[2] === 'put').map((c) => c.argv[3]);
    expect(puts).toEqual(['transit/releases/artefacts/r1/zet-trips.json', 'transit/releases/manifests/r1.json', 'transit/releases/retained.json']);
  });

  it('holds transit release manifests when a city chunk fails even with transit listed first', () => {
    const chunk = 'city/v1/chunks/example.json';
    const release = 'transit/releases/manifests/accepted.json';
    put(OLD, 'vidikovac-maps', chunk, '{}');
    put(OLD, 'vidikovac-maps', release, '{"r":1}');
    put(OLD, 'vidikovac-maps', 'transit/releases/artefacts/accepted/core.json', '{}');
    const result = run([...accounts(), '--prefix', 'transit/', '--prefix', 'city/v1/'], { FAKE_CF_GET_MISSING: chunk });
    expect(result.status).toBe(1);
    expect(result.json.find((r) => r.prefix === 'transit/').held).toEqual([release]);
    expect(has(NEW, 'kajima-maps', release)).toBe(false);
  });

  it('omits mutable runner/catalogue keys in coexistence and refuses overwrite', () => {
    const live = ['transit/maintenance/status.json', 'transit/releases/retained.json', 'city/v1/manifest.json'];
    for (const key of live) put(OLD, 'vidikovac-maps', key, '{"source":"old"}');
    put(OLD, 'vidikovac-maps', 'city/v1/chunks/one.json', '{}');
    const flags = [...accounts(), '--coexistence', '--prefix', 'city/v1/', '--prefix', 'transit/'];
    const result = run(flags);
    expect(result.status, result.stderr).toBe(0);
    expect(result.json.flatMap((r) => r.omittedMutable).sort()).toEqual([...live].sort());
    expect(live.every((key) => !has(NEW, 'kajima-maps', key))).toBe(true);
    expect(result.json[0].verified).toEqual([{ key: 'city/v1/chunks/one.json', bytes: 2, sha256: createHash('sha256').update('{}').digest('hex') }]);
    expect(run([...flags, '--overwrite']).status).toBe(2);
  });

  it('seeds a bootstrap catalogue only when its exact content-addressed dependencies were verified', () => {
    const data = '{"test":1}';
    const hash = createHash('sha256').update(data).digest('hex');
    const chunk = `city/v1/chunks/${hash}.json`;
    const root = 'city/v1/manifest.json';
    put(OLD, 'vidikovac-maps', root, JSON.stringify({ schema: 1, sources: [{ chunks: [{ hash, bytes: data.length }] }] }));
    const flags = [...accounts(), '--coexistence', '--seed-catalogue', '--prefix', 'city/v1/'];
    const incomplete = run(flags);
    expect(incomplete.status).toBe(1);
    expect(incomplete.json[0].failed[0].reason).toContain('unverified catalogue chunk');
    expect(has(NEW, 'kajima-maps', root)).toBe(false);
    put(OLD, 'vidikovac-maps', chunk, data);
    expect(run(flags).status).toBe(0);
    expect(has(NEW, 'kajima-maps', root)).toBe(true);
  });

  it('copies the original synthetic release-0 manifest only under its content-derived key', () => {
    const data = '{"hello":"world"}';
    const hash = createHash('sha256').update(data).digest('hex');
    const body = JSON.stringify({ schema: 1, kind: 'legacy-catalogue-zet', zet: { id: 'zet-schedule', chunks: [{ hash, bytes: data.length, part: '00' }] } });
    const manifestHash = createHash('sha256').update(body).digest('hex');
    const key = `transit/releases/manifests/legacy-${manifestHash.slice(0, 16)}.json`;
    const bogus = `transit/releases/manifests/legacy-${'0'.repeat(16)}.json`;
    put(OLD, 'vidikovac-maps', `city/v1/chunks/${hash}.json`, data);
    put(OLD, 'vidikovac-maps', key, body);
    put(OLD, 'vidikovac-maps', bogus, body);
    const args = [...accounts(), '--coexistence', '--prefix', 'transit/', '--prefix', 'city/v1/'];
    const result = run(args);
    expect(result.status).toBe(1);
    expect(result.json.find((r) => r.prefix === 'transit/').failed).toMatchObject([{ key: bogus }]);
    expect(object(NEW, 'kajima-maps', key).toString()).toBe(body);
    expect(has(NEW, 'kajima-maps', bogus)).toBe(false);
  });

  it('a key gone between list and get is a failure with the 10007 reason, not a crash', () => {
    put(OLD, 'vidikovac-maps', 'transit/gone.json', 'gone');
    put(OLD, 'vidikovac-maps', 'transit/kept.json', 'kept');
    const result = run([...accounts(), '--prefix', 'transit/'], { FAKE_CF_GET_MISSING: 'transit/gone.json' });
    expect(result.status).toBe(1);
    expect(result.json[0].copied).toEqual({ objects: 1, bytes: 4 });
    expect(result.json[0].failed).toEqual([{ key: 'transit/gone.json', reason: expect.stringMatching(/no such key/) }]);
    expect(has(NEW, 'kajima-maps', 'transit/gone.json')).toBe(false);
    expect(readdirSync(tmp)).toEqual([]);
  });
});


describe('migrate-r2 and a token that expires mid-copy (F8)', () => {
  const NEW_TOKEN_2 = 'new-account-token-REFRESHED-0123456789';
  const keys = ['transit/a.json', 'transit/b.json', 'transit/c.json', 'transit/d.json', 'transit/e.json', 'transit/f.json'];

  it('stops at the first refused call with exit 3 and the rerun advice; a rerun with a fresh token skips what landed', () => {
    for (const key of keys) put(OLD, 'vidikovac-maps', key, `bytes of ${key}`);
    // Token calls with --jobs 1: the destination listing, then per missing object exists-list, put, read-back.
    // The token works for the listing and two objects, then expires.
    const result = run([...accounts(), '--prefix', 'transit/', '--jobs', '1'], { FAKE_CF_EXPIRE_AFTER: '7' });
    expect(result.status, result.stdout + result.stderr).toBe(3);
    expect(result.stderr).toContain('token expired');
    expect(result.stderr).toContain('/data/projects/kajima/rework-private/tools/with-new-account');
    expect(result.stderr).toContain('--new-env "$CF_NEW_ENV_FILE"');
    expect(result.stderr).toContain('completed keys are skipped on rerun');
    expect(result.stdout + result.stderr).not.toContain(NEW_TOKEN);
    expect(result.json).toEqual([]);  // no prefix report claims a finished copy
    const landed = keys.filter((key) => has(NEW, 'kajima-maps', key));
    expect(landed).toEqual(['transit/a.json', 'transit/b.json']);
    // Nothing starts after the refused call: it is the last call of the run.
    const log = calls();
    const refused = log.filter((c) => c.token === NEW_TOKEN).length;
    expect(refused).toBe(8);
    expect(log.at(-1)!.token).toBe(NEW_TOKEN);
    expect(readdirSync(tmp)).toEqual([]);

    // with-new-account again: a fresh token. Completed keys are verified by hash and not put again.
    writeFileSync(newEnv, `CF_NEW_ACCOUNT_ID=${NEW}\nCF_NEW_API_TOKEN=${NEW_TOKEN_2}\n`, { mode: 0o600 });
    rmSync(join(cfRoot, 'calls.ndjson'));
    const again = run([...accounts(), '--prefix', 'transit/', '--jobs', '1'], { FAKE_CF_TOKENS: JSON.stringify({ [NEW_TOKEN_2]: NEW }) });
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.json[0]).toMatchObject({ same: { objects: 2 }, copied: { objects: 4 }, failed: [] });
    expect(calls().filter((c) => c.argv[2] === 'put').map((c) => c.argv[3]).sort()).toEqual(keys.slice(2));
    for (const key of keys) expect(object(NEW, 'kajima-maps', key).toString()).toBe(`bytes of ${key}`);
  });

  it('with parallel jobs, no new object starts after the refusal and the calls in flight finish first', () => {
    for (const key of keys) put(OLD, 'vidikovac-maps', key, `bytes of ${key}`);
    const result = run([...accounts(), '--prefix', 'transit/', '--jobs', '3'], { FAKE_CF_EXPIRE_AFTER: '4' });
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('token expired');
    expect(keys.filter((key) => has(NEW, 'kajima-maps', key)).length).toBeLessThan(keys.length);
    expect(readdirSync(tmp)).toEqual([]);  // the temp dir is removed only after every call in flight ended
  });

  it('a refused source credential stops the run too, pointing at the old login', () => {
    put(OLD, 'vidikovac-maps', 'transit/a.json', 'aaaa');
    const oldEnv = join(work, 'old-account.env');
    writeFileSync(oldEnv, `CF_OLD_ACCOUNT_ID=${OLD}\nCF_OLD_API_TOKEN=${OLD_TOKEN}\n`, { mode: 0o600 });
    const result = run([...accounts(), '--old-env', oldEnv, '--prefix', 'transit/'], { FAKE_CF_EXPIRE_AFTER: '0' });
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('the old account refused');
    expect(result.stderr).toContain('cf auth whoami');
    expect(calls().some((c) => c.argv[2] === 'put')).toBe(false);
  });

  it('defaults --new-env to $CF_NEW_ENV_FILE, and points at with-new-account when the file has no token', () => {
    expect(parseArgs(['--from-account', OLD, '--to-account', NEW, '--prefix', 'transit/'], { CF_NEW_ENV_FILE: newEnv }).newEnv).toBe(newEnv);
    expect(parseArgs(['--from-account', OLD, '--to-account', NEW, '--prefix', 'transit/'], {}).newEnv).toBe('/data/projects/kajima/rework-private/new-account.env');
    writeFileSync(newEnv, `# ids only\nCF_NEW_ACCOUNT_ID=${NEW}\n`, { mode: 0o600 });
    const result = run([...accounts(), '--prefix', 'transit/']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('new-account.env holds ids only');
    expect(result.stderr).toContain('with-new-account');
    expect(calls()).toEqual([]);
  });

  it('every call runs the native cf, never cfa (which would drop the token)', () => {
    put(OLD, 'vidikovac-maps', 'transit/a.json', 'aaaa');
    expect(run([...accounts(), '--prefix', 'transit/'], { KAJIMA_CF_BIN: 'cfa' }).status).toBe(0);
    expect(calls().every((c) => c.via === 'cf')).toBe(true);
  });
});

describe('migrate-r2 credentials (review finding 6)', () => {
  it('writes only with the new account token from new-account.env, and the source never sees it', () => {
    process.env.FAKE_CF_ROOT = cfRoot;
    put(OLD, 'vidikovac-maps', 'transit/a.json', 'aaaa');
    const result = run([...accounts(), '--prefix', 'transit/']);
    expect(result.status, result.stderr).toBe(0);
    for (const c of calls()) {
      if (c.account === NEW) expect(c.token).toBe(NEW_TOKEN);
      else expect(c.token).toBeNull();  // cf's own login for the old account, never the caller's token
    }
    expect(calls().filter((c) => c.argv[2] === 'put').every((c) => c.token === NEW_TOKEN && c.account === NEW)).toBe(true);
    expect(result.stdout + result.stderr).not.toContain(NEW_TOKEN);
    // With an old-account token, the source reads with it, and still never writes.
    rmSync(join(cfRoot, 'calls.ndjson'));
    const oldEnv = join(work, 'old-account.env');
    writeFileSync(oldEnv, `CF_OLD_ACCOUNT_ID=${OLD}\nCF_OLD_API_TOKEN=${OLD_TOKEN}\n`, { mode: 0o600 });
    put(OLD, 'vidikovac-maps', 'transit/b.json', 'bbbb');
    expect(run([...accounts(), '--old-env', oldEnv, '--prefix', 'transit/']).status).toBe(0);
    expect(calls().filter((c) => c.account === OLD).every((c) => c.token === OLD_TOKEN && c.argv[2] !== 'put')).toBe(true);
  });

  it('refuses a destination that is not the account of new-account.env, or a missing or loose env file', () => {
    const other = 'c'.repeat(32);
    const wrong = run(['--from-account', OLD, '--to-account', other, '--new-env', newEnv, '--prefix', 'transit/']);
    expect(wrong.status).toBe(2);
    expect(wrong.stderr).toContain('new-account.env');
    expect(run(['--from-account', NEW, '--to-account', NEW, '--new-env', newEnv, '--prefix', 'transit/']).status).toBe(2);
    expect(run(['--from-account', OLD, '--to-account', NEW, '--new-env', join(work, 'missing.env'), '--prefix', 'transit/']).status).toBe(2);
    chmodSync(newEnv, 0o640);
    expect(run([...accounts(), '--prefix', 'transit/']).stderr).toContain('0600');
    chmodSync(newEnv, 0o600);
    writeFileSync(newEnv, `CF_NEW_ACCOUNT_ID=${NEW}\n`, { mode: 0o600 });
    expect(run([...accounts(), '--prefix', 'transit/']).status).toBe(2);
    expect(calls()).toEqual([]);
  });

  it('never issues a put with the source credential, whatever the caller asks', async () => {
    const cf = createCf({ accounts: { from: OLD, to: NEW }, credentials: { to: NEW_TOKEN, from: OLD_TOKEN }, dryRun: false, bin: join(bin, 'cf') });
    await expect(cf('from', 'put', { bucket: 'vidikovac-maps', key: 'k', file: newEnv })).rejects.toThrow(/policy/);
    const tokenless = createCf({ accounts: { from: OLD, to: NEW }, credentials: { to: null, from: null }, dryRun: false, bin: join(bin, 'cf') });
    await expect(tokenless('to', 'put', { bucket: 'kajima-maps', key: 'k', file: newEnv })).rejects.toThrow(/policy/);
  });
});
