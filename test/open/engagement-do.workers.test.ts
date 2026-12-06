// MetricsDO's engagement store on real SQLite: one count per token and
// milestone whatever arrives twice, at once or out of order; the opening hour
// as the bucket; nothing half written; the nonce table cleaned by the alarm
// alone; the daily cap's meter; and the folded per-surface read.
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ENGAGEMENT_TOKEN_TTL_MS, ENGAGEMENT_VISIBLE_MS, type EngagementClaims, type EngagementCohort, type EngagementSurface } from '../../shared/engagement';
import { issueEngagementClaims, signEngagementToken } from '../../worker/engagement';
import type { Env } from '../../worker/env';
import { ENGAGEMENT_NONCE_COLUMNS, METRICS_SNAPSHOT_EXCLUDED_TABLES, MetricsDO, type MetricsDailyRow } from '../../worker/metrics-do';
import { zagrebDayHour } from '../../worker/metrics';

const testEnv = env as unknown as Env;

// Years ahead of the real clock: every alarm armed here lies in the future, so
// miniflare never fires one on its own mid-test; runDurableObjectAlarm does.
const T0 = Date.parse('2030-01-15T09:00:00Z');

let seq = 0;
/** One object per test: the clock seam and the alarm of one test never reach the next. */
function fresh(): DurableObjectStub<MetricsDO> {
  const namespace = testEnv.METRICS_DO as DurableObjectNamespace<MetricsDO>;
  return namespace.get(namespace.idFromName(`engagement-test-${++seq}`));
}

async function pinClock(stub: DurableObjectStub<MetricsDO>, ms: number): Promise<void> {
  await runInDurableObject(stub, (instance: MetricsDO) => {
    instance.clock = () => ms;
  });
}

async function token(
  issuedAt: number,
  surface: EngagementSurface = 'statistika',
  cohort: EngagementCohort = 'public',
): Promise<{ token: string; claims: EngagementClaims }> {
  const claims = issueEngagementClaims(surface, cohort, issuedAt);
  return { token: await signEngagementToken(testEnv, claims), claims };
}

const nonceRows = (stub: DurableObjectStub<MetricsDO>) =>
  runInDurableObject(stub, (_i: MetricsDO, state) =>
    state.storage.sql.exec<{ nonce_hash: string; milestone_bits: number; expires_at: number }>('SELECT * FROM engagement_nonces').toArray(),
  );
const armedAlarm = (stub: DurableObjectStub<MetricsDO>) => runInDurableObject(stub, (_i: MetricsDO, state) => state.storage.getAlarm());

function count(rows: MetricsDailyRow[], event: string, dim1: string, dim2: string): number {
  return rows.filter((r) => r.event === event && r.dim1 === dim1 && r.dim2 === dim2).reduce((s, r) => s + r.count, 0);
}

