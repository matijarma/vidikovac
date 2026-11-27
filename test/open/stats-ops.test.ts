// "Stanje sustava" on /stats: each check's classification from its raw
// evidence, the tolerant parsers of what the sources answered, and the
// hour-by-hour observation classes. Fixed clock: 27 Nov 2026 14:00 Zagreb.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CollectorHealth } from '../../shared/collector-health';
import { observationOf, type MetricsDailyRow, type ObservationRecord } from '../../worker/metrics-rows';
import { classifyHours, observationDays, observationSince, summarizeGaps, zagrebHoursOf } from '../../worker/stats/observation';
import {
  CHECK_ORDER,
  acquisitionCheck,
  departuresCheck,
  deploymentCheck,
  formatAgo,
  formatAt,
  formatSpan,
  freshnessCheck,
  gapsCheck,
  joinsCheck,
  learningCheck,
  maintenanceCheck,
  opsChecks,
  parseMaintenance,
  parseTransitHealth,
  plural,
  recordingCheck,
  releaseCheck,
  type DeparturesRead,
  type OpsLevel,
  type ReleaseReadiness,
} from '../../worker/stats/ops';
import type { DeploymentReadiness } from '../../worker/twin/readiness';

const NOW = Date.parse('2026-11-27T13:00:00Z'); // 14:00 in Zagreb (CET)
const S = 1000;

function collector(over: Partial<CollectorHealth> = {}): CollectorHealth {
  return {
    version: 1, deploymentId: 'v-current', sampledAtMs: NOW, state: 'fresh', requestInFlight: false, sequence: 100,
    lastAttemptAtMs: NOW - 5 * S, lastResponseAtMs: NOW - 5 * S, lastReceivedAtMs: NOW - 5 * S, lastHttpSuccessAtMs: NOW - 5 * S,
    lastHttpStatus: 200, lastAcquisitionOutcome: 'http_success', consecutiveFailures: 0, nextFetchAtMs: NOW + 5 * S,
    backoffUntilMs: null, retryAfterAtMs: null, lastObservedHeaderSec: NOW / S - 8, lastAcceptedHeaderSec: NOW / S - 8,
    lastGoodProcessingAtMs: NOW - 4 * S, lastPublishedAtMs: NOW - 4 * S, lastProcessingOutcome: 'accepted', lastProcessingError: null,
    rawRecording: 'stored', receiptRecording: 'stored', recordingIssue: null, tripCount: 236, unknownTripCount: 0,
    acceptedDataAgeSeconds: 8, metadataInvalid: false, hindsightMethod: 'legacy-v0-mixed-mode-feed-clock',
    ...over,
  };
}

function deployment(state: DeploymentReadiness['state']): DeploymentReadiness {
  const ready = { state: 'ready' as const, deploymentId: 'v-current-0001' };
  return {
    state, expectedDeploymentId: 'v-current-0001', settleWithinSeconds: 360,
    twin: state === 'ready' ? ready : state === 'updating' ? { state: 'updating', deploymentId: 'v-previous-01', reason: 'runtime-version-updating' } : { state: 'fault', deploymentId: null, reason: 'runtime-unavailable' },
    metrics: ready,
    catalogue: ready,
  };
}

function release(over: { versions?: Partial<Record<string, string>>; releases?: Partial<Record<string, string | null>>; ready?: boolean; failing?: string[] } = {}): ReleaseReadiness {
  const id = '000398-0123456789abcdef';
  const components: ReleaseReadiness['components'] = {};
  for (const name of ['front', 'twin', 'metrics', 'catalogue']) {
    components[name] = { version: over.versions?.[name] ?? 'v-current', releaseId: name in (over.releases ?? {}) ? over.releases![name]! : id };
  }
  const capabilities: ReleaseReadiness['capabilities'] = {};
  for (const name of ['transit-release', 'catalogue', 'departures', 'twin', 'metrics']) {
    capabilities[name] = { ok: !(over.failing ?? []).includes(name), releaseId: id };
  }
  return { ready: over.ready ?? true, components, capabilities };
}

