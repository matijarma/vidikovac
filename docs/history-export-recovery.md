# Daily history export recovery

History is stored in month-sharded `HistoryDO` objects, independently of the Twin/Metrics snapshot profile. A public report marked ready is not proof that a private daily archive exists. Its duration cells can remain readable while a waiting-hour finalizer is blocked.

## Finalizer refusal

The original production failure was the approved waiting kernel refusing overlapping evidence from different service spells. Another observed refusal involved a null-time possible opportunity whose service spell had no bounded evidence during headway preparation. The failed oldest job stayed queued; `HistoryDO.alarm()` never reached its export phase.

The operational archive treats **any `PassengerWaitInputError` thrown while constructing or validating a WAIT estimate** as a refused estimate, rather than matching an expanding list of message strings. It keeps the original visits, expectations and coverage unchanged, and records a whole-hour conservative unknown result: no guaranteed boarding, no positive coverage, zero supported non-operation, no timetable comparison, and an unbounded upper wait. The lower zero is a bound, not a zero waiting-time estimate. Every owned, non-excluded expectation remains unresolved in its accounting. The unchanged kernel independently validates this unknown construction, and the existing publication gate rejects that hour as insufficient.

This is **not a catch-all**. Ordinary `Error`, `TypeError`, storage failures, and errors outside WAIT construction/validation still throw. A missing/invalid fallback identity or a refusal of the conservative construction itself also escapes; it cannot manufacture a valid cell. Cell insertion, diagnostic update and queue deletion share one transaction, so a failure rolls back that job and leaves it retryable.

Diagnostics stay bounded to one row per civil day: generic `reason: waiting-estimate-refused`, total count and first/last hour, three fixed subtype counters (`overlapping-service-spells`, `unbounded-service-spell`, `other-input-refusal`), and only the latest subtype and SHA-256 message fingerprint. Message text and trip/vehicle/visit identifiers are not stored. Known message matching refines diagnostics only; an unrecognized typed refusal remains `other-input-refusal`, never mislabeled as an overlap. Existing overlap-only counters are upgraded on their next update without losing or reclassifying their prior counts; untouched historical counters keep their original format.

This is archive refusal handling, **not repaired or qualified observations, model acceptance, or a quality-threshold change**. The frozen episode extractor, waiting kernel, qualification code, criteria and sealed recordings are unchanged. Private exports include the original evidence, not a reconstruction from public aggregates.

## Access-protected operator interfaces

Both routes use the existing admin Access/JWT verification. No raw SQL, object name or R2 key can be supplied. Responses are private and not cached. GET status does not finalize, export, rearm an alarm or change existing shard records.

### Status

`GET /api/admin/history/status?month=YYYY-MM`

Returns version 1, requested/bound month, `state: empty|present`, sample/alarm time, table totals, pending-job count/oldest bucket, and up to 31 day entries. Each entry gives:

- exact Europe/Zagreb midnight-to-next-midnight interval and the six-hour closure fence;
- original row counts (`cell`, `visit`, `expected`, `coverage`);
- pending waiting jobs and bounded diagnostic refusal counts;
- SQL export state, rollup progress and staged compressed size;
- R2 object status (`present`, `missing`, `unavailable`). Every populated or SQL-sealed day gets an actual HEAD, including when its SQL export marker is absent after recovery. `present` is a HEAD observation, not full verification.

A SQL `complete` marker with no object is reported as `object.state: missing`. It is never silently treated as an archive. An empty shard is explicitly SQL-empty, not a successful empty export or a bucket inventory; days with neither retained SQL rows nor a seal are not enumerated.

### One export step

`POST /api/admin/history/export?day=YYYY-MM-DD`

The handler selects the corresponding `history:YYYY-MM` shard itself. It rejects malformed/nonexistent dates, foreign shards, days inside the six-hour closure fence, absent days and cross-origin browser POSTs.

- `202`: bounded work remains; repeat the same day after `Retry-After: 1`. `phase` is `finalizing`, `rollup`, `compressing` or `busy`.
- `200`: verified `state: complete`, with a receipt: `format`, day/from/to, exact object key, compressed bytes, SHA-256, and actual JSONL row counts by kind. `created: false` is an idempotent readback, not a new archive.
- `409`: a specific refusal/blocker (including `history-day-absent`, `history-day-not-closed`, `history-complete-object-missing`). Inspect status; do not delete or overwrite evidence to make it pass.
- `503`: unavailable binding/storage or unexpected failure. Retry later and inspect operational logs.

A step finalizes at most 32 queued hours, rolls up at most 32 cell identities, or compresses at most 256 records/about 256 KiB of JSONL (a single larger row is capped at 2 MiB). Rollups hold one cell's at most 25 hours rather than the whole day's cells. Indexed cursors persist between steps. Final upload/readback is streamed, bounded to 128 MiB compressed and 1 GiB uncompressed; exceeding either limit is an explicit archival blocker, not a partial success.

The archive is stored as **opaque `application/gzip` with no HTTP `Content-Encoding`**, so HTTP/CLI migration readers retain the exact compressed size/hash and `.gz` body instead of transparently decoding it. Its custom metadata remains `format: history-jsonl-v1`, day and compressed SHA-256. The archive is a **single gzip member** carrying unchanged `history-jsonl-v1` rows (`version:1`, `kind`, `value`; kinds cell/visit/expected/coverage). Resumable pages use independent, byte-aligned nonfinal DEFLATE blocks with a carried CRC/size; the final page writes one trailer. Plain concatenated gzip members are not used: the runtime `DecompressionStream` rejects them. SQLite staging chunks are at most 64 KiB, and no live SQL cursor crosses an I/O await.

The day is durably sealed before paging its immutable input. Late visits are retained under their own evidence day but cannot alter a sealed prior day's expectation through an association. Existing R2 objects are never overwritten: a conditional put and full byte/digest/row-count readback must agree with the staged result. A completed object that disappeared is blocked rather than automatically reconstructed from potentially pruned rows.

## Automatic operation and migration

The HistoryDO alarm uses the same bounded path and schedules another turn while rollup/compression work remains. Its error counter now includes finalization failures. One failed export does not prevent an unrelated second eligible date from getting its bounded step.

An exported **closed civil day is not necessarily fully observed**. Initial partial days, source outages and ambiguity remain visible in coverage and waiting bounds. Export completion does not qualify a holdout date or justify a passenger-wait estimate.

Before migrating, inventory actual R2 objects and their verified receipts; compare decompressed kinds/counts with the old source. Select an explicit old/new civil-day ownership boundary. Do not sum overlapping collections or seal a partial current day as complete. The destination's one-time import/floor rules still apply. Production export recovery and destination import must be verified by their respective owners; local tests alone are not an export receipt.
