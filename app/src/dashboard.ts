// The app at / (rework 2026-12: what /d/ was, without codes or sessions): one
// stable shell (the status line, banners, the tab bar) around one active
// workspace. Real feeds through the core stores from the first moment, keyed
// reconciliation of the workspace so a poll never disturbs focus, typed text,
// scroll or a live map. Every browser global is injected, so the behaviour is
// unit-tested under happy-dom.
import type { Attribution, FeedItem, ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { LAYERS, type LayerId } from '../../shared/layers';
import { fetchData as fetchDataImpl } from './api';
import { parseSelection, publicItemKey, type PublicSelection, type ScreenContext, type ScreenStop } from './core/contracts';
import { createFeedStore, type FeedStoreDeps } from './core/feed-store';
import { FLAGS } from './core/flags';
import { loadLastRun, type LastRunSnapshot } from './core/lastrun';
import { createLineFocusStore } from './core/line-focus-store';
import { createBikeLanesStore } from './core/bike-lanes-store';
import { createMapModeStore, type MapModeStore } from './core/map-mode-store';
import { createSavedStore, SAVED_MAX, type SavedKind, type SavedRef } from './core/saved-store';
import { loadStops } from './core/screens';
import { createViewStore, readViewFragment, writeViewFragment } from './core/view-store';
import { reduceNavigation, type NavigationAction, type NavigationFrame, type NavigationState } from './core/navigation';
import { createNavigationHistory, type NavigationHistory, type NavigationHistoryPort } from './core/navigation-history';
import { mountedTransportWorkspace, type TransportPresentation } from './transport/workspace';
import { closeTopmostDialog, hasOpenDialog } from './ui/dialog';
import { createBoardCache, type BoardCache } from './city/boards';
import { askNow, loadSadaFeed, nowInput, sadaFeed } from './city/feed';
import type { NowSelection } from './city/now';
import { nowDeparturesBlock } from './city/next-departures';
import { usableOrigin } from './city/location';
import { resolveOriginPlace } from './city/place';
import { createLocationStore, type LocationStoreDeps } from './core/location-store';
import { createLocationSheet } from './experience/location-sheet';
import { bannersMarkup, pwaMarkup, statusLineMarkup, tabbarMarkup, type ShellState, type Surface } from './experience/chrome';
import type { PwaView } from './core/sw-client';
import { directoryModules, nextLocale, nextTheme, renderDirectory } from './experience/directory';
import { storeLocale } from './i18n/create-default-i18n';
import type { I18n, LocaleCode } from './i18n/i18n';
import { LAYER_MODULES, renderLayer, SHELL_MODULES } from './layers';
import type { ExportKind, LayerContext } from './layers/types';
import { withNetwork, withTimers, type MapFactory } from './map/city-map';
import { createMapSlots } from './map/map-slots';
import { continuePoll, nextPollDelay, RESYNC_GAP_MS } from './motion/loop';
import { isPageHidden, watchPageReturn } from './core/page-return';
import { weatherObservationAt, weatherObservationState, WEATHER_OBSERVATION_MAX_AGE_MS } from '../../shared/city/weather-freshness';
import { loadNetwork, type Network } from '../../shared/motion/network-client';
import { frameLinesOf, type FrameLine } from '../../shared/city/frame';
import { createElementFromHTML, escapeAttribute } from './ui/dom/escape';
import { reconcile, reconcileChildren } from './ui/dom/reconcile';
import type { ThemeController } from './ui/theme';
import { weatherStatus } from './experience/weather-status';
import { createCityStore, type CityStore } from './core/city-store';
import { dynamicPlaces } from './city/discovery';
import { ct } from './city/strings';

/** How many times a page asks for the stop catalogue before it leaves it down (one per draw after a failure). */
const STOPS_ATTEMPTS = 3;

/** The layer last opened, mirrored for the tab so a reload reopens it (R-60). */
export const LAYER_STORAGE_KEY = 'vidikovac.layer';

/** Layers whose renderers declare interactions as data-action and are safe to reconcile in place. */
const RECONCILED_LAYERS: ReadonlySet<string> = new Set<string>(['grad-sada', 'zrak-i-nebo', 'uprava-i-pravo', 'kultura']);

function safeSessionStorage(): Pick<Storage, 'getItem' | 'setItem'> | undefined {
  try { return globalThis.sessionStorage; } catch { return undefined; }
}

function safeLocalStorage(): Pick<Storage, 'getItem' | 'setItem'> | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}

function readStoredLayer(storage: Pick<Storage, 'getItem'> | undefined): LayerId | null {
  try {
    const stored = storage?.getItem(LAYER_STORAGE_KEY);
    return stored && (LAYERS as readonly string[]).includes(stored) ? (stored as LayerId) : null;
  } catch { return null; }
}

/** The stores call a new listener at once with the current value; the shell has painted by then, so only later changes repaint. */
function onChange<T>(subscribe: (listener: (value: T) => void) => () => void, listener: () => void): () => void {
  let primed = false;
  return subscribe(() => {
    if (primed) listener();
    else primed = true;
  });
}

export interface MediaLike { matches: boolean; addEventListener?(type: 'change', listener: () => void): void; removeEventListener?(type: 'change', listener: () => void): void }

export interface DashboardDeps {
  createBoards?: () => BoardCache;
  cityStore?: CityStore;
  geolocation?: LocationStoreDeps['geolocation'];
  permissions?: LocationStoreDeps['permissions'];
  i18n: I18n;
  now?: () => number;
  /** One feed module from the public data API; omitted uses api.ts fetchData (no token, no session). */
  fetchData?: FeedStoreDeps['fetchData'];
  /** Legacy hint for the surface when no matchMedia is available. */
  wide?: boolean;
  reducedMotion?: boolean;
  /** Decided once at the entry and passed down, exactly like `reducedMotion`. */
  lightweight?: boolean;
  /** Read by nothing since the phone's schematic host went with the lightweight face (WP5 A3); entries/dashboard.ts still passes it. */
  onRepaint?: (listener: () => void) => () => void;
  mapFactory?: MapFactory;
  /** Shared with the entry's idle-prefetch guard; omitted creates the device store here. */
  mapMode?: MapModeStore;
  loadNetwork?: () => Promise<Network | null>;
  /** The place's stop's last-departure table (T3.1); omitted uses the static file under /data/lastrun. */
  loadLastRun?: (stopId: string) => Promise<LastRunSnapshot | null>;
  onCopy?: (text: string, attribution: Attribution) => void;
  onShare?: (url: string, title: string) => void;
  onExport?: (kind: ExportKind, module: ModuleId) => void;
  onItemExport?: (kind: 'ics' | 'geojson' | 'print', item: FeedItem, snapshot: ModuleSnapshot) => void;
  onItemCopy?: (item: FeedItem, snapshot: ModuleSnapshot) => void;
  onItemShare?: (item: FeedItem, snapshot: ModuleSnapshot) => void;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  /** Runs a draw asked for by data landing on its own; the next animation frame by default (tests pass a microtask). */
  scheduleFrame?: (fn: () => void) => void;
  theme?: ThemeController;
  /** Layer memory; null disables it, omitted uses sessionStorage. */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Device preferences (saved, alerts and map renderer); null disables persistence, omitted uses localStorage. */
  localStorage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Show localized save-limit feedback; standalone mounts use the shell’s polite status. */
  onSaveLimit?: (message: string) => void;
  location?: Pick<Location, 'pathname' | 'search' | 'hash'>;
  history?: Pick<History, 'pushState' | 'replaceState'> & Partial<Pick<History, 'go' | 'state' | 'scrollRestoration'>>;
  navigationPort?: NavigationHistoryPort;
  matchMedia?: (query: string) => MediaLike;
  onLocaleChange?: (locale: LocaleCode) => void;
  /** The installable app's state (core/sw-client.ts): the status line's offline mark and update icon; omitted, the
   *  reserved area stays empty. */
  pwa?: PwaSource;
}

