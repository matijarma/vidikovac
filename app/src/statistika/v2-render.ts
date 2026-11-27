// Drawing the v2 /statistika/ page. Every function replaces the children of
// the slot it is given; text goes in as text (v2-dom.ts). The headline answers
// the selected question first; the reasons, the coverage and the method stay
// beside it, and nothing the Worker left null is drawn as a number.
import type {
  DurationPublicationStatistic,
  DurationReportRow,
  PassengerWaitReportRow,
  PublicArrivals,
  PublicTransitReport,
  PublicTransitWindow,
  PublicUsageMeasure,
  PublicUsageReport,
  ReportCompleteness,
} from '../../../shared/statistika-v2';
import type { PublicStats, PeopleEvent } from '../../../shared/statistika';
import type { TransitMode } from '../../../shared/transit-observations';
import { fillWith, h, table, uid, type Child } from './v2-dom';
import {
  COHORT_LABEL,
  FORMS,
  MODE_NOUN,
  NONE,
  NO_PUBLISHED,
  PROXY_LABEL,
  TERMINAL_LABEL,
  count,
  dayLong,
  daySpan,
  durationText,
  hours,
  instant,
  clock,
  clockSeconds,
  num,
  percent,
  plural,
  REASON_SHORT,
  reasonText,
  share,
  signedWaitText,
  STATISTIC_LABEL,
  STATISTIC_PHRASE,
  waitText,
  windowPhrase,
} from './v2-format';
import { ARRIVALS_STALE_MS, SOURCE_LABEL, arrivalViews, whenText, type ArrivalView } from './v2-now';
import {
  crossingLabel,
  cumulativeShares,
  durationGroups,
  epochTag,
  epochs,
  separatelyClassified,
  waitReasons,
  waitRows,
  waitStatus,
  type Epoch,
} from './v2-report';
import type { ChoiceNames, Choice, View } from './v2-state';
import type { MapInput } from './v2-map';
import type { LoadError } from './v2-api';

// ---- shared pieces -------------------------------------------------------------

export function viewHref(search: string, view: View): string {
  const q = new URLSearchParams(search);
  q.set('prikaz', view);
  return `?${q.toString()}`;
}

function answerTitle(text: string): HTMLHeadingElement {
  return h('h2', { id: 'sv-answer-h', class: 'sv-answer-title', tabindex: -1 }, text);
}

function reasonsList(reasons: readonly string[], label: string): HTMLElement | null {
  if (reasons.length === 0) return null;
  return h('div', { class: 'sv-reasons' }, h('p', { class: 'sv-reasons-title' }, label), h('ul', null, ...reasons.map((r) => h('li', null, reasonText(r)))));
}

function fact(term: string, ...value: Child[]): HTMLElement {
  return h('div', null, h('dt', null, term), h('dd', null, ...value));
}

export function errorText(error: LoadError | null): string {
  if (!error) return 'Podaci trenutačno nisu dostupni.';
  switch (error.kind) {
    case 'rate-limited':
      return 'Previše zahtjeva u kratkom vremenu. Pokušaj ponovno za minutu.';
    case 'timeout':
      return 'Poslužitelj nije odgovorio na vrijeme.';
    case 'network':
      return 'Nema veze s poslužiteljem.';
    case 'data':
      return 'Odgovor poslužitelja nije u očekivanom obliku.';
    case 'version':
      return 'Odgovor je druge inačice nego što ova stranica čita. Osvježi stranicu.';
    default:
      return error.status === 404 ? 'Poslužitelj još ne nudi ove podatke.' : `Poslužitelj je odgovorio greškom${error.status === null ? '' : ` ${error.status}`}.`;
  }
}

function retryButton(action: string, label = 'Pokušaj ponovno'): HTMLButtonElement {
  return h('button', { type: 'button', class: 'btn btn-ghost', 'data-sv-action': action }, label);
}

export function renderLoading(root: HTMLElement, title: string): void {
  root.setAttribute('aria-busy', 'true');
  fillWith(root, answerTitle(title), h('span', { class: 'skeleton sv-skeleton-figure' }), h('span', { class: 'skeleton' }));
}

export function renderFailure(root: HTMLElement, title: string, error: LoadError | null, action: string, extra: Child = null): void {
  root.removeAttribute('aria-busy');
  fillWith(root, 
    answerTitle(title),
    h('div', { class: 'state', 'data-kind': 'down' }, h('p', null, errorText(error)), h('div', { class: 'state-actions' }, retryButton(action))),
    extra,
  );
}

/** A catalogue that answered but offers no platform for the selected mode. */
export function renderEmptyCatalogue(root: HTMLElement, status: PublicTransitReport['status'], reasons: readonly string[]): void {
  root.removeAttribute('aria-busy');
  fillWith(root, 
    answerTitle('Nema stajališta za prikaz'),
    h(
      'div',
      { class: 'state', 'data-kind': status === 'unavailable' ? 'down' : undefined },
      h('p', null, status === 'collecting' ? 'Popis stajališta se još slaže; mjerenja zasad nema što prikazati.' : 'Popis stajališta zasad nema nijedno stajalište za ovu vrstu prijevoza.'),
      reasons.length > 0 ? h('ul', null, ...reasons.map((r) => h('li', null, r))) : null,
      h('div', { class: 'state-actions' }, retryButton('retry-catalogue')),
    ),
  );
}

