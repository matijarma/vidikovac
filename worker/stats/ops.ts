// "Stanje sustava": the top of /stats. Each check reads one piece of evidence
// and says one of four things about it: U redu, Pozor, Kvar, or Nije dostupno
// (the evidence is missing, so nothing is claimed either way). Every check
// carries the time of the evidence it judged. Pure: the route reads the
// sources (worker/routes/stats.ts) and hands the raw answers in; nothing here
// fetches, and an absent or malformed answer is "nije dostupno", never OK.
//
// Sources:
//   GET /api/admin/transit/health   `collector` (acquisition, freshness,
//                                   recording, trip joins), `deployment`
//                                   (every DO on the Worker's version), and,
//                                   once lanes A/B add them, `schema` /
//                                   `ready` / `components` / `capabilities`
//                                   (release identity, the maintenance
//                                   runner's readiness contract) and
//                                   `learning` (the learning epoch).
//   R2 transit/maintenance/status.json   the maintenance runner's heartbeat.
//   one ZET departure shard          its validUntil: what the boards serve.
//   MetricsDO.observationHours       observation gaps (./observation.ts).
import type { CollectorHealth } from '../../shared/collector-health';
import type { DeploymentReadiness, ReadinessPart } from '../twin/readiness';
import type { GapSummary, HourCell } from './observation';

export type OpsLevel = 'ok' | 'warn' | 'fault' | 'unknown';

export const LEVEL_LABEL: Readonly<Record<OpsLevel, string>> = {
  ok: 'U redu',
  warn: 'Pozor',
  fault: 'Kvar',
  unknown: 'Nije dostupno',
};

export type OpsCheckId =
  | 'acquisition'
  | 'freshness'
  | 'gaps'
  | 'joins'
  | 'departures'
  | 'release'
  | 'maintenance'
  | 'deployment'
  | 'learning'
  | 'recording';

/** The fixed reading order; within one level the cards keep it. */
export const CHECK_ORDER: readonly OpsCheckId[] = [
  'acquisition', 'freshness', 'gaps', 'joins', 'departures', 'release', 'maintenance', 'deployment', 'learning', 'recording',
];

export interface OpsFact {
  label: string;
  value: string;
}

export interface OpsCheck {
  id: OpsCheckId;
  title: string;
  level: OpsLevel;
  /** One sentence: what is true now. */
  headline: string;
  facts: OpsFact[];
  /** What the judgement rests on and when that was observed (null: no time known). */
  evidence: { label: string; atMs: number | null };
  /** The next step, only where one is clear. */
  action?: string;
}

// ---- thresholds ----------------------------------------------------------------

/** A vehicle's report older than this holds and fades on the map (contract: 30/180 s). */
export const FRESH_SECONDS = 30;
/** Older than this, vehicles are removed from the map. */
export const STALE_SECONDS = 180;
/** worker/do/twin-do.ts STALE_INDEX_SHARE: above this share of unknown trips the engine itself calls the index stale. */
export const JOIN_FAULT_UNKNOWN_SHARE = 0.5;
/** The release gate (plan 2.4): at least 98 % of in-service vehicles join. */
export const JOIN_TARGET_SHARE = 0.98;
/** The maintenance runner rebuilds when fewer days than this remain (scripts/transit-maintenance.py MIN_COVERAGE). */
export const DEPARTURES_WARN_DAYS = 7;
/** Plan 2.4 / review gate: a maintenance heartbeat older than this is a fault. */
export const MAINTENANCE_STALE_HOURS = 12;

// ---- formatting ------------------------------------------------------------------

const ZAGREB = 'Europe/Zagreb';
const TIME = new Intl.DateTimeFormat('hr-HR', { timeZone: ZAGREB, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const DAY_KEY = new Intl.DateTimeFormat('en-CA', { timeZone: ZAGREB, year: 'numeric', month: '2-digit', day: '2-digit' });

/** `27. 11. 2026.` from YYYY-MM-DD. */
export function formatDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return `${d}. ${m}. ${y}.`;
}

/** Zagreb wall clock of an instant: `danas 14:03:12` on the page's own day, else `26. 11. 2026. 14:03:12`. */
export function formatAt(ms: number, nowMs: number): string {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return 'nije zabilježeno';
  const day = DAY_KEY.format(date);
  const time = TIME.format(date);
  return day === DAY_KEY.format(new Date(nowMs)) ? `danas ${time}` : `${formatDay(day)} ${time}`;
}

/** A duration in seconds: `8 s`, `4 min 12 s`, `45 min`, `2 h 14 min`, `3 d 4 h`, `16 d`. */
export function formatSpan(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 10) return s % 60 === 0 ? `${min} min` : `${min} min ${s % 60} s`;
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 === 0 ? `${h} h` : `${h} h ${min % 60} min`;
  const d = Math.floor(h / 24);
  if (d < 7 && h % 24 !== 0) return `${d} d ${h % 24} h`;
  return `${d} d`;
}

/** `prije 8 s`, `za 4 min`, `upravo`. */
export function formatAgo(ms: number, nowMs: number): string {
  const delta = (nowMs - ms) / 1000;
  if (Math.abs(delta) < 1) return 'upravo';
  return delta > 0 ? `prije ${formatSpan(delta)}` : `za ${formatSpan(-delta)}`;
}

function atAgo(ms: number | null, nowMs: number, never = 'nije zabilježeno'): string {
  if (ms === null || !Number.isFinite(ms)) return never;
  return `${formatAt(ms, nowMs)} (${formatAgo(ms, nowMs)})`;
}

/** Croatian plural: 1 sat, 2 sata, 5 sati; 21 sat, 22 sata, 11 sati. */
export function plural(n: number, one: string, few: string, many: string): string {
  const ten = n % 10;
  const hundred = n % 100;
  if (ten === 1 && hundred !== 11) return one;
  if (ten >= 2 && ten <= 4 && (hundred < 12 || hundred > 14)) return few;
  return many;
}

