import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import Gtfs from 'gtfs-realtime-bindings';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { assessJoins, batchesInWindow, batchFrames, cf as cfAdapter, freshnessClock, gradeFrame, JOIN_EXIT, outcomeOf, run, sampleFrames } from '../../scripts/check-transit-joins.mjs';
import { batchKey, encodeRecord } from '../../worker/twin/recording-format';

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
  it("reads only the twin's batches that overlap the window, and samples their frames once per minute", () => {
    const at = Date.UTC(2026, 10, 27, 11, 0) / 1000;
    const key = (t: number) => batchKey(t * 1000, 7);
    const items = [key(at - 240), key(at - 120), key(at), key(at + 120), key(at + 3600), 'zet-rt/v2/2026/11/27/1100-7.json', 'zet-rt/2026/11/27/110000-1.pb']
      .map(k => ({ key: k }));
    expect(batchesInWindow(items, at - 60, at + 150).map(x => x.at)).toEqual([at - 120, at, at + 120]);
    const frames = [610, 640, 655, 670, 800, 20].map(t => ({ at: t }));
    expect(sampleFrames(frames, 600, 700).map(f => f.at)).toEqual([655, 670]);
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

  it("reads the new deployment's recordings: the twin's v2 batches in kajima-recordings, frames inside them", async () => {
    quiet();
    const raw = new Uint8Array(readFileSync(resolve(import.meta.dirname, '../fixtures/zet-rt.pb')));
    const at = Number(Gtfs.transit_realtime.FeedMessage.decode(raw).header?.timestamp);
    const receipt = (sequence: number) => ({ sourceObjectId: 'f'.repeat(64), sequence, attemptedAtMs: (at + 1) * 1000 });
    const gz = gzipSync(Buffer.concat([
      encodeRecord({ receipt: receipt(1), processing: null, legacyKey: null }, raw),
      encodeRecord({ receipt: receipt(2), processing: null, legacyKey: null }, new Uint8Array(0)),  // a 304
    ]));
    expect(batchFrames(gz)).toHaveLength(1);
    const key = batchKey((at - 30) * 1000, 1);
    const calls: string[][] = [];
    const cf = (args: string[]) => {
      calls.push(args);
      if (args[2] === 'list') return args[args.indexOf('--prefix') + 1] === key.slice(0, 21) ? [{ key, size: gz.length }] : [];
      return gz;
    };
    const iso = new Date((at + 30) * 1000).toISOString();
    const result = await run(['--now', iso, '--report', 'r.json'], { root: candidate({ builtAt: '2020-01-01T00:00:00.000Z' }), cf });
    expect(result).toMatchObject({ code: 3, report: { outcome: 'insufficient-evidence', frames: 1, source: 'production-recordings' } });
    expect(calls.every(c => c[c.indexOf('--bucket-name') + 1] === 'kajima-recordings')).toBe(true);
    expect(calls.filter(c => c[2] === 'list').every(c => c[c.indexOf('--prefix') + 1].startsWith('zet-rt/v2/'))).toBe(true);
    expect(calls.filter(c => c[2] === 'get').map(c => c[3])).toEqual([key]);
    const broken = await run(['--now', iso, '--report', 'r.json'], { root: candidate({ builtAt: '2020-01-01T00:00:00.000Z' }), cf: (args: string[]) => (args[2] === 'list' ? cf(args) : gz.subarray(0, 20)) });
    expect(broken).toMatchObject({ code: 4, report: { outcome: 'unavailable', reason: 'recording-size-mismatch' } });
  });

  it('judges freshness at the listing, against the last 2-minute batch boundary, not after the downloads', async () => {
    quiet();
    // The newest listable batch ends at the last boundary; one the twin is still flushing (within the grace) is not yet there.
    expect(freshnessClock(1200)).toBe(1080);  // listed at a boundary: the batch ending there may not be written yet
    expect(freshnessClock(1200 + 45)).toBe(1200);
    expect(freshnessClock(1200 + 119)).toBe(1200);
    const raw = new Uint8Array(readFileSync(resolve(import.meta.dirname, '../fixtures/zet-rt.pb')));
    const at = Number(Gtfs.transit_realtime.FeedMessage.decode(raw).header?.timestamp);
    const boundary = Math.floor(at / 120) * 120 + 120;  // the batch holding the frame ends here
    const gz = gzipSync(Buffer.from(encodeRecord({ receipt: { sourceObjectId: 'f'.repeat(64), sequence: 1, attemptedAtMs: at * 1000 }, processing: null, legacyKey: null }, raw)));
    const key = batchKey((boundary - 120) * 1000, 1);
    let clock = boundary + 50;  // listed 50 s after the boundary
    const cf = (args: string[]) => {
      if (args[2] === 'list') return args[args.indexOf('--prefix') + 1] === key.slice(0, 21) ? [{ key, size: gz.length }] : [];
      clock += 100;  // each download is slow
      return gz;
    };
    type Report = { frames?: number; reasons?: string[] };
    const result = await run(['--report', 'r.json'], { root: candidate({ builtAt: '2020-01-01T00:00:00.000Z' }), cf, clock: () => clock });
    expect((result.report as Report).frames).toBe(1);
    expect((result.report as Report).reasons).not.toContain('latest-frame-not-current');
    expect(result.report).toMatchObject({ listedAt: new Date((boundary + 50) * 1000).toISOString(), checkedAt: new Date(boundary * 1000).toISOString() });
    // A recorder that really lags: the newest frame is older than a batch behind the boundary.
    clock = boundary + 50 + 240;
    const stale = await run(['--report', 'r.json'], { root: candidate({ builtAt: '2020-01-01T00:00:00.000Z' }), cf, clock: () => clock });
    expect((stale.report as Report).reasons).toContain('latest-frame-not-current');
  });

  it('never guesses an account: without CLOUDFLARE_ACCOUNT_ID the production read is unavailable', async () => {
    quiet();
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '');
    try {
      const result = await run([...now, '--report', 'r.json'], { root: candidate() });
      expect(result).toMatchObject({ code: 4, report: { outcome: 'unavailable', reason: 'no-cloudflare-account' } });
    } finally { vi.unstubAllEnvs(); }
    expect(readFileSync(resolve(import.meta.dirname, '../../scripts/check-transit-joins.mjs'), 'utf8')).not.toMatch(/vidikovac-feed|8c662765/);
  });

  it('exits 1 only for the candidate itself, and 2 for a bad invocation', async () => {
    quiet();
    const mismatch = await run([...now, '--report', 'r.json'], { root: candidate({ motion: { tripsSha256: 'f'.repeat(64) } }), cf: () => [] });
    expect(mismatch).toMatchObject({ code: 1, report: { outcome: 'candidate-inconsistent', reason: 'candidate-trip-index-hash-mismatch' } });
    const otherFeed = await run([...now, '--report', 'r.json'], { root: candidate({ feedVersion: 'fixture-feed-that-is-not-deployed' }), cf: () => [] });
    expect(otherFeed).toMatchObject({ code: 1, report: { outcome: 'candidate-inconsistent', reason: 'candidate-feed-version-mismatch' } });
    expect(await run(['--bogus', 'x'], { root: candidate(), cf: () => [] })).toMatchObject({ code: 2, report: { outcome: 'usage' } });
  });

  // F8: the production adapter reads with the native cf on CLOUDFLARE_ACCOUNT_ID, or with an isolated instance (cfa,
  // the new account's own OAuth login) that gets no CLOUDFLARE_* variable. Fakes only (test/fixtures/migrate-r2).
  describe('the recordings CLI: cf on the configured account, or cfa on its own login', () => {
    const ACCOUNT = 'c'.repeat(32);
    const KEYS = ['FAKE_CF_ROOT', 'FAKE_CFA_ACCOUNT', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'KAJIMA_CF_BIN'] as const;
    const LIST = ['r2', 'objects', 'list', '--bucket-name', 'kajima-recordings', '--prefix', 'zet-rt/v2/', '--per-page', '1000'];

    function fakes() {
      const work = mkdtempSync(join(tmpdir(), 'join-cf-'));
      roots.push(work);
      const bin = join(work, 'bin');
      const cfRoot = join(work, 'cf');
      mkdirSync(bin);
      mkdirSync(join(cfRoot, ACCOUNT, 'kajima-recordings', 'zet-rt', 'v2'), { recursive: true });
      writeFileSync(join(cfRoot, ACCOUNT, 'kajima-recordings', 'zet-rt', 'v2', 'x.kjr.gz'), 'x');
      for (const [from, to] of [['fake-cf.mjs', 'cf'], ['fake-cfa.mjs', 'cfa']]) {
        copyFileSync(resolve(import.meta.dirname, '../fixtures/migrate-r2', from), join(bin, to));
        chmodSync(join(bin, to), 0o755);
      }
      const calls = () => existsSync(join(cfRoot, 'calls.ndjson'))
        ? readFileSync(join(cfRoot, 'calls.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { account: string; via: string; token: string | null })
        : [];
      return { bin, cfRoot, calls };
    }
    function withEnv<T>(env: Partial<Record<(typeof KEYS)[number], string>>, fn: () => T): T {
      const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
      for (const k of KEYS) delete process.env[k];
      Object.assign(process.env, env);
      try { return fn(); } finally {
        for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      }
    }

    it('cfa reads its own login\'s account and never receives CLOUDFLARE_* (the caller\'s are dropped)', () => {
      const { bin, cfRoot, calls } = fakes();
      // The fake cfa exits 5 if any CLOUDFLARE_* variable reaches it.
      const list = withEnv({ FAKE_CF_ROOT: cfRoot, FAKE_CFA_ACCOUNT: ACCOUNT, CLOUDFLARE_ACCOUNT_ID: 'f'.repeat(32), CLOUDFLARE_API_TOKEN: 'caller-token-SECRET' },
        () => cfAdapter(LIST, false, join(bin, 'cfa')));
      expect(list.map((i: { key: string }) => i.key)).toEqual(['zet-rt/v2/x.kjr.gz']);
      expect(calls()).toMatchObject([{ account: ACCOUNT, via: 'cfa', token: null }]);
      // Without a configured account it still runs: the account is cfa's login.
      expect(withEnv({ FAKE_CF_ROOT: cfRoot, FAKE_CFA_ACCOUNT: ACCOUNT }, () => cfAdapter(LIST, false, join(bin, 'cfa')))).toHaveLength(1);
    });

    it('the native cf needs CLOUDFLARE_ACCOUNT_ID and reads that account', () => {
      const { bin, cfRoot, calls } = fakes();
      expect(() => withEnv({ FAKE_CF_ROOT: cfRoot }, () => cfAdapter(LIST, false, join(bin, 'cf')))).toThrow('no-cloudflare-account');
      expect(withEnv({ FAKE_CF_ROOT: cfRoot, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, () => cfAdapter(LIST, false, join(bin, 'cf')))).toHaveLength(1);
      expect(calls()).toMatchObject([{ account: ACCOUNT, via: 'cf' }]);
    });

    it('a refused login is unavailable evidence (exit 4) named as an auth failure', async () => {
      const { bin, cfRoot } = fakes();
      expect(() => withEnv({ FAKE_CF_ROOT: cfRoot }, () => cfAdapter(LIST, false, join(bin, 'cfa')))).toThrow('cloudflare-auth-failed:r2-objects-list');
      quiet();
      const result = await withEnv({ FAKE_CF_ROOT: cfRoot }, () => run([...now, '--report', 'r.json', '--cf', join(bin, 'cfa')], { root: candidate() }));
      expect(result).toMatchObject({ code: 4, report: { outcome: 'unavailable', reason: 'cloudflare-auth-failed:r2-objects-list' } });
      const viaEnv = await withEnv({ FAKE_CF_ROOT: cfRoot, KAJIMA_CF_BIN: join(bin, 'cfa') }, () => run([...now, '--report', 'r.json'], { root: candidate() }));
      expect(viaEnv).toMatchObject({ code: 4, report: { reason: 'cloudflare-auth-failed:r2-objects-list' } });
    });

    it('a malformed --cf is a usage error', async () => {
      quiet();
      expect(await run([...now, '--report', 'r.json', '--cf', 'cfa --profile x'], { root: candidate(), cf: () => [] })).toMatchObject({ code: 2, report: { outcome: 'usage' } });
    });
  });
});

// Decision D11 (28 Nov 2026): a report whose trip the candidate's own source archive never published says nothing
// about the candidate. ZET ran 0_15_701_7_10016 on 28 Nov 03:22-03:40 UTC, a trip absent from trips.txt of the
// pinned archive (and so from both the deployed release and the candidate): route 7 read 598/842 and the gate
// would have blocked a good release.
describe('source-unscheduled reports and the deployed release (D11)', () => {
  type Compact = { at: number; eligible: number; joined: number; deployedJoined: number; routes: [string, number, number][];
    excluded: Record<string, number>; unscheduled: Record<string, { route: string; reports: number; startDates: string[]; first: number; last: number }> };
  const hour = JSON.parse(gunzipSync(readFileSync(resolve(import.meta.dirname, '../fixtures/transit-joins-2026-11-28T03.json.gz'))).toString('utf8')) as
    { now: string; frames: Compact[]; candidateTrips: number; sourceTrips: number };
  const frames = hour.frames.map(f => ({ ...f, routes: Object.fromEntries(f.routes.map(([route, eligible, joined]) => [route, { eligible, joined }])) }));
  const nowSec = Date.parse(hour.now) / 1000;

  it('passes the recorded route-7 hour once the unscheduled trip is set aside, listing it', () => {
    const report = assessJoins(frames, nowSec);
    expect(report).toMatchObject({ outcome: 'pass', reasons: [], frames: 355, eligible: 43786, joined: 43786, routes: { '7': { eligible: 598, joined: 598 } } });
    expect(report.sourceUnscheduled.reports).toBe(244);
    expect(report.sourceUnscheduled.share).toBeLessThan(0.01);
    expect(report.sourceUnscheduled.trips).toEqual([{ trip: '0_15_701_7_10016', route: '7', reports: 244, startDates: ['20261128'],
      first: '2026-11-28T02:59:49.000Z', last: '2026-11-28T03:40:43.000Z' }]);
    // The deployed release (identical trip-id set) joins the same reports exactly as well.
    expect(report.deployed).toEqual({ joined: 43786, share: 1 });
  });

  it('is the false block the gate reported before D11 when those reports count as unjoined', () => {
    const counted = frames.map(f => {
      const routes = structuredClone(f.routes);
      let extra = 0;
      for (const u of Object.values(f.unscheduled)) { extra += u.reports; const c = routes[u.route] ??= { eligible: 0, joined: 0 }; c.eligible += u.reports; }
      return { ...f, routes, eligible: f.eligible + extra, unscheduled: {}, excluded: { ...f.excluded, sourceUnscheduled: 0 } };
    });
    const report = assessJoins(counted, nowSec);
    expect(report.routes['7']).toMatchObject({ eligible: 842, joined: 598 });
    expect(report).toMatchObject({ outcome: 'join-regression', reasons: ['route-join-below-95-percent:7'], eligible: 44030, joined: 43786 });
  });

  const at0 = 1_800_000_000;
  const vehicle = (id: string, trip: string, route: string, at: number) => ({ id, vehicle: { vehicle: { id }, trip: { tripId: trip, routeId: route, startDate: '20261128' }, timestamp: at, position: { longitude: 15.977, latitude: 45.813 } } });
  /** Twelve frames a minute apart, each with `n` reports of `trip` per route listed. */
  function feeds(plan: [string, string, number][]) {
    return Array.from({ length: 12 }, (_, k) => {
      const at = at0 + k * 60;
      const entity = plan.flatMap(([trip, route, n]) => Array.from({ length: n }, (_, i) => vehicle(`${trip}-${i}`, trip, route, at - 5)));
      return { header: { timestamp: at }, entity };
    });
  }
  const assess = (plan: [string, string, number][], candidate: Set<string>, opts: { source?: Set<string>; deployed?: Set<string> } = {}) =>
    assessJoins(feeds(plan).map(feed => gradeFrame(feed, candidate, () => false, { source: opts.source ?? null, deployed: opts.deployed ?? null })), at0 + 11 * 60 + 10);

  it('still fails a real builder regression: a trip the source publishes that the candidate cannot join', () => {
    const source = new Set(['a', 'b', 'lost']), candidate = new Set(['a', 'b']);
    const report = assess([['a', '6', 10], ['b', '7', 10], ['lost', '7', 2]], candidate, { source });
    expect(report).toMatchObject({ outcome: 'join-regression', sourceUnscheduled: { reports: 0 } });
    expect(report.reasons).toEqual(expect.arrayContaining(['overall-join-below-98-percent', 'route-join-below-95-percent:7']));
  });

  it('calls an hour mostly made of unscheduled trips insufficient (over 5 %), never a block', () => {
    const source = new Set(['a', 'b']), candidate = new Set(['a', 'b']);
    const report = assess([['a', '6', 10], ['b', '7', 10], ['ghost', '7', 2]], candidate, { source });
    expect(report.sourceUnscheduled.share).toBeCloseTo(2 / 22, 6);
    expect(report).toMatchObject({ outcome: 'insufficient-evidence', reasons: ['source-unscheduled-above-5-percent'] });
    expect(report.eligible).toBe(20 * 12);
    // Without the candidate's source the gate cannot tell, and counts the report as unjoined (the old accounting).
    expect(assess([['a', '6', 10], ['b', '7', 10], ['ghost', '7', 2]], candidate).outcome).toBe('join-regression');
  });

  it('with a release deployed, fails a candidate that joins the same reports more than 0.5 pp worse; on a first activation compares nothing', () => {
    // 1 in 101 reports of a published trip the candidate lost: 99.0 % overall and every route over 95 %, so (a) passes ...
    const source = new Set(['a', 'b', 'c', 'lost']), candidate = new Set(['a', 'b', 'c']);
    const plan: [string, string, number][] = [['a', '6', 40], ['b', '7', 40], ['c', '9', 20], ['lost', '11', 1]];
    const first = assess(plan, candidate, { source });
    expect(first).toMatchObject({ outcome: 'pass', deployed: null });
    // ... but the deployed release joined that trip: the candidate is 0.99 pp worse on the same reports.
    const worse = assess(plan, candidate, { source, deployed: new Set(['a', 'b', 'c', 'lost']) });
    expect(worse.deployed).toEqual({ joined: 101 * 12, share: 1 });
    expect(worse).toMatchObject({ outcome: 'join-regression', reasons: ['joins-worse-than-deployed'] });
    // Within half a point (the deployed release lost a trip of its own), it passes.
    const close = assess(plan, candidate, { source, deployed: new Set(['a', 'b', 'lost']) });
    expect(close.outcome).toBe('pass');
  });

  const repos: string[] = [];
  afterAll(() => { for (const dir of repos) rmSync(dir, { recursive: true, force: true }); });
  /** A stored ZIP holding trips.txt with these trip ids. */
  function sourceZip(tripIds: string[]): Buffer {
    const files: Record<string, string> = { 'trips.txt': 'route_id,service_id,trip_id\n' + tripIds.map(t => `6,s,${t}`).join('\n') + '\n' };
    const locals: Buffer[] = [], directory: Buffer[] = []; let offset = 0;
    for (const [name, text] of Object.entries(files)) {
      const filename = Buffer.from(name), body = Buffer.from(text), local = Buffer.alloc(30), central = Buffer.alloc(46);
      local.writeUInt32LE(0x04034b50); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(body.length, 22); local.writeUInt16LE(filename.length, 26);
      central.writeUInt32LE(0x02014b50); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(body.length, 24); central.writeUInt16LE(filename.length, 28); central.writeUInt32LE(offset, 42);
      locals.push(local, filename, body); directory.push(central, filename); offset += 30 + filename.length + body.length;
    }
    const dir = Buffer.concat(directory), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, dir, end]);
  }

  it('reads the source from --source and the deployed release from the clone\'s HEAD, end to end', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    const committed = resolve(import.meta.dirname, '../../app/public/data/zet-trips.json');
    const index = JSON.parse(readFileSync(committed, 'utf8')) as { feedVersion: string; builtAt: string };
    const { decodeTripIndex } = await import('../../shared/motion/trips');
    const tripsById = decodeTripIndex(index).tripsById;
    const known = [...tripsById.keys()].slice(0, 3);
    const unscheduled = 'fixture_not_in_candidate_or_source';
    expect(tripsById.has(unscheduled)).toBe(false);
    const root = mkdtempSync(join(tmpdir(), 'join-d11-')); repos.push(root);
    mkdirSync(join(root, 'app/public/data'), { recursive: true });
    copyFileSync(committed, join(root, 'app/public/data/zet-trips.json'));
    const zip = sourceZip(known); const zipPath = join(root, 'source.zip'); writeFileSync(zipPath, zip);
    const manifest = { releaseId: `${index.feedVersion}-0123456789abcdef`, feedVersion: index.feedVersion, builtAt: index.builtAt,
      sourceZipSha256: createHash('sha256').update(zip).digest('hex'), motion: { tripsSha256: createHash('sha256').update(readFileSync(committed)).digest('hex') } };
    writeFileSync(join(root, 'app/public/data/transit-release.json'), JSON.stringify(manifest));
    const framesDir = join(root, 'frames'); mkdirSync(framesDir);
    const nowIso = new Date(Date.parse(index.builtAt) + 12 * 60_000).toISOString(), end = Math.floor(Date.parse(nowIso) / 1000);
    for (let k = 0; k < 12; k++) {
      const at = end - 5 - (11 - k) * 60;
      const entity = [...known.flatMap((trip, t) => Array.from({ length: 4 }, (_, i) => vehicle(`v${t}-${i}`, trip, String(6 + t), at - 3))),
        ...(k < 2 ? [vehicle('ghost', unscheduled, '7', at - 3)] : [])];
      writeFileSync(join(framesDir, `${at}.pb`), Gtfs.transit_realtime.FeedMessage.encode(Gtfs.transit_realtime.FeedMessage.fromObject({ header: { gtfsRealtimeVersion: '2.0', timestamp: at }, entity })).finish());
    }
    const args = ['--source', zipPath, '--frames', framesDir, '--now', nowIso, '--report', 'r.json'];
    // First activation: no git work tree, so no deployed release to compare with.
    const firstRun = await run(args, { root });
    expect(firstRun).toMatchObject({ code: 0, report: { outcome: 'pass', deployed: null, eligible: 144, joined: 144, sourceArchive: manifest.sourceZipSha256,
      sourceUnscheduled: { reports: 2, trips: [{ trip: unscheduled, reports: 2 }] } } });
    // A clone whose HEAD carries a release: compared, equal, still a pass.
    const git = (...a: string[]) => execFileSync('git', ['-C', root, ...a], { stdio: 'pipe' });
    git('init', '-q'); git('add', 'app/public/data'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'deployed');
    const compared = await run(args, { root });
    expect(compared).toMatchObject({ code: 0, report: { outcome: 'pass', deployed: { releaseId: manifest.releaseId, joined: 144, share: 1 } } });
    // Another archive than the candidate's own is a usage error, never a verdict.
    writeFileSync(zipPath, sourceZip([...known, 'extra']));
    expect(await run(args, { root })).toMatchObject({ code: 2, report: { outcome: 'usage', reason: 'source-archive-is-not-the-candidates' } });
  });
});

