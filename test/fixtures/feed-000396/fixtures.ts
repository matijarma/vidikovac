// Feed 000396 as the committed artefacts held it (README.md beside this file):
// the tests that replay a day of September 2026 read these, never
// app/public/data, so a newer release in app/public/data cannot fail them.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { decodeExpectIndex, type ExpectIndex } from '../../../shared/motion/expect';

/** A fixture file of this folder, parsed; `.gz` files are gunzipped first. */
export function readFeed000396(name: string): unknown {
  const bytes = readFileSync(new URL(name, import.meta.url));
  return JSON.parse(new TextDecoder('utf-8').decode(name.endsWith('.gz') ? gunzipSync(bytes) : bytes));
}

/** zet-expect.json of feed 000396 (built 28 Sep 2026 from the archive of that day), decoded. */
export function expect000396(): ExpectIndex {
  return decodeExpectIndex(readFeed000396('zet-expect.json.gz'));
}