function hours(n: number): string {
  return `${n} ${plural(n, 'sat', 'sata', 'sati')}`;
}

function percent(part: number, whole: number): string {
  return `${((part / whole) * 100).toLocaleString('hr-HR', { maximumFractionDigits: 1 })} %`;
}

function shortVersion(id: string | null): string {
  return id === null ? 'nepoznato' : id.slice(0, 8);
}

// ---- parsing what the sources answered -------------------------------------------

const RELEASE_COMPONENTS = ['front', 'twin', 'metrics', 'catalogue'] as const;
const RELEASE_CAPABILITIES = ['transit-release', 'catalogue', 'departures', 'twin', 'metrics'] as const;
const COMPONENT_LABEL: Readonly<Record<string, string>> = { front: 'Worker', twin: 'Blizanac', metrics: 'Brojači', catalogue: 'Katalog' };
const CAPABILITY_LABEL: Readonly<Record<string, string>> = {
  'transit-release': 'izdanje', catalogue: 'katalog', departures: 'polasci', twin: 'blizanac', metrics: 'brojači',
};
const VERSION_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** The maintenance runner's readiness contract (docs/maintenance/transit-maintenance.md, lane B). A null
 *  component version is a runtime that did not answer; `unknown` marks a capability that could not be
 *  observed just now (store or runtime unreachable): neither is evidence of a fault. */
export interface ReleaseReadiness {
  ready: boolean;
  components: Record<string, { version: string | null; releaseId: string | null }>;
  capabilities: Record<string, { ok: boolean; releaseId: string | null; unknown?: true }>;
}

/** Lane A's learning baseline identity, as the health answer is to carry it. */
export interface LearningMeta {
  epoch: number;
  method: string;
  activatedAtMs: number;
  checkpointAtMs: number | null;
}

/** GET /api/admin/transit/health, read field by field. */
export interface TransitHealthView {
  /** HTTP status of the answer, null when there was none. */
  httpStatus: number | null;
  deployment: DeploymentReadiness | null;
  collector: CollectorHealth | null;
  release: ReleaseReadiness | 'absent' | 'malformed';
  /** 'absent': the answer does not carry it; null: carried, no epoch started. */
  learning: LearningMeta | null | 'absent' | 'malformed';
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v));
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const COLLECTOR_STATES = ['fresh', 'stale', 'unavailable', 'backoff', 'processing-error'];
const RECORDINGS = ['never', 'stored', 'failed', 'skipped'];

function parseCollector(v: unknown): CollectorHealth | null {
  if (!isObject(v) || v.version !== 1 || typeof v.state !== 'string' || !COLLECTOR_STATES.includes(v.state)) return null;
  if (typeof v.sampledAtMs !== 'number' || !Number.isFinite(v.sampledAtMs)) return null;
  const times = ['lastAttemptAtMs', 'lastResponseAtMs', 'lastReceivedAtMs', 'lastHttpSuccessAtMs', 'backoffUntilMs', 'retryAfterAtMs',
    'lastObservedHeaderSec', 'lastAcceptedHeaderSec', 'lastGoodProcessingAtMs', 'lastPublishedAtMs', 'lastHttpStatus', 'acceptedDataAgeSeconds'];
  if (!times.every((k) => isTime(v[k]))) return null;
  if (typeof v.nextFetchAtMs !== 'number' || !isCount(v.consecutiveFailures) || !isCount(v.tripCount) || !isCount(v.unknownTripCount)) return null;
  if (!RECORDINGS.includes(v.rawRecording as string) || !RECORDINGS.includes(v.receiptRecording as string)) return null;
  if (typeof v.metadataInvalid !== 'boolean' || typeof v.lastProcessingOutcome !== 'string') return null;
  if (!(v.lastProcessingError === null || typeof v.lastProcessingError === 'string')) return null;
  return v as unknown as CollectorHealth;
}

const READINESS_STATES = ['ready', 'updating', 'fault'];
function isPart(v: unknown): v is ReadinessPart {
  return isObject(v) && READINESS_STATES.includes(v.state as string) && (v.deploymentId === null || typeof v.deploymentId === 'string');
}
function parseDeployment(v: unknown): DeploymentReadiness | null {
  if (!isObject(v) || !READINESS_STATES.includes(v.state as string) || !isPart(v.twin) || !isPart(v.metrics)) return null;
  if (v.catalogue !== undefined && !isPart(v.catalogue)) return null;
  if (!(v.expectedDeploymentId === null || typeof v.expectedDeploymentId === 'string')) return null;
  return v as unknown as DeploymentReadiness;
}

function isReleaseId(v: unknown): v is string | null {
  return v === null || (typeof v === 'string' && v.length > 0 && v.length <= 128);
}

function parseRelease(body: Record<string, unknown>): ReleaseReadiness | 'absent' | 'malformed' {
  if (!['schema', 'ready', 'components', 'capabilities'].some((k) => k in body)) return 'absent';
  const { schema, ready, components, capabilities } = body;
  if (schema !== 1 || typeof ready !== 'boolean' || !isObject(components) || !isObject(capabilities)) return 'malformed';
  // The top-level `unknown` list repeats the capabilities' own flags; either one marks a capability unobserved.
  const listed = body.unknown;
  if (listed !== undefined && !(Array.isArray(listed) && listed.every((n) => typeof n === 'string'))) return 'malformed';
  const outComponents: ReleaseReadiness['components'] = {};
  for (const name of RELEASE_COMPONENTS) {
    const c = components[name];
    if (!isObject(c) || !(c.version === null || (typeof c.version === 'string' && VERSION_RE.test(c.version))) || !isReleaseId(c.releaseId)) return 'malformed';
    outComponents[name] = { version: c.version, releaseId: c.releaseId };
  }
  const outCapabilities: ReleaseReadiness['capabilities'] = {};
  for (const name of RELEASE_CAPABILITIES) {
    const c = capabilities[name];
    if (!isObject(c) || typeof c.ok !== 'boolean' || !isReleaseId(c.releaseId) || !(c.unknown === undefined || typeof c.unknown === 'boolean')) return 'malformed';
    const unobserved = !c.ok && (c.unknown === true || (listed as string[] | undefined)?.includes(name) === true);
    outCapabilities[name] = { ok: c.ok, releaseId: c.releaseId, ...(unobserved ? { unknown: true as const } : {}) };
  }
  return { ready, components: outComponents, capabilities: outCapabilities };
}

