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
  TransitCrossing,
  TransitDayClass,
} from '../../../shared/statistika-v2';
import type { PublicTransitToday, TodayCrossing, TodaySecondsBounds } from '../../../shared/statistika-v2-today';
import type { PublicStats, PeopleEvent } from '../../../shared/statistika';
import type { TransitMode } from '../../../shared/transit-observations';
import { fillWith, h, table, uid, type Child } from './v2-dom';
import {
  BAND_NAME,
  COHORT_LABEL,
  DAY_CLASS_LABEL,
  DAYS_LABEL,
  FORMS,
  NB,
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
  type Forms,
} from './v2-format';
import { ARRIVALS_STALE_MS, SOURCE_LABEL, arrivalViews, whenText, type ArrivalView } from './v2-now';
import {
  approachPhrase,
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
import type { ChoiceNames, Choice, PageState, View } from './v2-state';
import { measuredDays, measurementOutlook, observedStart, todayStale, type MeasuredDays, type MeasurementOutlook } from './v2-today';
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
  /**
   * The repaired measurement's first observation, from today's view: null when
   * nothing has been observed yet; undefined while that view is not known, and
   * then the report's own collected start stands in.
   */
  observedSinceMs?: number | null;
  /** Today's block, drawn into its slot; absent, the slot waits with a placeholder. */
  today?: TodayContext | null;
}

export interface PeriodOutcome {
  /** A point or range is on screen; when false the page adds the timetable fallback. */
  publishable: boolean;
  announcement: string;
}

/** After "od N": "od 90 dana", "od 64 radna dana", "od 26 dana vikenda". */
const DAYS_OF: Record<TransitDayClass, Forms> = {
  all: ['dana', 'dana', 'dana'],
  weekday: ['radnog dana', 'radna dana', 'radnih dana'],
  weekend: ['dana vikenda', 'dana vikenda', 'dana vikenda'],
};

/** "(izmjereno 0)", "(izmjerena 2 od 64 radna dana)"; nothing once every day is measured or nothing is known. */
function measuredClause(dayClass: TransitDayClass, d: MeasuredDays | null): string {
  if (!d || d.selected === 0 || d.measured >= d.selected) return '';
  const head = `${plural(d.measured, FORMS.izmjeren)}${NB}${num(d.measured)}`;
  return dayClass === 'all' ? ` (${head})` : ` (${head} od ${num(d.selected)}${NB}${plural(d.selected, DAYS_OF[dayClass])})`;
}

/** "Izmjereno 0 od 90 dana razdoblja". */
function measuredSentence(dayClass: TransitDayClass, d: MeasuredDays): string {
  const head = plural(d.measured, FORMS.izmjeren);
  return `${head.charAt(0).toUpperCase()}${head.slice(1)} ${num(d.measured)} od ${num(d.selected)} ${plural(d.selected, DAYS_OF[dayClass])} razdoblja`;
}

function periodLine(w: PublicTransitWindow, d: MeasuredDays | null): string {
  return `${daySpan(w.fromDay, w.throughDay)} · ${count(w.days, ['završeni dan', 'završena dana', 'završenih dana'])}${measuredClause(w.dayClass, d)} · ${windowPhrase(w.dayClass, w.timeBand)}`;
}

/** Completeness counts UTC-hour buckets whatever the window's resolution ('day' only groups for presentation). */
function bucketsFact(c: ReportCompleteness): HTMLElement {
  const forms = FORMS.sat;
  const extra: string[] = [];
  if (c.provisionalBuckets > 0) extra.push(`${num(c.provisionalBuckets)} još nije zaključeno`);
  if (c.unknownBuckets > 0) extra.push(`za ${num(c.unknownBuckets)} se ne zna`);
  return fact(
    'Potpuno praćeni sati',
    `${num(c.availableBuckets)} od ${count(c.expectedBuckets, forms)}`,
    extra.length > 0 ? ` (${extra.join(', ')})` : null,
  );
}

/** From the first real observation: hour buckets filled from the timetable alone never move it earlier. */
function collectedFact(collected: PublicTransitReport['collected'], since: number | null): HTMLElement {
  if (collected.fromMs === null) return fact('Prikupljeno', 'još nema zabilježenih podataka');
  const from = since === null ? collected.fromMs : Math.max(since, collected.fromMs);
  return fact(
    'Prikupljeno',
    `od ${instant(from)}`,
    collected.persistedThroughMs !== null ? `, zaključeno do ${instant(collected.persistedThroughMs)}` : collected.toMs !== null ? `, zadnje do ${instant(collected.toMs)}` : null,
  );
}

