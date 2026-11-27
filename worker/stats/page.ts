// /stats, the private operations page: what is broken first, then the trends
// and drilldowns that explain it. Croatian, zero JS, one inline <style>, no
// external request (STATS_SECURITY_HEADERS pins `default-src 'none'`).
//
// Order of the page:
//   1. Stanje sustava: one card per check (worker/stats/ops.ts), faults first,
//      each with its state, the facts it rests on and the time of the evidence.
//      This part is about now, not about the selected window.
//   2. Prikupljanje ZET-a: the collector's full current diagnostics and the
//      window's real acquisition attempts, processing outcomes and ticks.
//   3. Promatranje po satu: which hours the engine observed new data, recorded
//      a measured zero, or left no record at all (worker/stats/observation.ts).
//   4. Three kinds of use, never added together: request traffic (/hitno),
//      anonymous page engagement (page_visible / page_engaged) and signed-in
//      activity (sessions, screens, evaluation).
//   5. City source fetches (cache outcomes), the tram model's legacy
//      diagnostics and live tables, and the per-day and per-hour usage tables.
//
// Counters come from one MetricsSummary (MetricsDO.summary): window totals per
// (event, dim1, dim2), per-day sums and per-hour sums over every stored row,
// with no cap; each table reads exactly one of them. What the store does NOT
// know is said as such: a day of the window with no stored row is unavailable,
// never a zero; a 0 on a day that has rows is "0 recorded"; today and the
// current hour are still counting. Raw numbers only: rounding and folding
// happen in the City export (worker/stats/export.ts) and on /statistika/.
import type { MetricsCellTotal, MetricsSummary, ObservationRecord } from '../metrics-rows';
import { DWELL_PLAN_QUANTILE_LABEL } from '../../shared/motion/dwell';
import { HITNO_FILTER_METHOD } from '../../shared/statistika';
import { ENGAGEMENT_COHORTS, ENGAGEMENT_SURFACES } from '../../shared/engagement';
import type { DwellRow } from '../../shared/motion/dwell';
import type { JunctionRow } from '../../shared/motion/junction';
import { escapeHtml } from '../open/html';
import { civilDays, zagrebHour } from '../open/time';
import type { CollectorHealth } from '../../shared/collector-health';
import {
  LEVEL_LABEL,
  formatAgo,
  formatAt,
  formatDay,
  levelCounts,
  plural,
  opsChecks,
  parseTransitHealth,
  type DeparturesRead,
  type MaintenanceRead,
  type OpsCheck,
  type OpsLevel,
  type TransitHealthView,
} from './ops';
import { classifyHours, observationDays, summarizeGaps, zagrebHoursOf, type HourCell, type HourClass } from './observation';

export const MAX_DAYS = 365;
export const DEFAULT_DAYS = 90;
const RANGE_OPTIONS: readonly number[] = [7, 30, 90, 365];

/** Rows of the two live twin tables /stats shows: enough to read the shape
 *  of the fleet's platforms without turning the page into a thousand-row
 *  listing of "20 s, nothing measured". The tables arrive already sorted by
 *  how much is known about each entry. */
export const TWIN_TABLE_ROWS = 120;

/** Days of the hour-by-hour grid; the per-day table covers the whole window. */
export const HOUR_GRID_DAYS = 14;

/** worker/do/twin-do.ts TwinTables, structurally: the twin's live tables as
 *  the page reads them. Declared here so the page (and the browser spec that
 *  renders it) does not pull the Durable Object's module into its types. */
export interface TwinTables {
  at: number;
  dwell: DwellRow[];
  junctions: JunctionRow[];
  overrides: number;
  overridesError: string | null;
  unmatched: { stop: string; route: string | null }[];
  collector?: CollectorHealth;
}

/** The evidence the status section judges, read by the route (worker/routes/stats.ts). */
export interface OpsView {
  /** The instant the page was made, epoch ms. */
  nowMs: number;
  /** GET /api/admin/transit/health, parsed (ops.ts parseTransitHealth). */
  health: TransitHealthView;
  /** The maintenance runner's heartbeat from R2. */
  maintenance: MaintenanceRead;
  /** One ZET departure shard's validity, or null when it could not be read. */
  departures: DeparturesRead | null;
  /** MetricsDO.observationHours from `observationSince` (ops view only), or null when it could not be read. */
  observation: ObservationRecord | null;
  /** The first day `observation` covers (the window's first day, or yesterday when the window is shorter). */
  observationSince?: string;
}

export interface StatsView {
  days: number;
  /** First Zagreb day of the window, YYYY-MM-DD. */
  since: string;
  /** Today's Zagreb day, YYYY-MM-DD. */
  today: string;
  /** The Zagreb hour (0-23) the page was made in: its cells are still counting. */
  hour: number;
  /** MetricsDO.summary for since..today. */
  summary: MetricsSummary;
  /** The twin's live dwell and junction tables (F11), or null when the twin
   *  did not answer. Not counters: what the planner is using right now. */
  twin?: TwinTables | null;
  /** The operations evidence. Absent, every check that needs it is "nije dostupno". */
  ops?: OpsView;
}

type Pivot = Map<string, Map<string, number>>;

function fmt(n: number): string {
  return n.toLocaleString('hr-HR');
}

function pct(part: number, whole: number): string {
  if (whole <= 0) return '&mdash;';
  return `${((part / whole) * 100).toLocaleString('hr-HR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} %`;
}

function label(value: string): string {
  return value === '' ? '<span class="dim">(bez dimenzije)</span>' : escapeHtml(value);
}

function sum(rows: readonly MetricsCellTotal[], pred: (r: MetricsCellTotal) => boolean): number {
  let total = 0;
  for (const r of rows) if (pred(r)) total += r.count;
  return total;
}

function pivot(rows: readonly MetricsCellTotal[], event: string, rowDim: 'dim1' | 'dim2', colDim: 'dim1' | 'dim2' | null): Pivot {
  const out: Pivot = new Map();
  for (const r of rows) {
    if (r.event !== event) continue;
    const rk = r[rowDim];
    const ck = colDim === null ? 'ukupno' : r[colDim];
    let inner = out.get(rk);
    if (inner === undefined) {
      inner = new Map();
      out.set(rk, inner);
    }
    inner.set(ck, (inner.get(ck) ?? 0) + r.count);
  }
  return out;
}

/** The same pivot with its row and column keys renamed for people (unknown keys stay as they are). */
function relabel(p: Pivot, rows: Readonly<Record<string, string>>, cols: Readonly<Record<string, string>>): Pivot {
  const out: Pivot = new Map();
  for (const [rk, inner] of p) {
    const m = new Map<string, number>();
    for (const [ck, n] of inner) m.set(cols[ck] ?? ck, (m.get(cols[ck] ?? ck) ?? 0) + n);
    out.set(rows[rk] ?? rk, m);
  }
  return out;
}

function rowTotal(m: Map<string, number>): number {
  let t = 0;
  for (const v of m.values()) t += v;
  return t;
}

/** One table: a heading row, one row per first dimension, one column per second dimension, totals. */
function matrixTable(heading: string, rowLabel: string, p: Pivot, empty: string): string {
  if (p.size === 0) return `<h3>${escapeHtml(heading)}</h3><p class="empty">${escapeHtml(empty)} u spremljenim retcima razdoblja</p>`;
  const cols = [...new Set([...p.values()].flatMap((m) => [...m.keys()]))].sort((a, b) => a.localeCompare(b, 'hr'));
  const rows = [...p.entries()].sort((a, b) => rowTotal(b[1]) - rowTotal(a[1]));
  const colTotals = cols.map((c) => rows.reduce((t, [, m]) => t + (m.get(c) ?? 0), 0));
  const grand = colTotals.reduce((a, b) => a + b, 0);
  const showTotals = cols.length > 1;
  return (
    `<h3>${escapeHtml(heading)}</h3>` +
    `<div class="scroll" tabindex="0" role="region" aria-label="${escapeHtml(heading)}"><table class="tbl"><thead><tr>` +
    `<th scope="col">${escapeHtml(rowLabel)}</th>` +
    cols.map((c) => `<th scope="col" class="num">${label(c)}</th>`).join('') +
    (showTotals ? `<th scope="col" class="num">Ukupno</th>` : '') +
    `</tr></thead><tbody>` +
    rows
      .map(
        ([rk, m]) =>
          `<tr><th scope="row">${label(rk)}</th>` +
          cols.map((c) => `<td class="num${(m.get(c) ?? 0) === 0 ? ' dim' : ''}">${fmt(m.get(c) ?? 0)}</td>`).join('') +
          (showTotals ? `<td class="num">${fmt(rowTotal(m))}</td>` : '') +
          `</tr>`,
      )
      .join('') +
    `</tbody>` +
    (rows.length > 1
      ? `<tfoot><tr><th scope="row">Ukupno</th>${colTotals.map((t) => `<td class="num">${fmt(t)}</td>`).join('')}` +
        (showTotals ? `<td class="num">${fmt(grand)}</td>` : '') +
        `</tr></tfoot>`
      : '') +
    `</table></div>`
  );
}

