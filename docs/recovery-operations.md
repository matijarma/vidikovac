# Recovery snapshots

These maintenance routes require the existing Cloudflare Access gate and the Worker's JWT verification. They operate only on the production TwinDO and MetricsDO singletons. They do not expose arbitrary SQL, object names, or a live restore operation.

## Capture and verify

1. Generate and save a UUID v4 **before** sending the first request. Send `POST /api/admin/recovery/snapshots` with that UUID in `Idempotency-Key` and an empty JSON object.
2. Repeat `POST /api/admin/recovery/snapshots/<uuid>/step` with an empty object until the response says `exported: true`. A lost response is retried with the same UUID. `GET /api/admin/recovery/snapshots/<uuid>` observes progress.
3. Save the returned `receipt` outside the source objects and outside the R2 archive. It pins the snapshot ID, format/profile, and the two manifest root hashes. The expected hash must not be learned from the archive being verified.
4. Repeat `POST /api/admin/recovery/snapshots/<uuid>/verify` with `{ "receipt": <saved receipt> }` until `verified: true`. The destination objects have fixed, UUID-derived recovery names. They cannot poll feeds, publish live updates, or record new usage.

`create` and `step` first check deployment readiness, the same verdict as `GET /api/admin/transit/health`: every Durable Object (Twin, Metrics and Catalogue) must answer with the Worker's own deployment ID. Cloudflare may defer object code updates for up to five minutes after a deploy, so while they converge these two requests return `503` with `error: "snapshot-runtime-updating"` and start or continue nothing; retry with the same UUID. Status and verify remain available throughout.

Each source object takes its own coherent SQLite cut. Twin and Metrics have separate capture instants and bookmarks; their pair is not an atomic cross-object transaction. Ordinary source work continues while the frozen copies are exported in bounded chunks.

Archives live under the private `private/recovery/snapshots/` prefix of the existing recordings bucket. That prefix has a 31-day object-expiry rule, allowing a completed bounded capture at least thirty days of recovery time. The bucket has no enabled public domain; its existing seven-day raw-recording policy is separate. Chunks and manifests are immutable: retries accept identical bytes and reject changed bytes. The manifest is published last. Verification checks the externally saved root, all chunk hashes and counts, then reads the restored tables back and checks their content chains. A transport row may span chunks, including state records near SQLite's row-size limit.

The captured alarm and SQLite schema text are evidence, not instructions to execute. Verification never restores the production alarm or executes SQL supplied by an archive. A failed or incomplete import cannot report successful verification. Preserve failure responses and the receipt privately; do not put source state or credentials in this public repository.

## Snapshot profiles

A profile is the exact list of tables and column layouts a capture contains. Every export job, import job, manifest and receipt carries the profile it was captured under, and each stage derives its table list from that number, never from the code's current profile.

| Profile | Twin | Metrics |
| --- | --- | --- |
| 1 | `state`, `meta`, `patterns`, `trips`, `blocks`, `edge_time`, `stop_dwell`, `node_wait`, `stop_dwell_recent` | `metrics_hourly` |
| 2 | profile 1, then `learning_epochs`, `learning_quarantines`, `legacy_learning_state`, `legacy_learning_state_refs`, `legacy_learning_stop_dwell`, `legacy_learning_node_wait`, `legacy_learning_dwell_recent` | unchanged |
| 3 | profile 2, then `transit_episode_checkpoint`, `transit_episode_learning`, `transit_observation_meta`, `forecast_daily` | unchanged |