describe('formatting', () => {
  it('writes spans, relative times and Croatian plurals', () => {
    expect(formatSpan(8)).toBe('8 s');
    expect(formatSpan(252)).toBe('4 min 12 s');
    expect(formatSpan(2700)).toBe('45 min');
    expect(formatSpan(8040)).toBe('2 h 14 min');
    expect(formatSpan(3 * 86400 + 4 * 3600)).toBe('3 d 4 h');
    expect(formatSpan(16 * 86400 + 3600)).toBe('16 d');
    expect(formatAgo(NOW - 12 * S, NOW)).toBe('prije 12 s');
    expect(formatAgo(NOW + 240 * S, NOW)).toBe('za 4 min');
    expect(formatAgo(NOW, NOW)).toBe('upravo');
    expect(formatAt(NOW - 3 * S, NOW)).toBe('danas 13:59:57');
    expect(formatAt(Date.parse('2026-11-26T08:05:00Z'), NOW)).toBe('26. 11. 2026. 09:05:00');
    expect([1, 2, 5, 11, 21, 22, 25].map((n) => plural(n, 'sat', 'sata', 'sati'))).toEqual(['sat', 'sata', 'sati', 'sati', 'sat', 'sata', 'sati']);
  });
});

describe('acquisition', () => {
  it('fresh: a recent success and no failures is U redu', () => {
    const check = acquisitionCheck(collector(), NOW);
    expect(check.level).toBe('ok');
    expect(check.headline).toBe('Zadnji uspješan dohvat prije 5 s, bez neuspjeha zaredom.');
    expect(check.evidence).toEqual({ label: 'očitanje blizanca', atMs: NOW });
  });

  it('backoff after HTTP 429 while data is still usable is Pozor, with the deadline and the retry rule', () => {
    const check = acquisitionCheck(collector({
      state: 'backoff', consecutiveFailures: 2, lastHttpStatus: 429, lastResponseAtMs: NOW - 10 * S, lastHttpSuccessAtMs: NOW - 40 * S,
      backoffUntilMs: NOW + 50 * S, nextFetchAtMs: NOW + 50 * S, retryAfterAtMs: NOW + 30 * S,
    }), NOW);
    expect(check.level).toBe('warn');
    expect(check.headline).toBe('Dohvat je odgođen nakon 2 neuspjela pokušaja (zadnji odgovor HTTP 429); zadnji uspjeh prije 40 s.');
    expect(check.facts).toContainEqual({ label: 'Odgoda do', value: 'danas 14:00:50 (za 50 s)' });
    expect(check.facts).toContainEqual({ label: 'ZET traži pauzu do', value: 'danas 14:00:30 (za 30 s)' });
    expect(check.action).toContain('HTTP 429');
  });

  it('a long backoff with no success for three minutes or more is Kvar', () => {
    const check = acquisitionCheck(collector({
      state: 'backoff', consecutiveFailures: 9, lastHttpStatus: 429, lastHttpSuccessAtMs: NOW - 2 * 3600 * S - 14 * 60 * S,
      backoffUntilMs: NOW + 600 * S, nextFetchAtMs: NOW + 600 * S,
    }), NOW);
    expect(check.level).toBe('fault');
    expect(check.headline).toBe('Zadnji uspješan dohvat bio je prije 2 h 14 min.');
  });

  it('never succeeded, invalid saved state and an absent twin are told apart', () => {
    const never = acquisitionCheck(collector({ lastHttpSuccessAtMs: null, lastAttemptAtMs: null, nextFetchAtMs: 0 }), NOW);
    expect(never).toMatchObject({ level: 'fault', headline: 'Još nijedan dohvat od ZET-a nije uspio.' });
    expect(never.facts).toContainEqual({ label: 'Sljedeći dohvat najranije', value: 'nije zakazan' }); // a fresh object's 0 is not 1 Jan 1970
    expect(acquisitionCheck(collector({ metadataInvalid: true }), NOW).level).toBe('fault');
    expect(acquisitionCheck(null, NOW)).toMatchObject({ level: 'unknown', evidence: { atMs: null } });
  });
});

