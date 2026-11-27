// The optional page-engagement collector (app/src/engagement.ts) against the
// contract in shared/engagement.ts, on a deterministic monotonic clock, fake
// timers and a recording fetch: no DOM, no network, no wall clock.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ENGAGEMENT_EVENT_PATH,
  ENGAGEMENT_START_PATH,
  ENGAGEMENT_TOKEN_TTL_MS,
  ENGAGEMENT_VISIBLE_MS,
} from '../../shared/engagement';
import {
  ENGAGEMENT_DEV_FLAG,
  ENGAGEMENT_DEV_STORAGE_KEY,
  ENGAGEMENT_MAX_TOKENS,
  ENGAGEMENT_REQUEST_TIMEOUT_MS,
  ENGAGEMENT_RETRY_DELAYS_MS,
  isTrustedActivation,
  startEngagement,
  type EngagementEnv,
  type EngagementHandle,
  type EngagementOptions,
  type VisibilityHistoryEntry,
} from '../../app/src/engagement';
import { engage, kioskSetupEngagement, loadEngagement, staticPageSurface } from '../../app/src/engagement-hooks';
import { watchSessionEngagement, type EngagementSession } from '../../app/src/engagement-session';
import { DEV_FLAG, DEV_STORAGE_KEY } from '../../app/src/core/dev-mode';

type Fn = (event: never) => void;
class FakeTarget {
  private readonly listeners = new Map<string, Set<Fn>>();
  addEventListener(type: string, listener: Fn): void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }
  removeEventListener(type: string, listener: Fn): void { this.listeners.get(type)?.delete(listener); }
  emit(type: string, event: object = {}): void { for (const l of [...(this.listeners.get(type) ?? [])]) l(event as never); }
  count(): number { let n = 0; for (const set of this.listeners.values()) n += set.size; return n; }
}

interface FakeResponse { ok: boolean; status: number; json: () => Promise<unknown> }
const reply = (status: number, body: unknown = null): FakeResponse => ({ ok: status >= 200 && status < 300, status, json: async () => body });
interface Call { url: string; init: RequestInit; body: Record<string, unknown> }

const SERVER_NOW = 1_800_000_000_000;
const START_OK = { token: 'tok-abc.123', serverNow: SERVER_NOW, notBefore: SERVER_NOW + ENGAGEMENT_VISIBLE_MS, expiresAt: SERVER_NOW + ENGAGEMENT_TOKEN_TTL_MS };

interface HarnessOptions {
  visibility?: 'visible' | 'hidden';
  prerendering?: boolean;
  search?: string;
  pathname?: string;
  hash?: string;
  history?: VisibilityHistoryEntry[] | null;
  navigator?: Record<string, unknown>;
  windowExtra?: Record<string, unknown>;
  dataset?: Record<string, string>;
  session?: Record<string, string>;
  framed?: 'other' | 'throws';
  clock?: number;
  roundTimersDown?: boolean;
  start?: () => Promise<FakeResponse>;
  event?: (milestone: string, attempt: number) => Promise<FakeResponse>;
}

