export const NET_MESSAGE = 'kajima-net';
export const SKIP_WAITING = 'SKIP_WAITING';

/** Transport status, not the status or observation time of the snapshot in the response body. */
export interface NetMessage {
  type: typeof NET_MESSAGE;
  resource?: string;
  ok: boolean;
  /** Cache-write time of the copy served, if known. */
  at?: string;
}

/** Only selectors that identify a public answer; unrelated query parameters never go into messages. */
export function liveResourceKey({ pathname, searchParams }: URL): string {
  const fields = pathname === '/api/city/departures' ? ['operator', 'stop']
    : pathname === '/api/city/arrivals' ? ['platform', 'route', 'direction'] : [];
  const selectors = new URLSearchParams();
  for (const field of fields) {
    const value = searchParams.get(field);
    if (value !== null) selectors.set(field, value);
  }
  const query = selectors.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/** The worker writes ISO times; Date.parse alone also accepts strings such as '5'. */
export function parseCacheTime(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const canonical = new Date(ms).toISOString();
  return value === canonical || value === canonical.replace('.000Z', 'Z') ? ms : null;
}