/** What the page measures, for a first viewport that has no numbers yet. */
function methodLine(mode: TransitMode, proxy: Choice['proxy']): HTMLElement {
  return h(
    'p',
    { class: 'sv-method-line' },
    `Računamo koliko bi čekao putnik koji na stajalište dođe u slučajnom trenutku, do sljedećeg ${proxy === 'arrival' ? 'dolaska' : 'polaska'} ${MODE_NOUN[mode][1]} koji smo vidjeli u GPS podacima. Ne brojimo putnike i ne znamo kad su se otvorila vrata ni je li bilo mjesta. `,
    h('a', { href: '#kako-mjerimo' }, 'Kako mjerimo'),
  );
}

// ---- the selection --------------------------------------------------------------

export function selectionText(names: ChoiceNames, proxy: Choice['proxy']): string {
  const head = names.headsign ? `, smjer ${names.headsign}` : '';
  return `${names.platform} · linija ${names.route}${head} · ${PROXY_LABEL[proxy]}`;
}

// ---- Izmjereno razdoblje ---------------------------------------------------------

export interface PeriodContext {
  report: PublicTransitReport;
  choice: Choice;
  names: ChoiceNames;
  mode: TransitMode;
}

export interface PeriodOutcome {
  /** A point or range is on screen; when false the page adds the timetable fallback. */
  publishable: boolean;
  announcement: string;
}

function periodLine(w: PublicTransitWindow): string {
  return `${daySpan(w.fromDay, w.throughDay)} · ${count(w.days, ['završeni dan', 'završena dana', 'završenih dana'])} · ${windowPhrase(w.dayClass, w.timeBand)}`;
}

/** Completeness counts UTC-hour buckets whatever the window's resolution ('day' only groups for presentation). */
function bucketsFact(c: ReportCompleteness): HTMLElement {
  const forms = FORMS.sat;
  const extra: string[] = [];
  if (c.provisionalBuckets > 0) extra.push(`${num(c.provisionalBuckets)} još nije zaključeno`);
  if (c.unknownBuckets > 0) extra.push(`za ${num(c.unknownBuckets)} se ne zna`);
  return fact(
    'Sati s podacima',
    `${num(c.availableBuckets)} od ${count(c.expectedBuckets, forms)}`,
    extra.length > 0 ? ` (${extra.join(', ')})` : null,
  );
}

function collectedFact(collected: PublicTransitReport['collected']): HTMLElement {
  if (collected.fromMs === null) return fact('Prikupljeno', 'još nema zabilježenih podataka');
  return fact(
    'Prikupljeno',
    `od ${instant(collected.fromMs)}`,
    collected.persistedThroughMs !== null ? `, zaključeno do ${instant(collected.persistedThroughMs)}` : collected.toMs !== null ? `, zadnje do ${instant(collected.toMs)}` : null,
  );
}

function coverageFact(row: PassengerWaitReportRow | null): HTMLElement | null {
  const cov = row?.coverage ?? null;
  if (cov && cov.exposureMs > 0) {
    return fact('Pouzdano praćeno', `${share(cov.freshJoinedMs, cov.exposureMs)} promatranog vremena (${hours(cov.freshJoinedMs)} od ${hours(cov.exposureMs)})`);
  }
  const pct = row?.publication?.freshJoinedPercent ?? null;
  return pct === null ? null : fact('Pouzdano praćeno', `${percent(pct)} promatranog vremena`);
}