function parseLearning(body: Record<string, unknown>): TransitHealthView['learning'] {
  if (!('learning' in body)) return 'absent';
  const v = body.learning;
  if (v === null) return null;
  if (!isObject(v) || !isCount(v.epoch) || typeof v.method !== 'string' || v.method.length > 80) return 'malformed';
  if (typeof v.activatedAt !== 'number' || !Number.isFinite(v.activatedAt)) return 'malformed';
  const checkpoint = v.checkpointAtMs ?? null;
  if (!isTime(checkpoint)) return 'malformed';
  return { epoch: v.epoch, method: v.method, activatedAtMs: v.activatedAt, checkpointAtMs: checkpoint };
}

/** The health answer as the route got it: its status and parsed JSON body, or null when no answer came. */
export function parseTransitHealth(read: { status: number; body: unknown } | null): TransitHealthView {
  if (read === null || !isObject(read.body)) {
    return { httpStatus: read?.status ?? null, deployment: null, collector: null, release: 'absent', learning: 'absent' };
  }
  const body = read.body;
  return {
    httpStatus: read.status,
    deployment: parseDeployment(body.deployment),
    collector: parseCollector(body.collector),
    release: parseRelease(body),
    learning: parseLearning(body),
  };
}

/** The maintenance runner's status (scripts/transit-maintenance.py `self.status`), as written to R2. */
export interface MaintenanceStatus {
  phase: string;
  updatedAtMs: number;
  finished: boolean;
  outcome: string | null;
  active: string | null;
  candidate: string | null;
  reason: string | null;
  errors: string[];
}

export type MaintenanceRead = MaintenanceStatus | 'absent' | 'unreadable' | 'malformed';

const SHORT_TEXT = /^[A-Za-z0-9._:/-]{1,128}$/;
const optionalText = (v: unknown): string | null | undefined =>
  v === null || v === undefined ? null : typeof v === 'string' && SHORT_TEXT.test(v) ? v : undefined;

/** The R2 object's JSON (already parsed), or 'malformed'. */
export function parseMaintenance(raw: unknown): MaintenanceStatus | 'malformed' {
  if (!isObject(raw) || raw.schema !== 1 || typeof raw.phase !== 'string' || !SHORT_TEXT.test(raw.phase)) return 'malformed';
  const updatedAtMs = typeof raw.updatedAt === 'string' ? Date.parse(raw.updatedAt) : Number.NaN;
  if (!Number.isFinite(updatedAtMs)) return 'malformed';
  const outcome = optionalText(raw.outcome);
  const active = optionalText(raw.active);
  const candidate = optionalText(raw.candidate);
  const reason = optionalText(raw.reason);
  if (outcome === undefined || active === undefined || candidate === undefined || reason === undefined) return 'malformed';
  const errors = Array.isArray(raw.errors) ? raw.errors.filter((e): e is string => typeof e === 'string' && SHORT_TEXT.test(e)).slice(0, 5) : [];
  const finished = typeof raw.finishedAt === 'string' || raw.phase === 'done';
  return { phase: raw.phase, updatedAtMs, finished, outcome, active, candidate, reason, errors };
}

/** What one ZET departure shard (worker/city/schedules.ts SchedulePart) said, read by the route. */
export type DeparturesRead =
  | {
      kind: 'read';
      readAtMs: number;
      /** The catalogue entry's status: live, stale (import older than 3 days), down. */
      sourceStatus: string;
      fetchedAt: string | null;
      generatedAt: string | null;
      firstDay: string | null;
      lastDay: string | null;
      validUntil: string | null;
    }
  | { kind: 'no-source' | 'no-shards' | 'unreadable'; readAtMs: number };

// ---- the checks -------------------------------------------------------------------

export interface OpsInput {
  nowMs: number;
  health: TransitHealthView;
  maintenance: MaintenanceRead;
  departures: DeparturesRead | null;
  /** Null when the hours could not be read. */
  gaps: GapSummary | null;
  /** Days in the selected window, for the gaps card's wording. */
  windowDays: number;
}

const COLLECTOR_EVIDENCE = 'očitanje blizanca';
const HEALTH_EVIDENCE = 'odgovor o zdravlju sustava pri učitavanju';
const NO_TWIN = 'Blizanac nije odgovorio, pa ovo nije poznato.';