function measuredFact(dayClass: TransitDayClass, d: MeasuredDays): HTMLElement {
  return fact('Izmjereni dani', `${num(d.measured)} od ${num(d.selected)}`, dayClass === 'all' ? null : ` ${plural(d.selected, DAYS_OF[dayClass])}`);
}

function coverageFact(row: PassengerWaitReportRow | null): HTMLElement | null {
  const cov = row?.coverage ?? null;
  if (cov && cov.exposureMs > 0) {
    return fact('Pouzdano praćeno', `${share(cov.freshJoinedMs, cov.exposureMs)} promatranog vremena (${hours(cov.freshJoinedMs)} od ${hours(cov.exposureMs)})`);
  }
  const pct = row?.publication?.freshJoinedPercent ?? null;
  return pct === null ? null : fact('Pouzdano praćeno', `${percent(pct)} promatranog vremena`);
}

/** True when the report holds any dwell, layover or crossing row (the details' vehicle tables). */
function hasVehicleRows(report: PublicTransitReport): boolean {
  return report.rows.some((r) => r.kind !== 'passenger-wait');
}

/** A date or instant that never breaks across lines. */
const whole = (text: string): string => text.replace(/ /g, NB);

interface StatusInput {
  title: string;
  sub: string;
  /** The publication rule in one sentence: beside the earliest estimate day when there is one, else under the title. */
  rule: string | null;
  since: number | null;
  days: MeasuredDays;
  outlook: MeasurementOutlook;
  dayClass: TransitDayClass;
  vehicleRows: boolean;
  reasons: HTMLElement | null;
  raw: HTMLElement | null;
}

/**
 * The one card that stands in for an estimate the period cannot give yet:
 * since when the repaired measurement runs, how many of the period's days it
 * covers, the earliest day an estimate can appear, and what appears after the
 * first measured day. Dates only ever come from the observation start and the
 * report's own window, never from the reader's clock.
 */
function statusCard(x: StatusInput): HTMLElement {
  const items: Child[] = [];
  let ruleSaid = false;
  if (x.since !== null) {
    items.push(h('li', { 'data-sv': 'status-since' }, 'Mjerimo od ', h('strong', null, whole(instant(x.since))), '.'));
    if (x.days.selected > 0) {
      items.push(h('li', { 'data-sv': 'status-days' }, `${measuredSentence(x.dayClass, x.days)}.`, x.days.measured === 0 ? ' Izvještaj obuhvaća samo završene dane.' : null));
    }
    const { estimateFrom, tablesFrom, firstDay, reportToday } = x.outlook;
    if (estimateFrom !== null && estimateFrom > reportToday) {
      // dayLong ends with the ordinal dot, which also ends the sentence.
      items.push(h('li', { 'data-sv': 'status-estimate' }, 'Prve procjene čekanja najranije ', h('strong', null, whole(dayLong(estimateFrom))), x.rule ? ` ${x.rule}` : null));
      ruleSaid = true;
    }
    if (!x.vehicleRows && firstDay !== null && tablesFrom !== null && tablesFrom > reportToday) {
      items.push(h('li', { 'data-sv': 'status-tables' }, `Nakon prvog dana mjerenja (${dayLong(firstDay)}) ispod se pojavljuju i zadržavanje vozila na stajalištima, stajanje na okretištima i čekanje na križanjima.`));
    }
  }
  return h(
    'div',
    { class: 'sv-status', 'data-sv': 'status' },
    h('p', { class: 'sv-figure', 'data-status': x.since === null ? 'empty' : 'collecting' }, h('span', { class: 'sv-figure-text' }, x.title)),
    h('p', { class: 'sv-figure-sub' }, x.sub, x.rule && !ruleSaid ? ` ${x.rule}` : null),
    items.length > 0 ? h('ul', { class: 'sv-status-list' }, ...items) : null,
    x.reasons,
    x.raw,
  );
}

/** The today slot inside the answer; the page refills it on every refresh without touching the rest. */
export function renderTodaySlot(today: TodayContext | null | undefined): HTMLElement {
  const slot = h('section', { class: 'sv-today', 'data-sv': 'today', 'aria-labelledby': TODAY_HEADING_ID });
  renderToday(slot, today ?? null);
  return slot;
}