export function renderPeriodAnswer(root: HTMLElement, ctx: PeriodContext): PeriodOutcome {
  const { report, choice, names, mode } = ctx;
  const { headline } = waitRows(report, choice);
  const w = report.window;
  const target = `${choice.proxy === 'arrival' ? 'sljedeći dolazak' : 'sljedeći polazak'} ${MODE_NOUN[mode][1]} linije ${names.route}${names.headsign ? ` (smjer ${names.headsign})` : ''}`;
  const nodes: Child[] = [answerTitle('Prosječno čekanje u izmjerenom razdoblju'), h('p', { class: 'sv-period', 'data-sv': 'period' }, periodLine(w))];
  let publishable = false;
  let announcement: string;

  if (report.status === 'unavailable' && headline === null) {
    nodes.push(
      h('p', { class: 'sv-figure', 'data-status': 'unavailable' }, h('span', { class: 'sv-figure-text' }, 'Izvještaj nije dostupan')),
      h('p', { class: 'sv-figure-sub' }, `Za ${target} izvještaj se trenutačno ne može složiti.`),
      reasonsList(report.reasons, 'Zašto:'),
    );
    announcement = 'Izvještaj za ovaj izbor trenutačno nije dostupan.';
  } else if (headline === null) {
    const collecting = report.status === 'collecting';
    nodes.push(
      h('p', { class: 'sv-figure', 'data-status': collecting ? 'collecting' : 'empty' }, h('span', { class: 'sv-figure-text' }, collecting ? 'Mjerenje u tijeku' : 'Još nema mjerenja')),
      h('p', { class: 'sv-figure-sub' }, `Mjerimo čekanje na ${target}. Prva procjena traži najmanje tri dana mjerenja i 30 provjerenih razmaka između vozila.`),
      reasonsList(report.reasons, 'Stanje:'),
    );
    announcement = collecting ? 'Mjerenje je u tijeku; procjene još nema.' : 'Za ovaj izbor još nema mjerenja.';
  } else {
    const status = waitStatus(headline);
    const pub = headline.publication;
    if (status === 'insufficient') {
      nodes.push(
        h('p', { class: 'sv-figure', 'data-status': 'insufficient' }, h('span', { class: 'sv-figure-text' }, 'Još nema procjene')),
        h('p', { class: 'sv-figure-sub' }, `Za putnika koji na stajalište dođe u slučajnom trenutku i čeka ${target}, podaci zasad nisu dovoljni za objavu.`),
        reasonsList(waitReasons(headline), 'Što nedostaje:'),
      );
      const raw = pub ? waitText(pub.meanLowerSec, pub.meanUpperSec) : null;
      if (raw && raw.kind !== 'none') {
        nodes.push(h('p', { class: 'sv-raw', 'data-sv': 'raw-bounds' }, 'Dosadašnje granice, nedovoljne za objavu: ', h('strong', null, raw.phrase), '.'));
      }
      announcement = 'Za ovaj izbor još nema objavljive procjene čekanja.';
    } else {
      const t = waitText(pub!.meanLowerSec, pub!.meanUpperSec);
      publishable = t.kind === 'point' || t.kind === 'range';
      nodes.push(
        h(
          'p',
          { class: 'sv-figure', 'data-status': status },
          h('span', { class: 'visually-hidden', 'data-sv': 'figure-phrase' }, `Prosječno čekanje: ${t.phrase}`),
          h('span', { class: 'sv-figure-value', 'aria-hidden': 'true' }, t.value),
          t.unit ? h('span', { class: 'sv-figure-unit', 'aria-hidden': 'true' }, t.unit) : null,
        ),
        h('p', { class: 'sv-figure-sub' }, `za putnika koji na stajalište dođe u slučajnom trenutku i čeka ${target}`),
        h(
          'p',
          { class: 'sv-verdict' },
          h('span', { class: 'badge badge-plain', 'data-tone': status === 'point' ? 'live' : 'action' }, status === 'point' ? 'Približna vrijednost' : 'Raspon'),
          ' ',
          status === 'point' ? 'Donja i gornja granica su se poklopile; broj je zaokružen.' : 'Pravi prosjek je unutar ovog raspona. Točnije ga iz ovih podataka ne možemo odrediti.',
        ),
      );
      announcement = `Prosječno čekanje ${t.phrase}, ${daySpan(w.fromDay, w.throughDay)}.`;
    }
    if (headline.status === 'collecting') nodes.push(h('p', { class: 'sv-flag' }, h('span', { class: 'badge', 'data-tone': 'info' }, 'Mjerenje u tijeku'), ' Razdoblje još nije u cijelosti izmjereno.'));
    if (headline.provisional) nodes.push(h('p', { class: 'sv-flag' }, h('span', { class: 'badge', 'data-tone': 'stale' }, 'Privremeno'), ' Dio sati još nije zaključen; broj se može promijeniti.'));
  }

  const facts: Child[] = [
    fact('Razdoblje', `${daySpan(w.fromDay, w.throughDay)}, samo završeni dani (Zagreb)`),
    collectedFact(headline?.collected ?? report.collected),
    bucketsFact(headline?.completeness ?? report.completeness),
    coverageFact(headline),
  ];
  const pub = headline?.publication ?? null;
  if (pub) {
    facts.push(
      fact('Provjereni razmaci', `${num(pub.qualifiedHeadways)} ${plural(pub.qualifiedHeadways, ['razmak', 'razmaka', 'razmaka'])} u ${count(pub.uniqueServiceDates, FORMS.dan)}`),
      fact('Poznat ishod polazaka', pub.accountedPercent === null ? NONE : `${percent(pub.accountedPercent)} planiranih`),
    );
  }
  nodes.push(h('dl', { class: 'sv-facts' }, ...facts));
  nodes.push(h('p', { class: 'sv-caveat' }, 'Vrijedi samo za navedene dane i doba dana. Nije prosjek cijele godine ni obećanje za sutra.'));
  nodes.push(methodLine(mode, choice.proxy));
  if (!publishable) nodes.push(h('div', { class: 'sv-now-compact', 'data-sv': 'now-compact' }));
  root.removeAttribute('aria-busy');
  fillWith(root, ...nodes);
  return { publishable, announcement };
}

// ---- details ---------------------------------------------------------------------

function block(title: string, ...children: Child[]): HTMLElement {
  const id = uid('sv-blk');
  return h('section', { class: 'sv-block', 'aria-labelledby': id }, h('h3', { id }, title), ...children);
}

function empty(text: string): HTMLElement {
  return h('p', { class: 'state' }, text);
}

