// The optional first-party page-engagement collector (shared/engagement.ts is
// the contract; worker/routes/engagement.ts and MetricsDO.recordEngagement are
// the server). Per document it can say two facts to the Worker, once each:
//   visible  (page_visible) this document was in the foreground for
//            ENGAGEMENT_VISIBLE_MS (ten seconds), counted cumulatively, only
//            after the collector started and only while the surface was active;
//   engaged  (page_engaged) the same, plus at least one trusted activation
//            (the browser's own user activation: a click, a tap or a key, not a
//            scroll) while the surface was active and in view. The server
//            counts an `engaged` as `visible` too when that was not sent yet.
// Nothing else leaves the page: no key, target, text, scroll position, query,
// hash, referrer or coordinates. The token lives in this module's memory only;
// nothing is written to cookies or storage. It is not a visitor identifier, a
// visit length, or proof that a person was there.
//
// The token. Asked for only once the document is first in the foreground (a
// page opened in a background tab, or prerendered, asks for nothing until it is
// seen). The server signs it for at most ENGAGEMENT_TOKEN_TTL_MS and refuses an
// event before its notBefore (ten seconds after issue) or after its expiry, and
// counts each milestone of a token once. A token that expires before any event
// was sent on it (a glance, then a long time in the background) may be replaced
// on the next foreground, at most ENGAGEMENT_MAX_TOKENS per document; once an
// event has been sent on a token it is never replaced, so a document can never
// be counted twice.
//
// Foreground time is measured on the monotonic clock (performance.now). The
// browser's own visibility history (performance entries of type
// 'visibility-state') narrows what this module observed itself, clipped to the
// intervals after start while the surface was active; where that history is
// missing, only the visible intervals this module saw after it started count.
// Time since navigation is never credited.
//
// Failures are silent and bounded: a network failure, a timeout, a 5xx or a 425
// (the server's clock not yet at notBefore) is tried again at most twice with
// the same body; any other refusal, and a 204 at start (an excluded context),
// ends the collector for the document.
import {
  ENGAGEMENT_BODY_MAX_BYTES,
  ENGAGEMENT_EVENT_PATH,
  ENGAGEMENT_START_PATH,
  ENGAGEMENT_TOKEN_TTL_MS,
  ENGAGEMENT_VISIBLE_MS,
  isEngagementSurface,
  type EngagementEventRequest,
  type EngagementMilestone,
  type EngagementStartRequest,
  type EngagementStartResponse,
  type EngagementSurface,
} from '../../shared/engagement';

/** Each network call gives up after this long; the outcome counts as a transient failure. */
export const ENGAGEMENT_REQUEST_TIMEOUT_MS = 10_000;
/** Waits before the first and second (and last) retry of the same request. */
export const ENGAGEMENT_RETRY_DELAYS_MS: readonly number[] = [1_000, 4_000];
/** Tokens one document may hold in turn; only a token no event was ever sent on is replaced. */
export const ENGAGEMENT_MAX_TOKENS = 3;
/** A page that flips its visibility more often than this before qualifying stops counting. */
const MAX_SEGMENTS = 256;
// The same words as core/dev-mode.ts (DEV_FLAG, DEV_STORAGE_KEY), read here without importing that module
// and its session graph into the light pages; test/app/engagement.test.ts pins them equal.
export const ENGAGEMENT_DEV_FLAG = 'DEV';
export const ENGAGEMENT_DEV_STORAGE_KEY = 'kajima:dev';
/** `?ugradeno=1`: an embedded copy of a page (the framed /statistika/ inside /prijava/), part of its host, never a count. */
export const ENGAGEMENT_EMBED_PARAM = 'ugradeno';
/** The production observer's user-agent mark (scripts/observe-production.mjs USER_AGENT_SUFFIX). */
export const ENGAGEMENT_MONITOR_MARK = 'kajima-observer/';

type Listener = (event: never) => void;
interface ListenerTarget {
  addEventListener(type: string, listener: Listener, options?: boolean | AddEventListenerOptions): void;
  removeEventListener(type: string, listener: Listener, options?: boolean | EventListenerOptions): void;
}

export interface EngagementDocument extends ListenerTarget {
  readonly visibilityState?: string;
  readonly prerendering?: boolean;
  readonly documentElement?: { readonly dataset?: Record<string, string | undefined> } | null;
}