- New captures require the exact profile-3 layout (20 Twin tables; Metrics unchanged). Normal startup creates the four new authoritative tables and transient forecast tables empty, so capture works before learning or history activation. Inert imported objects never run schema initialization over imported state.
- Captures left unfinished by older code finish under their original profile, 1 or 2, from their frozen copies. Both profiles remain verifiable and importable. Known higher-profile tables are tolerated only with their exact registered columns and only when empty; altered or unknown tables still fail. A fresh profile-1 or profile-2 layout cannot start a profile-3 capture.
- Older code cannot import a profile newer than its registry. Profile-2-only code also refuses new captures once profile-3 tables exist; reverting code does not remove them.
- The receipt envelope is unchanged: `{"version":1,"profileVersion":3,"snapshotId":"<uuid>","roots":{"twin":"<sha256>","metrics":"<sha256>"}}`. The status route builds it only when both objects captured under the same profile; a mixed pair is refused with `409` and `error: "snapshot-profile-mismatch"`.
- **An unfinished capture left by older code.** For example, profile-1 code captured Twin under a UUID and the request ended before Metrics. After the upgrade, `create` and `step` for that UUID answer `409 snapshot-profile-mismatch`. They never open a current-profile Metrics capture beside an older-profile Twin capture, and never form a receipt or relabel the profile. Each `step` still advances every unfinished source capture of that UUID in its own profile. Keep stepping until neither `exports.twin` nor `exports.metrics` reports `phase: "exporting"`, usually a few requests. Both capture locks are then released and a **new** UUID captures normally. Until then, a new UUID is refused with `export_conflict` naming the old one in `activeId`.
- The Metrics table `engagement_nonces` (anonymous engagement anti-replay records) is transient in every profile. It is never captured, and its layout and expiry index are pinned so a change fails capture. It is not a general exemption for unknown tables.

Profile 3 raises the archive envelope to 65,536 chunks of at most 256 KiB (16 GiB per object) and the manifest cap to 16 MiB. Per-step chunk/row/verification budgets are unchanged. This is a transport bound, not a storage or six-hour maintenance capacity promise; see [W3 capacity and integration](w3-integration.md).

An unexpected application table or changed column layout stops capture. Before introducing persistent forecast, observation, or other authoritative tables, register a new profile and test old/new recovery behavior.

## Learning baseline (W2.1)

The Twin learns rail-edge cruise times, stop dwell and junction waits (`shared/motion/learn.ts`). Stop dwell and junction waits learned before November 2026 are known to be defective. The activation quarantines that node and dwell evidence, so it cannot reach repaired learning, and starts a new learning epoch. Until the activation, nothing changes: the Twin learns exactly as before and its state rows carry no epoch.

### Activation

Prerequisites: this code is deployed, `GET /api/admin/transit/health` answers `200` with `deployment.state: "ready"`, and no rail-graph change is pending.

1. Capture and verify a snapshot as above. It must be profile 2 or 3, verified (both isolated restores), and captured at most six hours before the activation. Save its receipt.
2. Generate and save a UUID v4 as the activation key **before** the first request.
3. Activate. Every request carries the Cloudflare Access service-token headers.

   ```sh
   curl -sS -X POST "$APP/api/admin/transit/baseline" \
     -H "CF-Access-Client-Id: $ACCESS_ID" -H "CF-Access-Client-Secret: $ACCESS_SECRET" \
     -H "Idempotency-Key: $ACTIVATION_KEY" -H 'content-type: application/json' \
     --data "{\"receipt\": $(cat receipt.json)}"
   ```

   Success is `200`: `{"status":"active","created":true,"epoch":1,"method":"learn-histograms-v1","activatedAt":<ms>,"snapshotId":"<uuid>","quarantines":1}`.
4. A lost response is retried with the **same** key and receipt. It is a no-op that returns the same epoch with `created: false`.
5. Confirm with `GET /api/admin/transit/baseline` (same headers). Before an activation it answers `{"status":"legacy"}`; afterwards it gives the epoch without `created`.