export function renderPeriodAnswer(root: HTMLElement, ctx: PeriodContext): PeriodOutcome {
  const { report, choice, names, mode } = ctx;
  const { headline } = waitRows(report, choice);
  const w = report.window;
  const since = observedStart(ctx.observedSinceMs, report.collected.fromMs);
  const days = Array.isArray(w.windows) ? measuredDays(w, since) : null;
  const target = `${choice.proxy === 'arrival' ? 'sljedeći dolazak' : 'sljedeći polazak'} ${MODE_NOUN[mode][1]} linije ${names.route}${names.headsign ? ` (smjer ${names.headsign})` : ''}`;
  const status = headline ? waitStatus(headline) : null;
  const estimate = headline !== null && status !== 'insufficient';
  const nodes: Child[] = [answerTitle('Prosječno čekanje u izmjerenom razdoblju'), h('p', { class: 'sv-period', 'data-sv': 'period' }, periodLine(w, since === null ? null : days))];
  let publishable = false;
  let announcement: string;
  // While the period has no estimate, today's observed facts come first; once it has one, they sit below it.
  if (!estimate) nodes.push(renderTodaySlot(ctx.today));
  const facts: Child[] = [fact('Razdoblje', `${daySpan(w.fromDay, w.throughDay)}, samo završeni dani (Zagreb)`)];

  if (report.status === 'unavailable' && headline === null) {
    nodes.push(
      h('p', { class: 'sv-figure', 'data-status': 'unavailable' }, h('span', { class: 'sv-figure-text' }, 'Izvještaj nije dostupan')),
      h('p', { class: 'sv-figure-sub' }, `Za ${target} izvještaj se trenutačno ne može složiti.`),
      reasonsList(report.reasons, 'Zašto:'),
    );
    announcement = 'Izvještaj za ovaj izbor trenutačno nije dostupan.';
  } else if (!estimate) {
    const insufficient = headline !== null;
    const measured = days ?? { selected: 0, measured: 0 };
    const pub = headline?.publication ?? null;
    const raw = insufficient && pub ? waitText(pub.meanLowerSec, pub.meanUpperSec) : null;
    nodes.push(
      statusCard({
        title: since === null ? 'Mjerenje još nije počelo' : insufficient ? 'Još nema procjene' : measured.measured === 0 ? 'Mjerenje je tek počelo' : 'Mjerenje u tijeku',
        sub: insufficient
          ? `Za putnika koji na stajalište dođe u slučajnom trenutku i čeka ${target}, podaci zasad nisu dovoljni za objavu.`
          : `Za ${target} procjene čekanja još nema.`,
        // When the estimate is short of data, the reasons list says what is missing; the rule is said only otherwise.
        rule: insufficient ? null : 'Procjena traži najmanje tri dana mjerenja i 30 provjerenih razmaka između vozila.',
        since,
        days: measured,
        outlook: measurementOutlook(w, since),
        dayClass: w.dayClass,
        vehicleRows: hasVehicleRows(report),
        // "Nothing measured for this selection" says again what "Izmjereno 0" already says; with measured days it is news.
        reasons: insufficient
          ? reasonsList(waitReasons(headline), 'Što nedostaje:')
          : reasonsList(report.reasons.filter((r) => !(r === 'no-collected-evidence' && since !== null && measured.measured === 0)), 'Stanje:'),
        raw: raw && raw.kind !== 'none' ? h('p', { class: 'sv-raw', 'data-sv': 'raw-bounds' }, 'Dosadašnje granice, nedovoljne za objavu: ', h('strong', null, raw.phrase), '.') : null,
      }),
    );
    if (headline?.provisional) nodes.push(h('p', { class: 'sv-flag' }, h('span', { class: 'badge', 'data-tone': 'stale' }, 'Privremeno'), ' Dio sati još nije zaključen; broj se može promijeniti.'));
    announcement = insufficient ? 'Za ovaj izbor još nema objavljive procjene čekanja.' : since === null ? 'Mjerenje još nije počelo; procjene još nema.' : 'Mjerenje je u tijeku; procjene još nema.';
  } else {
    const pub = headline.publication!;
    const t = waitText(pub.meanLowerSec, pub.meanUpperSec);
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
    if (headline.status === 'collecting') nodes.push(h('p', { class: 'sv-flag' }, h('span', { class: 'badge', 'data-tone': 'info' }, 'Mjerenje u tijeku'), ' Razdoblje još nije u cijelosti izmjereno.'));
    if (headline.provisional) nodes.push(h('p', { class: 'sv-flag' }, h('span', { class: 'badge', 'data-tone': 'stale' }, 'Privremeno'), ' Dio sati još nije zaključen; broj se može promijeniti.'));
    if (days && since !== null && days.selected > 0) facts.push(measuredFact(w.dayClass, days));
    facts.push(collectedFact(headline.collected, since));
  }

  facts.push(bucketsFact(headline?.completeness ?? report.completeness), coverageFact(headline));
  const pub = headline?.publication ?? null;
  if (pub) {
    facts.push(
      fact('Provjereni razmaci', `${num(pub.qualifiedHeadways)} ${plural(pub.qualifiedHeadways, ['razmak', 'razmaka', 'razmaka'])} u ${count(pub.uniqueServiceDates, FORMS.dan)}`),
      fact('Poznat ishod polazaka', pub.accountedPercent === null ? NONE : `${percent(pub.accountedPercent)} planiranih`),
    );
  }
  nodes.push(h('dl', { class: 'sv-facts' }, ...facts));
  if (estimate) nodes.push(h('p', { class: 'sv-caveat' }, 'Vrijedi samo za navedene dane i doba dana. Nije prosjek cijele godine ni obećanje za sutra.'));
  nodes.push(methodLine(mode, choice.proxy));
  if (estimate) nodes.push(renderTodaySlot(ctx.today));
  if (!publishable) nodes.push(h('div', { class: 'sv-now-compact', 'data-sv': 'now-compact' }));
  root.removeAttribute('aria-busy');
  fillWith(root, ...nodes);
  return { publishable, announcement };
}

