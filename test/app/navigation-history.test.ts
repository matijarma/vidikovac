import { describe, expect, it } from 'vitest';
import { createNavigationHistory, type NavigationHistoryPort } from '../../app/src/core/navigation-history';
import type { NavigationAction, NavigationFrame } from '../../app/src/core/navigation';

const sada: NavigationFrame = { key: 'sada', layer: 'grad-sada', selection: null, directory: false };
const map: NavigationFrame = { ...sada, key: 'map', layer: 'u-pokretu' };
const more: NavigationFrame = { ...sada, key: 'more', directory: true };
const route: NavigationFrame = { ...map, key: 'route', selection: { kind: 'route', id: '1' } };
const stop: NavigationFrame = { ...map, key: 'stop', selection: { kind: 'stop', id: 'A' } };
const peer: NavigationFrame = { ...map, key: 'peer', selection: { kind: 'route', id: '2' } };
const urlFor = (frame: NavigationFrame) => `/app#${frame.key}`;

function fakeHistory(url = urlFor(sada), external = true) {
  const outside = { url: '/external', state: { preserved: true } };
  const entries: { url: string; state: unknown }[] = [...(external ? [outside] : []), { url, state: null }];
  const jobs: (() => void)[] = [];
  const listeners = new Set<Parameters<NavigationHistoryPort['subscribe']>[0]>();
  let cursor = entries.length - 1;
  let popping = false;
  let backAtFirstEntry = 0;
  const read = () => entries[cursor]!;
  const inApp = () => read().url.startsWith('/app');
  const emit = (type: 'popstate' | 'pageshow' | 'pagehide') => {
    popping = type === 'popstate';
    try { for (const listener of listeners) listener(type); } finally { popping = false; }
  };
  const traverse = (delta: number) => {
    const next = cursor + delta;
    const destination = entries[next];
    if (!destination) return;
    const wasInApp = inApp();
    if (wasInApp && !destination.url.startsWith('/app')) emit('pagehide');
    cursor = next;
    if (!inApp()) return; // A cross-document exit need not send popstate to the old document.
    if (!wasInApp) emit('pageshow');
    emit('popstate');
  };
  const port: NavigationHistoryPort = {
    read,
    pushState(state, url) {
      if (popping) throw new Error('pushState inside popstate');
      entries.splice(++cursor, entries.length, { url, state: structuredClone(state) });
    },
    replaceState(state, url) {
      entries[cursor] = { url, state: structuredClone(state) };
    },
    go(delta) {
      jobs.push(() => { if (inApp()) traverse(delta); });
    },
    nextFrame(callback) { jobs.push(callback); },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return {
    port, entries, read,
    fragment(url: string) { port.pushState(null, url); emit('popstate'); },
    urls: () => entries.map(entry => entry.url),
    backAtFirstEntry: () => backAtFirstEntry,
    native: (delta: number) => jobs.push(() => {
      // A platform gesture at the first entry is not equivalent to an out-of-range script go().
      if (delta === -1 && cursor === 0) backAtFirstEntry++;
      traverse(delta);
    }),
    async settle() {
      for (let turn = 0; turn < 30; turn++) {
        await new Promise(resolve => setTimeout(resolve, 0));
        const job = jobs.shift();
        if (!job) return;
        job();
      }
      throw new Error('history did not settle');
    },
  };
}

function setup({ mobile = false, url, external = true }:
  { mobile?: boolean; url?: string; external?: boolean } = {}) {
  const history = fakeHistory(url, external);
  const frames: string[] = [];
  const hints: number[] = [];
  let time = 0;
  let transient = false;
  let visit = 0;
  const deadlines = new Set<{ time: number; fire: () => void }>();
  const mount = () => createNavigationHistory({
    port: history.port, root: sada,
    newVisitId: () => `visit-${++visit}`,
    readFrames(target) {
      if (!target.startsWith('/app')) return null;
      if (target === urlFor(stop)) return [sada, map, stop];
      if (target === urlFor(map)) return [sada, map];
      return [sada];
    },
    urlFor,
    onChange: state => { frames.push(state.frames[state.index]!.key); },
    dismissTransient() {
      if (!transient) return false;
      transient = false;
      return true;
    },
    rootBack: mobile ? {
      now: () => time,
      onHint: () => { hints.push(time); },
      scheduleDeadline(delayMs: number, fire: () => void) {
        const job = { time: time + delayMs, fire };
        deadlines.add(job);
        return () => { deadlines.delete(job); };
      },
    } : undefined,
  });
  let adapter = mount();
  return {
    history, frames, hints,
    at(value: number) {
      time = value;
      for (const job of deadlines) {
        if (job.time <= value) { deadlines.delete(job); job.fire(); }
      }
    },
    deadlines: () => deadlines.size,
    openTransient: () => { transient = true; },
    transientOpen: () => transient,
    get adapter() { return adapter; },
    reload() { adapter.dispose(); adapter = mount(); },
    async act(action: Parameters<ReturnType<typeof mount>['dispatch']>[0]) {
      const done = adapter.dispatch(action);
      await history.settle();
      await done;
    },
    async travel(delta: number) { history.native(delta); await history.settle(); },
  };
}

const tab = (frame: NavigationFrame): Extract<NavigationAction, { type: 'tab' }> => ({ type: 'tab', frame });
const drill = (frame: NavigationFrame): Extract<NavigationAction, { type: 'drill' }> => ({ type: 'drill', frame });

describe('createNavigationHistory', () => {
  it('recovers unmarked same-document entries on intent without pushing from popstate or adding guards', async () => {
    const app = setup({ mobile: true });
    const original = structuredClone(app.history.entries);
    app.history.fragment('/app#map');
    expect(app.frames.at(-1)).toBe('map');
    expect(app.history.entries).toHaveLength(original.length + 1);
    expect(await app.adapter.prepareForTransient()).toBe(true);
    await app.act(drill(stop));
    await app.travel(-1);
    expect(app.frames.at(-1)).toBe('map');
    await app.travel(1);
    expect(app.frames.at(-1)).toBe('stop');
    await app.act(tab(sada));
    await app.act(tab(more));
    expect(app.frames.at(-1)).toBe('more');
    expect(app.history.entries.slice(0, original.length)).toEqual(original);
    expect(app.history.entries.filter(entry => (entry.state as any)?.kajimaNavigation?.position === -1)).toHaveLength(1);
  });

  it('recovers an unmarked root for tab intents but never adopts external entries', async () => {
    const app = setup();
    app.history.fragment('/app#ki-main');
    await app.act(tab(map));
    expect(app.frames.at(-1)).toBe('map');
    await app.travel(-3);
    const external = structuredClone(app.history.read());
    expect(await app.adapter.prepareForTransient()).toBe(false);
    await app.act(tab(more));
    expect(app.history.read()).toEqual(external);
    expect(app.history.read().url).toBe('/external');
  });
  it('restores details through asynchronous Back/Forward without replaying peer taps', async () => {
    const app = setup();
    await app.act(tab(map));
    await app.act(drill(route));
    await app.act(drill(stop));
    for (let i = 0; i < 50; i++) {
      await app.adapter.dispatch({ type: 'peer', frame: { ...stop, key: `stop-${i}` } });
    }
    expect(app.history.urls()).toEqual(['/external', '/app#sada', '/app#map', '/app#route', '/app#stop-49']);

    const pendingBack = app.adapter.dispatch({ type: 'back' });
    expect(app.frames.at(-1)).toBe('stop-49');
    await app.history.settle();
    await pendingBack;
    expect(app.frames.at(-1)).toBe('route');
    expect(app.adapter.snapshot().index).toBe(2);
    await app.travel(1);
    expect(app.frames.at(-1)).toBe('stop-49');
    expect(app.history.entries).toHaveLength(5);
  });

  it('prunes stale Forward descendants when changing peer after Back and reload', async () => {
    const app = setup();
    await app.act(tab(map));
    await app.act(drill(route));
    await app.act(drill(stop));
    await app.travel(-1);
    app.reload();
    await app.act({ type: 'peer', frame: peer });
    await app.travel(1);
    expect(app.history.urls()).toEqual(['/external', '/app#sada', '/app#map', '/app#peer']);
    expect(app.frames.at(-1)).toBe('peer');
    await app.travel(-1);
    expect(app.frames.at(-1)).toBe('map');
  });

  it('serializes rapid tab switches and in-app Back without stacking the tabs', async () => {
    const app = setup();
    await app.act(tab(map));
    await app.act(drill(route));
    await app.act(drill(stop));
    const intents = [app.adapter.dispatch(tab(more)), app.adapter.dispatch(tab(map)), app.adapter.dispatch({ type: 'back' })];
    await app.history.settle();
    await Promise.all(intents);
    expect(app.history.read().url).toBe('/app#sada');
    expect(app.history.urls()).toEqual(['/external', '/app#sada', '/app#map']);
    await app.travel(1);
    expect(app.frames.at(-1)).toBe('map');
  });

  it('seeds a public direct link with real parents, and reuses the guard and parents on reload', async () => {
    const app = setup({ url: '/app#stop', mobile: true });
    const expected = ['/external', '/app#sada', '/app#sada', '/app#map', '/app#stop'];
    expect(app.frames.at(-1)).toBe('stop');
    app.reload();
    expect(app.history.urls()).toEqual(expected);
    await app.act({ type: 'back' });
    expect(app.frames.at(-1)).toBe('map');
    await app.travel(-1);
    expect(app.frames.at(-1)).toBe('sada');
    expect(app.hints).toEqual([]);
    expect(app.history.urls()).toEqual(expected);
  });

  it('accepts a safe root fallback from the public codec and never serializes private frame extras', async () => {
    const app = setup({ url: '/app#kind=bad&search=private-search' });
    expect(app.frames.at(-1)).toBe('sada');
    const frame = { ...map, query: 'private-search', scroll: 120, focus: 'private-focus' };
    await app.act(tab(frame));
    expect(app.history.urls()).toEqual(['/external', '/app#sada', '/app#map']);
    expect(JSON.stringify(app.history.read().state)).not.toMatch(/private-search|private-focus|scroll/);
  });

  it('hints on a mobile root Back, rearms at expiry, then relinquishes and supports Forward through the guard', async () => {
    const app = setup({ mobile: true });
    await app.act(tab(map));
    await app.travel(-1);
    const originalEntries = structuredClone(app.history.entries);
    await app.travel(-1);
    expect(app.hints).toEqual([0]);
    expect(app.history.read()).toBe(app.history.entries[1]);
    app.at(1999);
    await app.history.settle();
    expect(app.history.read()).toBe(app.history.entries[1]);
    app.at(2000);
    await app.history.settle();
    expect(app.history.read()).toBe(app.history.entries[2]);
    await app.travel(-1);
    expect(app.hints).toEqual([0, 2000]);
    app.at(3999);
    await app.travel(-1);
    expect(app.history.read()).toEqual({ url: '/external', state: { preserved: true } });

    await app.travel(1);
    expect(app.frames.at(-1)).toBe('sada');
    expect(app.hints).toEqual([0, 2000]);
    await app.travel(1);
    expect(app.frames.at(-1)).toBe('map');
    expect(app.history.entries).toEqual(originalEntries);
  });

  it('does not use the gate on in-app Back or desktop Back at root', async () => {
    const mobile = setup({ mobile: true });
    await mobile.act({ type: 'back' });
    expect(mobile.hints).toEqual([]);
    expect(mobile.history.read().url).toBe('/app#sada');

    const desktop = setup();
    await desktop.travel(-1);
    expect(desktop.history.read().url).toBe('/external');
    expect(desktop.history.urls()).toEqual(['/external', '/app#sada']);
  });

  it('dismisses a transient on native Back without changing the active detail or adding an entry', async () => {
    const app = setup({ mobile: true });
    await app.act(tab(map));
    await app.act(drill(stop));
    const urls = app.history.urls();
    app.openTransient();
    await app.travel(-1);
    expect(app.transientOpen()).toBe(false);
    expect(app.history.read().url).toBe('/app#stop');
    expect(app.frames.at(-1)).toBe('stop');
    await app.travel(-1);
    expect(app.frames.at(-1)).toBe('map');
    expect(app.history.urls()).toEqual(urls);
    expect(app.hints).toEqual([]);
  });

  it('lets root transients consume Back and native dialog dismissal only reset the gate', async () => {
    const app = setup({ mobile: true });
    app.openTransient();
    await app.travel(-1);
    expect(app.transientOpen()).toBe(false);
    expect(app.hints).toEqual([]);
    const root = app.history.read();
    app.adapter.nativeDismissed();
    await app.history.settle();
    expect(app.history.read()).toBe(root);
    await app.travel(-1);
    expect(app.hints).toEqual([0]);
    expect(app.history.urls()).toEqual(['/external', '/app#sada', '/app#sada']);
  });

  it('cancels the deadline on a new tab intent and can hint again on return', async () => {
    const app = setup({ mobile: true });
    await app.travel(-1);
    expect(app.deadlines()).toBe(1);
    app.at(100);
    await app.act(tab(map));
    expect(app.deadlines()).toBe(0);
    await app.act(tab(sada));
    await app.travel(-1);
    expect(app.hints).toEqual([0, 100]);
    app.at(2000);
    await app.history.settle();
    expect(app.history.read()).toBe(app.history.entries[1]);
  });

  it('cancels the deadline and resets the gate on manual Forward from the guard', async () => {
    const app = setup({ mobile: true });
    await app.act(tab(map));
    await app.travel(-1);
    await app.travel(-1);
    expect(app.deadlines()).toBe(1);
    app.at(300);
    await app.travel(1);
    expect(app.history.read()).toBe(app.history.entries[2]);
    expect(app.deadlines()).toBe(0);
    await app.travel(-1);
    expect(app.hints).toEqual([0, 300]);
    app.at(2300);
    await app.history.settle();
    await app.travel(1);
    expect(app.frames.at(-1)).toBe('map');
  });

  it('prepares the canonical root before opening a fallback transient from the held guard', async () => {
    const app = setup({ mobile: true, external: false });
    await app.travel(-1);
    expect(app.history.read()).toBe(app.history.entries[0]);
    app.at(300);
    const ready = app.adapter.prepareForTransient();
    await app.history.settle();
    expect(await ready).toBe(true);
    expect(app.deadlines()).toBe(0);
    expect(app.history.read()).toBe(app.history.entries[1]);
    app.openTransient();
    await app.travel(-1);
    expect(app.transientOpen()).toBe(false);
    expect(app.history.backAtFirstEntry()).toBe(0);
    expect(app.history.read()).toBe(app.history.entries[1]);
    expect(app.hints).toEqual([0]);
    await app.travel(-1);
    expect(app.hints).toEqual([0, 300]);
  });

  it('does not open a prepared transient or pull history forward when departure wins', async () => {
    const app = setup({ mobile: true });
    await app.travel(-1);
    const ready = app.adapter.prepareForTransient();
    app.history.native(-1);
    await app.history.settle();
    expect(await ready).toBe(false);
    expect(app.deadlines()).toBe(0);
    expect(app.history.read().url).toBe('/external');
  });

  it('cancels pending tab work on pagehide without rendering or writing on the external entry', async () => {
    const app = setup();
    await app.act(tab(map));
    await app.act(drill(route));
    const rendered = app.frames.slice();
    const entries = structuredClone(app.history.entries);
    app.history.native(-3);
    const intents = [app.adapter.dispatch(tab(more)), app.adapter.dispatch(drill(stop))];
    await app.history.settle();
    await Promise.all(intents);
    expect(app.history.read().url).toBe('/external');
    expect(app.frames).toEqual(rendered);
    expect(app.history.entries).toEqual(entries);
    await app.travel(1);
    expect(app.frames.at(-1)).toBe('sada');
  });

  it('hands the second distinct Back to the platform on a fresh visit without a predecessor', async () => {
    const app = setup({ mobile: true, external: false });
    await app.travel(-1);
    expect(app.hints).toEqual([0]);
    expect(app.history.backAtFirstEntry()).toBe(0);
    // Let the first gesture and all corrective traversal settle before the second one.
    app.at(300);
    await app.travel(-1);
    expect(app.history.urls()).toEqual(['/app#sada', '/app#sada']);
    expect(app.history.backAtFirstEntry()).toBe(1);
  });

  it('can still open a tab if release has no previous entry and the browser stays on the guard', async () => {
    const app = setup({ mobile: true, external: false });
    await app.travel(-1);
    app.at(100);
    await app.travel(-1);
    const guardState = app.history.entries[0]!.state;
    expect(app.history.read().state).toEqual(guardState);
    await app.act({ type: 'back' });
    expect(app.history.read().state).toEqual(guardState);
    await app.act(tab(map));
    expect(app.history.urls()).toEqual(['/app#sada', '/app#sada', '/app#map']);
  });

  it('cancels the held deadline on departure and restores coherently on Forward', async () => {
    const app = setup({ mobile: true });
    const entries = structuredClone(app.history.entries);
    await app.travel(-1);
    expect(app.deadlines()).toBe(1);
    app.at(300);
    await app.travel(-1);
    expect(app.deadlines()).toBe(0);
    expect(app.history.read().url).toBe('/external');
    app.at(2000);
    await app.history.settle();
    expect(app.history.read().url).toBe('/external');
    await app.travel(1);
    expect(app.history.read()).toBe(app.history.entries[2]);
    expect(app.hints).toEqual([0]);
    expect(app.history.entries).toEqual(entries);
  });

  it('drops the queued expiry correction if native Back departs first', async () => {
    const app = setup({ mobile: true });
    await app.travel(-1);
    expect(app.history.read()).toBe(app.history.entries[1]);
    app.history.native(-1);
    app.at(2000);
    await app.history.settle();
    expect(app.history.read().url).toBe('/external');
    await app.travel(1);
    expect(app.history.read()).toBe(app.history.entries[2]);
  });

  it('does not reenter from an external page when two native Backs queue together', async () => {
    const app = setup({ mobile: true });
    app.history.native(-1);
    app.history.native(-1);
    await app.history.settle();
    expect(app.history.read().url).toBe('/external');
    expect(app.hints).toEqual([0]);
    await app.travel(1);
    expect(app.frames.at(-1)).toBe('sada');
    expect(app.history.urls()).toEqual(['/external', '/app#sada', '/app#sada']);
  });
});