Refusals change nothing:

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `invalid-idempotency-key`, `invalid-body`, `invalid-receipt` | Malformed request; the body must be exactly `{"receipt": …}` |
| 409 | `baseline-snapshot-profile-required` | A profile-1 receipt |
| 503 | `baseline-runtime-updating` | Some object still runs another deployment; retry after `retry-after` |
| 409 | `baseline-snapshot-mismatch-or-expired` | The receipt's roots, profile, snapshot ID or source do not match both completed exports and both verified restores, or the capture is older than six hours |
| 409 | `baseline-snapshot-context-changed` | The snapshot was taken under another rail graph or after an activation |
| 503 | `snapshot-verification-unavailable`, `baseline-activation-unavailable` | A ledger or the Twin could not be reached; retry with the same key |
| 409 | `baseline-already-active` | Another key already activated; the existing epoch stands |
| 409 | `baseline-request-key-reused` | The key was used with a different receipt |
| 409 | `baseline-activation-failed` | A storage failure (including the key-value write); the transaction rolled back completely and the old world is untouched. Retry with the same key |

The Twin rechecks the receipt itself against the export and import ledgers; it never trusts a client's `verified` flag. All network checks finish before one SQLite transaction archives, clears, writes the epoch and records it, so a crash or a cold start leaves either the old world or the new one, never a mixture. The epoch is recorded in `meta` (part of every later snapshot) and in the object's own key-value storage, which snapshots do not contain, both within that one transaction. Should the key-value record ever be missing or behind, a same-key retry or the next start rewrites it from `meta`. Before every tick, ageing pass and restore, the running object compares its epoch with `meta`. If storage holds a newer epoch than memory, memory drops its node/dwell minute, aggregates and dwell window before anything can be flushed.

### What the quarantine keeps

Archived under one quarantine batch, as native rows:

- `stop_dwell` and `node_wait` histograms (including junction pass counts) and the `stop_dwell_recent` samples;
- every stored `state` row, byte for byte, in `legacy_learning_state`, which has the live `state` layout. A row at SQLite's row-size limit therefore still fits; the batch and original tick are in `legacy_learning_state_refs`. These bodies hold the unflushed node/dwell minute and the in-row recent dwell window.

The archive is never read by the learner. `learning_epochs` records the method, rail graph, time, receipt and request key; `learning_quarantines` records each batch.

After the activation, the live dwell and junction tables are empty. The newest state row is rewritten without its node/dwell minute and dwell window, and stamped with the epoch. Rail-edge cruise times, the unflushed edge minute, the tracks, the extraction marks and the published plans stay: they are not node or dwell evidence. The restored learner continues with the same algorithm. The optional episode learner may write or load planner cells only under the active baseline; the candidate selector also checks the state epoch and activation time. Activation and restored-older-epoch quarantine clear episode planner cells and pending visit context in the same transaction, retaining independent measured history and anti-replay cursors. Warm adoption drops planner candidates and their learning references; independent observation collection continues. The production engine still selects the restored planner. The planner uses timetable dwell times and the owner's overrides until new measurements accumulate, and the public tables show only post-activation measurements.

A timetable change on the same rail graph keeps the epoch's evidence. A rebuilt rail graph still drops the edge and junction rows keyed by its old indices, and keeps stop dwell, as before.

### Restores and rollback

- **Restoring a pre-activation snapshot into the activated object.** On its next start, the Twin compares `meta` with its key-value record. If the SQL tables come from an older world, it quarantines their node/dwell evidence and state rows again, reason `restored-older-epoch`, and restores the epoch record before anything reads them. Restoring into a **new** object (the original lost) has no such record, so it starts as a pre-activation world: activate it again.
- **Restoring a post-activation snapshot** carries the epoch in `meta`; the quarantined evidence stays in the archive tables.
- **Reverting code to a version before this change** does not undo the data migration. The archive stays, and the live node/dwell evidence stays quarantined: old code reads only the live tables and state rows, which hold post-activation evidence. Old code learns with the same algorithm, so going forward again keeps that evidence in the epoch. However, old code does not know the learning tables: its snapshot capture fails with `schema_unknown_table` and it cannot import profile-2 archives. Take snapshots only with this code or newer. Do not drop the learning tables to work around this; they hold the only live copy of the quarantined audit evidence beyond retained snapshots.
- An activation cannot be undone through the API. Returning to the legacy evidence needs a separate, reviewed restore of the pre-activation snapshot into a new object.

