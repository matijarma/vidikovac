// Words and numbers for the v2 /statistika/ page. Two kinds of time appear:
//   civil days ("2026-11-14") and bands, already resolved by the Worker and
//   formatted here as text, never re-derived through a Date in the reader's
//   zone;
//   instants (epoch ms), formatted with Intl in Europe/Zagreb, explicitly.
// Durations are evidence bounds. A lower bound is rounded down and an upper
// bound up (outward), so a shown range always contains the measured one, and a
// point is only ever shown as approximate. Nothing here turns null into 0.
import type { BoardingProxyKind, TransitMode } from '../../../shared/transit-observations';
import {
  TRANSIT_BAND_HOURS,
  type DurationPublicationStatistic,
  type ReportDataStatus,
  type TerminalRole,
  type TransitDayClass,
  type TransitPublicReason,
  type TransitReportDays,
  type TransitTimeBand,
} from '../../../shared/statistika-v2';
import { TRANSIT_TODAY_STALE_MS, type TransitTodayReason } from '../../../shared/statistika-v2-today';
import type { PublicUsageRowKey } from '../../../shared/statistika-v2';
import { WAIT_PUBLICATION_POLICY } from '../../../shared/passenger-wait';

const ZONE = 'Europe/Zagreb';
const DATE_TIME = new Intl.DateTimeFormat('hr-HR', { timeZone: ZONE, day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const CLOCK = new Intl.DateTimeFormat('hr-HR', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const CLOCK_S = new Intl.DateTimeFormat('hr-HR', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const INTEGER = new Intl.NumberFormat('hr-HR', { maximumFractionDigits: 0 });
const ONE_DECIMAL = new Intl.NumberFormat('hr-HR', { maximumFractionDigits: 1 });
const PLURAL = new Intl.PluralRules('hr-HR');

/** No-break space: a figure never parts from its unit at a line end ("95 %", "06–22 h", "4 min"). */
export const NB = '\u00a0';
/** A dash for a value that does not exist. Never a zero. */
export const NONE = '–';
/** The words for a people count the threshold leaves unpublished. */
export const NO_PUBLISHED = 'nema objavljivog broja';

export type Forms = readonly [string, string, string];
export function plural(n: number, forms: Forms): string {
  const rule = PLURAL.select(n);
  return rule === 'one' ? forms[0] : rule === 'few' ? forms[1] : forms[2];
}
export function num(n: number): string {
  return INTEGER.format(n);
}
export function count(n: number, forms: Forms): string {
  return `${num(n)} ${plural(n, forms)}`;
}

export const FORMS = {
  dan: ['dan', 'dana', 'dana'],
  sat: ['sat', 'sata', 'sati'],
  razmak: ['provjereni razmak', 'provjerena razmaka', 'provjerenih razmaka'],
  prolazak: ['prolazak', 'prolaska', 'prolazaka'],
  polazak: ['polazak', 'polaska', 'polazaka'],
  zaustavljanje: ['zaustavljanje', 'zaustavljanja', 'zaustavljanja'],
  put: ['put', 'puta', 'puta'],
  /** The participle before a count of days: "izmjeren 1", "izmjerena 2", "izmjereno 5". */
  izmjeren: ['izmjeren', 'izmjerena', 'izmjereno'],
} as const satisfies Record<string, Forms>;

// ---- civil days (text only) ---------------------------------------------

function civil(day: string): [string, number, number] | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  return m ? [m[1]!, Number(m[2]), Number(m[3])] : null;
}

/** "14. 11. 2026." from "2026-11-14"; the text as given when it is not a civil day. */
export function dayLong(day: string): string {
  const c = civil(day);
  return c ? `${c[2]}. ${c[1]}. ${c[0]}.` : day;
}

/** "14. 11." */
export function dayShort(day: string): string {
  const c = civil(day);
  return c ? `${c[2]}. ${c[1]}.` : day;
}

/** "14.–27. 11. 2026." within one month, "28. 11. – 11. 12. 2026." across months, full dates across years. */
export function daySpan(from: string, through: string): string {
  const a = civil(from);
  const b = civil(through);
  if (!a || !b) return `${from} – ${through}`;
  if (from === through) return dayLong(from);
  if (a[0] === b[0] && a[1] === b[1]) return `${a[2]}.–${b[2]}. ${b[1]}. ${b[0]}.`;
  if (a[0] === b[0]) return `${a[2]}. ${a[1]}. – ${b[2]}. ${b[1]}. ${b[0]}.`;
  return `${dayLong(from)} – ${dayLong(through)}`;
}

// ---- instants, explicitly in Zagreb ---------------------------------------

/** "28. 11. 2026. u 06:00" (Zagreb). */
export function instant(ms: number): string {
  const parts = DATE_TIME.formatToParts(ms);
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${Number(get('day'))}. ${Number(get('month'))}. ${get('year')}. u ${get('hour')}:${get('minute')}`;
}

/** "06:00" (Zagreb). */
export function clock(ms: number): string {
  return CLOCK.format(ms);
}

/** "06:00:05" (Zagreb). */
export function clockSeconds(ms: number): string {
  return CLOCK_S.format(ms);
}

// ---- durations as evidence bounds -----------------------------------------

function minutesText(sec: number): string {
  return ONE_DECIMAL.format(sec / 60);
}

/** The step a wait of this size is shown at: half minutes below ten minutes, whole minutes above. */
function waitStep(sec: number): number {
  return sec < 600 ? 30 : 60;
}
const floorTo = (sec: number, step: number): number => Math.floor(sec / step) * step;
const ceilTo = (sec: number, step: number): number => Math.ceil(sec / step) * step;

export interface WaitText {
  /** The figure without its unit, "4–6", "≈ 5", "najmanje 4"; NONE when there is no lower bound. */
  value: string;
  unit: 'min' | '';
  /** The same as one phrase, for prose and screen readers: "od 4 do 6 minuta". */
  phrase: string;
  kind: 'point' | 'range' | 'open' | 'none';
}

/**
 * A passenger wait from its evidence bounds (seconds). Outward: the lower bound
 * rounds down and the upper up, to half minutes below ten minutes and whole
 * minutes above. Equal bounds read as approximate ("≈ 5"), never exact; an
 * absent upper bound reads "najmanje"; an absent lower bound is no value.
 */
export function waitText(lowerSec: number | null, upperSec: number | null): WaitText {
  if (lowerSec === null || !Number.isFinite(lowerSec)) return { value: NONE, unit: '', phrase: 'nema vrijednosti', kind: 'none' };
  if (upperSec === null || !Number.isFinite(upperSec)) {
    const lo = minutesText(floorTo(lowerSec, waitStep(lowerSec)));
    return { value: `najmanje ${lo}`, unit: 'min', phrase: `najmanje ${lo}${NB}min, bez gornje granice`, kind: 'open' };
  }
  if (lowerSec === upperSec) {
    const step = waitStep(lowerSec);
    const near = minutesText(Math.round(lowerSec / step) * step);
    return { value: `≈ ${near}`, unit: 'min', phrase: `približno ${near}${NB}min`, kind: 'point' };
  }
  const step = waitStep(upperSec);
  const lo = floorTo(lowerSec, step);
  const hi = ceilTo(upperSec, step);
  if (lo === hi) return { value: `≈ ${minutesText(lo)}`, unit: 'min', phrase: `približno ${minutesText(lo)}${NB}min`, kind: 'point' };
  return { value: `${minutesText(lo)}–${minutesText(hi)}`, unit: 'min', phrase: `od ${minutesText(lo)} do ${minutesText(hi)}${NB}min`, kind: 'range' };
}

/** A signed wait difference (schedule excess), outward: "+0,5 do +2 min", "−1 do +1 min". */
export function signedWaitText(lowerSec: number | null, upperSec: number | null): string {
  if (lowerSec === null || upperSec === null) return NONE;
  const step = waitStep(Math.max(Math.abs(lowerSec), Math.abs(upperSec)));
  const sign = (sec: number): string => (sec > 0 ? `+${minutesText(sec)}` : sec < 0 ? `−${minutesText(-sec)}` : '0');
  const lo = floorTo(lowerSec, step);
  const hi = ceilTo(upperSec, step);
  return lo === hi ? `≈ ${sign(lo)}${NB}min` : `${sign(lo)} do ${sign(hi)}${NB}min`;
}

/** A vehicle duration (dwell, crossing wait) from its bounds: "20–25 s", "≈ 40 s", "1,5–3 min", "najmanje 20 s". */
export function durationText(lowerSec: number | null, upperSec: number | null): string {
  if (lowerSec === null || !Number.isFinite(lowerSec)) return NONE;
  const unitOf = (sec: number): 's' | 'min' => (sec < 120 ? 's' : 'min');
  const stepOf = (sec: number): number => (sec < 120 ? 5 : sec < 600 ? 30 : 60);
  const show = (sec: number, unit: 's' | 'min'): string => (unit === 's' ? num(sec) : minutesText(sec));
  if (upperSec === null || !Number.isFinite(upperSec)) {
    const unit = unitOf(lowerSec);
    return `najmanje ${show(floorTo(lowerSec, stepOf(lowerSec)), unit)}${NB}${unit}`;
  }
  const unit = unitOf(upperSec);
  const step = stepOf(upperSec);
  if (lowerSec === upperSec) return `≈ ${show(Math.round(lowerSec / step) * step, unit)}${NB}${unit}`;
  const lo = floorTo(lowerSec, step);
  const hi = ceilTo(upperSec, step);
  return lo === hi ? `≈ ${show(lo, unit)}${NB}${unit}` : `${show(lo, unit)}–${show(hi, unit)}${NB}${unit}`;
}

/** Exposure in hours: "224 h", "3,5 h", "manje od 0,1 h" for a sliver, a dash for nothing measured. */
export function hours(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return NONE;
  if (ms === 0) return `0${NB}h`;
  const h = ms / 3_600_000;
  if (h < 0.1) return `manje od 0,1${NB}h`;
  return `${h >= 10 ? INTEGER.format(Math.floor(h)) : ONE_DECIMAL.format(Math.floor(h * 10) / 10)}${NB}h`;
}

/** part/whole as a share, rounded DOWN to one decimal so a threshold is never overstated; null with no whole. */
export function share(part: number | null, whole: number | null): string | null {
  if (part === null || whole === null || !(whole > 0)) return null;
  return percent((part / whole) * 100);
}

/** A percentage already computed (0..100), rounded down to one decimal. */
export function percent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return NONE;
  // The epsilon only absorbs binary noise (94.9 arriving as 94.89999…); it never rounds a real 94.85 up.
  return `${ONE_DECIMAL.format(Math.floor(value * 10 + 1e-9) / 10)}${NB}%`;
}

// ---- the closed vocabularies ----------------------------------------------

export const DAYS_LABEL: Record<TransitReportDays, string> = { 7: '7 dana', 14: '14 dana', 30: '30 dana', 90: '90 dana' };

export const DAY_CLASS_LABEL: Record<TransitDayClass, string> = { all: 'Svi dani', weekday: 'Radni dani', weekend: 'Vikend' };
const DAY_CLASS_PHRASE: Record<TransitDayClass, string> = { all: 'svi dani', weekday: 'samo radni dani', weekend: 'samo vikendi' };

export const BAND_NAME: Record<TransitTimeBand, string> = {
  day: 'Dnevno', all: 'Cijeli dan', morning: 'Jutro', midday: 'Sredina dana', afternoon: 'Poslijepodne', evening: 'Večer', night: 'Noć',
};

const pad = (h: number): string => String(h % 24).padStart(2, '0');

/** "06–22 h", "22–06 h" (night: the two parts of each date, joined at midnight). */
export function bandHours(band: TransitTimeBand): string {
  const parts = TRANSIT_BAND_HOURS[band];
  if (parts.length === 2 && parts[0]![0] === 0 && parts[1]![1] === 24) return `${pad(parts[1]![0])}–${pad(parts[0]![1])}${NB}h`;
  return parts.map(([a, b]) => `${pad(a)}–${b === 24 ? '24' : pad(b)}${NB}h`).join(', ');
}

/** "Dnevno (06–22 h)". */
export function bandLabel(band: TransitTimeBand): string {
  return `${BAND_NAME[band]} (${bandHours(band)})`;
}

/** "svi dani, dnevno 06–22 h". */
export function windowPhrase(day: TransitDayClass, band: TransitTimeBand): string {
  return `${DAY_CLASS_PHRASE[day]}, ${BAND_NAME[band].toLowerCase()} ${bandHours(band)}`;
}

export const MODE_LABEL: Record<TransitMode, string> = { tram: 'Tramvaj', bus: 'Autobus' };
export const MODE_NOUN: Record<TransitMode, Forms> = { tram: ['tramvaj', 'tramvaja', 'tramvaja'], bus: ['autobus', 'autobusa', 'autobusa'] };

export const PROXY_LABEL: Record<BoardingProxyKind, string> = {
  arrival: 'dolazak na stajalište',
  'terminal-departure': 'polazak s početnog stajališta',
};

export const TERMINAL_LABEL: Record<TerminalRole, string> = {
  none: 'usputno stajalište',
  outbound: 'početno stajalište (okretište)',
  inbound: 'završno stajalište (okretište)',
};

export const STATUS_LABEL: Record<ReportDataStatus, string> = { ready: 'spremno', collecting: 'mjerenje u tijeku', unavailable: 'nije dostupno' };

const P = WAIT_PUBLICATION_POLICY;
/** shared/motion/episodes.ts BLOCKAGE_SEC in minutes (a test pins the two together; the page does not load that module). */
export const BLOCKAGE_MIN = 5;
/** One sentence per code of every closed list in shared/statistika-v2.ts and shared/statistika-v2-today.ts; the type makes a missing one a build error. */
export const REASON_TEXT: Readonly<Record<TransitPublicReason | TransitTodayReason, string>> = {
  // the report
  'no-collected-evidence': 'za ovaj izbor još nema nijednog izmjerenog sata',
  'missing-hourly-evidence': 'za dio odabranih sati još nema podataka; ti sati vode se kao nepoznati, a ne kao nula',
  'history-unavailable': 'spremište mjerenja trenutačno se ne može pročitati',
  'query-too-large': 'odabir je prevelik za jedan izvještaj; odaberi kraće razdoblje, stajalište, liniju ili križanje',
  'catalogue-names-unavailable': 'popis stajališta nije se mogao pročitati, pa su neka mjesta navedena oznakom umjesto imenom',
  // the catalogue
  'catalogue-unavailable': 'popis stajališta i križanja trenutačno se ne može pročitati',
  'unpinned-timetable': 'vozni red još nije vezan uz provjereno izdanje',
  // every row
  'provisional-hourly-evidence': 'dio sati još nije zaključen, pa se broj može promijeniti',
  // the passenger-wait gate
  'empty-exposure': 'za ovaj izbor još nema promatranog vremena',
  'missing-accounting': 'nedostaje evidencija planiranih i opaženih polazaka',
  'too-few-qualified-headways': `premalo provjerenih razmaka između vozila (treba najmanje ${P.minQualifiedHeadways})`,
  'too-few-service-dates': `premalo dana mjerenja (treba najmanje ${P.minServiceDates})`,
  'fresh-joined-coverage-below-95': `svježe i povezane podatke ima manje od ${P.minFreshJoinedPercent}${NB}% promatranog vremena`,
  'no-relevant-expected-opportunities': 'vozni red za ovaj izbor nema očekivanih polazaka',
  'accounted-opportunities-below-90': `za manje od ${P.minAccountedPercent}${NB}% planiranih polazaka znamo jesu li prošli`,
  'unbounded-upper': 'za dio vremena ne znamo kad je došlo sljedeće vozilo, pa nema gornje granice',
  // dwell and crossing rows
  'insufficient-qualified-episodes': 'premalo provjerenih prolazaka (treba najmanje 30 u najmanje 3 dana)',
  'terminal-layover': 'stajanje na okretištu, a ne zadržavanje na usputnom stajalištu',
  blockage: `dugi zastoj, ${BLOCKAGE_MIN}${NB}minuta ili više; prikazuje se zasebno`,
  'uncertain-long': `trajanje bez pouzdane gornje granice ili dulje od ${BLOCKAGE_MIN}${NB}minuta; prikazuje se zasebno`,
  // next departures
  'arrivals-unavailable': 'polasci se trenutačno ne mogu pročitati',
  'board-expired': 'vozni red za ovo stajalište je istekao, pa nema važećih polazaka',
  'catalogue-pending': 'u tijeku je prijelaz na novi vozni red; dotad nema procjena dolaska',
  'no-qualified-forecast': 'nijedna procjena dolaska za ovo stajalište još nije prošla provjeru točnosti; vremena su iz voznog reda',
  'forecast-source-unavailable': 'podaci o vozilima trenutačno nisu dostupni; vremena su iz voznog reda',
  'horizon-not-qualified': 'procjena za toliko unaprijed još nije prošla provjeru točnosti',
  'forecast-unqualified': 'procjena nije provjerena ili joj je provjera istekla',
  'forecast-stale': 'procjena je zastarjela',
  'scheduled-arrival-unknown': 'poznato je samo vrijeme polaska, a ne i dolaska',
  'cancellation-unconfirmed': 'vožnja je označena kao otkazana, ali to nije potvrđeno, pa ostaje na popisu',
  // usage
  'usage-unavailable': 'brojila se trenutačno ne mogu pročitati',
  // today so far ('history-unavailable' is shared with the report)
  'no-observation-yet': 'mjerenje još nije zabilježilo nijedan prolazak vozila',
  'no-passages-today': 'danas na ovom stajalištu još nismo zabilježili nijedan prolazak ove linije u ovom smjeru',
  'single-passage': 'danas je zabilježen tek jedan prolazak, pa razmaka između vozila još nema',
  'observation-stale': `najnoviji podaci o vozilima stariji su od ${TRANSIT_TODAY_STALE_MS / 60_000}${NB}minuta, pa se brojevi zasad ne mijenjaju`,
  'read-truncated': 'današnjih podataka ima više nego što jedno čitanje obuhvaća, pa brojevi vrijede samo za pročitani dio dana',
  'selection-unknown': 'popis stajališta ne poznaje ovo stajalište s ovom linijom i smjerom',
};

/**
 * Short forms of the codes a whole table tends to repeat row after row. A cell
 * carries the short form; the table says the full sentence once, under its
 * caption (v2-render.ts reasonNote).
 */
export const REASON_SHORT: Readonly<Partial<Record<TransitPublicReason, string>>> = {
  'missing-hourly-evidence': 'dio sati bez podataka',
  'provisional-hourly-evidence': 'dio sati nije zaključen',
  'insufficient-qualified-episodes': 'premalo prolazaka',
};

/**
 * A reason code in words. Every code a producer may emit is in a closed list
 * of the contract and has its sentence above. A code from a newer producer
 * than this page is shown as itself, never dropped and never guessed at.
 */
export function reasonText(code: string): string {
  return (REASON_TEXT as Record<string, string>)[code] ?? `razlog koji ova inačica stranice još ne opisuje (oznaka „${code}”)`;
}

/** The statistic a dwell or crossing estimate gives, as a column heading. */
export const STATISTIC_LABEL: Record<DurationPublicationStatistic, string> = { median: 'Medijan' };
/** The same in a sentence. */
export const STATISTIC_PHRASE: Record<DurationPublicationStatistic, string> = {
  median: 'medijan: polovica prolazaka trajala je kraće, polovica dulje',
};

/** The usage rows: the pages that were opened, and the small days folded together. */
export const SURFACE_LABEL: Record<PublicUsageRowKey, string> = {
  dashboard: 'Aplikacija',
  about: 'O aplikaciji',
  statistika: 'Statistika',
  snimka: 'Snimka štrajka',
  proposal: 'Prijava',
  sources: 'Izvori',
  privacy: 'Privatnost',
  accessibility: 'Pristupačnost',
  ostalo: 'Ostalo (spojeni mali brojevi)',
};
