// Emails to the person who runs the app, only when a person is needed. One short message per problem, repeated once a
// day while it lasts, and one when it is over. What is a problem and what the message says is decided here, purely;
// CatalogueDO gathers the facts every ten minutes and sends. The address is a secret (ALERT_EMAIL_TO): this repository
// is public. If the whole Worker is down it cannot write; nothing here pretends otherwise.
import { STORAGE_GUARD_BYTES, type StorageSight } from './storage-guard';
import { allowanceBackAt } from '../storage-limit';

const HOUR = 3_600_000, DAY = 24 * HOUR;
export const URGENT_DEPARTURE_DAYS = 4;
export const UNMATCHED_ALERT_MS = 2 * HOUR;
export const LIVE_DATA_ALERT_S = 3600;
export const SOURCE_ALERT_MS = DAY;
/** Zagreb hours in which vehicles are surely on the road. */
export const SERVICE_FROM_HOUR = 5, SERVICE_TO_HOUR = 23;

export interface AlertState {
  /** Problem -> when it began. */
  since: Record<string, number>;
  /** Problem -> when it was last written about. */
  sent: Record<string, number>;
  /** The address already greeted, hashed. */
  greeted: string | null;
  sourcesAt: number;
  /** When the stored bytes were last added up, and how many there were. */
  storageAt: number;
  storedBytes?: number;
  /** When a message last went out, and why the last try failed, until one goes out again. */
  lastSentAt: number | null;
  failure: { at: number; error: string } | null;
}
export const NO_ALERTS: AlertState = { since: {}, sent: {}, greeted: null, sourcesAt: 0, storageAt: 0, lastSentAt: null, failure: null };

/** What is told about the emails themselves: they must not fail unseen. */
export interface AlertsView { on: boolean; lastSentAt: number | null; failure: AlertState['failure'] }

/** Why a message could not be sent, without any address in it. */
export function mailError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code, message = error instanceof Error ? error.message : 'unknown-error';
  return `${typeof code === 'string' ? `${code}: ` : ''}${message}`.replace(/\S+@\S+/g, '(adresa)').slice(0, 200);
}

/** What was seen. A null part was not seen just now: it neither starts nor ends a problem. */
export interface AlertSight {
  now: number;
  /** The Zagreb hour, 0 to 23. */
  hour: number;
  /** Until when the live departures reach; they are cut again a week before the end, so little left means that fails. */
  validUntil: number | null;
  /** Since when over half of the live trips are unknown; `false` when they are known. */
  unmatchedSince: number | false | null;
  /** The age of ZET's live data, seconds. */
  liveAgeSeconds: number | null;
  sources: { id: string; name: string; live: boolean; /** When it was last read. */ at?: string }[] | null;
  /** Whether Cloudflare refuses the databases for the rest of the day (worker/storage-limit.ts). */
  dayLimit: boolean | null;
  /** What R2 holds, once a day (storage-guard.ts). */
  storage: StorageSight | null;
}
export interface Mail { problem: string; over: boolean; subject: string; text: string }

interface Problem { key: string; /** When it began. */ since: number; /** How long it must last before anyone is written to. */ hold: number; subject: string; text: string }

const PAGE = 'https://kajima.924732.xyz/statistika/';
const gigabytes = (bytes: number): string => (bytes / 1e9).toFixed(1).replace('.', ',');
const days = (ms: number): string => { const n = Math.max(0, Math.floor(ms / DAY)); return n === 1 ? '1 dan' : `${n} dana`; };

