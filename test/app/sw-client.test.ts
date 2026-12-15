// The page's side of the service worker (app/src/core/sw-client.ts): it registers the worker, says when an update is
// waiting, applies it only on a press (one reload, on controllerchange) and tracks whether the page is offline.
// The status line's marks for both (experience/chrome.ts pwaMarkup). Plan W2 L10.
import { describe, expect, it, vi } from 'vitest';
import { createSwClient, NET_MESSAGE, type SwContainerLike } from '../../app/src/core/sw-client';
import { pwaMarkup } from '../../app/src/experience/chrome';
import en from '../../app/src/i18n/en.json';
import hr from '../../app/src/i18n/hr.json';
import { createI18n, type MessageCatalog } from '../../app/src/i18n/i18n';

type Message = { data?: unknown; source?: unknown };
type Listener = (event: Message) => void;

class FakeWorker {
  state = 'installed';
  posted: unknown[] = [];
  private listeners = new Set<() => void>();
  postMessage(message: unknown): void { this.posted.push(message); }
  addEventListener(_type: 'statechange', cb: () => void): void { this.listeners.add(cb); }
  setState(state: string): void { this.state = state; for (const cb of this.listeners) cb(); }
}

class FakeRegistration {
  waiting: FakeWorker | null = null;
  installing: FakeWorker | null = null;
  updates = 0;
  private listeners = new Set<() => void>();
  addEventListener(_type: 'updatefound', cb: () => void): void { this.listeners.add(cb); }
  async update(): Promise<void> { this.updates += 1; }
  found(worker: FakeWorker): void { this.installing = worker; for (const cb of this.listeners) cb(); }
}

