import type { Env } from '../env';
import { isTestEnvironment } from '../config';
import { METRICS_DO_NAME } from '../metrics-do-name';
import { TWIN_DO_NAME } from '../twin/twin-name';
import { FIRST_LEARNING_PROFILE, SnapshotStore } from './store';
import { BASELINE_KEY } from '../twin/learning-baseline';
import { logError } from '../log';
import { recoveryDiagnostic } from './diagnostics';

export type RecoveryKind = 'twin' | 'metrics';
export const RECOVERY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const ROOT_HASH = /^[0-9a-f]{64}$/;
const INERT_KEY = '__recovery_inert';

export class RecoveryAccessError extends Error {
  constructor(readonly code: string, readonly status = 409) { super(code); }
}

export type RecoveryResult<T> = { ok: true; value: T } | { ok: false; error: string; diagnostic: string; activeId?: string };

export function recoveryName(kind: RecoveryKind, id: string): string {
  if (!RECOVERY_UUID.test(id)) throw new RecoveryAccessError('invalid-snapshot-id', 400);
  return `recovery-snapshot:${kind}:${id}`;
}

/** Source and destination identities are code-owned, never supplied by HTTP. */
export function recoveryNamespace(env: Env, kind: RecoveryKind): DurableObjectNamespace {
  return kind === 'twin' ? env.TWIN_DO : env.METRICS_DO;
}

export function sourceId(env: Env, kind: RecoveryKind): DurableObjectId {
  return recoveryNamespace(env, kind).idFromName(kind === 'twin' ? TWIN_DO_NAME : METRICS_DO_NAME);
}

/** Serializes maintenance requests without blocking ordinary ticks during R2 I/O. */
export class RecoveryMaintenance {
  private tail: Promise<void> = Promise.resolve();
  private store: SnapshotStore | undefined;
  private sandbox: boolean;

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env, private readonly kind: RecoveryKind) {
    // Only the fixed singleton runs production work. Recovery identities
    // are inert even before their first import writes a marker. Local tests
    // deliberately use many named objects, so their explicit test env may
    // run those until the import marker closes the runtime path.
    this.sandbox = ctx.storage.kv.get<boolean>(INERT_KEY) === true
      || (!isTestEnvironment(env) && !ctx.id.equals(sourceId(env, kind)));
  }

  get inert(): boolean { return this.sandbox; }
  /** A cold constructor must not seed/migrate SQL that an import is filling. */
  get preserveImportedStorage(): boolean { return this.ctx.storage.kv.get<boolean>(INERT_KEY) === true; }

  assertRuntimeActive(): void {
    if (this.sandbox) throw new RecoveryAccessError('recovery-object-inert');
  }

  private queue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private task<T>(operation: string, work: () => Promise<T>): Promise<RecoveryResult<T>> {
    return this.queue(async () => {
      try { return { ok: true, value: await work() }; }
      catch (error) {
        // Expected maintenance failures cross RPC as data. Error custom
        // properties (especially an active job ID) are not a wire contract.
        const detail = (typeof error === 'object' && error !== null ? error : {}) as { code?: unknown; activeId?: unknown; message?: unknown; phase?: unknown };
        const candidate = typeof detail.code === 'string' ? detail.code : detail.message;
        const code = typeof candidate === 'string' && /^[a-z][a-z0-9_-]{1,80}$/.test(candidate) ? candidate : 'snapshot-operation-failed';
        const diagnostic = recoveryDiagnostic(error);
        const safe = new Error(diagnostic.message);
        safe.name = diagnostic.name;
        const phase = typeof detail.phase === 'string' && /^[a-z0-9_-]{1,80}$/.test(detail.phase) ? detail.phase : undefined;
        logError('snapshot-maintenance-failed', safe, { kind: this.kind, operation, phase, code, messageKind: diagnostic.messageKind, fingerprint: diagnostic.fingerprint });
        return { ok: false, error: code, diagnostic: diagnostic.messageKind, ...(typeof detail.activeId === 'string' && RECOVERY_UUID.test(detail.activeId) ? { activeId: detail.activeId } : {}) };
      }
    });
  }

  private service(): SnapshotStore {
    if (!this.env.RECORDINGS) throw new RecoveryAccessError('snapshot-storage-unavailable', 503);
    return this.store ??= new SnapshotStore(this.ctx, this.env.RECORDINGS, this.kind, sourceId(this.env, this.kind).toString());
  }

  private source(id: string): void {
    if (!RECOVERY_UUID.test(id)) throw new RecoveryAccessError('invalid-snapshot-id', 400);
    if (this.sandbox || !this.ctx.id.equals(sourceId(this.env, this.kind))) throw new RecoveryAccessError('snapshot-source-forbidden', 403);
  }

  private async destination(id: string): Promise<void> {
    const expected = recoveryNamespace(this.env, this.kind).idFromName(recoveryName(this.kind, id));
    if (!this.ctx.id.equals(expected)) throw new RecoveryAccessError('recovery-target-forbidden', 403);
    // This marker is outside the imported SQL tables. A later cold start
    // keeps the object inert even after all live Twin state was restored.
    if (this.ctx.storage.kv.get<boolean>(INERT_KEY) !== true) this.ctx.storage.kv.put(INERT_KEY, true);
    this.sandbox = true;
    if (await this.ctx.storage.getAlarm() !== null) throw new RecoveryAccessError('recovery-target-has-alarm');
  }

  start(id: string) { return this.task('capture', async () => { this.source(id); return this.service().start(id); }); }
  status(id: string) { return this.task('export-status', async () => { this.source(id); return this.service().status(id); }); }
  step(id: string) { return this.task('export-step', async () => { this.source(id); return this.service().step(id); }); }
  importStep(id: string, expectedManifestHash: string) {
    return this.task('import-step', async () => {
      if (!ROOT_HASH.test(expectedManifestHash)) throw new RecoveryAccessError('invalid-manifest-hash', 400);
      await this.destination(id);
      return this.service().importStep(id, expectedManifestHash);
    });
  }
  importStatus(id: string) {
    return this.task('import-status', async () => {
      const expected = recoveryNamespace(this.env, this.kind).idFromName(recoveryName(this.kind, id));
      if (!this.ctx.id.equals(expected)) throw new RecoveryAccessError('recovery-target-forbidden', 403);
      if (this.ctx.storage.kv.get<boolean>(INERT_KEY) !== true) return { status: 'not-started' };
      return this.service().importStatus(id);
    });
  }

  /** What a verified, inert Twin restore says about the world it captured:
   *  its rail graph and its learning baseline. Read from restored rows only
   *  once the import is verified under the caller's expected root. */
  learningContext(id: string, expectedRoot: string) {
    return this.task('learning-context', async () => {
      if (this.kind !== 'twin' || !ROOT_HASH.test(expectedRoot)) throw new RecoveryAccessError('recovery-context-forbidden');
      const expected = recoveryNamespace(this.env, this.kind).idFromName(recoveryName(this.kind, id));
      if (!this.ctx.id.equals(expected) || this.ctx.storage.kv.get<boolean>(INERT_KEY) !== true) throw new RecoveryAccessError('recovery-context-forbidden');
      const status = await this.service().importStatus(id);
      if (status.phase !== 'verified' || !status.verified || status.manifestHash !== expectedRoot || status.profileVersion < FIRST_LEARNING_PROFILE) {
        throw new RecoveryAccessError('recovery-context-unverified');
      }
      const read = (key: string): string | null => this.ctx.storage.sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', key).toArray()[0]?.value ?? null;
      return { graphHash: read('graph_hash'), learningBaseline: read(BASELINE_KEY) };
    });
  }
}