function wholeAndSupported(row: PassengerWaitReportRow): HTMLElement | null {
  const s = row.summary;
  if (!s) return null;
  const whole = s.whole;
  const sup = s.supported;
  const rows: Child[][] = [
    ['Cijelo promatrano vrijeme', waitText(whole.meanLowerSec, whole.meanUpperSec).phrase, hours(whole.exposureMs), whole.exposureMs > 0 ? percent(100) : NONE],
    ['Samo potpuno praćeno vrijeme', waitText(sup.meanLowerSec, sup.meanUpperSec).phrase, hours(sup.exposureMs), share(sup.exposureMs, whole.exposureMs) ?? NONE],
    ['Vrijeme bez potpunih podataka', NONE, hours(whole.unknownMs), share(whole.unknownMs, whole.exposureMs) ?? NONE],
    ['Vrijeme bez gornje granice', NONE, hours(whole.unboundedMs), share(whole.unboundedMs, whole.exposureMs) ?? NONE],
  ];
  const sch = whole.schedule;
  if (sch.status === 'bounds' && sch.baselineMeanSec !== null) {
    rows.push(['Po voznom redu, isto vrijeme', waitText(sch.baselineMeanSec, sch.baselineMeanSec).phrase, NONE, NONE]);
    rows.push(['Razlika prema voznom redu', signedWaitText(sch.excessMeanLowerSec, sch.excessMeanUpperSec), NONE, NONE]);
  }
  return block(
    'Cijelo razdoblje i potpuno praćeni dio',
    table({
      caption: 'Isto razdoblje, dva izračuna',
      note: 'Prvi redak obuhvaća sve promatrano vrijeme, i sate s nepotpunim podacima, pa su mu granice šire. Drugi vrijedi samo za sate s potpunim praćenjem i ne opisuje cijelo razdoblje.',
      columns: [{ label: 'Dio vremena' }, { label: 'Prosječno čekanje' }, { label: 'Vrijeme', numeric: true }, { label: 'Udio', numeric: true }],
      rows,
      className: 'sv-table-wait',
    }),
  );
}

/** The legend of one kind's epochs, only where that kind has more than one. */
function epochLegend(list: readonly Epoch[]): HTMLElement | null {
  if (list.length < 2) return null;
  return h(
    'div',
    { class: 'sv-epochs' },
    h('p', null, 'Ovdje su mjerenja nastala različitim, nespojivim metodama. Svako je označeno slovom, prikazano zasebno i nikad se ne zbraja s drugima.'),
    h('ul', null, ...list.map((e) => h('li', null, h('span', { class: 'sv-tag' }, e.tag), ` metoda ${e.provenance.measurementVersion}, popis ${e.provenance.catalogueVersion}${e.active ? ' (trenutačna metoda)' : ' (ranija metoda)'}`))),
  );
}

function waitEpochTable(rows: readonly PassengerWaitReportRow[], list: readonly Epoch[]): HTMLElement {
  return table({
    caption: 'Odvojena mjerenja čekanja',
    columns: [{ label: 'Mjerenje' }, { label: 'Stajalište i prolaz' }, { label: 'Prikupljeno' }, { label: 'Procjena' }],
    rows: rows.map((r) => {
      const st = waitStatus(r);
      const t = r.publication ? waitText(r.publication.meanLowerSec, r.publication.meanUpperSec) : null;
      return [
        h('span', { class: 'sv-tag' }, epochTag(list, r)),
        `${r.name} · ${PROXY_LABEL[r.proxy]}`,
        r.collected.fromMs === null ? 'još ništa' : `od ${instant(r.collected.fromMs)}`,
        st === 'insufficient' ? `nedovoljno podataka${t && t.kind !== 'none' ? ` (granice: ${t.phrase})` : ''}` : t!.phrase,
      ];
    }),
    rowAttrs: rows.map((r) => ({ 'data-epoch': epochTag(list, r), 'data-status': waitStatus(r) })),
  });
}

/** The one statistic a table's rows publish, or null when they differ (each cell then names its own). */
function sharedStatistic(rows: readonly DurationReportRow[]): DurationPublicationStatistic | null {
  const first = rows[0]?.publication.statistic ?? null;
  return rows.every((r) => r.publication.statistic === first) ? first : null;
}

/** The published value: the statistic's bounds, or why there is none (with the bounds so far, if any). */
function estimateCell(row: DurationReportRow, named: boolean): Child {
  const p = row.publication;
  const prefix = named ? `${STATISTIC_LABEL[p.statistic].toLowerCase()} ` : '';
  // A terminal row sits in the layover table already; saying so again in each cell adds nothing.
  const reasons = rowReasons(row).filter((r) => r !== 'terminal-layover');
  if (p.status === 'insufficient' || p.lowerSec === null) {
    const raw = durationText(p.lowerSec, p.upperSec);
    const notes = [...reasons.map(cellReason), ...(p.lowerSec !== null ? [`dosadašnje granice ${raw}, nedovoljne za objavu`] : [])];
    return h('span', { class: 'sv-insufficient' }, 'nedovoljno podataka', notes.length > 0 ? h('span', { class: 'sv-cell-note' }, notes.join('; ')) : null);
  }
  const value = `${prefix}${durationText(p.lowerSec, p.upperSec)}`;
  if (!separatelyClassified(row)) return value;
  return h('span', null, value, h('span', { class: 'sv-cell-note' }, reasons.filter((r) => r === 'blockage' || r === 'uncertain-long').map(reasonText).join('; ')));
}

