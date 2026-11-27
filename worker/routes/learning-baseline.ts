// The learning-baseline activation (W2.1). Reached only after handleAdmin's
// Cloudflare Access JWT gate. POST activates once, idempotently under the
// client's Idempotency-Key; GET reports the active epoch. No public route
// reaches it, and it accepts nothing but a snapshot receipt.
import type { Env } from '../env';
import { twinStub, type LearningBaselineOutcome } from '../do/twin-do';
import { json } from '../http';
import { RECOVERY_UUID } from '../recovery/access';
import { maintenanceReadiness } from '../recovery/readiness';
import { parseSnapshotReceipt, record } from '../recovery/receipt';
import { FIRST_LEARNING_PROFILE } from '../recovery/store';
import { readCappedBody } from './pairing';

export const BASELINE_PATH = '/api/admin/transit/baseline';
const BODY_MAX = 1024;
const HEADERS = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' };
/** Refusals that a retry of the same request can outlive. */
const TRANSIENT = new Set(['snapshot-verification-unavailable']);

export async function handleAuthorizedBaseline(request: Request, env: Env, url: URL, readiness: typeof maintenanceReadiness = maintenanceReadiness): Promise<Response | null> {
  if (url.pathname !== BASELINE_PATH) return null;
  if (request.method === 'GET') return json(await twinStub(env).learningBaseline(), 200, HEADERS);
  if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405, { ...HEADERS, allow: 'GET, POST' });
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== url.origin) return json({ error: 'cross-origin-maintenance' }, 403, HEADERS);
  const key = request.headers.get('idempotency-key');
  if (!key || !RECOVERY_UUID.test(key)) return json({ error: 'invalid-idempotency-key' }, 400, HEADERS);
  const raw = await readCappedBody(request, BODY_MAX);
  if (raw === null) return json({ error: 'body-too-large' }, 413, HEADERS);
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return json({ error: 'invalid-body' }, 400, HEADERS); }
  if (!record(body) || Object.keys(body).join(',') !== 'receipt') return json({ error: 'invalid-body' }, 400, HEADERS);
  const receipt = parseSnapshotReceipt(body.receipt);
  if (!receipt) return json({ error: 'invalid-receipt' }, 400, HEADERS);
  if (receipt.profileVersion < FIRST_LEARNING_PROFILE) return json({ error: 'baseline-snapshot-profile-required' }, 409, HEADERS);
  // Every Durable Object must run this deployment's code: an object still on
  // the previous version would neither know the epoch nor honour it.
  const deployment = await readiness(env, true);
  if (deployment.state !== 'ready') return json({ error: 'baseline-runtime-updating', deployment }, 503, { ...HEADERS, 'retry-after': '5' });
  let outcome: LearningBaselineOutcome;
  try {
    outcome = await twinStub(env).activateLearningBaseline(receipt, key);
  } catch (error) {
    // The object itself was unreachable or reset; the same request may be retried.
    const message = error instanceof Error ? error.message : '';
    outcome = { ok: false, error: /^[a-z][a-z-]{1,80}$/.test(message) ? message : 'baseline-activation-unavailable' };
    if (outcome.error === 'baseline-activation-unavailable') return json({ error: outcome.error }, 503, { ...HEADERS, 'retry-after': '5' });
  }
  if (outcome.ok) return json(outcome.value, 200, HEADERS);
  return json({ error: outcome.error }, TRANSIENT.has(outcome.error) ? 503 : 409, HEADERS);
}
