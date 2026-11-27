// /d/'s side of the optional engagement count (engagement-hooks.ts loads the
// collector after the page). Its own module, so only the /d/ entry carries it.
import type { EngagementHandle, EngagementOptions } from './engagement';
import { engage } from './engagement-hooks';

/** The session surface the /d/ entry hands over: only the subscriptions and the snapshot this needs. */
export interface EngagementSession {
  onJoined(listener: (snapshot: { phase: string; dataToken: string | null }) => void): () => void;
  onClose(listener: (code: number) => void): () => void;
  onExpired(listener: () => void): () => void;
  onError(listener: (error: string) => void): () => void;
  snapshot(): { phase: string };
}

/**
 * Starts only once the room has authenticated this tab (onJoined), with the
 * data token the session already holds; counts only while the session is live;
 * a reconnect resumes the same collector; expiry or a closed session ends it.
 * The session's own counters (panel_open, export) are untouched by this. The
 * subscriptions are made at once, so no join is missed while the collector loads.
 */
export function watchSessionEngagement(session: EngagementSession, start: (options: EngagementOptions) => EngagementHandle = (o) => engage(o)): () => void {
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