/** Every code a dwell or crossing row carries, its own and its publication's, once each. */
function rowReasons(row: DurationReportRow): string[] {
  return [...new Set<string>([...row.reasons, ...row.publication.reasons])];
}

/** A code as a cell says it: the short form where the table explains it once. */
function cellReason(code: string): string {
  return (REASON_SHORT as Record<string, string | undefined>)[code] ?? reasonText(code);
}

/** The full sentence for each short form the table's cells use, said once. */
function reasonNote(rows: readonly DurationReportRow[]): string {
  const used = new Set(rows.filter((r) => r.publication.status === 'insufficient' || r.publication.lowerSec === null).flatMap(rowReasons));
  const lines = Object.entries(REASON_SHORT).filter(([code]) => used.has(code)).map(([code, short]) => `„${short}” znači: ${reasonText(code)}.`);
  return lines.join(' ');
}

/** The table's note: what its value is, and the sentence behind each short reason in its cells. */
function durationNote(rows: readonly DurationReportRow[]): string {
  const reasons = reasonNote(rows);
  return reasons ? `${statisticNote(rows)} ${reasons}` : statisticNote(rows);
}

/** Row attributes every duration table carries: kind, status and the row's reason codes for whoever reads the markup. */
function durationAttrs(row: DurationReportRow, kind: string): Record<string, string | number> {
  return { 'data-kind': kind, 'data-status': row.publication.status, 'data-reasons': rowReasons(row).join(' ') };
}

function samplesCell(row: DurationReportRow): string {
  const partial = row.counts.ambiguous + row.counts.censored;
  return partial > 0 ? `${num(row.samples)} (nepotpunih ${num(partial)})` : num(row.samples);
}

function durationColumns(first: string, rows: readonly DurationReportRow[], list: readonly Epoch[], extra: string[] = []): { label: string; numeric?: boolean }[] {
  const stat = sharedStatistic(rows);
  return [
    { label: first },
    ...extra.map((label) => ({ label })),
    { label: stat === null ? 'Objavljena vrijednost' : STATISTIC_LABEL[stat] },
    { label: '90 % prolazaka do' },
    { label: 'Prolasci', numeric: true },
    ...(list.length > 1 ? [{ label: 'Mjerenje' }] : []),
  ];
}

function durationCells(row: DurationReportRow, rows: readonly DurationReportRow[], list: readonly Epoch[]): Child[] {
  return [
    estimateCell(row, sharedStatistic(rows) === null),
    durationText(row.p90.lowerSec, row.p90.upperSec),
    samplesCell(row),
    ...(list.length > 1 ? [h('span', { class: 'sv-tag' }, epochTag(list, row))] : []),
  ];
}

/** What the published value is, said once under a table's caption. */
function statisticNote(rows: readonly DurationReportRow[]): string {
  const stat = sharedStatistic(rows);
  const what = stat === null ? 'Svaki redak navodi koju vrijednost objavljuje.' : `${STATISTIC_PHRASE[stat].charAt(0).toUpperCase()}${STATISTIC_PHRASE[stat].slice(1)}.`;
  return `${what} Svako trajanje poznato je samo između dvaju javljanja vozila, pa je prikazan raspon u kojem ta vrijednost sigurno leži.`;
}

const DISTRIBUTION_SECONDS = [10, 20, 30, 45, 60, 90, 120, 180, 300, 600];

function distribution(row: DurationReportRow): HTMLElement | null {
  if (!row.histogram) return null;
  const c = cumulativeShares(row.histogram, DISTRIBUTION_SECONDS);
  if (!c) return null;
  const last = row.histogram.boundariesSec[row.histogram.boundariesSec.length - 1]!;
  return block(
    `Raspodjela čekanja: ${crossingLabel(row)}`,
    table({
      caption: `Koliko je prolazaka čekalo najviše zadano vrijeme (${count(c.total, FORMS.prolazak)})`,
      note: 'Svaki prolazak poznat je samo između donje i gornje granice, pa je i udio raspon: najmanje toliko sigurno, najviše toliko moguće.',
      columns: [{ label: 'Čekalo najviše' }, { label: 'Udio prolazaka' }],
      rows: [
        ...c.shares.map((s) => [durationText(s.boundarySec, s.boundarySec).replace('≈ ', ''), `${percent(s.atLeast * 100)} do ${percent(s.atMost * 100)}`] as Child[]),
        [`Gornja granica iznad ${durationText(last, last).replace('≈ ', '')}`, count(c.overflow, FORMS.prolazak)],
        ['Bez gornje granice', count(c.unbounded, FORMS.prolazak)],
      ],
      className: 'sv-table-dist',
    }),
  );
}

function mapBlock(map: MapInput): HTMLElement {
  const id = uid('sv-blk');
  const unplaced = map.unplaced > 0 ? ` ${map.unplaced === 1 ? 'Jedno križanje' : `${num(map.unplaced)} križanja`} iz izvještaja popis ne smješta na kartu.` : '';
  return h(
    'section',
    { class: 'sv-block sv-map', 'aria-labelledby': id, 'data-sv': 'map', hidden: true },
    h('h3', { id }, 'Na karti'),
    h(
      'figure',
      { class: 'sv-map-figure' },
      h('div', { class: 'sv-map-canvas', 'data-sv': 'map-figure' }),
      h('figcaption', null, `Linija ${map.routeName} je deblja crta, odabrano stajalište krug s prstenom, a križanja iz izvještaja nose broj svog mjesta u tablici ispod. Tanje crte su ostale tramvajske linije. Karta pokazuje samo položaje; sve vrijednosti su u tablicama.${unplaced}`),
    ),
  );
}

