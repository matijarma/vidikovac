#!/usr/bin/env node
// A local stand-in for ZET's GTFS-realtime feed (https://www.zet.hr/gtfs-rt-protobuf),
// so the app can be reviewed with realistic vehicles without ever polling ZET.
// It replays one local hour of a sealed calibration day that the twin recorded,
// time shifted so the feed looks live: the frame whose header says
// hourStart+X is served at serverStart+X, and after the hour the replay loops
// back to its first frame, shifted by one more hour per loop. Every request
// answers the latest frame whose shifted instant is at or before now.
//
// Every absolute time in a served frame moves by the same delta: the feed
// header timestamp, each vehicle and trip update timestamp, stop time arrival
// and departure times, and alert active periods. Trip start dates
// (TripDescriptor.start_date, YYYYMMDD) move by the whole days between the
// recorded service day and the service day the shifted hour falls on (a
// service day runs from 04:00 local to 04:00 the next morning). Delays and
// every other byte stay as recorded: a minimal protobuf walker rewrites only
// those fields and the lengths of the messages that hold them.
//
// It never contacts ZET or any other upstream. It reads the corpus read-only
// and listens on 127.0.0.1 only. The twin reaches it under APP_ENV=test with
// ZET_RT_URL=http://127.0.0.1:<port>/gtfs-rt-protobuf.
//
//   node scripts/replay-server.mjs [--corpus <dir>] [--hour <HH>] [--port <n>] [--verbose]
//     --corpus <dir>  a sealed corpus day (default /data/projects/kajima/rework-private/corpus/2026-12-03/)
//     --hour <HH>     local Europe/Zagreb hour of its service day, 00 to 23 (default 16, a busy
//                     afternoon; 07 is the morning peak). 00 to 03 are the small hours after the
//                     service date's midnight, the tail of that service day.
//     --port <n>      TCP port on 127.0.0.1 (default 18726; 0 picks a free one)
//     --verbose       one log line per request (otherwise only the startup line)
//
//   GET /gtfs-rt-protobuf  the current frame, application/x-protobuf, with a strong ETag;
//                          If-None-Match naming the current ETag answers 304
//   GET /health            JSON: corpus, hour, frame count, current frame's original and shifted time
//   anything else          404
//
// Corpus layout. The service date comes from manifest.json (serviceDate), or
// from the directory name. Frames sit in objects/zet-rt/ in two mirrored
// shapes, the same bytes under two names:
//   objects/zet-rt/YYYY/MM/DD/HHMMSS-<headerEpochSeconds>.pb             (UTC date and time of the header)
//   objects/zet-rt/capture/YYYY/MM/DD/<fetchEpochMs>-<seq>-<sha256>.pb   (UTC date of the fetch, with
//                                                                         sibling .json and .processing.json)
// Only the one or two UTC day directories the hour touches are listed, and
// only that hour's frames are read. The first shape is used when it has
// frames for the hour, the second otherwise. A frame's capture instant is the
// header timestamp inside the protobuf, the file name only where the header
// has none.