export function acquisitionCheck(c: CollectorHealth | null, nowMs: number): OpsCheck {
  const base = { id: 'acquisition' as const, title: 'Dohvat ZET-ovih podataka' };
  if (c === null) return { ...base, level: 'unknown', headline: NO_TWIN, facts: [], evidence: { label: 'nema očitanja blizanca', atMs: null } };
  const backoff = c.backoffUntilMs !== null && c.nextFetchAtMs > nowMs;
  const facts: OpsFact[] = [
    { label: 'Zadnji uspješan dohvat', value: atAgo(c.lastHttpSuccessAtMs, nowMs, 'još nijedan') },
    { label: 'Zadnji odgovor', value: c.lastHttpStatus === null ? 'nema odgovora' : `HTTP ${c.lastHttpStatus} · ${atAgo(c.lastResponseAtMs, nowMs)}` },
    { label: 'Uzastopni neuspjesi', value: String(c.consecutiveFailures) },
    { label: 'Odgoda do', value: backoff ? atAgo(c.backoffUntilMs, nowMs) : 'nema odgode' },
    { label: 'ZET traži pauzu do', value: c.retryAfterAtMs === null ? 'nije tražio' : atAgo(c.retryAfterAtMs, nowMs) },
    { label: 'Sljedeći dohvat najranije', value: c.nextFetchAtMs > 0 ? atAgo(c.nextFetchAtMs, nowMs) : 'nije zakazan' },
    { label: 'Zadnji pokušaj', value: atAgo(c.lastAttemptAtMs, nowMs, 'još nijedan') },
  ];
  const evidence = { label: COLLECTOR_EVIDENCE, atMs: c.sampledAtMs };
  const throttled = c.lastHttpStatus === 429;
  const action = throttled
    ? 'ZET ograničava broj zahtjeva (HTTP 429). Odgoda se sama produljuje do 15 min; ne pokreći dodatne dohvate.'
    : 'Provjeri je li ZET-ov poslužitelj dostupan. Odgoda se sama produljuje do 15 min.';
  if (c.metadataInvalid) {
    return { ...base, level: 'fault', headline: 'Spremljeno stanje dohvata bilo je neispravno, pa novi dohvat čeka najdužu odgodu.', facts, evidence };
  }
  const sinceSuccess = c.lastHttpSuccessAtMs === null ? null : (nowMs - c.lastHttpSuccessAtMs) / 1000;
  if (sinceSuccess === null || sinceSuccess >= STALE_SECONDS) {
    const headline = sinceSuccess === null ? 'Još nijedan dohvat od ZET-a nije uspio.' : `Zadnji uspješan dohvat bio je prije ${formatSpan(sinceSuccess)}.`;
    return { ...base, level: 'fault', headline, facts, evidence, action };
  }
  if (backoff || c.consecutiveFailures > 0) {
    const n = c.consecutiveFailures;
    const after = n > 0 ? ` nakon ${n} ${plural(n, 'neuspjelog pokušaja', 'neuspjela pokušaja', 'neuspjelih pokušaja')}` : '';
    const status = c.lastHttpStatus !== null && n > 0 ? ` (zadnji odgovor HTTP ${c.lastHttpStatus})` : '';
    const headline = backoff
      ? `Dohvat je odgođen${after}${status}; zadnji uspjeh prije ${formatSpan(sinceSuccess)}.`
      : `Zadnji pokušaj nije uspio${status}; zadnji uspjeh prije ${formatSpan(sinceSuccess)}.`;
    return { ...base, level: 'warn', headline, facts, evidence, action };
  }
  return { ...base, level: 'ok', headline: `Zadnji uspješan dohvat prije ${formatSpan(sinceSuccess)}, bez neuspjeha zaredom.`, facts, evidence };
}

const PROCESSING_LABEL: Readonly<Record<string, string>> = {
  never: 'još nije bilo obrade',
  accepted: 'prihvaćen novi okvir',
  unchanged: 'isti okvir kao prije',
  aged: 'nema novog okvira, model samo stari',
  regressed: 'okvir stariji od prethodnog, odbijen',
  future: 'okvir iz budućnosti, odbijen',
  decode_error: 'okvir se ne može dekodirati',
  engine_error: 'greška u modelu',
};

export function freshnessCheck(c: CollectorHealth | null, nowMs: number): OpsCheck {
  const base = { id: 'freshness' as const, title: 'Svježina podataka' };
  if (c === null) return { ...base, level: 'unknown', headline: NO_TWIN, facts: [], evidence: { label: 'nema očitanja blizanca', atMs: null } };
  const facts: OpsFact[] = [
    { label: 'Vrijeme izvora (zadnji prihvaćeni okvir)', value: atAgo(c.lastAcceptedHeaderSec === null ? null : c.lastAcceptedHeaderSec * 1000, nowMs, 'još nijedan') },
    { label: 'Zadnja uspješna obrada', value: atAgo(c.lastGoodProcessingAtMs, nowMs) },
    { label: 'Zadnja objava modela', value: atAgo(c.lastPublishedAtMs, nowMs) },
    { label: 'Zadnji ishod obrade', value: PROCESSING_LABEL[c.lastProcessingOutcome] ?? c.lastProcessingOutcome },
    { label: 'Zadnja greška obrade', value: c.lastProcessingError === null ? 'nema' : PROCESSING_LABEL[c.lastProcessingError] ?? c.lastProcessingError },
  ];
  const evidence = { label: COLLECTOR_EVIDENCE, atMs: c.sampledAtMs };
  const age = c.acceptedDataAgeSeconds;
  if (c.lastProcessingError !== null) {
    return { ...base, level: 'fault', headline: `Obrada nije uspjela: ${PROCESSING_LABEL[c.lastProcessingError] ?? c.lastProcessingError}.`, facts, evidence };
  }
  if (age === null) return { ...base, level: 'fault', headline: 'Model još nema nijedan prihvaćen okvir.', facts, evidence };
  if (age <= FRESH_SECONDS) return { ...base, level: 'ok', headline: `Podaci su stari ${formatSpan(age)}.`, facts, evidence };
  if (age < STALE_SECONDS) return { ...base, level: 'warn', headline: `Podaci su stari ${formatSpan(age)}; vozila na karti stoje i blijede.`, facts, evidence };
  return { ...base, level: 'fault', headline: `Podaci su stari ${formatSpan(age)}; vozila su uklonjena s karte.`, facts, evidence };
}

