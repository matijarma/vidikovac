#!/usr/bin/env node
// Unpacks the twin's 2-minute recording batches (zet-rt/v2/**/*.kjr.gz,
// worker/twin/recording-format.ts) into the per-tick layout the corpus
// tooling reads, byte for byte as the per-tick recorder wrote it:
//
//   zet-rt/capture/YYYY/MM/DD/<attemptedAtMs>-<seq>-<objectId>.json             the acquisition receipt
//   zet-rt/capture/YYYY/MM/DD/<attemptedAtMs>-<seq>-<objectId>.processing.json  the processing report
//   zet-rt/capture/YYYY/MM/DD/<attemptedAtMs>-<seq>-<objectId>.pb               the raw frame (a 200 only)
//   zet-rt/YYYY/MM/DD/HHMMSS-<header>.pb                                        the raw frame by header (a new frame only)
//
//   node scripts/unpack-recordings.mjs --in <dir of .kjr.gz> --out <dir>
//
// `--in` is searched recursively. Paths come from the receipts themselves and
// are refused unless they stay under zet-rt/. An existing file with other
// bytes is an error (two batches disagree); the same bytes are left alone.

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

function arg(name) {
  const at = process.argv.indexOf(name);
  return at < 0 ? null : process.argv[at + 1] ?? null;
}

const input = arg('--in');
const output = arg('--out');
if (!input || !output) {
  console.error('usage: node scripts/unpack-recordings.mjs --in <dir of .kjr.gz> --out <dir>');
  process.exit(2);
}

const pad = (n) => String(n).padStart(2, '0');

/** worker/twin/record.ts acquisitionBase, for a receipt the twin wrote. */
function acquisitionBase(receipt) {
  if (!/^[a-f0-9]{64}$/.test(receipt.sourceObjectId) || !Number.isSafeInteger(receipt.sequence) || receipt.sequence < 1
    || !Number.isSafeInteger(receipt.attemptedAtMs) || receipt.attemptedAtMs < 0) throw new Error('invalid acquisition identity');
  const d = new Date(receipt.attemptedAtMs);
  return `zet-rt/capture/${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${receipt.attemptedAtMs}-${receipt.sequence}-${receipt.sourceObjectId}`;
}

function records(bytes) {
  const out = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at < bytes.byteLength) {
    const jsonLength = view.getUint32(at);
    const json = bytes.subarray(at + 4, at + 4 + jsonLength);
    at += 4 + jsonLength;
    const rawLength = view.getUint32(at);
    const raw = bytes.subarray(at + 4, at + 4 + rawLength);
    at += 4 + rawLength;
    if (json.byteLength !== jsonLength || raw.byteLength !== rawLength) throw new Error('truncated record');
    out.push({ entry: JSON.parse(Buffer.from(json).toString('utf8')), raw });
  }
  return out;
}

function batches(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...batches(path));
    else if (name.endsWith('.kjr.gz')) found.push(path);
  }
  return found.sort();
}

let written = 0;
let same = 0;
function put(key, bytes) {
  const clean = normalize(key);
  if (!clean.startsWith(`zet-rt${sep}`) || clean.split(sep).includes('..')) throw new Error(`refused path ${key}`);
  const path = join(output, clean);
  let existing = null;
  try { existing = readFileSync(path); } catch { /* new file */ }
  if (existing) {
    if (Buffer.compare(existing, Buffer.from(bytes)) !== 0) throw new Error(`${key} exists with other bytes`);
    same++;
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  written++;
}

const files = batches(input);
let count = 0;
for (const file of files) {
  for (const { entry, raw } of records(gunzipSync(readFileSync(file)))) {
    const base = acquisitionBase(entry.receipt);
    put(`${base}.json`, Buffer.from(JSON.stringify(entry.receipt)));
    if (entry.processing) put(`${base}.processing.json`, Buffer.from(JSON.stringify(entry.processing)));
    if (raw.byteLength > 0) {
      if (entry.receipt.rawKey !== `${base}.pb`) throw new Error(`${base}: raw bytes without the receipt's raw key`);
      put(entry.receipt.rawKey, raw);
    }
    if (entry.legacyKey) {
      if (raw.byteLength === 0) throw new Error(`${entry.legacyKey}: legacy key without raw bytes`);
      put(entry.legacyKey, raw);
    }
    count++;
  }
}
console.log(`unpack-recordings: ${files.length} batches, ${count} records, ${written} files written, ${same} already present`);
