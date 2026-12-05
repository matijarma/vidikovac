// The page's side of the service worker (rework 2026-12, plan W2 L10). It registers /sw.js once the page has loaded,
// says when a newer build is waiting, applies it only when the reader presses the update icon, and tracks whether
// the page is offline. Never an automatic reload: the one reload follows the press, on the controllerchange the
// press causes. The first worker claiming an open page changes the controller too, and reloads nothing.
//
// Offline is the browser's own word (navigator.onLine) or the worker's: while it answers the live routes from its
// cache it posts NET_MESSAGE with ok:false and the time of the copy, and ok:true once the network answers again.

/** The message the worker posts after each live request (sw.ts). */
export const NET_MESSAGE = 'kajima-net';
export const SKIP_WAITING = 'SKIP_WAITING';
const SW_URL = '/sw.js';
/** A tab left open is asked about a new build this often, besides each return to the page. */
const UPDATE_EVERY_MS = 30 * 60_000;

export interface PwaView {
  /** No network: the browser says so, or the worker is serving cached copies. */
  offline: boolean;
  /** When the data on screen was last live, as the worker's cached copy says; null when unknown. */
  dataAt: number | null;
  /** A newer build is installed and waits for a press. */
  updateReady: boolean;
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
  addEventListener(type: 'controllerchange' | 'message', cb: (event: { data?: unknown }) => void): void;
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
  snapshot(): PwaView;
  /** Every change of the view; returns the unsubscribe. */
  subscribe(cb: (view: PwaView) => void): () => void;
  onUpdateWaiting(cb: () => void): () => void;
  onOfflineChange(cb: (offline: boolean, dataAt: number | null) => void): () => void;
  /** The press: the waiting worker takes over, and the page reloads once when it has. Nothing waiting, nothing. */
  applyUpdate(): void;
}

export function createSwClient(deps: SwClientDeps): SwClient {
  const listeners = new Set<(view: PwaView) => void>();
  let browserOffline = !deps.online();
  let workerStale = false;
  let dataAt: number | null = null;
  let waiting: WorkerLike | null = null;
  let registration: RegistrationLike | null = null;
  let reloadOnTakeover = false;
  let reloaded = false;

  const view = (): PwaView => ({ offline: browserOffline || workerStale, dataAt, updateReady: waiting !== null });
  const emit = (): void => { const v = view(); for (const cb of [...listeners]) cb(v); };
  const subscribe = (cb: (v: PwaView) => void): (() => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

  deps.win.addEventListener('online', () => { browserOffline = !deps.online(); emit(); });
  deps.win.addEventListener('offline', () => { browserOffline = !deps.online(); emit(); });

  const container = deps.container;
  if (container) {
    container.addEventListener('message', (event) => {
      const data = event.data as { type?: unknown; ok?: unknown; at?: unknown } | null | undefined;
      if (!data || data.type !== NET_MESSAGE || typeof data.ok !== 'boolean') return;
      const stale = !data.ok;
      const at = typeof data.at === 'string' ? Date.parse(data.at) : NaN;
      const nextAt = stale && Number.isFinite(at) ? Math.max(at, dataAt ?? 0) : stale ? dataAt : null;
      if (stale === workerStale && nextAt === dataAt) return;
      workerStale = stale;
      dataAt = nextAt;
      emit();
    });
    container.addEventListener('controllerchange', () => {
      if (!reloadOnTakeover || reloaded) return;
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

  const check = (): void => { void registration?.update().catch(() => {}); };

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
      if (!waiting) return;
      reloadOnTakeover = true;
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