const RECORDING_LABEL: Readonly<Record<string, string>> = {
  never: 'još nije bilo',
  stored: 'spremljeno',
  failed: 'nije spremljeno',
  skipped: 'preskočeno',
};
const RECORDING_ISSUE: Readonly<Record<string, string>> = { timeout: 'isteklo vrijeme', busy: 'pohrana zauzeta', unavailable: 'pohrana nedostupna' };

export function recordingCheck(c: CollectorHealth | null): OpsCheck {
  const base = { id: 'recording' as const, title: 'Snimanje okvira' };
  if (c === null) return { ...base, level: 'unknown', headline: NO_TWIN, facts: [], evidence: { label: 'nema očitanja blizanca', atMs: null } };
  const facts: OpsFact[] = [
    { label: 'Sirovi okvir', value: RECORDING_LABEL[c.rawRecording] ?? c.rawRecording },
    { label: 'Potvrda obrade', value: RECORDING_LABEL[c.receiptRecording] ?? c.receiptRecording },
    { label: 'Problem', value: c.recordingIssue === null ? 'nema' : RECORDING_ISSUE[c.recordingIssue] ?? c.recordingIssue },
  ];
  const evidence = { label: `${COLLECTOR_EVIDENCE}, ishod zadnjeg snimanja`, atMs: c.sampledAtMs };
  if (c.recordingIssue !== null || c.rawRecording === 'failed' || c.receiptRecording === 'failed') {
    const why = c.recordingIssue === null ? '' : ` (${RECORDING_ISSUE[c.recordingIssue] ?? c.recordingIssue})`;
    return { ...base, level: 'warn', headline: `Zadnje snimanje nije uspjelo${why}. Prijevoz radi, ali u arhivi okvira nastaje rupa.`, facts, evidence };
  }
  if (c.rawRecording === 'never' && c.receiptRecording === 'never') {
    return { ...base, level: 'unknown', headline: 'Od pokretanja još ništa nije snimljeno.', facts, evidence };
  }
  return { ...base, level: 'ok', headline: 'Okviri i potvrde obrade spremaju se.', facts, evidence };
}

const READINESS_REASON: Readonly<Record<string, string>> = {
  'version-metadata-unavailable': 'Worker ne zna svoje izdanje',
  'runtime-api-updating': 'preuzima novo izdanje',
  'runtime-unavailable': 'ne odgovara',
  'runtime-identity-invalid': 'neispravan odgovor',
  'runtime-version-unavailable': 'ne javlja izdanje',
  'runtime-version-updating': 'još radi sa starijim izdanjem',
  'runtime-capability-mismatch': 'nedostaje mu potrebna mogućnost',
};

function partValue(p: ReadinessPart): string {
  const version = p.deploymentId === null ? '' : ` (${shortVersion(p.deploymentId)})`;
  if (p.state === 'ready') return `isto izdanje${version}`;
  return `${READINESS_REASON[p.reason ?? ''] ?? p.reason ?? (p.state === 'updating' ? 'usklađuje se' : 'kvar')}${version}`;
}

export function deploymentCheck(d: DeploymentReadiness | null, nowMs: number): OpsCheck {
  const base = { id: 'deployment' as const, title: 'Isto izdanje koda' };
  const evidence = { label: HEALTH_EVIDENCE, atMs: nowMs };
  if (d === null) return { ...base, level: 'unknown', headline: 'Stanje objave nije pročitano.', facts: [], evidence: { label: 'nema odgovora o zdravlju sustava', atMs: null } };
  const facts: OpsFact[] = [
    { label: 'Worker', value: shortVersion(d.expectedDeploymentId) },
    { label: 'Blizanac', value: partValue(d.twin) },
    { label: 'Brojači', value: partValue(d.metrics) },
    ...(d.catalogue ? [{ label: 'Katalog', value: partValue(d.catalogue) }] : []),
  ];
  if (d.state === 'ready') return { ...base, level: 'ok', headline: 'Blizanac, brojači i katalog rade na izdanju koje poslužuje Worker.', facts, evidence };
  if (d.state === 'updating') {
    return {
      ...base, level: 'warn', facts, evidence,
      headline: `Objekti još preuzimaju novo izdanje koda; to traje do ${Math.round(d.settleWithinSeconds / 60)} min nakon objave.`,
      action: 'Ako potraje dulje od toga, provjeri objavu.',
    };
  }
  return { ...base, level: 'fault', headline: 'Dio sustava ne odgovara ili radi s neočekivanim izdanjem.', facts, evidence };
}