import { createHash } from 'node:crypto';
import { closeSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_CORPUS = '/data/projects/kajima/rework-private/corpus/2026-12-03/';
export const DEFAULT_HOUR = 16;
export const DEFAULT_PORT = 18726;
export const HOST = '127.0.0.1';
export const FEED_PATH = '/gtfs-rt-protobuf';
export const HEALTH_PATH = '/health';
export const HOUR_SEC = 3600;
/** Local hour at which ZET's service day turns over: earlier hours belong to the previous date. */
export const SERVICE_DAY_START_HOUR = 4;
/** How far outside the hour a file name may lie and still be read for its header. */
const NAME_MARGIN_SEC = 120;

const USAGE = 'usage: node scripts/replay-server.mjs [--corpus <dir>] [--hour <HH>] [--port <n>] [--verbose]';

// ---------------------------------------------------------------------------
// Protobuf walker
// ---------------------------------------------------------------------------

const TIME = 'time';
const DATE = 'date';

/**
 * The GTFS-realtime messages the shift descends into, by field number
 * (gtfs-realtime.proto): a nested message's name, TIME (an epoch-seconds
 * varint) or DATE (a YYYYMMDD string). Fields not listed are copied as bytes.
 * @type {Record<string, Record<number, string>>}
 */
const SCHEMA = {
  FeedMessage: { 1: 'FeedHeader', 2: 'FeedEntity' },
  FeedHeader: { 3: TIME },
  FeedEntity: { 3: 'TripUpdate', 4: 'VehiclePosition', 5: 'Alert' },
  TripUpdate: { 1: 'TripDescriptor', 2: 'StopTimeUpdate', 4: TIME, 6: 'TripProperties' },
  StopTimeUpdate: { 2: 'StopTimeEvent', 3: 'StopTimeEvent' },
  // time, and the experimental scheduled_time; delay (1) is left alone.
  StopTimeEvent: { 2: TIME, 4: TIME },
  TripDescriptor: { 3: DATE },
  TripProperties: { 2: DATE },
  VehiclePosition: { 1: 'TripDescriptor', 5: TIME },
  Alert: { 1: 'TimeRange', 5: 'EntitySelector' },
  TimeRange: { 1: TIME, 2: TIME },
  EntitySelector: { 4: 'TripDescriptor' },
};

/**
 * Reads a varint that must fit a double exactly (tags and lengths).
 * @param {Uint8Array} buf
 * @param {number} pos
 * @returns {[number, number]} value and the position after it
 */
function readUint(buf, pos) {
  let value = 0;
  let scale = 1;
  for (let i = 0; i < 8; i += 1) {
    if (pos >= buf.length) throw new RangeError('truncated varint');
    const byte = buf[pos++];
    value += (byte & 0x7f) * scale;
    if ((byte & 0x80) === 0) return [value, pos];
    scale *= 128;
  }
  throw new RangeError('varint too long for a tag or length');
}

/**
 * @param {Uint8Array} buf
 * @param {number} pos
 * @returns {number} the position after the varint at pos
 */
function skipVarint(buf, pos) {
  for (let i = 0; i < 10; i += 1) {
    if (pos >= buf.length) throw new RangeError('truncated varint');
    if ((buf[pos++] & 0x80) === 0) return pos;
  }
  throw new RangeError('varint longer than ten bytes');
}

/**
 * The varint in buf[start, end) as a number, or null when it is longer than
 * seven bytes (beyond 2^49: no epoch time, a negative int64 for instance).
 * @param {Uint8Array} buf
 * @param {number} start
 * @param {number} end
 * @returns {number | null}
 */
function smallVarint(buf, start, end) {
  if (end - start > 7) return null;
  let value = 0;
  let scale = 1;
  for (let pos = start; pos < end; pos += 1) {
    value += (buf[pos] & 0x7f) * scale;
    scale *= 128;
  }
  return value;
}

/**
 * @param {number} value a non-negative integer below 2^53
 * @returns {Uint8Array}
 */
export function encodeVarint(value) {
  const out = [];
  let rest = value;
  while (rest >= 0x80) {
    out.push((rest % 128) | 0x80);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
  return Uint8Array.from(out);
}

/**
 * A YYYYMMDD date moved by whole days, or null when the text is no such date.
 * @param {string} text
 * @param {number} days
 * @returns {string | null}
 */
export function shiftDate(text, days) {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`;
}

/**
 * Rewrites the message in buf[start, end); null when nothing in it changed.
 * @param {Uint8Array} buf
 * @param {number} start
 * @param {number} end
 * @param {string} type
 * @param {number} deltaSec
 * @param {number} dayShift
 * @returns {Uint8Array | null}
 */
function rewrite(buf, start, end, type, deltaSec, dayShift) {
  const fields = SCHEMA[type];
  /** @type {Uint8Array[]} */
  const parts = [];
  let copyFrom = start;
  let pos = start;
  while (pos < end) {
    const [tag, afterTag] = readUint(buf, pos);
    pos = afterTag;
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    const kind = fields[field];
    if (wire === 0) {
      const valueStart = pos;
      pos = skipVarint(buf, pos);
      if (kind === TIME && deltaSec !== 0) {
        const value = smallVarint(buf, valueStart, pos);
        // 0 is the proto default and means absent: it stays 0.
        if (value !== null && value > 0 && value + deltaSec > 0) {
          parts.push(buf.subarray(copyFrom, valueStart), encodeVarint(value + deltaSec));
          copyFrom = pos;
        }
      }
    } else if (wire === 2) {
      const [length, contentStart] = readUint(buf, pos);
      const contentEnd = contentStart + length;
      if (contentEnd > end) throw new RangeError(`field ${field} of ${type} overruns its message`);
      pos = contentEnd;
      /** @type {Uint8Array | null} */
      let replacement = null;
      if (kind !== undefined && kind in SCHEMA) {
        replacement = rewrite(buf, contentStart, contentEnd, kind, deltaSec, dayShift);
      } else if (kind === DATE && dayShift !== 0) {
        const shifted = shiftDate(Buffer.from(buf.buffer, buf.byteOffset + contentStart, length).toString('latin1'), dayShift);
        if (shifted !== null) replacement = Buffer.from(shifted, 'latin1');
      }
      if (replacement !== null) {
        parts.push(buf.subarray(copyFrom, afterTag), encodeVarint(replacement.length), replacement);
        copyFrom = pos;
      }
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      throw new RangeError(`unsupported wire type ${wire} in ${type}`);
    }
    if (pos > end) throw new RangeError(`field ${field} of ${type} is truncated`);
  }
  if (parts.length === 0) return null;
  parts.push(buf.subarray(copyFrom, end));
  return Buffer.concat(parts);
}

/**
 * A GTFS-realtime FeedMessage with every absolute time moved by deltaSec and
 * every trip start date by dayShift days; all other bytes as they were. The
 * input itself comes back when nothing changed. Throws on a malformed frame.
 * @param {Uint8Array} bytes
 * @param {number} deltaSec
 * @param {number} [dayShift]
 * @returns {Uint8Array}
 */
export function shiftFeed(bytes, deltaSec, dayShift = 0) {
  if (!Number.isInteger(deltaSec) || !Number.isInteger(dayShift)) throw new TypeError('shift by whole seconds and whole days');
  return rewrite(bytes, 0, bytes.length, 'FeedMessage', deltaSec, dayShift) ?? bytes;
}

/**
 * The FeedHeader timestamp in seconds, or null when absent or zero.
 * @param {Uint8Array} bytes
 * @returns {number | null}
 */
export function headerTimestamp(bytes) {
  let found = null;
  let pos = 0;
  while (pos < bytes.length) {
    const [tag, afterTag] = readUint(bytes, pos);
    pos = afterTag;
    const wire = tag % 8;
    if (wire === 0) pos = skipVarint(bytes, pos);
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else if (wire === 2) {
      const [length, contentStart] = readUint(bytes, pos);
      pos = contentStart + length;
      if (tag === (1 << 3 | 2)) {
        let inner = contentStart;
        while (inner < pos) {
          const [innerTag, afterInner] = readUint(bytes, inner);
          inner = afterInner;
          const innerWire = innerTag % 8;
          if (innerWire === 0) {
            const next = skipVarint(bytes, inner);
            if (innerTag === (3 << 3 | 0)) found = smallVarint(bytes, inner, next);
            inner = next;
          } else if (innerWire === 2) {
            const [innerLength, innerStart] = readUint(bytes, inner);
            inner = innerStart + innerLength;
          } else if (innerWire === 1) inner += 8;
          else if (innerWire === 5) inner += 4;
          else throw new RangeError(`unsupported wire type ${innerWire} in FeedHeader`);
        }
      }
    } else throw new RangeError(`unsupported wire type ${wire} in FeedMessage`);
    if (pos > bytes.length) throw new RangeError('truncated FeedMessage');
  }
  return found !== null && found > 0 ? found : null;
}

// ---------------------------------------------------------------------------
// Europe/Zagreb clock and service days
// ---------------------------------------------------------------------------

const ZAGREB = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Zagreb', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

/**
 * Europe/Zagreb wall clock at an instant.
 * @param {number} epochSec
 * @returns {{ year: number, month: number, day: number, hour: number, minute: number, second: number }}
 */
export function zagrebClock(epochSec) {
  /** @type {Record<string, number>} */
  const parts = {};
  for (const part of ZAGREB.formatToParts(new Date(epochSec * 1000))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
}

/**
 * Seconds Europe/Zagreb is ahead of UTC at an instant (3600 or 7200).
 * @param {number} epochSec
 * @returns {number}
 */
function zagrebOffsetSec(epochSec) {
  const c = zagrebClock(Math.floor(epochSec));
  return Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute, c.second) / 1000 - Math.floor(epochSec);
}

/**
 * The instant a Zagreb wall-clock hour starts; day may overflow the month.
 * @param {number} year
 * @param {number} month 1 to 12
 * @param {number} day
 * @param {number} hour
 * @returns {number} epoch seconds
 */
export function zagrebEpoch(year, month, day, hour) {
  const naive = Date.UTC(year, month - 1, day, hour) / 1000;
  const guess = naive - zagrebOffsetSec(naive);
  return naive - zagrebOffsetSec(guess);
}

/**
 * The UTC window of a local hour of a service day (YYYY-MM-DD). Hours before
 * SERVICE_DAY_START_HOUR are the small hours of the next calendar date.
 * @param {string} serviceDate
 * @param {number} hour
 * @returns {{ startSec: number, endSec: number }}
 */
export function hourWindow(serviceDate, hour) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(serviceDate);
  if (!match) throw new RangeError(`service date ${serviceDate} is not YYYY-MM-DD`);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new RangeError(`hour ${hour} is not 0 to 23`);
  const next = hour < SERVICE_DAY_START_HOUR ? 1 : 0;
  const startSec = zagrebEpoch(Number(match[1]), Number(match[2]), Number(match[3]) + next, hour);
  return { startSec, endSec: startSec + HOUR_SEC };
}

/**
 * The service day an instant falls on, as whole days since 1970-01-01.
 * @param {number} epochSec
 * @returns {number}
 */
function serviceDayNumber(epochSec) {
  const c = zagrebClock(epochSec);
  return Date.UTC(c.year, c.month - 1, c.day) / 86_400_000 - (c.hour < SERVICE_DAY_START_HOUR ? 1 : 0);
}

/**
 * Whole days between the service day of the recorded hour and the service
 * day its shifted start falls on: what trip start dates move by.
 * @param {number} hourStartSec
 * @param {number} deltaSec
 * @returns {number}
 */
export function dayShiftFor(hourStartSec, deltaSec) {
  return serviceDayNumber(hourStartSec + deltaSec) - serviceDayNumber(hourStartSec);
}

// ---------------------------------------------------------------------------
// Frame discovery and selection
// ---------------------------------------------------------------------------

const LEGACY_NAME = /^\d{6}-(\d{9,11})\.pb$/;
const CAPTURE_NAME = /^(\d{12,14})-\d+-[0-9a-f]+\.pb$/;

/**
 * @param {string} dir
 * @returns {string[]} file names, none when the directory is missing
 */
function listDir(dir) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * The UTC day directories (YYYY/MM/DD) from one instant to another.
 * @param {number} fromSec
 * @param {number} toSec
 * @returns {string[]}
 */
export function utcDayDirs(fromSec, toSec) {
  const dirs = [];
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  for (let day = Math.floor(fromSec / 86400); day <= Math.floor(toSec / 86400); day += 1) {
    const d = new Date(day * 86_400_000);
    dirs.push(`${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`);
  }
  return dirs;
}

/**
 * The files that may hold frames of [startSec, endSec), by name alone.
 * @param {string} corpus
 * @param {number} startSec
 * @param {number} endSec
 * @returns {{ layout: 'legacy' | 'capture', candidates: Array<{ file: string, nameSec: number }> }}
 */
export function discoverFrames(corpus, startSec, endSec) {
  const from = startSec - NAME_MARGIN_SEC;
  const to = endSec + NAME_MARGIN_SEC;
  /** @type {Array<{ file: string, nameSec: number }>} */
  const legacy = [];
  /** @type {Array<{ file: string, nameSec: number }>} */
  const capture = [];
  for (const day of utcDayDirs(from, to)) {
    const legacyDir = join(corpus, 'objects', 'zet-rt', day);
    for (const name of listDir(legacyDir)) {
      const match = LEGACY_NAME.exec(name);
      const sec = match ? Number(match[1]) : NaN;
      if (sec >= from && sec < to) legacy.push({ file: join(legacyDir, name), nameSec: sec });
    }
    const captureDir = join(corpus, 'objects', 'zet-rt', 'capture', day);
    for (const name of listDir(captureDir)) {
      const match = CAPTURE_NAME.exec(name);
      const sec = match ? Math.floor(Number(match[1]) / 1000) : NaN;
      if (sec >= from && sec < to) capture.push({ file: join(captureDir, name), nameSec: sec });
    }
  }
  const byName = (/** @type {{ nameSec: number }} */ a, /** @type {{ nameSec: number }} */ b) => a.nameSec - b.nameSec;
  return legacy.length > 0
    ? { layout: 'legacy', candidates: legacy.sort(byName) }
    : { layout: 'capture', candidates: capture.sort(byName) };
}

/**
 * The corpus's service date: manifest.json's serviceDate (read from the
 * file's head only), else a YYYY-MM-DD directory name.
 * @param {string} corpus
 * @returns {string}
 */
export function readServiceDate(corpus) {
  try {
    const fd = openSync(join(corpus, 'manifest.json'), 'r');
    try {
      const head = Buffer.alloc(4096);
      const read = readSync(fd, head, 0, head.length, 0);
      const match = /"serviceDate"\s*:\s*"(\d{4}-\d{2}-\d{2})"/.exec(head.subarray(0, read).toString('utf8'));
      if (match) return match[1];
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
  }
  const name = /^\d{4}-\d{2}-\d{2}$/.exec(basename(resolve(corpus)));
  if (name) return name[0];
  throw new Error(`${corpus}: no serviceDate in manifest.json and no YYYY-MM-DD directory name`);
}

/**
 * @typedef {{ headerSec: number, bytes: Uint8Array, file?: string }} Frame
 * @typedef {{ corpus: string, serviceDate: string, hour: number, startSec: number, endSec: number,
 *   layout: string, frames: Frame[], unreadable: number }} LoadedHour
 */

/**
 * Reads one local hour of a corpus: the frames whose header timestamp lies in
 * the hour, one per distinct timestamp, in time order.
 * @param {{ corpus: string, hour: number }} options
 * @returns {LoadedHour}
 */
export function loadHour({ corpus, hour }) {
  const serviceDate = readServiceDate(corpus);
  const { startSec, endSec } = hourWindow(serviceDate, hour);
  const { layout, candidates } = discoverFrames(corpus, startSec, endSec);
  /** @type {Map<number, Frame>} */
  const byHeader = new Map();
  let unreadable = 0;
  for (const candidate of candidates) {
    const bytes = readFileSync(candidate.file);
    let headerSec;
    try {
      headerSec = headerTimestamp(bytes) ?? candidate.nameSec;
      shiftFeed(bytes, 0, 0);
    } catch {
      unreadable += 1;
      continue;
    }
    if (headerSec < startSec || headerSec >= endSec || byHeader.has(headerSec)) continue;
    byHeader.set(headerSec, { headerSec, bytes, file: candidate.file });
  }
  const frames = [...byHeader.values()].sort((a, b) => a.headerSec - b.headerSec);
  return { corpus, serviceDate, hour, startSec, endSec, layout, frames, unreadable };
}

/**
 * The frame to serve: the latest whose offset into the hour is at or before
 * the elapsed time, on a timeline that repeats every periodMs in both
 * directions (so before the first frame of the first loop comes the last
 * frame of the loop before it).
 * @param {number[]} offsetsMs ascending, each in [0, periodMs)
 * @param {number} elapsedMs time since the server's start
 * @param {number} [periodMs]
 * @returns {{ index: number, loop: number }}
 */
export function selectFrame(offsetsMs, elapsedMs, periodMs = HOUR_SEC * 1000) {
  if (offsetsMs.length === 0) throw new RangeError('no frames to select from');
  let loop = Math.floor(elapsedMs / periodMs);
  const within = elapsedMs - loop * periodMs;
  let low = 0;
  let high = offsetsMs.length - 1;
  let index = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (offsetsMs[mid] <= within) {
      index = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (index === -1) {
    loop -= 1;
    index = offsetsMs.length - 1;
  }
  return { index, loop };
}

/**
 * @typedef {{ index: number, loop: number, deltaSec: number, dayShift: number, originalSec: number,
 *   shiftedSec: number, bytes: Uint8Array, etag: string }} Served
 */

/**
 * The replay clock: hourStartSec maps to serverStartSec, one extra hour of
 * shift per loop. at(nowMs) gives the frame to serve, shifted, with its ETag.
 * @param {{ frames: Frame[], hourStartSec: number, serverStartSec: number }} options
 */
export function createReplay({ frames, hourStartSec, serverStartSec }) {
  if (frames.length === 0) throw new RangeError('no frames to replay');
  if (!Number.isInteger(serverStartSec) || !Number.isInteger(hourStartSec)) throw new TypeError('whole seconds only');
  const offsetsMs = frames.map((frame) => (frame.headerSec - hourStartSec) * 1000);
  const baseDeltaSec = serverStartSec - hourStartSec;
  /** @type {(Served & { key: string }) | null} */
  let last = null;
  return {
    frames,
    hourStartSec,
    serverStartSec,
    baseDeltaSec,
    /**
     * @param {number} nowMs
     * @returns {Served}
     */
    at(nowMs) {
      const { index, loop } = selectFrame(offsetsMs, nowMs - serverStartSec * 1000);
      const key = `${loop}:${index}`;
      if (last === null || last.key !== key) {
        const deltaSec = baseDeltaSec + loop * HOUR_SEC;
        const dayShift = dayShiftFor(hourStartSec, deltaSec);
        const bytes = shiftFeed(frames[index].bytes, deltaSec, dayShift);
        const etag = `"${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}"`;
        const originalSec = frames[index].headerSec;
        last = { key, index, loop, deltaSec, dayShift, originalSec, shiftedSec: originalSec + deltaSec, bytes, etag };
      }
      return last;
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/**
 * Whether an If-None-Match header names the ETag (weak comparison, RFC 9110).
 * @param {string | string[] | undefined} header
 * @param {string} etag
 * @returns {boolean}
 */
export function etagMatches(header, etag) {
  if (header === undefined) return false;
  const value = Array.isArray(header) ? header.join(',') : header;
  if (value.trim() === '*') return true;
  const bare = etag.replace(/^W\//, '');
  return value.split(',').some((candidate) => candidate.trim().replace(/^W\//, '') === bare);
}

/** @param {number} sec */
const iso = (sec) => new Date(sec * 1000).toISOString();

/**
 * The request handler: the feed, its health, 404 for anything else.
 * @param {ReturnType<typeof createReplay>} replay
 * @param {{ now?: () => number, verbose?: boolean, log?: (line: string) => void,
 *   info?: { corpus?: string, serviceDate?: string, hour?: number, layout?: string } }} [options]
 * @returns {(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => void}
 */
export function createHandler(replay, { now = Date.now, verbose = false, log = console.log, info = {} } = {}) {
  return (request, response) => {
    const method = request.method ?? 'GET';
    const path = new URL(request.url ?? '/', `http://${HOST}`).pathname;
    const readable = method === 'GET' || method === 'HEAD';
    let note = '';
    if (readable && path === FEED_PATH) {
      const frame = replay.at(now());
      note = ` frame ${frame.index} loop ${frame.loop} ${frame.etag}`;
      if (etagMatches(request.headers['if-none-match'], frame.etag)) {
        response.writeHead(304, { etag: frame.etag, 'cache-control': 'no-cache' });
        response.end();
      } else {
        response.writeHead(200, {
          'content-type': 'application/x-protobuf',
          'content-length': frame.bytes.length,
          etag: frame.etag,
          'last-modified': new Date(frame.shiftedSec * 1000).toUTCString(),
          'cache-control': 'no-cache',
        });
        response.end(method === 'HEAD' ? undefined : frame.bytes);
      }
    } else if (readable && path === HEALTH_PATH) {
      const frame = replay.at(now());
      const body = JSON.stringify({
        ok: true,
        corpus: info.corpus ?? null,
        serviceDate: info.serviceDate ?? null,
        hour: info.hour ?? null,
        layout: info.layout ?? null,
        window: { start: iso(replay.hourStartSec), end: iso(replay.hourStartSec + HOUR_SEC) },
        frames: replay.frames.length,
        serverStart: iso(replay.serverStartSec),
        now: new Date(now()).toISOString(),
        current: {
          index: frame.index,
          loop: frame.loop,
          etag: frame.etag,
          originalSec: frame.originalSec,
          original: iso(frame.originalSec),
          shiftedSec: frame.shiftedSec,
          shifted: iso(frame.shiftedSec),
          deltaSec: frame.deltaSec,
          dayShift: frame.dayShift,
        },
      }, null, 2);
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(method === 'HEAD' ? undefined : `${body}\n`);
    } else {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found\n');
    }
    if (verbose) log(`${new Date(now()).toISOString()} ${method} ${request.url} ${response.statusCode}${note}`);
  };
}

/**
 * Serves a replay on 127.0.0.1.
 * @param {{ replay: ReturnType<typeof createReplay>, port?: number, now?: () => number, verbose?: boolean,
 *   log?: (line: string) => void, info?: { corpus?: string, serviceDate?: string, hour?: number, layout?: string } }} options
 * @returns {Promise<{ server: import('node:http').Server, port: number }>}
 */
export function listen({ replay, port = DEFAULT_PORT, now, verbose, log, info }) {
  const server = createServer(createHandler(replay, { now, verbose, log, info }));
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.off('error', reject);
      const address = server.address();
      resolvePromise({ server, port: typeof address === 'object' && address ? address.port : port });
    });
  });
}