// ---- Danas do sada ------------------------------------------------------------------

export const TODAY_HEADING_ID = 'sv-today-h';

export interface TodayContext {
  /** Today's view for this selection, or null before the first answer. */
  today: PublicTransitToday | null;
  error: LoadError | null;
  loading: boolean;
  now: number;
  mode: TransitMode;
  choice: Choice;
  names: ChoiceNames;
  /** The catalogue's crossings: today's view names a crossing by id only. */
  crossings: readonly TransitCrossing[];
}

const TODAY_NOTE = 'Ovi brojevi ulaze u izmjereno razdoblje tek kad dan završi. Procjene čekanja za danas nema: za nju trebaju najmanje tri dana mjerenja.';
/** Codes today's block says in its own words; any other code goes to the reasons list. */
const TODAY_SAID = new Set<string>(['observation-stale', 'read-truncated', 'single-passage', 'no-passages-today', 'no-observation-yet']);

const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

/** One line of a fact's value; a range in it never breaks at its dash. */
function line2(text: string): HTMLElement {
  return h('span', { class: 'sv-today-line' }, text);
}

/** A gap between vehicles from its bounds: "8–9 min", "oko 8 min", "najmanje 8 min". */
function gapText(b: TodaySecondsBounds): string {
  const t = waitText(b.lowerSec, b.upperSec);
  return t.kind === 'point' ? `oko ${t.value.replace('≈ ', '')}${NB}min` : `${t.value}${NB}${t.unit}`;
}

function crossingName(crossings: readonly TransitCrossing[], c: TodayCrossing): string {
  const known = crossings.find((x) => x.id === c.crossingId);
  if (!known) return c.crossingId;
  const approach = c.approachId === null ? null : known.approaches.find((a) => a.id === c.approachId)?.name ?? null;
  return approach ? `${known.name} · ${approachPhrase(approach)}` : known.name;
}

function crossingMeta(c: TodayCrossing): string {
  const parts = [count(c.passages, FORMS.prolazak)];
  if (c.stoppedAtLeast === 0) parts.push('stajanje nije zabilježeno');
  else {
    parts.push(`stao najmanje ${count(c.stoppedAtLeast, FORMS.put)}`);
    if (c.standingLowerSec >= 5) parts.push(`ukupno ${durationText(c.standingLowerSec, null)}`);
  }
  return parts.join(' · ');
}

