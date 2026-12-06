#!/usr/bin/env node
// A fake `cf` (1.0.0-beta.28) for test/scripts/migrate-r2.test.ts and
// test/scripts/pull-recordings.test.ts. The tests copy it to <tmp>/bin/cf and
// put that directory first on PATH, so the scripts never reach Cloudflare.
//
// It serves the tree $FAKE_CF_ROOT/<CLOUDFLARE_ACCOUNT_ID>/<bucket>/<key> and
// logs every call as {account, argv} to $FAKE_CF_ROOT/calls.ndjson. Optional
// metadata sidecars live at $FAKE_CF_ROOT/<account>/.meta/<bucket>/<key>.json
// as {contentType, custom_metadata, size} (size overrides the listed size). Verbs: r2 objects list|get|put; anything
// else exits 3. $FAKE_CF_CORRUPT_PUT=<key> stores other bytes on a put of that
// key (to prove the read-back check); $FAKE_CF_GET_MISSING=<key> answers a get
// of that key with the missing-key error (a key gone between list and get);
// $FAKE_CF_APPEAR=<key> makes another writer's object appear at that key in the
// listed account when a list asks for exactly that key as its prefix (a write
// that races the copy).
// Credentials: a call with CLOUDFLARE_API_TOKEN logs it as `token`; $FAKE_CF_TOKENS
// ({token: account}) scopes each token to one account, as a Cloudflare API token
// scoped to one account is: any call with it on another account fails with 403.
// A call without a token stands for cf's own login (allowed on any account).
// $FAKE_CF_EXPIRE_AFTER=<n>: a token works for its first n calls, then every call
// with it is refused with 401, as the new account's 1 h OAuth access token is
// once it expires in the middle of a long copy.
// Calls through the fake cfa (fake-cfa.mjs) are logged with via: "cfa".
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

const root = process.env.FAKE_CF_ROOT;
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? null;
const token = process.env.CLOUDFLARE_API_TOKEN ?? null;
const argv = process.argv.slice(2);
if (!root) { process.stderr.write('fake cf: FAKE_CF_ROOT unset\n'); process.exit(4); }
const via = process.env.FAKE_CF_VIA ?? 'cf';
appendFileSync(join(root, 'calls.ndjson'), JSON.stringify({ account, token, argv, via }) + '\n');
if (!account) { process.stderr.write('fake cf: CLOUDFLARE_ACCOUNT_ID unset\n'); process.exit(4); }
const scopes = JSON.parse(process.env.FAKE_CF_TOKENS ?? '{}');
if (token !== null && scopes[token] !== account) {
  process.stderr.write(`✘ APIError: [10000] Authentication error (403 Forbidden): the token is not valid for account ${account}\n`);
  process.exit(1);
}
if (token !== null && process.env.FAKE_CF_EXPIRE_AFTER !== undefined) {
  const used = readFileSync(join(root, 'calls.ndjson'), 'utf8').split('\n').filter((line) => line && JSON.parse(line).token === token).length;
  if (used > Number(process.env.FAKE_CF_EXPIRE_AFTER)) {
    process.stderr.write(`✘ [10000] Authentication error\n  401 Unauthorized · HTTP /accounts/${account}/r2/buckets\n`);
    process.exit(1);
  }
}

const option = (name) => {
  const at = argv.indexOf(name);
  return at < 0 ? undefined : argv[at + 1];
};
const [group, sub, verb, maybeKey] = argv;
if (group !== 'r2' || sub !== 'objects' || !['list', 'get', 'put'].includes(verb)) {
  process.stderr.write(`fake cf: unsupported ${argv.slice(0, 3).join(' ')}\n`);
  process.exit(3);
}
const bucket = option('--bucket-name');
if (!bucket) { process.stderr.write('fake cf: --bucket-name required\n'); process.exit(4); }
const base = join(root, account, bucket);
const metaBase = join(root, account, '.meta', bucket);

function keys(dir, prefix = '') {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const key = prefix + name;
    if (statSync(path).isDirectory()) out.push(...keys(path, key + '/'));
    else out.push(key);
  }
  return out;
}

if (verb === 'list') {
  const prefix = option('--prefix') ?? '';
  if (process.env.FAKE_CF_APPEAR && process.env.FAKE_CF_APPEAR === prefix) {
    mkdirSync(dirname(join(base, prefix)), { recursive: true });
    writeFileSync(join(base, prefix), 'written by another writer');
  }
  const after = option('--start-after');
  const perPage = Number(option('--per-page') ?? 1000);
  const page = keys(base).filter((k) => k.startsWith(prefix) && (after === undefined || k > after)).sort().slice(0, perPage);
  const items = page.map((key) => {
    const bytes = readFileSync(join(base, key));
    const metaPath = join(metaBase, key + '.json');
    const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : {};
    return {
      key, size: meta.size ?? bytes.byteLength, etag: createHash('md5').update(bytes).digest('hex'),
      last_modified: statSync(join(base, key)).mtime.toISOString(),
      http_metadata: { contentType: meta.contentType ?? 'application/octet-stream' },
      custom_metadata: meta.custom_metadata ?? {}, storage_class: 'Standard',
    };
  });
  process.stdout.write(JSON.stringify(items, null, 2));
  process.exit(0);
}

const key = maybeKey;
if (!key || key.startsWith('--')) { process.stderr.write('fake cf: key required\n'); process.exit(4); }
if (verb === 'get') {
  const path = join(base, key);
  if (!existsSync(path) || process.env.FAKE_CF_GET_MISSING === key) {
    process.stderr.write(`✘ APIError: [10007] The specified key does not exist. (GET /accounts/${account}/r2/buckets/${bucket}/objects/${key}: 404 Not Found)\n`);
    process.exit(1);
  }
  process.stdout.write(readFileSync(path));
  process.exit(0);
}
// put
const file = option('--file');
if (!file) { process.stderr.write('fake cf: --file required\n'); process.exit(4); }
const path = join(base, key);
mkdirSync(dirname(path), { recursive: true });
if (process.env.FAKE_CF_CORRUPT_PUT === key) writeFileSync(path, Buffer.concat([readFileSync(file), Buffer.from('!')]));
else copyFileSync(file, path);
mkdirSync(dirname(join(metaBase, key)), { recursive: true });
writeFileSync(join(metaBase, key + '.json'), JSON.stringify({ contentType: option('--content-type') ?? 'application/octet-stream' }));
process.stdout.write(JSON.stringify({ key, size: statSync(path).size }) + '\n');
