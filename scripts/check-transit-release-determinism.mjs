#!/usr/bin/env node
// Proves scripts/build-transit-release.mjs is a function of its inputs: two
// builds of the same archive with the same stamps, in two separate clones of
// this repository's HEAD at two different paths, must leave byte-identical
// output -- every changed tracked artefact, every new file and the whole
// staged release directory (.cache/transit-releases/<releaseId>/).
//
//   node scripts/check-transit-release-determinism.mjs --zip <archive.zip> --built-at <ISO> --now <ISO> [--keep]
//
// The clones share this checkout's node_modules (a symlink) and nothing else;
// nothing is uploaded, committed or pushed. Prints one JSON report and exits 1
// when the two builds differ in any byte (or either build fails).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const STAGING_DIR = '.cache/transit-releases';
const USAGE = 'usage: node scripts/check-transit-release-determinism.mjs --zip <archive.zip> --built-at <ISO> --now <ISO> [--keep]';

function parse(argv) {
  const out = { zip: null, builtAt: null, now: null, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--keep') { out.keep = true; continue; }
    const key = { '--zip': 'zip', '--built-at': 'builtAt', '--now': 'now' }[flag];
    if (!key || !argv[i + 1]) throw new Error(USAGE);
    out[key] = argv[++i];
  }
  if (!out.zip || !out.builtAt || !out.now) throw new Error(USAGE);
  return { ...out, zip: resolve(process.cwd(), out.zip) };
}

function git(cwd, ...args) {
  const p = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (p.status !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr.trim()}`);
  return p.stdout;
}

function build(dir, args) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['scripts/build-transit-release.mjs', '--zip', args.zip, '--built-at', args.builtAt, '--now', args.now],
      { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    child.on('close', (code) => done({ code, log }));
  });
}

function walk(dir, base, out) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, base, out);
    else out.push(relative(base, path));
  }
  return out;
}

/** Every path the build changed or created, tracked or not, plus the staged release directory. */
function outputs(dir) {
  const changed = git(dir, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames')
    .split('\0').filter((e) => e.length > 3).map((e) => e.slice(3))
    .filter((p) => !p.startsWith('node_modules'));
  const files = new Set(changed.flatMap((p) => (p.endsWith('/') ? walk(join(dir, p), dir, []) : [p])));
  for (const p of walk(join(dir, STAGING_DIR), dir, [])) files.add(p);
  const digests = {};
  for (const p of [...files].sort()) digests[p] = existsSync(join(dir, p)) ? createHash('sha256').update(readFileSync(join(dir, p))).digest('hex') : null;
  return digests;
}

async function main() {
  const args = parse(process.argv.slice(2));
  const head = git(ROOT, 'rev-parse', 'HEAD').trim();
  const work = mkdtempSync(join(tmpdir(), 'transit-release-determinism-'));
  const dirs = [join(work, 'first'), join(work, 'second-at-another-path')];
  try {
    for (const dir of dirs) {
      git(work, 'clone', '--quiet', '--no-checkout', ROOT, dir);
      git(dir, 'checkout', '--quiet', '--detach', head);
      symlinkSync(realpathSync(join(ROOT, 'node_modules')), join(dir, 'node_modules'));
    }
    const started = Date.now();
    const runs = await Promise.all(dirs.map((dir) => build(dir, args)));
    const seconds = Math.round((Date.now() - started) / 1000);
    const failed = runs.map((r, i) => (r.code === 0 ? null : { build: i, code: r.code, log: r.log.slice(-2000) })).filter(Boolean);
    if (failed.length) {
      console.log(JSON.stringify({ pass: false, head, reason: 'build-failed', failed }, null, 1));
      return 1;
    }
    const [a, b] = dirs.map(outputs);
    const paths = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    const differences = paths.filter((p) => a[p] !== b[p]);
    const manifest = (dir) => JSON.parse(readFileSync(join(dir, 'app/public/data/transit-release.json'), 'utf8'));
    const report = {
      pass: differences.length === 0, head, zipSha256: createHash('sha256').update(readFileSync(args.zip)).digest('hex'),
      builtAt: args.builtAt, now: args.now, seconds, releaseIds: dirs.map((d) => manifest(d).releaseId),
      files: paths.length, staged: paths.filter((p) => p.startsWith(STAGING_DIR)).length, differences: differences.slice(0, 50),
      digest: createHash('sha256').update(JSON.stringify(a)).digest('hex'),
    };
    console.log(JSON.stringify(report, null, 1));
    return report.pass ? 0 : 1;
  } finally {
    if (!args.keep) rmSync(work, { recursive: true, force: true });
    else console.error(`kept ${work}`);
  }
}

main().then((code) => { process.exitCode = code; }, (error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
