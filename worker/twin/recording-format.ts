// The batched recorder's object format (rework L5), shared by the twin
// (worker/twin/recording-batch.ts), scripts/unpack-recordings.mjs and its
// test. Plain bytes and JSON: no storage, no Cloudflare import.
//
// A batch is the gzip of records [u32 jsonLen][JSON][u32 rawLen][raw protobuf],
// lengths big-endian. The JSON is `{receipt, processing, legacyKey}`:
// `receipt` is exactly the object the per-tick recorder wrote as
// `zet-rt/capture/.../<base>.json`, `processing` exactly its
// `<base>.processing.json` (null when processing never finished), and
// `legacyKey` the header-named `zet-rt/YYYY/MM/DD/HHMMSS-<header>.pb` the raw
// bytes were also filed under, or null.

export const RECORDING_BATCH_MS = 2 * 60_000;
export const RECORDING_V2_PREFIX = 'zet-rt/v2';

/** The JSON half of one record. */
export interface RecordingEntry {
  receipt: { sourceObjectId: string; sequence: number; attemptedAtMs: number } & Record<string, unknown>;
  processing: Record<string, unknown> | null;
  legacyKey: string | null;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** `zet-rt/v2/YYYY/MM/DD/HHMM-<firstSeq>.kjr.gz`, UTC. */
export function batchKey(firstAttemptMs: number, firstSequence: number): string {
  const d = new Date(firstAttemptMs);
  return `${RECORDING_V2_PREFIX}/${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}-${firstSequence}.kjr.gz`;
}

/** One record's bytes. */
export function encodeRecord(entry: RecordingEntry, raw: Uint8Array): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(entry));
  const out = new Uint8Array(8 + json.byteLength + raw.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, json.byteLength);
  out.set(json, 4);
  view.setUint32(4 + json.byteLength, raw.byteLength);
  out.set(raw, 8 + json.byteLength);
  return out;
}

/** Every record of a batch's (gunzipped) bytes. */
export function decodeRecords(bytes: Uint8Array): { entry: RecordingEntry; raw: Uint8Array }[] {
  const out: { entry: RecordingEntry; raw: Uint8Array }[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at < bytes.byteLength) {
    if (at + 4 > bytes.byteLength) throw new Error('recording: truncated record');
    const jsonLength = view.getUint32(at);
    const json = bytes.subarray(at + 4, at + 4 + jsonLength);
    at += 4 + jsonLength;
    if (at + 4 > bytes.byteLength) throw new Error('recording: truncated record');
    const rawLength = view.getUint32(at);
    const raw = bytes.subarray(at + 4, at + 4 + rawLength);
    at += 4 + rawLength;
    if (json.byteLength !== jsonLength || raw.byteLength !== rawLength) throw new Error('recording: truncated record');
    out.push({ entry: JSON.parse(new TextDecoder().decode(json)) as RecordingEntry, raw });
  }
  return out;
}
