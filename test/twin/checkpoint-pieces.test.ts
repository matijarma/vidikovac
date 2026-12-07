// The checkpoint is built in pieces (rework F9, risk R-2): worker/twin/json-pieces.ts must give exactly
// JSON.stringify's text, and worker/twin/checkpoint.ts must never hold that text whole, yet store a body any gzip
// reader reads back as the one JSON document.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { ARRAY_DEPTH, OBJECT_DEPTH, STRING_SLICE, jsonPieces } from '../../worker/twin/json-pieces';
import { CHECKPOINT_KEY, CHECKPOINT_MEMBER_CHARS, checkpointBody, readCheckpointAtAnyAge, writeCheckpoint, type TwinCheckpoint } from '../../worker/twin/checkpoint';
import { setTwinRecordingBucketForTest } from '../../worker/twin/seams';
import type { Env } from '../../worker/env';

const joined = (value: unknown) => [...jsonPieces(value)].join('');

class Window {
  constructor(readonly index: number, private readonly items: unknown[]) {}
  toJSON(key: string) {
    return { index: this.index, key, items: this.items };
  }
}

/** Nested `depth` levels deep, an array and an object at every level. */
function deep(depth: number): unknown {
  return depth === 0 ? { leaf: 'é', n: -0 } : { level: depth, list: [deep(depth - 1), depth], more: deep(depth - 1) };
}

/** The shape of a real checkpoint (TwinDO.snapshot), at roughly `mb` megabytes of JSON. */
function checkpointLike(mb: number): TwinCheckpoint {
  const scale = Math.max(1, Math.round(mb));
  const body = (n: number, seed: number) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ v: `tram:${seed}-${i}`, x: 15.97 + i / 1e4, headsign: 'Črnomerec' })));
  const expected = (i: number) => ({ key: i.toString(16).padStart(64, '0'), scope: { platformId: `p${i % 300}`, routeId: String(i % 17), direction: i % 2, mode: 'tram' },
    serviceDate: '2026-12-03', serviceSpellId: JSON.stringify(['6', 0, '2026-12-03']), originalScheduledMs: 1_796_270_000_000 + i, eventId: null,
    eligibility: 'eligible', observedService: false, trustedActiveTripNoService: false, genericCanceled: false, optional: undefined });
  const part = (month: string, n: number) => ({ month, cells: Array.from({ length: n }, (_, i) => ({ bucketStartMs: i, count: i, mean: i / 3 })),
    visits: Array.from({ length: n }, (_, i) => ({ stop: `s${i}`, atMs: i })), coverage: [], expected: Array.from({ length: n }, (_, i) => expected(i)) });
  const delivery = (sequence: number, n: number) => ({ version: 2, source: 'a'.repeat(64), sequence, fromMs: 0, throughMs: 900_000, ...part('2026-12', n) });
  return {
    version: 1,
    savedAtMs: 1_796_270_000_000,
    deploymentId: 'deployment',
    releaseId: null,
    collector: { poll: { sequence: 3, nextFetchAtMs: 1 }, lastAcceptedHeaderSec: 2, unknown: undefined } as never,
    state: JSON.stringify({ tracks: Object.fromEntries(Array.from({ length: 300 * scale }, (_, i) => [`v${i}`, { fixes: [{ lon: 15.9, lat: 45.8, atSec: i }], note: 'čćđšž 🚋' }])) }),
    forecast: {
      truth: Array.from({ length: 20 * scale }, (_, i) => ({ receivedAtMs: i, body: body(400, i) })),
      issues: Array.from({ length: 5 * scale }, (_, i) => ({ slot: i, issuedAtMs: i, body: body(1600, i) })),
      graded: [[10, 3], [60, 2]],
      latest: null,
      daily: [{ mode: 'tram', day: '2026-12-03', horizon: 10, provenance: '{"a":1}', body: body(200, 9) }],
      prunedBefore: null,
    },
    observation: {
      cursors: Array.from({ length: 150 }, (_, i) => [i.toString(16).padStart(64, '0'), { body: body(20, i), cursor: i, nextDue: i, rank: i }]),
      aliases: [], lastReceipt: null, persistedThroughMs: 0, counters: { a: 1 }, prunedDay: null, expected: null,
      window: new Window(7, []).toJSON('window') as never,
      unacked: [delivery(1, 600 * scale), delivery(2, 600 * scale)],
      retryAtMs: 0, failures: 0,
    } as never,
    counters: { day: '2026-12-03', hour: 7, rows: [{ day: '2026-12-03', hour: 7, event: 'twin_tick', dim1: 'ok', dim2: 'warm', count: 9 }], unsent: [] },
  } as TwinCheckpoint;
}

afterEach(() => {
  vi.restoreAllMocks();
  setTwinRecordingBucketForTest(null);
});

