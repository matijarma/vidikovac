// JSON.stringify's text, in pieces (rework F9, risk R-2). The twin's checkpoint
// is tens of MB of JSON at the day's peak; stringified whole it lived in the
// isolate three times at once (the string, its bytes, their gzip) beside
// everything the twin holds, and pushed a 128 MB isolate over its limit. Walked
// in pieces, only the piece in hand and what has been compressed so far exist.
//
// The pieces joined are exactly `JSON.stringify(value)`: toJSON is called once
// per value with its key, undefined, functions and symbols are dropped from
// objects and become null in arrays, keys go in Object.keys order. Objects are
// walked key by key to OBJECT_DEPTH and arrays item by item to ARRAY_DEPTH (the
// checkpoint's big parts are long arrays of small items: forecast truth frames,
// history cells, visits and expected boardings, episode cursors), strings longer
// than STRING_SLICE are cut into escaped slices, and anything deeper is
// stringified whole. One limit: a value whose toJSON returns an object that has
// a toJSON of its own is stringified differently (JSON.stringify would call the
// second one only on a whole value); nothing the twin checkpoints does that.

/** Characters of a long string per piece. */
export const STRING_SLICE = 64 * 1024;
/** The deepest plain object walked key by key (the top-level value is depth 0). */
export const OBJECT_DEPTH = 4;
/** The deepest array walked item by item. */
export const ARRAY_DEPTH = 5;

type WithToJSON = { toJSON: (key: string) => unknown };

function resolve(value: unknown, key: string): unknown {
  if (value !== null && (typeof value === 'object' || typeof value === 'bigint') && typeof (value as Partial<WithToJSON>).toJSON === 'function') {
    return (value as WithToJSON).toJSON(key);
  }
  return value;
}

const omitted = (value: unknown) => value === undefined || typeof value === 'function' || typeof value === 'symbol';

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** A long string as JSON in slices, never splitting a surrogate pair. */
function* stringPieces(text: string): Generator<string> {
  yield '"';
  for (let from = 0; from < text.length;) {
    let to = Math.min(from + STRING_SLICE, text.length);
    const last = text.charCodeAt(to - 1);
    if (to < text.length && last >= 0xd800 && last <= 0xdbff) to--;
    yield JSON.stringify(text.slice(from, to)).slice(1, -1);
    from = to;
  }
  yield '"';
}

function* walk(value: unknown, depth: number): Generator<string> {
  if (typeof value === 'string') {
    if (value.length > STRING_SLICE) yield* stringPieces(value);
    else yield JSON.stringify(value);
    return;
  }
  if (value === null || typeof value !== 'object') {
    yield JSON.stringify(value) as string;
    return;
  }
  if (Array.isArray(value)) {
    if (depth > ARRAY_DEPTH) {
      yield JSON.stringify(value);
      return;
    }
    yield '[';
    for (let i = 0; i < value.length; i++) {
      if (i > 0) yield ',';
      const item = resolve(value[i], String(i));
      if (omitted(item)) yield 'null';
      else yield* walk(item, depth + 1);
    }
    yield ']';
    return;
  }
  if (depth > OBJECT_DEPTH || !isPlainObject(value)) {
    yield JSON.stringify(value);
    return;
  }
  yield '{';
  let first = true;
  for (const key of Object.keys(value)) {
    const item = resolve((value as Record<string, unknown>)[key], key);
    if (omitted(item)) continue;
    yield `${first ? '' : ','}${JSON.stringify(key)}:`;
    first = false;
    yield* walk(item, depth + 1);
  }
  yield '}';
}

/** `JSON.stringify(value)` in pieces; nothing at all where JSON.stringify gives undefined. */
export function* jsonPieces(value: unknown): Generator<string> {
  const resolved = resolve(value, '');
  if (omitted(resolved)) return;
  yield* walk(resolved, 0);
}
