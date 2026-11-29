#!/usr/bin/env node
// Offline only: verify phase/freeze BEFORE loading any raw holdout object.
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, coversWeekAndWeekend, dateSchedule, verifyFreeze } from './freeze.mjs';

async function requireQualifiedDay(corpus, day) {
  let manifest;
  try { manifest = JSON.parse(await readFile(join(corpus, day, 'manifest.json'), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error('service-day-unsealed:' + day + ':manifest-missing');
    throw error;
  }
  if (manifest.serviceDate !== day) throw new Error('corpus-date-mismatch:' + day);
  if (manifest.complete !== true) throw new Error('service-day-unsealed:' + day + ':partial-service-day');
  if (manifest.qualified !== true) {
    const reasons = manifest.reasons?.length ? ':' + manifest.reasons.join(',') : '';
    throw new Error('service-day-disqualified:' + day + reasons);
  }
}

export async function guardPhase({ phase, dates, corpus, freeze, release, root = ROOT }) {
  if (!['smoke', 'calibration', 'holdout'].includes(phase) || !dates.length || new Set(dates).size !== dates.length
    || (phase === 'calibration' && dates.length !== 1)
    || dates.some(d => !/^\d{4}-\d{2}-\d{2}$/.test(d) || new Date(d + 'T12:00:00Z').toISOString().slice(0, 10) !== d)) throw new Error('invalid-phase-or-dates');
  const protocol = JSON.parse(await readFile(join(root, 'scripts/qualification/protocol.json'), 'utf8'));
  if (phase === 'smoke') {
    if (dates.some(d => d >= protocol.calibrationStart)) throw new Error('qualification-dates-forbidden-in-smoke');
    return null;
  }
  for (const day of dates) await requireQualifiedDay(corpus, day);
  const schedule = dateSchedule(corpus, protocol.calibrationStart, protocol.daysPerPhase);
  if (phase === 'calibration') {
    const [day] = dates;
    if (schedule.holdout.includes(day)) throw new Error('holdout-date-forbidden-in-calibration');
    if (!schedule.calibration.includes(day)) throw new Error('date-outside-calibration:' + day);
    // If a freeze exists, it must match even for a calibration rerun.
    if (freeze) return verifyFreeze(freeze, { root, phase, dates, corpus, release });
    return null;
  }
  const frozen = await verifyFreeze(freeze, { root, phase, dates, corpus, release });
  if (JSON.stringify([...dates].sort()) !== JSON.stringify(schedule.holdout)) throw new Error('holdout-needs-all-seven-qualified-days');
  if (!coversWeekAndWeekend(dates)) throw new Error('holdout-needs-weekdays-and-weekend');
  return frozen;
}
async function main() {
  const args = process.argv.slice(2), get = k => args[args.indexOf(k) + 1];
  const allowed = new Set(['--phase', '--dates', '--corpus', '--output', '--release', '--freeze', '--benchmark-blocks']);
  for (let i = 0; i < args.length; i += 2) if (!allowed.has(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('invalid-cli-option');
  for (const key of ['--phase', '--dates', '--corpus', '--output', '--release']) if (!args.includes(key)) throw new Error('usage: run.mjs --phase smoke|calibration|holdout --dates YYYY-MM-DD[,YYYY-MM-DD] --corpus DIR --output DIR --release DIR [--freeze FILE]');
  const options = { phase: get('--phase'), dates: get('--dates').split(',').sort(), corpus: resolve(get('--corpus')), output: resolve(get('--output')), release: resolve(get('--release')), root: ROOT };
  if (args.includes('--benchmark-blocks')) {
    const blocks = Number(get('--benchmark-blocks'));
    if (options.phase !== 'smoke' || options.dates.length !== 1 || !Number.isInteger(blocks) || blocks < 1 || blocks > 60)
      throw new Error('benchmark-needs-one-smoke-source-date-and-1-to-60-blocks');
    await guardPhase(options);
    const [sourceDay] = options.dates;
    options.benchmark = { sourceDay, blocks };
    options.phase = 'benchmark';
    options.dates = Array.from({ length: 7 }, (_, i) => new Date(Date.parse(sourceDay + 'T12:00:00Z') + i * 86_400_000).toISOString().slice(0, 10));
  }
  const defaultFreeze = join(options.output, 'freeze.json');
  const useDefaultFreeze = options.phase === 'holdout' || (options.phase === 'calibration' && existsSync(defaultFreeze));
  const freeze = args.includes('--freeze') ? resolve(get('--freeze')) : useDefaultFreeze ? defaultFreeze : undefined;
  const frozen = options.benchmark ? null : await guardPhase({ ...options, freeze });
  const directory = await mkdtemp(join(tmpdir(), 'kajima-qualification-'));
  try {
    const output = join(directory, 'evaluate.mjs');
    await build({ entryPoints: [join(ROOT, 'scripts/qualification/evaluate.ts')], outfile: output, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' });
    const { evaluate } = await import(pathToFileURL(output).href);
    const schedule = dateSchedule(options.corpus);
    // D8: every phase replays the protocol warm-up days first, never scored;
    // calibration and holdout then replay the earlier qualified days.
    const protocol = JSON.parse(await readFile(join(ROOT, 'scripts/qualification/protocol.json'), 'utf8'));
    const initial = (protocol.warmup?.dates ?? []).filter(day => day < options.dates[0]);
    const warmupDates = options.phase === 'holdout' ? [...initial, ...frozen.calibrationDates] : options.phase === 'calibration'
      ? [...initial, ...schedule.calibration.filter(day => day < options.dates[0])] : options.phase === 'smoke' ? initial : [];
    const report = await evaluate({ ...options, warmupDates, selectedCandidate: frozen?.selectedCandidate });
    console.log(JSON.stringify({ phase: report.phase, dates: report.dates, warmup: report.warmup, replayReleases: report.replayReleases, days: report.days, positions: report.positions, observedPlatformPassages: report.observedPlatformPassages }, null, 2));
  } finally { await rm(directory, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(e => { console.error(e.stack); process.exitCode = 1; });
