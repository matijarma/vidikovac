// The old site's public page openings, read from its /stats/data.json (cutover
// step 3, POST /api/admin/metrics/import). The export is streamed by the old
// worker/stats/export.ts streamRawJson:
//
//   {"days":..,"since":..,"today":..,"timeZone":"Europe/Zagreb","generatedAt":..,
//    "provisional":{"day":..,"hour":..},"consistency":..,"measurementVersions":{..},
//    "rows":[{"day":..,"hour":..,"event":..,"dim1":..,"dim2":..,"count":..},..],
//    "coverage":{..},"complete":true}
//
// and can be tens of megabytes, so it is never parsed whole: the body is
// scanned for flat objects (no row holds a nested one), each is parsed on its
// own, and only page_visible / page_engaged rows of the `public` cohort on a
// surface the new site still has are kept. Every other row (the counters of
// the old screens, sessions and engine, the two session cohorts, retired
// surfaces) is counted as skipped and dropped. An export the old worker cut off
// mid-stream does not end in "complete":true and is refused whole. Pure, so the
// unit project pins it.
import { ENGAGEMENT_EVENTS, isEngagementSurface, type EngagementEvent, type EngagementSurface } from '../../shared/engagement';
import { isCivilDay } from '../open/time';

/** One public engagement cell of the old store. */
export interface LegacyEngagementRow {
  day: string;
  hour: number;
  event: EngagementEvent;
  dim1: EngagementSurface;
  dim2: 'public';
  count: number;
}

export interface LegacyExport {
  rows: LegacyEngagementRow[];
  /** Row objects of the export that were not public engagement on a current surface. */
  skipped: number;
}

/** Larger than any old export of 730 days; a body past it is refused. */
export const LEGACY_IMPORT_MAX_BYTES = 256 * 1024 * 1024;
/** No row object is longer than this; a longer run without a closing brace is not the export. */
const OBJECT_MAX_CHARS = 4_096;
/** A single old cell never held more. */
const COUNT_MAX = 1_000_000;

const ROW_KEYS = ['count', 'day', 'dim1', 'dim2', 'event', 'hour'];
const EVENTS: ReadonlySet<string> = new Set(ENGAGEMENT_EVENTS);
const FLAT_OBJECT = /\{[^{}]*\}/g;

export class LegacyImportError extends Error {}

type Classified = { kind: 'row'; row: LegacyEngagementRow } | { kind: 'skipped' } | { kind: 'other' };

function classify(text: string): Classified {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new LegacyImportError('malformed-object');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { kind: 'other' };
  const keys = Object.keys(value).sort();
  // provisional, measurementVersions and coverage are objects of the envelope, not rows.
  if (keys.join() !== ROW_KEYS.join()) return { kind: 'other' };
  const r = value as Record<string, unknown>;
  if (typeof r.day !== 'string' || !isCivilDay(r.day)) throw new LegacyImportError('malformed-row');
  if (typeof r.hour !== 'number' || !Number.isInteger(r.hour) || r.hour < 0 || r.hour > 23) throw new LegacyImportError('malformed-row');
  if (typeof r.event !== 'string' || typeof r.dim1 !== 'string' || typeof r.dim2 !== 'string') throw new LegacyImportError('malformed-row');
  if (typeof r.count !== 'number' || !Number.isSafeInteger(r.count) || r.count < 0 || r.count > COUNT_MAX) throw new LegacyImportError('malformed-row');
  if (!EVENTS.has(r.event) || r.dim2 !== 'public' || !isEngagementSurface(r.dim1) || r.count === 0) return { kind: 'skipped' };
  return { kind: 'row', row: { day: r.day, hour: r.hour, event: r.event as EngagementEvent, dim1: r.dim1, dim2: 'public', count: r.count } };
}

/** Reads an old /stats/data.json body; throws LegacyImportError when it is not one, or not a complete one. */
export async function readLegacyExport(body: ReadableStream<Uint8Array> | null): Promise<LegacyExport> {
  if (body === null) throw new LegacyImportError('empty-body');
  const decoder = new TextDecoder();
  const reader = body.getReader();
  const out: LegacyExport = { rows: [], skipped: 0 };
  let buffer = '';
  let head = '';
  let tail = '';
  let bytes = 0;
  const scan = (): void => {
    FLAT_OBJECT.lastIndex = 0;
    let consumed = 0;
    for (let m = FLAT_OBJECT.exec(buffer); m !== null; m = FLAT_OBJECT.exec(buffer)) {
      consumed = FLAT_OBJECT.lastIndex;
      const c = classify(m[0]);
      if (c.kind === 'row') out.rows.push(c.row);
      else if (c.kind === 'skipped') out.skipped += 1;
    }
    // Keep only an object that has opened and not yet closed.
    const open = buffer.lastIndexOf('{');
    buffer = open >= consumed ? buffer.slice(open) : '';
    if (buffer.length > OBJECT_MAX_CHARS) throw new LegacyImportError('malformed-object');
  };
  for (;;) {
    const { done, value } = await reader.read();
    const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
    if (!done) {
      bytes += value.byteLength;
      if (bytes > LEGACY_IMPORT_MAX_BYTES) {
        await reader.cancel();
        throw new LegacyImportError('too-large');
      }
    }
    if (head.length < 32) head = (head + text).slice(0, 32);
    tail = (tail + text).slice(-64);
    buffer += text;
    scan();
    if (done) break;
  }
  if (!/^\s*\{"days":/.test(head)) throw new LegacyImportError('not-a-stats-export');
  if (!/"complete":true\}\s*$/.test(tail)) throw new LegacyImportError('incomplete-export');
  return out;
}