export interface EngagementNavigator {
  readonly doNotTrack?: string | null;
  readonly globalPrivacyControl?: boolean;
  readonly webdriver?: boolean;
  readonly userAgent?: string;
  /** The User Activation API: whether this document has transient activation right now. */
  readonly userActivation?: { readonly isActive?: boolean } | null;
}

export interface EngagementWindow extends ListenerTarget {
  readonly self?: unknown;
  readonly top?: unknown;
  readonly location?: { readonly protocol?: string; readonly search?: string; readonly pathname?: string };
  readonly navigator?: EngagementNavigator;
  readonly doNotTrack?: string | null;
  readonly sessionStorage?: Pick<Storage, 'getItem'> | null;
}

export interface VisibilityHistoryEntry {
  readonly name: string;
  readonly startTime: number;
}

export interface EngagementEnv {
  window: EngagementWindow;
  document: EngagementDocument;
  fetch: (input: string, init: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;
  /** Monotonic milliseconds on the same timeline as the visibility history (performance.now in a browser). */
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  /** The browser's visibility-state entries in time order, or null where the browser keeps none. */
  visibilityHistory?: () => readonly VisibilityHistoryEntry[] | null;
  createAbortController?: () => AbortController | null;
}

export interface EngagementOptions {
  surface: EngagementSurface;
  /** /d/ only: the session's existing data token, sent as a Bearer on the start request and never on an event. */
  bearer?: string | null;
  /** Whether the surface counts from the start (default true). */
  active?: boolean;
  /**
   * When the collector begins: at once (`load`, the default), or at the first trusted activation (`activation`), for
   * a surface a screen may show with nobody in front of it (the kiosk's setup wizard). Before that it asks nothing and
   * counts nothing.
   */
  startOn?: 'load' | 'activation';
}

export type EngagementStatus = 'excluded' | 'waiting' | 'starting' | 'running' | 'done' | 'stopped';

export interface EngagementHandle {
  /** Pause (false) or resume (true) qualification while a /d/ session is reconnecting. */
  setActive(active: boolean): void;
  /** Ends the collector for this document; nothing restarts it. */
  stop(): void;
  status(): EngagementStatus;
}

const collectors = new WeakMap<object, EngagementHandle>();

const EXCLUDED: EngagementHandle = { setActive() {}, stop() {}, status: () => 'excluded' };

/**
 * The document's one collector. A second call (a remount, a locale switch, a
 * reconnect) returns the first call's handle unchanged: it never starts again,
 * never mints a second token and never resets what was counted.
 */
export function startEngagement(options: EngagementOptions, env: EngagementEnv | null = browserEnv()): EngagementHandle {
  try {
    if (!env) return EXCLUDED;
    const existing = collectors.get(env.document);
    if (existing) return existing;
    const handle = excluded(options, env) ? EXCLUDED : createCollector(options, env);
    collectors.set(env.document, handle);
    return handle;
  } catch {
    return EXCLUDED;
  }
}

/** The surface of a prose page served by entries/static.ts, from its path; null for any other path. */
export function staticPageSurface(pathname: string): EngagementSurface | null {
  const path = pathname.replace(/\/index\.html$/, '').replace(/\/+$/, '');
  if (path === '/izvori') return 'sources';
  if (path === '/privatnost') return 'privacy';
  if (path === '/pristupacnost') return 'accessibility';
  return null;
}

/** The session surface the /d/ entry hands over: only the subscriptions and the snapshot this needs. */
export interface EngagementSession {
  onJoined(listener: (snapshot: { phase: string; dataToken: string | null }) => void): () => void;
  onClose(listener: (code: number) => void): () => void;
  onExpired(listener: () => void): () => void;
  onError(listener: (error: string) => void): () => void;
  snapshot(): { phase: string };
}

/**
 * /d/: starts only once the room has authenticated this tab (onJoined), with the
 * data token the session already holds; counts only while the session is live;
 * a reconnect resumes the same collector; expiry or a closed session ends it.
 * The session's own counters (panel_open, export) are untouched by this.
 */
export function watchSessionEngagement(session: EngagementSession, start: (options: EngagementOptions) => EngagementHandle = (o) => startEngagement(o)): () => void {
  let handle: EngagementHandle | null = null;
  let ended = false;
  const offs: (() => void)[] = [];
  const end = (): void => {
    if (ended) return;
    ended = true;
    handle?.stop();
    for (const off of offs.splice(0)) { try { off(); } catch { /* already gone */ } }
  };
  try {
    offs.push(session.onJoined((snapshot) => {
      if (ended || snapshot.phase !== 'live' || typeof snapshot.dataToken !== 'string' || !snapshot.dataToken) return;
      handle ??= start({ surface: 'dashboard', bearer: snapshot.dataToken });
      handle.setActive(true);
    }));
    offs.push(session.onClose(() => {
      if (session.snapshot().phase === 'connecting') handle?.setActive(false);
      else end();
    }));
    offs.push(session.onExpired(end));
    offs.push(session.onError(() => {
      const phase = session.snapshot().phase;
      if (phase === 'closed' || phase === 'expired') end();
    }));
  } catch {
    // A session without these hooks (an older bundle, a test double) is simply not counted.
    end();
  }
  return end;
}

/**
 * /kiosk/: the setup wizard alone is a surface, and only once somebody uses it.
 * The collector is created the first time the phase is 'setup' and waits there
 * for a trusted activation (a screen showing the wizard to an empty room is not
 * a visitor); it ends for good when the screen starts running (invitation,
 * paired, a notice), and a later return to setup cannot restart it. A screen
 * running on its credentials never reaches 'setup' unless a person presses
 * start-over on it.
 */
export function kioskSetupEngagement(start: (options: EngagementOptions) => EngagementHandle = (o) => startEngagement(o)): (phase: string) => void {
  let handle: EngagementHandle | null = null;
  let ended = false;
  return (phase) => {
    try {
      if (ended) return;
      if (phase === 'setup') {
        handle ??= start({ surface: 'kiosk-setup', startOn: 'activation' });
        handle.setActive(true);
      } else if (handle !== null) {
        ended = true;
        handle.stop();
      }
    } catch { /* optional */ }
  };
}

// --- Exclusions ----------------------------------------------------------------

function excluded(options: EngagementOptions, env: EngagementEnv): boolean {
  if (!isEngagementSurface(options.surface)) return true;
  // /d/ counts only an authenticated session; every other surface is public and sends no credential of its own.
  if (options.surface === 'dashboard' ? !(typeof options.bearer === 'string' && options.bearer.length > 0) : options.bearer != null) return true;
  const { window: win, document: doc } = env;
  if (typeof doc.visibilityState !== 'string') return true;
  const protocol = win.location?.protocol;
  if (protocol !== 'https:' && protocol !== 'http:') return true;
  // These surfaces are explicitly outside collection, even if a future shared
  // entry accidentally calls the collector with a permitted surface name.
  if (/^\/(?:stats|dev|hitno|open)(?:\/|$)/.test(win.location?.pathname ?? '')) return true;
  if (embedded(win)) return true;
  const nav: EngagementNavigator = win.navigator ?? {};
  if (nav.webdriver === true) return true;
  if (typeof nav.userAgent === 'string' && nav.userAgent.includes(ENGAGEMENT_MONITOR_MARK)) return true;
  if (nav.globalPrivacyControl === true) return true;
  if (isDoNotTrack(nav.doNotTrack) || isDoNotTrack(win.doNotTrack)) return true;
  return isDev(win, doc);
}

/** An embedded copy: `?ugradeno=1` in the address, or any document inside another page's frame. */
function embedded(win: EngagementWindow): boolean {
  try {
    if (new URLSearchParams(win.location?.search ?? '').get(ENGAGEMENT_EMBED_PARAM) === '1') return true;
  } catch { return true; }
  try {
    if (!('top' in win) || !('self' in win)) return false;
    return win.self !== win.top;
  } catch {
    return true;
  }
}

function isDoNotTrack(value: string | null | undefined): boolean {
  return value === '1' || value === 'yes';
}

/** DEV is read, never written: the query key, the tab's remembered flag, or the mark a DEV page carries. */
function isDev(win: EngagementWindow, doc: EngagementDocument): boolean {
  try {
    if (new URLSearchParams(win.location?.search ?? '').has(ENGAGEMENT_DEV_FLAG)) return true;
  } catch { return true; }
  if (doc.documentElement?.dataset?.dev === '1') return true;
  try {
    return win.sessionStorage?.getItem(ENGAGEMENT_DEV_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

// --- Trusted activation ------------------------------------------------------------

/** The fields of an input event this reads, locally only: none of them is ever sent. */
export interface ActivationEvent {
  readonly isTrusted?: boolean;
  readonly type?: string;
  readonly key?: string;
  readonly pointerType?: string;
}

/** HTML's activation-triggering input events: a key, a mouse press, the end of a tap. A scroll gesture is none of them. */
const ACTIVATION_EVENTS = ['keydown', 'mousedown', 'pointerdown', 'pointerup', 'touchend'] as const;

/**
 * Whether `event` is a trusted user activation. A synthetic event (isTrusted false) never is. Where the browser has the
 * User Activation API it decides (it sets transient activation before such an event is dispatched); elsewhere HTML's
 * list of activation-triggering events stands in: a key other than Escape, a mouse press, a non-mouse pointer release
 * or the end of a touch.
 */
export function isTrustedActivation(event: ActivationEvent | null | undefined, nav: EngagementNavigator | undefined): boolean {
  if (!event || event.isTrusted !== true) return false;
  try {
    const state = nav?.userActivation;
    if (state && typeof state.isActive === 'boolean') return state.isActive;
  } catch { /* fall back to the event's own kind */ }
  switch (event.type) {
    case 'keydown': return event.key !== 'Escape';
    case 'mousedown':
    case 'touchend': return true;
    case 'pointerdown': return event.pointerType === 'mouse';
    case 'pointerup': return event.pointerType !== 'mouse';
    default: return false;
  }
}

// --- The collector ---------------------------------------------------------------

type Outcome<T> = { kind: 'ok'; value: T } | { kind: 'transient' } | { kind: 'refused'; status: number };
type TimerName = 'check' | 'retry' | 'expiry';

const CAPTURE: AddEventListenerOptions = { capture: true, passive: true };

function createCollector(options: EngagementOptions, env: EngagementEnv): EngagementHandle {
  const { window: win, document: doc } = env;
  const surface = options.surface;
  // Kept until a token is issued (a retried start needs it again), then dropped; never sent on an event.
  let bearer: string | null = options.surface === 'dashboard' ? options.bearer ?? null : null;
  const startOn = options.startOn === 'activation' ? 'activation' : 'load';

  let status: EngagementStatus = 'waiting';
  let active = options.active ?? true;
  let initialized = false;
  let visible = false;
  let segmentStart: number | null = null;
  const segments: [number, number][] = [];
  let foregroundReached = false;
  let armedForeground = -1;

  let token: string | null = null;
  let tokens = 0;
  let notBeforeAt = Infinity;
  let expiresAt = -Infinity;
  let interacted = false;
  let visibleSent = false;
  let engagedSent = false;
  /** Whether any event was ever sent for this document: from then on its token is never replaced. */
  let eventSent = false;
  let inflight: EngagementMilestone | null = null;
  let attempts = 0;
  let startAttempts = 0;
  let startController: AbortController | null = null;

  const timers: Record<TimerName, unknown> = { check: null, retry: null, expiry: null };
  const listening = { lifecycle: false, interaction: false, prerender: false };

  function arm(name: TimerName, ms: number, fn: () => void): void {
    disarm(name);
    // Browser timers round delays to whole milliseconds. Rounding a remaining
    // fraction down can fire at the same timestamp and trip the no-progress
    // guard just before qualification, leaving only the expiry timer alive.
    timers[name] = env.setTimeout(() => { timers[name] = null; if (!finished()) fn(); }, Math.max(1, Math.ceil(ms)));
  }
  function disarm(name: TimerName): void {
    if (timers[name] !== null) { env.clearTimeout(timers[name]); timers[name] = null; }
  }
  const finished = (): boolean => status === 'done' || status === 'stopped';

  // --- Foreground time --------------------------------------------------------
  function history(): readonly VisibilityHistoryEntry[] | null {
    try {
      const entries = env.visibilityHistory?.() ?? null;
      return entries && entries.length > 0 ? entries : null;
    } catch {
      return null;
    }
  }
  /** Visible milliseconds of [from, to] by the browser's record: an instant before its first entry is not credited. */
  function visibleWithin(entries: readonly VisibilityHistoryEntry[], from: number, to: number): number {
    let total = 0;
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i]!.name !== 'visible') continue;
      const start = Math.max(from, entries[i]!.startTime);
      const end = Math.min(to, entries[i + 1]?.startTime ?? Infinity);
      if (end > start) total += end - start;
    }
    return total;
  }
  function foreground(now: number): number {
    const entries = history();
    let total = 0;
    const all = segmentStart === null ? segments : [...segments, [segmentStart, now] as [number, number]];
    for (const [from, to] of all) total += entries ? visibleWithin(entries, from, to) : Math.max(0, to - from);
    return total;
  }
  function closeSegment(now: number): void {
    if (segmentStart === null) return;
    if (now > segmentStart) segments.push([segmentStart, now]);
    segmentStart = null;
    if (segments.length > MAX_SEGMENTS) stop();
  }
  /** Opens or closes the counting interval after any change of state, then decides what can happen next. */
  function sync(): void {
    if (finished() || !initialized) return;
    const now = env.now();
    const counting = active && visible && !foregroundReached;
    if (counting && segmentStart === null) { segmentStart = now; armedForeground = -1; }
    if (!counting) closeSegment(now);
    evaluate(false);
  }

  function evaluate(fromTimer: boolean): void {
    if (finished() || !initialized) return;
    disarm('check');
    const now = env.now();
    if (token !== null && now >= expiresAt) {
      expire();
      if (finished()) return;
    }
    // The first token is asked for only once the document is seen; a replacement likewise.
    if (status === 'waiting' && active && visible) begin();
    if (finished()) return;
    if (!foregroundReached) {
      const fg = foreground(now);
      if (fg >= ENGAGEMENT_VISIBLE_MS) {
        foregroundReached = true;
        closeSegment(now);
        if (finished()) return;
      } else {
        // The browser's record can lag what this module saw; a check that found no progress waits for the next change.
        if (segmentStart !== null && !(fromTimer && fg <= armedForeground)) {
          armedForeground = fg;
          arm('check', ENGAGEMENT_VISIBLE_MS - fg, () => evaluate(true));
        }
        return;
      }
    }
    if (token === null || inflight !== null) return;
    if (now < notBeforeAt) { arm('check', notBeforeAt - now, () => evaluate(true)); return; }
    if (interacted && !engagedSent) { send('engaged'); return; }
    if (!visibleSent) send('visible');
  }

  /**
   * The token has expired. One that never carried an event is dropped and the collector waits for the next foreground
   * to ask for another (a public surface only, at most ENGAGEMENT_MAX_TOKENS); otherwise the collector ends.
   */
  function expire(): void {
    disarm('expiry');
    disarm('retry');
    token = null;
    notBeforeAt = Infinity;
    expiresAt = -Infinity;
    if (eventSent || surface === 'dashboard' || tokens >= ENGAGEMENT_MAX_TOKENS) { stop(); return; }
    status = 'waiting';
  }

  // --- Network ------------------------------------------------------------------
  function request<T>(path: string, body: string, extra: { headers?: Record<string, string>; keepalive?: boolean }, read: (response: Pick<Response, 'ok' | 'status' | 'json'>) => Promise<T> | T): Promise<Outcome<T>> {
    return new Promise((resolve) => {
      let settled = false;
      let controller: AbortController | null = null;
      try { controller = env.createAbortController ? env.createAbortController() : typeof AbortController === 'function' ? new AbortController() : null; } catch { controller = null; }
      if (path === ENGAGEMENT_START_PATH) startController = controller;
      const timer = env.setTimeout(() => { try { controller?.abort(); } catch { /* ignore */ } done({ kind: 'transient' }); }, ENGAGEMENT_REQUEST_TIMEOUT_MS);
      function done(outcome: Outcome<T>): void {
        if (settled) return;
        settled = true;
        env.clearTimeout(timer);
        resolve(outcome);
      }
      // Relative paths keep these requests on this origin. Use ordinary fetch
      // metadata; browser checks require this origin in Origin and no Referer.
      // Low priority: a count never competes with what the page itself loads.
      const init: RequestInit = {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...extra.headers },
        body,
        credentials: 'same-origin',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        redirect: 'error',
        priority: 'low',
        ...(extra.keepalive ? { keepalive: true } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      };
      let pending: Promise<Pick<Response, 'ok' | 'status' | 'json'>>;
      try { pending = env.fetch(path, init); } catch { done({ kind: 'transient' }); return; }
      Promise.resolve(pending).then(async (response) => {
        // 425: the server's clock has not reached notBefore yet (clocks differ by milliseconds); worth one more try.
        if (response.status >= 500 || response.status === 425) { done({ kind: 'transient' }); return; }
        if (!response.ok) { done({ kind: 'refused', status: response.status }); return; }
        try { done({ kind: 'ok', value: await read(response) }); } catch { done({ kind: 'refused', status: response.status }); }
      }, () => done({ kind: 'transient' }));
    });
  }

  /** The wait before retry number `attempt` (from 0) of a transient failure, or null once the cap is reached. */
  function retryDelay(attempt: number): number | null {
    return attempt < ENGAGEMENT_RETRY_DELAYS_MS.length ? ENGAGEMENT_RETRY_DELAYS_MS[attempt]! : null;
  }

  function begin(): void {
    status = 'starting';
    const payload: EngagementStartRequest = { surface };
    const headers = bearer ? { authorization: `Bearer ${bearer}` } : undefined;
    const sentAt = env.now();
    void request(ENGAGEMENT_START_PATH, JSON.stringify(payload), { ...(headers ? { headers } : {}) }, async (response) => (response.status === 204 ? null : parseStart(await response.json())))
      .then((outcome) => {
        startController = null;
        if (finished()) return;
        if (outcome.kind === 'transient') {
          const delay = retryDelay(startAttempts);
          if (delay === null) { stop(); return; }
          startAttempts += 1;
          arm('retry', delay, begin);
          return;
        }
        // 204 (an excluded context), a refusal or an unreadable answer: no token for this document, ever.
        if (outcome.kind !== 'ok' || outcome.value === null) { stop(); return; }
        const answer = outcome.value;
        const receivedAt = env.now();
        bearer = null;
        startAttempts = 0;
        tokens += 1;
        token = answer.token;
        // The server's wait starts no earlier than the answer reached the page; its expiry no later than the request left it.
        notBeforeAt = receivedAt + Math.max(0, answer.notBefore - answer.serverNow);
        expiresAt = sentAt + Math.min(answer.expiresAt - answer.serverNow, ENGAGEMENT_TOKEN_TTL_MS);
        status = 'running';
        arm('expiry', expiresAt - receivedAt, () => evaluate(false));
        evaluate(false);
      });
  }

  function send(milestone: EngagementMilestone): void {
    if (token === null) return;
    const payload: EngagementEventRequest = { token, milestone };
    const body = JSON.stringify(payload);
    if (utf8Length(body) > ENGAGEMENT_BODY_MAX_BYTES) { stop(); return; }
    inflight = milestone;
    eventSent = true;
    void request(ENGAGEMENT_EVENT_PATH, body, { keepalive: true }, () => true).then((outcome) => {
      if (finished()) return;
      if (outcome.kind === 'ok') {
        inflight = null;
        attempts = 0;
        if (milestone === 'engaged') { engagedSent = true; visibleSent = true; finish(); return; }
        visibleSent = true;
        evaluate(false);
        return;
      }
      // Only a network failure, a timeout, a 5xx or a 425 is tried again, twice at most, with the same token; a
      // refusal ends it.
      const delay = outcome.kind === 'transient' ? retryDelay(attempts) : null;
      if (delay !== null && env.now() < expiresAt) {
        attempts += 1;
        arm('retry', delay, () => {
          if (env.now() >= expiresAt) { stop(); return; }
          send(milestone);
        });
        return;
      }
      stop();
    });
  }

  // --- Listeners ----------------------------------------------------------------
  const onVisibility = (): void => { visible = doc.visibilityState === 'visible'; sync(); };
  const onPageShow = (): void => { visible = doc.visibilityState === 'visible'; sync(); };
  const onPageHide = (event: { persisted?: boolean }): void => {
    // Into the back/forward cache: a pause, the state kept. Anything else is the end of this document.
    if (event?.persisted) { visible = false; sync(); return; }
    stop();
  };
  const onInteraction = (event: ActivationEvent): void => {
    if (!isTrustedActivation(event, win.navigator)) return;
    if (!active || doc.visibilityState !== 'visible') return;
    interacted = true;
    removeInteraction();
    // A surface that begins at the first activation begins now; any other one was already running.
    if (!initialized) { init(); return; }
    evaluate(false);
  };
  const onPrerenderingChange = (): void => {
    if (doc.prerendering) return;
    removePrerender();
    ready();
  };

  function addLifecycle(): void {
    doc.addEventListener('visibilitychange', onVisibility as Listener);
    win.addEventListener('pageshow', onPageShow as Listener);
    win.addEventListener('pagehide', onPageHide as Listener);
    listening.lifecycle = true;
  }
  function removeLifecycle(): void {
    if (!listening.lifecycle) return;
    listening.lifecycle = false;
    doc.removeEventListener('visibilitychange', onVisibility as Listener);
    win.removeEventListener('pageshow', onPageShow as Listener);
    win.removeEventListener('pagehide', onPageHide as Listener);
  }
  function addInteraction(): void {
    if (listening.interaction) return;
    for (const type of ACTIVATION_EVENTS) win.addEventListener(type, onInteraction as Listener, CAPTURE);
    listening.interaction = true;
  }
  function removeInteraction(): void {
    if (!listening.interaction) return;
    listening.interaction = false;
    for (const type of ACTIVATION_EVENTS) win.removeEventListener(type, onInteraction as Listener, CAPTURE);
  }
  function removePrerender(): void {
    if (!listening.prerender) return;
    listening.prerender = false;
    doc.removeEventListener('prerenderingchange', onPrerenderingChange as Listener);
  }

  /** The document is really open: begin now, or wait for the first activation where the surface asks for it. */
  function ready(): void {
    if (finished()) return;
    if (startOn === 'activation') addInteraction();
    else init();
  }

  function init(): void {
    if (initialized || finished()) return;
    initialized = true;
    visible = doc.visibilityState === 'visible';
    addLifecycle();
    if (!interacted) addInteraction();
    sync();
  }

  function teardown(): void {
    for (const name of Object.keys(timers) as TimerName[]) disarm(name);
    removeLifecycle();
    removeInteraction();
    removePrerender();
    if (segmentStart !== null) segmentStart = null;
    token = null;
    bearer = null;
  }
  function finish(): void {
    if (finished()) return;
    status = 'done';
    teardown();
  }
  function stop(): void {
    if (finished()) return;
    status = 'stopped';
    try { startController?.abort(); } catch { /* ignore */ }
    startController = null;
    teardown();
  }

  // A prerendered page starts nothing until the person actually opens it.
  if (doc.prerendering === true) {
    doc.addEventListener('prerenderingchange', onPrerenderingChange as Listener);
    listening.prerender = true;
  } else {
    ready();
  }

  return {
    setActive(next: boolean) {
      if (finished() || active === next) return;
      active = next;
      sync();
    },
    stop,
    status: () => status,
  };
}

function parseStart(raw: unknown): EngagementStartResponse | null {
  if (!raw || typeof raw !== 'object') return null;
  const { token, serverNow, notBefore, expiresAt } = raw as Partial<Record<keyof EngagementStartResponse, unknown>>;
  if (typeof token !== 'string' || !/^[\x21-\x7e]{1,400}$/.test(token)) return null;
  if (typeof serverNow !== 'number' || typeof notBefore !== 'number' || typeof expiresAt !== 'number') return null;
  if (![serverNow, notBefore, expiresAt].every(Number.isFinite)) return null;
  if (expiresAt <= serverNow || expiresAt <= notBefore || notBefore - serverNow > ENGAGEMENT_TOKEN_TTL_MS) return null;
  return { token, serverNow, notBefore, expiresAt };
}

function utf8Length(text: string): number {
  return encodeURIComponent(text).replace(/%[0-9A-F]{2}/gi, 'x').length;
}

// --- The browser's own environment -----------------------------------------------

function browserVisibilityHistory(): readonly VisibilityHistoryEntry[] | null {
  if (typeof performance.getEntriesByType !== 'function') return null;
  return performance.getEntriesByType('visibility-state')
    .map((entry) => ({ name: entry.name, startTime: entry.startTime }))
    .sort((a, b) => a.startTime - b.startTime);
}

function browserEnv(): EngagementEnv | null {
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return null;
    const perf = globalThis.performance;
    if (!perf || typeof perf.now !== 'function' || typeof globalThis.fetch !== 'function') return null;
    return {
      window: window as unknown as EngagementWindow,
      document: document as unknown as EngagementDocument,
      fetch: (input, init) => globalThis.fetch(input, init),
      now: () => perf.now(),
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
      visibilityHistory: browserVisibilityHistory,
    };
  } catch {
    return null;
  }
}
