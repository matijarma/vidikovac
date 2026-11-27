import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { assessJoins, gradeFrame, JOIN_EXIT, outcomeOf, run, sampleKeys } from '../../scripts/check-transit-joins.mjs';

const vehicle = (id: string, trip: string, route = '6', stamp = 1000) => ({ id, vehicle: { vehicle: { id }, trip: { tripId: trip, routeId: route }, timestamp: stamp, position: { longitude: 15.97, latitude: 45.81 } } });
describe('transit release join gate', () => {
  it('counts eligible reports once and reports excluded evidence instead of improving its denominator silently', () => {
    const feed = { header: { timestamp: 1000 }, entity: [vehicle('a', 'known'), vehicle('a', 'old', '6', 990), vehicle('b', 'unknown'), vehicle('c', 'known', '6', 700), vehicle('d', 'known', '6', 2000)] };
    expect(gradeFrame(feed, new Map([['known', {}]]))).toMatchObject({ eligible: 2, joined: 1, excluded: { stale: 1, future: 1 } });
    expect(gradeFrame(feed, new Map(), () => true)).toMatchObject({ eligible: 0, joined: 0, excluded: { depot: 2 } });
  });
  it('does not let a future-dated duplicate hide a valid unmatched vehicle', () => {
    const feed = { header: { timestamp: 1000 }, entity: [vehicle('a', 'unknown'), vehicle('a', 'known', '6', 9999)] };
    expect(gradeFrame(feed, new Map([['known', {}]]))).toMatchObject({ eligible: 1, joined: 0, excluded: { future: 1 } });
  });
  const frame = (at: number, bad = 0) => ({ at, eligible: 100, joined: 100 - bad, routes: { '6': { eligible: 100, joined: 100 - bad } }, excluded: {} });
  it('requires current observations over enough time; repeated copies of one frame do not qualify', () => {
    const good = Array.from({ length: 11 }, (_, i) => frame(1000 + i * 60));
    expect(assessJoins(good, 1601).pass).toBe(true);
    expect(assessJoins(Array.from({ length: 20 }, () => good[0]), 1001).reasons).toContain('observation-span-too-short');
    expect(assessJoins(good, 1800).reasons).toContain('latest-frame-not-current');
  });
  it('rejects globally plausible joins that hide a broken route', () => {
    const samples = Array.from({ length: 11 }, (_, i) => ({ ...frame(1000 + i * 60), eligible: 1003, joined: 1000, routes: { '6': { eligible: 1000, joined: 1000 }, '7': { eligible: 3, joined: 0 } } }));
    const report = assessJoins(samples, 1601);
    expect(report.share).toBeGreaterThan(0.98);
    expect(report.reasons).toContain('route-join-below-95-percent:7');
    expect(report.pass).toBe(false);
  });
  it('does not pass an empty or mostly unmatched feed', () => {
    expect(assessJoins([], 1000).pass).toBe(false);
    expect(assessJoins(Array.from({ length: 11 }, (_, i) => frame(1000 + i * 60, 3)), 1601).reasons).toContain('overall-join-below-98-percent');
  });
  it('samples only valid recording keys within the window, once per minute', () => {
    const key = (t: number) => `zet-rt/2026/11/27/000000-${t}.pb`;
    expect(sampleKeys([{ key: key(600) }, { key: key(610) }, { key: key(670) }, { key: key(800) }, { key: '../../bad.pb' }], 600, 700).map(x => x.at)).toEqual([610, 670]);
  });
});

