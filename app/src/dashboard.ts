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
import { createFeedStore } from './core/feed-store';
import { FLAGS } from './core/flags';
import { loadLastRun, type LastRunSnapshot } from './core/lastrun';
import { createLineFocusStore } from './core/line-focus-store';
import { createBikeLanesStore } from './core/bike-lanes-store';
import { createMapModeStore, type MapModeStore } from './core/map-mode-store';
import { activeCount, createNotifyStore, NOTIFY_KEYS, type NotifyKey } from './core/notify-store';
import { createSavedStore, type SavedKind } from './core/saved-store';
import { loadStops } from './core/screens';
import { createViewStore } from './core/view-store';
import { createBoardCache, type BoardCache } from './city/boards';
import { askBoards, loadSadaFeed, nearbyInput, sadaFeed } from './city/feed';
import { defaultLocation, type LocationContext } from './city/location';
import { resolvePlace } from './city/place';
import { createLocalSentences } from './city/sentence-api';
import { bannersMarkup, pwaMarkup, statusLineMarkup, tabbarMarkup, type ShellState, type Surface } from './experience/chrome';
import type { PwaView } from './core/sw-client';
import { directoryModules, nextLocale, nextTheme, renderDirectory } from './experience/directory';
import { createNotifySheet } from './experience/notify-sheet';
import { storeLocale } from './i18n/create-default-i18n';
import type { I18n, LocaleCode } from './i18n/i18n';
import { LAYER_MODULES, renderLayer, SHELL_MODULES } from './layers';
import type { ExportKind, LayerContext } from './layers/types';
import { withNetwork, withTimers, type MapFactory } from './map/city-map';
import { createMapSlots } from './map/map-slots';
import { continuePoll, nextPollDelay, RESYNC_GAP_MS } from './motion/loop';
import { watchPageReturn } from './core/page-return';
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
/** The "U blizini" kinds whose points Karta marks (R0): the breadth rows with a place of their own. */
const MARKED_KINDS: ReadonlySet<string> = new Set(['open', 'opening', 'cut', 'road', 'rail']);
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
  i18n: I18n;
  now?: () => number;
  /** One feed module from the public data API; omitted uses api.ts fetchData (no token, no session). */
  fetchData?: (module: ModuleId) => Promise<ModuleSnapshot>;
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
  /** Static flags the shell reads (D7): `waste` shows the fourth alert switch. */
  flags?: { waste?: boolean };
  location?: Pick<Location, 'pathname' | 'search' | 'hash'>;
  history?: Pick<History, 'pushState' | 'replaceState'> & Partial<Pick<History, 'back'>>;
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
  const cityStore = deps.cityStore ?? createCityStore();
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
  const doc = root.ownerDocument;

  // --- state ---------------------------------------------------------------
  const view = createViewStore({
    initialLayer: readStoredLayer(storage) ?? LAYERS[0]!,
    location: deps.location,
    history: deps.history,
    storage,
    hash: deps.location?.hash ?? '',
  });
  const store = createFeedStore({
    fetchData: deps.fetchData ?? ((module) => fetchDataImpl(module)),
    now,
  });
  // The reader's device stores: saved lines/stops, alerts and the live transit renderer.
  const saved = createSavedStore({ storage: local });
  const notifyStore = createNotifyStore({ storage: local });
  const mapMode = deps.mapMode ?? createMapModeStore({ storage: local });
  const lineFocus = createLineFocusStore({ storage: local });
  const bikeLanes = createBikeLanesStore({ storage: local });
  const boards = deps.createBoards?.() ?? createBoardCache({now});
  let locationContext: LocationContext | undefined;
  const notifyKeys: readonly NotifyKey[] = deps.flags?.waste ? NOTIFY_KEYS : NOTIFY_KEYS.filter((key) => key !== 'waste');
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
  // Sada's sentence (WP4 step 12; seam S6): the deterministic templates over the facts Sada's rows are chosen from,
  // read through the wall's sequence (city/sentence-api.ts). The tools live in the lazy feed chunk.
  const localSentence = createLocalSentences();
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

  let paused = false;
  let directory = false;
  /** Whether this page pushed the Jos entry the browser is on (so closing Jos can step back off it). */
  let josPushed = false;
  const agendaScroll=new Map<LayerId,{top:number;focus:string}>();
  let mapFull = false;
  let lastRefresh: number | null = null;
  let timer: unknown = null;
  /** The lane for every module but transit: they keep the cadence they had
   *  before the twin's 10 s beat, so the faster transit poll triples nothing
   *  but the one request that carries new evidence (R-TE4). */
  const SLOW_POLL_MS = 30_000;
  let slowTimer: unknown = null;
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
  /** True while a draw runs inside the document's own view transition (personDraw), which crossfades the old view
   *  into the new one; the layer's enter fade then stays off, since fading the new view in from nothing on top of a
   *  crossfade is the blink the transition is there to remove. */
  let inViewTransition = false;
  /**
   * A person's own move (a tab, a row, Jos, history) draws as one crossfade where the document can (View
   * Transitions: Chromium, WebKit and Gecko today), so the old view never cuts to blank before the new one; where it
   * cannot, or under reduced motion and lagano, `draw` runs at once, as it always did. The whole move runs inside the
   * transition's callback, so the history entry, the title, the focus and the poll that follow the draw see the same
   * view the draw made. Never for a poll: a poll changes words inside the view the reader is looking at, and the
   * reconciler settles those on their own (ui/dom/reconcile.ts data-changed).
   */
  function personDraw(draw: () => void): void {
    type Transition = { ready?: Promise<void>; finished?: Promise<void>; updateCallbackDone?: Promise<void> };
    const start = (doc as Document & { startViewTransition?: (cb: () => void) => Transition }).startViewTransition;
    if (typeof start !== 'function' || deps.reducedMotion || lightweight || disposed) { draw(); return; }
    const transition = start.call(doc, () => {
      inViewTransition = true;
      try { draw(); } finally { inViewTransition = false; }
    });
    // A second move before the first has finished skips the first ("Transition was skipped"): its promises reject,
    // which is the document's own bookkeeping and no error of the page's.
    for (const settled of [transition?.ready, transition?.finished, transition?.updateCallbackDone]) settled?.catch(() => {});
  }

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

  function shellState(): ShellState {
    const feed = store.snapshot();
    const notify = notifyStore.snapshot();
    return {
      layer: view.snapshot().layer, directory, paused,
      loading: feed.loading.size > 0,
      weather: weatherStatus(i18n, feed.snapshots, now()),
      lastRefresh, mapFull,
      surface: surface(),
      notify, notifyActive: activeCount(notify, notifyKeys), notifyKeys,
      pwa: pwaArea(),
    };
  }

  /** The reserved area's marks (lane L10). Offline with no time from the worker (no cached copy served yet, or no
   *  worker at all), the age is that of the newest snapshot the page holds. */
  function pwaArea(): string | undefined {
    if (!deps.pwa) return undefined;
    const v = deps.pwa.snapshot();
    if (!v.offline || v.dataAt !== null) return pwaMarkup(i18n, v);
    const times = Object.values(store.snapshot().snapshots).map((snapshot) => Date.parse(snapshot?.fetchedAt ?? '')).filter(Number.isFinite);
    return pwaMarkup(i18n, times.length ? { ...v, dataAt: Math.max(...times) } : v);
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
    const s = shellState();
    element.dataset.surface = surface();
    element.dataset.loading = String(s.loading);
    markSlowFetch(s.loading);
    // One status row on both surfaces, the weather as a chip beside the wordmark (owner, 5 Oct 2026), no clock [O-56].
    paintRegion(regions.status, statusLineMarkup(i18n, s));
    paintRegion(regions.banners, bannersMarkup(i18n, s));
    paintRegion(regions.tabs, tabbarMarkup(i18n, s));
    regions.tabs.setAttribute('aria-label', i18n.t('nav.label'));
    notifySheet.refresh();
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
  const navigateAction = (layer: LayerId, selection?: PublicSelection | null): void => navigate(layer, selection ?? null, true);
  const setFilterAction = (key: string, value: string): void => view.setFilter(key, value);
  const retryAction = (module: ModuleId): void => { void store.refresh([module]); };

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
      ensureCity: ids => { if (!disposed) void cityStore.ensure(ids); },
      onDispose:fn=>workspaceDisposals.add(fn),
      i18n, snapshots: feed.snapshots, now: now(), errors: feed.errors, view: view.snapshot(), screen: screen(),
      offline: deps.pwa?.snapshot().offline ?? false,
      location: locationContext ?? defaultLocation(),
      // Sada's title and the stop its departures come from (city/place.ts), resolved on every draw.
      place: resolvePlace({ saved, stops: stops ?? undefined, location: locationContext }),
      setLocation: value => { locationContext=value; },
      boards, onLocalData: repaintLocalData,
      onCopy: deps.onCopy, onShare: deps.onShare, onExport: deps.onExport,
      onItemCopy: deps.onItemCopy, onItemShare: deps.onItemShare, onItemExport: deps.onItemExport,
      navigate: navigateAction, setFilter: setFilterAction, onRetry: retryAction,
      maps, mapView: lightweight ? undefined : mapView, mapMode: lightweight ? undefined : mapMode,
      lineFocus: lightweight ? undefined : lineFocus, bikeLanes: lightweight ? undefined : bikeLanes, reducedMotion: deps.reducedMotion, lightweight,
      settings: { theme: deps.theme?.getPreference() ?? null, paused },
      notify: notifyStore.snapshot(),
      saved: { list: () => saved.list(), has: (kind, id) => saved.has(kind, id) }, stops: stops ?? undefined, stopsDown, lastRun,
      // The network's lines, so the phone's circle is measured along them (seam S2).
      frameLines,
      pair: deskPair(),
    };
    // The place's "U blizini" list for Karta's default sheet (city/feed.ts, the same rows Sada lists), at most `cap`
    // rows, with the head's circle and the radius the frame is fitted to. Null while the lazily loaded selection chunk
    // is not in hand (the page repaints when it lands); never a static import of city/nearby.ts on /d/ (the budget).
    ctx.nearby = (cap) => {
      const feed = sadaFeed(repaintLocalData);
      if (typeof feed !== 'object') return null;
      // The list leads with the departures: the boards are asked for here too, so Karta opened first has them.
      askBoards(ctx);
      const input = nearbyInput(ctx);
      const rows = feed.selectNearby(input);
      // Karta marks the points of the breadth rows it lists (R0): the vetted row's own title, a place by its id. A mark
      // without a place of its own carries its row as the sheet opens it on a tap (F5), and its title's text kind.
      const marks = feed.nearbyShownRows(rows, cap, input.now).flatMap((row) => {
        if (!MARKED_KINDS.has(row.kind) || row.map?.geometry.type !== 'Point') return [];
        const [lon, lat] = row.map.geometry.coordinates as [number, number];
        if (row.selection?.kind === 'place') return [{ id: row.selection.id, title: row.title, lon, lat, kind: row.kind }];
        const detail = feed.nearbyRowDetail(i18n, row, input.now);
        return [{ id: `nearby:${row.id}`, title: row.title, lon, lat, kind: row.kind, titleKind: feed.nearbyTitleKind(row), ...(detail === null ? {} : { detail }) }];
      });
      return {
        html: feed.nearbySectionMarkup(i18n, rows, input.radiusM, input.now, { cap, id: 'karta' }),
        pill: feed.nearbyPill(i18n, input.radiusM),
        radiusM: input.radiusM,
        marks,
      };
    };
    // Sada's sentence, the page's pick (step 12), only while Sada is drawn; absent, Sada holds its own place. The
    // rotation starts once ZET's snapshot has answered (or failed): its state decides the first sentence, the service or
    // outage fact before the sun (the voice table, U2 §0.1). Started before, the sunset took the card and its dwell
    // held it for 24 s after a silent snapshot landed (round 1 desktop F1); until then the card holds its place.
    if (sadaShown()) {
      const feed = sadaFeed(repaintLocalData);
      if (typeof feed === 'object') {
        const input = nearbyInput(ctx);
        ctx.sentence = fleetPending() ? 'busy' : localSentence(feed, input, feed.selectNearby(input), i18n);
      }
    }
    return ctx;
  }

  /** Whether ZET's snapshot is still on its way: asked for on this page, neither answered nor failed. */
  function fleetPending(): boolean {
    const state = store.snapshot();
    return activeModules().includes('zet-rt') && !state.snapshots['zet-rt'] && state.errors['zet-rt'] === undefined;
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
  function requestRender(shell = false): void {
    frameShell ||= shell;
    if (frameQueued || disposed) return;
    frameQueued = true;
    scheduleFrame(() => {
      frameQueued = false;
      const withShell = frameShell;
      frameShell = false;
      if (disposed) return;
      render();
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
    if (frameLinesAsked || disposed || lightweight) return;
    // The catalogue names the place's stop (city/place.ts): until it has answered, or failed, there is no stop to wait
    // for yet, and the artefact would go out beside it at the first draw.
    if (stops === null && !stopsDown) return;
    const stop = resolvePlace({ saved, stops: stops ?? undefined, location: locationContext }).departuresStop;
    if (stop && boards.get('zet', stop.id) === undefined) return;
    frameLinesAsked = true;
    void loadNetworkOnce().then((network) => {
      if (disposed || !network) return;
      frameLines = frameLinesOf(network);
      render();
    });
  }
  function render(): void {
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
    element.dataset.stage = pair ? 'desk' : !lightweight && !directory && layer === 'u-pokretu' ? 'map' : '';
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
      // A poll's changes inside the view settle in (ui/dom/reconcile.ts data-changed); a person's move crossfades (personDraw).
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
      if (!deps.reducedMotion && !lightweight && !inViewTransition) {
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
    if (stopsRequested) return;
    stopsRequested = true;
    stopsAttempts += 1;
    loadStops().then((list) => {
      if (disposed) return;
      stops = list;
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
    if (!FLAGS.FEED_LASTRUN) return;
    // The stop the departures block boards: a saved one, or the one nearest the place.
    const stop = resolvePlace({ saved, stops: stops ?? undefined, location: locationContext }).departuresStop;
    if (!stop || stop.id === lastRunStop) return;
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

  function navigate(layer: LayerId, selection: PublicSelection | null, fromUser: boolean): void {
    const previous = view.snapshot().layer;
    const wasDirectory = directory;
    if (selection && !view.snapshot().selection && layer===previous) {
      agendaScroll.set(layer,{top:globalThis.scrollY??0,focus:doc.activeElement instanceof HTMLElement?doc.activeElement.id:''});
    }
    directory = false;
    // A layer chosen from Jos stands on its own entry above Jos's: closing Jos is no longer a step back.
    josPushed = false;
    if (layer !== 'u-pokretu' && mapFull) { mapFull = false; element.dataset.view = 'layers'; }
    // One history entry per distinct place: repeating the same selection replaces instead of pushing.
    const same = layer === previous && JSON.stringify(selection) === JSON.stringify(view.snapshot().selection);
    const move = (): void => {
      view.navigate(layer, selection, !fromUser || same);
      updateTitle();
      paintShell();
      if (!fromUser) return;
      if (layer !== previous || wasDirectory) {
        scrollToTop();
        focusWorkspace(layer);
        continuePoll(refresh(), rearmPoll, 'dashboard layer refresh');
      } else if (selection) {
        doc.getElementById('ws-detail-title')?.focus();
        scrollToTop();
      } else {
        focusWorkspace(layer);
        const position=agendaScroll.get(layer);
        if(position){globalThis.scrollTo?.({top:position.top});if(position.focus)doc.getElementById(position.focus)?.focus({preventScroll:true});}
      }
    };
    // A person's move crossfades only when it changes the picture: another workspace on the phone, out of Jos. On the
    // desk a stop chosen in the sheet is relayed as a move to u-pokretu, but the pair stays where it is (render()'s
    // workspaceKey), so it draws at once -- inside a transition the move's own focusWorkspace() would land a frame
    // after the sheet has focused the stop's title and take the focus off it (desk F7). History's moves draw at once.
    const key = surface() === 'desktop' && (layer === 'grad-sada' || layer === 'u-pokretu') ? 'desk' : layer;
    if (fromUser && key !== lastWorkspaceKey) personDraw(move); else move();
  }

  /** The fragment with or without Jos's own mark (`jos=1`), so Back and Escape leave Jos instead of the page. */
  function directoryHash(open: boolean): string {
    const p = new URLSearchParams((deps.location?.hash ?? '').replace(/^#/, ''));
    if (open) p.set('jos', '1'); else p.delete('jos');
    return `${deps.location?.pathname ?? ''}${deps.location?.search ?? ''}#${p}`;
  }
  function toggleDirectory(open = !directory, fromHistory = false): void {
    const was = directory;
    directory = open;
    // Jos is one history entry (round 1, desktop F5): opening it pushes, so the browser's Back from Jos returns to the
    // layer under it and never off the app. Closing it in the page (its tab, Escape) steps back off the entry this
    // page pushed, so no second copy of the layer's entry is left behind for the next Back to land on unchanged; an
    // entry the page did not push (a reload on Jos) loses its mark by a replace.
    if (!fromHistory && deps.history && deps.location && open !== was) {
      const marked = new URLSearchParams(deps.location.hash.replace(/^#/, '')).get('jos') === '1';
      if (open) { deps.history.pushState(null, '', directoryHash(true)); josPushed = true; }
      else if (marked && josPushed && deps.history.back) { josPushed = false; deps.history.back(); }
      else deps.history.replaceState(null, '', directoryHash(false));
    }
    const draw = (): void => {
      updateTitle();
      paintShell();
      render();
      if (open) {
        focusWorkspace('directory');
        continuePoll(refresh(), rearmPoll, 'dashboard directory refresh');
      }
    };
    if (open !== was && !fromHistory) personDraw(draw); else draw();
  }

  function findItem(module: ModuleId, id: string): { item: FeedItem; snapshot: ModuleSnapshot } | null {
    const snapshot = store.snapshot().snapshots[module];
    const item = snapshot?.items.find((candidate) => candidate.id === id);
    return snapshot && item ? { item, snapshot } : null;
  }

  const notifySheet = createNotifySheet({
    i18n,
    state: () => ({ flags: notifyStore.snapshot(), keys: notifyKeys }),
    onToggle: (key) => notifyStore.toggle(key),
  });

  function setPaused(value: boolean): void {
    if (paused === value) return;
    paused = value;
    store.pause(value);
    paintShell();
    render();
    if (!value) continuePoll(refresh(), rearmPoll, 'dashboard resume refresh');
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

  async function refresh(lane: Lane = 'all'): Promise<void> {
    if (paused || disposed) return;
    const active = activeModules();
    store.setModules(active);
    const ids = lane === 'all' ? active : active.filter((id) => (id === 'zet-rt') === (lane === 'transit'));
    if (ids.length === 0) return;
    await store.refresh(ids);
    if (disposed) return;
    lastRefresh = now();
    paintShell();
  }

  /** The transit lane: aligned to the twin's own tick (motion/loop.ts) and
   *  re-armed after each refresh; not armed at all on a screen without transit. */
  function armPoll(): void {
    if (disposed || timer !== null) return;
    const anchor = pollAnchor();
    if (!anchor && !activeModules().includes('zet-rt')) return;
    timer = setTimer(() => {
      clearTimer(timer);
      timer = null;
      continuePoll(refresh('transit'), armPoll, 'dashboard transit refresh');
    }, nextPollDelay(anchor?.sourceUpdatedAt, now(), anchor?.validUntil));
  }

  /** The lane for everything else, on the cadence those modules always had. */
  function armSlowPoll(): void {
    if (disposed || slowTimer !== null) return;
    slowTimer = setTimer(() => {
      clearTimer(slowTimer);
      slowTimer = null;
      continuePoll(refresh('rest'), armSlowPoll, 'dashboard refresh');
    }, SLOW_POLL_MS);
  }

  function stopPolls(): void {
    if (timer !== null) { clearTimer(timer); timer = null; }
    if (slowTimer !== null) { clearTimer(slowTimer); slowTimer = null; }
  }

  function rearmPoll(): void {
    stopPolls();
    armPoll();
    armSlowPoll();
  }

  // --- delegated interactions: stable roots, no closures on discarded nodes --
  /** One dispatcher for every data-action: the shell's root listens for the page. */
  function dispatchAction(target: HTMLElement, event: Event): void {
    const d = target.dataset;
    switch (d.action) {
      case 'section-jump':
        if(d.id){const heading=doc.getElementById(d.id)?.querySelector<HTMLElement>('h2,h3');if(heading){heading.tabIndex=-1;heading.focus();heading.scrollIntoView?.({block:'start'});}}
        return;
      case 'saved-remove':
        if(d.id&&(d.kind==='place'||d.kind==='stop'||d.kind==='route'))saved.remove({kind:d.kind,id:d.id});
        return;
      case 'city-save':
        if(d.id)saved.toggle({kind:'place',id:d.id});return;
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
        event.preventDefault();
        let selection: PublicSelection | null = null;
        if (d.selection) { try { selection = parseSelection(JSON.parse(d.selection)); } catch { selection = null; } }
        if (d.layer) navigate(d.layer as LayerId, selection, true);
        return;
      }
      case 'directory': toggleDirectory(); return;
      // The one way an update reloads the page: the reader's press on the update icon (core/sw-client.ts).
      case 'pwa-update': deps.pwa?.applyUpdate(); return;
      case 'save': case 'unsave': {
        if (!d.kind || !d.id) return;
        const ref = { kind: d.kind as SavedKind, id: d.id };
        if (d.action === 'save') saved.add(ref); else saved.remove(ref);
        return;
      }
      case 'notify': notifySheet.open(); return;
      case 'bike-lanes-toggle': bikeLanes.set(bikeLanes.snapshot() === 'always' ? 'bajs' : 'always'); return;
      // Još's settings rows (experience/directory.ts): each tap moves its setting to the next state.
      case 'lang-next': setLocale(nextLocale(i18n.getLocale())); return;
      case 'theme-next': if (deps.theme) { deps.theme.setPreference(nextTheme(deps.theme.getPreference())); render(); } return;
      case 'refresh-toggle': setPaused(!paused); return;
      case 'select':
        if (d.module) navigate(view.snapshot().layer, { kind: 'item', id: publicItemKey(d.module as ModuleId, d.itemId ?? ''), module: d.module as ModuleId }, true);
        return;
      case 'back': navigate(view.snapshot().layer, null, true); return;
      case 'filter': view.setFilter(d.filterKey ?? '', d.filterValue ?? ''); return;
      case 'retry': if (d.module) void store.refresh([d.module as ModuleId]); return;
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
    if (event.key !== 'Escape') return;
    // Escape leaves the full map, then Jos (round 1, desktop F5); a modal dialog (the alerts sheet) closes on its own.
    if (mapFull) { event.preventDefault(); setMapView(false); return; }
    if (directory) { event.preventDefault(); toggleDirectory(false); focusWorkspace(view.snapshot().layer); }
  });
  // Input modality: a pointer tap never paints a keyboard focus ring around
  // the heading focus moves to; keyboard users keep every ring, and readers
  // still get the focus relocation.
  element.addEventListener('pointerdown', () => { element.dataset.modality = 'pointer'; }, true);
  element.addEventListener('keydown', (event) => {
    if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) element.dataset.modality = 'keyboard';
  }, true);

  // --- subscriptions and start ---------------------------------------------
  const stopView = view.subscribe(() => { render(); paintShell(); });
  const stopCity = cityStore.subscribe(() => { if(!disposed)requestRender(true); });
  // A batch can finish several modules in the same turn, and several turns in one frame: the latest combined
  // state is drawn once per frame, without delaying independent slow-source responses beyond it.
  const stopStore = store.subscribe(() => { if (!disposed) requestRender(true); });
  const stopTheme = deps.theme?.onChange(() => { if (!disposed) render(); });
  // The reader's stores: a saved change repaints the layer and, at the desk, refreshes its modules; a switch repaints the shell.
  const stopSaved = onChange(saved.subscribe, () => {
    render();
    if (surface() === 'desktop') continuePoll(refresh(), rearmPoll, 'dashboard saved refresh');
  });
  const stopNotify = onChange(notifyStore.subscribe, () => { render(); paintShell(); });
  const stopMapMode = onChange(mapMode.subscribe, () => { if (!disposed) render(); });
  const stopLineFocus = onChange(lineFocus.subscribe, () => { if (!disposed) render(); });
  const stopBikeLanes = onChange(bikeLanes.subscribe, () => { if (!disposed) render(); });
  const onMedia = (): void => {
    paintShell();
    render();
  };
  media?.addEventListener?.('change', onMedia);
  function restoreView(hash: string): void {
    if (disposed) return;
    const previous = view.snapshot().layer;
    // The entry Jos pushed carries its mark; every other entry closes Jos.
    directory = new URLSearchParams(hash.replace(/^#/, '')).get('jos') === '1';
    // A Back or Forward onto Jos's entry: the entry under it is the layer, so closing Jos can step back to it.
    josPushed = directory;
    view.restore(hash);
    const restored = view.snapshot();
    if (restored.layer !== 'u-pokretu' && mapFull) setMapView(false);
    updateTitle();
    paintShell();
    if (restored.layer !== previous || directory) continuePoll(refresh(), rearmPoll, 'dashboard history refresh');
  }
  const onPopState = (): void => { if (deps.location) restoreView(deps.location.hash); };
  const win = globalThis as unknown as { addEventListener?: Window['addEventListener']; removeEventListener?: Window['removeEventListener'] };
  if (deps.history && deps.location) win.addEventListener?.('popstate', onPopState);
  // The city's public catalogue and live stations from the first moment (core/city-store.ts): nothing waits for a code.
  void cityStore.start();
  // Offline and back, or an update waiting: the status line's marks, and the blocks that say why they are empty.
  const stopPwa = deps.pwa?.subscribe(() => { if (!disposed) { paintShell(); render(); } }) ?? ((): void => {});
  updateTitle();
  paintShell();
  // Sada's selection and sentence chunk is asked for at once, so it is in flight before the first draw (a phone
  // opening on Karta needs it for the sheet too); the page repaints when it lands (city/feed.ts).
  void loadSadaFeed().then((module) => {
    if (!module || disposed) return;
    render();
  });
  render();
  armPoll();
  armSlowPoll();
  continuePoll(refresh(), rearmPoll, 'dashboard first refresh');
  // Seen again after a while away (lane tab-return): every feed is asked at once instead of on its next beat, which a
  // hidden tab throttles and a locked phone never reaches; the maps re-seed on their own (motion/loop.ts) and the city
  // store asks for itself (core/city-store.ts).
  const stopReturn = watchPageReturn({
    show: (awayMs) => {
      if (disposed || awayMs <= RESYNC_GAP_MS) return;
      continuePoll(refresh(), rearmPoll, 'dashboard return refresh');
    },
  }, { now });

  return {
    element,
    selectLayer: (layer) => navigate(layer, null, false),
    activeLayer: () => view.snapshot().layer,
    restore: restoreView,
    destroy() {
      workspaceDisposals.forEach(fn=>fn());workspaceDisposals.clear();
      cityStore.destroy();
      disposed = true;
      stopReturn();
      stopPwa();
      stopPolls();
      if (slowFetchTimer !== null) { clearTimer(slowFetchTimer); slowFetchTimer = null; }
      stopView();
      stopCity();
      stopStore();
      stopTheme?.();
      stopSaved();
      stopNotify();
      stopMapMode();
      stopLineFocus();
      stopBikeLanes();
      media?.removeEventListener?.('change', onMedia);
      win.removeEventListener?.('popstate', onPopState);
      notifySheet.destroy();
      maps.destroy();
      boards.destroy();
      store.destroy();
      element.remove();
    },
  };
}
