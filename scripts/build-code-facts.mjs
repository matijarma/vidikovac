#!/usr/bin/env node
// What the repository holds, for the statistics page: files and lines by part, and changes by week. Written at every
// build to app/public/data/code.json (not committed). Counts and dates only: no names, no messages. A build machine
// that clones without history fetches the commits alone first; without them the page leaves the history out.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
const PARTS = [['tests', /^(test|e2e)\//], ['app', /^app\/(?!public\/)/], ['scripts', /^scripts\//], ['worker', /^worker\//], ['shared', /^shared\//]];

/** Monday of the day's week. */
export const weekOf = (day) => { const at = new Date(`${day}T12:00:00Z`); at.setUTCDate(at.getUTCDate() - ((at.getUTCDay() + 6) % 7)); return at.toISOString().slice(0, 10); };
export function historyOf(days) {
  if (!days.length) return null;
  const counts = new Map();
  for (const day of days) counts.set(weekOf(day), (counts.get(weekOf(day)) ?? 0) + 1);
  const sorted = [...days].sort(), weeks = [];
  for (let week = weekOf(sorted[0]); week <= weekOf(sorted.at(-1)); week = new Date(Date.parse(`${week}T12:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10)) weeks.push([week, counts.get(week) ?? 0]);
  return { commits: days.length, since: sorted[0], weeks };
}

function history() {
  try {
    if (git('rev-parse', '--is-shallow-repository').trim() === 'true') git('fetch', '--quiet', '--unshallow', '--filter=tree:0');
    return historyOf(git('log', '--format=%cs').trim().split('\n').filter(Boolean));
  } catch { return null; }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  let files = 0;
  const lines = Object.fromEntries(PARTS.map(([id]) => [id, 0]));
  try {
    for (const file of git('ls-files').split('\n').filter((f) => /\.(ts|mjs|js|css|html|py)$/.test(f))) {
      const part = PARTS.find(([, inside]) => inside.test(file));
      if (!part) continue;
      files++;
      lines[part[0]] += readFileSync(join(root, file), 'utf8').split('\n').length - 1;
    }
    writeFileSync(join(root, 'app/public/data/code.json'), JSON.stringify({ files, lines, history: history() }) + '\n');
    console.log(`code.json: ${files} files, ${Object.values(lines).reduce((a, b) => a + b, 0)} lines`);
  } catch (error) { console.warn(`code.json not written: ${error.message}`); } // the page then leaves the section out
}