export function releaseCheck(r: TransitHealthView['release'], nowMs: number): OpsCheck {
  const base = { id: 'release' as const, title: 'Izdanje voznog reda' };
  if (r === 'absent') {
    return {
      ...base, level: 'unknown', headline: 'Poslužitelj još ne javlja izdanje voznog reda.',
      facts: [{ label: 'Posljedica', value: 'ne može se provjeriti voze li model i ploče polazaka po istom voznom redu' }],
      evidence: { label: HEALTH_EVIDENCE, atMs: nowMs },
    };
  }
  if (r === 'malformed') {
    return { ...base, level: 'unknown', headline: 'Odgovor o izdanju voznog reda nije čitljiv.', facts: [], evidence: { label: HEALTH_EVIDENCE, atMs: nowMs } };
  }
  const named = (id: string | null): string => id ?? 'izdanje 0 (naslijeđeno)';
  // What this answer could not observe (a runtime that did not answer, a store that did not respond) is
  // "nije provjereno", never a fault: only what was observed is judged.
  const silent = RELEASE_COMPONENTS.filter((name) => r.components[name]!.version === null);
  const unobserved = RELEASE_CAPABILITIES.filter((name) => r.capabilities[name]!.unknown === true);
  const facts: OpsFact[] = RELEASE_COMPONENTS.map((name) => {
    const c = r.components[name]!;
    return { label: COMPONENT_LABEL[name]!, value: c.version === null ? 'nije odgovorio' : `${named(c.releaseId)} · kod ${shortVersion(c.version)}` };
  });
  const failing = RELEASE_CAPABILITIES.filter((name) => !r.capabilities[name]!.ok && r.capabilities[name]!.unknown !== true);
  if (failing.length) facts.push({ label: 'Nije spremno', value: failing.map((n) => CAPABILITY_LABEL[n]).join(', ') });
  if (unobserved.length) facts.push({ label: 'Nije provjereno', value: unobserved.map((n) => CAPABILITY_LABEL[n]).join(', ') });
  const evidence = { label: HEALTH_EVIDENCE, atMs: nowMs };
  const versions = new Set(RELEASE_COMPONENTS.flatMap((n) => r.components[n]!.version ?? []));
  if (versions.size > 1) return { ...base, level: 'warn', headline: 'Dijelovi sustava još prelaze na novo izdanje koda.', facts, evidence };
  const releases = new Set<string | null>([
    ...RELEASE_COMPONENTS.filter((n) => r.components[n]!.version !== null).map((n) => r.components[n]!.releaseId),
    ...RELEASE_CAPABILITIES.filter((n) => r.capabilities[n]!.unknown !== true).map((n) => r.capabilities[n]!.releaseId),
  ]);
  if (releases.size > 1) return { ...base, level: 'fault', headline: 'Dijelovi sustava rade s različitim izdanjima voznog reda.', facts, evidence };
  const release = [...releases][0] ?? null;
  if (!failing.length && (silent.length || unobserved.length)) {
    if (unobserved.length === RELEASE_CAPABILITIES.length) {
      return { ...base, level: 'unknown', headline: 'Izdanje voznog reda trenutno se ne može provjeriti.', facts, evidence };
    }
    const what = [...silent.map((n) => COMPONENT_LABEL[n]!.toLowerCase()), ...unobserved.map((n) => CAPABILITY_LABEL[n]!)];
    return {
      ...base, level: 'warn', facts, evidence,
      headline: `Sustav trenutno ne može provjeriti dio izdanja voznog reda (${[...new Set(what)].join(', ')}).`,
      action: 'Ako potraje, provjeri odgovaraju li objekti i spremište.',
    };
  }
  if (!r.ready || failing.length) {
    const what = failing.length ? `: ${failing.map((n) => CAPABILITY_LABEL[n]).join(', ')}` : '';
    return { ...base, level: 'fault', headline: `Izdanje ${named(release)} nije spremno${what}.`, facts, evidence };
  }
  return {
    ...base, level: 'ok', facts, evidence,
    headline: release === null ? 'Svi dijelovi rade s naslijeđenim voznim redom (izdanje 0).' : `Svi dijelovi rade s izdanjem ${release}.`,
  };
}

export function joinsCheck(c: CollectorHealth | null): OpsCheck {
  const base = { id: 'joins' as const, title: 'Vožnje u voznom redu' };
  if (c === null) return { ...base, level: 'unknown', headline: NO_TWIN, facts: [], evidence: { label: 'nema očitanja blizanca', atMs: null } };
  const evidence = { label: 'zadnja obrada okvira', atMs: c.lastGoodProcessingAtMs };
  const total = c.tripCount;
  if (total === 0) {
    return { ...base, level: 'unknown', headline: 'U zadnjem obrađenom okviru nije bilo nijedne vožnje.', facts: [], evidence };
  }
  const joined = total - c.unknownTripCount;
  const facts: OpsFact[] = [
    { label: 'Vožnje u zadnjem okviru', value: String(total) },
    { label: 'Bez para u voznom redu', value: String(c.unknownTripCount) },
    { label: 'Udio s parom', value: percent(joined, total) },
  ];
  const sentence = `${joined} od ${total} ${plural(total, 'vožnje', 'vožnje', 'vožnji')} ima par u voznom redu modela (${percent(joined, total)})`;
  if (c.unknownTripCount / total > JOIN_FAULT_UNKNOWN_SHARE) {
    return { ...base, level: 'fault', headline: `Samo ${sentence}.`, facts, evidence, action: 'Model koristi zastario vozni red; potrebno je novo izdanje voznog reda.' };
  }
  if (joined / total < JOIN_TARGET_SHARE) {
    return { ...base, level: 'warn', headline: `${sentence}; cilj je najmanje 98 %.`, facts, evidence };
  }
  return { ...base, level: 'ok', headline: `${sentence}.`, facts, evidence };
}

const CATALOGUE_STATUS: Readonly<Record<string, string>> = {
  live: 'aktualno', stale: 'zastarjelo (uvoz stariji od 3 dana)', down: 'nedostupno', partial: 'djelomično',
};