describe('freshness and recording', () => {
  it('ages accepted data against the 30/180-second rules', () => {
    expect(freshnessCheck(collector(), NOW).level).toBe('ok');
    expect(freshnessCheck(collector({ acceptedDataAgeSeconds: 90 }), NOW)).toMatchObject({ level: 'warn', headline: 'Podaci su stari 1 min 30 s; vozila na karti stoje i blijede.' });
    expect(freshnessCheck(collector({ acceptedDataAgeSeconds: 600 }), NOW)).toMatchObject({ level: 'fault', headline: 'Podaci su stari 10 min; vozila su uklonjena s karte.' });
    expect(freshnessCheck(collector({ acceptedDataAgeSeconds: null, lastAcceptedHeaderSec: null }), NOW).level).toBe('fault');
    expect(freshnessCheck(collector({ lastProcessingError: 'decode_error' }), NOW)).toMatchObject({ level: 'fault', headline: 'Obrada nije uspjela: okvir se ne može dekodirati.' });
    expect(freshnessCheck(null, NOW).level).toBe('unknown');
  });

  it('a failed or skipped-with-issue recording is Pozor, nothing yet is unknown', () => {
    expect(recordingCheck(collector()).level).toBe('ok');
    expect(recordingCheck(collector({ rawRecording: 'skipped', receiptRecording: 'failed', recordingIssue: 'timeout' })))
      .toMatchObject({ level: 'warn', headline: 'Zadnje snimanje nije uspjelo (isteklo vrijeme). Prijevoz radi, ali u arhivi okvira nastaje rupa.' });
    expect(recordingCheck(collector({ rawRecording: 'never', receiptRecording: 'never' })).level).toBe('unknown');
  });
});