// ---- 1. Stanje sustava --------------------------------------------------------------

const LEVEL_GLYPH: Readonly<Record<OpsLevel, string>> = { ok: '✓', warn: '!', fault: '✕', unknown: '?' };

function badge(level: OpsLevel): string {
  return `<span class="badge lvl-${level}"><span class="glyph" aria-hidden="true">${LEVEL_GLYPH[level]}</span>${LEVEL_LABEL[level]}</span>`;
}

function evidenceLine(check: OpsCheck, nowMs: number): string {
  const { label: what, atMs } = check.evidence;
  const when = atMs === null ? '' : ` · ${escapeHtml(formatAt(atMs, nowMs))} (${escapeHtml(formatAgo(atMs, nowMs))})`;
  return `<p class="evidence">Dokaz: ${escapeHtml(what)}${when}</p>`;
}

function factList(check: OpsCheck): string {
  if (check.facts.length === 0) return '';
  return `<dl class="facts">${check.facts.map((f) => `<div><dt>${escapeHtml(f.label)}</dt><dd>${escapeHtml(f.value)}</dd></div>`).join('')}</dl>`;
}

function checkCard(check: OpsCheck, nowMs: number): string {
  const open = check.level === 'fault' || check.level === 'warn';
  const facts = factList(check);
  const details = facts === '' ? '' : open ? facts : `<details class="more"><summary>Pojedinosti</summary>${facts}</details>`;
  return (
    `<li class="check lvl-${check.level}" id="provjera-${check.id}">` +
    `<h3><span class="check-title">${escapeHtml(check.title)}</span> ${badge(check.level)}</h3>` +
    `<p class="headline">${escapeHtml(check.headline)}</p>` +
    details +
    (check.action && open ? `<p class="action"><strong>Sljedeći korak:</strong> ${escapeHtml(check.action)}</p>` : '') +
    evidenceLine(check, nowMs) +
    `</li>`
  );
}

function statusSection(checks: readonly OpsCheck[], nowMs: number): string {
  const n = levelCounts(checks);
  const tally = (['fault', 'warn', 'unknown', 'ok'] as const)
    .map((level) => `<li class="tally-${level}">${badge(level)} <span class="tally-n">${n[level]}</span></li>`)
    .join('');
  const urgent = checks.filter((c) => c.level === 'fault' || c.level === 'warn');
  const first = urgent.length
    ? `<p class="first">Prvo pogledaj: ${urgent.map((c) => `<a href="#provjera-${c.id}">${escapeHtml(c.title)}</a>`).join(', ')}.</p>`
    : `<p class="first">Nijedna provjera nije u kvaru ni na upozorenju.</p>`;
  return (
    `<section class="status">` +
    `<h2 id="stanje">Stanje sustava</h2>` +
    `<p class="lede">Stanje sada, neovisno o odabranom razdoblju, očitano ${escapeHtml(formatAt(nowMs, nowMs))}. ` +
    `<em>Nije dostupno</em> znači da dokaz nedostaje, pa se ne tvrdi ni da je u redu ni da je kvar.</p>` +
    `<ul class="tally" aria-label="Broj provjera po stanju">${tally}</ul>` +
    first +
    `<ul class="checks">${checks.map((c) => checkCard(c, nowMs)).join('')}</ul>` +
    `</section>`
  );
}

// ---- 2. Prikupljanje ZET-a ------------------------------------------------------------

function collectorTable(health: CollectorHealth | null, nowMs: number): string {
  if (!health) return '<p class="empty">Blizanac nije odgovorio; trenutačna dijagnostika prikupljanja nije dostupna.</p>';
  const at = (ms: number | null): string => (ms === null || !Number.isFinite(ms) ? 'nije zabilježeno' : `${formatAt(ms, nowMs)} (${formatAgo(ms, nowMs)})`);
  const states: Record<CollectorHealth['state'], string> = { fresh: 'svježi podaci', stale: 'zastarjeli podaci', unavailable: 'podaci nisu dostupni', backoff: 'dohvat je odgođen', 'processing-error': 'obrada nije uspjela' };
  const rows: [string, string][] = [
    ['Stanje pri ovom čitanju', `${states[health.state] ?? health.state} · ${at(health.sampledAtMs)}`],
    ['Dohvat upravo u tijeku', health.requestInFlight ? 'da' : 'ne'],
    ['Zadnji pokušaj dohvata', at(health.lastAttemptAtMs)],
    ['Zadnji ishod dohvata', health.lastAcquisitionOutcome],
    ['Posljednji HTTP odgovor', `${health.lastHttpStatus ?? 'nema odgovora'} · ${at(health.lastResponseAtMs)}`],
    ['Zadnji HTTP uspjeh', at(health.lastHttpSuccessAtMs)],
    ['Zadnji zaprimljeni sadržaj', at(health.lastReceivedAtMs)],
    ['Zadnje viđeno vrijeme izvora', at(health.lastObservedHeaderSec === null ? null : health.lastObservedHeaderSec * 1000)],
    ['Zadnje prihvaćeno vrijeme izvora', at(health.lastAcceptedHeaderSec === null ? null : health.lastAcceptedHeaderSec * 1000)],
    ['Zadnja uspješna obrada', at(health.lastGoodProcessingAtMs)],
    ['Zadnja objava modela', at(health.lastPublishedAtMs)],
    ['Sljedeći dohvat najranije', health.nextFetchAtMs > 0 ? at(health.nextFetchAtMs) : 'nije zakazan'],
    ['Odgoda do', at(health.backoffUntilMs)],
    ['Rok koji je zadao ZET (Retry-After)', at(health.retryAfterAtMs)],
    ['Uzastopni neuspjesi dohvata', String(health.consecutiveFailures)],
    ['Vožnje bez para u voznom redu', `${health.unknownTripCount} od ${health.tripCount}`],
    ['Zadnja greška obrade', health.lastProcessingError ?? 'nema zabilježene greške'],
    ['Zadnji ishod obrade', health.lastProcessingOutcome],
    ['Pohrana snimaka', health.recordingIssue ?? `${health.rawRecording} / ${health.receiptRecording}`],
  ];
  return '<p class="lede">Trenutačna dijagnostika, odvojena od odabranog razdoblja. HTTP uspjeh ne znači svjež podatak ni uspješnu obradu.</p>'
    + '<div class="scroll" tabindex="0" role="region" aria-label="Trenutačno prikupljanje ZET podataka"><table class="tbl kv"><thead><tr><th scope="col">Mjera</th><th scope="col">Stanje</th></tr></thead><tbody>'
    + rows.map(([k, value]) => `<tr><th scope="row">${escapeHtml(k)}</th><td>${escapeHtml(value)}</td></tr>`).join('') + '</tbody></table></div>';
}

const ACQUISITION_LABEL: Readonly<Record<string, string>> = {
  http_success: 'uspjeh (novi sadržaj)',
  not_modified: 'nepromijenjeno (304)',
  rate_limited: 'odbijeno: previše zahtjeva (429)',
  http_error: 'HTTP greška',
  timeout: 'isteklo vrijeme',
  network_error: 'mrežna greška',
};

