// /stats: the Access gate on the route (worker/routes/stats.ts), and what
// MetricsDO.fetch answers behind it (worker/stats/serve.ts serveMetrics). The
// cases keep the old seam names (loadSummary, loadPage, ...); call() hands them
// to serveMetrics in process as its store and evidence reads, and a store read
// left out goes to the real MetricsDO singleton, as production does.
import { SELF, createExecutionContext, env, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { FORECAST_METHOD, type ForecastAccuracy, type ForecastMode } from '../../shared/forecast-measurement';
import type { Env } from '../../worker/env';
import { metricsStub } from '../../worker/metrics';
import type { MetricsDO } from '../../worker/metrics-do';
import { observationOf, rowKey, summarizeRows, type MetricsDailyRow, type MetricsRowKey, type MetricsRowPage, type MetricsSummary, type ObservationRecord } from '../../worker/metrics-rows';
import { handleStats } from '../../worker/routes/stats';
import { JOIN_FAULT_UNKNOWN_SHARE, type DeparturesRead, type MaintenanceRead } from '../../worker/stats/ops';
import type { TwinTables } from '../../worker/stats/page';
import { MAINTENANCE_STATUS_KEY, serveMetrics, type MetricsSource } from '../../worker/stats/serve';
import { STALE_INDEX_SHARE } from '../../worker/do/twin-do';

const testEnv = env as unknown as Env;
const NOW = () => new Date('2026-09-11T10:00:00Z');

/** The seams the cases name: the gate, the store reads and the evidence reads. */
interface StatsDeps {
  verify?: (env: Env, request: Request) => Promise<boolean>;
  loadSummary?: (env: Env, since: string, until: string) => Promise<MetricsSummary>;
  loadPage?: (env: Env, since: string, until: string, after: MetricsRowKey | null) => Promise<MetricsRowPage>;
  loadObservation?: (env: Env, since: string, until: string) => Promise<ObservationRecord>;
  loadTwin?: (env: Env) => Promise<TwinTables | null>;
  loadHealth?: (env: Env) => Promise<{ status: number; body: unknown } | null>;
  loadMaintenance?: (env: Env) => Promise<MaintenanceRead>;
  loadDepartures?: (env: Env, nowMs: number) => Promise<DeparturesRead>;
  loadForecastAccuracy?: (env: Env, mode: ForecastMode, since: string, until: string) => Promise<ForecastAccuracy>;
  now?: () => Date;
}

const ROWS: MetricsDailyRow[] = [
  { day: '2026-09-10', hour: 10, event: 'page_visible', dim1: 'dashboard', dim2: 'public', count: 3 },
  { day: '2026-09-10', hour: 10, event: 'page_visible', dim1: 'statistika', dim2: 'public', count: 23 },
  { day: '2026-09-10', hour: 12, event: 'source_fetch', dim1: 'zet-rt', dim2: 'ok', count: 1 },
];

const keyText = (k: MetricsRowKey): string => `${k.day}|${String(k.hour).padStart(2, '0')}|${k.event}|${k.dim1}|${k.dim2}`;

/** The two store seams over rows in hand, as MetricsDO answers them; pages of `pageSize`. */
function seams(rows: readonly MetricsDailyRow[], pageSize = 2): Pick<StatsDeps, 'loadSummary' | 'loadPage'> {
  const sorted = [...rows].sort((a, b) => (keyText(a) < keyText(b) ? -1 : 1));
  return {
    loadSummary: async (_env, since, until) => summarizeRows(rows, since, until),
    loadPage: async (_env, since, until, after) => {
      const window = sorted.filter((r) => r.day >= since && r.day <= until);
      const start = after === null ? 0 : window.findIndex((r) => keyText(r) === keyText(after)) + 1;
      const page = window.slice(start, start + pageSize);
      return { rows: page, next: start + pageSize < window.length ? rowKey(page[page.length - 1]) : null };
    },
  };
}

/** The route's deps for a case: the gate as given, the forward answered by serveMetrics over the case's seams. */
function routeDeps(d: StatsDeps) {
  const real = () => metricsStub(testEnv);
  const source: MetricsSource = {
    summary: (since, until) => (d.loadSummary ? d.loadSummary(testEnv, since, until) : real().summary(since, until)),
    page: (since, until, after) => (d.loadPage ? d.loadPage(testEnv, since, until, after) : real().page(since, until, after)),
    observationHours: (since, until) => (d.loadObservation ? d.loadObservation(testEnv, since, until) : real().observationHours(since, until)),
    totals: (since, events, byDay) => real().totals(since, events, byDay),
    usageCells: (since) => real().usageCells(since),
    engagementMeter: () => real().engagementMeter(),
    importLegacy: async () => {
      throw new Error('not under /stats');
    },
  };
  return {
    verify: d.verify,
    forward: (e: Env, request: Request) => serveMetrics(request, e, {
      source,
      loadTwin: d.loadTwin,
      loadHealth: d.loadHealth,
      loadMaintenance: d.loadMaintenance,
      loadDepartures: d.loadDepartures,
      loadForecastAccuracy: d.loadForecastAccuracy,
      now: d.now,
    }),
  };
}

const allow = async () => true;
const deny = async () => false;
const STORE = seams(ROWS);

async function call(path: string, deps: StatsDeps, init: RequestInit = {}) {
  const request = new Request(`https://zagreb.aningfilm.hr${path}`, init);
  return handleStats(request, testEnv, createExecutionContext(), new URL(request.url), routeDeps(deps));
}

async function expectNotFound(response: Response | null): Promise<void> {
  expect(response).not.toBeNull();
  expect(response!.status).toBe(404);
  expect(response!.headers.get('cache-control')).toBe('no-store');
  expect(response!.headers.get('x-robots-tag')).toBe('noindex');
  await expect(response!.json()).resolves.toEqual({ error: 'not-found' });
}

const fail = async (): Promise<never> => {
  throw new Error('do-unavailable');
};

describe('/stats access control', () => {
  it('404s every /stats path when the verifier says no', async () => {
    for (const path of ['/stats', '/stats/data.json', '/stats/export.csv', '/stats/grad.csv', '/stats/forecasts.json', '/stats/anything']) {
      await expectNotFound(await call(path, { verify: deny, ...STORE, now: NOW }));
    }
  });

  it('404s unknown paths, the retired grad.csv and non-GET even when verified', async () => {
    await expectNotFound(await call('/stats/admin', { verify: allow, ...STORE, now: NOW }));
    await expectNotFound(await call('/stats/grad.csv?days=30', { verify: allow, ...STORE, now: NOW }));
    await expectNotFound(await call('/stats', { verify: allow, ...STORE, now: NOW }, { method: 'POST' }));
  });

  it('404s when the store throws before anything is sent (an ops problem is not information for the caller)', async () => {
    await expectNotFound(await call('/stats', { verify: allow, now: NOW, ...STORE, loadSummary: fail, loadTwin: async () => null }));
    await expectNotFound(await call('/stats/data.json', { verify: allow, now: NOW, ...STORE, loadPage: fail }));
    await expectNotFound(await call('/stats/export.csv', { verify: allow, now: NOW, ...STORE, loadPage: fail }));
  });

  it('cuts the stream off when a later page fails, instead of ending a partial export cleanly', async () => {
    const pages = seams(ROWS, 1);
    let calls = 0;
    const loadPage: StatsDeps['loadPage'] = async (e, since, until, after) => {
      calls += 1;
      if (calls === 2) throw new Error('do-unavailable');
      return pages.loadPage!(e, since, until, after);
    };
    const json = (await call('/stats/data.json?days=30', { verify: allow, now: NOW, ...STORE, loadPage }))!;
    expect(json.status).toBe(200);
    await expect(json.text()).rejects.toThrow();
    calls = 0;
    const csv = (await call('/stats/export.csv?days=30', { verify: allow, now: NOW, ...STORE, loadPage }))!;
    expect(csv.status).toBe(200);
    await expect(csv.text()).rejects.toThrow();
  });

  it('404s through the real Worker with no Access vars set', async () => {
    const response = await SELF.fetch('https://zagreb.aningfilm.hr/stats');
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'not-found' });
  });

  it('404s when MetricsDO cannot be reached, and when it answers anything but 200', async () => {
    const request = (path: string) => new Request(`https://zagreb.aningfilm.hr${path}`);
    const unreachable = await handleStats(request('/stats'), testEnv, createExecutionContext(), new URL(request('/stats').url), { verify: allow, forward: fail });
    await expectNotFound(unreachable);
    const busy = await handleStats(request('/stats'), testEnv, createExecutionContext(), new URL(request('/stats').url), {
      verify: allow, forward: async () => new Response('{"error":"unavailable"}', { status: 503 }),
    });
    await expectNotFound(busy);
  });

  it('forwards a verified request to the real MetricsDO.fetch by default', async () => {
    const request = new Request('https://zagreb.aningfilm.hr/stats/data.json?days=7');
    const response = await handleStats(request, testEnv, createExecutionContext(), new URL(request.url), { verify: allow });
    expect(response!.status).toBe(200);
    await expect(response!.json()).resolves.toMatchObject({ days: 7, complete: true });
  });

  it('returns null for paths outside /stats so the dispatcher moves on', async () => {
    expect(await call('/o-aplikaciji/', { verify: allow, ...STORE, now: NOW })).toBeNull();
  });
});