function todayHead(): HTMLElement {
  return h(
    'div',
    { class: 'sv-today-head' },
    h('h3', { id: TODAY_HEADING_ID }, 'Danas do sada'),
    h('span', { class: 'badge', 'data-tone': 'stale' }, 'Privremeno · samo današnji dan'),
  );
}

function todayStaleNote(t: PublicTransitToday, ctx: TodayContext): HTMLElement {
  const late = t.reasons.includes('observation-stale');
  const text = late
    ? t.observedThroughMs !== null
      ? `Podaci o vozilima kasne: zadnji su stigli u ${clock(t.observedThroughMs)}. Brojevi ispod vrijede do tog trenutka.`
      : sentence(reasonText('observation-stale'))
    : `Podaci od ${clock(t.generatedAtMs)} više nisu svježi. ${ctx.error ? errorText(ctx.error) : 'Osvježavam.'}`;
  return h('div', { class: 'state', 'data-kind': 'stale', 'data-sv': 'today-stale' }, h('p', null, text), late ? null : h('div', { class: 'state-actions' }, retryButton('retry-today', 'Osvježi')));
}

/**
 * "Danas do sada": what was observed today for the selection, never a waiting
 * estimate. Unknown stays unknown (an unknown timetable count is said in
 * words, never as 0); a stale answer keeps its figures under a stale notice.
 */