function acquisitionSection(view: StatsView, rows: readonly MetricsCellTotal[], nowMs: number): string {
  const attempts = sum(rows, (r) => r.event === 'twin_acquisition');
  const failed = sum(rows, (r) => r.event === 'twin_acquisition' && ['rate_limited', 'http_error', 'timeout', 'network_error'].includes(r.dim1));
  const throttled = sum(rows, (r) => r.event === 'twin_acquisition' && r.dim1 === 'rate_limited');
  const totals = attempts > 0
    ? `<p>U razdoblju: ${fmt(attempts)} ${plural(attempts, 'stvarni zahtjev', 'stvarna zahtjeva', 'stvarnih zahtjeva')} ZET-u, od toga ${fmt(failed)} ${plural(failed, 'neuspio', 'neuspjela', 'neuspjelih')} (${pct(failed, attempts)}), ` +
      `a ${fmt(throttled)} ${plural(throttled, 'odbijen', 'odbijena', 'odbijenih')} zbog previše zahtjeva (HTTP 429).</p>`
    : '';
  return (
    `<section><h2 id="prikupljanje">Prikupljanje ZET-a</h2>` +
    `<h3>Sada</h3>` + collectorTable(view.ops?.health.collector ?? view.twin?.collector ?? null, nowMs) +
    `<h3>U razdoblju</h3><p class="lede">Svaki redak je stvarni zahtjev ZET-u (<em>twin_acquisition</em>) ili obrada odgovora (<em>twin_processing</em>). ` +
    `Ovo nisu ishodi predmemorije iz odjeljka Izvori grada: tamo uspjeh može značiti posluženu staru kopiju dok ZET odbija zahtjeve.</p>` +
    totals +
    matrixTable('Zahtjevi ZET-u po ishodu i HTTP statusu', 'Ishod', relabel(pivot(rows, 'twin_acquisition', 'dim1', 'dim2'), ACQUISITION_LABEL, {}), 'još nema zahtjeva po novoj metodi') +
    matrixTable('Obrada ZET-ovih odgovora po ishodu', 'Ishod', pivot(rows, 'twin_processing', 'dim1', null), 'još nema obrade po novoj metodi') +
    `<p class="lede">Otkucaj održava model i kad dohvat nije dopušten. <em>deferred</em> znači odgođen dohvat; nije uspješan dohvat niti isto očitanje. <em>ok</em> je novi okvir, <em>unchanged</em> isti okvir ili 304, <em>error</em> neuspjeh dohvata ili obrade, <em>stale_index</em> okvir čije vožnje ugrađeni statični GTFS većinom ne poznaje; <em>overrides_unreadable</em> označuje nečitljive ručne postavke; <em>cold</em> znači da se objekt probudio iz pohrane.</p>` +
    matrixTable('Otkucaji blizanca po ishodu i startu', 'Ishod', pivot(rows, 'twin_tick', 'dim1', 'dim2'), 'blizanac se još nije oglasio') +
    `</section>`
  );
}

// ---- 3. Promatranje po satu -------------------------------------------------------------

const HOUR_CLASS_LABEL: Readonly<Record<HourClass, string>> = {
  observed: 'prihvaćeni novi podaci',
  zero: 'zabilježeno, bez novih podataka',
  missing: 'bez ijednog zapisa',
  before: 'prije prvog zapisa',
  provisional: 'sat u tijeku',
};

function hourTitle(c: HourCell): string {
  const facts: string[] = [`${formatDay(c.day)} ${c.hour} h`, HOUR_CLASS_LABEL[c.cls]];
  if (c.cls === 'observed' || c.cls === 'zero' || c.cls === 'provisional') {
    facts.push(`${fmt(c.fresh)} novih okvira`, `${fmt(c.failures)} neuspjelih dohvata${c.legacy ? '' : `, od toga ${fmt(c.rateLimited)} × HTTP 429`}`);
    if (c.legacy) facts.push('stara metoda: samo otkucaji');
  }
  return facts.join(' · ');
}

function hourGrid(cells: readonly HourCell[], view: StatsView): string {
  const days = civilDays(view.since, view.today, MAX_DAYS).reverse().slice(0, HOUR_GRID_DAYS);
  const byKey = new Map(cells.map((c) => [`${c.day}|${c.hour}`, c]));
  const head = Array.from({ length: 24 }, (_, h) => `<th scope="col"><span${h % 3 === 0 ? '' : ' class="sr"'}>${h}</span></th>`).join('');
  const body = days
    .map((day) => {
      const existing = new Set(zagrebHoursOf(day));
      const [, m, d] = day.split('-').map(Number);
      const tds = Array.from({ length: 24 }, (_, h) => {
        if (!existing.has(h)) return `<td class="h h-none"><span class="sr">sat ne postoji (pomak sata)</span></td>`;
        const c = byKey.get(`${day}|${h}`);
        if (c === undefined) return `<td class="h h-none"><span class="sr">još nije počeo</span></td>`;
        return `<td class="h h-${c.cls}${c.legacy ? ' h-legacy' : ''}" title="${escapeHtml(hourTitle(c))}"><span class="sr">${escapeHtml(HOUR_CLASS_LABEL[c.cls])}${c.legacy ? ', stara metoda' : ''}</span></td>`;
      }).join('');
      return `<tr><th scope="row">${d}. ${m}.</th>${tds}</tr>`;
    })
    .join('');
  const legend = (['observed', 'zero', 'missing', 'before', 'provisional'] as const)
    .map((cls) => `<li><span class="sw h-${cls}" aria-hidden="true"></span>${HOUR_CLASS_LABEL[cls]}</li>`)
    .join('') + `<li><span class="sw h-observed h-legacy" aria-hidden="true"></span>stara metoda (samo otkucaji)</li>`;
  return (
    `<ul class="legend" aria-label="Legenda">${legend}</ul>` +
    `<div class="scroll" tabindex="0" role="region" aria-labelledby="sati-naslov"><table class="hours">` +
    `<caption id="sati-naslov">Sati zadnjih ${days.length} dana razdoblja, najnoviji gore (Europe/Zagreb)</caption>` +
    `<thead><tr><th scope="col">Dan</th>${head}</tr></thead><tbody>${body}</tbody></table></div>`
  );
}

function observationDayTable(cells: readonly HourCell[], view: StatsView): string {
  const rows = observationDays(cells.filter((c) => c.day >= view.since)).reverse();
  const body = rows
    .map((d) => {
      const dayLabel = `<span class="nw">${escapeHtml(d.day)}</span>${d.provisional ? ' <span class="dim">(u tijeku)</span>' : ''}`;
      const recorded = d.counts.observed + d.counts.zero;
      if (recorded === 0 && d.counts.missing === 0 && !(d.provisional && (d.fresh > 0 || d.failures > 0))) {
        return `<tr><th scope="row">${dayLabel}</th><td class="dim" colspan="7">${d.provisional ? 'danas još nema zapisa blizanca' : 'prije prvog zapisa blizanca'}</td></tr>`;
      }
      const legacyAll = d.counts.legacy > 0 && d.counts.legacy === recorded && !d.mixed;
      const note = [legacyAll ? 'stara metoda' : '', d.mixed ? 'djelomično stara metoda (HTTP 429 samo iz sati nove metode)' : '', d.counts.before ? `${d.counts.before} h prije prvog zapisa` : '']
        .filter(Boolean).join('; ');
      const n = (v: number, warn = false): string => `<td class="num${v === 0 ? ' dim' : warn ? ' bad' : ''}">${fmt(v)}</td>`;
      return (
        `<tr><th scope="row">${dayLabel}</th>` +
        n(d.fresh) + n(d.failures, true) +
        (legacyAll ? `<td class="num dim">nepoznato</td>` : n(d.rateLimited, true)) +
        n(d.counts.observed) + n(d.counts.zero, true) + n(d.counts.missing, true) +
        `<td>${escapeHtml(note)}</td></tr>`
      );
    })
    .join('');
  return (
    `<h3>Po danu</h3>` +
    `<p class="lede">Neuspjeli dohvati po staroj metodi su otkucaji s greškom, pa se HTTP 429 iz njih ne vidi: takav dan ima <em>nepoznato</em>, ne nulu.</p>` +
    `<div class="scroll" tabindex="0" role="region" aria-label="Promatranje po danu"><table class="tbl"><thead><tr>` +
    `<th scope="col">Dan</th><th scope="col" class="num">Novi okviri</th><th scope="col" class="num">Neuspjeli dohvati</th><th scope="col" class="num">Od toga HTTP 429</th>` +
    `<th scope="col" class="num">Sati s podacima</th><th scope="col" class="num">Sati bez novih podataka</th><th scope="col" class="num">Sati bez zapisa</th><th scope="col">Napomena</th>` +
    `</tr></thead><tbody>${body}</tbody></table></div>`
  );
}

function observationSection(view: StatsView): string {
  const heading = `<section><h2 id="promatranje">Promatranje po satu</h2>`;
  const ops = view.ops;
  if (!ops || ops.observation === null) {
    return `${heading}<p class="empty">Satni zapisi blizanca nisu pročitani, pa se praznine ne mogu prikazati.</p></section>`;
  }
  const cells = classifyHours(ops.observation, ops.observationSince ?? view.since, view.today, view.hour).filter((c) => c.day >= view.since);
  return (
    heading +
    `<p class="lede">Za svaki sat: je li blizanac prihvatio barem jedan novi ZET-ov okvir, je li sat zabilježio ali bez ijednog novog okvira ` +
    `(izmjerena nula: izvor ili dohvat nije radio dok je blizanac gledao), ili za taj sat nema nijednog zapisa (praznina u zapisu, koja ne govori ništa o izvoru). ` +
    `Zadrži pokazivač na satu za pojedinosti; isti brojevi su u tablici ispod.</p>` +
    hourGrid(cells, view) +
    observationDayTable(cells, view) +
    `</section>`
  );
}

