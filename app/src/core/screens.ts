import type { ScreenStop } from './contracts';

let stops: Promise<ScreenStop[]> | undefined;
/** Lazy: fetched for screen setup or stop search, never the lightweight entry graph. */
export function loadStops(fetchImpl: typeof fetch = fetch): Promise<ScreenStop[]> {
  return stops ??= fetchImpl('/data/stops.json').then(async (response) => {
    if (!response.ok) throw new Error('stops-unavailable');
    const data: unknown = await response.json();
    if (!Array.isArray(data)) throw new Error('stops-unavailable');
    return data as ScreenStop[];
  }).catch((error) => { stops = undefined; throw error; });
}
