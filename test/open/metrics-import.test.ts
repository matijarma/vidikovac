// The old site's /stats/data.json, read for cutover step 3 (POST
// /api/admin/metrics/import; worker/stats/legacy-import.ts). The fixture was
// written by the old site's own exporter (origin/main worker/stats/export.ts
// streamRawJson, 1 December 2026) over three days of rows of every kind the old
// store held: the engine, /hitno, sessions, the two session cohorts, the
// retired landing / code-entry / kiosk-setup surfaces, and public openings.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LegacyImportError, readLegacyExport } from '../../worker/stats/legacy-import';

const here = dirname(fileURLToPath(import.meta.url));
const RECORDED = readFileSync(join(here, '../fixtures/metrics/old-stats-data.json'), 'utf8');

/** The body as a stream of `size`-byte chunks, so objects and the end marker straddle chunk boundaries. */
function chunked(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
}

async function refusal(text: string): Promise<string> {
  try {
    await readLegacyExport(chunked(text, 64));
  } catch (error) {
    if (error instanceof LegacyImportError) return error.message;
    throw error;
  }
  return 'accepted';
}

describe('readLegacyExport over a recorded /stats/data.json', () => {
  it('keeps the public openings on surfaces the new site has, and counts every other row as skipped', async () => {
    for (const size of [7, 64, 1 << 16]) {
      const { rows, skipped } = await readLegacyExport(chunked(RECORDED, size));
      expect(rows, `chunk ${size}`).toHaveLength(18);
      expect(skipped, `chunk ${size}`).toBe(21);
      expect(new Set(rows.map((r) => r.dim1))).toEqual(new Set(['dashboard', 'statistika', 'snimka', 'proposal']));
      expect(rows.every((r) => r.dim2 === 'public' && (r.event === 'page_visible' || r.event === 'page_engaged'))).toBe(true);
      expect(rows.find((r) => r.day === '2026-11-29' && r.event === 'page_visible' && r.dim1 === 'statistika')).toEqual({
        day: '2026-11-29', hour: 9, event: 'page_visible', dim1: 'statistika', dim2: 'public', count: 11,
      });
    }
  });

  it('the fixture is compact JSON, so the workers test may re-serialise it byte for byte', () => {
    expect(JSON.stringify(JSON.parse(RECORDED))).toBe(RECORDED);
  });

  it('refuses an export the old worker cut off mid-stream', async () => {
    expect(await refusal(RECORDED.slice(0, RECORDED.indexOf('"coverage"')))).toBe('incomplete-export');
    expect(await refusal(RECORDED.replace('"complete":true', '"complete":false'))).toBe('incomplete-export');
  });

  it('refuses a body that is not a /stats/data.json', async () => {
    expect(await refusal('{"rows":[],"complete":true}')).toBe('not-a-stats-export');
    expect(await refusal('')).toBe('not-a-stats-export');
    expect(await refusal(`{"days":7,"rows":[{"day":"2026-11-28"${' '.repeat(5000)}`)).toBe('malformed-object');
  });

  it('refuses a malformed row instead of skipping it', async () => {
    const bad = RECORDED.replace('"hour":9,"event":"page_visible","dim1":"statistika"', '"hour":25,"event":"page_visible","dim1":"statistika"');
    expect(await refusal(bad)).toBe('malformed-row');
    expect(await refusal(RECORDED.replace('"count":11', '"count":-1'))).toBe('malformed-row');
  });
});