/**
 * Loads the hour and serves it, the replay starting now.
 * @param {{ corpus?: string, hour?: number, port?: number, verbose?: boolean, now?: () => number,
 *   log?: (line: string) => void }} [options]
 */
export async function startServer({ corpus = DEFAULT_CORPUS, hour = DEFAULT_HOUR, port = DEFAULT_PORT, verbose = false, now = Date.now, log = console.log } = {}) {
  const loaded = loadHour({ corpus, hour });
  if (loaded.frames.length === 0) {
    throw new Error(`no frames for hour ${String(hour).padStart(2, '0')} of ${loaded.serviceDate} (${iso(loaded.startSec)} to ${iso(loaded.endSec)}) under ${join(corpus, 'objects', 'zet-rt')}`);
  }
  const replay = createReplay({ frames: loaded.frames, hourStartSec: loaded.startSec, serverStartSec: Math.floor(now() / 1000) });
  const info = { corpus: loaded.corpus, serviceDate: loaded.serviceDate, hour: loaded.hour, layout: loaded.layout };
  const { server, port: bound } = await listen({ replay, port, now, verbose, log, info });
  return { server, port: bound, replay, loaded };
}

/**
 * @param {string[]} argv the arguments after the script name
 * @returns {{ corpus: string, hour: number, port: number, verbose: boolean, help: boolean }}
 */