function harness(o: HarnessOptions = {}) {
  let clock = o.clock ?? 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const cookieWrites: string[] = [];
  const doc = Object.assign(new FakeTarget(), {
    visibilityState: o.visibility ?? 'visible',
    prerendering: o.prerendering ?? false,
    documentElement: { dataset: { ...o.dataset } as Record<string, string | undefined> },
  });
  Object.defineProperty(doc, 'cookie', { get: () => '', set: (v: string) => { cookieWrites.push(v); } });
  const sessionValues = new Map(Object.entries(o.session ?? {}));
  const storageWrites: string[] = [];
  const storage = (name: string) => ({
    getItem: (k: string) => (name === 'session' ? sessionValues.get(k) ?? null : null),
    setItem: (k: string) => { storageWrites.push(`${name}:${k}`); },
    removeItem: (k: string) => { storageWrites.push(`${name}-remove:${k}`); },
  });
  const win = Object.assign(new FakeTarget(), {
    location: { protocol: 'https:', pathname: o.pathname ?? '/', search: o.search ?? '', hash: o.hash ?? '', href: `https://example.test/${o.search ?? ''}${o.hash ?? ''}` },
    navigator: { userAgent: 'Mozilla/5.0 Test', ...o.navigator },
    sessionStorage: storage('session'),
    localStorage: storage('local'),
    ...o.windowExtra,
  }) as unknown as FakeTarget & Record<string, unknown>;
  if (o.framed === 'throws') {
    Object.defineProperty(win, 'self', { value: win });
    Object.defineProperty(win, 'top', { get: () => { throw new Error('cross-origin'); } });
  } else {
    win.self = win;
    win.top = o.framed === 'other' ? {} : win;
  }
  const calls: Call[] = [];
  const attempts = new Map<string, number>();
  const fetch = vi.fn((url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url, init, body });
    if (url === ENGAGEMENT_START_PATH) return (o.start ?? (async () => reply(200, START_OK)))();
    const milestone = String(body.milestone);
    const n = attempts.get(milestone) ?? 0;
    attempts.set(milestone, n + 1);
    return (o.event ?? (async () => reply(204)))(milestone, n);
  });
  const env: EngagementEnv = {
    window: win as never,
    document: doc as never,
    fetch: fetch as never,
    now: () => clock,
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { at: clock + (o.roundTimersDown ? Math.floor(ms) : ms), fn }); return id; },
    clearTimeout: (id) => { timers.delete(id as number); },
    visibilityHistory: () => o.history ?? null,
    createAbortController: () => null,
  };
  const flush = async (): Promise<void> => { for (let i = 0; i < 50; i += 1) await Promise.resolve(); };
  /** Moves the monotonic clock, firing every timer due on the way in order. */
  async function advance(ms: number): Promise<void> {
    const target = clock + ms;
    await flush();
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of timers) if (entry[1].at <= target && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      timers.delete(next[0]);
      clock = Math.max(clock, next[1].at);
      next[1].fn();
      await flush();
    }
    clock = target;
    await flush();
  }
  const setVisibility = (state: 'visible' | 'hidden'): void => { doc.visibilityState = state; doc.emit('visibilitychange'); };
  const start = (options: EngagementOptions = { surface: 'landing' }) => startEngagement(options, env);
  return {
    env, doc, win, calls, fetch, timers, cookieWrites, storageWrites, flush, advance, start,
    hide: () => setVisibility('hidden'),
    show: () => setVisibility('visible'),
    /** A trusted (by default) input event; a pointer event is a mouse's unless `extra` says otherwise. */
    press: (type = 'pointerdown', isTrusted = true, extra: Record<string, unknown> = {}) =>
      win.emit(type, { type, isTrusted, ...(type.startsWith('pointer') ? { pointerType: 'mouse' } : {}), ...extra }),
    events: () => calls.filter((c) => c.url === ENGAGEMENT_EVENT_PATH).map((c) => c.body.milestone),
    starts: () => calls.filter((c) => c.url === ENGAGEMENT_START_PATH),
    listeners: () => doc.count() + win.count(),
  };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('page_visible: ten cumulative foreground seconds after start', () => {
  it('does not stall just below ten seconds when the browser rounds fractional timeout delays down', async () => {
    const h = harness({ roundTimersDown: true });
    h.start();
    await h.advance(100.3);
    h.press();
    await h.advance(11_000);
    expect(h.events()).toEqual(['engaged']);
  });

  it('starts once with the surface alone, and says visible at exactly ten seconds', async () => {
    const h = harness();
    h.start();
    await h.flush();
    expect(h.starts()).toHaveLength(1);
    expect(h.starts()[0]!.body).toEqual({ surface: 'landing' });
    await h.advance(ENGAGEMENT_VISIBLE_MS - 1);
    expect(h.events()).toEqual([]);
    await h.advance(1);
    expect(h.events()).toEqual(['visible']);
    expect(h.calls.at(-1)!.body).toEqual({ token: START_OK.token, milestone: 'visible' });
    await h.advance(ENGAGEMENT_TOKEN_TTL_MS);
    expect(h.events()).toEqual(['visible']);
  });

  it('pauses in the background and resumes where it left off', async () => {
    const h = harness();
    h.start();
    await h.advance(6_000);
    h.hide();
    await h.advance(60_000);
    expect(h.events()).toEqual([]);
    h.show();
    await h.advance(3_999);
    expect(h.events()).toEqual([]);
    await h.advance(1);
    expect(h.events()).toEqual(['visible']);
  });

  it('a page opened hidden (a background tab) asks for no token and counts nothing until it is seen', async () => {
    const h = harness({ visibility: 'hidden' });
    const handle = h.start();
    await h.advance(20 * 60_000);
    expect(h.calls).toEqual([]);
    expect(handle.status()).toBe('waiting');
    h.show();
    await h.flush();
    expect(h.starts()).toHaveLength(1);
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['visible']);
  });

  it('never credits the time since navigation, even where the browser says the page was visible all along', async () => {
    const h = harness({ clock: 50_000, history: [{ name: 'visible', startTime: 0 }], start: async () => reply(200, { ...START_OK, notBefore: SERVER_NOW }) });
    h.start();
    await h.advance(ENGAGEMENT_VISIBLE_MS - 1);
    expect(h.events()).toEqual([]);
    await h.advance(1);
    expect(h.events()).toEqual(['visible']);
  });

  it('the browser\'s visibility history narrows what the page observed itself', async () => {
    // A hidden stretch the page never heard about (2 s to 7 s) is not foreground time.
    const h = harness({ history: [{ name: 'visible', startTime: 0 }, { name: 'hidden', startTime: 2_000 }, { name: 'visible', startTime: 7_000 }] });
    h.start();
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual([]);
    await h.advance(4_999);
    expect(h.events()).toEqual([]);
    await h.advance(1);
    expect(h.events()).toEqual(['visible']);
  });

  it('when the history disagrees with no progress it waits for the next change instead of polling', async () => {
    const history: VisibilityHistoryEntry[] = [{ name: 'hidden', startTime: 0 }];
    const h = harness({ history });
    h.start();
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    // Only the token's expiry remains armed: no check repeats while nothing changes.
    expect(h.timers.size).toBe(1);
    await h.advance(60_000);
    expect(h.events()).toEqual([]);
    history.push({ name: 'visible', startTime: 70_000 });
    h.hide();
    h.show();
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['visible']);
  });

  it('waits for the server\'s notBefore on the monotonic clock, whatever Date.now says', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(0);
    const h = harness({ start: async () => reply(200, { ...START_OK, notBefore: SERVER_NOW + 30_000 }) });
    h.start();
    await h.advance(29_999);
    expect(h.events()).toEqual([]);
    await h.advance(1);
    expect(h.events()).toEqual(['visible']);
  });
});

