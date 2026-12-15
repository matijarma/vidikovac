// The page's side of the service worker (rework 2026-12, plan W2 L10). It registers /sw.js once the page has loaded,
// says when a newer build is waiting, applies it only when the reader presses the update icon, and tracks whether
// the page is offline. Never an automatic reload: the one reload follows the press, on the controllerchange the
// press causes. The first worker claiming an open page changes the controller too, and reloads nothing.
//
// The worker reports transport status per resource; the browser’s own offline state is independent.
import { NET_MESSAGE, parseCacheTime, SKIP_WAITING } from '../sw/messages';
export { NET_MESSAGE, SKIP_WAITING } from '../sw/messages';
const SW_URL = '/sw.js';
/** A tab left open is asked about a new build this often, besides each return to the page. */
const UPDATE_EVERY_MS = 30 * 60_000;

export interface PwaView {
  /** No network: the browser says so, or the worker is serving cached copies. */
  offline: boolean;
  /** Optional cache-write time for a specifically identified answer; aggregate views omit it. */
  dataAt: number | null;
  /** A newer build is installed and waits for a press. */
  updateReady: boolean;
}

export interface SwClientView extends PwaView {
  browserOffline: boolean;
  /** Each stale/unavailable resource and the cache-write time it reported, if any. */
  staleResources: ReadonlyMap<string, number | null>;
  /** A controlling old worker reported an unattributable failure. */
  legacyStale: boolean;
}

interface WorkerLike {
  state: string;
  postMessage(message: unknown): void;
  addEventListener(type: 'statechange', cb: () => void): void;
}
interface RegistrationLike {
  waiting: WorkerLike | null;
  installing: WorkerLike | null;
  addEventListener(type: 'updatefound', cb: () => void): void;
  update(): Promise<unknown>;
}
export interface SwContainerLike {
  controller: unknown;
  register(url: string, options?: RegistrationOptions): Promise<RegistrationLike | undefined>;
  addEventListener(type: 'controllerchange' | 'message', cb: (event: { data?: unknown; source?: unknown }) => void): void;
}
interface EventSourceLike { addEventListener(type: string, cb: () => void): void }

export interface SwClientDeps {
  /** navigator.serviceWorker; null where the browser has none (or the page is not a secure context). */
  container: SwContainerLike | null;
  online: () => boolean;
  /** The window: load, online and offline. */
  win: EventSourceLike;
  doc: EventSourceLike & { readyState: string; visibilityState: string };
  reload: () => void;
  setInterval: (fn: () => void, ms: number) => unknown;
}

export interface SwClient {
  snapshot(): SwClientView;
  /** Every change of the view; returns the unsubscribe. */
  subscribe(cb: (view: SwClientView) => void): () => void;
  onUpdateWaiting(cb: () => void): () => void;
  onOfflineChange(cb: (offline: boolean, dataAt: number | null) => void): () => void;
  /** The press: the waiting worker takes over, and the page reloads once when it has. Nothing waiting, nothing. */
  applyUpdate(): void;
}