export function parseArgs(argv) {
  const options = { corpus: DEFAULT_CORPUS, hour: DEFAULT_HOUR, port: DEFAULT_PORT, verbose: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, inline] = argv[i].includes('=') ? argv[i].split(/=(.*)/s, 2) : [argv[i], undefined];
    const value = () => {
      const next = inline ?? argv[++i];
      if (next === undefined || next === '') throw new Error(`${flag} needs a value\n${USAGE}`);
      return next;
    };
    if (flag === '--corpus') options.corpus = value();
    else if (flag === '--hour') {
      const text = value();
      const hour = /^\d{1,2}$/.test(text) ? Number(text) : NaN;
      if (!(hour >= 0 && hour <= 23)) throw new Error(`--hour ${text} is not 00 to 23\n${USAGE}`);
      options.hour = hour;
    } else if (flag === '--port') {
      const text = value();
      const port = /^\d{1,5}$/.test(text) ? Number(text) : NaN;
      if (!(port >= 0 && port <= 65535)) throw new Error(`--port ${text} is not 0 to 65535\n${USAGE}`);
      options.port = port;
    } else if (flag === '--verbose') options.verbose = true;
    else if (flag === '--help' || flag === '-h') options.help = true;
    else throw new Error(`unknown argument ${argv[i]}\n${USAGE}`);
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(/** @type {Error} */ (error).message);
    process.exit(2);
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const { server, port, loaded } = await startServer(options);
  const skipped = loaded.unreadable > 0 ? `, ${loaded.unreadable} unreadable skipped` : '';
  console.log(
    `replay-server: corpus ${loaded.corpus} (service day ${loaded.serviceDate}, ${loaded.layout} layout), ` +
    `hour ${String(loaded.hour).padStart(2, '0')} (${iso(loaded.startSec)} to ${iso(loaded.endSec)}), ` +
    `${loaded.frames.length} frames${skipped}, port ${port}: http://${HOST}:${port}${FEED_PATH}`,
  );
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      server.close(() => process.exit(0));
      server.closeAllConnections();
    });
  }
}

if (typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`replay-server: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