/** What the shell needs of the service-worker client: its view, its changes, and the update press. */
export interface PwaSource {
  snapshot(): PwaView;
  subscribe(cb: (view: PwaView) => void): () => void;
  applyUpdate(): void;
}

export interface DashboardHandle {
  element: HTMLElement;
  selectLayer(layer: LayerId): void;
  /** The layer on screen, for metrics such as `<layer>/<kind>` export dimensions. */
  activeLayer(): LayerId;
  /** Re-reads the fragment after a Back or Forward navigation. */
  restore(hash: string): void;
  destroy(): void;
}
export function mountDashboard(root: HTMLElement, deps: DashboardDeps): DashboardHandle {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const cityStore = deps.cityStore ?? createCityStore(undefined, { lifecycle: 'external' });
  const workspaceDisposals=new Set<()=>void>();
  const { i18n } = deps;
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms));
  const clearTimer = deps.clearInterval ?? ((h) => globalThis.clearInterval(h as never));
  const scheduleFrame = deps.scheduleFrame ?? ((fn) => {
    if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(() => fn());
    else globalThis.setTimeout(fn, 0);
  });
  const lightweight = Boolean(deps.lightweight);
  const storage = deps.storage === undefined ? safeSessionStorage() : deps.storage ?? undefined;
  const local = deps.localStorage === undefined ? safeLocalStorage() : deps.localStorage ?? undefined;

  // --- state ---------------------------------------------------------------
  const initialLayer = readStoredLayer(storage) ?? LAYERS[0]!;
  const view = createViewStore({
    initialLayer,
    storage,
    hash: deps.location?.hash ?? '',
  });
  const store = createFeedStore({
    fetchData: deps.fetchData ?? ((module, options) => fetchDataImpl(module, undefined, options)),
    now,
  });
  // The reader's device stores: saved records and the live transit renderer.
  const saved = createSavedStore({ storage: local });
  const mapMode = deps.mapMode ?? createMapModeStore({ storage: local });
  const lineFocus = createLineFocusStore({ storage: local });
  const bikeLanes = createBikeLanesStore({ storage: local });
  const boardCache = deps.createBoards?.() ?? createBoardCache({ now });
  const boards: BoardCache = {
    get: (operator, stopId) => boardCache.get(operator, stopId),
    ensure: (...args) => { if (canRequest()) boardCache.ensure(...args); },
    destroy: () => boardCache.destroy(),
  };
  const startupSavedRefs = saved.list().map(ref => ({ ...ref }));
  const locationStore = createLocationStore({ storage: local, geolocation: deps.geolocation, permissions: deps.permissions, now, initiallyVisible: !isPageHidden(doc) });
  locationStore.migrateSavedStop(undefined, startupSavedRefs);
  /** The stop catalogue, fetched once per page: the place and its departures stop are resolved from it (B.10, WP4). */
  let stops: readonly ScreenStop[] | null = null;
  let stopsRequested = false;
  /** How many times the catalogue has been asked for, and whether the last answer failed (the departures block then says so). */
  let stopsAttempts = 0;
  let stopsDown = false;
  /** The place's stop's last scheduled departures (T3.1, FEED_LASTRUN): fetched once per stop, null until it answers. */
  let lastRun: LastRunSnapshot | null = null;
  let lastRunStop: string | null = null;
  let networkPromise: Promise<Network | null> | null = null;
  /** The network's tram lines in call order (shared/city/frame.ts frameLinesOf), once the artefact has loaded: the
   *  phone's circle is then measured along the lines; until then frameRadiusM falls back among trams. */
  let frameLines: readonly FrameLine[] | undefined;
  // Archived sentence utilities remain available to historical surfaces, not the personal Sada composition.
  let networkRefresh: Promise<Network | null> | null = null;
  const loadNetworkOnce = (refresh = false): Promise<Network | null> => {
    // Karta replaces this shared cache after a deploy, so later map mounts
    // cannot reinstall the graph the current map just rejected. The map and
    // the schematic host both ask past the cache after one deploy: a forced
    // request still pending is the answer to the second asker too.
    if (refresh) {
      if (!networkRefresh) {
        const request = (deps.loadNetwork ?? (() => loadNetwork((input, init) => fetch(input, { ...init, cache: 'reload' }), lightweight)))();
        networkRefresh = request;
        networkPromise = request;
        const settled = (): void => { if (networkRefresh === request) networkRefresh = null; };
        request.then(settled, settled);
      }
      return networkRefresh;
    }
    if (!networkPromise) networkPromise = (deps.loadNetwork ?? (() => loadNetwork(fetch, lightweight)))();
    return networkPromise;
  };
  const maps = createMapSlots(
    lightweight ? undefined : withTimers(withNetwork(deps.mapFactory, loadNetworkOnce, undefined, () => loadNetworkOnce(true)), setTimer as (fn: () => void, ms: number) => unknown, clearTimer),
  );
  const media = deps.matchMedia?.('(min-width: 60rem)') ?? (globalThis.matchMedia ? globalThis.matchMedia('(min-width: 60rem)') : null);
  const surface = (): Surface => (media ? media.matches : Boolean(deps.wide)) ? 'desktop' : 'phone';
  /** The desk is the phone, wider [O-56] (WP4 step 8): Sada and Karta stand side by side in one .ki-desk pair whenever
   *  either is the layer, so navigating between them redraws the same pair and the map is never re-created. */
  const deskPair = (): boolean => {
    const layer = view.snapshot().layer;
    return surface() === 'desktop' && !directory && (layer === 'grad-sada' || layer === 'u-pokretu');
  };

  let userPaused = false;
  let hidden = isPageHidden(doc);
  let effectivePaused = hidden;
  let resyncPending = hidden;
  let clockPainting = false;
  const canRequest = (): boolean => !disposed && !effectivePaused && !clockPainting && !isPageHidden(doc);
  let directory = false;
  const sada = navFrame('grad-sada');
  const more = navFrame('grad-sada', null, true);
  let navigationState: NavigationState = { frames: [sada], index: 0 };
  let historyNavigation: NavigationHistory | undefined;
  let backHint = false;
  type Presentation = { top: number; focusId: string; focusKey: string; action: string; fullMap: boolean; transport?: TransportPresentation };
  const presentation = new Map<string, Presentation>();
  let mapFull = false;
  let lastRefresh: number | null = null;
  let timer: unknown = null;
  /** The lane for every module but transit: they keep the cadence they had
   *  before the twin's 10 s beat, so the faster transit poll triples nothing
   *  but the one request that carries new evidence (R-TE4). */
  const SLOW_POLL_MS = 30_000;
  let slowTimer: unknown = null;
  let pollGeneration = 0;
  let clockTimer: unknown = null;
  /** A fetch that has been on its way this long is slow, and the header's hairline says so (dashboard.css
   *  data-slow); a poll that answers inside it never shows a line (owner, 30 Sep: it blinked on every poll). Timed
   *  here rather than by a CSS delay: under load a style recalc lands late and a CSS delay then blinks anyway. */
  const SLOW_FETCH_MS = 1_200;
  let slowFetchTimer: unknown = null;
  let disposed = false;
  /** The workspace last painted (a layer id or 'directory'): render() fades the
   *  incoming one in only when this changes, never on a poll that repaints the
   *  same place. Seeded from the initial view so the first paint never fades. */
  let lastWorkspaceKey: string = view.snapshot().layer;
  /** The 200 ms fallback that clears data-enter for an engine that never fires animationend. */
  let enterTimer: unknown = null;
  // --- stable shell --------------------------------------------------------
  // The two live regions are visually hidden, never display: none, so readers hear them.
  // Five regions in reading order on both surfaces (B.5); the CSS places them, never hides a control that exists.
  const element = createElementFromHTML(`<div class="ki" data-testid="dash" data-surface="${surface()}" data-view="layers" data-state="connecting">
<h1 class="visually-hidden" data-testid="dash-title" tabindex="-1"></h1>
<p class="visually-hidden" role="status" aria-live="polite" data-testid="announce-polite"></p>
<p class="ki-alert visually-hidden" role="alert" aria-live="assertive" data-testid="announce-assertive"></p>
<header class="ki-head ki-status" data-region="status" data-testid="status-line"></header>
<div class="ki-banners" data-region="banners" data-testid="banners"></div>
<main class="ki-main" id="ki-main" data-testid="dash-view" tabindex="-1"></main>
<nav class="ki-tabbar" data-region="tabs" aria-label="${escapeAttribute(i18n.t('nav.label'))}"></nav>
</div>`);
  root.appendChild(element);
  const region = (name: string): HTMLElement => element.querySelector<HTMLElement>(`[data-region=${name}]`)!;
  const titleEl = element.querySelector<HTMLElement>('[data-testid=dash-title]')!;
  const polite = element.querySelector<HTMLElement>('[data-testid=announce-polite]')!;
  const assertive = element.querySelector<HTMLElement>('[data-testid=announce-assertive]')!;
  const main = element.querySelector<HTMLElement>('main')!;
  const regions = { status: region('status'), banners: region('banners'), tabs: region('tabs') };

  let presentedNow: NowSelection | null = null;
  let presentedOrigin = '';
  const locationSheet = createLocationSheet({
    store: locationStore, now, i18n: () => i18n, stops: () => stops ?? [], city: () => cityStore.snapshot(),
    onNeedCatalogue: () => { if (canRequest()) { ensureStops(); void cityStore.ensure(['culture', 'streets', 'water', 'toilets', 'markets']); } },
    ...(lightweight ? {} : { onPickMap: () => { navigate('u-pokretu', null, 'tab'); if (mapMode.snapshot() === 'schema') mapMode.set('map'); } }),
    onPickChange: () => requestRender(),
  });

  function openLocation(): void {
    if (!historyNavigation) { locationSheet.open(); return; }
    void historyNavigation.prepareForTransient().then(ready => {
      if (ready && !disposed) locationSheet.open();
    });
  }
  locationSheet.element.addEventListener('close', () => historyNavigation?.nativeDismissed());

  function shellState(): ShellState {
    const feed = store.snapshot();
    return {
      layer: view.snapshot().layer, directory, paused: userPaused,
      loading: feed.loading.size > 0,
      weather: weatherStatus(i18n, feed.snapshots, now()),
      lastRefresh, mapFull,
      surface: surface(),
      pwa: pwaArea(),
      location: { snapshot: locationStore.snapshot(), now: now() },
    };
  }

  /** The aggregate offline mark is not the age of any one source. */
  function pwaArea(): string | undefined {
    return deps.pwa ? pwaMarkup(i18n, deps.pwa.snapshot()) : undefined;
  }

  /** Arms the slow-fetch mark while something is loading, and drops it the moment nothing is. */
  function markSlowFetch(loading: boolean): void {
    if (!loading) {
      if (slowFetchTimer !== null) { clearTimer(slowFetchTimer); slowFetchTimer = null; }
      delete element.dataset.slow;
      return;
    }
    if (slowFetchTimer !== null || element.dataset.slow === 'true') return;
    slowFetchTimer = setTimer(() => {
      clearTimer(slowFetchTimer);
      slowFetchTimer = null;
      if (!disposed && store.snapshot().loading.size > 0) element.dataset.slow = 'true';
    }, SLOW_FETCH_MS);
  }

  function paintRegion(target: HTMLElement, markup: string): void {
    reconcileChildren(target, createElementFromHTML(`<div>${markup}</div>`), 0, { settle: true });
  }

  function paintShell(): void {
    locationSheet.refreshStatus();
    const s = shellState();
    element.dataset.surface = surface();
    element.dataset.loading = String(s.loading);
    markSlowFetch(s.loading);
    // One status row on both surfaces, the weather as a chip beside the wordmark (owner, 5 Oct 2026), no clock [O-56].
    paintRegion(regions.status, statusLineMarkup(i18n, s));
    paintRegion(regions.banners, bannersMarkup(i18n, s) + (backHint
      ? `<div class="banner banner-quiet" role="status" data-key="back-hint" data-testid="root-back-hint"><p class="banner-text">${i18n.t('shell.rootBackHint')}</p></div>` : ''));
    paintRegion(regions.tabs, tabbarMarkup(i18n, s));
    regions.tabs.setAttribute('aria-label', i18n.t('nav.label'));
  }

  function updateTitle(): void {
    // The desk pair is one page, titled by its feed whichever half the layer names.
    const layerName = directory ? i18n.t('nav.moreTitle') : deskPair() ? i18n.t('layers.grad-sada') : i18n.t(`layers.${view.snapshot().layer}`);
    const title = i18n.t('shell.documentTitle', { app: i18n.t('common.appName'), layer: layerName });
    titleEl.textContent = title;
    doc.title = title;
  }
  // --- workspace -----------------------------------------------------------
  const mapView = { get full(): boolean { return mapFull; }, toggle: (): void => setMapView(!mapFull) };
  const navigateAction = (layer: LayerId, selection?: PublicSelection | null, intent?: 'drill' | 'peer' | 'tab'): void => navigate(layer, selection ?? null, intent);
  const setFilterAction = (key: string, value: string): void => view.setFilter(key, value);
  const retryAction = (module: ModuleId): void => { if (canRequest()) void store.refresh([module]); };

  function screen(): ScreenContext {
    return {
      surface: surface(), locale: i18n.getLocale(),
      theme: deps.theme?.getResolvedTheme() ?? 'light', themePreference: deps.theme?.getPreference() ?? 'auto',
      lightweight, reducedMotion: Boolean(deps.reducedMotion),
    };
  }

  function layerContext(): LayerContext {
    const feed = store.snapshot();
    const ctx: LayerContext = {
      city: cityStore.snapshot(),
      ensureCity: ids => { if (!disposed && !clockPainting) void cityStore.ensure(ids); },
      onDispose:fn=>workspaceDisposals.add(fn),
      i18n, snapshots: feed.snapshots, now: now(), errors: feed.errors, view: view.snapshot(), screen: screen(),
      offline: deps.pwa?.snapshot().offline ?? false,
      get networkPaused() { return !canRequest(); },
      locationSnapshot: locationStore.snapshot(), locationActions: locationStore,
      openLocation, locationPicker: locationSheet.picker,
      boards, onLocalData: repaintLocalData,
      onCopy: deps.onCopy, onShare: deps.onShare, onExport: deps.onExport,
      onItemCopy: deps.onItemCopy, onItemShare: deps.onItemShare, onItemExport: deps.onItemExport,
      navigate: navigateAction, navigationBack: () => step({ type: 'back' }), setFilter: setFilterAction, onRetry: retryAction,
      maps, mapView: lightweight ? undefined : mapView, mapMode: lightweight ? undefined : mapMode,
      lineFocus: lightweight ? undefined : lineFocus, bikeLanes: lightweight ? undefined : bikeLanes, reducedMotion: deps.reducedMotion, lightweight,
      settings: { theme: deps.theme?.getPreference() ?? null, paused: userPaused },
      saved: { list: () => saved.list(), has: (kind, id) => saved.has(kind, id) }, stops: stops ?? undefined, stopsDown, lastRun,
      // The network's lines, so the phone's circle is measured along them (seam S2).
      frameLines,
      pair: deskPair(),
    };
    const loaded = sadaFeed(repaintLocalData);
    if (typeof loaded === 'object') {
      const input = nowInput(ctx, surface() === 'desktop' ? 12 : 8);
      const origin = input.scope.kind === 'nearby' ? input.scope.origin : null;
      const key = origin ? `${origin.mode}:${origin.lon}:${origin.lat}` : 'city';
      const shown = loaded.presentNow(input, presentedNow, origin?.mode === 'device' && presentedOrigin !== '' && key !== presentedOrigin);
      ctx.nowAnswer = shown.answer; ctx.nowPending = shown.pending; presentedNow = shown.answer;
      if (!shown.pending) presentedOrigin = key;
    }
    ctx.nowList = cap => {
      const feed = sadaFeed(repaintLocalData);
      if (typeof feed !== 'object') return null;
      askNow(ctx);
      const answer = ctx.nowAnswer ?? feed.selectNow(nowInput(ctx, cap >= 12 ? 12 : 8));
      const refresh = ctx.nowPending ? `<button type="button" class="btn-quiet" data-action="refresh-location-suggestions">${i18n.t('location.refresh')}</button>` : '';
      const boarding = nowDeparturesBlock(ctx, answer);
      return { html: feed.nowConditionsMarkup(i18n, answer) + boarding + refresh + feed.nowOpportunitiesMarkup(i18n, answer), scope: answer.scope };
    };
    return ctx;
  }

  /** Whether Sada is on the page: the layer itself, or either half of the desk pair. */
  function sadaShown(): boolean {
    return !directory && (view.snapshot().layer === 'grad-sada' || deskPair());
  }

  /**
   * One draw per frame for whatever lands on its own: a poll's modules, a board, a city chunk, the feed module.
   * Each landing used to draw at once, and the Karta cold open drew five times in its first 1.5 s, every draw
   * handing the map its 250 vehicles and the sheet its rows again (round 3, phone A); a frame later is as soon
   * as anyone can see it. A person's own action (a tab, history) still draws at once.
   */
  let frameQueued = false;
  let frameShell = false;
  let frameAllowsNetwork = false;
  function requestRender(shell = false, allowNetwork = true): void {
    if (disposed || hidden || isPageHidden(doc)) return;
    frameShell ||= shell;
    frameAllowsNetwork ||= allowNetwork;
    if (frameQueued) return;
    frameQueued = true;
    scheduleFrame(() => {
      frameQueued = false;
      const withShell = frameShell;
      const allow = frameAllowsNetwork;
      frameShell = frameAllowsNetwork = false;
      if (disposed || hidden || isPageHidden(doc)) return;
      render(allow);
      if (withShell) paintShell();
    });
  }
  /** Draws the active workspace: reconciled in place for delegated renderers, replaced for the rest. */
  function repaintLocalData():void { if(!disposed)requestRender(); }
  /**
   * The network's tram lines measure the circle along the lines (seam S2); the map loads the same artefact once.
   * Asked for once the first departures are in hand, not beside them: on a slow open the 140 KB artefact shared
   * the phone's link with the boards and the feeds, and the answer waited for it (round 3, phone F3). The head
   * refines from the stop table's circle to the lines' when it lands, as it did when the artefact came second.
   */
  let frameLinesAsked = false;
  function ensureFrameLines(): void {
    if (frameLinesAsked || !canRequest() || lightweight) return;
    // The catalogue names the place's stop (city/place.ts): until it has answered, or failed, there is no stop to wait
    // for yet, and the artefact would go out beside it at the first draw.
    if (stops === null && !stopsDown) return;
    const stop = resolveOriginPlace({ origin: usableOrigin(locationStore.snapshot(), now()), stops })?.departuresStop;
    if (!stop || boards.get('zet', stop.id) === undefined) return;
    frameLinesAsked = true;
    void loadNetworkOnce().then((network) => {
      if (disposed || !network) return;
      frameLines = frameLinesOf(network);
      render();
    });
  }
  function render(allowNetwork = true): void {
    if (disposed || hidden || isPageHidden(doc)) return;
    const previous = clockPainting;
    clockPainting ||= !allowNetwork;
    try { paintWorkspace(); } finally { clockPainting = previous; }
    armClock();
  }

  function paintWorkspace(): void {
    ensureStops();
    ensureLastRun();
    ensureFrameLines();
    // A renderer may move a controller's live node while producing its tree.
    // Capture focus before calling it, not after that move has blurred it.
    const focused = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
    const focusedId = focused?.id;
    const caret = focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement
      ? { start: focused.selectionStart, end: focused.selectionEnd, direction: focused.selectionDirection }
      : null;
    const ctx = layerContext();
    const layer = view.snapshot().layer;
    const pair = deskPair();
    // Karta on the phone is a fixed stage (map.css, .ki[data-stage='map']): the shell is the viewport and main is
    // the stage. The desk pair is its own stage (data-stage='desk': the feed scrolls, the map column sticks). An
    // empty value removes the styling; the 60rem media query stays the one CSS breakpoint.
    element.dataset.stage = pair ? 'desk' : !lightweight && !directory && layer === 'u-pokretu' ? 'map' : !directory && layer === 'statistika' ? 'page' : '';
    let next: HTMLElement;
    if (directory) next = renderDirectory(ctx);
    else if (pair) {
      // Sada then Karta, keyed so the reconciler morphs the same pair on every poll; the workspace section inside
      // carries its own data-reconcile and its kaj-persist slot (layers/u-pokretu.ts), so the live map stays put.
      next = doc.createElement('div');
      next.className = 'ki-desk';
      next.dataset.key = 'desk';
      next.append(renderLayer('grad-sada', ctx), renderLayer('u-pokretu', ctx));
    } else next = renderLayer(layer, ctx);
    if (directory || pair || RECONCILED_LAYERS.has(layer) || next.hasAttribute('data-reconcile')) {
      const wrapper = doc.createElement('div');
      wrapper.appendChild(next);
      // A poll's changes inside the view settle in (ui/dom/reconcile.ts data-changed).
      reconcile(main, wrapper, { settle: true });
    } else {
      main.replaceChildren(next);
    }
    // Motion that reports a fact: a genuine workspace switch (never a poll that
    // redraws the same place) fades `next` in -- it is the live node exactly
    // when the key actually changed, since reconcile.ts only morphs onto (and
    // discards `next` in favour of) a pre-existing node of the same key.
    const workspaceKey = directory ? 'directory' : pair ? 'desk' : layer;
    if (workspaceKey !== lastWorkspaceKey) {
      lastWorkspaceKey = workspaceKey;
      if (!deps.reducedMotion && !lightweight) {
        if (enterTimer !== null) { clearTimer(enterTimer); enterTimer = null; }
        main.dataset.enter = '1';
        const layerEl = next;
        // The 200 ms fallback is the primary path (happy-dom never fires
        // animationend); a real engine's animationend clears it early, and
        // calls `clearTimer` on itself either way (`armPoll`'s own idiom),
        // so a harness that tracks live timers by their own clearInterval
        // sees this one settled once either path has run.
        const clear = (): void => {
          if (enterTimer !== null) { clearTimer(enterTimer); enterTimer = null; }
          delete main.dataset.enter;
        };
        const onAnimationEnd = (event: AnimationEvent): void => { if (event.target === layerEl) clear(); };
        layerEl.addEventListener('animationend', onAnimationEnd, { once: true });
        enterTimer = setTimer(clear, 200);
      }
    }
    const target = focused?.isConnected ? focused : focusedId ? doc.getElementById(focusedId) : null;
    if (target && doc.activeElement !== target) {
      target.focus({ preventScroll: true });
      if (caret && caret.start !== null && caret.end !== null &&
          (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
        target.setSelectionRange(caret.start, caret.end, caret.direction ?? undefined);
      }
    }
    maps.sweep();
  }

  /** The 245 kB stop catalogue, once per mount. A failed load marks the catalogue down, so the departures
   *  block says so in one row instead of waiting, and the next draw asks again, at most STOPS_ATTEMPTS times. */
  function ensureStops(): void {
    if (stopsRequested || !canRequest()) return;
    stopsRequested = true;
    stopsAttempts += 1;
    loadStops().then((list) => {
      if (disposed) return;
      stops = list;
      locationStore.migrateSavedStop(stops, startupSavedRefs);
      locationSheet.refresh();
      stopsDown = false;
      render();
    }, () => {
      if (disposed) return;
      stopsDown = true;
      render();
      // Re-armed after this draw, not before it, so a retry waits for the next poll rather than looping here.
      if (stopsAttempts < STOPS_ATTEMPTS) stopsRequested = false;
    });
  }

  /** The stop's last-departure file, once per stop and only behind FEED_LASTRUN; a failed answer leaves the tile absent. */
  function ensureLastRun(): void {
    if (!FLAGS.FEED_LASTRUN || !canRequest()) return;
    // The stop the departures block boards: a saved one, or the one nearest the place.
    const stop = resolveOriginPlace({ origin: usableOrigin(locationStore.snapshot(), now()), stops })?.departuresStop;
    if (!stop) { lastRunStop = null; lastRun = null; return; }
    if (stop.id === lastRunStop) return;
    lastRunStop = stop.id;
    // A new stop: the previous stop's schedule leaves the band at once rather than posing as this one until the fetch answers.
    lastRun = null;
    (deps.loadLastRun ?? loadLastRun)(stop.id).then((snapshot) => {
      if (disposed || lastRunStop !== stop.id) return;
      lastRun = snapshot;
      render();
    }, () => {
      // The loader answers down itself; a rejection here is the injected dependency's, and the tile stays absent.
    });
  }

  function setMapView(full: boolean): void {
    if (mapFull === full) return;
    mapFull = full;
    element.dataset.view = full ? 'map' : 'layers';
    render();
  }

  function focusWorkspace(id: string): void {
    doc.getElementById(`layer-title-${id}`)?.focus();
  }

  /** A new place on the phone starts at the top, under the sticky header; the desktop keeps its scroll. */
  function scrollToTop(): void {
    if (surface() === 'phone' && typeof globalThis.scrollTo === 'function') globalThis.scrollTo({ top: 0 });
  }

  /** The layer's modules (the desk pair's, Još's) plus the shell's own (SHELL_MODULES: the header's weather chip). */
  function activeModules(): readonly ModuleId[] {
    const own = directory ? directoryModules(surface())
      : deskPair() ? [...LAYER_MODULES['grad-sada'], ...LAYER_MODULES['u-pokretu']]
      : LAYER_MODULES[view.snapshot().layer];
    return [...new Set([...own, ...SHELL_MODULES])];
  }

  function navFrame(layer: LayerId, selection: PublicSelection | null = null, directory = false): NavigationFrame {
    return { key: directory ? 'jos' : selection ? `${layer}:${JSON.stringify(selection)}` : layer, layer, selection, directory };
  }

  function framesFor(hash: string): readonly NavigationFrame[] {
    const decoded = readViewFragment(hash, hash ? 'grad-sada' : initialLayer);
    if (decoded.directory) return [sada, more];
    if (hash && !decoded.hasLayer) return [sada];
    const parent = navFrame(decoded.layer);
    const frames = parent.key === sada.key ? [sada] : [sada, parent];
    return decoded.selection ? [...frames, navFrame(decoded.layer, decoded.selection)] : frames;
  }

  function setBackHint(visible: boolean): void {
    if (backHint === visible) return;
    backHint = visible;
    if (!disposed) paintShell();
  }

  function dismissTransient(): boolean {
    if (closeTopmostDialog()) return true;
    if (locationSheet.picker.active) { locationSheet.picker.cancel(); return true; }
    const transport = mountedTransportWorkspace(maps);
    if (transport?.element.isConnected && transport.dismissTransient()) return true;
    if (mapFull) { setMapView(false); return true; }
    return false;
  }

  function applyNavigation(next: NavigationState, cause: 'initial' | 'intent' | 'restore'): void {
    if (disposed) return;
    const previous = navigationState.frames[navigationState.index]!;
    const frame = next.frames[next.index]!;
    navigationState = next;
    if (cause !== 'initial' && frame.key === previous.key) return;
    const transport = mountedTransportWorkspace(maps);
    if (cause !== 'initial') {
      const focus = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
      const inside = focus && main.contains(focus) ? focus : null;
      presentation.delete(previous.key);
      presentation.set(previous.key, {
        top: win?.scrollY ?? 0, focusId: inside?.id ?? '',
        focusKey: inside?.closest<HTMLElement>('[data-key]')?.dataset.key ?? '',
        action: inside?.dataset.action ?? '', fullMap: mapFull,
        transport: transport?.element.isConnected ? transport.capturePresentation() : undefined,
      });
      // Do not let discarded peers evict the reachable parent’s private context.
      if (cause === 'intent' && next.index > 0) {
        const reachable = new Set(next.frames.map(candidate => candidate.key));
        for (const key of presentation.keys()) if (!reachable.has(key)) presentation.delete(key);
      }
      if (presentation.size > 32) presentation.delete(presentation.keys().next().value!);
      setBackHint(false);
    }
    const savedPosition = presentation.get(frame.key);
    directory = frame.directory;
    mapFull = !directory && frame.layer === 'u-pokretu' && Boolean(savedPosition?.fullMap);
    element.dataset.view = mapFull ? 'map' : 'layers';
    if (locationSheet.picker.active && (directory || frame.layer !== 'u-pokretu')) locationSheet.picker.cancel();
    view.setView(frame.layer, frame.selection, cause === 'intent');
    if (cause === 'initial') return;
    updateTitle();
    const currentTransport = mountedTransportWorkspace(maps);
    if (currentTransport?.element.isConnected) {
      currentTransport.restorePresentation(savedPosition?.transport, frame.layer === 'u-pokretu' && Boolean(frame.selection));
    }
    const savedFocus = savedPosition?.focusId ? doc.getElementById(savedPosition.focusId)
      : savedPosition?.focusKey ? Array.from(main.querySelectorAll<HTMLElement>('[data-key]'))
        .find(node => node.dataset.key === savedPosition.focusKey)
        ?.querySelector<HTMLElement>(savedPosition.action ? `[data-action="${CSS.escape(savedPosition.action)}"]` : 'a,button,input') : null;
    if (savedFocus) savedFocus.focus({ preventScroll: true });
    else if (frame.selection && frame.layer !== 'u-pokretu') doc.getElementById('ws-detail-title')?.focus({ preventScroll: true });
    else if (frame.layer !== 'u-pokretu' || !frame.selection) focusWorkspace(directory ? 'directory' : frame.layer);
    if (savedPosition) win?.scrollTo({ top: savedPosition.top }); else scrollToTop();
    if (frame.layer !== previous.layer || frame.directory !== previous.directory) refreshAll('dashboard navigation refresh');
  }

  function step(intent: Exclude<NavigationAction, { type: 'restore' | 'forward' }>): void {
    if (historyNavigation) { void historyNavigation.dispatch(intent); return; }
    if (intent.type === 'back' && dismissTransient()) return;
    applyNavigation(reduceNavigation(navigationState, intent), 'intent');
  }

  function navigate(layer: LayerId, selection: PublicSelection | null, intent?: 'drill' | 'peer' | 'tab'): void {
    const current = navigationState.frames[navigationState.index]!;
    const frame = navFrame(layer, selection);
    if (frame.key === current.key && (!historyNavigation || selection)) return;
    const type = !selection ? 'tab' : intent ?? (current.selection && current.layer === layer ? 'peer' : 'drill');
    step({ type, frame });
  }

  function toggleDirectory(): void {
    step(directory ? { type: 'back' } : { type: 'tab', frame: more });
  }

  function browserPort(): NavigationHistoryPort | undefined {
    if (deps.navigationPort) return deps.navigationPort;
    const history = deps.history, location = deps.location;
    if (!history?.go || !location || !win) return undefined;
    return {
      read: () => ({ state: history.state, url: `${location.pathname}${location.search}${location.hash}` }),
      pushState: (state, url) => history.pushState(state, '', url),
      replaceState: (state, url) => history.replaceState(state, '', url),
      go: delta => history.go!(delta),
      nextFrame: callback => win.requestAnimationFrame(callback),
      subscribe(listener) {
        const pop = () => listener('popstate');
        const hide = () => listener('pagehide');
        const show = (event: PageTransitionEvent) => { if (event.persisted) listener('pageshow'); };
        win.addEventListener('popstate', pop);
        win.addEventListener('pagehide', hide);
        win.addEventListener('pageshow', show);
        return () => { win.removeEventListener('popstate', pop); win.removeEventListener('pagehide', hide); win.removeEventListener('pageshow', show); };
      },
    };
  }

  function findItem(module: ModuleId, id: string): { item: FeedItem; snapshot: ModuleSnapshot } | null {
    const snapshot = store.snapshot().snapshots[module];
    const item = snapshot?.items.find((candidate) => candidate.id === id);
    return snapshot && item ? { item, snapshot } : null;
  }

  function addSaved(ref: SavedRef): void {
    if (saved.add(ref) !== 'limit') return;
    const message = i18n.t('directory.savedLimit', { count: SAVED_MAX });
    if (deps.onSaveLimit) deps.onSaveLimit(message);
    else polite.textContent = message;
  }

  function removeSaved(ref: SavedRef): void {
    if (!saved.has(ref.kind, ref.id)) return;
    saved.remove(ref);
    polite.textContent = '';
  }

  function applyPause(): void {
    const next = userPaused || hidden;
    if (next === effectivePaused) return;
    effectivePaused = next;
    if (next) stopPolls();
    store.pause(next);
    cityStore.pause(next);
    boardCache.pause?.(next);
  }

  function resync(label: string): void {
    if (!canRequest()) return;
    resyncPending = false;
    void cityStore.refresh();
    refreshAll(label);
  }

  function setPaused(value: boolean): void {
    if (userPaused === value || disposed) return;
    userPaused = value;
    if (!value) resyncPending = true;
    applyPause();
    paintShell();
    render();
    if (!value) resync('dashboard resume refresh');
  }

  function setLocale(next: string): void {
    const applied = i18n.setLocale(next);
    storeLocale(applied);
    doc.documentElement.lang = applied;
    i18n.translatePage(doc);
    deps.onLocaleChange?.(applied);
    updateTitle();
    paintShell();
    render();
  }

  // --- data ----------------------------------------------------------------
  /** The transit snapshot's own timing, when transit is on screen: the poll
   *  lane rides the twin's validUntil, else its source time (motion/loop.ts). */
  function pollAnchor(): { sourceUpdatedAt?: string; validUntil?: string } | undefined {
    if (!activeModules().includes('zet-rt')) return undefined;
    const zet = store.snapshot().snapshots['zet-rt'];
    return zet ? { sourceUpdatedAt: zet.sourceUpdatedAt, validUntil: zet.validUntil } : undefined;
  }

  type Lane = 'all' | 'transit' | 'rest';
  const currentPoll = (generation: number): boolean => generation === pollGeneration && canRequest();

  async function refresh(lane: Lane, generation: number): Promise<void> {
    if (!currentPoll(generation)) return;
    const active = activeModules();
    store.setModules(active);
    const ids = lane === 'all' ? active : active.filter((id) => (id === 'zet-rt') === (lane === 'transit'));
    const requested = await store.refresh(ids);
    if (!requested || !currentPoll(generation)) return;
    lastRefresh = now();
    paintShell();
  }

  /** Transit aligns to its own evidence; every other module keeps the slow cadence. */
  function armPoll(lane: Exclude<Lane, 'all'>): void {
    if (!canRequest()) return;
    const transit = lane === 'transit';
    if (transit ? (timer !== null || !activeModules().includes('zet-rt')) : slowTimer !== null) return;
    const anchor = transit ? pollAnchor() : undefined;
    const delay = transit ? nextPollDelay(anchor?.sourceUpdatedAt, now(), anchor?.validUntil) : SLOW_POLL_MS;
    const generation = pollGeneration;
    const handle = setTimer(() => {
      if (!currentPoll(generation) || (transit ? timer : slowTimer) !== handle) return;
      clearTimer(handle);
      if (transit) timer = null; else slowTimer = null;
      continuePoll(refresh(lane, generation), () => { if (currentPoll(generation)) armPoll(lane); }, `dashboard ${lane} refresh`);
    }, delay);
    if (transit) timer = handle; else slowTimer = handle;
  }

  function stopPolls(): void {
    pollGeneration += 1;
    if (timer !== null) { clearTimer(timer); timer = null; }
    if (slowTimer !== null) { clearTimer(slowTimer); slowTimer = null; }
  }

  function armPolls(): void { armPoll('transit'); armPoll('rest'); }

  function refreshAll(label: string): void {
    if (!canRequest()) return;
    stopPolls();
    const generation = pollGeneration;
    continuePoll(refresh('all', generation), () => { if (currentPoll(generation)) armPolls(); }, label);
  }

  function stopClock(): void {
    if (clockTimer !== null) { clearTimer(clockTimer); clockTimer = null; }
  }

  /** Render current evidence while visible, even when the reader has disabled network refresh. */
  function armClock(): void {
    stopClock();
    if (disposed || hidden || isPageHidden(doc)) return;
    const CLOCK_BEAT_MS = 15_000;
    const at = now();
    // Every surface can show ageing evidence (warnings, air, hours, location),
    // not only departures. This clock paints locally and never polls a source.
    let delay = CLOCK_BEAT_MS - at % CLOCK_BEAT_MS;
    const weather = store.snapshot().snapshots['dhmz-now'];
    const observed = weather && weatherObservationAt(weather);
    if (weather?.status !== 'down' && observed && weatherObservationState(observed, at) === 'fresh') {
      delay = Math.min(delay, Date.parse(observed) + WEATHER_OBSERVATION_MAX_AGE_MS - at);
    }
    if (!Number.isFinite(delay)) return;
    const handle = setTimer(() => {
      if (clockTimer !== handle) return;
      stopClock();
      requestRender(true, false);
    }, delay);
    clockTimer = handle;
  }

  // --- delegated interactions: stable roots, no closures on discarded nodes --
  /** One dispatcher for every data-action: the shell's root listens for the page. */
  function dispatchAction(target: HTMLElement, event: Event): void {
    const d = target.dataset;
    switch (d.action) {
      case 'location': openLocation(); return;
      case 'refresh-location-suggestions': presentedNow = null; presentedOrigin = ''; render(); return;
      case 'section-jump':
        if(d.id){const heading=doc.getElementById(d.id)?.querySelector<HTMLElement>('h2,h3');if(heading){heading.tabIndex=-1;heading.focus();heading.scrollIntoView?.({block:'start'});}}
        return;
      case 'saved-remove':
        if (d.id && (d.kind === 'place' || d.kind === 'stop' || d.kind === 'route')) removeSaved({ kind: d.kind, id: d.id });
        return;
      case 'city-save':
        if (d.id) {
          const ref = { kind: 'place' as const, id: d.id };
          if (saved.has(ref.kind, ref.id)) removeSaved(ref); else addSaved(ref);
        }
        return;
      case 'city-copy': {
        const city=cityStore.snapshot(),p=[...city.places,...dynamicPlaces(city,now())].find(p=>p.id===d.id);
        const say=(word:'copied'|'copyFailed')=>{
          if(disposed||!element.contains(target))return;
          let status=target.parentElement?.querySelector<HTMLElement>('[data-copy-status]');
          if(!status){status=document.createElement('p');status.dataset.copyStatus='';status.setAttribute('role','status');status.className='city-meta';target.parentElement?.append(status);}
          status.textContent=ct(i18n,word);
        };
        const source=city.manifest?.sources.find(s=>s.id===p?.sourceId)??city.live?.sources.find(s=>s.id===p?.sourceId);
        if(p&&navigator.clipboard)void navigator.clipboard.writeText([p.name,p.address,p.description,source?.name,source?.url,source?.licence,p.updatedAt].filter(Boolean).join('\n')).then(()=>say('copied'),()=>say('copyFailed'));
        else say('copyFailed');
        return;
      }
      case 'nav': {
        if (target instanceof HTMLAnchorElement && event instanceof MouseEvent && (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
        event.preventDefault();
        let selection: PublicSelection | null = null;
        if (d.selection) { try { selection = parseSelection(JSON.parse(d.selection)); } catch { selection = null; } }
        if (d.layer && LAYERS.some(layer => layer === d.layer)) navigate(d.layer as LayerId, selection, d.navIntent === 'drill' ? 'drill' : undefined);
        return;
      }
      case 'directory': toggleDirectory(); return;
      // The one way an update reloads the page: the reader's press on the update icon (core/sw-client.ts).
      case 'pwa-update': deps.pwa?.applyUpdate(); return;
      case 'save': case 'unsave': {
        if (!d.kind || !d.id) return;
        const ref = { kind: d.kind as SavedKind, id: d.id };
        if (d.action === 'save') addSaved(ref); else removeSaved(ref);
        return;
      }
      case 'bike-lanes-toggle': bikeLanes.set(bikeLanes.snapshot() === 'always' ? 'bajs' : 'always'); return;
      // Još's settings rows (experience/directory.ts): each tap moves its setting to the next state.
      case 'lang-next': setLocale(nextLocale(i18n.getLocale())); return;
      case 'theme-next': if (deps.theme) { deps.theme.setPreference(nextTheme(deps.theme.getPreference())); render(); } return;
      case 'refresh-toggle': setPaused(!userPaused); return;
      case 'select':
        if (d.module) navigate(view.snapshot().layer, { kind: 'item', id: publicItemKey(d.module as ModuleId, d.itemId ?? ''), module: d.module as ModuleId });
        return;
      case 'back': step({ type: 'back' }); return;
      case 'filter': view.setFilter(d.filterKey ?? '', d.filterValue ?? ''); return;
      case 'retry': if (d.module) retryAction(d.module as ModuleId); return;
      case 'export': if (d.kind && d.module) deps.onExport?.(d.kind as ExportKind, d.module as ModuleId); return;
      case 'copy-item': case 'share-item': case 'ics-item': case 'print-item': {
        const found = d.module ? findItem(d.module as ModuleId, d.itemId ?? '') : null;
        if (!found) return;
        if (d.action === 'copy-item') deps.onItemCopy?.(found.item, found.snapshot);
        else if (d.action === 'share-item') deps.onItemShare?.(found.item, found.snapshot);
        else deps.onItemExport?.(d.action === 'ics-item' ? 'ics' : 'print', found.item, found.snapshot);
        return;
      }
      case 'resume': setPaused(false); return;
      case 'map-full': setMapView(!mapFull); return;
      default: return;
    }
  }
  element.addEventListener('click', (event) => {
    const target = (event.target as Element | null)?.closest<HTMLElement>('[data-action]');
    if (!target || !element.contains(target)) return;
    dispatchAction(target, event);
  });
  element.addEventListener('input', (event) => {
    const input = event.target;
    if (input instanceof HTMLInputElement && input.dataset.filterKey) view.setFilter(input.dataset.filterKey, input.value);
  });
  element.addEventListener('change', (event) => {
    const select = event.target;
    if (select instanceof HTMLSelectElement && select.dataset.filterKey) view.setFilter(select.dataset.filterKey, select.value);
  });
  element.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || hasOpenDialog()) return;
    if (locationSheet.picker.active) { event.preventDefault(); locationSheet.picker.cancel(); return; }
    // Escape leaves the full map, then Jos (round 1, desktop F5); a modal dialog closes on its own.
    if (mapFull) { event.preventDefault(); setMapView(false); return; }
    if (directory) { event.preventDefault(); step({ type: 'back' }); }
  });
  // Input modality: a pointer tap never paints a keyboard focus ring around
  // the heading focus moves to; keyboard users keep every ring, and readers
  // still get the focus relocation.
  element.addEventListener('pointerdown', () => { element.dataset.modality = 'pointer'; }, true);
  element.addEventListener('keydown', (event) => {
    if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) element.dataset.modality = 'keyboard';
  }, true);

  // --- subscriptions and start ---------------------------------------------
  if (effectivePaused) { store.pause(true); cityStore.pause(true); boardCache.pause?.(true); }
  const port = browserPort();
  const previousScrollRestoration = deps.history?.scrollRestoration;
  if (port && deps.history && previousScrollRestoration) deps.history.scrollRestoration = 'manual';
  if (port) {
    const initialUrl = new URL(port.read().url, 'https://app.invalid');
    historyNavigation = createNavigationHistory({
      port, root: sada, newVisitId: () => globalThis.crypto.randomUUID(),
      readFrames: url => {
        const parsed = new URL(url, initialUrl);
        return parsed.origin === initialUrl.origin && parsed.pathname === initialUrl.pathname ? framesFor(parsed.hash) : null;
      },
      urlFor: (frame, url) => {
        const parsed = new URL(url, initialUrl);
        return `${parsed.pathname}${parsed.search}${writeViewFragment(frame.layer, frame.selection, frame.directory)}`;
      },
      onChange: applyNavigation, dismissTransient,
      rootBack: {
        now: () => globalThis.performance.now(), isEligible: () => surface() === 'phone',
        onHint: () => setBackHint(true),
        scheduleDeadline(delayMs, callback) {
          const handle = globalThis.setTimeout(callback, delayMs);
          return () => { globalThis.clearTimeout(handle); setBackHint(false); };
        },
      },
    });
  } else {
    const frames = framesFor(deps.location?.hash ?? '');
    applyNavigation({ frames, index: frames.length - 1 }, 'initial');
  }
  const stopView = view.subscribe(() => { render(); paintShell(); });
  const stopCity = cityStore.subscribe(() => { if(!disposed) { locationSheet.refresh(); requestRender(true); } });
  const stopLocation = onChange(locationStore.subscribe, () => { if (!disposed) { requestRender(true); } });
  // A batch can finish several modules in the same turn, and several turns in one frame: the latest combined
  // state is drawn once per frame, without delaying independent slow-source responses beyond it.
  const stopStore = store.subscribe(() => { if (!disposed) requestRender(true); });
  const stopTheme = deps.theme?.onChange(() => { if (!disposed) render(); });
  // The reader's stores: a saved change repaints the layer and, at the desk, refreshes its modules; a switch repaints the shell.
  const stopSaved = onChange(saved.subscribe, () => {
    render();
    if (surface() === 'desktop') refreshAll('dashboard saved refresh');
  });
  const stopMapMode = onChange(mapMode.subscribe, () => { if (!disposed) render(); });
  const stopLineFocus = onChange(lineFocus.subscribe, () => { if (!disposed) render(); });
  const stopBikeLanes = onChange(bikeLanes.subscribe, () => { if (!disposed) render(); });
  const onMedia = (): void => {
    paintShell();
    render();
  };
  media?.addEventListener?.('change', onMedia);
  function restoreView(hash: string): void {
    const frames = framesFor(hash);
    applyNavigation({ frames, index: frames.length - 1 }, 'restore');
  }
  const stopReturn = watchPageReturn({
    hide: () => {
      hidden = true;
      locationStore.suspend();
      const city = cityStore.snapshot();
      resyncPending ||= store.snapshot().loading.size > 0 || city.loading || Boolean(city.liveAwaited);
      applyPause();
      stopClock();
      markSlowFetch(false);
      if (enterTimer !== null) { clearTimer(enterTimer); enterTimer = null; delete main.dataset.enter; }
    },
    show: (awayMs) => {
      hidden = false;
      void locationStore.resume();
      applyPause();
      // Check source freshness immediately, even after a brief glance or while the user keeps fetching paused.
      paintShell();
      if (canRequest()) {
        if (resyncPending || awayMs > RESYNC_GAP_MS) resync('dashboard return refresh');
        else armPolls();
      }
      render();
    },
  }, { doc, win: doc.defaultView, now });
  if (!hidden) void locationStore.resume();
  void cityStore.start();
  // Offline and back, or an update waiting: the status line's marks, and the blocks that say why they are empty.
  const stopPwa = deps.pwa?.subscribe(() => { requestRender(true); }) ?? ((): void => {});
  updateTitle();
  paintShell();
  // Start the application chunk ahead of the first visible draw, including a phone that opens on Karta.
  if (canRequest()) void loadSadaFeed().then((module) => { if (module) requestRender(); });
  render();
  refreshAll('dashboard first refresh');

  return {
    element,
    selectLayer: (layer) => navigate(layer, null, 'tab'),
    activeLayer: () => view.snapshot().layer,
    restore: restoreView,
    destroy() {
      if (disposed) return;
      disposed = true;
      stopReturn();
      stopLocation(); locationSheet.destroy(); locationStore.destroy();
      stopPwa();
      stopPolls();
      stopClock();
      markSlowFetch(false);
      if (enterTimer !== null) { clearTimer(enterTimer); enterTimer = null; }
      workspaceDisposals.forEach(fn=>fn());workspaceDisposals.clear();
      cityStore.destroy();
      stopView();
      stopCity();
      stopStore();
      stopTheme?.();
      stopSaved();
      stopMapMode();
      stopLineFocus();
      stopBikeLanes();
      media?.removeEventListener?.('change', onMedia);
      historyNavigation?.dispose();
      if (deps.history && previousScrollRestoration) deps.history.scrollRestoration = previousScrollRestoration;
      maps.destroy();
      boards.destroy();
      store.destroy();
      element.remove();
    },
  };
}