export function renderToday(slot: HTMLElement, ctx: TodayContext | null): void {
  slot.setAttribute('aria-labelledby', TODAY_HEADING_ID);
  const t = ctx?.today ?? null;
  if (!ctx || !t) {
    if (ctx?.error) {
      slot.dataset.state = 'error';
      slot.removeAttribute('aria-busy');
      fillWith(slot, todayHead(), h('div', { class: 'state', 'data-kind': 'down' }, h('p', null, `Današnji podaci trenutačno nisu dostupni. ${errorText(ctx.error)}`), h('div', { class: 'state-actions' }, retryButton('retry-today', 'Osvježi'))));
      return;
    }
    slot.dataset.state = 'loading';
    slot.setAttribute('aria-busy', 'true');
    fillWith(slot, todayHead(), h('span', { class: 'skeleton' }));
    return;
  }
  slot.removeAttribute('aria-busy');
  const stale = todayStale(t, ctx.now);
  slot.dataset.state = t.status === 'unavailable' ? 'unavailable' : stale ? 'stale' : t.status;
  const parts: Child[] = [todayHead()];
  if (t.status === 'unavailable') {
    parts.push(h('div', { class: 'state', 'data-kind': 'down' }, h('p', null, 'Današnji podaci trenutačno nisu dostupni.'), t.reasons.length > 0 ? h('ul', null, ...t.reasons.map((r) => h('li', null, reasonText(r)))) : null, h('div', { class: 'state-actions' }, retryButton('retry-today', 'Osvježi'))));
    fillWith(slot, ...parts);
    return;
  }
  if (stale) parts.push(todayStaleNote(t, ctx));

  const p = t.passages;
  const arrival = ctx.choice.proxy === 'arrival';
  const what = arrival ? 'prolazak' : 'polazak';
  const line = `linije ${ctx.names.route}${ctx.names.headsign ? ` (smjer ${ctx.names.headsign})` : ''}`;
  // On the day measurement began, the timetable count runs from midnight while observation began later: no comparison then.
  const partial = t.observedSinceMs !== null && t.observedSinceMs > t.window.fromMs;
  const from = partial ? `Od početka mjerenja u ${clock(t.observedSinceMs!)}` : null;
  if (t.reasons.includes('no-observation-yet')) {
    parts.push(h('p', { class: 'state', 'data-sv': 'today-lead' }, sentence(reasonText('no-observation-yet'))));
  } else if (p.observed === 0) {
    const plan = partial || p.scheduled === null ? '' : p.scheduled === 0 ? ' Po voznom redu do sada ih nije ni trebalo biti.' : ` Po voznom redu do sada ih je trebalo biti ${num(p.scheduled)}.`;
    parts.push(h('p', { class: 'sv-today-lead', 'data-sv': 'today-lead' }, `${from ?? 'Danas'} još nismo zabilježili nijedan ${what} ${line} na ovom stajalištu.${plan}`));
  } else {
    const observed = h('strong', null, `${count(p.observed, arrival ? FORMS.prolazak : FORMS.polazak)} ${MODE_NOUN[ctx.mode][1]}`);
    parts.push(
      partial
        ? h('p', { class: 'sv-today-lead', 'data-sv': 'today-lead' }, `${from}: `, observed, '. ', h('span', { class: 'sv-today-aside' }, 'Usporedba s voznim redom dolazi od sutra, prvog cijelog dana mjerenja.'))
        : h(
            'p',
            { class: 'sv-today-lead', 'data-sv': 'today-lead' },
            'Do sada ',
            observed,
            p.scheduled === null ? '; koliko ih je po voznom redu, zasad ne znamo.' : `, po voznom redu ${num(p.scheduled)}.`,
          ),
    );
  }

  const facts: Child[] = [];
  if (p.observed >= 1 && p.firstAtMs !== null) {
    if (p.observed === 1) facts.push(fact(arrival ? 'Prolazak' : 'Polazak', `u ${clock(p.firstAtMs)}`));
    else facts.push(fact('Prvi i zadnji', p.lastAtMs !== null ? `${clock(p.firstAtMs)} i ${clock(p.lastAtMs)}` : clock(p.firstAtMs)));
  }
  const between = `Razmak između zabilježenih ${MODE_NOUN[ctx.mode][2]}`;
  // Only witnessed passages count: one the feed never showed makes its gap look
  // longer than the service really was, so the longest gap says so.
  if (p.gaps) facts.push(fact(between, line2(`obično ${gapText(p.gaps.medianSec)}`), line2(`najdulji ${gapText(p.gaps.longestSec)}`), line2('nezabilježen prolazak produljuje razmak')));
  else if (p.observed === 1) facts.push(fact(between, `poznat nakon drugog ${arrival ? 'prolaska' : 'polaska'}`));
  const d = t.dwell;
  if (d) {
    const n = `${count(d.samples, FORMS.zaustavljanje)} svih linija`;
    if (d.samples === 0) facts.push(fact('Zadržavanje na stajalištu', 'danas još nije izmjereno'));
    else if (d.medianSec === null) facts.push(fact('Zadržavanje na stajalištu', `${n}, premalo za procjenu`));
    else facts.push(fact('Zadržavanje na stajalištu', line2(`obično ${durationText(d.medianSec.lowerSec, d.medianSec.upperSec)}`), h('span', { class: 'sv-today-of' }, n)));
  }
  if (facts.length > 0) parts.push(h('dl', { class: 'sv-today-facts' }, ...facts));

  if (t.crossings.length > 0) {
    parts.push(
      h(
        'div',
        { class: 'sv-today-crossings' },
        h('h4', null, 'Križanja s najduljim stajanjem'),
        h('ol', { 'data-sv': 'today-crossings' }, ...t.crossings.map((c) => h('li', null, h('span', { class: 'sv-today-crossing' }, crossingName(ctx.crossings, c)), h('span', { class: 'sv-today-crossing-meta' }, crossingMeta(c))))),
      ),
    );
  }
  if (t.truncated) parts.push(h('p', { class: 'sv-flag', 'data-sv': 'today-truncated' }, h('span', { class: 'badge', 'data-tone': 'stale' }, 'Nepotpuno'), ' ', sentence(reasonText('read-truncated'))));
  parts.push(reasonsList(t.reasons.filter((r) => !TODAY_SAID.has(r)), 'Stanje:'));
  if (p.observed >= 1) parts.push(h('p', { class: 'sv-today-note' }, TODAY_NOTE));
  if (!stale) parts.push(h('p', { class: 'sv-today-fresh', 'data-sv': 'today-fresh' }, `Podaci do ${clock(t.window.toMs)} · osvježava se svake minute`));
  fillWith(slot, ...parts);
}

/** The filters' summary on a phone: the current choice in one line, the period only where it applies. */
export function summaryText(names: ChoiceNames, choice: Choice, state: Pick<PageState, 'view' | 'days' | 'day' | 'band'>): string {
  const parts = [names.platform, names.route];
  if (names.headsign) parts.push(names.headsign);
  if (choice.proxy === 'terminal-departure') parts.push('polazak');
  if (state.view === 'razdoblje') {
    parts.push(DAYS_LABEL[state.days]);
    if (state.day !== 'all') parts.push(DAY_CLASS_LABEL[state.day].toLowerCase());
    if (state.band !== 'day') parts.push(BAND_NAME[state.band].toLowerCase());
  }
  return parts.join(' · ');
}