describe('page_engaged: the same, plus one trusted activation', () => {
  it('ignores untrusted events, says visible, then engaged once on a trusted key', async () => {
    const h = harness();
    h.start();
    h.press('pointerdown', false);
    h.press('keydown', false);
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['visible']);
    h.press('keydown');
    await h.flush();
    expect(h.events()).toEqual(['visible', 'engaged']);
    h.press('pointerdown');
    h.press('touchend');
    await h.advance(60_000);
    expect(h.events()).toEqual(['visible', 'engaged']);
    expect(h.listeners()).toBe(0);
    expect(h.timers.size).toBe(0);
  });

  it.each<[string, Record<string, unknown>]>([
    ['pointerdown', { pointerType: 'mouse' }],
    ['mousedown', {}],
    ['keydown', { key: 'a' }],
    ['pointerup', { pointerType: 'touch' }],
    ['touchend', {}],
  ])('a %s %o before qualifying sends engaged alone (the server implies visible)', async (type, extra) => {
    const h = harness();
    const handle = h.start();
    h.press(type, true, extra);
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['engaged']);
    expect(handle.status()).toBe('done');
    expect(h.listeners()).toBe(0);
    expect(h.timers.size).toBe(0);
  });

  it('a scroll gesture, a touch press, Escape or another kind of event is no activation', async () => {
    const h = harness();
    h.start();
    h.press('touchstart');
    h.press('pointerdown', true, { pointerType: 'touch' });
    h.press('pointerup', true, { pointerType: 'mouse' });
    h.press('keydown', true, { key: 'Escape' });
    h.press('wheel');
    h.press('scroll');
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['visible']);
  });

  it('where the browser has the User Activation API, its transient activation decides', async () => {
    const userActivation = { isActive: false };
    const h = harness({ navigator: { userActivation } });
    h.start();
    // A trusted key the browser did not treat as an activation (a reserved shortcut, say).
    h.press('keydown', true, { key: 'a' });
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['visible']);
    // The end of a tap: the browser has just activated the document.
    userActivation.isActive = true;
    h.press('touchend');
    await h.flush();
    expect(h.events()).toEqual(['visible', 'engaged']);
    // A synthetic event is never one, whatever the browser's state.
    expect(isTrustedActivation({ type: 'keydown', key: 'a', isTrusted: false }, { userActivation: { isActive: true } })).toBe(false);
    expect(isTrustedActivation({ type: 'keydown', key: 'a', isTrusted: true }, { userActivation: null })).toBe(true);
  });

  it('an activation while hidden or paused does not count', async () => {
    const h = harness();
    const handle = h.start();
    h.hide();
    h.press();
    h.show();
    handle.setActive(false);
    h.press();
    handle.setActive(true);
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['visible']);
  });

  it('an activation while visible is in flight follows it with engaged, once', async () => {
    let release!: () => void;
    const h = harness({ event: (milestone) => (milestone === 'visible' ? new Promise((done) => { release = () => done(reply(204)); }) : Promise.resolve(reply(204))) });
    h.start();
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    h.press();
    h.press();
    await h.flush();
    expect(h.events()).toEqual(['visible']);
    release();
    await h.flush();
    expect(h.events()).toEqual(['visible', 'engaged']);
  });
});

describe('once per document', () => {
  it('a second start (a remount, a locale or hash change) returns the same collector and resets nothing', async () => {
    const h = harness();
    const first = h.start();
    await h.advance(6_000);
    h.win.location = { ...(h.win.location as object), hash: '#graf-cetvrti', search: '?dani=7' };
    const second = h.start({ surface: 'statistika' });
    expect(second).toBe(first);
    await h.advance(4_000);
    expect(h.starts()).toHaveLength(1);
    expect(h.starts()[0]!.body).toEqual({ surface: 'landing' });
    expect(h.events()).toEqual(['visible']);
    h.start();
    await h.advance(60_000);
    expect(h.events()).toEqual(['visible']);
  });

  it('a prerendered page starts nothing until it is activated', async () => {
    const h = harness({ prerendering: true });
    h.start();
    await h.advance(60_000);
    expect(h.calls).toEqual([]);
    h.doc.prerendering = false;
    h.doc.emit('prerenderingchange');
    await h.flush();
    expect(h.starts()).toHaveLength(1);
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['visible']);
  });

  it('the back/forward cache keeps the count and the token; leaving for good ends it', async () => {
    const h = harness();
    h.start();
    await h.advance(4_000);
    h.doc.visibilityState = 'hidden';
    h.win.emit('pagehide', { persisted: true });
    await h.advance(600_000 - 4_000 - 1);
    h.doc.visibilityState = 'visible';
    h.win.emit('pageshow', { persisted: true });
    await h.advance(6_000);
    expect(h.starts()).toHaveLength(1);
    expect(h.events()).toEqual(['visible']);
    h.win.emit('pagehide', { persisted: false });
    h.press();
    await h.advance(60_000);
    expect(h.events()).toEqual(['visible']);
    expect(h.listeners()).toBe(0);
    expect(h.timers.size).toBe(0);
  });

  it('a reload is a new document: a new start, its own count', async () => {
    const a = harness();
    a.start();
    await a.advance(ENGAGEMENT_VISIBLE_MS);
    const b = harness();
    b.start();
    await b.flush();
    expect(a.starts()).toHaveLength(1);
    expect(b.starts()).toHaveLength(1);
  });
});