describe('deployment and release identity', () => {
  it('ready, converging and faulted deployments', () => {
    expect(deploymentCheck(deployment('ready'), NOW).level).toBe('ok');
    const converging = deploymentCheck(deployment('updating'), NOW);
    expect(converging.level).toBe('warn');
    expect(converging.headline).toContain('do 6 min');
    expect(converging.facts).toContainEqual({ label: 'Blizanac', value: 'još radi sa starijim izdanjem (v-previo)' });
    expect(deploymentCheck(deployment('fault'), NOW).level).toBe('fault');
    expect(deploymentCheck(null, NOW).level).toBe('unknown');
  });

  it('missing release fields are "nije dostupno", never OK', () => {
    expect(releaseCheck('absent', NOW)).toMatchObject({ level: 'unknown', headline: 'Poslužitelj još ne javlja izdanje voznog reda.' });
    expect(releaseCheck('malformed', NOW).level).toBe('unknown');
  });

  it('judges the readiness contract like the maintenance runner: converging, other release, not ready, ready', () => {
    expect(releaseCheck(release(), NOW)).toMatchObject({ level: 'ok', headline: 'Svi dijelovi rade s izdanjem 000398-0123456789abcdef.' });
    expect(releaseCheck(release({ versions: { twin: 'v-previous' } }), NOW).level).toBe('warn');
    expect(releaseCheck(release({ releases: { catalogue: null } }), NOW)).toMatchObject({ level: 'fault', headline: 'Dijelovi sustava rade s različitim izdanjima voznog reda.' });
    expect(releaseCheck(release({ failing: ['departures'] }), NOW)).toMatchObject({ level: 'fault', headline: 'Izdanje 000398-0123456789abcdef nije spremno: polasci.' });
    expect(releaseCheck(release({ ready: false }), NOW).level).toBe('fault');
    const legacy = release({ releases: { front: null, twin: null, metrics: null, catalogue: null } });
    for (const c of Object.values(legacy.capabilities)) c.releaseId = null;
    expect(releaseCheck(legacy, NOW)).toMatchObject({ level: 'ok', headline: 'Svi dijelovi rade s naslijeđenim voznim redom (izdanje 0).' });
  });

  // Lane B's review round: a capability the Worker could not observe (a store or runtime that did not answer)
  // carries `unknown: true` and is listed in `unknown`; a runtime that did not answer has a null version.
  // Neither is evidence of a fault, so /stats says "nije provjereno", never Kvar.
  it('reads an unobserved capability or a silent runtime as "nije provjereno", never as Kvar', () => {
    const wire = (over: (doc: Record<string, any>) => void) => {
      const doc: Record<string, any> = JSON.parse(JSON.stringify({ schema: 1, ready: false, unknown: [], components: release().components, capabilities: release().capabilities }));
      over(doc);
      const parsed = parseTransitHealth({ status: 200, body: doc }).release;
      expect(parsed).not.toBe('malformed');
      return releaseCheck(parsed, NOW);
    };
    const departures = wire((doc) => {
      doc.unknown = ['departures'];
      doc.capabilities.departures = { ok: false, releaseId: '000398-0123456789abcdef', reason: 'departures-store-unavailable', unknown: true };
    });
    expect(departures).toMatchObject({ level: 'warn', headline: 'Sustav trenutno ne može provjeriti dio izdanja voznog reda (polasci).' });
    expect(departures.facts).toContainEqual({ label: 'Nije provjereno', value: 'polasci' });
    expect(departures.facts.some((f) => f.label === 'Nije spremno')).toBe(false);
    // The top-level list alone marks it too.
    expect(wire((doc) => { doc.unknown = ['catalogue']; doc.capabilities.catalogue = { ok: false, releaseId: null }; }).level).toBe('warn');
    const twin = wire((doc) => {
      doc.unknown = ['twin'];
      doc.components.twin = { version: null, releaseId: null, error: 'runtime-unavailable' };
      doc.capabilities.twin = { ok: false, releaseId: null, reason: 'runtime-unavailable', unknown: true };
    });
    expect(twin).toMatchObject({ level: 'warn', headline: 'Sustav trenutno ne može provjeriti dio izdanja voznog reda (blizanac).' });
    expect(twin.facts).toContainEqual({ label: 'Blizanac', value: 'nije odgovorio' });
    const blind = wire((doc) => {
      doc.unknown = ['transit-release', 'catalogue', 'departures', 'twin', 'metrics'];
      for (const c of Object.values(doc.capabilities) as Record<string, unknown>[]) Object.assign(c, { ok: false, unknown: true });
    });
    expect(blind).toMatchObject({ level: 'unknown', headline: 'Izdanje voznog reda trenutno se ne može provjeriti.' });
    // What was observed is still judged: a proven failure beside an unobserved one is Kvar, naming only the proven.
    const both = wire((doc) => {
      doc.unknown = ['catalogue'];
      doc.capabilities.catalogue = { ok: false, releaseId: null, unknown: true };
      doc.capabilities.departures = { ok: false, releaseId: '000398-0123456789abcdef', reason: 'departures-shard-missing' };
    });
    expect(both).toMatchObject({ level: 'fault', headline: 'Izdanje 000398-0123456789abcdef nije spremno: polasci.' });
    expect(parseTransitHealth({ status: 200, body: { schema: 1, ready: false, unknown: 'twin', components: release().components, capabilities: release().capabilities } }).release).toBe('malformed');
  });

  it('agrees with the maintenance runner on every scenario of the Worker\'s pinned contract, never Kvar on what it could not observe', () => {
    const fixtures = JSON.parse(readFileSync(new URL('../fixtures/transit-readiness-contract.json', import.meta.url), 'utf8')) as Record<string, { verdict: string; contract: unknown }>;
    const expected: Record<string, OpsLevel[]> = { ready: ['ok'], converging: ['warn'], unknown: ['warn', 'unknown'], 'other-release': ['fault'], 'not-ready': ['fault'] };
    const seen = new Set<string>();
    for (const [name, { verdict, contract }] of Object.entries(fixtures)) {
      if (name.startsWith('_')) continue;
      seen.add(verdict);
      const check = releaseCheck(parseTransitHealth({ status: 200, body: contract }).release, NOW);
      expect(expected[verdict], `${name}: runner verdict ${verdict}`).toContain(check.level);
    }
    expect([...seen].sort()).toEqual(Object.keys(expected).sort());
  });
});