describe('jsonPieces', () => {
  it('joins to exactly JSON.stringify', () => {
    const symbol = Symbol('s');
    const sparse = [1, , 3]; // eslint-disable-line no-sparse-arrays
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { b: 1, a: [2] });
    const values: unknown[] = [
      null, true, 0, -0, 1.5e300, NaN, -Infinity, 'plain', '', '"quoted" \\ back\nnew line\u0000nul',
      [], {}, [undefined, () => 1, symbol, null], { a: undefined, b: () => 1, c: symbol, d: null, e: [undefined] },
      { 2: 'two', b: 'b', 1: 'one', a: 'a' }, sparse, nullProto, new Map([[1, 2]]), new Set([1]), new Date(0),
      // eslint-disable-next-line no-new-wrappers
      { boxed: [new Number(3), new String('s'), new Boolean(false)] },
      { window: new Window(3, [new Window(4, [{ deep: true }])]), list: [new Window(5, [])] },
      deep(OBJECT_DEPTH + ARRAY_DEPTH + 2),
      { text: 'č'.repeat(STRING_SLICE * 2 + 7), emoji: '🚋'.repeat(STRING_SLICE) },
    ];
    for (const value of values) expect(joined(value)).toBe(JSON.stringify(value));
  });

  it('gives nothing where JSON.stringify gives undefined', () => {
    expect([...jsonPieces(undefined)]).toEqual([]);
    expect([...jsonPieces(() => 1)]).toEqual([]);
  });

  it('cuts a long string into escaped slices, never between the two halves of a surrogate pair', () => {
    for (const offset of [-2, -1, 0, 1]) {
      const text = `${'a'.repeat(STRING_SLICE + offset)}🚋\ud800x\udc00"\\${'b'.repeat(STRING_SLICE)}`;
      const pieces = [...jsonPieces({ text })];
      expect(pieces.join('')).toBe(JSON.stringify({ text }));
      expect(Math.max(...pieces.map((p) => p.length))).toBeLessThanOrEqual(STRING_SLICE + 16);
    }
  });

  it('keeps every piece of a checkpoint-shaped snapshot small', () => {
    const snapshot = checkpointLike(20);
    const text = JSON.stringify(snapshot);
    expect(text.length).toBeGreaterThan(18_000_000);
    let longest = 0;
    let rebuilt = '';
    for (const piece of jsonPieces(snapshot)) {
      longest = Math.max(longest, piece.length);
      rebuilt += piece;
    }
    expect(rebuilt).toBe(text);
    // A long string's slice, escaped (the forecast and state strings), or one small item of a long array.
    expect(longest).toBeLessThan(STRING_SLICE * 1.25);
  });
});

describe('checkpointBody', () => {
  it('is JSON.stringify(snapshot), gzipped a member at a time, and never holds the text whole', () => {
    const snapshot = checkpointLike(8);
    const text = JSON.stringify(snapshot);
    const stringify = vi.spyOn(JSON, 'stringify');
    const { body, rawBytes } = checkpointBody(snapshot);
    const longest = Math.max(...stringify.mock.results.map((r) => (typeof r.value === 'string' ? r.value.length : 0)));
    stringify.mockRestore();
    expect(longest).toBeLessThan(STRING_SLICE * 1.25);
    const raw = gunzipSync(body);
    expect(new TextDecoder().decode(raw)).toBe(text);
    expect(rawBytes).toBe(raw.byteLength);
    // More than one gzip member: the body starts a member again past the first megabyte of text.
    const starts = [...body.keys()].filter((i) => body[i] === 0x1f && body[i + 1] === 0x8b && body[i + 2] === 8 && body[i + 3] === 0).length;
    expect(starts).toBeGreaterThanOrEqual(Math.floor(rawBytes / (CHECKPOINT_MEMBER_CHARS * 3)));
    expect(starts).toBeGreaterThan(1);
  });

  it('writes and reads back a multi-member checkpoint whole', async () => {
    const objects = new Map<string, Uint8Array>();
    const puts: { key: string; options: unknown }[] = [];
    setTwinRecordingBucketForTest({
      put: async (key: string, value: Uint8Array, options: unknown) => { objects.set(key, value.slice()); puts.push({ key, options }); },
      get: async (key: string) => {
        const bytes = objects.get(key);
        return bytes ? { arrayBuffer: async () => bytes.slice().buffer } : null;
      },
    } as unknown as R2Bucket);
    const snapshot = checkpointLike(4);
    const written = await writeCheckpoint({} as Env, snapshot);
    expect(written.key).toBe(CHECKPOINT_KEY);
    expect(written.rawBytes).toBe(new TextEncoder().encode(JSON.stringify(snapshot)).byteLength);
    expect(written.gzBytes).toBe(objects.get(CHECKPOINT_KEY)!.byteLength);
    expect(puts[0].options).toMatchObject({ sha256: written.sha256, customMetadata: { rawBytes: String(written.rawBytes) } });
    const read = await readCheckpointAtAnyAge({} as Env, snapshot.savedAtMs + 60_000);
    expect(read?.fresh).toBe(true);
    expect(read?.checkpoint).toEqual(JSON.parse(JSON.stringify(snapshot)));
  });
});