export function departuresCheck(d: DeparturesRead | null, nowMs: number): OpsCheck {
  const base = { id: 'departures' as const, title: 'Valjanost polazaka' };
  if (d === null || d.kind === 'unreadable') {
    return { ...base, level: 'unknown', headline: 'Polasci nisu pročitani.', facts: [], evidence: { label: 'ploča polazaka nije pročitana', atMs: d?.readAtMs ?? null } };
  }
  const evidence = { label: 'jedan dio ZET-ovih polazaka, pročitan pri učitavanju', atMs: d.readAtMs };
  if (d.kind !== 'read') {
    return {
      ...base, level: 'fault', headline: 'Katalog nema ZET-ove polaske, pa su ploče polazaka prazne.', facts: [], evidence,
      action: 'Potrebno je novo izdanje voznog reda.',
    };
  }
  const until = d.validUntil === null ? Number.NaN : Date.parse(d.validUntil);
  const facts: OpsFact[] = [
    { label: 'Vrijede do', value: Number.isFinite(until) ? atAgo(until, nowMs) : 'nije navedeno' },
    { label: 'Dani u podacima', value: d.firstDay && d.lastDay ? `${formatDay(d.firstDay)} – ${formatDay(d.lastDay)}` : 'nije navedeno' },
    { label: 'Izrađeni', value: d.generatedAt === null ? 'nije navedeno' : atAgo(Date.parse(d.generatedAt), nowMs) },
    { label: 'Stanje u katalogu', value: CATALOGUE_STATUS[d.sourceStatus] ?? d.sourceStatus },
    { label: 'Zadnji uvoz', value: d.fetchedAt === null ? 'nije zabilježen' : atAgo(Date.parse(d.fetchedAt), nowMs) },
  ];
  if (!Number.isFinite(until)) return { ...base, level: 'unknown', headline: 'Polasci ne navode do kada vrijede.', facts, evidence };
  const left = (until - nowMs) / 1000;
  if (left <= 0) {
    return {
      ...base, level: 'fault', facts, evidence,
      headline: `Polasci su istekli ${formatAt(until, nowMs)}, pa su ZET-ove ploče polazaka prazne.`,
      action: 'Potrebno je novo izdanje voznog reda.',
    };
  }
  if (left < DEPARTURES_WARN_DAYS * 86_400) {
    return { ...base, level: 'warn', headline: `Polasci vrijede još ${formatSpan(left)} (do ${formatAt(until, nowMs)}).`, facts, evidence };
  }
  return { ...base, level: 'ok', headline: `Polasci vrijede do ${formatAt(until, nowMs)} (još ${formatSpan(left)}).`, facts, evidence };
}

const OUTCOME_LABEL: Readonly<Record<string, string>> = {
  'up-to-date': 'vozni red je aktualan',
  'candidate-ready': 'novo izdanje izgrađeno i provjereno, nije objavljeno',
  published: 'objavljeno novo izdanje',
  'blocked-failed-candidate': 'nova arhiva ranije nije prošla provjere',
  failed: 'nije uspjelo, ništa nije objavljeno',
  reverted: 'novo izdanje vraćeno, radi prethodno',
  'manual-recovery-required': 'potreban ručni zahvat',
  'activation-pending': 'objava čeka potvrdu',
  'revert-pending': 'povrat čeka potvrdu',
};

export function maintenanceCheck(m: MaintenanceRead, nowMs: number): OpsCheck {
  const base = { id: 'maintenance' as const, title: 'Održavanje voznog reda' };
  if (m === 'absent') {
    return {
      ...base, level: 'unknown', headline: 'Automatsko održavanje voznog reda još se nije javilo.',
      facts: [{ label: 'Očekuje se', value: `znak barem svakih 6 h; bez znaka dulje od ${MAINTENANCE_STALE_HOURS} h je kvar` }],
      evidence: { label: 'nema znaka održavanja', atMs: null },
    };
  }
  if (m === 'unreadable' || m === 'malformed') {
    const headline = m === 'unreadable' ? 'Znak održavanja nije pročitan.' : 'Znak održavanja nije čitljiv.';
    return { ...base, level: 'unknown', headline, facts: [], evidence: { label: 'znak održavanja', atMs: null } };
  }
  const outcome = m.finished ? m.outcome : null;
  const facts: OpsFact[] = [
    { label: 'Zadnji znak', value: atAgo(m.updatedAtMs, nowMs) },
    { label: 'Ishod', value: outcome === null ? (m.finished ? 'nije naveden' : 'u tijeku') : OUTCOME_LABEL[outcome] ?? outcome },
    { label: 'Faza', value: m.phase },
    { label: 'Aktivno izdanje', value: m.active ?? 'nije navedeno' },
    ...(m.candidate ? [{ label: 'Kandidat', value: m.candidate }] : []),
    ...(m.reason ? [{ label: 'Razlog obnove', value: m.reason }] : []),
    { label: 'Greške', value: m.errors.length ? m.errors.join(', ') : 'nema' },
  ];
  const evidence = { label: 'zadnji znak održavanja', atMs: m.updatedAtMs };
  const age = (nowMs - m.updatedAtMs) / 1000;
  const errors = m.errors.length ? ` (${m.errors.join(', ')})` : '';
  if (age > MAINTENANCE_STALE_HOURS * 3600) {
    return {
      ...base, level: 'fault', facts, evidence,
      headline: `Zadnji znak održavanja bio je prije ${formatSpan(age)}, a očekuje se svakih 6 h.`,
      action: 'Provjeri vremenski okidač održavanja na poslužitelju.',
    };
  }
  if (outcome === null) {
    return { ...base, level: 'ok', headline: m.finished ? 'Održavanje je završilo bez navedenog ishoda.' : `Održavanje upravo radi (faza ${m.phase}).`, facts, evidence };
  }
  if (outcome === 'manual-recovery-required') {
    return { ...base, level: 'fault', headline: `Održavanje traži ručni zahvat${errors}.`, facts, evidence };
  }
  if (['failed', 'reverted', 'activation-pending', 'revert-pending', 'blocked-failed-candidate'].includes(outcome)) {
    return { ...base, level: 'warn', headline: `Održavanje: ${OUTCOME_LABEL[outcome]}${errors}.`, facts, evidence };
  }
  if (['up-to-date', 'candidate-ready', 'published'].includes(outcome)) {
    return { ...base, level: 'ok', headline: `Održavanje: ${OUTCOME_LABEL[outcome]}; zadnji znak prije ${formatSpan(age)}.`, facts, evidence };
  }
  return { ...base, level: 'warn', headline: `Nepoznat ishod održavanja: ${outcome}.`, facts, evidence };
}