describe('timetable: trip joins and departure validity', () => {
  it('classifies the share of trips the timetable knows', () => {
    const none = joinsCheck(collector({ unknownTripCount: 236 }));
    expect(none.level).toBe('fault');
    expect(none.headline).toBe('Samo 0 od 236 vožnji ima par u voznom redu modela (0 %).');
    expect(none.action).toContain('novo izdanje voznog reda');
    expect(joinsCheck(collector({ unknownTripCount: 16 })).level).toBe('warn');
    expect(joinsCheck(collector()).level).toBe('ok');
    expect(joinsCheck(collector({ tripCount: 0, unknownTripCount: 0 })).level).toBe('unknown');
    expect(joinsCheck(collector()).evidence).toEqual({ label: 'zadnja obrada okvira', atMs: NOW - 4 * S });
  });

  it('expired, short and long departure horizons, a missing source and an unread shard', () => {
    const read = (validUntil: string): DeparturesRead => ({
      kind: 'read', readAtMs: NOW, sourceStatus: 'live', fetchedAt: '2026-09-18T19:34:10.700Z', generatedAt: '2026-09-18T19:34:10.700Z',
      firstDay: '2026-09-18', lastDay: '2026-10-01', validUntil,
    });
    expect(departuresCheck(read('2026-10-02T01:00:00.000Z'), NOW)).toMatchObject({ level: 'fault', headline: 'Polasci su istekli 2. 10. 2026. 03:00:00, pa su ZET-ove ploče polazaka prazne.' });
    expect(departuresCheck(read('2026-11-30T13:00:00.000Z'), NOW)).toMatchObject({ level: 'warn', headline: 'Polasci vrijede još 3 d (do 30. 11. 2026. 14:00:00).' });
    expect(departuresCheck(read('2026-12-20T13:00:00.000Z'), NOW).level).toBe('ok');
    expect(departuresCheck({ kind: 'no-source', readAtMs: NOW }, NOW).level).toBe('fault');
    expect(departuresCheck({ kind: 'unreadable', readAtMs: NOW }, NOW).level).toBe('unknown');
    expect(departuresCheck(null, NOW).level).toBe('unknown');
  });
});