// ---- 4. Promet, otvaranja, sesije -------------------------------------------------------

const SURFACE_LABEL: Readonly<Record<string, string>> = {
  landing: 'naslovnica',
  statistika: '/statistika',
  snimka: '/snimka',
  proposal: 'prijedlog',
  sources: 'izvori',
  privacy: 'privatnost',
  accessibility: 'pristupačnost',
  'code-entry': 'unos koda',
  'kiosk-setup': 'postavljanje zaslona',
  dashboard: 'ploča u sesiji',
};
const COHORT_LABEL: Readonly<Record<string, string>> = {
  public: 'javno',
  'session-venue': 'sesija na lokaciji',
  'session-evaluation': 'sesija privremenog zaslona',
};

function trafficSection(rows: readonly MetricsCellTotal[]): string {
  const hitno = sum(rows, (r) => r.event === 'hitno_view');
  const hitnoLegacy = sum(rows, (r) => r.event === 'hitno_view' && r.dim2 === '');
  const hitnoFiltered = sum(rows, (r) => r.event === 'hitno_view' && r.dim2 === HITNO_FILTER_METHOD);
  const hitnoOther = hitno - hitnoLegacy - hitnoFiltered;
  const hitnoMethods = rows.filter((r) => r.event === 'hitno_view').map((r) => ({
    ...r,
    dim2: r.dim2 === '' ? 'stara metoda: neklasificirano'
      : r.dim2 === HITNO_FILTER_METHOD ? 'filtered-v2: filtrirani GET dokumenti' : `druga metoda: ${r.dim2}`,
  }));
  return (
    `<section><h2 id="zahtjevi">Zahtjevi</h2>` +
    `<p class="lede">Promet bez JavaScripta: dostavljeni dokumenti /hitno. Jedinica je <em>zahtjev</em>, ne osoba ni otvaranje. ` +
    `Zahtjeve prepoznate kao automatizaciju filtered-v2 ne broji, pa ih ovdje nema ni kao zaseban broj; ukupni promet s robotima vidi se samo u Cloudflareovoj analitici.</p>` +
    `<p>Zahtjevi /hitno u razdoblju: ${fmt(hitno)} (${fmt(hitnoLegacy)} stara metoda; ${fmt(hitnoFiltered)} filtered-v2${hitnoOther > 0 ? `; ${fmt(hitnoOther)} druge metode` : ''}). Nije broj posjetitelja.</p>` +
    matrixTable('Zahtjevi /hitno po metodi brojanja', 'Stranica', pivot(hitnoMethods, 'hitno_view', 'dim1', 'dim2'), 'još nema zahtjeva /hitno') +
    `<p class="lede">Prazna dimenzija metode u starim zapisima ostaje neklasificirana. Novi zapisi nose <code>filtered-v2</code>: uspješni GET dokumenti bez preddohvata i prepoznate automatizacije. Nijedna metoda ne dokazuje da je zahtjev poslala osoba. Datumi zapisa i oznaka metode sačuvani su u sirovim izvozima; stari zapisi nisu naknadno filtrirani.</p>` +
    `</section>`
  );
}

function engagementSection(rows: readonly MetricsCellTotal[]): string {
  const surfaces = Object.fromEntries(ENGAGEMENT_SURFACES.map((s) => [s, SURFACE_LABEL[s] ?? s]));
  const cohorts = Object.fromEntries(ENGAGEMENT_COHORTS.map((c) => [c, COHORT_LABEL[c] ?? c]));
  const visible = sum(rows, (r) => r.event === 'page_visible');
  const engaged = sum(rows, (r) => r.event === 'page_engaged');
  return (
    `<section><h2 id="otvaranja">Anonimna otvaranja stranica</h2>` +
    `<p class="lede">Jedinica je <em>otvaranje dokumenta</em>: kvalificirano nakon deset sekundi u prvom planu, s interakcijom nakon stvarnog dodira ili klika, ` +
    `svako najviše jednom po dokumentu. Nije osoba ni jedinstveni posjetitelj, ne nosi trajni identifikator, a operatori, DEV, ugrađene kopije i zasloni ne broje se. ` +
    `Otvaranje s interakcijom ubraja se i među kvalificirana, pa se dvije tablice ne zbrajaju; ni s zahtjevima ni sa sesijama.</p>` +
    `<p>U razdoblju: ${fmt(visible)} ${plural(visible, 'kvalificirano otvaranje', 'kvalificirana otvaranja', 'kvalificiranih otvaranja')}, od toga ${fmt(engaged)} s interakcijom.</p>` +
    matrixTable('Kvalificirana otvaranja po stranici i skupini', 'Stranica', relabel(pivot(rows, 'page_visible', 'dim1', 'dim2'), surfaces, cohorts), 'još nema kvalificiranih otvaranja') +
    matrixTable('Otvaranja s interakcijom po stranici i skupini', 'Stranica', relabel(pivot(rows, 'page_engaged', 'dim1', 'dim2'), surfaces, cohorts), 'još nema otvaranja s interakcijom') +
    `</section>`
  );
}

function sessionsSection(rows: readonly MetricsCellTotal[]): string {
  const sessions = sum(rows, (r) => r.event === 'session_start');
  const ended = sum(rows, (r) => r.event === 'session_end');
  const scanFails = sum(rows, (r) => r.event === 'scan_fail');
  const overCap = sum(rows, (r) => r.event === 'over_cap');
  return (
    `<section><h2 id="sesije">Prijavljene sesije i zasloni</h2>` +
    `<p class="lede">Otključavanja zaslona i ono što se u njima radi. Jedinica je <em>sesija</em>. Brojevi su sirovi; zaokruživanje i sažimanje primjenjuju se samo u grad.csv.</p>` +
    `<p>U razdoblju: ${fmt(sessions)} ${plural(sessions, 'sesija', 'sesije', 'sesija')} (${fmt(ended)} ${plural(ended, 'završena', 'završene', 'završenih')}), ` +
    `${fmt(scanFails)} ${plural(scanFails, 'neuspjeli sken', 'neuspjela skena', 'neuspjelih skenova')} (${pct(scanFails, scanFails + sessions)} pokušaja).</p>` +
    matrixTable('Sesije po vrsti prostora i četvrti', 'Vrsta prostora', pivot(rows, 'session_start', 'dim1', 'dim2'), 'još nema sesija') +
    matrixTable('Kraj sesije po razlogu i trajanju', 'Razlog', pivot(rows, 'session_end', 'dim1', 'dim2'), 'još nema završenih sesija') +
    matrixTable('Neuspjeli skenovi po razlogu', 'Razlog', pivot(rows, 'scan_fail', 'dim1', null), 'nema neuspjelih skenova') +
    `<h3>Preko kapaciteta</h3><p>${fmt(overCap)} sesija iznad ograničenja po zaslonu (30 na sat, 200 na dan); isključene iz skupa za Grad.</p>` +
    `<p class="lede">Klijentski događaji stižu samo autenticiranom utičnicom sobe, najviše 60 po sesiji.</p>` +
    matrixTable('Otvoreni paneli po sloju i vrsti zaslona', 'Sloj', pivot(rows, 'panel_open', 'dim1', 'dim2'), 'još nema otvorenih panela') +
    matrixTable('Izvozi po sloju i vrsti', 'Sloj', pivot(rows, 'export', 'dim1', 'dim2'), 'još nema izvoza') +
    matrixTable('Zasloni online po četvrti', 'Četvrt', pivot(rows, 'kiosk_online', 'dim1', null), 'nijedan zaslon se još nije prijavio') +
    `<h3>Evaluacija prototipa</h3><p class="lede">Privremeni zasloni i njihove sesije. Ovi brojevi ostaju odvojeni od korištenja na lokacijama i ne ulaze u grad.csv.</p>` +
    matrixTable('Aktivnosti privremenih zaslona', 'Aktivnost', pivot(rows, 'evaluation', 'dim1', 'dim2'), 'još nema evaluacijskih aktivnosti') +
    `</section>`
  );
}

// ---- 5. Izvori grada, model, po danu i po satu ----------------------------------------