export function renderPeriodDetails(root: HTMLElement, ctx: PeriodContext, crossingId: string | null, map: MapInput | null = null): void {
  const { report, choice, names } = ctx;
  const every = epochs(report);
  const of = (kind: Epoch['kind']): Epoch[] => every.filter((e) => e.kind === kind);
  const waitEpochs = of('passenger-wait');
  const list = of('stop-dwell');
  const crossingEpochs = of('crossing-wait');
  const { headline, all } = waitRows(report, choice);
  const groups = durationGroups(report);
  const sections: Child[] = [];

  if (headline) sections.push(wholeAndSupported(headline));
  if (all.length > 1) sections.push(block('Sva mjerenja čekanja u izvještaju', epochLegend(waitEpochs), waitEpochTable(all, waitEpochs)));

  sections.push(
    block(
      `Zadržavanje vozila na stajalištima linije ${names.route}`,
      h('p', { class: 'sv-block-lead' }, 'Koliko vozilo stoji na usputnom stajalištu. To nije čekanje putnika; mjeri se zasebno.'),
      epochLegend(list),
      groups.ordinary.length === 0
        ? empty('Izvještaj za ovaj izbor još nema zadržavanja na usputnim stajalištima.')
        : table({
            caption: 'Zadržavanje na usputnim stajalištima, redom kako ih izvještaj navodi',
            note: durationNote(groups.ordinary),
            columns: durationColumns('Stajalište', groups.ordinary, list),
            rows: groups.ordinary.map((r) => [r.name, ...durationCells(r, groups.ordinary, list)]),
            rowAttrs: groups.ordinary.map((r) => durationAttrs(r, 'stop-dwell')),
          }),
    ),
  );
  sections.push(
    block(
      'Stajanje na okretištima',
      h('p', { class: 'sv-block-lead' }, 'Na početnom i završnom stajalištu vozilo čeka polazak po voznom redu. Ta stajanja nisu usporediva sa zadržavanjem na usputnim stajalištima i ne rangiraju se s njima.'),
      groups.terminal.length === 0
        ? empty('Izvještaj za ovaj izbor nema redaka za okretišta.')
        : table({
            caption: 'Stajanje na okretištima',
            note: durationNote(groups.terminal),
            columns: durationColumns('Okretište', groups.terminal, list, ['Uloga']),
            rows: groups.terminal.map((r) => [r.name, r.terminalRole === null ? 'uloga nepoznata' : TERMINAL_LABEL[r.terminalRole], ...durationCells(r, groups.terminal, list)]),
            rowAttrs: groups.terminal.map((r) => durationAttrs(r, 'terminal')),
            className: 'sv-table-terminal',
          }),
    ),
  );

  // The Worker's order and places: never re-ranked here.
  const crossings = groups.crossings;
  if (map) sections.push(mapBlock(map));
  sections.push(
    block(
      'Čekanje vozila na križanjima',
      h('p', { class: 'sv-block-lead' }, `Koliko vozilo čeka na križanju, po fizičkom križanju i prilazu. Križanja su poredana po donjoj granici objavljene vrijednosti, od najduljeg čekanja${crossingEpochs.length > 1 ? ', zasebno unutar svake metode mjerenja' : ''}. Dugi zastoji i križanja bez dovoljno podataka navedeni su na kraju, bez mjesta u poretku.`),
      epochLegend(crossingEpochs),
      crossings.length === 0
        ? empty('Izvještaj za ovaj izbor još nema čekanja na križanjima.')
        : table({
            caption: 'Križanja, od najduljeg čekanja',
            note: durationNote(crossings),
            columns: [{ label: 'Križanje i prilaz' }, { label: 'Mjesto', numeric: true }, ...durationColumns('', crossings, crossingEpochs).slice(1)],
            rows: crossings.map((row) => [crossingLabel(row), row.rank === null ? NONE : `${row.rank}.`, ...durationCells(row, crossings, crossingEpochs)]),
            rowAttrs: crossings.map((row) => ({ ...durationAttrs(row, 'crossing-wait'), 'data-rank': row.rank === null ? 'none' : row.rank })),
            className: 'sv-table-crossings',
          }),
    ),
  );
  const focus = (crossingId !== null ? crossings.find((r) => r.entityId === crossingId) : crossings.find((r) => r.histogram !== null && r.rank !== null)) ?? null;
  if (focus) sections.push(distribution(focus));
  fillWith(root, ...sections);
}

// ---- Sada --------------------------------------------------------------------------

export interface NowContext {
  arrivals: PublicArrivals | null;
  /** When the shown answer was fetched (page clock). */
  fetchedAt: number | null;
  error: LoadError | null;
  loading: boolean;
  now: number;
  names: ChoiceNames;
  choice: Choice;
  search: string;
}