describe('maintenance heartbeat', () => {
  const status = (over: Record<string, unknown> = {}): unknown => ({
    schema: 1, runId: '20261127T060000Z-ab12cd34', mode: 'publish', phase: 'done', startedAt: '2026-11-27T06:00:00Z',
    updatedAt: '2026-11-27T06:40:00Z', finishedAt: '2026-11-27T06:40:00Z', active: '000398-0123456789abcdef', candidate: null,
    reason: null, commit: null, inflight: null, outcome: 'up-to-date', errors: [], ...over,
  });
  const parsed = (over: Record<string, unknown> = {}) => {
    const m = parseMaintenance(status(over));
    if (m === 'malformed') throw new Error('fixture malformed');
    return m;
  };

  it('missing maintenance is "nije dostupno", with what is expected', () => {
    const check = maintenanceCheck('absent', NOW);
    expect(check.level).toBe('unknown');
    expect(check.facts[0]!.value).toContain('bez znaka dulje od 12 h je kvar');
    expect(maintenanceCheck('unreadable', NOW).level).toBe('unknown');
    expect(maintenanceCheck('malformed', NOW).level).toBe('unknown');
  });

  it('a heartbeat older than 12 hours is Kvar, whatever it said', () => {
    const old = parsed({ updatedAt: '2026-11-26T23:59:00Z' });
    expect(maintenanceCheck(old, NOW)).toMatchObject({ level: 'fault', headline: 'Zadnji znak održavanja bio je prije 13 h 1 min, a očekuje se svakih 6 h.' });
  });

  it('reads outcomes: up to date, running, failed, pending, manual recovery', () => {
    expect(maintenanceCheck(parsed(), NOW).level).toBe('ok');
    expect(maintenanceCheck(parsed({ phase: 'build', finishedAt: undefined, outcome: null, updatedAt: '2026-11-27T12:55:00Z' }), NOW))
      .toMatchObject({ level: 'ok', headline: 'Održavanje upravo radi (faza build).' });
    expect(maintenanceCheck(parsed({ outcome: 'failed', errors: ['gates-test-failed'] }), NOW))
      .toMatchObject({ level: 'warn', headline: 'Održavanje: nije uspjelo, ništa nije objavljeno (gates-test-failed).' });
    expect(maintenanceCheck(parsed({ outcome: 'activation-pending' }), NOW).level).toBe('warn');
    expect(maintenanceCheck(parsed({ outcome: 'manual-recovery-required' }), NOW).level).toBe('fault');
  });

  it('refuses a status that is not the runner\'s', () => {
    expect(parseMaintenance({ schema: 2, phase: 'done', updatedAt: '2026-11-27T06:40:00Z' })).toBe('malformed');
    expect(parseMaintenance(status({ updatedAt: 'yesterday' }))).toBe('malformed');
    expect(parseMaintenance(status({ outcome: '<script>' }))).toBe('malformed');
    expect(parseMaintenance('nope')).toBe('malformed');
  });
});

describe('learning epoch', () => {
  it('absent, not started, started', () => {
    expect(learningCheck('absent', NOW)).toMatchObject({ level: 'unknown', headline: 'Blizanac još ne javlja epohu učenja.' });
    expect(learningCheck(null, NOW).level).toBe('warn');
    expect(learningCheck({ epoch: 1, method: 'witnessed-shadow-v1', activatedAtMs: NOW - 3600 * S, checkpointAtMs: null }, NOW))
      .toMatchObject({ level: 'ok', headline: 'Epoha 1 (witnessed-shadow-v1) od danas 13:00:00.' });
  });
});

describe('the health answer, read field by field', () => {
  it('no answer, a 404 body or garbage make every part unknown, not OK', () => {
    for (const read of [null, { status: 404, body: { error: 'not-found' } }, { status: 200, body: 'x' }]) {
      const h = parseTransitHealth(read);
      expect(h.collector).toBeNull();
      expect(h.deployment).toBeNull();
      expect(h.release).toBe('absent');
      expect(h.learning).toBe('absent');
    }
  });

  it('keeps the collector and deployment of a 503 (converging) answer', () => {
    const h = parseTransitHealth({ status: 503, body: { deployment: deployment('updating'), collector: collector() } });
    expect(h.httpStatus).toBe(503);
    expect(h.deployment?.state).toBe('updating');
    expect(h.collector?.tripCount).toBe(236);
  });

  it('drops a collector with a missing field instead of guessing, and reads lane fields when present', () => {
    const { tripCount: _gone, ...partial } = collector();
    expect(parseTransitHealth({ status: 200, body: { collector: partial } }).collector).toBeNull();
    const wire = { schema: 1, ready: true, components: release().components, capabilities: release().capabilities, learning: { epoch: 2, method: 'm', activatedAt: NOW, receipt: 'r' } };
    const h = parseTransitHealth({ status: 200, body: wire });
    expect(h.release).not.toBe('absent');
    expect(h.learning).toEqual({ epoch: 2, method: 'm', activatedAtMs: NOW, checkpointAtMs: null });
    expect(parseTransitHealth({ status: 200, body: { ...wire, schema: 2 } }).release).toBe('malformed');
    expect(parseTransitHealth({ status: 200, body: { learning: null } }).learning).toBeNull();
  });
});