function fakeContainer(registration: FakeRegistration, controlled: boolean) {
  const listeners = new Map<string, Set<Listener>>();
  const container = {
    controller: controlled ? {} : null,
    registered: [] as string[],
    async register(url: string) { container.registered.push(url); return registration; },
    addEventListener(type: string, cb: Listener) { (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(cb); },
    emit(type: string, event: Message = {}) {
      for (const cb of listeners.get(type) ?? []) cb(type === 'message' ? { source: container.controller, ...event } : event);
    },
  };
  return container;
}

function fakeWindow(online = true) {
  const listeners = new Map<string, Set<() => void>>();
  return {
    online,
    addEventListener(type: string, cb: () => void) { (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(cb); },
    emit(type: string) { for (const cb of listeners.get(type) ?? []) cb(); },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(opts: { controlled?: boolean; online?: boolean } = {}) {
  const registration = new FakeRegistration();
  const container = fakeContainer(registration, opts.controlled ?? true);
  const win = fakeWindow(opts.online ?? true);
  const reload = vi.fn();
  const doc = { readyState: 'complete', visibilityState: 'visible', addEventListener: vi.fn() };
  const client = createSwClient({
    container: container as unknown as SwContainerLike,
    online: () => win.online,
    win,
    doc,
    reload,
    setInterval: () => 0,
  });
  return { registration, container, win, reload, client };
}

describe('createSwClient', () => {
  it('registers /sw.js once the page has loaded', async () => {
    const { container } = setup();
    await flush();
    expect(container.registered).toEqual(['/sw.js']);
  });

  it('does nothing, and never throws, where there is no service worker or registration is refused', async () => {
    const none = createSwClient({ container: null, online: () => true, win: fakeWindow(), doc: { readyState: 'complete', visibilityState: 'visible', addEventListener() {} }, reload: vi.fn(), setInterval: () => 0 });
    expect(none.snapshot()).toMatchObject({ offline: false, dataAt: null, updateReady: false });
    const refused = { controller: null, async register() { throw new Error('blocked'); }, addEventListener() {} };
    const client = createSwClient({ container: refused as unknown as SwContainerLike, online: () => true, win: fakeWindow(), doc: { readyState: 'complete', visibilityState: 'visible', addEventListener() {} }, reload: vi.fn(), setInterval: () => 0 });
    await flush();
    expect(client.snapshot().updateReady).toBe(false);
  });

  it('takes a registration that resolves to nothing (a blocked worker, as Playwright blocks it) as no worker', async () => {
    const empty = { controller: null, async register() { return undefined; }, addEventListener() {} };
    const errors: unknown[] = [];
    const onError = (e: unknown) => { errors.push(e); };
    process.on('unhandledRejection', onError);
    try {
      const client = createSwClient({ container: empty as unknown as SwContainerLike, online: () => true, win: fakeWindow(), doc: { readyState: 'complete', visibilityState: 'visible', addEventListener() {} }, reload: vi.fn(), setInterval: () => 0 });
      await flush();
      await flush();
      expect(client.snapshot().updateReady).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      process.off('unhandledRejection', onError);
    }
  });

  it('says an update is waiting when a new worker has installed behind the one in control', async () => {
    const { registration, client } = setup();
    const seen = vi.fn();
    client.onUpdateWaiting(seen);
    await flush();
    const next = new FakeWorker();
    next.state = 'installing';
    registration.found(next);
    expect(seen).not.toHaveBeenCalled();
    registration.waiting = next;
    next.setState('installed');
    expect(seen).toHaveBeenCalledTimes(1);
    expect(client.snapshot().updateReady).toBe(true);
  });

  it('finds a worker already waiting when the page opens', async () => {
    const registration = new FakeRegistration();
    registration.waiting = new FakeWorker();
    const container = fakeContainer(registration, true);
    const client = createSwClient({ container: container as unknown as SwContainerLike, online: () => true, win: fakeWindow(), doc: { readyState: 'complete', visibilityState: 'visible', addEventListener() {} }, reload: vi.fn(), setInterval: () => 0 });
    await flush();
    expect(client.snapshot().updateReady).toBe(true);
  });

  it('treats the first install as no update: nothing was in control yet', async () => {
    const { registration, client } = setup({ controlled: false });
    await flush();
    const first = new FakeWorker();
    first.state = 'installing';
    registration.found(first);
    first.setState('installed');
    expect(client.snapshot().updateReady).toBe(false);
  });

  it('applies the update only on a press: SKIP_WAITING, then one reload on controllerchange', async () => {
    const { registration, container, reload, client } = setup();
    await flush();
    const next = new FakeWorker();
    registration.waiting = next;
    registration.found(next);
    next.setState('installed');
    // The first worker claiming the page, or anything else changing the controller, never reloads by itself.
    container.emit('controllerchange');
    expect(reload).not.toHaveBeenCalled();
    client.applyUpdate();
    expect(next.posted).toEqual([{ type: 'SKIP_WAITING' }]);
    expect(reload).not.toHaveBeenCalled();
    container.controller = new FakeWorker();
    container.emit('controllerchange');
    expect(reload).not.toHaveBeenCalled();
    container.controller = next;
    container.emit('controllerchange');
    container.emit('controllerchange');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a press with nothing waiting does nothing', async () => {
    const { reload, client, container } = setup();
    await flush();
    client.applyUpdate();
    container.emit('controllerchange');
    expect(reload).not.toHaveBeenCalled();
  });

  it('checks for a new build when the page comes back into view', async () => {
    const registration = new FakeRegistration();
    const container = fakeContainer(registration, true);
    const listeners: Array<() => void> = [];
    const doc = { readyState: 'complete', visibilityState: 'visible', addEventListener: (_t: string, cb: () => void) => { listeners.push(cb); } };
    createSwClient({ container: container as unknown as SwContainerLike, online: () => true, win: fakeWindow(), doc, reload: vi.fn(), setInterval: () => 0 });
    await flush();
    for (const cb of listeners) cb();
    await flush();
    expect(registration.updates).toBe(1);
  });

  it('does not request worker updates on the hidden periodic tick', async () => {
    vi.useFakeTimers();
    try {
      const registration = new FakeRegistration();
      const container = fakeContainer(registration, true);
      const doc = Object.assign(new EventTarget(), { readyState: 'complete', visibilityState: 'visible' });
      createSwClient({ container, online: () => true, win: fakeWindow(), doc, reload: vi.fn(), setInterval });
      await Promise.resolve();
      doc.visibilityState = 'hidden';
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(registration.updates).toBe(0);
      doc.visibilityState = 'visible';
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(registration.updates).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it('follows the browser offline and back', async () => {
    const { win, client } = setup({ online: false });
    const changes: boolean[] = [];
    client.onOfflineChange((offline) => changes.push(offline));
    expect(client.snapshot().offline).toBe(true);
    win.online = true;
    win.emit('online');
    expect(client.snapshot().offline).toBe(false);
    win.online = false;
    win.emit('offline');
    expect(changes).toEqual([true, false, true]);
  });

  it('keeps A stale after B succeeds and clears A only with its own success', () => {
    const { container, client } = setup();
    const a = '/api/data/dhmz-now', b = '/api/data/zet-rt';
    const at = '2026-12-05T13:02:00.000Z';
    container.emit('message', { data: { type: NET_MESSAGE, resource: a, ok: false, at } });
    container.emit('message', { data: { type: NET_MESSAGE, resource: b, ok: true } });
    expect(client.snapshot().offline).toBe(true);
    expect(client.snapshot().staleResources).toEqual(new Map([[a, Date.parse(at)]]));
    expect(client.snapshot().dataAt).toBeNull();
    container.emit('message', { data: { type: NET_MESSAGE, resource: a, ok: true } });
    expect(client.snapshot().offline).toBe(false);
    container.emit('message', { data: { type: 'other', resource: a, ok: false } });
    expect(client.snapshot().offline).toBe(false);
  });

  it('keeps departure operator/stop failures and invalid cache times independent', () => {
    const { container, client } = setup();
    const a = '/api/city/departures?operator=zet&stop=101', b = '/api/city/departures?operator=zet&stop=102';
    const c = '/api/city/departures?operator=hz&stop=101';
    const send = (resource: string, ok: boolean, at?: string) => container.emit('message', { data: { type: NET_MESSAGE, resource, ok, at } });
    const at = '2026-12-05T13:02:00Z';
    send(a, false, at); send(b, false, '5'); send(c, false, 'not-a-date');
    expect(client.snapshot().staleResources).toEqual(new Map([[a, Date.parse(at)], [b, null], [c, null]]));
    send(a, true);
    expect(client.snapshot()).toMatchObject({ offline: true, dataAt: null, staleResources: new Map([[b, null], [c, null]]) });
    send(b, true); send(c, true);
    expect(client.snapshot().offline).toBe(false);
  });

  it('respects browser offline even after every identified resource recovers', () => {
    const { container, win, client } = setup({ online: false });
    const resource = '/api/city/live';
    container.emit('message', { data: { type: NET_MESSAGE, resource, ok: false } });
    container.emit('message', { data: { type: NET_MESSAGE, resource, ok: true } });
    expect(client.snapshot()).toMatchObject({ offline: true, browserOffline: true, staleResources: new Map() });
    win.online = true;
    win.emit('online');
    expect(client.snapshot().offline).toBe(false);
  });

  it('retains an old worker’s anonymous failure until replacement and ignores retired-worker messages', () => {
    const { container, reload, client } = setup();
    const old = container.controller;
    container.emit('message', { data: { type: NET_MESSAGE, ok: false, at: '2026-12-05T13:02:00Z' } });
    container.emit('message', { data: { type: NET_MESSAGE, resource: '/api/city/live', ok: true } });
    container.emit('message', { data: { type: NET_MESSAGE, ok: true } });
    expect(client.snapshot()).toMatchObject({ offline: true, legacyStale: true, dataAt: null });
    container.emit('message', { data: { type: NET_MESSAGE, resource: '/api/city/manifest', ok: false } });
    container.controller = new FakeWorker();
    container.emit('controllerchange');
    container.emit('message', { source: old, data: { type: NET_MESSAGE, ok: false } });
    expect(client.snapshot()).toMatchObject({ offline: false, legacyStale: false, staleResources: new Map() });
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('pwaMarkup', () => {
  const i18n = createI18n({ catalogs: { hr: hr as MessageCatalog, en: en as MessageCatalog }, defaultLocale: 'hr', locale: 'hr' });

  it('is empty while online with nothing to update: the area takes no width', () => {
    expect(pwaMarkup(i18n, { offline: false, dataAt: null, updateReady: false })).toBe('');
  });

  it('shows the offline icon with the time of the data shown', () => {
    const html = pwaMarkup(i18n, { offline: true, dataAt: Date.parse('2026-12-05T13:02:00.000Z'), updateReady: false });
    expect(html).toContain('data-key="pwa"');
    expect(html).toContain('data-testid="pwa-offline"');
    expect(html).toContain('14:02');
    expect(html).not.toContain('data-action="pwa-update"');
  });

  it('shows the offline icon alone when no data has arrived yet, and says so in words', () => {
    const html = pwaMarkup(i18n, { offline: true, dataAt: null, updateReady: false });
    expect(html).toContain('data-testid="pwa-offline"');
    expect(html).toContain(i18n.t('pwa.offline'));
  });

  it('offers the update as one icon-only button that applies it', () => {
    const html = pwaMarkup(i18n, { offline: false, dataAt: null, updateReady: true });
    expect(html).toMatch(/<button type="button"[^>]*data-action="pwa-update"/);
    expect(html).toContain(`aria-label="${i18n.t('pwa.update')}"`);
    // Icon-only: no visible words beside the glyph.
    const button = /<button[^>]*>(.*?)<\/button>/.exec(html)![1]!;
    expect(button.replace(/<svg[\s\S]*?<\/svg>/g, '').trim()).toBe('');
  });
});