export function decideAlerts(before: AlertState, sight: AlertSight): { state: AlertState; mails: Mail[] } {
  const { now } = sight, state: AlertState = { ...before, since: { ...before.since }, sent: { ...before.sent } };
  const current: Problem[] = [], seen = new Set<string>();
  const report = (key: string, problem: Omit<Problem, 'key'> | null): void => { seen.add(key); if (problem) current.push({ key, ...problem }); };

  if (sight.validUntil !== null) {
    const left = sight.validUntil - now;
    report('timetable', left < URGENT_DEPARTURE_DAYS * DAY ? { since: now, hold: 0,
      subject: left > 0 ? `Vozni red ističe za ${days(left)}` : 'Vozni red je istekao',
      text: `Aplikacija ne uspijeva objaviti svjež vozni red. ${left > 0 ? `Polasci na stajalištima vrijede još ${days(left)}, a zatim nestaju iz aplikacije.` : 'Polazaka ZET-a više nema u aplikaciji.'}\n\nOvo treba tebe: pogledaj zapis zadnje gradnje na Cloudflareu (Workers & Pages, kajima, Builds).` } : null);
  }
  if (sight.unmatchedSince !== null) {
    report('unmatched', sight.unmatchedSince === false ? null : { since: sight.unmatchedSince, hold: UNMATCHED_ALERT_MS,
      subject: 'Vozila se ne prepoznaju po voznom redu',
      text: 'Više od polovice vozila na karti već dva sata ne odgovara voznom redu koji aplikacija ima. Vozila se i dalje vide, ali bez pouzdanih dolazaka i kašnjenja.\n\nAplikacija sama pokušava preuzeti novi vozni red. Treba tebe samo ako ova poruka stigne i sutra.' });
  }
  const running = sight.hour >= SERVICE_FROM_HOUR && sight.hour < SERVICE_TO_HOUR;
  if (sight.liveAgeSeconds !== null && (running || sight.liveAgeSeconds < LIVE_DATA_ALERT_S)) {
    report('live-data', sight.liveAgeSeconds < LIVE_DATA_ALERT_S ? null : { since: now - sight.liveAgeSeconds * 1000, hold: 0,
      subject: 'ZET ne šalje položaje vozila',
      text: 'Već sat vremena nema novih položaja vozila. Na karti nema vozila, a polasci se prikazuju samo po voznom redu.\n\nNajčešće je kvar kod ZET-a i prođe sam. Treba tebe samo ako ZET-ova vlastita karta radi, a naša ne.' });
  }
  for (const source of sight.sources ?? []) {
    const key = `source:${source.id}`;
    report(key, source.live ? null : { since: before.since[key] ?? now, hold: SOURCE_ALERT_MS, subject: `Izvor ne radi: ${source.name}`,
      text: `Izvor „${source.name}” već cijeli dan ne daje svježe podatke. Aplikacija prikazuje zadnje dobre dok nisu prestari, a zatim taj dio ostaje prazan.\n\nTreba tebe samo ako potraje: izvor je možda promijenio adresu ili oblik podataka.` });
  }

  if (sight.dayLimit !== null) {
    report('day-limit', !sight.dayLimit ? null : { since: now, hold: 0,
      subject: 'Potrošen je dnevni besplatni limit baze',
      text: `Aplikacija je danas potrošila besplatni limit baze na Cloudflareu. Karta, vozila, vrijeme i događanja rade i dalje, ali dio podataka za statistiku danas može nedostajati. Ovo ne košta ništa.\n\nLimit se sam obnavlja u ${String(allowanceBackAt(now)).padStart(2, '0')}:00. Treba tebe samo ako ova poruka stigne i sutra.` });
  }
  if (sight.storage !== null) {
    const { bytes, removed } = sight.storage, full = bytes > STORAGE_GUARD_BYTES;
    report('storage', !full && !removed ? null : { since: now, hold: 0,
      subject: full ? 'Pohrana se puni' : 'Pohrana je očišćena',
      text: full ? `U pohrani na Cloudflareu je ${gigabytes(bytes)} GB, a iznad 10 GB se naplaćuje. Aplikacija nema više što sama obrisati.\n\nOvo treba tebe: pogledaj što zauzima mjesto (R2, kajima-maps i kajima-recordings).`
        : `Pohrana je prešla ${gigabytes(STORAGE_GUARD_BYTES)} od besplatnih 10 GB, pa je aplikacija obrisala najstarije sirove dnevne arhive (${removed}). Sada je zauzeto ${gigabytes(bytes)} GB. Ne trebaš ništa učiniti.` });
  }

  const mails: Mail[] = [];
  for (const problem of current) {
    state.since[problem.key] = before.since[problem.key] ?? problem.since;
    const last = state.sent[problem.key];
    if (now - Math.min(state.since[problem.key], problem.since) >= problem.hold && (last === undefined || now - last >= DAY)) {
      mails.push({ problem: problem.key, over: false, subject: problem.subject, text: `${problem.text}\n\nStanje: ${PAGE}` });
    }
  }
  for (const key of new Set([...Object.keys(before.since), ...Object.keys(before.sent)])) {
    if (!seen.has(key) || current.some((p) => p.key === key)) continue;
    delete state.since[key];
    if (before.sent[key] !== undefined) mails.push({ problem: key, over: true, ...OVER(key, sight) });
  }
  return { state, mails };
}
function OVER(key: string, sight: AlertSight): { subject: string; text: string } {
  const name = key.startsWith('source:') ? sight.sources?.find((s) => `source:${s.id}` === key)?.name ?? key.slice(7) : null;
  const what = name !== null ? `Izvor „${name}” opet radi` : ({ timetable: 'Vozni red je opet u redu', unmatched: 'Vozila se opet prepoznaju po voznom redu', 'live-data': 'Položaji vozila opet stižu',
    'day-limit': 'Dnevni limit baze je obnovljen', storage: 'Pohrana je opet u redu' } as Record<string, string>)[key] ?? 'Problem je riješen';
  return { subject: `Riješeno: ${what}`, text: `${what}. Ne trebaš ništa učiniti.` };
}

