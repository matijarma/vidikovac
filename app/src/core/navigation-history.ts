import { parseSelection, selectionParams, validLayer } from '../../../worker/public-selection';
import { reduceNavigation, type NavigationAction, type NavigationFrame, type NavigationState } from './navigation';
import { createRootBackGate } from './root-back';

type HistoryEvent = 'popstate' | 'pageshow' | 'pagehide';

export interface NavigationHistoryPort {
  read(): { url: string; state: unknown };
  pushState(state: unknown, url: string): void;
  replaceState(state: unknown, url: string): void;
  go(delta: number): void;
  /** Schedule a corrective traversal at the next rendering opportunity (e.g. requestAnimationFrame). */
  nextFrame(callback: () => void): void;
  /** Report pagehide on departure, and popstate/persisted pageshow at the new entry. */
  subscribe(listener: (event: HistoryEvent) => void): () => void;
}

type Intent = Exclude<NavigationAction, { type: 'restore' | 'forward' }>;
type Change = 'initial' | 'intent' | 'restore';

export interface NavigationHistoryOptions {
  port: NavigationHistoryPort;
  root: NavigationFrame;
  newVisitId(): string;
  /** Decode with the public fragment codec. Return a Sada-rooted path, or null for an unowned URL. */
  readFrames(url: string): readonly NavigationFrame[] | null;
  urlFor(frame: NavigationFrame, currentUrl: string): string;
  /** Observe before rendering to save/restore caller-owned query, scroll and focus in memory. */
  onChange(state: NavigationState, change: Change, previous: NavigationState): void;
  onExternal?(url: string): void;
  /** Close one fallback transient synchronously. Native close requests must not dispatch Back. */
  dismissTransient?(): boolean;
  /** Provide only for mobile; isEligible may disable use of an already-installed guard. */
  rootBack?: {
    now(): number;
    onHint(): void;
    /** Schedule asynchronously against now(); return a function that cancels the callback. */
    scheduleDeadline(delayMs: number, callback: () => void): () => void;
    isEligible?(): boolean;
  };
}

export interface NavigationHistory {
  snapshot(): NavigationState;
  dispatch(intent: Intent): Promise<void>;
  /** Await before showing a fallback transient; false means the navigation context was lost. */
  prepareForTransient(): Promise<boolean>;
  /** Notify after native or visible dismissal; never traverses history. */
  nativeDismissed(): void;
  dispose(): void;
}

const stamp = 'kajimaNavigation';
const guard = -1;
const rootBackWindowMs = 2000;