/** A start answer whose token differs per call, so a test can tell which token an event carried. */
function numberedStarts(overrides: Partial<typeof START_OK> = {}) {
  let n = 0;
  return async (): Promise<FakeResponse> => { n += 1; return reply(200, { ...START_OK, ...overrides, token: `tok-${n}.sig` }); };
}

describe('the token: per document, replaced only while nothing was sent on it', () => {
  it('a token that expires unused (a glance, then the background) is replaced on the next foreground', async () => {
    const h = harness({ start: numberedStarts() });
    h.start();
    await h.advance(4_000);
    h.hide();
    await h.advance(ENGAGEMENT_TOKEN_TTL_MS);
    // Hidden: nothing is asked while nobody looks.
    expect(h.starts()).toHaveLength(1);
    h.show();
    await h.flush();
    expect(h.starts()).toHaveLength(2);
    // The four seconds already seen still count; the new token's own ten seconds bound the event.
    await h.advance(ENGAGEMENT_VISIBLE_MS - 1);
    expect(h.events()).toEqual([]);
    await h.advance(1);
    expect(h.calls.filter((c) => c.url === ENGAGEMENT_EVENT_PATH).map((c) => c.body)).toEqual([{ token: 'tok-2.sig', milestone: 'visible' }]);
  });

  it(`no more than ${ENGAGEMENT_MAX_TOKENS} tokens per document, then it stops for good`, async () => {
    const h = harness({ start: numberedStarts() });
    const handle = h.start();
    for (let i = 0; i < ENGAGEMENT_MAX_TOKENS + 2; i += 1) {
      await h.advance(1_000);
      h.hide();
      await h.advance(ENGAGEMENT_TOKEN_TTL_MS);
      h.show();
      await h.flush();
    }
    expect(h.starts()).toHaveLength(ENGAGEMENT_MAX_TOKENS);
    expect(h.events()).toEqual([]);
    expect(handle.status()).toBe('stopped');
    expect(h.listeners()).toBe(0);
  });

  it('a token that carried an event is never replaced: a later activation cannot be counted on a second token', async () => {
    const h = harness({ start: numberedStarts() });
    const handle = h.start();
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['visible']);
    h.hide();
    await h.advance(ENGAGEMENT_TOKEN_TTL_MS);
    h.show();
    h.press();
    await h.advance(60_000);
    expect(h.starts()).toHaveLength(1);
    expect(h.events()).toEqual(['visible']);
    expect(handle.status()).toBe('stopped');
  });

  it('a token whose event failed in transit is never replaced either (the server may have counted it)', async () => {
    const h = harness({ start: numberedStarts(), event: () => new Promise(() => {}) });
    const handle = h.start();
    await h.advance(ENGAGEMENT_VISIBLE_MS + 3 * ENGAGEMENT_REQUEST_TIMEOUT_MS + 10_000);
    h.hide();
    await h.advance(ENGAGEMENT_TOKEN_TTL_MS);
    h.show();
    await h.advance(60_000);
    expect(h.starts()).toHaveLength(1);
    expect(handle.status()).toBe('stopped');
  });

  it('a dashboard token is never replaced (the session bounds it)', async () => {
    const h = harness({ start: numberedStarts() });
    const handle = h.start({ surface: 'dashboard', bearer: 'dt' });
    await h.advance(1_000);
    h.hide();
    await h.advance(ENGAGEMENT_TOKEN_TTL_MS);
    h.show();
    await h.advance(60_000);
    expect(h.starts()).toHaveLength(1);
    expect(handle.status()).toBe('stopped');
  });

  it('the page bounds the token by the contract\'s TTL even when the server allows longer', async () => {
    const h = harness({ start: numberedStarts({ expiresAt: SERVER_NOW + 4 * ENGAGEMENT_TOKEN_TTL_MS }) });
    h.start();
    h.hide();
    await h.advance(ENGAGEMENT_TOKEN_TTL_MS);
    h.show();
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    // The first token was given up at fifteen minutes; the event rides on its replacement.
    expect(h.starts()).toHaveLength(2);
    expect(h.calls.filter((c) => c.url === ENGAGEMENT_EVENT_PATH).map((c) => c.body.token)).toEqual(['tok-2.sig']);
  });

  it.each([
    ['a 204 (excluded context)', async () => reply(204)],
    ['a refusal', async () => reply(429)],
    ['an unauthorized dashboard', async () => reply(401)],
    ['an unreadable answer', async () => reply(200, { token: 'x' })],
    ['a token too long for the event body', async () => reply(200, { ...START_OK, token: 'a'.repeat(600) })],
  ])('%s at start: no token, no retry, no event', async (_name, start) => {
    const h = harness({ start: start as () => Promise<FakeResponse> });
    const handle = h.start();
    await h.advance(ENGAGEMENT_TOKEN_TTL_MS);
    expect(h.starts()).toHaveLength(1);
    expect(h.events()).toEqual([]);
    expect(handle.status()).toBe('stopped');
    expect(h.listeners()).toBe(0);
  });

  it.each([
    ['a server error', async () => reply(503)],
    ['a network failure', async () => { throw new TypeError('offline'); }],
  ])('%s at start is tried again at most twice, then ends the collector', async (_name, start) => {
    const h = harness({ start: start as () => Promise<FakeResponse> });
    const handle = h.start();
    await h.flush();
    expect(h.starts()).toHaveLength(1);
    await h.advance(ENGAGEMENT_RETRY_DELAYS_MS[0]!);
    expect(h.starts()).toHaveLength(2);
    await h.advance(ENGAGEMENT_RETRY_DELAYS_MS[1]!);
    expect(h.starts()).toHaveLength(3);
    await h.advance(ENGAGEMENT_TOKEN_TTL_MS);
    expect(h.starts()).toHaveLength(3);
    expect(h.events()).toEqual([]);
    expect(handle.status()).toBe('stopped');
  });

  it('a start that recovers on a retry counts as usual, and a dashboard retry carries its credential again', async () => {
    let n = 0;
    const h = harness({ start: async () => (++n === 1 ? reply(502) : reply(200, START_OK)) });
    h.start({ surface: 'dashboard', bearer: 'dt' });
    await h.advance(ENGAGEMENT_RETRY_DELAYS_MS[0]!);
    expect(h.starts().map((c) => (c.init.headers as Record<string, string>).authorization)).toEqual(['Bearer dt', 'Bearer dt']);
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['visible']);
  });

  it('a start that never answers times out, is tried twice more, and is then given up', async () => {
    const h = harness({ start: () => new Promise(() => {}) });
    const handle = h.start();
    await h.advance(3 * ENGAGEMENT_REQUEST_TIMEOUT_MS + ENGAGEMENT_RETRY_DELAYS_MS[0]! + ENGAGEMENT_RETRY_DELAYS_MS[1]!);
    expect(handle.status()).toBe('stopped');
    await h.advance(60_000);
    expect(h.starts()).toHaveLength(3);
  });
});