/** The state after `mail` went out: only then is it counted as said, so one that failed is tried again on the next look. */
export function markSent(state: AlertState, mail: Mail, now: number): AlertState {
  const sent = { ...state.sent };
  if (mail.over) delete sent[mail.problem]; else sent[mail.problem] = now;
  return { ...state, sent, lastSentAt: now, failure: null };
}

export const GREETING = {
  subject: 'Obavijesti za Kaj ima? su uključene',
  text: `Ovo je probna poruka. Od sada ti aplikacija piše samo kad nešto traži tebe: jednom na dan dok problem traje i jednom kad prođe.\n\nStanje: ${PAGE}`,
};

/** What a source is called in a message. A part of a composite source is named after it: "događanja: skupstina". */
const SOURCE_NAMES: Record<string, string> = {
  prometnice: 'zatvorene prometnice (Grad Zagreb)', 'dhmz-now': 'trenutačno vrijeme (DHMZ)', 'dhmz-forecast': 'prognoza (DHMZ)',
  'dhmz-cap': 'upozorenja na vrijeme (DHMZ)', emsc: 'potresi (EMSC)', glasnik: 'Službeni glasnik', 'ckan-geo': 'karte Grada (data.zagreb.hr)',
  dogadanja: 'događanja', 'kultura-zg': 'kulturni program (kultura.zagreb.hr)', programi: 'program knjižnica (KGZ)',
  'dhmz-hourly': 'prognoza po satima (DHMZ)', 'dhmz-radar': 'radar (DHMZ)', 'dhmz-bio': 'biometeorološka prognoza (DHMZ)', 'dhmz-waves': 'toplinski i hladni valovi (DHMZ)',
};
/** A slow source answers with its last good copy; only one older than this says the source itself fails. */
const SLOW_MS = 3 * HOUR;
export type SourceState = NonNullable<AlertSight['sources']>[number];

/** One module's sources as they stand: the parts one by one while any of them works, else the module as a whole. */
export function sourceStates(id: string, snapshot: { status: string; stale?: true; fetchedAt: string; sources?: Record<string, { status: string }> }, now: number): SourceState[] {
  const name = SOURCE_NAMES[id] ?? id;
  if (snapshot.stale && now - Date.parse(snapshot.fetchedAt) < SLOW_MS) return [];
  const parts = Object.entries(snapshot.sources ?? {});
  if (parts.some(([, part]) => part.status === 'live')) {
    return [{ id, name, live: true, at: snapshot.fetchedAt }, ...parts.map(([key, part]) => ({ id: `${id}/${key}`, name: `${name}: ${key}`, live: part.status === 'live', at: snapshot.fetchedAt }))];
  }
  return [{ id, name, live: snapshot.status === 'live', at: snapshot.fetchedAt }];
}