export function createSwClient(deps: SwClientDeps): SwClient {
  const listeners = new Set<(view: SwClientView) => void>();
  const staleResources = new Map<string, number | null>();
  let browserOffline = !deps.online(), legacyStale = false;
  let waiting: WorkerLike | null = null;
  let registration: RegistrationLike | null = null;
  let requestedWorker: WorkerLike | null = null;
  let reloaded = false;
  const container = deps.container;
  let controller = container?.controller;

  const view = (): SwClientView => ({
    offline: browserOffline || legacyStale || staleResources.size > 0,
    dataAt: null, updateReady: waiting !== null,
    browserOffline, legacyStale, staleResources: new Map(staleResources),
  });
  const emit = (): void => { const v = view(); for (const cb of [...listeners]) cb(v); };
  const subscribe = (cb: (v: SwClientView) => void): (() => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

  deps.win.addEventListener('online', () => { browserOffline = !deps.online(); emit(); });
  deps.win.addEventListener('offline', () => { browserOffline = !deps.online(); emit(); });

  function syncController(): boolean {
    if (controller === container?.controller) return false;
    controller = container?.controller;
    const wasStale = legacyStale || staleResources.size > 0;
    staleResources.clear();
    legacyStale = false;
    return wasStale;
  }

  if (container) {
    container.addEventListener('message', (event) => {
      const data = event.data as { type?: unknown; resource?: unknown; ok?: unknown; at?: unknown } | null | undefined;
      if (!data || data.type !== NET_MESSAGE || typeof data.ok !== 'boolean') return;
      if (!container.controller || event.source !== container.controller) return;
      let changed = syncController();
      if (typeof data.resource === 'string' && data.resource.length > 0) {
        if (data.ok) changed = staleResources.delete(data.resource) || changed;
        else {
          const at = parseCacheTime(data.at);
          if (staleResources.get(data.resource) !== at) { staleResources.set(data.resource, at); changed = true; }
        }
      } else if (data.resource === undefined && !data.ok && !legacyStale) {
        // An anonymous success cannot prove which anonymous answer recovered, even on an old worker.
        legacyStale = true;
        changed = true;
      }
      if (changed) emit();
    });
    container.addEventListener('controllerchange', () => {
      const changed = syncController();
      if (waiting !== null && waiting === controller) setWaiting(null);
      else if (changed) emit();
      if (requestedWorker === null || requestedWorker !== controller || reloaded) return;
      reloaded = true;
      deps.reload();
    });
  }

  function setWaiting(worker: WorkerLike | null): void {
    if (worker === waiting) return;
    waiting = worker;
    emit();
  }

  function watch(reg: RegistrationLike | undefined): void {
    // A blocked worker can resolve to nothing (Playwright's serviceWorkers: 'block' does): no worker, then.
    if (!reg) return;
    registration = reg;
    // A worker already waiting from an earlier visit: the update is ready now.
    if (reg.waiting && container?.controller) setWaiting(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const next = reg.installing;
      if (!next) return;
      next.addEventListener('statechange', () => {
        // Installed behind a worker in control: an update. Installed with nothing in control: the first install,
        // which takes the page over by itself (sw.ts clients.claim) and is no update.
        if (next.state === 'installed' && container?.controller) setWaiting(reg.waiting ?? next);
      });
    });
  }

  const check = (): void => { if (deps.doc.visibilityState === 'visible') void registration?.update().catch(() => {}); };

  function register(): void {
    if (!container) return;
    container.register(SW_URL, { scope: '/' }).then(watch, () => { /* refused (private mode, blocked): the page runs as a page */ });
    deps.doc.addEventListener('visibilitychange', () => { if (deps.doc.visibilityState === 'visible') check(); });
    deps.setInterval(check, UPDATE_EVERY_MS);
  }

  // After the load event, so the worker's precache never competes with the first answer.
  if (deps.doc.readyState === 'complete') register();
  else deps.win.addEventListener('load', register);

  return {
    snapshot: view,
    subscribe,
    onUpdateWaiting(cb) {
      let told = false;
      const fire = (v: PwaView): void => {
        if (v.updateReady && !told) { told = true; cb(); }
        if (!v.updateReady) told = false;
      };
      fire(view());
      return subscribe(fire);
    },
    onOfflineChange(cb) {
      let last: boolean | null = null;
      const fire = (v: PwaView): void => { if (v.offline !== last) { last = v.offline; cb(v.offline, v.dataAt); } };
      fire(view());
      return subscribe(fire);
    },
    applyUpdate() {
      if (!waiting || requestedWorker === waiting) return;
      requestedWorker = waiting;
      waiting.postMessage({ type: SKIP_WAITING });
    },
  };
}
/** The browser's own client: navigator.serviceWorker and the real window, document and location. */
export function startServiceWorker(): SwClient {
  const container = typeof navigator !== 'undefined' && 'serviceWorker' in navigator && globalThis.isSecureContext
    ? navigator.serviceWorker as unknown as SwContainerLike
    : null;
  return createSwClient({
    container,
    online: () => navigator.onLine !== false,
    win: window,
    doc: document,
    reload: () => location.reload(),
    setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  });
}
