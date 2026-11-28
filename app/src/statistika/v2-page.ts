// The v2 /statistika/ page: one controller over the address, four reads and
// the drawing. Rules it keeps:
//   - The address owns the view and the filters (pushState on submit and on a
//     view switch, replaceState when the catalogue corrects it, popstate
//     reads it back).
//   - Each read has its own channel: a newer request aborts the older one, and
//     a sequence number guards success, error and finally alike, so a late
//     answer can never overwrite the newest view.
//   - "Sada" polls only while it is on screen and the tab is visible, redraws
//     countdowns between polls, and stops on pagehide. A forecast past its
//     validUntilMs is never drawn as current (v2-now.ts).
//   - "Danas do sada" (the period view's provisional block) is read beside the
//     report, refreshed every minute only while the period view is on screen
//     and the tab is visible, and redrawn in its own slot, so a refresh never
//     moves focus or the rest of the answer. Its first observation instant
//     also dates the period's status ("Mjerimo od", measured days); until it
//     is known the report's own collected start stands in.
//   - The filters come before the answer. On a phone they are a closed
//     <details> whose summary states the choice; on a wide screen the page
//     keeps them open as the sticky column beside the answer.
//   - One polite announcement per finished load or failure, never per tick.
import type { PublicArrivals, PublicUsageReport, TransitCatalogueEnvelope } from '../../../shared/statistika-v2';
import { STATISTIKA_V2 } from '../../../shared/statistika-v2';
import { TRANSIT_TODAY_VERSION, type PublicTransitToday } from '../../../shared/statistika-v2-today';
import type { PublicStats } from '../../../shared/statistika';
import {
  ARRIVALS_TTL_MS,
  CATALOGUE_PATH,
  HISTORY_TTL_MS,
  LoadError,
  TODAY_TTL_MS,
  arrivalsUrl,
  createLoader,
  isArrivals,
  isCatalogue,
  isReport,
  isSuperseded,
  isToday,
  isUsage,
  isUsageV2,
  reportUrl,
  todayUrl,
  usageUrl,
  usageV2Url,
  type Loader,
} from './v2-api';
import { formRefs, onFormChange, readForm, syncForm, type FormRefs } from './v2-form';
import { reasonText } from './v2-format';
import { ARRIVALS_POLL_MS, ARRIVALS_TICK_MS } from './v2-now';
import {
  renderEmptyCatalogue,
  renderFailure,
  renderLoading,
  renderNow,
  renderNowCompact,
  renderPeriodAnswer,
  renderPeriodDetails,
  renderToday,
  renderTodaySlot,
  renderUsage,
  selectionText,
  summaryText,
  viewHref,
  type NowContext,
  type PeriodContext,
  type PeriodOutcome,
  type TodayContext,
} from './v2-render';
import { TODAY_POLL_MS } from './v2-today';
import { mapInput } from './v2-report';
import type { MapInput } from './v2-map';
import { choiceNames, parseState, resolveSelection, stateSearch, type Choice, type PageState, type View } from './v2-state';

export interface PageDeps {
  fetch?: typeof fetch;
  now?: () => number;
  root?: Document;
  win?: Window;
}

export interface PageController {
  /** Settles when the reads the current view needs have finished (tests). */
  idle(): Promise<void>;
  stop(): void;
  state(): PageState;
}

type ArrivalsMode = 'off' | 'full' | 'compact';

const asLoadError = (e: unknown): LoadError => (e instanceof LoadError ? e : new LoadError('data', null, { cause: e }));