describe('/stats with a verified caller', () => {
  it('renders the page with raw counts and a 7-day window in Zagreb days', async () => {
    const response = await call('/stats?days=7', { verify: allow, ...STORE, loadTwin: async () => null, now: NOW });
    expect(response!.status).toBe(200);
    expect(response!.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response!.headers.get('cache-control')).toBe('no-store');
    const html = await response!.text();
    expect(html).toContain('7 dana do 2026-09-11 · od 2026-09-05');
    expect(html).toContain('>23<');
    expect(html).not.toContain('<script');
  });

  it('counts the window in calendar days across a DST change', async () => {
    // Mon 30 March 2026, 00:30 CEST: the day before had 23 hours.
    const html = await (await call('/stats?days=2', { verify: allow, ...STORE, loadTwin: async () => null, now: () => new Date('2026-03-29T22:30:00Z') }))!.text();
    expect(html).toContain('2 dana do 2026-03-30 · od 2026-03-29');
  });

  it('clamps ?days= to 1..365 and defaults to 90', async () => {
    const deps = { verify: allow, ...STORE, loadTwin: async () => null, now: NOW };
    const big = await (await call('/stats?days=9999', deps))!.text();
    expect(big).toContain('365 dana');
    const bad = await (await call('/stats?days=abc', deps))!.text();
    expect(bad).toContain('90 dana do 2026-09-11 · od 2026-06-14');
    const defaultPage = await (await call('/stats', deps))!.text();
    expect(defaultPage).toContain('90 dana do 2026-09-11 · od 2026-06-14');
    expect(defaultPage).toContain('href="/stats/data.json?days=90"');
    const zero = await (await call('/stats?days=0', deps))!.text();
    expect(zero).toContain('1 dana');
  });

  it('serves data.json with the window, the raw rows across pages, and the additive fields', async () => {
    const response = await call('/stats/data.json?days=30', { verify: allow, ...STORE, now: NOW });
    expect(response!.status).toBe(200);
    expect(response!.headers.get('content-type')).toBe('application/json; charset=utf-8');
    const body = (await response!.json()) as Record<string, unknown> & { rows: MetricsDailyRow[] };
    expect(body).toMatchObject({ days: 30, since: '2026-08-13', today: '2026-09-11', timeZone: 'Europe/Zagreb' });
    expect(body.rows).toEqual(ROWS);
    expect(body).toMatchObject({
      generatedAt: '2026-09-11T10:00:00.000Z',
      provisional: { day: '2026-09-11', hour: 12 },
      consistency: 'paged-as-read',
      measurementVersions: { twin_hindsight: 'legacy-v0-mixed-mode-feed-clock', twin_hindsight_sign: 'legacy-v0-mixed-mode-feed-clock' },
      coverage: { firstDay: '2026-09-10', lastDay: '2026-09-10', days: ['2026-09-10'], dayCount: 1, rowCount: 3 },
      complete: true,
    });
  });

  it('offers issued forecasts separately, with tram as the default mode and no mixed option', async () => {
    const deps: StatsDeps = { verify: allow, now: NOW, loadForecastAccuracy: async (_env, mode, sinceDay, untilDay) =>
      ({ mode, sinceDay, untilDay, measurementVersion: FORECAST_METHOD, daysWithEvidence: [], cells: [] }) as unknown as ForecastAccuracy };
    const tram = await call('/stats/forecasts.json?days=7', deps);
    await expect(tram!.json()).resolves.toMatchObject({ mode: 'tram', sinceDay: '2026-09-05', untilDay: '2026-09-11' });
    const bus = await call('/stats/forecasts.json?mode=bus', deps);
    await expect(bus!.json()).resolves.toMatchObject({ mode: 'bus' });
    await expectNotFound(await call('/stats/forecasts.json?mode=all', deps));
  });

  it('serves export.csv raw as an attachment', async () => {
    const raw = await call('/stats/export.csv?days=30', { verify: allow, ...STORE, now: NOW });
    expect(raw!.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(raw!.headers.get('content-disposition')).toBe('attachment; filename="vidikovac-brojaci-2026-08-13-2026-09-11.csv"');
    expect(raw!.headers.get('x-stats-provisional-day')).toBe('2026-09-11');
    expect(raw!.headers.get('x-stats-provisional-hour')).toBe('12');
    expect(raw!.headers.get('x-stats-consistency')).toBe('paged-as-read');
    const rawText = await raw!.text();
    expect(rawText).toBe(
      'day,hour,event,dim1,dim2,count\r\n' +
        '2026-09-10,10,page_visible,dashboard,public,3\r\n' +
        '2026-09-10,10,page_visible,statistika,public,23\r\n' +
        '2026-09-10,12,source_fetch,zet-rt,ok,1\r\n',
    );
  });
});

// The production loaders over the real MetricsDO, with more rows than the old
// 50 000 cap: the oldest day has to reach the page and both raw exports.
describe('/stats over the real store, past the old cap', () => {
  beforeEach(async () => {
    // Each case uses the real singleton; the Worker pool keeps its local
    // storage across tests in this file, so seed each case from an empty table.
    await runInDurableObject(metricsStub(testEnv), (_instance: MetricsDO, state) => {
      state.storage.sql.exec('DELETE FROM metrics_hourly');
    });
  });

  const ROWS_N = 60_000;
  const FIRST = '2025-01-01';
  const LAST = '2025-09-07';
  const AT = () => new Date('2025-09-30T10:00:00Z'); // days=365 reaches back to 2024-10-01

  async function write(): Promise<void> {
    await runInDurableObject(metricsStub(testEnv), (_instance: MetricsDO, state) => {
      state.storage.sql.exec(
        `INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count)
         WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM seq WHERE i < ${ROWS_N - 1})
         SELECT date('${FIRST}', '+' || (i / 240) || ' days'), (i / 10) % 24,
                CASE WHEN i % 2 = 0 THEN 'page_visible' ELSE 'source_fetch' END, 'k' || (i % 10), 'public', (i % 97) + 1 FROM seq`,
      );
    });
  }

  function total(): number {
    let t = 0;
    for (let i = 0; i < ROWS_N; i++) t += (i % 97) + 1;
    return t;
  }

  const deps: StatsDeps = { verify: allow, loadTwin: async () => null, now: AT };

  it('the page sums and covers every stored day', async () => {
    await write();
    const html = await (await call('/stats?days=365', deps))!.text();
    expect(html).toContain(`Spremljeni retci postoje za 250 od 365 dana razdoblja, od ${FIRST} do ${LAST}`);
    expect(html).toMatch(new RegExp(`<th scope="row"><span class="nw">${FIRST}</span></th><td class="num">`));
    expect(html).toMatch(/<th scope="row"><span class="nw">2024-12-31<\/span><\/th><td class="dim" colspan="5">nedostupno: prije prvog spremljenog retka u razdoblju</);
  });

  it('data.json and export.csv carry all of them, oldest first', async () => {
    await write();
    const body = (await (await call('/stats/data.json?days=365', deps))!.json()) as { rows: MetricsDailyRow[]; coverage: { dayCount: number; rowCount: number }; complete: boolean };
    expect(body.rows).toHaveLength(ROWS_N);
    expect(body.rows[0]).toMatchObject({ day: FIRST, hour: 0 });
    expect(body.rows.reduce((t, r) => t + r.count, 0)).toBe(total());
    expect(body.coverage).toMatchObject({ dayCount: 250, rowCount: ROWS_N });
    expect(body.complete).toBe(true);

    const csv = await (await call('/stats/export.csv?days=365', deps))!.text();
    const lines = csv.trimEnd().split('\r\n');
    expect(lines).toHaveLength(ROWS_N + 1);
    expect(lines[1].startsWith(`${FIRST},0,`)).toBe(true);
  });

  it('streams SQLite BINARY Unicode key order across one-row pages with unchanged values', async () => {
    const expected = await runInDurableObject(metricsStub(testEnv), (_instance: MetricsDO, state) => {
      for (const [dim1, count] of [['\u{10000}', 17], ['\uE000', 29]] as const) {
        state.storage.sql.exec(
          `INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES (?, 1, 'source_fetch', ?, '', ?)`,
          FIRST, dim1, count,
        );
      }
      return {
        rows: state.storage.sql.exec<MetricsDailyRow>('SELECT * FROM metrics_hourly ORDER BY day, hour, event, dim1, dim2').toArray(),
        total: state.storage.sql.exec<{ total: number }>('SELECT SUM(count) AS total FROM metrics_hourly').toArray()[0].total,
      };
    });
    expect(expected.rows.map((r) => r.dim1)).toEqual(['\uE000', '\u{10000}']);
    const oneRowPages: StatsDeps = {
      ...deps,
      loadPage: (_env, since, until, after) => metricsStub(testEnv).page(since, until, after, 1),
    };
    const body = (await (await call('/stats/data.json?days=365', oneRowPages))!.json()) as { rows: MetricsDailyRow[]; complete: boolean };
    expect(body.complete).toBe(true);
    expect(body.rows).toEqual(expected.rows);
    expect(body.rows.reduce((sum, r) => sum + r.count, 0)).toBe(expected.total);
    const csv = await (await call('/stats/export.csv?days=365', oneRowPages))!.text();
    expect(csv).toBe(`day,hour,event,dim1,dim2,count\r\n${FIRST},1,source_fetch,\uE000,,29\r\n${FIRST},1,source_fetch,\u{10000},,17\r\n`);
  });
});

/** The status section's cards in page order, as (id, level). */
function cards(html: string): [string, string][] {
  return [...html.matchAll(/<li class="check lvl-([a-z]+)" id="provjera-([a-z]+)">/g)].map((m) => [m[2]!, m[1]!]);
}

describe('/stats: Stanje sustava', () => {
  const AT = () => new Date('2026-11-27T13:00:00Z'); // 14:00 Zagreb
  const nowMs = AT().getTime();
  const collector = {
    version: 1, deploymentId: 'v1', sampledAtMs: nowMs, state: 'backoff', requestInFlight: false, sequence: 9,
    lastAttemptAtMs: nowMs - 10_000, lastResponseAtMs: nowMs - 10_000, lastReceivedAtMs: nowMs - 40_000, lastHttpSuccessAtMs: nowMs - 40_000,
    lastHttpStatus: 429, lastAcquisitionOutcome: 'rate_limited', consecutiveFailures: 2, nextFetchAtMs: nowMs + 50_000,
    backoffUntilMs: nowMs + 50_000, retryAfterAtMs: null, lastObservedHeaderSec: nowMs / 1000 - 45, lastAcceptedHeaderSec: nowMs / 1000 - 45,
    lastGoodProcessingAtMs: nowMs - 40_000, lastPublishedAtMs: nowMs - 2_000, lastProcessingOutcome: 'aged', lastProcessingError: null,
    rawRecording: 'stored', receiptRecording: 'stored', recordingIssue: null, tripCount: 236, unknownTripCount: 236,
    acceptedDataAgeSeconds: 45, metadataInvalid: false, hindsightMethod: 'legacy-v0-mixed-mode-feed-clock',
  };
  const ready = { state: 'ready', deploymentId: 'v1' };
  const health = { deployment: { state: 'ready', expectedDeploymentId: 'v1', settleWithinSeconds: 360, twin: ready, metrics: ready, catalogue: ready }, collector };
  const hours: MetricsDailyRow[] = [];
  for (const day of ['2026-11-26', '2026-11-27']) {
    for (let h = 0; h < 24; h++) {
      hours.push({ day, hour: h, event: 'twin_acquisition', dim1: 'http_success', dim2: '200', count: 300 });
      hours.push({ day, hour: h, event: 'twin_processing', dim1: 'accepted', dim2: '', count: 250 });
    }
  }
  const RECENT = seams([{ day: '2026-11-26', hour: 10, event: 'page_visible', dim1: 'statistika', dim2: 'public', count: 4 }]);
  const evidence: StatsDeps = {
    verify: allow, ...RECENT, loadTwin: async () => null, now: AT,
    loadHealth: async () => ({ status: 200, body: health }),
    loadMaintenance: async () => 'absent',
    loadDepartures: async (_env, at) => ({ kind: 'read', readAtMs: at, sourceStatus: 'live', fetchedAt: null, generatedAt: '2026-09-18T19:34:10.700Z', firstDay: '2026-09-18', lastDay: '2026-10-01', validUntil: '2026-10-02T01:00:00.000Z' }),
    loadObservation: async (_env, since, until) => observationOf(hours, since, until),
  };

  it('puts faults first, each card with its state and the time of its evidence', async () => {
    const response = await call('/stats?days=7', evidence);
    expect(response!.status).toBe(200);
    const html = await response!.text();
    expect(cards(html)).toEqual([
      ['joins', 'fault'], ['departures', 'fault'],
      ['acquisition', 'warn'], ['freshness', 'warn'],
      ['release', 'unknown'], ['maintenance', 'unknown'], ['learning', 'unknown'],
      ['gaps', 'ok'], ['deployment', 'ok'], ['recording', 'ok'],
    ]);
    expect(html).toContain('<title>Kvar (2) · Kaj ima? · Stanje i statistika</title>');
    expect(html).toContain('Prvo pogledaj: <a href="#provjera-joins">Vožnje u voznom redu</a>, <a href="#provjera-departures">Valjanost polazaka</a>');
    expect(html).toContain('Dohvat je odgođen nakon 2 neuspjela pokušaja (zadnji odgovor HTTP 429); zadnji uspjeh prije 40 s.');
    expect(html).toContain('Dokaz: očitanje blizanca · danas 14:00:00 (upravo)');
    expect(html).toContain('Automatsko održavanje voznog reda još se nije javilo.');
    expect(html.indexOf('<h2 id="stanje">')).toBeLessThan(html.indexOf('<h2 id="prikupljanje">'));
  });

  it('asks the observation hours from yesterday when the window is shorter, so the last 24 hours are whole', async () => {
    const asked: string[] = [];
    await call('/stats?days=1', { ...evidence, loadObservation: async (_env, since, until) => { asked.push(`${since}..${until}`); return observationOf(hours, since, until); } });
    expect(asked).toEqual(['2026-11-26..2026-11-27']);
  });

  it('lets every evidence read fail on its own: the page renders and says "nije dostupno"', async () => {
    const response = await call('/stats?days=7', {
      verify: allow, ...RECENT, loadTwin: async () => null, now: AT,
      loadHealth: fail, loadMaintenance: fail, loadDepartures: fail, loadObservation: fail,
    });
    expect(response!.status).toBe(200);
    const html = await response!.text();
    expect(cards(html).every(([, level]) => level === 'unknown')).toBe(true);
    expect(cards(html)).toHaveLength(10);
    expect(html).toContain('Satni zapisi blizanca nisu pročitani, pa se praznine ne mogu prikazati.');
  });

  it('reads the transit health contract in process, behind the caller\'s own Access check', async () => {
    const headers = { 'x-e2e-admin-bypass': String((testEnv as unknown as { E2E_ADMIN_BYPASS: string }).E2E_ADMIN_BYPASS) };
    const viaRoute = await call('/stats?days=7', { ...RECENT, loadTwin: async () => null, now: AT, loadMaintenance: async () => 'absent', loadDepartures: async () => ({ kind: 'unreadable', readAtMs: nowMs }) }, { headers });
    const html = await viaRoute!.text();
    expect(cards(html)).toContainEqual(['deployment', 'ok']);
    expect(html).not.toContain('Stanje objave nije pročitano.');
    expect(html).toContain('id="provjera-acquisition"');
    expect(html).not.toMatch(/id="provjera-acquisition">[^]*?Blizanac nije odgovorio, pa ovo nije poznato\./);
  });

  it('reads the maintenance heartbeat the runner writes to R2', async () => {
    const maps = testEnv.MAPS!;
    await maps.put(MAINTENANCE_STATUS_KEY, JSON.stringify({
      schema: 1, runId: 'r', mode: 'publish', phase: 'done', startedAt: '2026-11-27T06:00:00Z', updatedAt: '2026-11-27T06:30:00Z',
      finishedAt: '2026-11-27T06:30:00Z', active: null, candidate: null, reason: null, commit: null, inflight: null, outcome: 'up-to-date', errors: [],
    }));
    try {
      const { loadMaintenance: _skip, ...rest } = evidence;
      const html = await (await call('/stats?days=7', rest))!.text();
      expect(html).toMatch(/<li class="check lvl-ok" id="provjera-maintenance">/);
      expect(html).toContain('Održavanje: vozni red je aktualan; zadnji znak prije 6 h 30 min.');
      await maps.put(MAINTENANCE_STATUS_KEY, JSON.stringify({ schema: 1, phase: 'done', updatedAt: '2026-11-27T00:30:00Z', outcome: 'up-to-date', errors: [] }).replace('00:30', '00:59'));
      const stale = await (await call('/stats?days=7', { ...rest, now: () => new Date('2026-11-27T13:30:00Z') }))!.text();
      expect(stale).toMatch(/<li class="check lvl-fault" id="provjera-maintenance">/);
    } finally {
      await maps.delete(MAINTENANCE_STATUS_KEY);
    }
    const absent = await (await call('/stats?days=7', (({ loadMaintenance: _skip, ...rest }) => rest)(evidence)))!.text();
    expect(absent).toMatch(/<li class="check lvl-unknown" id="provjera-maintenance">/);
  });

  it('judges trip joins with the engine\'s own stale-index share', () => {
    expect(JOIN_FAULT_UNKNOWN_SHARE).toBe(STALE_INDEX_SHARE);
  });
});

describe('MetricsDO.observationHours over the real store', () => {
  beforeEach(async () => {
    await runInDurableObject(metricsStub(testEnv), (_instance: MetricsDO, state) => {
      state.storage.sql.exec('DELETE FROM metrics_hourly');
    });
  });

  it('sums the engine counters per hour exactly as the reference does, and names the first engine hour ever', async () => {
    const rows: MetricsDailyRow[] = [
      { day: '2026-11-01', hour: 5, event: 'twin_tick', dim1: 'ok', dim2: 'warm', count: 7 },
      { day: '2026-11-26', hour: 9, event: 'twin_tick', dim1: 'ok', dim2: 'warm', count: 300 },
      { day: '2026-11-26', hour: 9, event: 'twin_tick', dim1: 'error', dim2: 'cold', count: 4 },
      { day: '2026-11-26', hour: 9, event: 'twin_tick', dim1: 'overrides_unreadable', dim2: 'warm', count: 1 },
      { day: '2026-11-26', hour: 9, event: 'twin_acquisition', dim1: 'rate_limited', dim2: '429', count: 41 },
      { day: '2026-11-26', hour: 9, event: 'twin_acquisition', dim1: 'timeout', dim2: 'none', count: 2 },
      { day: '2026-11-26', hour: 9, event: 'twin_acquisition', dim1: 'http_success', dim2: '200', count: 250 },
      { day: '2026-11-26', hour: 9, event: 'twin_processing', dim1: 'accepted', dim2: '', count: 200 },
      { day: '2026-11-26', hour: 9, event: 'twin_processing', dim1: 'unchanged', dim2: '', count: 50 },
      { day: '2026-11-26', hour: 10, event: 'page_visible', dim1: 'statistika', dim2: 'public', count: 3 },
      { day: '2026-11-27', hour: 0, event: 'twin_processing', dim1: 'aged', dim2: '', count: 9 },
    ];
    await runInDurableObject(metricsStub(testEnv), (_instance: MetricsDO, state) => {
      for (const r of rows) {
        state.storage.sql.exec('INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES (?, ?, ?, ?, ?, ?)', r.day, r.hour, r.event, r.dim1, r.dim2, r.count);
      }
    });
    const answer = await metricsStub(testEnv).observationHours('2026-11-26', '2026-11-27');
    expect(answer).toEqual(observationOf(rows, '2026-11-26', '2026-11-27'));
    expect(answer.first).toEqual({ day: '2026-11-01', hour: 5 });
    expect(answer.hours).toEqual([
      { day: '2026-11-26', hour: 9, ticks: 304, ticksFresh: 300, ticksError: 4, attempts: 293, failures: 43, rateLimited: 41, processed: 250, accepted: 200 },
      { day: '2026-11-27', hour: 0, ticks: 0, ticksFresh: 0, ticksError: 0, attempts: 0, failures: 0, rateLimited: 0, processed: 9, accepted: 0 },
    ]);
  });
});