function sourcesSection(rows: readonly MetricsCellTotal[]): string {
  return (
    `<section><h2 id="izvori">Izvori grada (predmemorija)</h2>` +
    `<p class="lede">Ishodi dohvata po izvoru (<em>source_fetch</em>) kako ih bilježe predmemorija i cjevovod aplikacije. Stupac <em>error</em> je onaj koji treba gledati; <em>stale</em> znači da je poslužena zadnja dobra kopija. ` +
    `To ne dokazuje zdravlje ZET-ova ni drugog izvornog poslužitelja; stvarni zahtjevi ZET-u su u odjeljku Prikupljanje ZET-a.</p>` +
    matrixTable('Dohvati izvora po ishodu', 'Izvor', pivot(rows, 'source_fetch', 'dim1', 'dim2'), 'još nema dohvata') +
    `</section>`
  );
}

function secs(value: number | null): string {
  return value === null ? '&mdash;' : `${value.toLocaleString('hr-HR', { maximumFractionDigits: 0 })} s`;
}

/** Zagreb wall clock of an epoch second, HH:MM, for the "last sample" column. */
function clock(atSec: number | null): string {
  if (atSec === null) return '&mdash;';
  return new Intl.DateTimeFormat('hr-HR', { timeZone: 'Europe/Zagreb', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(atSec * 1000));
}

/** A twin that did not answer: its live tables are unknown, not empty. */
const TWIN_UNAVAILABLE = 'blizanac nije odgovorio; trenutačne tablice nisu dostupne';

/** The per-stop dwell table as the planner reads it right now (F11). */
function dwellTable(twin: TwinTables | null | undefined): string {
  const heading = 'Zadržavanje po stajalištu';
  if (!twin) return `<h3>${heading}</h3><p class="empty">${TWIN_UNAVAILABLE}</p>`;
  if (twin.dwell.length === 0) {
    return `<h3>${heading}</h3><p class="empty">blizanac još nije ništa izmjerio ni dobio ručnu vrijednost</p>`;
  }
  const rows = twin.dwell.slice(0, TWIN_TABLE_ROWS);
  const body = rows
    .map(
      (r) =>
        `<tr><th scope="row">${escapeHtml(r.name)}</th>` +
        `<td>${escapeHtml(r.stopId)}</td>` +
        `<td class="num">${secs(r.defaultSec)}</td>` +
        `<td class="num${r.override === null ? ' dim' : ''}">${r.override === null ? '&mdash;' : `${secs(r.override.defaultSec)}${r.override.pin ? ' (fiksno)' : ''}${r.override.route === null ? '' : ` · linija ${escapeHtml(r.override.route)}`}`}</td>` +
        `<td class="num${r.p50 === null ? ' dim' : ''}">${secs(r.p50)}</td>` +
        `<td class="num${r.pPlan === null ? ' dim' : ''}">${secs(r.pPlan)}</td>` +
        `<td class="num${r.samples === 0 ? ' dim' : ''}">${fmt(r.samples)}</td>` +
        `<td class="num${r.recent === 0 ? ' dim' : ''}">${fmt(r.recent)}</td>` +
        `<td class="num">${clock(r.lastSampleSec)}</td>` +
        `<td class="num">${secs(r.plannedSec)}</td></tr>`,
    )
    .join('');
  const more = twin.dwell.length > rows.length ? `<p class="lede">Prikazano ${fmt(rows.length)} od ${fmt(twin.dwell.length)} perona o kojima se nešto zna.</p>` : '';
  return (
    `<h3>${heading}</h3>` +
    `<div class="scroll" tabindex="0" role="region" aria-label="${heading}"><table class="tbl"><thead><tr>` +
    `<th scope="col">Stajalište</th><th scope="col">Peron</th><th scope="col" class="num">Polazno</th><th scope="col" class="num">Ručno</th>` +
    `<th scope="col" class="num">p50</th><th scope="col" class="num">${DWELL_PLAN_QUANTILE_LABEL}</th><th scope="col" class="num">Uzoraka</th>` +
    `<th scope="col" class="num">Nedavnih</th><th scope="col" class="num">Zadnji</th><th scope="col" class="num">Planira se</th>` +
    `</tr></thead><tbody>${body}</tbody></table></div>` +
    more
  );
}

/** The owner's override file when it could not be read (I3): bold, beside
 *  the table it emptied, with the parser's own words. An unreadable file is
 *  not "no overrides" -- it is every hand-written default gone at once, and
 *  the page has to distinguish the two. */
function overridesWarning(twin: TwinTables | null | undefined): string {
  if (!twin || twin.overridesError === null) return '';
  return ` <b>Datoteka stop-dwell-overrides.json nije pročitana: ${escapeHtml(twin.overridesError)} — vrijede samo mjerene i zadane vrijednosti.</b>`;
}

/** Where the rails branch, how often a tram stops there and for how long (F11). */
function junctionTable(twin: TwinTables | null | undefined): string {
  const heading = 'Čekanje na križanjima';
  if (!twin) return `<h3>${heading}</h3><p class="empty">${TWIN_UNAVAILABLE}</p>`;
  if (twin.junctions.length === 0) {
    return `<h3>${heading}</h3><p class="empty">još nema dovoljno prolaza ni na jednom čvoru</p>`;
  }
  const rows = twin.junctions.slice(0, TWIN_TABLE_ROWS);
  const body = rows
    .map(
      (r) =>
        `<tr><th scope="row">${fmt(r.node)}</th>` +
        `<td class="num">${fmt(r.passes)}</td>` +
        `<td class="num">${fmt(r.waits)}</td>` +
        `<td class="num">${pct(r.waits, r.passes)}</td>` +
        `<td class="num${r.p50 === null ? ' dim' : ''}">${secs(r.p50)}</td>` +
        `<td>${r.booked ? 'da' : 'ne'}</td></tr>`,
    )
    .join('');
  return (
    `<h3>${heading}</h3>` +
    `<div class="scroll" tabindex="0" role="region" aria-label="${heading}"><table class="tbl"><thead><tr>` +
    `<th scope="col">Čvor</th><th scope="col" class="num">Prolaza</th><th scope="col" class="num">Stajanja</th>` +
    `<th scope="col" class="num">p(stane)</th><th scope="col" class="num">Čekanje p50</th><th scope="col">Knjiži se</th>` +
    `</tr></thead><tbody>${body}</tbody></table></div>`
  );
}

/** The hindsight buckets in order with the bound a percentile can be stated
 *  against: an error in `lt50` is under 50 m, so "p95 ispod 50 m" is exactly
 *  what the bucket knows, never a guess inside it. */
const HINDSIGHT_BUCKETS: readonly { key: string; label: string }[] = [
  { key: 'lt25', label: 'ispod 25 m' },
  { key: 'lt50', label: 'ispod 50 m' },
  { key: 'lt100', label: 'ispod 100 m' },
  { key: 'lt200', label: 'ispod 200 m' },
  { key: 'ge200', label: '200 m ili više' },
];

/** The bucket that holds the given share of a horizon's graded fixes. */
function hindsightPercentile(rows: readonly MetricsCellTotal[], horizon: string, share: number): string | null {
  const counts = new Map<string, number>();
  let total = 0;
  for (const r of rows) {
    if (r.event !== 'twin_hindsight' || r.dim1 !== horizon) continue;
    counts.set(r.dim2, (counts.get(r.dim2) ?? 0) + r.count);
    total += r.count;
  }
  if (total === 0) return null;
  let cumulative = 0;
  for (const bucket of HINDSIGHT_BUCKETS) {
    cumulative += counts.get(bucket.key) ?? 0;
    if (cumulative / total >= share) return bucket.label;
  }
  return HINDSIGHT_BUCKETS[HINDSIGHT_BUCKETS.length - 1].label;
}

/** The share of a horizon's graded fixes whose plan ran ahead of the vehicle
 *  by 50 m or more (F7). Legacy mixed data, so it is not a check of the
 *  round's tram-only target. */
function aheadShareLine(rows: readonly MetricsCellTotal[]): string {
  const parts = ['10s', '30s', '60s']
    .map((horizon) => {
      const total = sum(rows, (r) => r.event === 'twin_hindsight_sign' && r.dim1 === horizon);
      if (total === 0) return null;
      const ahead = sum(rows, (r) => r.event === 'twin_hindsight_sign' && r.dim1 === horizon && r.dim2 === 'ahead_ge50');
      return `${escapeHtml(horizon.replace('s', ' s'))}: ${pct(ahead, total)} ispred`;
    })
    .filter((part): part is string => part !== null);
  return parts.length
    ? `<p>Plan 50 m ili više ispred vozila, po horizontu (naslijeđeni brojač, tramvaji i autobusi zajedno): ${parts.join('; ')}. To nije provjera cilja kruga F (najviše 10 % na 30 s) za same tramvaje.</p>`
    : '';
}

function hindsightLine(rows: readonly MetricsCellTotal[]): string {
  const parts = ['10s', '30s', '60s']
    .map((horizon) => {
      const p50 = hindsightPercentile(rows, horizon, 0.5);
      const p95 = hindsightPercentile(rows, horizon, 0.95);
      return p50 && p95 ? `${escapeHtml(horizon.replace('s', ' s'))}: p50 ${escapeHtml(p50)}, p95 ${escapeHtml(p95)}` : null;
    })
    .filter((part): part is string => part !== null);
  return parts.length
    ? `<p>Naslijeđena greška plana po horizontu (tramvaji i autobusi zajedno, vrijeme iz zaglavlja feeda): ${parts.join('; ')}.</p>`
    : '<p>Još nema ocijenjenih planova.</p>';
}

function modelSection(view: StatsView, rows: readonly MetricsCellTotal[]): string {
  const watches = sum(rows, (r) => r.event === 'static_watch');
  const watchesNewer = sum(rows, (r) => r.event === 'static_watch' && r.dim1 === 'newer');
  return (
    `<section><h2 id="model">Model tramvaja</h2>` +
    `<p class="lede">Dijagnostika starog modela i njegove trenutačne tablice. Ništa ovdje nije provjerena točnost procjene; otvori odjeljak kad tražiš uzrok.</p>` +
    `<h3>Statični GTFS</h3><p>${fmt(watchesNewer)} od ${fmt(watches)} provjera zatekle su noviji statični GTFS od ugrađenih artefakata. Kad se to dogodi, artefakti se grade iznova i objavljuju: <code>npm run build:network &amp;&amp; npm run build:trips</code>, zatim commit i push.</p>` +
    `<details class="drill"><summary>Ocjena unatrag (naslijeđeno: tramvaji i autobusi zajedno)</summary>` +
    `<p class="lede">Naslijeđena dijagnostika starog modela uspoređuje planove s kasnijim očitanjima vozila, uz horizonte označene s 10, 30 i 60 s. ` +
    `Podaci miješaju tramvaje i autobuse, a horizonte računaju prema vremenu zaglavlja feeda uz plan, a ne trenutku objave. Ovo nije provjerena točnost procjene samo za tramvaje 30 s unaprijed.</p>` +
    matrixTable('Greška plana po horizontu i razredu (naslijeđeno)', 'Horizont', pivot(rows, 'twin_hindsight', 'dim1', 'dim2'), 'još nema ocijenjenih planova') +
    hindsightLine(rows) +
    `<p class="lede">Ista očitanja po predznaku: <em>ahead_ge50</em> je plan 50 m ili više ispred očitanog vozila, <em>behind_ge50</em> plan toliko iza njega, <em>within50</em> unutar toga. Predznak sam ne određuje uzrok odstupanja.</p>` +
    matrixTable('Predznak greške plana po horizontu (naslijeđeno)', 'Horizont', pivot(rows, 'twin_hindsight_sign', 'dim1', 'dim2'), 'još nema ocijenjenih planova s predznakom') +
    aheadShareLine(rows) +
    `</details>` +
    `<details class="drill"><summary>Registar redoslijeda i zahvati planera</summary>` +
    `<h3>Registar redoslijeda</h3><p class="lede">Tko je iza koga na istim tračnicama, zapisano iz očitanja i onda postojano. Svaki redak je <em>događaj</em> otkucaja, jer se tablica zbraja kroz sat: <em>established</em> koliko je odnosa upisano, <em>dropped</em> koliko ih je palo (razišli su se ili je odnos zastario), <em>hold</em> i <em>push</em> koliko je puta odnos stvarno pomaknuo plan, a <em>concession</em> i <em>swap</em> su jedina dva načina na koja se upisani redoslijed smije obrnuti. Koliko odnosa u nekom trenutku stoji nije događaj nego stanje i namjerno nije ovdje.</p>` +
    matrixTable('Registar redoslijeda po događaju', 'Događaj', pivot(rows, 'twin_order', 'dim1', 'dim2'), 'registar još nije ništa zapisao') +
    `<h3>Zahvati planera</h3><p class="lede">Što je planer morao ispraviti, po otkucaju: <em>floor</em> je sidro koje je unutar raspršenja GPS-a iza već objavljenog plana, pa plan kreće od objavljenog luka umjesto da se vrati unatrag; <em>junction_wait</em> je čekanje upisano na križanju na kojem tramvaji doista staju; <em>stand_fix</em> je tramvaj zadržan na peronu kojeg bi staro pravilo otpustilo; <em>eta_bound_skipped</em> je ZET-ova najava „već si otišao” za prvo sljedeće stajalište koju planer nije povjerovao.</p>` +
    matrixTable('Zahvati planera po vrsti', 'Zahvat', pivot(rows, 'twin_plan', 'dim1', 'dim2'), 'planer još nije morao zahvatiti') +
    `</details>` +
    `<details class="drill"><summary>Tablice zadržavanja i križanja (trenutačno stanje)</summary>` +
    `<p class="lede">Samo trenutačno stanje u času učitavanja stranice, ne zbroj razdoblja, i naslijeđena dijagnostika, ne provjerena točnost. Ovo nisu brojači nego ono čime planer računa <em>sada</em>: za svaki peron o kojem se nešto zna polazna vrijednost (ručna, pa vozni red, pa 20 s), ručni unos iz <code>app/public/data/stop-dwell-overrides.json</code>, naučena razdioba po satu i vrsti dana (p50 i ${DWELL_PLAN_QUANTILE_LABEL}), koliko je uzoraka u zadnjih 90 minuta i kada je zadnji, te na kraju sekunde koje planer stvarno knjiži. Ručni unos uredi u toj datoteci i objavi — između nje i blizanca nema koraka gradnje.${overridesWarning(view.twin)}${view.twin && view.twin.unmatched.length > 0 ? ` <b>Unosa bez perona: ${fmt(view.twin.unmatched.length)}</b> (${escapeHtml(view.twin.unmatched.map((u) => u.stop).join(', '))}) — stajalište je preimenovano ili je u imenu tipfeler.` : ''}</p>` +
    dwellTable(view.twin) +
    junctionTable(view.twin) +
    `</details>` +
    `</section>`
  );
}

const DAY_COLUMNS: readonly { event: string; label: string }[] = [
  { event: 'session_start', label: 'Sesije' },
  { event: 'session_end', label: 'Završene' },
  { event: 'scan_fail', label: 'Neuspjeli skenovi' },
  { event: 'panel_open', label: 'Paneli' },
  { event: 'export', label: 'Izvozi' },
  { event: 'over_cap', label: 'Preko kapaciteta' },
  { event: 'kiosk_online', label: 'Zasloni' },
  { event: 'hitno_view', label: 'Zahtjevi /hitno' },
  { event: 'page_visible', label: 'Otvaranja (10 s)' },
  { event: 'page_engaged', label: 'S interakcijom' },
];

const HOUR_COLUMNS: readonly { event: string; label: string }[] = [
  { event: 'session_start', label: 'Sesije' },
  { event: 'scan_fail', label: 'Neuspjeli skenovi' },
  { event: 'hitno_view', label: 'Zahtjevi /hitno' },
  { event: 'page_visible', label: 'Otvaranja (10 s)' },
];

/** Every Zagreb day of the window, oldest first. */
function windowDays(view: StatsView): string[] {
  return civilDays(view.since, view.today, MAX_DAYS);
}

/** Why a day of the window has no numbers: the store holds no row for it. */
function missingDay(view: StatsView, day: string): string {
  const { firstDay } = view.summary.coverage;
  if (day === view.today) return 'nedostupno: danas još nema spremljenih redaka';
  if (firstDay === null || day < firstDay) return 'nedostupno: prije prvog spremljenog retka u razdoblju';
  return 'nedostupno: nema spremljenih redaka';
}

function dayTable(view: StatsView): string {
  const byDay = new Map<string, Map<string, number>>();
  for (const r of view.summary.daily) {
    let inner = byDay.get(r.day);
    if (inner === undefined) {
      inner = new Map();
      byDay.set(r.day, inner);
    }
    inner.set(r.event, (inner.get(r.event) ?? 0) + r.count);
  }
  const stored = new Set(view.summary.coverage.days);
  const days = windowDays(view).reverse();
  const dayLabel = (day: string): string =>
    `<span class="nw">${escapeHtml(day)}</span>${day === view.today ? ' <span class="dim">(u tijeku)</span>' : ''}`;
  return (
    `<h2 id="po-danu">Uporaba po danu</h2><p class="lede">Svaki dan razdoblja je u tablici. Dan bez ijednog spremljenog retka je <em>nedostupan</em>, ne nula: ` +
    `prije prvog zapisa, praznina u zapisu ili dan na kojem nijedan brojač nije zapisan. Na danu sa spremljenim retcima 0 znači ` +
    `0 zabilježenih događaja te vrste, a ne dokazanu nulu. Današnji dan još se broji. Stupci imaju različite jedinice (sesije, zahtjevi, otvaranja) i ne zbrajaju se.</p>` +
    `<div class="scroll" tabindex="0" role="region" aria-label="Uporaba po danu"><table class="tbl"><thead><tr><th scope="col">Dan</th>` +
    DAY_COLUMNS.map((c) => `<th scope="col" class="num">${escapeHtml(c.label)}</th>`).join('') +
    `</tr></thead><tbody>` +
    days
      .map((day) => {
        if (!stored.has(day)) {
          return `<tr><th scope="row">${dayLabel(day)}</th><td class="dim" colspan="${DAY_COLUMNS.length}">${escapeHtml(missingDay(view, day))}</td></tr>`;
        }
        const counts = byDay.get(day);
        return (
          `<tr><th scope="row">${dayLabel(day)}</th>` +
          DAY_COLUMNS.map((c) => {
            const n = counts?.get(c.event) ?? 0;
            return `<td class="num${n === 0 ? ' dim' : ''}">${fmt(n)}</td>`;
          }).join('') +
          `</tr>`
        );
      })
      .join('') +
    `</tbody></table></div>`
  );
}

function hourTable(view: StatsView): string {
  const byHour: number[][] = Array.from({ length: 24 }, () => HOUR_COLUMNS.map(() => 0));
  for (const r of view.summary.hourly) {
    if (!Number.isInteger(r.hour) || r.hour < 0 || r.hour > 23) continue;
    HOUR_COLUMNS.forEach((c, i) => {
      if (r.event === c.event) byHour[r.hour][i] += r.count;
    });
  }
  return (
    `<h2 id="po-satu">Uporaba po satu (Europe/Zagreb)</h2><p class="lede">Zbroj spremljenih dana razdoblja po satu u danu; pokazuje kada su zasloni i /hitno u uporabi. ` +
    `0 znači 0 zabilježenih, a dani bez spremljenih redaka ne ulaze u zbroj. Sat ${view.hour} današnjeg dana još se broji.</p>` +
    `<div class="scroll" tabindex="0" role="region" aria-label="Uporaba po satu"><table class="tbl"><thead><tr><th scope="col">Sat</th>` +
    HOUR_COLUMNS.map((c) => `<th scope="col" class="num">${escapeHtml(c.label)}</th>`).join('') +
    `</tr></thead><tbody>` +
    byHour
      .map(
        (counts, hour) =>
          `<tr><th scope="row">${hour}${hour === view.hour ? ' <span class="dim">(u tijeku)</span>' : ''}</th>${counts.map((n) => `<td class="num${n === 0 ? ' dim' : ''}">${fmt(n)}</td>`).join('')}</tr>`,
      )
      .join('') +
    `</tbody></table></div>`
  );
}

/** What the store holds for the window, said before any number. */
function coverageLine(view: StatsView): string {
  const c = view.summary.coverage;
  const total = windowDays(view).length;
  const span = c.firstDay !== null && c.lastDay !== null ? `, od ${escapeHtml(c.firstDay)} do ${escapeHtml(c.lastDay)}` : '';
  return (
    `<p class="lede coverage">Spremljeni retci postoje za ${fmt(c.dayCount)} od ${fmt(total)} dana razdoblja${span} ` +
    `(${fmt(c.rowCount)} ${plural(c.rowCount, 'satni redak', 'satna retka', 'satnih redaka')}). To znači da je tog dana zapisan barem jedan brojač; ne dokazuje da je svaki sakupljač radio. ` +
    `Danas (${escapeHtml(view.today)}) i tekući sat (${view.hour} h) još se broje.</p>`
  );
}

const TOC: readonly { id: string; label: string }[] = [
  { id: 'stanje', label: 'Stanje' },
  { id: 'prikupljanje', label: 'Prikupljanje' },
  { id: 'promatranje', label: 'Po satu' },
  { id: 'zahtjevi', label: 'Zahtjevi' },
  { id: 'otvaranja', label: 'Otvaranja' },
  { id: 'sesije', label: 'Sesije' },
  { id: 'izvori', label: 'Izvori' },
  { id: 'model', label: 'Model' },
  { id: 'po-danu', label: 'Po danu' },
];

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f8f7;--fg:#182423;--muted:#526461;--accent:#08777b;--line:#d6e1de;--card:#fcfdfc;--focus:#08777b;
--ok-fg:#0b6b34;--ok-bg:#e2f2e8;--ok-line:#2e9d5b;--warn-fg:#714a00;--warn-bg:#fcefd0;--warn-line:#b67d00;
--fault-fg:#9e2219;--fault-bg:#fbe3e0;--fault-line:#cc3328;--unknown-fg:#475754;--unknown-bg:#e8edeb;--unknown-line:#859591}
@media (prefers-color-scheme:dark){:root{--bg:#17201f;--fg:#eff6f3;--muted:#acbdb6;--accent:#63d7c3;--line:#3b4b45;--card:#202d29;--focus:#63d7c3;
--ok-fg:#86e3a8;--ok-bg:#163126;--ok-line:#43c27a;--warn-fg:#f7ca66;--warn-bg:#382d12;--warn-line:#e2a72a;
--fault-fg:#ffa197;--fault-bg:#40201c;--fault-line:#f05a4d;--unknown-fg:#b8c8c2;--unknown-bg:#26312e;--unknown-line:#7f918b}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:1rem/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent)}
a:focus-visible,summary:focus-visible,.scroll:focus-visible{outline:3px solid var(--focus);outline-offset:2px;border-radius:.25rem}
.sr{position:absolute!important;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.skip{position:absolute;left:.5rem;top:-3rem;background:var(--card);color:var(--fg);padding:.5rem .75rem;border:2px solid var(--focus);border-radius:.4rem;z-index:2}
.skip:focus{top:.5rem}
.wrap{max-width:76rem;margin:0 auto;padding:1.25rem 1rem 4rem}
header{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;align-items:baseline;border-bottom:1px solid var(--line);padding-bottom:1rem}
h1{margin:0;font-size:1.25rem}h1 span{color:var(--muted);font-weight:400}
.window{color:var(--muted);margin:0 auto 0 0;font-variant-numeric:tabular-nums}
nav.range ul,nav.toc ul{display:flex;flex-wrap:wrap;gap:.25rem;margin:0;padding:0;list-style:none}
nav.range a,nav.range span{display:inline-block;padding:.35rem .6rem;border-radius:.4rem;text-decoration:none;font-variant-numeric:tabular-nums;min-height:2.25rem}
nav.range span{background:var(--card);border:1px solid var(--line)}
.exports{font-size:.95rem;margin:0}
.exports a{display:inline-block;padding:.35rem 0}
nav.toc{margin:1.5rem 0 0;padding:.5rem 0;border-block:1px solid var(--line);font-size:.95rem}
nav.toc a{display:inline-block;padding:.3rem .55rem;border-radius:.4rem}
section{margin-top:2.25rem}
h2{margin:0 0 .35rem;font-size:1.3rem}h3{margin:1.25rem 0 .35rem;font-size:1.05rem}
.lede{margin:0 0 .75rem;color:var(--muted);max-width:72ch}
.status .lede{margin-bottom:.5rem}
.tally{display:flex;flex-wrap:wrap;gap:.5rem 1rem;margin:.5rem 0;padding:0;list-style:none}
.tally li{display:flex;align-items:center;gap:.35rem}
.tally-n{font-weight:600;font-variant-numeric:tabular-nums;font-size:1.05rem}
.first{margin:.25rem 0 1rem}
.badge{display:inline-flex;align-items:center;gap:.3rem;padding:.1rem .5rem;border-radius:999px;font-size:.8rem;font-weight:600;letter-spacing:.02em;white-space:nowrap;border:1px solid}
.glyph{font-size:.8rem;line-height:1}
.badge.lvl-ok{color:var(--ok-fg);background:var(--ok-bg);border-color:var(--ok-line)}
.badge.lvl-warn{color:var(--warn-fg);background:var(--warn-bg);border-color:var(--warn-line)}
.badge.lvl-fault{color:var(--fault-fg);background:var(--fault-bg);border-color:var(--fault-line)}
.badge.lvl-unknown{color:var(--unknown-fg);background:var(--unknown-bg);border-color:var(--unknown-line)}
.checks{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,21rem),1fr));gap:.85rem;margin:0;padding:0;list-style:none;align-items:start}
.check{background:var(--card);border:1px solid var(--line);border-left:5px solid var(--unknown-line);border-radius:.6rem;padding:.8rem .95rem .7rem;min-width:0}
.check.lvl-ok{border-left-color:var(--ok-line)}.check.lvl-warn{border-left-color:var(--warn-line)}.check.lvl-fault{border-left-color:var(--fault-line)}
.check.lvl-fault,.check.lvl-warn{box-shadow:0 1px 0 var(--line)}
.check h3{margin:0;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.35rem .75rem;font-size:1rem}
.headline{margin:.45rem 0 .5rem;font-weight:500;overflow-wrap:anywhere}
.facts{margin:.35rem 0 .5rem;display:grid;gap:.35rem}
.facts dt{color:var(--muted);font-size:.78rem;line-height:1.3}.facts dd{margin:0;font-size:.9rem;line-height:1.35;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.more summary{cursor:pointer;color:var(--accent);font-size:.88rem;padding:.2rem 0;min-height:1.75rem}
.action{margin:.35rem 0;font-size:.9rem;padding:.4rem .55rem;border-radius:.4rem;background:var(--bg)}
.evidence{margin:.35rem 0 0;color:var(--muted);font-size:.8rem;font-variant-numeric:tabular-nums}
.tbl{border-collapse:collapse;font-size:.95rem;min-width:min(100%,46rem)}
.tbl th,.tbl td{padding:.35rem .75rem .35rem 0;text-align:left;border-bottom:1px solid var(--line);vertical-align:top}
.tbl thead th{font-size:.75rem;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);white-space:nowrap}
.tbl tfoot th,.tbl tfoot td{border-bottom:0;font-weight:600}
.tbl.kv{min-width:min(100%,40rem)}.tbl.kv th{font-weight:400;color:var(--muted)}.tbl.kv tbody th{padding-right:2rem}
.nw,.tbl tbody th .dim{white-space:nowrap}
.num,.tbl .num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.dim{color:var(--muted)}.empty{color:var(--muted);margin:.25rem 0}.bad{color:var(--fault-fg)}
.scroll{overflow-x:auto;max-width:100%}
.legend{display:flex;flex-wrap:wrap;gap:.35rem 1.1rem;margin:.5rem 0 .75rem;padding:0;list-style:none;font-size:.85rem;color:var(--muted)}
.legend li{display:flex;align-items:center;gap:.4rem}
.sw{display:inline-block;width:.95rem;height:.95rem;border-radius:.2rem}
.hours{border-collapse:separate;border-spacing:2px;table-layout:fixed;width:100%;min-width:20rem;font-size:.72rem}
.hours caption{text-align:left;color:var(--muted);font-size:.85rem;padding-bottom:.25rem}
.hours thead th{font-weight:400;color:var(--muted);text-align:left;padding:0;height:1.1rem}
.hours thead th:first-child,.hours tbody th{width:3.4rem;text-align:left;font-weight:400;color:var(--muted);white-space:nowrap;padding-right:.25rem}
.h{height:1rem;padding:0;border-radius:2px}
.h-observed{background:var(--accent)}
.h-zero{background:var(--warn-line)}
.h-missing{background:repeating-linear-gradient(135deg,var(--fault-line) 0 2px,transparent 2px 4px);box-shadow:inset 0 0 0 1px var(--fault-line)}
.h-before{box-shadow:inset 0 0 0 1px var(--line)}
.h-provisional{box-shadow:inset 0 0 0 2px var(--accent)}
.h-none{background:transparent}
.h-observed.h-legacy{background:color-mix(in srgb,var(--accent) 62%,var(--bg))}
.h,.sw{forced-color-adjust:none}
details.drill{margin-top:1rem;border:1px solid var(--line);border-radius:.6rem;padding:.25rem .9rem;background:var(--card)}
details.drill>summary{cursor:pointer;font-weight:600;padding:.55rem 0;min-height:2.5rem}
details.drill[open]{padding-bottom:.9rem}
.blank{max-width:36rem;margin:2.5rem auto;padding:2rem;text-align:center;border:1px dashed var(--line);border-radius:12px;color:var(--muted)}
.blank b{display:block;color:var(--fg);font-size:1.25rem;margin-bottom:.5rem}
@media (max-width:40rem){.wrap{padding:1rem 1rem 3rem}.check{padding:.7rem .8rem .6rem}}
`;

function rangeSwitcher(days: number): string {
  return (
    `<nav class="range" aria-label="Razdoblje"><ul>` +
    RANGE_OPTIONS.map((n) =>
      n === days ? `<li><span aria-current="page">${n} d</span></li>` : `<li><a href="/stats?days=${n}">${n} d</a></li>`,
    ).join('') +
    `</ul></nav>`
  );
}

function shell(view: StatsView, titlePrefix: string, body: string): string {
  return `<!doctype html>
<html lang="hr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="robots" content="noindex">
<title>${titlePrefix}Kaj ima? · Stanje i statistika</title>
<style>${STYLE}</style>
</head>
<body>
<a class="skip" href="#sadrzaj">Preskoči na sadržaj</a>
<div class="wrap">
<header>
<h1>Kaj ima? <span>/ Stanje i statistika</span></h1>
<p class="window">${view.days} dana do ${escapeHtml(view.today)} · od ${escapeHtml(view.since)} · Europe/Zagreb</p>
${rangeSwitcher(view.days)}
<p class="exports"><a href="/stats/export.csv?days=${view.days}">export.csv</a> · <a href="/stats/grad.csv?days=${view.days}">grad.csv (za Grad, zaokruženo)</a> · <a href="/stats/data.json?days=${view.days}">data.json</a></p>
</header>
<main id="sadrzaj" tabindex="-1">
${body}
</main>
</div>
</body>
</html>
`;
}

/** The evidence when the route handed none: every source unread. */
function noOps(view: StatsView): OpsView {
  // The top of the page's own Zagreb hour, under whichever offset (+1 or +2) gives that hour.
  const base = Date.parse(`${view.today}T${String(view.hour).padStart(2, '0')}:00:00Z`);
  const nowMs = [base - 3_600_000, base - 7_200_000].find((ms) => zagrebHour(new Date(ms)) === view.hour) ?? base;
  return {
    nowMs,
    health: parseTransitHealth(null),
    maintenance: 'unreadable',
    departures: null,
    observation: null,
  };
}

/** The status checks of a view (exported for the route's tests and the e2e fixtures). */
export function viewChecks(view: StatsView): OpsCheck[] {
  const ops = view.ops ?? noOps(view);
  const gaps = ops.observation === null
    ? null
    : summarizeGaps(classifyHours(ops.observation, ops.observationSince ?? view.since, view.today, view.hour), view.since, ops.observation);
  return opsChecks({ nowMs: ops.nowMs, health: ops.health, maintenance: ops.maintenance, departures: ops.departures, gaps, windowDays: view.days });
}

export function renderStatsPage(view: StatsView): string {
  const ops = view.ops ?? noOps(view);
  const checks = viewChecks(view);
  const n = levelCounts(checks);
  const titlePrefix = n.fault > 0 ? `Kvar (${n.fault}) · ` : n.warn > 0 ? `Pozor (${n.warn}) · ` : '';
  const status = statusSection(checks, ops.nowMs);
  const toc = `<nav class="toc" aria-label="Odjeljci"><ul>${TOC.map((t) => `<li><a href="#${t.id}">${escapeHtml(t.label)}</a></li>`).join('')}</ul></nav>`;

  // Window totals come from the summary's cells and nothing else; the day and
  // hour tables read its daily and hourly sums, never added in here.
  const rows = view.summary.cells;
  if (view.summary.coverage.rowCount === 0) {
    return shell(
      view,
      titlePrefix,
      status +
        `<div class="blank"><b>Nema spremljenih brojača u ovom razdoblju</b>` +
        `<p>Između ${escapeHtml(view.since)} i ${escapeHtml(view.today)} nema nijednog spremljenog retka, pa su brojevi nedostupni, a ne nula. ` +
        `To ne znači da nije bilo korištenja: razdoblje može biti prije početka mjerenja ili brojači nisu zapisani. Odaberi šire razdoblje.</p></div>`,
    );
  }

  const body =
    status +
    toc +
    coverageLine(view) +
    acquisitionSection(view, rows, ops.nowMs) +
    observationSection({ ...view, ops }) +
    trafficSection(rows) +
    engagementSection(rows) +
    sessionsSection(rows) +
    sourcesSection(rows) +
    modelSection(view, rows) +
    `<section>${dayTable(view)}</section>` +
    `<section>${hourTable(view)}</section>`;

  return shell(view, titlePrefix, body);
}
