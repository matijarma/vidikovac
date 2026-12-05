// GET /api/radar/zagreb.png inside FeedDO: the 120-pixel crop of DHMZ's latest
// composite around Zagreb (R3), kept in the object's memory for at most five
// minutes and never past the composite's thirty-minute limit, credited in a
// header. Any failure (no composite, an old one, one of another size, a decode
// error) is a 503 that nothing caches: no image is served from an old
// composite (R3 D-C). One crop is made at a time.
import type { FetchContext } from './schema';
import { json } from '../http';
import { RADAR_MAX_AGE_MS, radarCrop, radarTimestamp } from './modules/dhmz-radar';
import { TTL_HEADER } from './feed-stub';

export const RADAR_FRESH_SECONDS = 300;

interface Crop {
  png: Uint8Array;
  lastModified: string;
  /** Epoch ms of the composite. */
  at: number;
  madeAtMs: number;
}

export class RadarImage {
  private crop: Crop | null = null;
  private inflight: Promise<Crop> | null = null;

  constructor(private readonly context: () => FetchContext) {}

  async respond(now: Date = new Date()): Promise<Response> {
    const nowMs = now.getTime();
    try {
      let crop = this.crop;
      if (!crop || nowMs - crop.madeAtMs >= RADAR_FRESH_SECONDS * 1000 || this.lifetime(crop, nowMs) <= 0) {
        crop = await this.make(now);
      }
      const seconds = this.lifetime(crop, nowMs);
      return new Response(crop.png, {
        headers: {
          'content-type': 'image/png',
          'cache-control': `public, max-age=${seconds}`,
          'x-attribution': 'Izvor: DHMZ',
          'last-modified': crop.lastModified,
          [TTL_HEADER]: String(seconds),
        },
      });
    } catch {
      return json({ error: 'radar-unavailable' }, 503, { 'cache-control': 'no-store', [TTL_HEADER]: '0' });
    }
  }

  /** Seconds the crop may still be kept: five minutes at most, never past the composite's age limit. */
  private lifetime(crop: Crop, nowMs: number): number {
    const kept = RADAR_FRESH_SECONDS - Math.floor((nowMs - crop.madeAtMs) / 1000);
    return Math.max(0, Math.min(kept, Math.floor((crop.at + RADAR_MAX_AGE_MS - nowMs) / 1000)));
  }

  private make(now: Date): Promise<Crop> {
    if (this.inflight) return this.inflight;
    const task = (async () => {
      const { png, lastModified } = await radarCrop(this.context());
      const at = radarTimestamp(lastModified, now);
      const crop = { png, lastModified, at, madeAtMs: now.getTime() };
      this.crop = crop;
      return crop;
    })().finally(() => { this.inflight = null; });
    this.inflight = task;
    return task;
  }
}