export function learningCheck(l: TransitHealthView['learning'], nowMs: number): OpsCheck {
  const base = { id: 'learning' as const, title: 'Učenje modela' };
  const evidence = { label: HEALTH_EVIDENCE, atMs: nowMs };
  if (l === 'absent') return { ...base, level: 'unknown', headline: 'Blizanac još ne javlja epohu učenja.', facts: [], evidence };
  if (l === 'malformed') return { ...base, level: 'unknown', headline: 'Podatak o epohi učenja nije čitljiv.', facts: [], evidence };
  if (l === null) {
    return {
      ...base, level: 'warn', evidence,
      headline: 'Radi naslijeđeno učenje; nova epoha nije pokrenuta.',
      facts: [{ label: 'Posljedica', value: 'stara mjerenja zadržavanja i čekanja na križanjima i dalje ulaze u plan' }],
      action: 'Novu epohu pokreni nakon provjerene snimke stanja.',
    };
  }
  const facts: OpsFact[] = [
    { label: 'Epoha', value: String(l.epoch) },
    { label: 'Metoda', value: l.method },
    { label: 'Pokrenuta', value: atAgo(l.activatedAtMs, nowMs) },
    ...(l.checkpointAtMs === null ? [] : [{ label: 'Zadnja kontrolna točka', value: atAgo(l.checkpointAtMs, nowMs) }]),
  ];
  return {
    ...base, level: 'ok', facts,
    evidence: l.checkpointAtMs === null ? evidence : { label: 'zadnja kontrolna točka učenja', atMs: l.checkpointAtMs },
    headline: `Epoha ${l.epoch} (${l.method}) od ${formatAt(l.activatedAtMs, nowMs)}.`,
  };
}

function hourName(c: HourCell): string {
  return `${formatDay(c.day)} ${c.hour} h`;
}

export function gapsCheck(g: GapSummary | null, windowDays: number): OpsCheck {
  const base = { id: 'gaps' as const, title: 'Praznine u promatranju' };
  if (g === null) return { ...base, level: 'unknown', headline: 'Satni zapisi blizanca nisu pročitani.', facts: [], evidence: { label: 'satni brojači nisu pročitani', atMs: null } };
  const counts = (c: GapSummary['last24']): string =>
    `${c.observed} s podacima · ${c.zero} bez novih podataka · ${c.missing} bez zapisa`;
  const w = g.window;
  const facts: OpsFact[] = [
    { label: 'Zadnja 24 sata', value: counts(g.last24) },
    {
      label: `Razdoblje (${windowDays} d)`,
      value: `${counts(w)}${w.before ? ` · ${w.before} prije prvog zapisa` : ''}${w.legacy ? ` · od toga ${w.legacy} po staroj metodi` : ''}`,
    },
    { label: 'Zadnja praznina u razdoblju', value: g.lastGap === null ? 'nema' : `${hourName(g.lastGap)} (${g.lastGap.cls === 'missing' ? 'bez zapisa' : 'bez novih podataka'})` },
  ];
  const latest = g.latestComplete;
  const evidence = { label: latest === null ? 'satni brojači' : `satni brojači do ${hourName(latest)}`, atMs: null };
  if (!g.recorded) return { ...base, level: 'fault', headline: 'Blizanac još nije zapisao nijedan satni brojač.', facts, evidence };
  if (latest !== null && latest.cls === 'missing') {
    return { ...base, level: 'fault', headline: `Zadnji puni sat (${latest.hour} h) nema nijedan zapis blizanca.`, facts, evidence };
  }
  if (latest !== null && latest.cls === 'zero') {
    return { ...base, level: 'fault', headline: `U zadnjem punom satu (${latest.hour} h) nije prihvaćen nijedan novi okvir.`, facts, evidence };
  }
  const l = g.last24;
  if (l.missing > 0 || l.zero > 0) {
    const parts = [l.missing ? `${hours(l.missing)} bez zapisa` : '', l.zero ? `${hours(l.zero)} bez novih podataka` : ''].filter(Boolean);
    return { ...base, level: 'warn', headline: `U zadnja 24 sata: ${parts.join(' i ')}.`, facts, evidence };
  }
  if (l.observed === 0) return { ...base, level: 'unknown', headline: 'Za zadnja 24 sata još nema zapisa.', facts, evidence };
  const headline = l.before > 0
    ? `Svi zabilježeni sati od zadnja 24 (${l.observed}) imaju prihvaćene podatke.`
    : 'Sva zadnja 24 puna sata imaju prihvaćene podatke.';
  return { ...base, level: 'ok', headline, facts, evidence };
}

const LEVEL_RANK: Readonly<Record<OpsLevel, number>> = { fault: 0, warn: 1, unknown: 2, ok: 3 };

/** Every check, faults first, then warnings, unknowns and OKs, each group in CHECK_ORDER. */
export function opsChecks(input: OpsInput): OpsCheck[] {
  const { nowMs, health } = input;
  const checks: OpsCheck[] = [
    acquisitionCheck(health.collector, nowMs),
    freshnessCheck(health.collector, nowMs),
    gapsCheck(input.gaps, input.windowDays),
    joinsCheck(health.collector),
    departuresCheck(input.departures, nowMs),
    releaseCheck(health.release, nowMs),
    maintenanceCheck(input.maintenance, nowMs),
    deploymentCheck(health.deployment, nowMs),
    learningCheck(health.learning, nowMs),
    recordingCheck(health.collector),
  ];
  return checks
    .map((check, index) => ({ check, index }))
    .sort((a, b) => LEVEL_RANK[a.check.level] - LEVEL_RANK[b.check.level] || CHECK_ORDER.indexOf(a.check.id) - CHECK_ORDER.indexOf(b.check.id) || a.index - b.index)
    .map(({ check }) => check);
}

/** How many checks are at each level. */
export function levelCounts(checks: readonly OpsCheck[]): Record<OpsLevel, number> {
  const out: Record<OpsLevel, number> = { fault: 0, warn: 0, unknown: 0, ok: 0 };
  for (const c of checks) out[c.level] += 1;
  return out;
}
