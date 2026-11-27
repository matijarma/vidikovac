# Recovery snapshots

These maintenance routes require the existing Cloudflare Access gate and the Worker's JWT verification. They operate only on the production TwinDO and MetricsDO singletons. They do not expose arbitrary SQL, object names, or a live restore operation.

## Capture and verify

1. Generate and save a UUID v4 **before** sending the first request. Send `POST /api/admin/recovery/snapshots` with that UUID in `Idempotency-Key` and an empty JSON object.
2. Repeat `POST /api/admin/recovery/snapshots/<uuid>/step` with an empty object until the response says `exported: true`. A lost response is retried with the same UUID. `GET /api/admin/recovery/snapshots/<uuid>` observes progress.
3. Save the returned `receipt` outside the source objects and outside the R2 archive. It pins the snapshot ID, format/profile, and the two manifest root hashes. The expected hash must not be learned from the archive being verified.
4. Repeat `POST /api/admin/recovery/snapshots/<uuid>/verify` with `{ "receipt": <saved receipt> }` until `verified: true`. The destination objects have fixed, UUID-derived recovery names. They cannot poll feeds, publish live updates, or record new usage.

Each source object takes its own coherent SQLite cut. Twin and Metrics have separate capture instants and bookmarks; their pair is not an atomic cross-object transaction. Ordinary source work continues while the frozen copies are exported in bounded chunks.

Archives live under the private `private/recovery/snapshots/` prefix of the existing recordings bucket. That prefix has a 31-day object-expiry rule, allowing a completed bounded capture at least thirty days of recovery time. The bucket has no enabled public domain; its existing seven-day raw-recording policy is separate. Chunks and manifests are immutable: retries accept identical bytes and reject changed bytes. The manifest is published last. Verification checks the externally saved root, all chunk hashes and counts, then reads the restored tables back and checks their content chains. A transport row may span chunks, including state records near SQLite's row-size limit.

The captured alarm and SQLite schema text are evidence, not instructions to execute. Verification never restores the production alarm or executes SQL supplied by an archive. A failed or incomplete import cannot report successful verification. Preserve failure responses and the receipt privately; do not put source state or credentials in this public repository.

## Schema changes and recovery

The bootstrap profile covers the application's current Twin and Metrics SQL tables. An unexpected application table or changed column layout stops capture. Before introducing persistent forecast, observation, or other authoritative tables, update the snapshot profile and test old/new recovery behavior. Short-lived engagement anti-replay records must be explicitly identified as transient and excluded; they must not silently become long-lived backup records.

The restore path is deliberately isolated. Recovery of a live service is a separate, reviewed operation using a compatible release and a verified data snapshot. Reverting application code does not undo a data migration. A Cloudflare PITR bookmark, when available, is an additional recovery reference rather than a substitute for the independent export and restore proof.

## Verification record

The bootstrap's local independent tests cover all current Twin tables, more than 50,000 counter rows, real workerd/R2 round trips, a valid near-2-MiB state row, pattern index zero, immutable-write conflicts, cold constructors during import, and exact receipt-root binding. Local test success does not claim that a production snapshot has already been captured; deployed verification is recorded separately in the execution log.