describe('event delivery', () => {
  it('retries the same event with the same token at most twice, on transient failures only', async () => {
    const h = harness({ event: async (_m, n) => (n === 1 ? Promise.reject(new TypeError('offline')) : reply(503)) });
    const handle = h.start();
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    await h.advance(ENGAGEMENT_RETRY_DELAYS_MS[0]!);
    await h.advance(ENGAGEMENT_RETRY_DELAYS_MS[1]!);
    await h.advance(600_000);
    const sent = h.calls.filter((c) => c.url === ENGAGEMENT_EVENT_PATH);
    expect(sent).toHaveLength(3);
    for (const c of sent) expect(c.body).toEqual({ token: START_OK.token, milestone: 'visible' });
    expect(handle.status()).toBe('stopped');
  });

  it('recovers within the cap and goes on to engaged', async () => {
    const h = harness({ event: async (m, n) => (m === 'visible' && n === 0 ? reply(502) : reply(204)) });
    h.start();
    await h.advance(ENGAGEMENT_VISIBLE_MS + ENGAGEMENT_RETRY_DELAYS_MS[0]!);
    expect(h.events()).toEqual(['visible', 'visible']);
    h.press();
    await h.flush();
    expect(h.events()).toEqual(['visible', 'visible', 'engaged']);
  });

  it('a 425 (the server\'s clock just short of notBefore) is tried again with the same token', async () => {
    const h = harness({ event: async (_m, n) => (n === 0 ? reply(425) : reply(204)) });
    const handle = h.start();
    await h.advance(ENGAGEMENT_VISIBLE_MS + ENGAGEMENT_RETRY_DELAYS_MS[0]!);
    expect(h.calls.filter((c) => c.url === ENGAGEMENT_EVENT_PATH).map((c) => c.body)).toEqual([
      { token: START_OK.token, milestone: 'visible' },
      { token: START_OK.token, milestone: 'visible' },
    ]);
    expect(handle.status()).toBe('running');
  });

  it.each([400, 401, 403, 404, 409, 410, 413, 415, 429])('a %i is never retried and ends the collector', async (status) => {
    const h = harness({ event: async () => reply(status) });
    const handle = h.start();
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    h.press();
    await h.advance(600_000);
    expect(h.events()).toEqual(['visible']);
    expect(handle.status()).toBe('stopped');
  });

  it('an event that never answers counts as a transient failure, with the same cap', async () => {
    const h = harness({ event: () => new Promise(() => {}) });
    h.start();
    await h.advance(ENGAGEMENT_VISIBLE_MS + 3 * ENGAGEMENT_REQUEST_TIMEOUT_MS + 10_000);
    expect(h.events()).toEqual(['visible', 'visible', 'visible']);
  });

  it('sends only the contract\'s fields, same-origin, without referrer, query, hash or room', async () => {
    const h = harness({ search: '?room=ROOM42&ticket=TICKET9&DEVX=1', hash: '#room=ROOM42&ticket=TICKET9' });
    h.start({ surface: 'code-entry' });
    h.press('keydown');
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.calls.map((c) => c.url)).toEqual([ENGAGEMENT_START_PATH, ENGAGEMENT_EVENT_PATH]);
    expect(Object.keys(h.calls[0]!.body)).toEqual(['surface']);
    expect(Object.keys(h.calls[1]!.body).sort()).toEqual(['milestone', 'token']);
    for (const { init } of h.calls) {
      expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error', priority: 'low' });
      expect(init).not.toHaveProperty('referrer');
      // Both ordinary fetch modes are accepted by the server's Fetch Metadata gate.
      expect(['cors', 'same-origin']).toContain(init.mode ?? 'cors');
      expect(init.headers).toEqual({ 'content-type': 'application/json' });
      expect(JSON.stringify(init)).not.toMatch(/ROOM42|TICKET9|#|\?/);
    }
    expect(h.calls[0]!.init.keepalive).toBeUndefined();
    expect(h.calls[1]!.init.keepalive).toBe(true);
  });

  it('writes no cookie and nothing to either storage', async () => {
    const h = harness();
    h.start();
    h.press();
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['engaged']);
    expect(h.cookieWrites).toEqual([]);
    expect(h.storageWrites).toEqual([]);
  });
});