type Entry = { version: 1; visit: string; position: number; frames: readonly NavigationFrame[] };
type Move = {
  visit: string;
  target: number;
  render: boolean;
  done: Promise<boolean>;
  finish(matched: boolean): void;
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function publicFrame(frame: NavigationFrame): NavigationFrame {
  return { key: frame.key, layer: frame.layer, directory: frame.directory,
    selection: parseSelection(selectionParams(frame.selection)) };
}

function readEntry(state: unknown, root: NavigationFrame): Entry | null {
  const entry = record(record(state)?.[stamp]);
  if (!entry || entry.version !== 1 || typeof entry.visit !== 'string' || typeof entry.position !== 'number'
    || !Number.isSafeInteger(entry.position) || entry.position < guard || !Array.isArray(entry.frames)
    || entry.frames.length !== Math.max(0, entry.position) + 1) return null;
  const frames: NavigationFrame[] = [];
  for (const value of entry.frames as unknown[]) {
    const frame = record(value);
    if (!frame || typeof frame.key !== 'string' || !validLayer(frame.layer) || typeof frame.directory !== 'boolean') return null;
    const selection = parseSelection(frame.selection);
    if (!selection && frame.selection !== null) return null;
    frames.push({ key: frame.key, layer: frame.layer, directory: frame.directory, selection });
  }
  if (frames[0]?.key !== root.key) return null;
  return { version: 1, visit: entry.visit, position: entry.position, frames };
}

export function createNavigationHistory(options: NavigationHistoryOptions): NavigationHistory {
  const { port, rootBack } = options;
  const root = publicFrame(options.root);
  const eligible = () => rootBack !== undefined && (rootBack.isEligible?.() ?? true);
  const gate = rootBack && createRootBackGate({ now: () => rootBack.now(), windowMs: rootBackWindowMs });
  let state: NavigationState = { frames: [root], index: 0 };
  let cursor: Entry | null = null;
  let tip: number | undefined;
  let pending: Move | undefined;
  let guardDeadline: { cancel?: () => void } | undefined;
  let revision = 0;
  let stopped = false;
  let queue = Promise.resolve();

  function publish(next: NavigationState, change: Change): void {
    const previous = state;
    state = next;
    if (next.index !== 0) resetRootBack();
    options.onChange(next, change, previous);
  }

  function restore(entry: Entry, change: Change, sameVisit = false): void {
    const frames = sameVisit && entry.frames.every((frame, i) => frame.key === state.frames[i]?.key)
      ? [...entry.frames, ...state.frames.slice(entry.frames.length)] : entry.frames;
    publish(reduceNavigation(state, { type: 'restore', state: { frames, index: Math.max(0, entry.position) } }), change);
  }

  function write(method: 'replaceState' | 'pushState', entry: Entry): void {
    const url = options.urlFor(entry.frames.at(-1)!, port.read().url);
    port[method]({ [stamp]: entry }, url);
    cursor = entry;
  }

  function decoded(url: string): readonly NavigationFrame[] | null {
    const frames = options.readFrames(url);
    if (frames === null) return null;
    return frames[0]?.key === root.key ? [root, ...frames.slice(1).map(publicFrame)] : [root];
  }

  function seed(url: string, initial = true): void {
    const frames = decoded(url);
    if (!frames) { options.onExternal?.(url); return; }
    const visit = options.newVisitId();
    let method: 'replaceState' | 'pushState' = 'replaceState';
    if (initial && eligible()) {
      write(method, { version: 1, visit, position: guard, frames: [root] });
      method = 'pushState';
    }
    frames.forEach((_, position) => {
      write(method, { version: 1, visit, position, frames: frames.slice(0, position + 1) });
      method = 'pushState';
    });
    tip = frames.length - 1;
    publish({ frames, index: tip }, initial ? 'initial' : 'restore');
  }

  function finish(matched: boolean): void {
    const move = pending;
    pending = undefined;
    move?.finish(matched);
  }

  function moveTo(target: number, render: boolean, corrective = false): Promise<boolean> {
    if (!cursor) return Promise.resolve(false);
    if (cursor.position === target) return Promise.resolve(true);
    const { visit, position } = cursor;
    let complete!: (matched: boolean) => void;
    const done = new Promise<boolean>(resolve => { complete = resolve; });
    const move: Move = { visit, target, render, done, finish: complete };
    pending = move;
    const go = () => {
      if (pending !== move) return;
      const current = readEntry(port.read().state, root);
      if (current?.visit !== visit || current.position !== position) { finish(false); return; }
      try { port.go(target - position); } catch { finish(false); }
    };
    // An immediate opposing traversal can cancel a rapid browser Back before it commits.
    if (corrective) port.nextFrame(go);
    else go();
    return done;
  }

  function resetRootBack(): void {
    const deadline = guardDeadline;
    guardDeadline = undefined;
    deadline?.cancel?.();
    gate?.reset();
  }

  function holdGuard(visit: string): void {
    const config = rootBack;
    if (!config) return;
    const expiresAt = config.now() + rootBackWindowMs;
    const deadline: { cancel?: () => void } = {};
    guardDeadline = deadline;
    const rearm = () => {
      if (guardDeadline !== deadline) return;
      const current = readEntry(port.read().state, root);
      if (cursor?.position !== guard || cursor.visit !== visit || current?.position !== guard || current.visit !== visit) {
        resetRootBack();
        return;
      }
      const remaining = expiresAt - config.now();
      if (remaining > 0) {
        deadline.cancel = config.scheduleDeadline(Math.ceil(remaining), rearm);
        return;
      }
      resetRootBack();
      void moveTo(0, false, true);
    };
    deadline.cancel = config.scheduleDeadline(rootBackWindowMs, rearm);
  }

  function dismiss(): boolean {
    if (!options.dismissTransient?.()) return false;
    resetRootBack();
    return true;
  }

  function onHistory(event: HistoryEvent): void {
    if (event === 'pagehide') {
      revision++;
      finish(false);
      cursor = null;
      tip = undefined;
      resetRootBack();
      return;
    }
    const { state: marker, url } = port.read();
    const next = readEntry(marker, root);
    const previous = cursor;
    const sameVisit = next !== null && previous !== null && previous.visit === next.visit;
    if (event === 'popstate' && sameVisit && previous.position === next.position) return;
    if (previous?.position === guard || event === 'pageshow' || !sameVisit) resetRootBack();
    cursor = next;

    if (pending) {
      const move = pending;
      if (event === 'popstate' && next?.visit === move.visit && next.position === move.target) {
        finish(true);
        if (move.render) restore(next, 'restore', sameVisit);
        return;
      }
      // A competing traversal won. Do not let the interrupted intent write on its destination.
      revision++;
      finish(false);
    }

    const adjacentBack = event === 'popstate' && sameVisit && previous.position === next.position + 1;
    if (event === 'pageshow' || !sameVisit) {
      revision++;
      tip = undefined;
    }
    if (!next) {
      const frames = decoded(url);
      if (frames) publish({ frames, index: frames.length - 1 }, 'restore');
      else options.onExternal?.(url);
      return;
    }

    if (adjacentBack && dismiss()) {
      void moveTo(previous.position, false, true);
      return;
    }
    if (next.position === guard) {
      if (adjacentBack) {
        if (eligible() && gate?.press() === 'hint') {
          // Keep the guard current so the next native Back goes directly to the browser/OS.
          holdGuard(next.visit);
          rootBack?.onHint();
        } else {
          resetRootBack();
          // Bypass a guard retained from an older, now-ineligible visit.
          port.go(-1);
        }
      } else {
        restore(next, 'restore', sameVisit);
        void moveTo(0, false, true); // Arrival/re-entry through the guard is not a root Back.
      }
      return;
    }
    restore(next, 'restore', sameVisit);
  }

  async function apply(intent: Intent, started: number): Promise<void> {
    while (pending) await pending.done;
    if (stopped || started !== revision) return;
    // Native same-document fragments may have no marker. Rebuild real parents only
    // on an explicit intent, never in popstate, and never install another guard.
    if (!cursor) seed(port.read().url, false);
    if (!cursor) return;
    if (intent.type === 'back') {
      if (dismiss()) {
        if (cursor.position === guard) await moveTo(0, false, true);
      } else if (cursor.position > 0) await moveTo(cursor.position - 1, true);
      return;
    }
    if (cursor.position === guard) {
      resetRootBack();
      if (!await moveTo(0, false, true)) return;
    }
    if (stopped || started !== revision || !cursor) return;

    const frame = publicFrame(intent.frame);
    const next = reduceNavigation(state, { ...intent, frame });
    if (next === state) return;
    if (next.index === 0) {
      if (await moveTo(0, false) && !stopped && started === revision) publish(next, 'intent');
      return;
    }

    const { visit, position } = cursor;
    const replace = position === tip && (intent.type === 'peer' || (intent.type === 'tab' && position === 1));
    // Rebase an explicit peer/tab with stale Forward entries on its real parent before pushing.
    // Only this awaiting user-intent continuation may push; popstate itself only acknowledges.
    if (!replace && intent.type !== 'drill' && !await moveTo(next.index - 1, false)) return;
    if (stopped || started !== revision || !cursor) return;
    write(replace ? 'replaceState' : 'pushState', { version: 1, visit, position: next.index, frames: next.frames });
    tip = next.index;
    publish(next, 'intent');
  }

  async function prepareTransient(started: number): Promise<boolean> {
    while (pending) await pending.done;
    if (stopped || started !== revision) return false;
    if (!cursor) seed(port.read().url, false);
    if (!cursor) return false;
    resetRootBack();
    if (cursor.position === guard && !await moveTo(0, false, true)) return false;
    return !stopped && started === revision && cursor !== null;
  }

  function enqueue<T>(run: (started: number) => Promise<T>): Promise<T> {
    const started = revision;
    const job = queue.then(() => run(started));
    queue = job.then(() => {}, () => {});
    return job;
  }

  const unsubscribe = port.subscribe(onHistory);
  const initial = port.read();
  cursor = readEntry(initial.state, root);
  if (cursor) {
    restore(cursor, 'initial');
    if (cursor.position === guard) void moveTo(0, false, true);
  } else seed(initial.url);

  return {
    snapshot: () => state,
    dispatch: intent => enqueue(started => apply(intent, started)),
    prepareForTransient: () => enqueue(prepareTransient),
    nativeDismissed() { gate?.reset(); },
    dispose() {
      stopped = true;
      resetRootBack();
      finish(false);
      unsubscribe();
    },
  };
}