// ---- details ---------------------------------------------------------------------

function block(title: string, ...children: Child[]): HTMLElement {
  const id = uid('sv-blk');
  return h('section', { class: 'sv-block', 'aria-labelledby': id }, h('h3', { id }, title), ...children);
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

/** The vehicle tables a report may lack, in the order the details show them, as "Još nema podataka o …" names them. */
const VEHICLE_KINDS = [
  ['dwell', 'zadržavanju na usputnim stajalištima'],
  ['terminal', 'stajanju na okretištima'],
  ['crossings', 'čekanju na križanjima'],
] as const;

/** "o X", "o X ni o Y", "o X, o Y ni o Z". */
function missingLine(names: readonly string[]): HTMLElement {
  const said = names.map((n) => `o ${n}`);
  const list = said.length === 1 ? said[0] : `${said.slice(0, -1).join(', ')} ni ${said[said.length - 1]}`;
  return h('p', { class: 'sv-details-missing', 'data-sv': 'details-missing' }, `Za ovaj izbor još nema podataka ${list}.`);
}

/**
 * The report's tables, only those with rows. With no rows at all nothing is
 * drawn (the page then hides the section, map included); when only some kinds
 * have rows, one line names the missing ones instead of an empty table each.
 */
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

  if (groups.ordinary.length > 0) {
    sections.push(
      block(
        `Zadržavanje vozila na stajalištima linije ${names.route}`,
        h('p', { class: 'sv-block-lead' }, 'Koliko vozilo stoji na usputnom stajalištu. To nije čekanje putnika; mjeri se zasebno.'),
        epochLegend(list),
        table({
          caption: 'Zadržavanje na usputnim stajalištima, redom kako ih izvještaj navodi',
          note: durationNote(groups.ordinary),
          columns: durationColumns('Stajalište', groups.ordinary, list),
          rows: groups.ordinary.map((r) => [r.name, ...durationCells(r, groups.ordinary, list)]),
          rowAttrs: groups.ordinary.map((r) => durationAttrs(r, 'stop-dwell')),
        }),
      ),
    );
  }
  if (groups.terminal.length > 0) {
    sections.push(
      block(
        'Stajanje na okretištima',
        h('p', { class: 'sv-block-lead' }, 'Na početnom i završnom stajalištu vozilo čeka polazak po voznom redu. Ta stajanja nisu usporediva sa zadržavanjem na usputnim stajalištima i ne rangiraju se s njima.'),
        table({
          caption: 'Stajanje na okretištima',
          note: durationNote(groups.terminal),
          columns: durationColumns('Okretište', groups.terminal, list, ['Uloga']),
          rows: groups.terminal.map((r) => [r.name, r.terminalRole === null ? 'uloga nepoznata' : TERMINAL_LABEL[r.terminalRole], ...durationCells(r, groups.terminal, list)]),
          rowAttrs: groups.terminal.map((r) => durationAttrs(r, 'terminal')),
          className: 'sv-table-terminal',
        }),
      ),
    );
  }

  // The Worker's order and places: never re-ranked here. The map shows where the listed crossings are, so it comes with them.
  const crossings = groups.crossings;
  if (crossings.length > 0) {
    if (map) sections.push(mapBlock(map));
    sections.push(
      block(
        'Čekanje vozila na križanjima',
        h('p', { class: 'sv-block-lead' }, `Koliko vozilo čeka na križanju, po fizičkom križanju i prilazu. Križanja su poredana po donjoj granici objavljene vrijednosti, od najduljeg čekanja${crossingEpochs.length > 1 ? ', zasebno unutar svake metode mjerenja' : ''}. Dugi zastoji i križanja bez dovoljno podataka navedeni su na kraju, bez mjesta u poretku.`),
        epochLegend(crossingEpochs),
        table({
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
  }

  const drawn = sections.filter((s) => s !== null && s !== undefined && s !== false);
  if (drawn.length === 0) {
    root.replaceChildren();
    return;
  }
  const have = { dwell: groups.ordinary.length > 0, terminal: groups.terminal.length > 0, crossings: crossings.length > 0 };
  const missing = VEHICLE_KINDS.filter(([kind]) => !have[kind]).map(([, name]) => name);
  fillWith(root, missing.length > 0 ? missingLine(missing) : null, ...drawn);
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
