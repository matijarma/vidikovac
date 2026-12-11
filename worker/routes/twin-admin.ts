// The twin's private maintenance routes (rework L5), behind the same
// Cloudflare Access gate as every /api/admin route (worker/routes/admin.ts
// verifies before it calls here):
//
//   POST /api/admin/twin/checkpoint    a checkpoint now, kept as a dated copy:
//                                      {key, sha256, releaseId} (the transit
//                                      runner's receipt, W4 step 4)
//   POST /api/admin/twin/import        the old twin's learned state, once: the
//                                      gzip blob of scripts/export-learned-state.mjs
//   POST /api/admin/twin/acquisition   {"on": boolean, "source"?: "old-raw-relay"|"direct-zet"}
//
// Anything else under /api/admin/twin/ is the dispatcher's 404.

import { twinStub } from '../do/twin-do';
import type { Env } from '../env';
import { json } from '../http';
import { IMPORT_MAX_BYTES } from '../twin/learned-import-limit';
import { acquisitionSource } from '../twin/acquisition-source';

const PREFIX = '/api/admin/twin/';
const ACQUISITION_BODY_MAX_BYTES = 64;

async function readCappedBytes(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const body = request.body as ReadableStream<Uint8Array> | null;
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return joined;
}

/** null when the path is not one of the twin's; the caller has already verified Access. */
export async function handleAuthorizedTwin(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith(PREFIX)) return null;
  const route = url.pathname.slice(PREFIX.length);
  if (route !== 'checkpoint' && route !== 'import' && route !== 'acquisition') return null;
  if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405, { allow: 'POST' });
  if (route === 'checkpoint') return json(await twinStub(env).checkpointNow());
  if (route === 'acquisition') {
    const bytes = await readCappedBytes(request, ACQUISITION_BODY_MAX_BYTES);
    let body: { on?: unknown; source?: unknown } | null = null;
    try { if (bytes !== null) body = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* Invalid JSON. */ }
    if (typeof body?.on !== 'boolean') return json({ error: 'bad-request', field: 'on' }, 400);
    if (!body.on) return json(await twinStub(env).stopAcquisition());
    const { source } = body;
    if (source !== undefined && source !== 'old-raw-relay' && source !== 'direct-zet') return json({ error: 'bad-request', field: 'source' }, 400);
    const configured = acquisitionSource(env);
    if (configured !== 'fixture' && (configured === 'off' || configured !== source)) return json({ error: 'acquisition-source-mismatch' }, 409);
    return json(await twinStub(env).setAcquisition(true, source));
  }
  const blob = await readCappedBytes(request, IMPORT_MAX_BYTES);
  if (blob === null || blob.byteLength === 0) return json({ error: 'bad-request', field: 'body' }, 400);
  const outcome = await twinStub(env).importLearned(blob);
  return outcome.ok ? json(outcome.value) : json({ error: outcome.error }, outcome.error === 'already-imported' ? 409 : 422);
}