The restore path is deliberately isolated. Recovery of a live service is a separate, reviewed operation using a compatible release and a verified data snapshot. Reverting application code does not undo a data migration. A Cloudflare PITR bookmark, when available, is an additional recovery reference rather than a substitute for the independent export and restore proof.

## Verification record

The W2.1 tests cover, on real SQLite and workerd: activation from a real verified snapshot through the Access-gated route (originally profile 2, now profile 3), every refusal above, a crash on the last archive write then resumption under the same key, idempotent retries, the warm and cold learner after activation, exact accounting of node/dwell evidence before and after an activation, a pre-activation snapshot restored into the activated object, timetable and rail-graph changes after activation, and profile-1/profile-2/profile-3 round trips. W3 adds capture and verification after activation with nonempty checkpoints, episode learning and daily forecast rows. Forecast issues, working truth and grades are deliberately excluded; their table layouts remain pinned. Retention, baseline isolation and transient profile round trips are tested.

The bootstrap's local independent tests cover all current Twin tables, more than 50,000 counter rows, real workerd/R2 round trips, a valid near-2-MiB state row, pattern index zero, immutable-write conflicts, cold constructors during import, and exact receipt-root binding. Local test success does not claim that a production snapshot has already been captured; deployed verification is recorded separately in the execution log.


## HistoryDO recovery (D5)

HistoryDO is a separate SQLite Durable Object class, one object named
`history:YYYY-MM` per Zagreb civil month of evidence. It is **not** included in
TwinDO/MetricsDO snapshot profile 3 and cannot be restored through those fixed
admin routes. Original GTFS service dates remain on the evidence; civil export
boundaries handle Zagreb's 23/25-hour days independently of GTFS's noon clock.

Use Cloudflare Durable Object point-in-time recovery for a shard within its
30-day PITR window. Preserve the selected bookmark/time and shard identity in
the private incident record. Validate restored counts and an indexed selected
report before returning the shard to service. Do not rewind the Twin to repair
an archive; its delivery state and checkpoints have independent ownership.

The archive alarm finalizes waiting hours after their future-guard delay and
exports each CLOSED Zagreb day after a six-hour late-delivery margin. The key
is exactly `private/history/YYYY-MM-DD.jsonl.gz` in `RECORDINGS`. The compressed
JSONL contains versioned cells, private boarding evidence/associations,
original expected opportunities and coverage. It contains pseudonymous
processing keys and is private. No public route serves this prefix.

A day is durably sealed before export. Compressed chunks are staged in shard
SQLite to bound memory and determine the length R2 requires, then streamed to
an immutable `onlyIf: { etagDoesNotMatch: '*' }` write. Lost acknowledgements
retry the same key; an existing object is not overwritten and its compressed
length/SHA-256 metadata must match the reconstructed sealed day. Failed export keeps
hourly evidence and retries on the next alarm. Hourly cleanup requires a
successful day export. Keep this prefix outside the bucket's seven-day raw
recording expiry policy; retain daily exports for at least 730 days. Changing
that bucket policy is a coordinator deployment operation, not performed by
this code change.

Beyond PITR, restore the private closed-day exports into fresh month shards,
rebuild indexed civil-day/band rollups, and preserve day seals so immutable
history cannot be counted again. Re-derive missing/recent days from the sealed
qualification corpus using its pinned network, trips, crossing catalogue,
original timetable and observation method. The offline command
`node scripts/replay-observations.mjs <corpus-day> <crossings.json>
<timetable.json> <private-output.json>` exercises that extractor and matcher.
It reports its receipt-clock assumption explicitly. Do not merge overlapping
re-derived and already sealed aggregates additively.

Profile 3 excludes `forecast_issues`, `forecast_truth` and `forecast_grades` as
transient working state; their column layouts and explicit indexes remain
checked. `forecast_daily` is authoritative. Restoring a snapshot can lose at
most six hours of grading, an accepted recovery tradeoff. No production
snapshot, restore, bucket write or deployment was performed for this rework.