function arrivalItem(v: ArrivalView, proxy: Choice['proxy']): HTMLLIElement {
  const when = whenText(v);
  const time = h('time', { datetime: new Date(v.clockMs).toISOString() }, clock(v.clockMs));
  const label = v.kind === 'countdown' ? SOURCE_LABEL[v.source] : v.kind === 'expired' ? 'vozni red · procjena je istekla' : 'vozni red';
  return h(
    'li',
    { class: 'sv-arrival', 'data-kind': v.kind, 'data-proxy': v.proxy },
    h('span', { class: 'sv-line' }, v.routeName),
    h(
      'span',
      { class: 'sv-arrival-main' },
      h('span', { class: 'sv-arrival-head' }, v.headsign ? `smjer ${v.headsign}` : NONE),
      // The heading names the passage; a row says its own only when it differs.
      v.proxy !== proxy ? h('span', { class: 'sv-arrival-kind' }, v.proxy === 'arrival' ? 'dolazak' : 'polazak s početnog stajališta') : null,
      v.cancellationUnconfirmed ? h('span', { class: 'sv-arrival-kind', 'data-sv': 'cancel-unconfirmed' }, 'označena kao otkazana, nije potvrđeno') : null,
    ),
    h(
      'span',
      { class: 'sv-arrival-when' },
      when ? h('span', { class: 'sv-arrival-count' }, h('span', { class: 'sv-live', 'aria-hidden': 'true' }), h('strong', null, when)) : null,
      time,
      h('span', { class: 'sv-arrival-src' }, label),
    ),
  );
}

function freshness(ctx: NowContext): Child {
  const { arrivals, fetchedAt, error, now } = ctx;
  if (!arrivals || fetchedAt === null) return null;
  const stale = now - fetchedAt > ARRIVALS_STALE_MS;
  if (error || stale) {
    return h(
      'div',
      { class: 'state', 'data-kind': 'stale', 'data-sv': 'stale' },
      h('p', null, `Podaci od ${clockSeconds(arrivals.generatedAtMs)} više nisu svježi. ${error ? errorText(error) : 'Osvježavam.'} Procjene kojima je istekla valjanost prikazane su samo voznim redom.`),
      h('div', { class: 'state-actions' }, retryButton('retry-arrivals', 'Osvježi')),
    );
  }
  return h('p', { class: 'sv-fresh', 'data-sv': 'fresh' }, `Osvježeno u ${clockSeconds(arrivals.generatedAtMs)}`);
}

function arrivalsBody(ctx: NowContext, limit: number | null): Child[] {
  const { arrivals, now } = ctx;
  if (!arrivals) return [];
  const out: Child[] = [];
  if (arrivals.status === 'unavailable') {
    out.push(h('p', { class: 'state', 'data-kind': 'down' }, 'Polasci za ovo stajalište trenutačno nisu dostupni.'), reasonsList(arrivals.reasons, 'Zašto:'));
    return out;
  }
  if (arrivals.status === 'timetable') out.push(h('p', { class: 'sv-now-note', 'data-sv': 'timetable-only' }, 'Za ovo stajalište trenutačno nema provjerene procjene dolaska; vremena su iz voznog reda.'));
  const views = arrivalViews(arrivals, now);
  const shown = limit === null ? views : views.slice(0, limit);
  out.push(shown.length === 0 ? h('p', { class: 'state' }, 'Nema najavljenih polazaka.') : h('ul', { class: 'sv-arrivals', 'data-sv': 'arrivals' }, ...shown.map((v) => arrivalItem(v, ctx.choice.proxy))));
  return out;
}

export function renderNow(root: HTMLElement, ctx: NowContext): void {
  const title = ctx.choice.proxy === 'arrival' ? 'Sljedeći dolasci' : 'Sljedeći polasci s početnog stajališta';
  if (!ctx.arrivals) {
    if (ctx.error) {
      renderFailure(root, title, ctx.error, 'retry-arrivals', h('p', { class: 'sv-period' }, selectionText(ctx.names, ctx.choice.proxy)));
      return;
    }
    renderLoading(root, title);
    return;
  }
  root.removeAttribute('aria-busy');
  fillWith(root, 
    answerTitle(title),
    h('p', { class: 'sv-period' }, selectionText(ctx.names, ctx.choice.proxy)),
    freshness(ctx),
    ...arrivalsBody(ctx, null),
    h('p', { class: 'sv-now-note' }, 'Odbrojavanje se prikazuje samo za procjene koje su prošle provjeru točnosti i još vrijede. Ostala vremena su iz voznog reda, bez odbrojavanja.'),
  );
}

/** The timetable fallback inside the period answer, while the measured answer is not publishable. */
export function renderNowCompact(slot: HTMLElement, ctx: NowContext): void {
  const id = 'sv-now-compact-h';
  const head = h('h3', { id }, 'Sada na ovom stajalištu');
  const more = h('a', { class: 'sv-link sv-more', href: viewHref(ctx.search, 'sada'), 'data-view': 'sada' }, 'Svi sljedeći polasci', h('span', { 'aria-hidden': 'true' }, '→'));
  slot.setAttribute('aria-labelledby', id);
  if (!ctx.arrivals) {
    fillWith(slot, 
      head,
      ctx.error ? h('div', { class: 'state', 'data-kind': 'down' }, h('p', null, errorText(ctx.error)), h('div', { class: 'state-actions' }, retryButton('retry-arrivals', 'Osvježi'))) : h('span', { class: 'skeleton' }),
      more,
    );
    return;
  }
  fillWith(slot, head, freshness(ctx), ...arrivalsBody(ctx, 3), more);
}

