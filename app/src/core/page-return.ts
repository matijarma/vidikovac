// One foreground return per absence, including a back-forward cache restore. Multiple consumers
// listen here; each decides whether that absence warrants new data or a fresh render.

/** Where the lifecycle events come from: the page's own document and window by default, any pair in a test. */
export interface PageLifecycle {
  doc?: { readonly visibilityState?: string; readonly hidden?: boolean; addEventListener?(type: string, fn: () => void): void; removeEventListener?(type: string, fn: () => void): void } | null;
  win?: { addEventListener?(type: string, fn: (event: { persisted?: boolean }) => void): void; removeEventListener?(type: string, fn: (event: { persisted?: boolean }) => void): void } | null;
  now?: () => number;
}

export interface PageReturnHandlers {
  hide?(): void;
  /** The page is in view again after `awayMs` (Infinity for a bfcache restore). */
  show(awayMs: number): void;
}

const pageDocument = (doc: PageLifecycle['doc']) => doc === undefined ? (typeof document === 'undefined' ? null : document) : doc;

export function isPageHidden(doc?: PageLifecycle['doc']): boolean {
  const current = pageDocument(doc);
  return current?.visibilityState === undefined ? current?.hidden === true : current.visibilityState === 'hidden';
}

/** An initially hidden page is tracked, but does not get a synthetic hide callback. */
export function watchPageReturn(handlers: PageReturnHandlers, lifecycle: PageLifecycle = {}): () => void {
  const doc = pageDocument(lifecycle.doc);
  const win = lifecycle.win === undefined ? (typeof window === 'undefined' ? null : window) : lifecycle.win;
  const now = lifecycle.now ?? Date.now;
  const managesHide = handlers.hide !== undefined;
  let hiddenAt: number | null = isPageHidden(doc) ? now() : null;
  let cachedDeparture = false, restoredWhileHidden = false, awaitingPairedPageShow = false;
  let justReturned = false;
  const hide = (): void => {
    if (hiddenAt !== null) return;
    hiddenAt = now();
    justReturned = awaitingPairedPageShow = false;
    handlers.hide?.();
  };
  const show = (away: number): void => {
    hiddenAt = null;
    cachedDeparture = restoredWhileHidden = false;
    handlers.show(away);
  };
  const onVisibility = (): void => {
    if (isPageHidden(doc)) { hide(); return; }
    if (hiddenAt === null) return;
    const restored = cachedDeparture || restoredWhileHidden;
    awaitingPairedPageShow = cachedDeparture && !restoredWhileHidden;
    if (managesHide) {
      justReturned = true;
      queueMicrotask(() => { justReturned = false; });
    }
    show(restored ? Infinity : Math.max(0, now() - hiddenAt));
  };
  const onPageHide = (event: { persisted?: boolean }): void => {
    cachedDeparture = event.persisted === true;
    hide();
  };
  const onPageShow = (event: { persisted?: boolean }): void => {
    if (!event.persisted) { justReturned = awaitingPairedPageShow = false; return; }
    if (isPageHidden(doc)) { hide(); restoredWhileHidden = true; return; }
    if (awaitingPairedPageShow || justReturned) { awaitingPairedPageShow = false; return; }
    show(Infinity);
  };
  // Lifecycle owners need pagehide to suspend even without a hidden event and to pair bfcache
  // events across tasks. Show-only consumers (such as the animation loop) keep two listeners.
  doc?.addEventListener?.('visibilitychange', onVisibility);
  if (managesHide) win?.addEventListener?.('pagehide', onPageHide);
  win?.addEventListener?.('pageshow', onPageShow);
  return () => {
    doc?.removeEventListener?.('visibilitychange', onVisibility);
    if (managesHide) win?.removeEventListener?.('pagehide', onPageHide);
    win?.removeEventListener?.('pageshow', onPageShow);
  };
}