describe('MetricsDO engagement schema', () => {
  it('keeps only the nonce hash, the milestone bits and the expiry, with no rowid', async () => {
    const stub = fresh();
    const { columns, rowid } = await runInDurableObject(stub, (_i: MetricsDO, state) => {
      const columns = state.storage.sql.exec<{ name: string }>('PRAGMA table_info(engagement_nonces)').toArray().map((c) => c.name);
      let rowid = true;
      try {
        state.storage.sql.exec('SELECT rowid FROM engagement_nonces').toArray();
      } catch {
        rowid = false;
      }
      return { columns, rowid };
    });
    expect(columns).toEqual([...ENGAGEMENT_NONCE_COLUMNS]);
    expect(rowid).toBe(false);
    expect([...METRICS_SNAPSHOT_EXCLUDED_TABLES]).toEqual(['engagement_nonces']);
  });

  it('stores a hash, never the nonce or anything else from the token', async () => {
    const stub = fresh();
    const t = await token(T0);
    await pinClock(stub, T0 + ENGAGEMENT_VISIBLE_MS);
    expect(await stub.recordEngagement(t.token, 'visible')).toBe('recorded');
    const [row] = await nonceRows(stub);
    expect(row!.nonce_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(t.claims.nonce);
    expect(row).toEqual({ nonce_hash: row!.nonce_hash, milestone_bits: 1, expires_at: t.claims.expiresAt });
  });
});

describe('MetricsDO.recordEngagement', () => {
  it('counts a milestone once per token, however often it arrives', async () => {
    const stub = fresh();
    const t = await token(T0);
    await pinClock(stub, T0 + 11_000);
    expect(await stub.recordEngagement(t.token, 'visible')).toBe('recorded');
    expect(await stub.recordEngagement(t.token, 'visible')).toBe('duplicate');
    const rows = await stub.query('2030-01-01');
    expect(count(rows, 'page_visible', 'statistika', 'public')).toBe(1);
    expect(count(rows, 'page_engaged', 'statistika', 'public')).toBe(0);
  });

  it('counts once when the same milestone arrives concurrently', async () => {
    const stub = fresh();
    const t = await token(T0, 'statistika');
    await pinClock(stub, T0 + 11_000);
    const results = await Promise.all(Array.from({ length: 8 }, () => stub.recordEngagement(t.token, 'engaged')));
    expect(results.filter((r) => r === 'recorded')).toHaveLength(1);
    expect(results.filter((r) => r === 'duplicate')).toHaveLength(7);
    const rows = await stub.query('2030-01-01');
    expect(count(rows, 'page_visible', 'statistika', 'public')).toBe(1);
    expect(count(rows, 'page_engaged', 'statistika', 'public')).toBe(1);
  });

  it('an engaged that arrives first implies visible, and neither counts again', async () => {
    const stub = fresh();
    const t = await token(T0, 'dashboard', 'public');
    await pinClock(stub, T0 + 11_000);
    expect(await stub.recordEngagement(t.token, 'engaged')).toBe('recorded');
    expect(await stub.recordEngagement(t.token, 'visible')).toBe('duplicate');
    expect(await stub.recordEngagement(t.token, 'engaged')).toBe('duplicate');
    const rows = await stub.query('2030-01-01');
    expect(count(rows, 'page_visible', 'dashboard', 'public')).toBe(1);
    expect(count(rows, 'page_engaged', 'dashboard', 'public')).toBe(1);
    expect((await nonceRows(stub))[0]!.milestone_bits).toBe(3);
  });

  it('visible then engaged adds only the engaged count', async () => {
    const stub = fresh();
    const t = await token(T0, 'sources');
    await pinClock(stub, T0 + 11_000);
    expect(await stub.recordEngagement(t.token, 'visible')).toBe('recorded');
    expect(await stub.recordEngagement(t.token, 'engaged')).toBe('recorded');
    const rows = await stub.query('2030-01-01');
    expect(count(rows, 'page_visible', 'sources', 'public')).toBe(1);
    expect(count(rows, 'page_engaged', 'sources', 'public')).toBe(1);
  });

  it('buckets by the Zagreb hour the token was opened, not delivered: midnight cannot move it', async () => {
    const stub = fresh();
    const opened = Date.parse('2030-01-15T22:59:55Z'); // 23:59:55 in Zagreb (CET)
    const t = await token(opened, 'proposal');
    await pinClock(stub, opened + 11_000); // 00:00:06 the next Zagreb day
    expect(await stub.recordEngagement(t.token, 'visible')).toBe('recorded');
    await pinClock(stub, opened + 600_000); // ten minutes later, still inside the token's life
    expect(await stub.recordEngagement(t.token, 'engaged')).toBe('recorded');
    const rows = (await stub.query('2030-01-01')).filter((r) => r.event.startsWith('page_'));
    expect(rows.map((r) => [r.day, r.hour, r.event])).toEqual([
      ['2030-01-15', 23, 'page_engaged'],
      ['2030-01-15', 23, 'page_visible'],
    ]);
  });

  it('judges the window on its own clock and refuses what the Worker would refuse', async () => {
    const stub = fresh();
    const t = await token(T0);
    await pinClock(stub, T0 + ENGAGEMENT_VISIBLE_MS - 1);
    expect(await stub.recordEngagement(t.token, 'visible')).toBe('too-early');
    await pinClock(stub, t.claims.expiresAt);
    expect(await stub.recordEngagement(t.token, 'visible')).toBe('expired');
    await pinClock(stub, T0 + 11_000);
    const [payload, mac] = t.token.split('.') as [string, string];
    expect(await stub.recordEngagement(`${payload}.${mac.slice(1)}A`, 'visible')).toBe('invalid');
    expect(await stub.recordEngagement(t.token, 'scrolled')).toBe('invalid');
    expect(await stub.recordEngagement('', 'visible')).toBe('invalid');
    expect((await stub.query('2030-01-01')).filter((r) => r.event.startsWith('page_'))).toEqual([]);
    expect(await nonceRows(stub)).toEqual([]);
  });

  it('writes nothing at all when the transaction fails, and counts once when retried', async () => {
    const stub = fresh();
    const t = await token(T0, 'privacy');
    await pinClock(stub, T0 + 11_000);
    await runInDurableObject(stub, async (instance: MetricsDO, state) => {
      // Fails the counter insert only: the nonce row has been written by then, inside the same transaction.
      state.storage.sql.exec(
        `CREATE TRIGGER fail_page_counter BEFORE INSERT ON metrics_hourly WHEN NEW.event = 'page_engaged'
         BEGIN SELECT RAISE(ABORT, 'injected'); END`,
      );
      await expect(instance.recordEngagement(t.token, 'engaged')).rejects.toThrow();
      expect(state.storage.sql.exec('SELECT COUNT(*) AS n FROM engagement_nonces').one().n).toBe(0);
      expect(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM metrics_hourly WHERE event LIKE 'page_%'`).one().n).toBe(0);
      state.storage.sql.exec('DROP TRIGGER fail_page_counter');
    });
    expect(await stub.recordEngagement(t.token, 'engaged')).toBe('recorded');
    const rows = await stub.query('2030-01-01');
    expect(count(rows, 'page_visible', 'privacy', 'public')).toBe(1);
    expect(count(rows, 'page_engaged', 'privacy', 'public')).toBe(1);
  });

  it('is the only way in: recordBatch drops the engagement events', async () => {
    const stub = fresh();
    const { day, hour } = zagrebDayHour(new Date());
    const result = await stub.recordBatch([
      { day, hour, event: 'page_visible', dim1: 'statistika', dim2: 'public', count: 50 },
      { day, hour, event: 'page_engaged', dim1: 'statistika', dim2: 'public', count: 1 },
      { day, hour, event: 'static_watch', dim1: 'current', dim2: '', count: 1 },
    ]);
    expect(result).toEqual({ stored: 1, dropped: 2, repeated: 0 });
    const rows = await stub.query('2000-01-01');
    expect(rows.map((r) => r.event)).toEqual(['static_watch']);
  });

  it('a failed transaction costs the meter nothing; a recorded one costs what it wrote', async () => {
    const stub = fresh();
    const t = await token(T0, 'about');
    await pinClock(stub, T0 + 11_000);
    await runInDurableObject(stub, async (instance: MetricsDO, state) => {
      state.storage.sql.exec(
        `CREATE TRIGGER fail_page_counter BEFORE INSERT ON metrics_hourly WHEN NEW.event = 'page_visible'
         BEGIN SELECT RAISE(ABORT, 'injected'); END`,
      );
      await expect(instance.recordEngagement(t.token, 'visible')).rejects.toThrow();
      state.storage.sql.exec('DROP TRIGGER fail_page_counter');
    });
    expect((await stub.engagementMeter()).rows).toBe(0);
    expect(await stub.recordEngagement(t.token, 'visible')).toBe('recorded');
    const meter = await stub.engagementMeter();
    // A nonce row (and its expiry index entry), a counter cell and the meter row itself.
    expect(meter.rows).toBeGreaterThanOrEqual(3);
    expect(meter.rows).toBeLessThanOrEqual(5);
    expect(meter.day).toBe(zagrebDayHour(new Date(T0 + 11_000)).day);
    // The meter survives an eviction: a fresh instance reads it from meta.
    const stored = await runInDurableObject(stub, (_i: MetricsDO, state) =>
      JSON.parse(state.storage.sql.exec<{ value: string }>(`SELECT value FROM meta WHERE key = 'engagementMeter'`).one().value) as { day: string; rows: number },
    );
    expect(stored.day).toBe(meter.day);
    expect(stored.rows).toBe(meter.rows);
  });
});

describe('MetricsDO engagement cleanup alarm', () => {
  it('arms at the earliest expiry before the nonce is written, never postpones it, and empties the table when idle', async () => {
    const stub = fresh();
    // Every token lives ENGAGEMENT_TOKEN_TTL_MS from its issue: an earlier issue is an earlier expiry.
    const a = await token(T0, 'statistika', 'public');
    const b = await token(T0 + 60_000 - ENGAGEMENT_TOKEN_TTL_MS, 'dashboard', 'public');
    const c = await token(T0 + 30_000 - ENGAGEMENT_TOKEN_TTL_MS, 'dashboard', 'public');
    await pinClock(stub, T0 + 11_000);

    expect(await stub.recordEngagement(a.token, 'visible')).toBe('recorded');
    expect(await armedAlarm(stub)).toBe(a.claims.expiresAt);
    expect(await stub.recordEngagement(b.token, 'visible')).toBe('recorded');
    expect(await armedAlarm(stub)).toBe(T0 + 60_000);
    // Later expiries, at once: none of them may raise the alarm.
    const later = await Promise.all([1, 2, 3].map((i) => token(T0 + 120_000 + i - ENGAGEMENT_TOKEN_TTL_MS, 'statistika', 'public')));
    await Promise.all(later.map((t) => stub.recordEngagement(t.token, 'visible')));
    expect(await armedAlarm(stub)).toBe(T0 + 60_000);
    expect(await stub.recordEngagement(c.token, 'engaged')).toBe('recorded');
    expect(await armedAlarm(stub)).toBe(T0 + 30_000);
    expect(await nonceRows(stub)).toHaveLength(6);

    // c has expired: the alarm removes it alone and rearms at the next expiry.
    await pinClock(stub, T0 + 30_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await nonceRows(stub)).map((r) => r.expires_at).sort()).toEqual(
      [T0 + 60_000, T0 + 120_001, T0 + 120_002, T0 + 120_003, a.claims.expiresAt].sort(),
    );
    expect(await armedAlarm(stub)).toBe(T0 + 60_000);

    // With no further request, the alarm chain alone empties the table and stops.
    for (const at of [T0 + 60_000, T0 + 120_003, a.claims.expiresAt]) {
      await pinClock(stub, at);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
    }
    expect(await nonceRows(stub)).toEqual([]);
    expect(await armedAlarm(stub)).toBeNull();
    // The counts stay: the alarm only forgets nonces.
    const rows = await stub.query('2030-01-01');
    expect(count(rows, 'page_visible', 'statistika', 'public')).toBe(4);
    expect(count(rows, 'page_visible', 'dashboard', 'public')).toBe(2);
  });

  it('a replayed token after cleanup is expired, never counted again', async () => {
    const stub = fresh();
    const t = await token(T0);
    await pinClock(stub, T0 + 11_000);
    expect(await stub.recordEngagement(t.token, 'visible')).toBe('recorded');
    await pinClock(stub, t.claims.expiresAt);
    await runDurableObjectAlarm(stub);
    expect(await nonceRows(stub)).toEqual([]);
    expect(await stub.recordEngagement(t.token, 'visible')).toBe('expired');
    expect(count(await stub.query('2030-01-01'), 'page_visible', 'statistika', 'public')).toBe(1);
  });
});

describe('MetricsDO engagement: the W0 inert seam and the one queue', () => {
  const pageCount = (state: DurableObjectState) =>
    state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM metrics_hourly WHERE event LIKE 'page_%'`).one().n;
  const nonceCount = (state: DurableObjectState) =>
    state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM engagement_nonces').one().n;

  it('a call already past its entry check when the instance turns inert writes no nonce, no counter and no alarm', async () => {
    const stub = fresh();
    const t = await token(T0);
    await pinClock(stub, T0 + 11_000);
    const outcome = await runInDurableObject(stub, async (instance: MetricsDO, state) => {
      let inert = false;
      instance.engagementInertSeam = () => inert;
      const pending = instance.recordEngagement(t.token, 'engaged');
      // recordEngagement has passed its entry check and is now awaiting its token's crypto.
      inert = true;
      const result = await pending;
      return { result, nonces: nonceCount(state), pages: pageCount(state), alarm: await state.storage.getAlarm() };
    });
    expect(outcome).toEqual({ result: 'unavailable', nonces: 0, pages: 0, alarm: null });
  });

  it('whichever check first finds the instance inert, nothing is counted and no nonce is kept', async () => {
    const results: string[] = [];
    for (let k = 0; k < 12; k++) {
      const stub = fresh();
      const t = await token(T0, 'privacy');
      await pinClock(stub, T0 + 11_000);
      const outcome = await runInDurableObject(stub, async (instance: MetricsDO, state) => {
        // Answers false for the first k checks, then true: inert from check k + 1 on, wherever that falls.
        let checks = 0;
        instance.engagementInertSeam = () => ++checks > k;
        const result = await instance.recordEngagement(t.token, 'engaged');
        instance.engagementInertSeam = () => false;
        return { result, nonces: nonceCount(state), pages: pageCount(state), alarm: await state.storage.getAlarm() };
      });
      results.push(outcome.result);
      if (outcome.result === 'recorded') break;
      expect(outcome.result, `inert from check ${k + 1}`).toBe('unavailable');
      expect(outcome.nonces, `inert from check ${k + 1}`).toBe(0);
      expect(outcome.pages, `inert from check ${k + 1}`).toBe(0);
      // At most this token's own expiry, written before the flip; never anything else.
      expect([null, t.claims.expiresAt], `inert from check ${k + 1}`).toContain(outcome.alarm);
    }
    expect(results[results.length - 1]).toBe('recorded');
    // Entry, after the crypto, the queued step, before and after the alarm read, after the alarm write, the transaction.
    expect(results.length).toBeGreaterThanOrEqual(7);
  });

  it('an alarm whose queued step finds the instance inert deletes nothing and rearms nothing', async () => {
    const stub = fresh();
    const outcome = await runInDurableObject(stub, async (instance: MetricsDO, state) => {
      const insert = (hash: string, expiresAt: number) =>
        state.storage.sql.exec('INSERT INTO engagement_nonces (nonce_hash, milestone_bits, expires_at) VALUES (?, 1, ?)', hash, expiresAt);
      insert('a'.repeat(64), T0);
      insert('b'.repeat(64), T0 + 60_000);
      instance.clock = () => T0 + 30_000;
      let inert = false;
      instance.engagementInertSeam = () => inert;
      const running = instance.alarm();
      // alarm() has queued its step; the step has not started yet.
      inert = true;
      await running;
      const whileInert = { nonces: nonceCount(state), alarm: await state.storage.getAlarm() };
      // The control: the same alarm on a live instance does delete and rearm.
      inert = false;
      await instance.alarm();
      const live = { nonces: nonceCount(state), alarm: await state.storage.getAlarm() };
      return { whileInert, live };
    });
    expect(outcome.whileInert).toEqual({ nonces: 2, alarm: null });
    expect(outcome.live).toEqual({ nonces: 1, alarm: T0 + 60_000 });
  });

  it('a record racing the alarm that fires under it is never left without an alarm', async () => {
    // Without one queue for the whole step, a record could read the earlier alarm, skip arming its own, and insert its
    // row after that alarm had cleaned up and rearmed for nothing: a nonce row with no alarm. This does not force that
    // interleaving (the runtime picks one); it asserts the invariant every interleaving must keep, a few times over.
    for (let i = 0; i < 4; i++) {
      const stub = fresh();
      const early = await token(T0 + 30_000 - ENGAGEMENT_TOKEN_TTL_MS, 'dashboard', 'public');
      const late = await token(T0 + 15_000, 'statistika', 'public');
      await pinClock(stub, T0 + 25_000);
      expect(await stub.recordEngagement(early.token, 'visible')).toBe('recorded');
      expect(await armedAlarm(stub)).toBe(T0 + 30_000);
      // `early` has expired, `late` is live: the alarm and the record now race.
      await pinClock(stub, T0 + 30_000);
      const [result] = await Promise.all([stub.recordEngagement(late.token, 'visible'), runDurableObjectAlarm(stub)]);
      expect(result).toBe('recorded');
      expect((await nonceRows(stub)).map((r) => r.expires_at)).toEqual([late.claims.expiresAt]);
      expect(await armedAlarm(stub)).toBe(late.claims.expiresAt);
    }
  });
});

describe('MetricsDO.usageCells', () => {
  it('folds the public openings per day and surface, ignores rows of the retired session cohorts, and holds no nonce', async () => {
    const stub = fresh();
    await runInDurableObject(stub, (_i: MetricsDO, state) => {
      const put = (event: string, dim1: string, dim2: string, n: number) =>
        state.storage.sql.exec('INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES (?, ?, ?, ?, ?, ?)', '2030-01-15', 10, event, dim1, dim2, n);
      put('page_visible', 'statistika', 'public', 42);
      put('page_engaged', 'statistika', 'public', 17);
      put('page_visible', 'dashboard', 'session-venue', 12);
      put('page_visible', 'dashboard', 'session-evaluation', 3);
      put('session_start', 'kiosk', 'donji-grad', 30);
    });
    const usage = await stub.usageCells('2030-01-01');
    expect(usage.cells.map((c) => [c.event, c.dim1, c.hour, c.count])).toEqual([
      ['page_engaged', 'statistika', '', 15],
      ['page_visible', 'statistika', '', 40],
    ]);
    expect(usage.pausedDay).toBeNull();
    expect(JSON.stringify(usage)).not.toContain('session');
    expect(JSON.stringify(usage)).not.toMatch(/nonce|[0-9a-f]{64}/);
    await expect(runInDurableObject(stub, (instance: MetricsDO) => instance.usageCells('bad'))).rejects.toThrow();
  });
});