// ---- usage disclosure -------------------------------------------------------------

function published(ev: PeopleEvent): boolean {
  return ev.daily.some((v) => v !== null);
}

export interface UsageContext {
  /** The legacy v1 report: sessions on screens and Sigurnost requests. */
  stats: PublicStats | null;
  statsError: LoadError | null;
  /** The v2 usage report: page openings per cohort. */
  engagement: PublicUsageReport | null;
  engagementError: LoadError | null;
  loading: boolean;
}

const unpublished = (): HTMLElement => h('span', { class: 'sv-unpublished' }, NO_PUBLISHED);

/** A part of the disclosure that did not load; `error` undefined when the answer itself says why. */
function usageDown(text: string, error: LoadError | null | undefined): HTMLElement {
  return h('div', { class: 'state', 'data-kind': 'down' }, h('p', null, error === undefined ? text : `${text} ${errorText(error)}`), h('div', { class: 'state-actions' }, retryButton('retry-usage')));
}

function sessionsTable(stats: PublicStats): HTMLElement {
  const cell = (ev: PeopleEvent): Child => (published(ev) ? num(ev.total) : unpublished());
  return table({
    caption: `Zbrojevi korištenja, zadnjih ${stats.window.days} dana (do ${dayLong(stats.window.today)})`,
    note: `Svaki broj je zbroj ćelija koje su prošle pravilo praga: nijedna manja od ${stats.rules.minCell}, sve zaokružene na ${stats.rules.roundTo}. Gdje nijedna nije prošla, piše „${NO_PUBLISHED}”, a ne nula.`,
    columns: [{ label: 'Što se broji' }, { label: 'Broj', numeric: true }, { label: 'Napomena' }],
    rows: [
      ['Sesije na zaslonima u prostorima', cell(stats.venue.session_start), 'ulaze u skup za Grad'],
      ['Sesije na privremenim zaslonima', cell(stats.evaluation.session_start), 'prikazane odvojeno od prostora'],
      ['Zahtjevi za stranicu Sigurnost', cell(stats.hitno), 'nije broj posjetitelja'],
    ],
    rowAttrs: [{ 'data-usage': 'venue' }, { 'data-usage': 'evaluation' }, { 'data-usage': 'hitno' }],
    className: 'sv-table-usage',
  });
}

function engagementTable(report: PublicUsageReport): HTMLElement {
  const cell = (m: PublicUsageMeasure): Child => (m.total === null ? unpublished() : num(m.total));
  const w = report.window;
  return table({
    caption: `Otvaranja stranica, ${count(w.days, ['završeni dan', 'završena dana', 'završenih dana'])} (${daySpan(w.fromDay, w.throughDay)})`,
    note: `Otvaranje se broji kad je stranica ukupno 10 sekundi bila na zaslonu, a otvaranje s interakcijom kad je na njoj nešto kliknuto, dodirnuto ili je pritisnuta tipka; svako najviše jednom po otvaranju. To nisu posjetitelji: ista osoba može stranicu otvoriti više puta. Tri skupine broje se odvojeno i nikad se ne zbrajaju, ni međusobno ni sa zahtjevima. Isto pravilo praga: nijedna ćelija manja od ${report.rules.minCell}, sve zaokružene na ${report.rules.roundTo}; „${NO_PUBLISHED}” nije nula.`,
    columns: [{ label: 'Gdje' }, { label: 'Otvaranja', numeric: true }, { label: 'S interakcijom', numeric: true }],
    rows: report.cohorts.map((c) => [COHORT_LABEL[c.cohort], cell(c.qualified), cell(c.interacted)]),
    rowAttrs: report.cohorts.map((c) => ({ 'data-usage': `engagement-${c.cohort}` })),
    className: 'sv-table-usage',
  });
}

export function renderUsage(root: HTMLElement, ctx: UsageContext): void {
  const { stats, engagement, loading } = ctx;
  if (loading && !stats && !engagement) {
    root.setAttribute('aria-busy', 'true');
    fillWith(root, h('span', { class: 'skeleton' }));
    return;
  }
  root.removeAttribute('aria-busy');
  const parts: Child[] = [];
  parts.push(stats ? sessionsTable(stats) : loading ? h('span', { class: 'skeleton' }) : usageDown('Zbrojevi sesija trenutačno nisu dostupni.', ctx.statsError));
  if (engagement && engagement.status === 'ready') parts.push(engagementTable(engagement));
  else if (engagement) parts.push(usageDown(`Otvaranja stranica trenutačno nisu dostupna: ${engagement.reasons.map(reasonText).join('; ')}.`, undefined));
  else parts.push(loading ? h('span', { class: 'skeleton' }) : usageDown('Otvaranja stranica trenutačno nisu dostupna.', ctx.engagementError));
  fillWith(root, ...parts);
}