// The gate's outcomes (review B4): only a demonstrated defect of the candidate exits 1; evidence that is missing,
// too thin or unreadable exits 3 or 4 and is retried later instead of blocking the candidate for good.
describe('transit release join gate outcomes', () => {
  const frame = (at: number, bad = 0) => ({ at, eligible: 100, joined: 100 - bad, routes: { '6': { eligible: 100, joined: 100 - bad } }, excluded: {} });
  it('calls thin or stale evidence insufficient, even when what little there is joins badly', () => {
    const good = Array.from({ length: 11 }, (_, i) => frame(1000 + i * 60));
    expect(assessJoins(good, 1601).outcome).toBe('pass');
    expect(assessJoins(Array.from({ length: 11 }, (_, i) => frame(1000 + i * 60, 50)), 1601).outcome).toBe('join-regression');
    expect(assessJoins(good.slice(0, 3), 1601).outcome).toBe('insufficient-evidence');
    expect(assessJoins(good.slice(0, 3).map(f => ({ ...f, joined: 0 })), 1601).outcome).toBe('insufficient-evidence');
    expect(assessJoins(good, 9999).outcome).toBe('insufficient-evidence');
    expect(assessJoins([], 1000).outcome).toBe('insufficient-evidence');
    expect(outcomeOf({ pass: false, reasons: ['route-join-below-95-percent:7'] })).toBe('join-regression');
    expect(JOIN_EXIT).toEqual({ pass: 0, 'join-regression': 1, 'candidate-inconsistent': 1, usage: 2, 'insufficient-evidence': 3, unavailable: 4 });
  });

  const roots: string[] = [];
  afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
  /** A candidate root holding the committed trip index and a release manifest naming it. */
  function candidate(over: Record<string, unknown> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'join-gate-'));
    roots.push(root);
    mkdirSync(join(root, 'app/public/data'), { recursive: true });
    const trips = resolve(import.meta.dirname, '../../app/public/data/zet-trips.json');
    copyFileSync(trips, join(root, 'app/public/data/zet-trips.json'));
    const index = JSON.parse(readFileSync(trips, 'utf8'));
    const sha = createHash('sha256').update(readFileSync(trips)).digest('hex');
    writeFileSync(join(root, 'app/public/data/transit-release.json'), JSON.stringify({
      releaseId: `${index.feedVersion}-0123456789abcdef`, feedVersion: index.feedVersion, builtAt: index.builtAt, motion: { tripsSha256: sha }, ...over }));
    return root;
  }
  const quiet = () => { vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); };
  const now = ['--now', '2026-11-27T12:00:00.000Z'];

  it('exits 4 (unavailable) when the recordings cannot be read, and names the read that failed', async () => {
    quiet();
    const failing = () => { throw new Error('spawn cf ENOENT'); };
    const result = await run([...now, '--report', 'r.json'], { root: candidate(), cf: failing });
    expect(result).toMatchObject({ code: 4, report: { outcome: 'unavailable', pass: false, reason: 'spawn cf ENOENT' } });
    const gateFailure = await run([...now, '--report', 'r.json'], { root: candidate(), cf: () => 'not a list' });
    expect(gateFailure).toMatchObject({ code: 4, report: { outcome: 'unavailable', reason: 'invalid-recording-list' } });
  });

  it('exits 3 (insufficient) when the recordings hold too little of the last hour to judge', async () => {
    quiet();
    const empty = await run([...now, '--report', 'r.json'], { root: candidate(), cf: () => [] });
    expect(empty).toMatchObject({ code: 3, report: { outcome: 'insufficient-evidence', reasons: expect.arrayContaining(['too-few-frames']) } });
    const frames = mkdtempSync(join(tmpdir(), 'join-frames-'));
    roots.push(frames);
    copyFileSync(resolve(import.meta.dirname, '../fixtures/zet-rt.pb'), join(frames, 'one.pb'));
    const one = await run(['--frames', frames, '--now', '2031-01-01T00:00:00.000Z', '--report', 'r.json'], { root: candidate({ builtAt: '2020-01-01T00:00:00.000Z' }) });
    expect(one).toMatchObject({ code: 3, report: { outcome: 'insufficient-evidence' } });
  });

  it('exits 1 only for the candidate itself, and 2 for a bad invocation', async () => {
    quiet();
    const mismatch = await run([...now, '--report', 'r.json'], { root: candidate({ motion: { tripsSha256: 'f'.repeat(64) } }), cf: () => [] });
    expect(mismatch).toMatchObject({ code: 1, report: { outcome: 'candidate-inconsistent', reason: 'candidate-trip-index-hash-mismatch' } });
    const otherFeed = await run([...now, '--report', 'r.json'], { root: candidate({ feedVersion: '000399' }), cf: () => [] });
    expect(otherFeed).toMatchObject({ code: 1, report: { outcome: 'candidate-inconsistent', reason: 'candidate-feed-version-mismatch' } });
    expect(await run(['--bogus', 'x'], { root: candidate(), cf: () => [] })).toMatchObject({ code: 2, report: { outcome: 'usage' } });
  });
});
