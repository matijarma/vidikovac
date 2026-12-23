#!/usr/bin/env node
// The statistics page's day files (shared/stats/day-facts.ts) for days that ended before HistoryDO made them itself.
//
//   cfa r2 objects get private/history/2026-12-17.jsonl.gz --bucket-name kajima-recordings | node scripts/backfill-day-facts.mjs day 2026-12-17 <dir>
//   node scripts/backfill-day-facts.mjs fold <dir>            <dir>/page.json out of every <dir>/days/*.json
//
// Reads the daily export (JSON lines, gzipped or not) from standard input and writes <dir>/days/<day>.json. It uploads
// nothing: the files go to R2 kajima-maps under stats/.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const { outputFiles } = await build({
  stdin: { contents: `export * from './shared/stats/day-facts'; export * from './shared/stats/page-facts'; export * from './shared/stats/crossing-facts'; export { zagrebHour } from './worker/twin/history-batch';`, resolveDir: root, loader: 'ts' },
  bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022', logLevel: 'error',
});
const { DayFactsBuilder, dayTotals, foldCrossings, foldPage, zagrebHour } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);

async function unpacked(input) {
  const chunks = input[Symbol.asyncIterator](), first = await chunks.next();
  const all = async function* () { if (!first.done) { yield first.value; yield* { [Symbol.asyncIterator]: () => chunks }; } };
  const { Readable } = await import('node:stream');
  const stream = Readable.from(all());
  return !first.done && first.value[0] === 0x1f && first.value[1] === 0x8b ? stream.pipe(createGunzip()) : stream;
}

const [command, a, b] = process.argv.slice(2);
if (command === 'day' && /^\d{4}-\d{2}-\d{2}$/.test(a ?? '') && b) {
  const { crossings } = JSON.parse(readFileSync(join(root, 'app/public/data/zet-crossings.json'), 'utf8'));
  const facts = new DayFactsBuilder(a, zagrebHour, new Set(crossings.filter((c) => c.role === 'junction').map((c) => c.id)));
  const visits = []; // the export lists them before the timetable they are measured against
  let lines = 0;
  for await (const line of createInterface({ input: await unpacked(process.stdin) })) {
    const { kind, value } = JSON.parse(line);
    lines++;
    if (kind === 'cell') facts.cell(value);
    else if (kind === 'expected') facts.expected(value);
    else if (kind === 'coverage') facts.coverage(value);
    else if (kind === 'visit') visits.push(value);
    else throw new Error(`unknown record ${kind}`);
  }
  if (!lines) throw new Error('empty export');
  for (const visit of visits) facts.visit(visit);
  const day = facts.finish();
  mkdirSync(join(b, 'days'), { recursive: true });
  writeFileSync(join(b, 'days', `${a}.json`), JSON.stringify(day));
  console.log(`${a} ${day.complete ? 'whole' : 'BROKEN'} watched ${day.watchedMinutes}/1080 min, timetabled ${day.timetabled}, seen ${day.seen}`);
} else if (command === 'fold' && a) {
  const days = readdirSync(join(a, 'days')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(a, 'days', f), 'utf8')));
  writeFileSync(join(a, 'page.json'), JSON.stringify(foldPage(days, days.map(dayTotals), new Date().toISOString())));
  writeFileSync(join(a, 'crossings.json'), JSON.stringify(foldCrossings(days, new Date().toISOString())));
  console.log(`page.json from ${days.length} days, ${days.filter((d) => d.complete).length} whole`);
} else {
  console.error('usage: backfill-day-facts.mjs day <YYYY-MM-DD> <dir> < export.jsonl | fold <dir>');
  process.exit(2);
}