describe('exclusions: nothing is asked at all', () => {
  it.each<[string, HarnessOptions]>([
    ['the operator page even without an Access login', { pathname: '/stats' }],
    ['the operator export paths', { pathname: '/stats/data.json' }],
    ['the DEV grid even before its flag is installed', { pathname: '/dev/' }],
    ['the zero-JavaScript safety page', { pathname: '/hitno' }],
    ['the zero-JavaScript open data page', { pathname: '/open/' }],
    ['?DEV in the address', { search: `?${ENGAGEMENT_DEV_FLAG}` }],
    ['the tab\'s DEV flag', { session: { [ENGAGEMENT_DEV_STORAGE_KEY]: '1' } }],
    ['a page marked data-dev', { dataset: { dev: '1' } }],
    ['an embedded copy (?ugradeno=1), even opened on its own', { pathname: '/statistika/', search: '?dani=7&ugradeno=1' }],
    ['a frame inside another page', { framed: 'other' }],
    ['a frame whose top cannot be read', { framed: 'throws' }],
    ['Do Not Track', { navigator: { doNotTrack: '1' } }],
    ['Do Not Track on window', { windowExtra: { doNotTrack: '1' } }],
    ['Global Privacy Control', { navigator: { globalPrivacyControl: true } }],
    ['an automated browser', { navigator: { webdriver: true } }],
    ['the production observer', { navigator: { userAgent: 'Mozilla/5.0 Chrome kajima-observer/1 (read-only)' } }],
  ])('%s', async (_name, options) => {
    const h = harness(options);
    const handle = h.start();
    h.press();
    await h.advance(60_000);
    expect(h.calls).toEqual([]);
    expect(handle.status()).toBe('excluded');
    expect(h.listeners()).toBe(0);
  });

  it('a public surface never carries a credential, and /d/ never starts without one', async () => {
    const pub = harness();
    expect(pub.start({ surface: 'landing', bearer: 'dt' }).status()).toBe('excluded');
    const dash = harness();
    expect(dash.start({ surface: 'dashboard' }).status()).toBe('excluded');
    const unknown = harness();
    expect(unknown.start({ surface: 'stats-dev' as never }).status()).toBe('excluded');
    await Promise.all([pub.advance(60_000), dash.advance(60_000), unknown.advance(60_000)]);
    expect([...pub.calls, ...dash.calls, ...unknown.calls]).toEqual([]);
  });

  it('missing web APIs leave the page alone', async () => {
    expect(startEngagement({ surface: 'landing' }, null).status()).toBe('excluded');
    const noVisibility = harness();
    delete (noVisibility.doc as { visibilityState?: string }).visibilityState;
    expect(noVisibility.start().status()).toBe('excluded');
    const throwingFetch = harness();
    throwingFetch.env.fetch = () => { throw new Error('no fetch'); };
    const handle = throwingFetch.start();
    await throwingFetch.advance(ENGAGEMENT_REQUEST_TIMEOUT_MS);
    expect(handle.status()).toBe('stopped');
    const brokenHistory = harness();
    brokenHistory.env.visibilityHistory = () => { throw new Error('no timeline'); };
    brokenHistory.start();
    await brokenHistory.advance(ENGAGEMENT_VISIBLE_MS);
    expect(brokenHistory.events()).toEqual(['visible']);
  });

  it('reads DEV with the words core/dev-mode.ts writes', () => {
    expect(ENGAGEMENT_DEV_FLAG).toBe(DEV_FLAG);
    expect(ENGAGEMENT_DEV_STORAGE_KEY).toBe(DEV_STORAGE_KEY);
  });
});