export function startStatistikaPage(deps: PageDeps = {}): PageController {
  const doc = deps.root ?? document;
  const win = deps.win ?? window;
  const now = deps.now ?? Date.now;
  const loader: Loader = createLoader(deps.fetch, now);

  const slot = (name: string): HTMLElement | null => doc.querySelector<HTMLElement>(`[data-sv="${name}"]`);
  const answer = slot('answer')!;
  const details = slot('details');
  const detailsSection = details?.closest('section') ?? null;
  /** The details section shows only while it has something to show. */
  function drawDetails(fill: ((root: HTMLElement) => void) | null): void {
    if (!details) return;
    if (fill) fill(details);
    else details.replaceChildren();
    if (detailsSection) detailsSection.hidden = details.childElementCount === 0;
  }
  const selection = slot('selection');
  const adjustedNote = slot('adjusted');
  const announcer = slot('announce');
  const usage = slot('usage');
  const summary = slot('summary');
  const summaryLabel = slot('summary-label');
  const filters = doc.querySelector<HTMLDetailsElement>('details[data-sv="filters"]');
  const refs: FormRefs | null = formRefs(doc);
  /** The wide layout: the filters are the sticky column beside the answer, always open. */
  const wide = typeof win.matchMedia === 'function' ? win.matchMedia('(min-width: 64rem)') : null;
  const isWide = (): boolean => wide?.matches ?? true;

  let state = parseState(win.location.search);
  let catalogue: TransitCatalogueEnvelope | null = null;
  let catalogueError: LoadError | null = null;
  let choice: Choice | null = null;

  // One channel per read: its abort controller and its sequence number.
  const channels = {
    catalogue: { seq: 0, ctl: null as AbortController | null },
    report: { seq: 0, ctl: null as AbortController | null },
    today: { seq: 0, ctl: null as AbortController | null },
    arrivals: { seq: 0, ctl: null as AbortController | null },
    usage: { seq: 0, ctl: null as AbortController | null },
  };
  function open(name: keyof typeof channels): { seq: number; signal: AbortSignal } {
    const ch = channels[name];
    ch.ctl?.abort();
    ch.ctl = new AbortController();
    ch.seq += 1;
    return { seq: ch.seq, signal: ch.ctl.signal };
  }
  const current = (name: keyof typeof channels, seq: number): boolean => channels[name].seq === seq;

  const pending = new Set<Promise<unknown>>();
  function track<T>(p: Promise<T>): Promise<T> {
    pending.add(p);
    void p.finally(() => pending.delete(p));
    return p;
  }

  let reportUrlShown: string | null = null;
  let reportAt = 0;
  /** The period answer on screen (its report and choice), for a redraw when the observation start becomes known. */
  let period: Omit<PeriodContext, 'observedSinceMs' | 'today'> | null = null;
  /** The observation start the drawn period used (undefined: the report's own collected start). */
  let periodSince: number | null | undefined;
  /** The repaired measurement's first observation, from the newest today answer of any selection (it is fleet-wide). */
  let knownSince: number | null | undefined;

  let todayOn = false;
  let today: { data: PublicTransitToday; url: string; fetchedAt: number } | null = null;
  let todayError: LoadError | null = null;
  let todayLoading = false;
  let todayTimer: ReturnType<typeof setTimeout> | null = null;

  let arrivalsMode: ArrivalsMode = 'off';
  let arrivals: { data: PublicArrivals; url: string; fetchedAt: number } | null = null;
  let arrivalsError: LoadError | null = null;
  let arrivalsLoading = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  let usageData: PublicStats | null = null;
  let usageError: LoadError | null = null;
  let engagementData: PublicUsageReport | null = null;
  let engagementError: LoadError | null = null;
  let usageStarted = false;

  // ---- focus after a submit ----------------------------------------------------------
  let focusAnswer = false;
  /** Moves focus to the answer's heading after the render that follows a submit (a render replaces the heading). */
  function settleFocus(): void {
    if (!focusAnswer) return;
    focusAnswer = false;
    doc.getElementById('sv-answer-h')?.focus();
  }

  // ---- announcements ----------------------------------------------------------------
  let lastAnnouncement = '';
  function announce(text: string): void {
    if (!announcer || text === lastAnnouncement) return;
    lastAnnouncement = text;
    announcer.textContent = text;
  }

  // ---- the address ------------------------------------------------------------------
  function writeAddress(mode: 'push' | 'replace'): void {
    const search = stateSearch(state, win.location.search);
    const url = `${win.location.pathname}${search}${win.location.hash}`;
    if (search === win.location.search) return;
    if (mode === 'push') win.history.pushState(null, '', url);
    else win.history.replaceState(null, '', url);
  }

  function syncViewLinks(): void {
    const search = stateSearch(state, win.location.search);
    for (const a of doc.querySelectorAll<HTMLAnchorElement>('[data-sv="views"] a[data-view]')) {
      const view = a.dataset.view as View;
      a.href = viewHref(search, view);
      if (view === state.view) a.setAttribute('aria-current', 'true');
      else a.removeAttribute('aria-current');
    }
    doc.documentElement.dataset.svView = state.view;
    for (const link of doc.querySelectorAll<HTMLAnchorElement>('a[data-sv-json]')) {
      const kind = link.dataset.svJson;
      if (kind === 'report' && choice) link.href = reportUrl(state, choice);
      if (kind === 'arrivals' && choice) link.href = arrivalsUrl(choice);
    }
  }

  function resolve(): boolean {
    if (!catalogue) return false;
    const r = resolveSelection(state, catalogue);
    choice = r.choice;
    state = {
      ...state,
      crossing: r.crossing,
      platform: r.choice?.platform ?? null,
      route: r.choice?.route ?? null,
      direction: r.choice?.direction ?? null,
      proxy: r.choice?.proxy ?? null,
    };
    if (adjustedNote) {
      adjustedNote.hidden = !r.adjusted;
      adjustedNote.textContent = r.adjusted ? 'Adresa je tražila izbor kojeg nema u popisu stajališta; prikazan je najbliži dostupan.' : '';
    }
    return r.adjusted;
  }

  function drawSelection(): void {
    if (summary) {
      const known = catalogue !== null && choice !== null;
      summary.textContent = catalogue && choice ? summaryText(choiceNames(catalogue, choice), choice, state) : !catalogue ? (catalogueError ? 'Popis stajališta nije dostupan' : 'Učitavam popis stajališta…') : 'Nema stajališta za prikaz';
      if (summaryLabel) summaryLabel.hidden = !known;
    }
    if (!selection) return;
    if (!catalogue) {
      selection.textContent = catalogueError ? 'Popis stajališta nije dostupan.' : 'Učitavam popis stajališta…';
      return;
    }
    selection.textContent = choice ? selectionText(choiceNames(catalogue, choice), choice.proxy) : 'Popis zasad nema stajališta za ovu vrstu prijevoza.';
  }

  // ---- the filters ------------------------------------------------------------------
  /** Wide: always open. Narrow: closed unless the reader is inside them. */
  function fitFilters(): void {
    if (!filters) return;
    if (isWide()) filters.open = true;
    else if (!filters.contains(doc.activeElement)) filters.open = false;
  }

  // ---- catalogue ----------------------------------------------------------------------
  async function loadCatalogue(): Promise<void> {
    const { seq, signal } = open('catalogue');
    catalogueError = null;
    renderLoading(answer, state.view === 'sada' ? 'Sljedeći dolasci' : 'Prosječno čekanje u izmjerenom razdoblju');
    drawSelection();
    try {
      const data = await loader.read(CATALOGUE_PATH, { ttlMs: HISTORY_TTL_MS, version: STATISTIKA_V2, signal, validate: isCatalogue });
      if (!current('catalogue', seq)) return;
      catalogue = data;
      // The address now names the resolved choice, so a copied link shows exactly this view.
      resolve();
      writeAddress('replace');
      if (refs) syncForm(refs, catalogue, state, choice);
      void track(show());
    } catch (e) {
      if (!current('catalogue', seq) || isSuperseded(e)) return;
      catalogueError = asLoadError(e);
      drawSelection();
      renderFailure(answer, 'Popis stajališta nije dostupan', catalogueError, 'retry-catalogue');
      announce('Popis stajališta trenutačno nije dostupan.');
    }
  }

  // ---- the period report --------------------------------------------------------------
  async function loadReport(): Promise<void> {
    if (!catalogue || !choice) return;
    const url = reportUrl(state, choice);
    const { seq, signal } = open('report');
    const names = choiceNames(catalogue, choice);
    const mine = choice;
    if (loader.cachedAt(url, HISTORY_TTL_MS) === null) {
      period = null;
      renderLoading(answer, 'Prosječno čekanje u izmjerenom razdoblju');
      drawDetails(null);
    }
    try {
      const data = await loader.read(url, { ttlMs: HISTORY_TTL_MS, version: STATISTIKA_V2, signal, validate: isReport });
      if (!current('report', seq)) return;
      reportUrlShown = url;
      reportAt = loader.cachedAt(url, HISTORY_TTL_MS) ?? now();
      const ctx = { report: data, choice: mine, names, mode: state.mode };
      period = ctx;
      const outcome = drawPeriod();
      // The map is a picture of positions; in lightweight mode it is not drawn at all.
      const map = doc.documentElement.dataset.lagano === '1' ? null : mapInput(data, catalogue, mine);
      drawDetails((root) => renderPeriodDetails(root, ctx, state.crossing, map));
      if (map) watchMap(map);
      announce(outcome.announcement);
      setArrivals(outcome.publishable ? 'off' : 'compact');
      settleFocus();
    } catch (e) {
      if (!current('report', seq) || isSuperseded(e)) return;
      reportUrlShown = null;
      period = null;
      // Today's block does not depend on the report: it stays, above the timetable fallback.
      const extra = doc.createDocumentFragment();
      extra.append(renderTodaySlot(todayContext()), h2Fallback());
      renderFailure(answer, 'Prosječno čekanje u izmjerenom razdoblju', asLoadError(e), 'retry-report', extra);
      drawDetails(null);
      announce('Izvještaj trenutačno nije dostupan.');
      setArrivals('compact');
      settleFocus();
    }
  }

  /** Draws the period answer from the report on screen, today's block and the observation start included. */
  function drawPeriod(): PeriodOutcome {
    periodSince = knownSince;
    return renderPeriodAnswer(answer, { ...period!, observedSinceMs: knownSince, today: todayContext() });
  }

  /** The observation start changed under a drawn period: redraw it, keeping focus where the reader had it. */
  function redrawPeriod(): void {
    if (!period) return;
    const focused = doc.activeElement instanceof HTMLElement && answer.contains(doc.activeElement) ? doc.activeElement : null;
    const outcome = drawPeriod();
    if (!outcome.publishable) drawArrivals();
    if (focused && !answer.contains(focused)) {
      const again = focused.id ? doc.getElementById(focused.id) : null;
      (again ?? doc.getElementById('sv-answer-h'))?.focus();
    }
  }

  // ---- Danas do sada ----------------------------------------------------------------------
  function todayContext(): TodayContext | null {
    if (!catalogue || !choice) return null;
    const url = todayUrl(choice, state.mode);
    const mine = today && today.url === url ? today : null;
    return {
      today: mine?.data ?? null,
      error: todayError,
      loading: todayLoading,
      now: now(),
      mode: state.mode,
      choice,
      names: choiceNames(catalogue, choice),
      crossings: catalogue.crossings,
    };
  }

  function drawToday(): void {
    const target = answer.querySelector<HTMLElement>('[data-sv="today"]');
    if (target) renderToday(target, todayContext());
  }

  function clearTodayTimer(): void {
    if (todayTimer !== null) clearTimeout(todayTimer);
    todayTimer = null;
  }

  function stopToday(): void {
    clearTodayTimer();
    channels.today.ctl?.abort();
    channels.today.seq += 1;
    todayLoading = false;
  }

  function setToday(on: boolean): void {
    todayOn = on;
    clearTodayTimer();
    if (!on || stopped) {
      stopToday();
      return;
    }
    if (!visible()) return;
    void track(pollToday());
  }

  async function pollToday(): Promise<void> {
    clearTodayTimer();
    if (!todayOn || !choice || stopped || !visible()) return;
    const url = todayUrl(choice, state.mode);
    if (today && today.url !== url) {
      today = null;
      todayError = null;
    }
    const { seq, signal } = open('today');
    todayLoading = true;
    try {
      const data = await loader.read(url, { ttlMs: TODAY_TTL_MS, version: TRANSIT_TODAY_VERSION, signal, validate: isToday });
      if (!current('today', seq)) return;
      today = { data, url, fetchedAt: loader.cachedAt(url, TODAY_TTL_MS) ?? now() };
      todayError = null;
      knownSince = data.observedSinceMs;
      if (period && state.view === 'razdoblje' && periodSince !== knownSince) redrawPeriod();
      else drawToday();
    } catch (e) {
      if (!current('today', seq) || isSuperseded(e)) return;
      todayError = asLoadError(e);
      drawToday();
    } finally {
      if (current('today', seq)) {
        todayLoading = false;
        if (todayOn && !stopped && visible()) todayTimer = setTimeout(() => void track(pollToday()), TODAY_POLL_MS);
      }
    }
  }

  /** The timetable fallback slot under a failed report. */
  function h2Fallback(): HTMLElement {
    const div = doc.createElement('div');
    div.className = 'sv-now-compact';
    div.dataset.sv = 'now-compact';
    return div;
  }

  /** Loads the map code and the network only when the map's slot comes near the viewport. */
  function watchMap(map: MapInput): void {
    const target = details?.querySelector<HTMLElement>('[data-sv="map"]');
    if (!target) return;
    const begin = (): void => {
      void track(import('./v2-map').then((m) => m.mountMap(target, map, deps.fetch)).catch(() => target.remove()));
    };
    if (typeof IntersectionObserver !== 'function') return begin();
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      begin();
    }, { rootMargin: '400px 0px' });
    io.observe(target.closest('section.sv-details') ?? target);
  }

  // ---- Sada ------------------------------------------------------------------------------
  function nowContext(): NowContext | null {
    if (!catalogue || !choice) return null;
    const url = arrivalsUrl(choice);
    const mine = arrivals && arrivals.url === url ? arrivals : null;
    return {
      arrivals: mine?.data ?? null,
      fetchedAt: mine?.fetchedAt ?? null,
      error: arrivalsError,
      loading: arrivalsLoading,
      now: now(),
      names: choiceNames(catalogue, choice),
      choice,
      search: stateSearch(state, win.location.search),
    };
  }

  function drawArrivals(): void {
    const ctx = nowContext();
    if (!ctx) return;
    if (arrivalsMode === 'full') renderNow(answer, ctx);
    else if (arrivalsMode === 'compact') {
      const target = answer.querySelector<HTMLElement>('[data-sv="now-compact"]');
      if (target) renderNowCompact(target, ctx);
    }
  }

  function clearTimers(): void {
    if (pollTimer !== null) clearTimeout(pollTimer);
    if (tickTimer !== null) clearInterval(tickTimer);
    pollTimer = null;
    tickTimer = null;
  }

  /** Read through a call, so a check after an await sees the mode as it is now. */
  function arrivalsOn(): boolean {
    return arrivalsMode !== 'off';
  }

  function visible(): boolean {
    return doc.visibilityState !== 'hidden';
  }

  function setArrivals(mode: ArrivalsMode): void {
    arrivalsMode = mode;
    clearTimers();
    if (mode === 'off' || stopped) {
      channels.arrivals.ctl?.abort();
      return;
    }
    drawArrivals();
    if (!visible()) return;
    tickTimer = setInterval(drawArrivals, ARRIVALS_TICK_MS);
    void track(pollArrivals());
  }

  async function pollArrivals(): Promise<void> {
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = null;
    if (arrivalsMode === 'off' || !choice || stopped || !visible()) return;
    const url = arrivalsUrl(choice);
    if (arrivals && arrivals.url !== url) {
      arrivals = null;
      arrivalsError = null;
    }
    const { seq, signal } = open('arrivals');
    arrivalsLoading = true;
    try {
      const data = await loader.read(url, { ttlMs: ARRIVALS_TTL_MS, version: STATISTIKA_V2, signal, validate: isArrivals });
      if (!current('arrivals', seq)) return;
      const first = arrivals === null;
      const recovered = arrivalsError !== null;
      arrivals = { data, url, fetchedAt: loader.cachedAt(url, ARRIVALS_TTL_MS) ?? now() };
      arrivalsError = null;
      drawArrivals();
      if (arrivalsMode === 'full') settleFocus();
      if (arrivalsMode === 'full' && (first || recovered)) {
        announce(data.status === 'unavailable' ? 'Polasci trenutačno nisu dostupni.' : data.rows.length === 0 ? 'Nema najavljenih polazaka.' : `Učitani sljedeći polasci, ${data.rows.length}.`);
      }
    } catch (e) {
      if (!current('arrivals', seq) || isSuperseded(e)) return;
      const wasOk = arrivalsError === null;
      arrivalsError = asLoadError(e);
      drawArrivals();
      if (arrivalsMode === 'full') settleFocus();
      if (arrivalsMode === 'full' && wasOk) announce('Polasci se trenutačno ne mogu osvježiti.');
    } finally {
      if (current('arrivals', seq)) {
        arrivalsLoading = false;
        if (arrivalsOn() && !stopped && visible()) pollTimer = setTimeout(() => void track(pollArrivals()), ARRIVALS_POLL_MS);
      }
    }
  }

  // ---- the view ------------------------------------------------------------------------
  async function show(): Promise<void> {
    syncViewLinks();
    drawSelection();
    if (!catalogue) return;
    if (!choice) {
      setArrivals('off');
      setToday(false);
      const reasons = catalogue.reasons.map(reasonText);
      renderEmptyCatalogue(answer, catalogue.status, reasons);
      announce('Popis stajališta zasad nema stajališta za prikaz.');
      drawDetails(null);
      return;
    }
    if (state.view === 'sada') {
      channels.report.ctl?.abort();
      channels.report.seq += 1;
      period = null;
      setToday(false);
      drawDetails(null);
      setArrivals('full');
    } else {
      setArrivals('off');
      // Today's view is read beside the report, not after it.
      setToday(true);
      await track(loadReport());
    }
  }

  function go(next: PageState, history: 'push' | 'replace' | 'none'): void {
    state = next;
    if (catalogue) resolve();
    if (history !== 'none') writeAddress(history);
    if (refs) syncForm(refs, catalogue, state, choice);
    void track(show());
  }

  // ---- usage disclosure (lazy) ------------------------------------------------------------
  // Two reads side by side: v1 for sessions on screens and Sigurnost requests,
  // v2 for page openings per cohort. Either may fail without hiding the other.
  async function loadUsage(): Promise<void> {
    if (!usage) return;
    const { seq, signal } = open('usage');
    const draw = (loading: boolean): void => renderUsage(usage, { stats: usageData, statsError: usageError, engagement: engagementData, engagementError, loading });
    draw(true);
    const [sessions, openings] = await Promise.allSettled([
      loader.read(usageUrl(), { ttlMs: HISTORY_TTL_MS, version: 1, signal, validate: isUsage }),
      loader.read(usageV2Url(), { ttlMs: HISTORY_TTL_MS, version: STATISTIKA_V2, signal, validate: isUsageV2 }),
    ]);
    if (!current('usage', seq)) return;
    if (sessions.status === 'fulfilled') {
      usageData = sessions.value;
      usageError = null;
    } else if (!isSuperseded(sessions.reason)) usageError = asLoadError(sessions.reason);
    if (openings.status === 'fulfilled') {
      engagementData = openings.value;
      engagementError = null;
    } else if (!isSuperseded(openings.reason)) engagementError = asLoadError(openings.reason);
    draw(false);
  }

  function watchUsage(): void {
    if (!usage || usageStarted) return;
    const begin = (): void => {
      if (usageStarted) return;
      usageStarted = true;
      void track(loadUsage());
    };
    if (typeof IntersectionObserver === 'function') {
      const io = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          begin();
        }
      }, { rootMargin: '600px 0px' });
      io.observe(usage);
    } else begin();
  }

  // ---- events ---------------------------------------------------------------------------
  const listeners: [EventTarget, string, EventListener][] = [];
  function on(target: EventTarget, type: string, fn: EventListener): void {
    target.addEventListener(type, fn);
    listeners.push([target, type, fn]);
  }

  if (refs) {
    on(refs.form, 'change', (e) => {
      if (catalogue) onFormChange(refs, catalogue, e.target);
    });
    on(refs.form, 'submit', (e) => {
      e.preventDefault();
      const next = readForm(refs);
      // The filters sit above the answer. On a phone they fold back into their summary (focus waits there, never on
      // a hidden control); on every screen the reader is taken to the answer once it is drawn.
      if (filters && !isWide()) {
        filters.querySelector<HTMLElement>('summary')?.focus();
        filters.open = false;
      }
      focusAnswer = true;
      go({ ...next, view: state.view }, 'push');
    });
  }

  on(doc, 'click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const view = target?.closest<HTMLAnchorElement>('a[data-view]');
    if (view && !(e as MouseEvent).metaKey && !(e as MouseEvent).ctrlKey && !(e as MouseEvent).shiftKey && (e as MouseEvent).button === 0) {
      e.preventDefault();
      const next = view.dataset.view === 'sada' ? 'sada' : 'razdoblje';
      if (next !== state.view) go({ ...state, view: next }, 'push');
      return;
    }
    const change = target?.closest<HTMLAnchorElement>('a.sv-change');
    if (change && refs && !(e as MouseEvent).metaKey && !(e as MouseEvent).ctrlKey && !(e as MouseEvent).shiftKey) {
      // Open the filters where they are and put the reader on their first control.
      e.preventDefault();
      if (filters) filters.open = true;
      refs.platform.focus();
      return;
    }
    const action = target?.closest<HTMLElement>('[data-sv-action]')?.dataset.svAction;
    if (!action) return;
    if (action === 'retry-catalogue') {
      loader.forget(CATALOGUE_PATH);
      void track(loadCatalogue());
    } else if (action === 'retry-report' && choice) {
      loader.forget(reportUrl(state, choice));
      void track(show());
    } else if (action === 'retry-today' && choice) {
      loader.forget(todayUrl(choice, state.mode));
      todayError = null;
      if (todayOn) void track(pollToday());
    } else if (action === 'retry-arrivals' && choice) {
      loader.forget(arrivalsUrl(choice));
      arrivalsError = null;
      void track(pollArrivals());
    } else if (action === 'retry-usage') {
      loader.forget(usageUrl());
      loader.forget(usageV2Url());
      void track(loadUsage());
    }
  });

  on(win, 'popstate', () => go(parseState(win.location.search), 'none'));

  on(doc, 'visibilitychange', () => {
    if (!visible()) {
      clearTimers();
      channels.arrivals.ctl?.abort();
      channels.arrivals.seq += 1;
      arrivalsLoading = false;
      stopToday();
      return;
    }
    // Back in view: redraw at once (expired forecasts drop their countdowns, an aged today block says so), then refresh what aged.
    if (arrivalsMode !== 'off') setArrivals(arrivalsMode);
    if (todayOn) {
      drawToday();
      setToday(true);
    }
    if (state.view === 'razdoblje' && catalogue && choice && reportUrlShown === reportUrl(state, choice) && now() - reportAt >= HISTORY_TTL_MS) {
      void track(loadReport());
    }
  });

  on(win, 'pagehide', () => {
    clearTimers();
    clearTodayTimer();
    todayLoading = false;
    for (const ch of Object.values(channels)) {
      ch.ctl?.abort();
      ch.seq += 1;
    }
    arrivalsLoading = false;
  });
  on(win, 'pageshow', (e) => {
    if (!(e as PageTransitionEvent).persisted) return;
    if (!catalogue) void track(loadCatalogue());
    else void track(show());
  });

  if (wide) on(wide, 'change', fitFilters);

  // ---- start -------------------------------------------------------------------------------
  fitFilters();
  if (refs) syncForm(refs, null, state, null);
  syncViewLinks();
  void track(loadCatalogue());
  watchUsage();

  return {
    async idle(): Promise<void> {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
    stop(): void {
      stopped = true;
      clearTimers();
      clearTodayTimer();
      for (const ch of Object.values(channels)) ch.ctl?.abort();
      for (const [t, type, fn] of listeners) t.removeEventListener(type, fn);
    },
    state: () => state,
  };
}
