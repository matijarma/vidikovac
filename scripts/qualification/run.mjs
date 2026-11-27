#!/usr/bin/env node
// Offline only: verify phase/freeze BEFORE loading any raw holdout object.
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, coversWeekAndWeekend, dateSchedule, verifyFreeze } from './freeze.mjs';

export async function guardPhase({ phase, dates, corpus, freeze, root = ROOT }) {
  if (!['smoke', 'calibration', 'holdout'].includes(phase) || !dates.length || new Set(dates).size !== dates.length
    || (phase === 'calibration' && dates.length !== 1)
    || dates.some(d => !/^\d{4}-\d{2}-\d{2}$/.test(d) || new Date(d + 'T12:00:00Z').toISOString().slice(0, 10) !== d)) throw new Error('invalid-phase-or-dates');
  const protocol = JSON.parse(await readFile(join(root, 'scripts/qualification/protocol.json'), 'utf8'));
  const schedule = dateSchedule(corpus, protocol.calibrationStart, protocol.daysPerPhase);
  if (phase === 'smoke') {
    if (dates.some(d => d >= protocol.calibrationStart)) throw new Error('qualification-dates-forbidden-in-smoke');
    return null;
  }
  if (phase === 'calibration') {
    if (dates.some(d => !schedule.calibration.includes(d))) throw new Error('holdout-date-forbidden-in-calibration');
    // If a freeze exists, it must match even for a calibration rerun.
    if (freeze) return verifyFreeze(freeze, { root, phase, dates, corpus });
    return null;
  }
  const frozen = await verifyFreeze(freeze, { root, phase, dates, corpus });
  if (JSON.stringify([...dates].sort()) !== JSON.stringify(schedule.holdout)) throw new Error('holdout-needs-all-seven-qualified-days');
  if (!coversWeekAndWeekend(dates)) throw new Error('holdout-needs-weekdays-and-weekend');
  for (const day of dates) {
    const manifest = JSON.parse(await readFile(join(corpus, day, 'manifest.json'), 'utf8'));
    if (manifest.serviceDate !== day || !manifest.complete || !manifest.qualified) throw new Error('holdout-needs-all-seven-qualified-days');
  }
  return frozen;
}
async function main() {
  const args = process.argv.slice(2), get = k => args[args.indexOf(k) + 1];
  const allowed = new Set(['--phase', '--dates', '--corpus', '--output', '--freeze']);
  for (let i = 0; i < args.length; i += 2) if (!allowed.has(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('invalid-cli-option');
  for (const key of ['--phase', '--dates', '--corpus', '--output']) if (!args.includes(key)) throw new Error('usage: run.mjs --phase smoke|calibration|holdout --dates YYYY-MM-DD[,YYYY-MM-DD] --corpus DIR --output DIR [--freeze FILE]');
  const options = { phase: get('--phase'), dates: get('--dates').split(',').sort(), corpus: resolve(get('--corpus')), output: resolve(get('--output')), root: ROOT };
  const defaultFreeze = join(options.output, 'freeze.json');
  const useDefaultFreeze = options.phase === 'holdout' || (options.phase === 'calibration' && existsSync(defaultFreeze));
  const freeze = args.includes('--freeze') ? resolve(get('--freeze')) : useDefaultFreeze ? defaultFreeze : undefined;
  const frozen = await guardPhase({ ...options, freeze });
  const directory = await mkdtemp(join(tmpdir(), 'kajima-qualification-'));
  try {
    const output = join(directory, 'evaluate.mjs');
    await build({ entryPoints: [join(ROOT, 'scripts/qualification/evaluate.ts')], outfile: output, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' });
    const { evaluate } = await import(pathToFileURL(output).href);
    const report = await evaluate({ ...options, selectedCandidate: frozen?.selectedCandidate });
    console.log(JSON.stringify({ phase: report.phase, dates: report.dates, days: report.days, positions: report.positions, observedPlatformPassages: report.observedPlatformPassages }, null, 2));
  } finally { await rm(directory, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(e => { console.error(e.stack); process.exitCode = 1; });