describe('/d/: an authenticated session only', () => {
  function fakeSession() {
    const joined = new Set<(s: { phase: string; dataToken: string | null }) => void>();
    const closed = new Set<(code: number) => void>();
    const expired = new Set<() => void>();
    const errors = new Set<(e: string) => void>();
    let phase = 'connecting';
    const sub = <T>(set: Set<T>, l: T) => { set.add(l); return () => { set.delete(l); }; };
    const session: EngagementSession = {
      onJoined: (l) => sub(joined, l), onClose: (l) => sub(closed, l), onExpired: (l) => sub(expired, l), onError: (l) => sub(errors, l),
      snapshot: () => ({ phase }),
    };
    return {
      session,
      join(token: string | null) { phase = 'live'; for (const l of [...joined]) l({ phase, dataToken: token }); },
      drop() { phase = 'connecting'; for (const l of [...closed]) l(1006); },
      expire() { phase = 'expired'; for (const l of [...expired]) l(); },
      close() { phase = 'closed'; for (const l of [...closed]) l(1000); for (const l of [...errors]) l('no-ticket'); },
      subscribers: () => joined.size + closed.size + expired.size + errors.size,
    };
  }

  it('starts after joined with the data token as a Bearer on start only; a reconnect neither restarts nor resets', async () => {
    const h = harness();
    const s = fakeSession();
    watchSessionEngagement(s.session, (o) => h.start(o));
    await h.advance(30_000);
    expect(h.calls).toEqual([]);
    s.join('data-token-1');
    await h.flush();
    expect(h.starts()).toHaveLength(1);
    expect(h.starts()[0]!.init.headers).toEqual({ 'content-type': 'application/json', authorization: 'Bearer data-token-1' });
    expect(h.starts()[0]!.body).toEqual({ surface: 'dashboard' });
    await h.advance(6_000);
    s.drop();
    await h.advance(60_000);
    expect(h.events()).toEqual([]);
    s.join('data-token-2');
    await h.advance(3_999);
    expect(h.events()).toEqual([]);
    await h.advance(1);
    expect(h.events()).toEqual(['visible']);
    expect(h.starts()).toHaveLength(1);
    for (const c of h.calls.filter((call) => call.url === ENGAGEMENT_EVENT_PATH)) {
      expect(c.init.headers).toEqual({ 'content-type': 'application/json' });
      expect(JSON.stringify(c)).not.toContain('data-token');
    }
  });

  it('an activation while the session is reconnecting is not engagement', async () => {
    const h = harness();
    const s = fakeSession();
    watchSessionEngagement(s.session, (o) => h.start(o));
    s.join('dt');
    s.drop();
    h.press();
    s.join('dt');
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['visible']);
  });

  it.each(['expire', 'close'] as const)('a session that ends (%s) ends the collector and its subscriptions', async (how) => {
    const h = harness();
    const s = fakeSession();
    watchSessionEngagement(s.session, (o) => h.start(o));
    s.join('dt');
    await h.advance(5_000);
    s[how]();
    s.join('dt');
    h.press();
    await h.advance(60_000);
    expect(h.events()).toEqual([]);
    expect(h.starts()).toHaveLength(1);
    expect(s.subscribers()).toBe(0);
    expect(h.listeners()).toBe(0);
  });

  it('a session that ends before it ever joined never starts', async () => {
    const h = harness();
    const s = fakeSession();
    watchSessionEngagement(s.session, (o) => h.start(o));
    s.close();
    s.join('dt');
    await h.advance(60_000);
    expect(h.calls).toEqual([]);
  });

  it('a join without a data token starts nothing, and a session without hooks breaks nothing', async () => {
    const h = harness();
    const s = fakeSession();
    watchSessionEngagement(s.session, (o) => h.start(o));
    s.join(null);
    await h.advance(30_000);
    expect(h.calls).toEqual([]);
    expect(() => watchSessionEngagement({ connect() {} } as never, (o) => h.start(o))).not.toThrow();
  });
});

describe('/kiosk/: the setup wizard alone, and only once somebody uses it', () => {
  it('a screen that boots into its wall never starts', async () => {
    const h = harness();
    const phase = kioskSetupEngagement((o) => h.start(o));
    phase('invitation');
    phase('paired');
    phase('expired');
    h.press();
    await h.advance(60_000);
    expect(h.calls).toEqual([]);
  });

  it('a wizard left on a screen with nobody in front of it asks for nothing', async () => {
    const h = harness();
    const phase = kioskSetupEngagement((o) => h.start(o));
    phase('setup');
    await h.advance(60 * 60_000);
    expect(h.calls).toEqual([]);
  });

  it('begins at the first trusted activation in the wizard and counts it as engaged ten seconds later', async () => {
    const h = harness();
    const phase = kioskSetupEngagement((o) => h.start(o));
    phase('setup');
    h.press('pointerdown', false);
    h.hide();
    h.press();
    h.show();
    await h.advance(5_000);
    expect(h.calls).toEqual([]);
    h.press();
    await h.flush();
    expect(h.starts().map((c) => c.body)).toEqual([{ surface: 'kiosk-setup' }]);
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['engaged']);
  });

  it('stops permanently when the screen starts running, even if setup returns later', async () => {
    const h = harness();
    const phase = kioskSetupEngagement((o) => h.start(o));
    phase('setup');
    h.press();
    await h.advance(4_000);
    phase('invitation');
    h.press();
    await h.advance(120_000);
    expect(h.events()).toEqual([]);
    phase('setup');
    h.press();
    await h.advance(60_000);
    expect(h.starts()).toHaveLength(1);
    expect(h.events()).toEqual([]);
    expect(h.listeners()).toBe(0);
  });

  it('creates its collector with the activation gate, once', async () => {
    const seen: EngagementOptions[] = [];
    const h = harness();
    const phase = kioskSetupEngagement((o) => { seen.push(o); return h.start(o); });
    phase('setup');
    phase('setup');
    expect(seen).toEqual([{ surface: 'kiosk-setup', startOn: 'activation' }]);
  });

  it('a wizard that is left unused ends without a request and without listeners', async () => {
    const h = harness();
    const phase = kioskSetupEngagement((o) => h.start(o));
    phase('setup');
    phase('invitation');
    h.press();
    await h.advance(60_000);
    expect(h.calls).toEqual([]);
    expect(h.listeners()).toBe(0);
  });
});

