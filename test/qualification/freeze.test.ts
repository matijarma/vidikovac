import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const freezeModule = pathToFileURL(resolve('scripts/qualification/freeze.mjs')).href;
const runModule = pathToFileURL(resolve('scripts/qualification/run.mjs')).href;
const dirs: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'qualification-freeze-test-')); dirs.push(root);
  for (const dir of ['scripts/qualification', 'test/qualification', 'docs', 'corpus']) mkdirSync(join(root, dir), { recursive: true });
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(join(root, 'scripts/qualification/evaluate.ts'), 'export const evaluator = 1;');
  writeFileSync(join(root, 'scripts/qualification/protocol.json'), JSON.stringify({ calibrationStart: '2026-11-28', daysPerPhase: 7, candidates: [{id: 'candidate', available: true}] }));
  for (const file of ['docs/recovery-qualification-cohort.json', 'package.json', 'package-lock.json']) writeFileSync(join(root, file), '{}');
  writeFileSync(join(root, 'docs/statistics-recovery-2026-11.md'), 'binding');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture'], { cwd: root });
  return { root, corpus: join(root, 'corpus'), output: join(root, 'freeze.json') };
}
function node(code: string): unknown {
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `import * as f from ${JSON.stringify(freezeModule)}; import * as r from ${JSON.stringify(runModule)}; import {writeFileSync} from 'node:fs'; ${code}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}
function sealFixture(corpus: string, date: string, qualified: boolean, sealedAt = '2026-12-12T00:00:00Z') {
  mkdirSync(join(corpus, date), { recursive: true });
  writeFileSync(join(corpus, date, 'manifest.json'), JSON.stringify({ serviceDate: date, complete: true, qualified, sealedAt }));
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('freeze and phase refusal', () => {
  it('refuses absent freeze before any holdout scoring', () => {
    const o = fixture();
    expect(() => node(`await f.verifyFreeze(${JSON.stringify(o.output)}, {...${JSON.stringify(o)}, phase:'holdout', dates:['2026-12-05']});`)).toThrow();
  });
  it('verifies every evaluator file and rejects one changed byte or a new file', () => {
    const o = fixture();
    expect(node(`await f.createFreeze(${JSON.stringify(o)}); const a = await f.verifyFreeze(${JSON.stringify(o.output)}, {...${JSON.stringify(o)}, phase:'calibration', dates:['2026-11-28']}); console.log(JSON.stringify(a.status));`)).toBe('provisional-awaiting-calibration-and-selection');
    writeFileSync(join(o.root, 'scripts/qualification/new.ts'), 'export const newFile = 1;');
    expect(() => node(`await f.verifyFreeze(${JSON.stringify(o.output)}, {...${JSON.stringify(o)}, phase:'calibration', dates:['2026-11-28']});`)).toThrow('freeze-file-set-mismatch');
    rmSync(join(o.root, 'scripts/qualification/new.ts'));
    writeFileSync(join(o.root, 'scripts/qualification/evaluate.ts'), 'export const evaluator = 2;');
    expect(() => node(`await f.verifyFreeze(${JSON.stringify(o.output)}, {...${JSON.stringify(o)}, phase:'calibration', dates:['2026-11-28']});`)).toThrow('freeze-hash-mismatch');
  });
  it('pins the fallback descriptor and refuses a substituted observation artifact', () => {
    const o = fixture(), release = join(o.root, 'release');
    const files = [['zet-network.json', 'networkSha256'], ['zet-trips.json', 'tripsSha256'], ['zet-expect.json', 'expectSha256'],
      ['zet-crossings.json', 'crossingsSha256'], ['zet-observation-timetable.json', 'observationTimetableSha256']];
    const assets = join(release, 'artefacts');
    mkdirSync(assets, { recursive: true });
    const motion = Object.fromEntries(files.map(([name, key]) => {
      writeFileSync(join(assets, name), name);
      return [key, node(`console.log(JSON.stringify(f.sha256(${JSON.stringify(name)})));`)];
    }));
    writeFileSync(join(release, 'transit-release.json'), JSON.stringify({ releaseId: 'test-release', motion }));
    const args = JSON.stringify({ ...o, release });
    expect(node(`const x=await f.createFreeze(${args}); console.log(JSON.stringify(x.replayRelease.releaseId));`)).toBe('test-release');
    writeFileSync(join(assets, 'zet-crossings.json'), 'changed');
    expect(() => node(`await f.verifyFreeze(${JSON.stringify(o.output)}, {...${args}, phase:'calibration', dates:['2026-11-28']});`))
      .toThrow('replay-release-asset-mismatch:zet-crossings.json');
  });
  it('never allows calibration dates in holdout or holdout through smoke/calibration', () => {
    const o = fixture();
    for (const date of ['2026-11-28', '2026-12-05']) sealFixture(o.corpus, date, true);
    for (const [phase, date] of [['smoke', '2026-12-05'], ['calibration', '2026-12-05'], ['holdout', '2026-11-28']]) {
      expect(() => node(`await r.guardPhase({...${JSON.stringify(o)}, phase:${JSON.stringify(phase)}, dates:[${JSON.stringify(date)}], freeze:${JSON.stringify(o.output)}});`)).toThrow();
    }
  });
  it('reports the requested seal status before applying the shifted schedule', () => {
    const o = fixture(), date = '2026-11-28';
    const guard = `await r.guardPhase({...${JSON.stringify(o)}, phase:'calibration', dates:['${date}']}); console.log('null');`;
    expect(() => node(guard)).toThrow(`service-day-unsealed:${date}:manifest-missing`);
    mkdirSync(join(o.corpus, date));
    const manifest = (complete: boolean, qualified: boolean, reasons: string[]) =>
      writeFileSync(join(o.corpus, date, 'manifest.json'), JSON.stringify({ serviceDate: date, complete, qualified, reasons }));
    manifest(false, false, ['partial-service-day']);
    expect(() => node(guard)).toThrow(`service-day-unsealed:${date}:partial-service-day`);
    manifest(true, false, ['incomplete-receipt-evidence']);
    expect(() => node(guard)).toThrow(`service-day-disqualified:${date}:incomplete-receipt-evidence`);
    manifest(true, true, []);
    expect(node(guard)).toBeNull();
  });
  it('shifts one day for each completed disqualified day; partial days stay pending', () => {
    const o = fixture();
    for (const [date, complete] of [['2026-11-28', true], ['2026-11-29', false]] as const) {
      mkdirSync(join(o.corpus, date)); writeFileSync(join(o.corpus, date, 'manifest.json'), JSON.stringify({ complete, qualified: false }));
    }
    const schedule = node(`console.log(JSON.stringify(f.dateSchedule(${JSON.stringify(o.corpus)})));`) as { calibration: string[]; holdout: string[]; disqualified: string[] };
    expect(schedule.calibration[0]).toBe('2026-11-29');
    expect(schedule.holdout).toEqual(['2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12']);
    expect(schedule.disqualified).toEqual(['2026-11-28']);
  });
  it('allows only a completed, shifted seven-day holdout after a final freeze', () => {
    const o = fixture();
    for (const date of ['2026-11-28','2026-11-29','2026-11-30','2026-12-01','2026-12-02','2026-12-03','2026-12-04']) {
      sealFixture(o.corpus, date, true, '2026-12-05T07:00:00Z');
    }
    const args = JSON.stringify(o);
    expect(node(`const x=await f.createFreeze({...${args}, selectedCandidate:'candidate', now:'2026-12-05T08:00:00Z'}); console.log(JSON.stringify(x.status));`)).toBe('frozen');
    sealFixture(o.corpus, '2026-12-05', false);
    const dates = ['2026-12-06','2026-12-07','2026-12-08','2026-12-09','2026-12-10','2026-12-11','2026-12-12'];
    for (const day of dates) sealFixture(o.corpus, day, true);
    const verify = `const x=await f.verifyFreeze(${JSON.stringify(o.output)}, {...${args}, phase:'holdout', dates:${JSON.stringify(dates)}, now:Date.parse('2026-12-13T00:00:00Z')}); console.log(JSON.stringify(x.selectedCandidate));`;
    expect(node(verify)).toBe('candidate');
    sealFixture(o.corpus, '2026-12-05', false, '2026-12-05T07:59:59Z');
    expect(() => node(verify)).toThrow('freeze-created-after-holdout-seal');
    sealFixture(o.corpus, '2026-12-05', false);
    sealFixture(o.corpus, '2026-12-04', true, '2026-12-05T07:30:00Z');
    expect(() => node(verify)).toThrow('frozen-calibration-corpus-changed');
  });
  it('records the warm-up dates and decisions, pins warm-up inputs and refuses a changed one', () => {
    const o = fixture();
    writeFileSync(join(o.root, 'scripts/qualification/protocol.json'), JSON.stringify({ calibrationStart: '2026-11-28', daysPerPhase: 7,
      warmup: { dates: ['2026-11-26', '2026-11-27'] }, lifecycle: 'carried', decisions: { D7: 'keep cohort', D8: 'pool routes; warm up' },
      candidates: [{ id: 'candidate', available: true }, { id: 'defaults-only', available: true, reportedOnly: true }] }));
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'warm-up protocol'], { cwd: o.root });
    const warm = (day: string, body: string) => { mkdirSync(join(o.corpus, 'warmup', day), { recursive: true }); writeFileSync(join(o.corpus, 'warmup', day, 'manifest.json'), body); };
    warm('2026-11-26', '{"schema":"warmup-v1"}');
    const args = JSON.stringify(o);
    const provisional = node(`const x=await f.createFreeze(${args}); console.log(JSON.stringify(x));`) as Record<string, unknown>;
    expect(provisional).toMatchObject({ status: 'provisional-awaiting-calibration-and-selection', warmupDates: ['2026-11-26', '2026-11-27'],
      lifecycle: 'carried', decisions: { D7: 'keep cohort', D8: 'pool routes; warm up' } });
    expect(Object.keys(provisional.warmupManifests as object)).toEqual(['2026-11-26']);
    for (const date of ['2026-11-28','2026-11-29','2026-11-30','2026-12-01','2026-12-02','2026-12-03','2026-12-04']) sealFixture(o.corpus, date, true, '2026-12-05T07:00:00Z');
    expect(() => node(`await f.createFreeze({...${args}, selectedCandidate:'defaults-only', now:'2026-12-05T08:00:00Z'});`)).toThrow('selected-candidate-not-available');
    expect(() => node(`await f.createFreeze({...${args}, selectedCandidate:'candidate', now:'2026-12-05T08:00:00Z'});`)).toThrow('freeze-requires-warmup-corpus');
    warm('2026-11-27', '{"schema":"warmup-v1","day":27}');
    expect(node(`const x=await f.createFreeze({...${args}, selectedCandidate:'candidate', now:'2026-12-05T08:00:00Z'}); console.log(JSON.stringify(x.status));`)).toBe('frozen');
    const dates = ['2026-12-05','2026-12-06','2026-12-07','2026-12-08','2026-12-09','2026-12-10','2026-12-11'];
    for (const day of dates) sealFixture(o.corpus, day, true);
    const verify = `const x=await f.verifyFreeze(${JSON.stringify(o.output)}, {...${args}, phase:'holdout', dates:${JSON.stringify(dates)}, now:Date.parse('2026-12-12T00:00:00Z')}); console.log(JSON.stringify(x.warmupDates));`;
    expect(node(verify)).toEqual(['2026-11-26', '2026-11-27']);
    warm('2026-11-27', '{"schema":"warmup-v1","day":"changed"}');
    expect(() => node(verify)).toThrow('frozen-warmup-corpus-changed');
  });
});
