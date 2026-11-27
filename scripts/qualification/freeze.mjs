#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { readReplayRelease } from './release.mjs';

export const ROOT = resolve(import.meta.dirname, '../..');
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const manifestFor = (corpus, day) => {
  const path = join(corpus, day, 'manifest.json');
  return existsSync(path) ? json(path) : null;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Where a protocol warm-up day's input lives (built by warmup-corpus.mjs). */
export const warmupManifestPath = (corpus, day) => join(corpus, 'warmup', day, 'manifest.json');
export function nextDate(date) { return new Date(Date.parse(date + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10); }
export function coversWeekAndWeekend(days) {
  const weekend = day => [0, 6].includes(new Date(day + 'T12:00:00Z').getUTCDay());
  return days.some(weekend) && days.some(day => !weekend(day));
}
/** Advance one calendar day per disqualified completed day. Partial days stay
 * pending; they never shift the clock before their full exposure is known. */
export function dateSchedule(corpus, start = '2026-11-28', count = 7) {
  const calibration = [], holdout = [], disqualified = [];
  let day = start;
  for (let guard = 0; calibration.length + holdout.length < count * 2; guard++, day = nextDate(day)) {
    if (guard > 366) throw new Error('qualification-schedule-exhausted');
    const manifest = manifestFor(corpus, day);
    if (manifest?.complete && !manifest.qualified) { disqualified.push(day); continue; }
    (calibration.length < count ? calibration : holdout).push(day);
  }
  return { calibration, holdout, disqualified };
}
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.name === '__pycache__' ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
}
export async function evaluatorFiles(root = ROOT) {
  const bundle = await build({ absWorkingDir: root, entryPoints: ['scripts/qualification/evaluate.ts'], packages: 'external', bundle: true, platform: 'node', format: 'esm', write: false, metafile: true, logLevel: 'silent' });
  return [...new Set([
    ...walk(join(root, 'scripts/qualification')), ...walk(join(root, 'test/qualification')),
    ...Object.keys(bundle.metafile.inputs).map(p => resolve(root, p)),
    join(root, 'docs/recovery-qualification-cohort.json'), join(root, 'docs/statistics-recovery-2026-11.md'),
    join(root, 'package.json'), join(root, 'package-lock.json'),
  ])].map(p => relative(root, p)).sort();
}
export async function createFreeze({ root = ROOT, corpus, output, release, selectedCandidate = null, now = new Date().toISOString() }) {
  const files = await evaluatorFiles(root), protocol = json(join(root, 'scripts/qualification/protocol.json'));
  const cohortPath = 'docs/recovery-qualification-cohort.json';
  const schedule = dateSchedule(corpus, protocol.calibrationStart, protocol.daysPerPhase);
  const calibrationManifests = {};
  for (const day of schedule.calibration) {
    const path = join(corpus, day, 'manifest.json');
    if (!existsSync(path)) continue;
    const m = json(path);
    if (m.serviceDate === day && m.complete === true && m.qualified === true) calibrationManifests[day] = sha256(readFileSync(path));
  }
  if (selectedCandidate !== null && !protocol.candidates.some(c => c.id === selectedCandidate && c.available && !c.reportedOnly)) throw new Error('selected-candidate-not-available');
  const warmupDates = protocol.warmup?.dates ?? [];
  const warmupManifests = {};
  for (const day of warmupDates) {
    const path = warmupManifestPath(corpus, day);
    if (existsSync(path)) warmupManifests[day] = sha256(readFileSync(path));
  }
  const ready = Object.keys(calibrationManifests).length === protocol.daysPerPhase && selectedCandidate !== null;
  if (selectedCandidate !== null && !ready) throw new Error('selection-requires-complete-calibration');
  if (ready && Object.keys(warmupManifests).length !== warmupDates.length) throw new Error('freeze-requires-warmup-corpus');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  // A final freeze must be reproducible from one reviewed commit.
  if (ready) {
    if (!coversWeekAndWeekend(schedule.calibration)) throw new Error('calibration-needs-weekdays-and-weekend');
    const tracked = new Set(git('ls-files', '-z', '--', ...files).split('\0'));
    if (files.some(f => !tracked.has(f)) || git('diff', '--name-only', 'HEAD', '--', ...files).trim()) throw new Error('freeze-requires-committed-evaluator');
    for (let day = nextDate(schedule.calibration.at(-1)); day <= schedule.holdout.at(-1); day = nextDate(day)) {
      if (manifestFor(corpus, day)?.complete) throw new Error('freeze-must-precede-completed-holdout-seal');
    }
  }
  const replayRelease = release ? readReplayRelease(release).pin : null;
  const value = { schema: 1, replayRelease, createdAt: now, status: ready ? 'frozen' : 'provisional-awaiting-calibration-and-selection',
    gitCommit: git('rev-parse', 'HEAD').trim(),
    files: Object.fromEntries(files.map(f => [f, sha256(readFileSync(join(root, f)))])),
    cohortSha256: sha256(readFileSync(join(root, cohortPath))), candidateConfig: protocol.candidates,
    thresholds: protocol, selectedCandidate, calibrationDates: schedule.calibration, holdoutDates: schedule.holdout,
    disqualifiedDates: schedule.disqualified, calibrationManifests,
    // D8: replayed by every comparator before calibration, never scored.
    warmupDates, warmupManifests, lifecycle: protocol.lifecycle ?? null, decisions: protocol.decisions ?? null,
    schedulePolicy: 'start 2026-11-28; freeze before the first completed holdout seal; replace only completed disqualified holdout days in chronological order; never score a partial day',
    analysis: { primary: 'physical XY metres against nearest subsequent raw GPS within +/-5 seconds; identical truth for all candidates',
      bootstrap: 'paired hierarchical service-day then vehicle-block resampling; 95% percentile interval excludes zero, plus point improvement >=10%',
      routes: 'adequately sampled at 100 paired moving-tram 30-second forecasts',
      learning: 'causal per-frame only; every learning comparator carries its tables across days from the first warm-up receipt (as-of snapshot at each day boundary, later lessons applied at their receipt); D2R historical cells use only prior complete Zagreb civil days; recent uses causal receipts',
      reported: 'defaults-only planner (owner/timetable defaults, no learning) reported beside the fixed baselines; never a baseline, never selectable',
      arrival: 'earliest shadow and earliest live-fresh issuance per occurrence/source/horizon; worst error within D2R passage bounds; gate uses live-fresh' } };
  if (existsSync(output)) {
    const old = json(output);
    if (old.status === 'frozen') throw new Error('freeze-already-final: retuning needs a new protocol and fresh holdout');
  }
  mkdirSync(dirname(output), { recursive: true });
  const temp = output + '.' + process.pid + '.partial';
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temp, output);
  return value;
}
export async function verifyFreeze(path, { root = ROOT, phase, dates, corpus, release, now = Date.now() }) {
  if (!path || !existsSync(path)) throw new Error('freeze-missing');
  const frozen = json(path);
  if (!same(frozen.replayRelease, release ? readReplayRelease(release).pin : null)) throw new Error('freeze-replay-release-mismatch');
  const protocol = json(join(root, 'scripts/qualification/protocol.json'));
  if (frozen.schema !== 1 || !same(frozen.thresholds, protocol) || !same(frozen.candidateConfig, protocol.candidates)) throw new Error('freeze-protocol-mismatch');
  const files = await evaluatorFiles(root);
  if (JSON.stringify(files) !== JSON.stringify(Object.keys(frozen.files).sort())) throw new Error('freeze-file-set-mismatch');
  for (const file of files) if (sha256(readFileSync(join(root, file))) !== frozen.files[file]) throw new Error('freeze-hash-mismatch:' + file);
  if (sha256(readFileSync(join(root, 'docs/recovery-qualification-cohort.json'))) !== frozen.cohortSha256) throw new Error('freeze-cohort-mismatch');
  // Learner warm-up inputs are part of what is frozen once pinned.
  for (const [day, digest] of Object.entries(frozen.warmupManifests ?? {})) {
    const path = warmupManifestPath(corpus, day);
    if (!existsSync(path) || sha256(readFileSync(path)) !== digest) throw new Error('frozen-warmup-corpus-changed');
  }
  const schedule = dateSchedule(corpus, protocol.calibrationStart, protocol.daysPerPhase);
  if (phase === 'holdout') {
    if (frozen.status !== 'frozen' || !protocol.candidates.some(c => c.id === frozen.selectedCandidate && c.available && !c.reportedOnly)) throw new Error('freeze-not-final');
    if ((protocol.warmup?.dates ?? []).some(day => !frozen.warmupManifests?.[day])) throw new Error('freeze-missing-warmup-corpus');
    if (!same(schedule.calibration, frozen.calibrationDates)) throw new Error('frozen-calibration-dates-changed');
    for (const day of frozen.calibrationDates) {
      const file = join(corpus, day, 'manifest.json');
      if (!existsSync(file) || sha256(readFileSync(file)) !== frozen.calibrationManifests[day]) throw new Error('frozen-calibration-corpus-changed');
    }
    const opened = Date.parse(frozen.createdAt);
    if (!Number.isFinite(opened) || opened > now) throw new Error('invalid-freeze-clock');
    // Calibration and holdout service may overlap around midnight. The
    // cutoff is seal availability, not the first live observation.
    const firstHoldout = nextDate(frozen.calibrationDates.at(-1));
    const initial = [];
    for (let day = firstHoldout; initial.length < protocol.daysPerPhase; day = nextDate(day)) initial.push(day);
    if (!same(initial, frozen.holdoutDates)) throw new Error('frozen-holdout-dates-changed');
    for (let day = firstHoldout; day <= schedule.holdout.at(-1); day = nextDate(day)) {
      const m = manifestFor(corpus, day);
      if (m?.complete && !(Date.parse(m.sealedAt) > opened)) throw new Error('freeze-created-after-holdout-seal');
    }
  }
  const allowed = phase === 'holdout' ? schedule.holdout : schedule.calibration;
  if (dates.some(d => !allowed.includes(d))) throw new Error('phase-date-overlap-or-out-of-range');
  return frozen;
}

async function main() {
  const args = process.argv.slice(2), get = k => args[args.indexOf(k) + 1];
  if (!args.includes('--corpus') || !args.includes('--output') || !args.includes('--release')) throw new Error('usage: freeze.mjs --corpus DIR --output FILE --release DIR [--selected-candidate ID]');
  const frozen = await createFreeze({ corpus: resolve(get('--corpus')), output: resolve(get('--output')), release: resolve(get('--release')), selectedCandidate: args.includes('--selected-candidate') ? get('--selected-candidate') : null });
  console.log(JSON.stringify({ status: frozen.status, gitCommit: frozen.gitCommit, files: Object.keys(frozen.files).length, calibrationDates: frozen.calibrationDates, holdoutDates: frozen.holdoutDates }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