// The page entries run everything at import time behind their whole page graph; executing each one to see a single
// call would test the graph, not the call. /d/ and /kiosk/ are executed in entries-dashboard and entries-kiosk.
describe('the entries that carry the count', () => {
  const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
  it.each([
    ['landing.ts', "engage({ surface: 'landing' })"],
    ['static.ts', 'if (surface) engage({ surface })'],
    ['statistika.ts', "engage({ surface: 'statistika' })"],
    ['snimka.ts', "engage({ surface: 'snimka' })"],
    ['scan.ts', "if (!dev) engage({ surface: 'code-entry' })"],
    ['scan.ts', 'if (!codeOnItsWay) startCount()'],
    ['scan.ts', "if ('error' in result) { activateDashboardGraph(document); startCount(); }"],
    ['prijava.ts', "engage({ surface: 'proposal' })"],
  ])('%s starts its surface once, at the entry', (file, call) => {
    const source = read(`app/src/entries/${file}`);
    expect(source.split(call).length - 1).toBe(1);
  });
  it('the DEV grid and the head theme module carry nothing', () => {
    for (const file of ['dev.ts', 'theme-init.ts']) expect(read(`app/src/entries/${file}`), file).not.toMatch(/engagement/i);
  });
  it('no entry imports the collector itself: it always arrives through the hooks, after the page', () => {
    for (const file of ['landing.ts', 'static.ts', 'statistika.ts', 'snimka.ts', 'scan.ts', 'prijava.ts', 'dashboard.ts', 'kiosk.ts']) {
      const source = read(`app/src/entries/${file}`);
      expect(source, file).toMatch(/from '\.\.\/engagement-(?:hooks|session)'/);
      expect(source, file).not.toMatch(/from '\.\.\/engagement'/);
    }
    for (const file of ['engagement-hooks.ts', 'engagement-session.ts']) {
      expect(read(`app/src/${file}`), file).not.toMatch(/^import (?!type )[^;]*from '\.\/engagement';/m);
    }
  });
  it('the proposal\'s hosted page loads its entry from the builder; the submitted file never does', async () => {
    const { render } = await import('../../scripts/build-prijava.mjs');
    const { hosted, file } = render();
    expect(hosted).toContain('<script type="module" src="./prijava.js"></script>\n<script type="module" src="/src/entries/prijava.ts"></script>');
    expect(file).not.toContain('entries/prijava');
    expect(read('docs/prijava/src/prijava.js')).not.toMatch(/engagement/i);
  });
});

describe('engage: the collector loads after the page', () => {
  function deferred() {
    let resolve!: (value: { startEngagement: (o: EngagementOptions) => EngagementHandle }) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<{ startEngagement: (o: EngagementOptions) => EngagementHandle }>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  it('answers at once, starts the collector when the module arrives, and forwards to it', async () => {
    const h = harness();
    const module = deferred();
    const handle = engage({ surface: 'landing' }, () => module.promise);
    expect(handle.status()).toBe('waiting');
    expect(h.calls).toEqual([]);
    module.resolve({ startEngagement: (o) => h.start(o) });
    await h.flush();
    expect(h.starts().map((c) => c.body)).toEqual([{ surface: 'landing' }]);
    expect(handle.status()).toBe('running');
    handle.stop();
    expect(handle.status()).toBe('stopped');
  });

  it('remembers a pause from before the module arrived', async () => {
    const h = harness();
    const module = deferred();
    const handle = engage({ surface: 'dashboard', bearer: 'dt' }, () => module.promise);
    handle.setActive(false);
    module.resolve({ startEngagement: (o) => h.start(o) });
    await h.advance(60_000);
    expect(h.calls).toEqual([]);
    handle.setActive(true);
    await h.advance(ENGAGEMENT_VISIBLE_MS);
    expect(h.events()).toEqual(['visible']);
  });

  it('a stop before the module arrives means it never starts; a module that fails to load leaves the page alone', async () => {
    const h = harness();
    const late = deferred();
    const stopped = engage({ surface: 'landing' }, () => late.promise);
    stopped.stop();
    late.resolve({ startEngagement: (o) => h.start(o) });
    await h.advance(60_000);
    expect(h.calls).toEqual([]);
    const broken = deferred();
    const failed = engage({ surface: 'landing' }, () => broken.promise);
    broken.reject(new TypeError('chunk failed'));
    await h.flush();
    expect(failed.status()).toBe('stopped');
    expect(() => engage({ surface: 'landing' }, () => { throw new Error('no import'); })).not.toThrow();
  });

  it('the real loader fetches the collector module once', async () => {
    const first = loadEngagement();
    expect(loadEngagement()).toBe(first);
    expect(typeof (await first).startEngagement).toBe('function');
  });
});

describe('the privacy page states the rule in plain Croatian', () => {
  const html = readFileSync(new URL('../../app/privatnost/index.html', import.meta.url), 'utf8');
  it.each([
    ['the two events, once per opening', 'svaki najviše jednom po otvaranju stranice'],
    ['foreground time only', 'vrijeme dok je kartica u pozadini ne računa se'],
    ['not unique people', 'Ti brojevi nisu jedinstveni posjetitelji ni trajanje posjeta.'],
    ['the opt-out', 'u pregledniku uključi Do Not Track („Ne prati“) ili Global Privacy Control: tada se ta dva događaja ne šalju.'],
    ['the zero-JavaScript pages', 'Sigurnost (/hitno) i otvoreni podaci (/open/) rade bez JavaScripta i ništa od toga ne šalju.'],
    ['the memory-only token', 'postoji samo u memoriji te stranice'],
    ['the running screen', 'a zaslon koji je postavljen i radi ne broji se nikad'],
  ])('%s', (_name, sentence) => {
    expect(html).toContain(sentence);
  });
});

describe('staticPageSurface', () => {
  it('names the three prose pages and nothing else', () => {
    expect(staticPageSurface('/izvori/')).toBe('sources');
    expect(staticPageSurface('/privatnost/')).toBe('privacy');
    expect(staticPageSurface('/pristupacnost')).toBe('accessibility');
    expect(staticPageSurface('/privatnost/index.html')).toBe('privacy');
    for (const path of ['/', '/hitno', '/open/', '/stats/dev', '/izvori/x']) expect(staticPageSurface(path), path).toBeNull();
  });
});