const tick = (day: string, hour: number, dim1: string, count: number): MetricsDailyRow => ({ day, hour, event: 'twin_tick', dim1, dim2: 'warm', count });
const acq = (day: string, hour: number, dim1: string, count: number): MetricsDailyRow => ({ day, hour, event: 'twin_acquisition', dim1, dim2: dim1 === 'rate_limited' ? '429' : '200', count });
const proc = (day: string, hour: number, dim1: string, count: number): MetricsDailyRow => ({ day, hour, event: 'twin_processing', dim1, dim2: '', count });

/** A healthy hour by the new method: requests, accepted frames, ticks. */
function healthy(day: string, hour: number): MetricsDailyRow[] {
  return [acq(day, hour, 'http_success', 300), proc(day, hour, 'accepted', 250), proc(day, hour, 'unchanged', 50), tick(day, hour, 'ok', 250)];
}

function rowsFor(days: string[], skip: (day: string, hour: number) => MetricsDailyRow[] | null): MetricsDailyRow[] {
  const out: MetricsDailyRow[] = [];
  for (const day of days) for (let h = 0; h < 24; h++) out.push(...(skip(day, h) ?? healthy(day, h)));
  return out;
}

describe('observation hours', () => {
  it('tells observed, measured zero, missing, before-first and the current hour apart', () => {
    const rows = rowsFor(['2026-11-26', '2026-11-27'], (day, h) => {
      if (day === '2026-11-26' && h < 3) return []; // before the engine first wrote
      if (day === '2026-11-26' && h === 20) return []; // a hole in the record
      if (day === '2026-11-27' && h === 10) return [acq(day, h, 'rate_limited', 120), proc(day, h, 'aged', 40), tick(day, h, 'error', 120)];
      return null;
    });
    const record = observationOf(rows, '2026-11-26', '2026-11-27');
    expect(record.first).toEqual({ day: '2026-11-26', hour: 3 });
    const cells = classifyHours(record, '2026-11-26', '2026-11-27', 14);
    expect(cells).toHaveLength(24 + 15);
    const at = (day: string, hour: number) => cells.find((c) => c.day === day && c.hour === hour)!;
    expect(at('2026-11-26', 1).cls).toBe('before');
    expect(at('2026-11-26', 20).cls).toBe('missing');
    expect(at('2026-11-27', 10)).toMatchObject({ cls: 'zero', fresh: 0, failures: 120, rateLimited: 120, legacy: false });
    expect(at('2026-11-27', 13)).toMatchObject({ cls: 'observed', fresh: 250 });
    expect(at('2026-11-27', 14).cls).toBe('provisional');
    const g = summarizeGaps(cells, '2026-11-27', record);
    expect(g.last24).toMatchObject({ observed: 22, zero: 1, missing: 1, total: 24 });
    expect(g.window).toMatchObject({ observed: 13, zero: 1, missing: 0, total: 14 });
    expect(g.latestComplete).toMatchObject({ day: '2026-11-27', hour: 13 });
    expect(g.lastGap).toMatchObject({ day: '2026-11-27', hour: 10, cls: 'zero' });
    const check = gapsCheck(g, 1);
    expect(check.level).toBe('warn');
    expect(check.headline).toBe('U zadnja 24 sata: 1 sat bez zapisa i 1 sat bez novih podataka.');
  });

  it('a missing or empty latest complete hour is Kvar; a clean day is U redu', () => {
    const days = ['2026-11-26', '2026-11-27'];
    const missingNow = observationOf(rowsFor(days, (d, h) => (d === '2026-11-27' && h === 13 ? [] : null)), '2026-11-26', '2026-11-27');
    expect(gapsCheck(summarizeGaps(classifyHours(missingNow, '2026-11-26', '2026-11-27', 14), '2026-11-27', missingNow), 1))
      .toMatchObject({ level: 'fault', headline: 'Zadnji puni sat (13 h) nema nijedan zapis blizanca.' });
    const zeroNow = observationOf(rowsFor(days, (d, h) => (d === '2026-11-27' && h === 13 ? [acq(d, h, 'rate_limited', 9)] : null)), '2026-11-26', '2026-11-27');
    expect(gapsCheck(summarizeGaps(classifyHours(zeroNow, '2026-11-26', '2026-11-27', 14), '2026-11-27', zeroNow), 1).level).toBe('fault');
    const clean = observationOf(rowsFor(days, () => null), '2026-11-26', '2026-11-27');
    expect(gapsCheck(summarizeGaps(classifyHours(clean, '2026-11-26', '2026-11-27', 14), '2026-11-27', clean), 1))
      .toMatchObject({ level: 'ok', headline: 'Sva zadnja 24 puna sata imaju prihvaćene podatke.' });
    const nothing: ObservationRecord = { first: null, hours: [] };
    expect(gapsCheck(summarizeGaps(classifyHours(nothing, '2026-11-26', '2026-11-27', 14), '2026-11-27', nothing), 1).level).toBe('fault');
    expect(gapsCheck(null, 1).level).toBe('unknown');
  });

  it('reads a legacy hour by its ticks, and never invents a 429 count for it', () => {
    const record = observationOf([tick('2026-11-20', 8, 'ok', 300), tick('2026-11-20', 8, 'error', 40), tick('2026-11-20', 9, 'unchanged', 300)], '2026-11-20', '2026-11-20');
    const cells = classifyHours(record, '2026-11-20', '2026-11-21', 0);
    const h8 = cells.find((c) => c.day === '2026-11-20' && c.hour === 8)!;
    expect(h8).toMatchObject({ cls: 'observed', legacy: true, fresh: 300, failures: 40, rateLimited: 0 });
    expect(cells.find((c) => c.day === '2026-11-20' && c.hour === 9)!.cls).toBe('zero');
    const day = observationDays(cells).find((d) => d.day === '2026-11-20')!;
    expect(day.counts).toMatchObject({ observed: 1, zero: 1, missing: 14, before: 8, legacy: 2 });
  });

  it('knows the 23-hour spring day and reads at least yesterday for the last 24 hours', () => {
    expect(zagrebHoursOf('2026-03-29')).toHaveLength(23);
    expect(zagrebHoursOf('2026-03-29')).not.toContain(2);
    expect(zagrebHoursOf('2026-10-25')).toHaveLength(24);
    expect(zagrebHoursOf('2026-03-22')).toHaveLength(24);
    expect(observationSince('2026-11-27', '2026-11-27')).toBe('2026-11-26');
    expect(observationSince('2026-10-29', '2026-11-27')).toBe('2026-10-29');
  });
});

describe('the status section order', () => {
  it('puts faults first, then warnings, unknowns and OKs, each in the fixed reading order', () => {
    const checks = opsChecks({
      nowMs: NOW,
      health: parseTransitHealth({ status: 200, body: { deployment: deployment('ready'), collector: collector({ unknownTripCount: 236, acceptedDataAgeSeconds: 90 }) } }),
      maintenance: 'absent',
      departures: { kind: 'no-source', readAtMs: NOW },
      gaps: null,
      windowDays: 30,
    });
    expect(checks.map((c) => [c.id, c.level])).toEqual([
      ['joins', 'fault'],
      ['departures', 'fault'],
      ['freshness', 'warn'],
      ['gaps', 'unknown'],
      ['release', 'unknown'],
      ['maintenance', 'unknown'],
      ['learning', 'unknown'],
      ['acquisition', 'ok'],
      ['deployment', 'ok'],
      ['recording', 'ok'],
    ]);
    expect(new Set(checks.map((c) => c.id))).toEqual(new Set(CHECK_ORDER));
  });
});
