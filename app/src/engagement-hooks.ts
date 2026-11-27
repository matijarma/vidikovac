// The page side of the optional engagement count: what the entries call. The
// collector itself (engagement.ts) arrives with a dynamic import after the
// page, so it is never part of a screen's initial load (the lightweight
// transfer budget, test/app/budget.test.ts, counts that load alone) and a
// running kiosk never fetches it. Small on purpose: it imports types only.
import type { EngagementHandle, EngagementOptions, EngagementStatus } from './engagement';
import type { EngagementSurface } from '../../shared/engagement';

type Collector = Pick<typeof import('./engagement'), 'startEngagement'>;

let loading: Promise<Collector> | null = null;

/** The collector module, fetched once per document on first use. */
export function loadEngagement(): Promise<Collector> {
  return (loading ??= import('./engagement'));
}

/**
 * Starts the document's collector once the module has loaded, and answers at once with a handle that forwards to it.
 * A stop before the module arrives means it never starts; setActive before then is remembered. A module that fails to
 * load leaves the page alone.
 */
export function engage(options: EngagementOptions, load: () => Promise<Collector> = loadEngagement): EngagementHandle {
  let handle: EngagementHandle | null = null;
  let active = options.active ?? true;
  let stopped = false;
  try {
    load().then((collector) => {
      if (!stopped) handle = collector.startEngagement({ ...options, active });
    }).catch(() => { stopped = true; });
  } catch {
    stopped = true;
  }
  return {
    setActive(next: boolean) { active = next; handle?.setActive(next); },
    stop() { stopped = true; handle?.stop(); },
    status: (): EngagementStatus => handle?.status() ?? (stopped ? 'stopped' : 'waiting'),
  };
}

/** The surface of a prose page served by entries/static.ts, from its path; null for any other path. */
export function staticPageSurface(pathname: string): EngagementSurface | null {
  const path = pathname.replace(/\/index\.html$/, '').replace(/\/+$/, '');
  if (path === '/izvori') return 'sources';
  if (path === '/privatnost') return 'privacy';
  if (path === '/pristupacnost') return 'accessibility';
  return null;
}

/**
 * /kiosk/: the setup wizard alone is a surface, and only once somebody uses it.
 * The collector is created the first time the phase is 'setup' and waits there
 * for a trusted activation (a screen showing the wizard to an empty room is not
 * a visitor and sends nothing); it ends for good when the screen starts running
 * (invitation, paired, a notice), and a later return to setup cannot restart it.
 * A screen running on its credentials never reaches 'setup' unless a person
 * presses start-over on it, so it never even loads the collector.
 */
export function kioskSetupEngagement(start: (options: EngagementOptions) => EngagementHandle = (o) => engage(o)): (phase: string) => void {
  let handle: EngagementHandle | null = null;
  let ended = false;
  return (phase) => {
    try {
      if (ended) return;
      if (phase === 'setup') handle ??= start({ surface: 'kiosk-setup', startOn: 'activation' });
      else if (handle !== null) { ended = true; handle.stop(); }
    } catch { /* optional */ }
  };
}
