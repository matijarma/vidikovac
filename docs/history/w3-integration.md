# W3 integration: episodes, HistoryDO and forecast recovery

D2R supersedes the initial Twin-owned archive after the independent review.
The restored planner remains the production default. Collection and a passing
replay are not evidence to promote a corrected predictor.

## Recovery and capacity

Profile 3 was not deployed when redefined. Its authoritative tables are
profile 2 plus `transit_episode_checkpoint`, `transit_episode_learning`,
`transit_observation_meta`, and `forecast_daily`: 20 Twin tables. The three
forecast working tables are transient and layout-checked, like Metrics
engagement nonces. A restore can lose at most six hours of forecast grading.
Profiles 1/2 and receipt roots remain immutable.

The old capacity analysis estimated approximately 6.8 GiB of conservative
forecast working bodies and multi-gigabyte history retention in one Twin.
Neither belongs in its recovery snapshot. Its old 16-GiB archive transport
ceiling never solved the 10-GB object limit or the six-hour maintenance window.
The envelope remains a transport ceiling, not a promised database capacity.

History now belongs to Zagreb-month SQLite HistoryDOs. The Twin retains bounded
processing state: 64 outbox batches at 192,000 bytes (12.3 MB), per-active-stream
checkpoints capped at 128,000 bytes, and 28-day sparse planner histograms.
Inactive checkpoints expire after a day. Planner read caches hold 128 cells;
construction never reads all planner history.

The review observed roughly 25,000 hourly tram cells / 35 MB per day before
these fixes. At that observed rate, one month's hourly cells are about 1.1 GB,
not 90 days in the live tick object. Final boarding evidence, expected
opportunities, indexes and civil-day/band rollups add storage. This is a sizing
scenario, not a production capacity measurement. The collector currently
covers trams. Measure actual shard sizes before expanding scope.

The month archive keeps 90-day working evidence and hourly detail, plus
730-day civil-day/band rollups. Every closed day is exported independently to
private R2, using bounded compressed staging and a conditional immutable put.
PITR and the sealed qualification corpus provide the other recovery paths.
See [operations](../recovery-operations.md).

## Integration points

1. Register `HistoryDO`/`HISTORY_DO` and migration `v4` through git. There are no
   remote CLI operations in this lane. HistoryDO is outside Twin/Metrics
   snapshots and the fixed recovery-object list.
2. Merge D1's final source and generated catalogue (`2ddc85b6`, `2660796f`). D2R copied its current
   decoder API for compilation and built both real graph fixtures with D1's
   generator. Resolve overlapping decoder changes in favour of the final D1
   version, preserving `standOwner` and `betweenTrips`. The adapter is
   `observationCrossings` in `worker/twin/transit-context.ts`.
3. B's release builder must build/publish `zet-observation-timetable.json` from
   its pinned source ZIP, retain it with the release, and allowlist that
   generated asset. `loadObservationRelease` verifies both motion hashes and
   its source hash. B may supply its verified release identity through this
   single adapter. The forecast `transitReleaseId()` seam is still B's to wire.
4. Merge F/X3a and apply [the reader patch](../integration/history-reader.patch)
   and [the coverage/compaction patch](../integration/history-report.patch) to
   X3a's producer. Keep X3a's method metadata, duration publication metadata
   and row ordering. Its 160-group rejection must not reintroduce M-2 for the
   default broad report; the new reader already indexes and compacts cells.
   Its producer does not exist on this base. The patch preserves query/result
   types and the injectable `deps.history`; no contract type was changed.
   Reads go directly from the Worker to month shards, not through TwinDO.
5. Baseline activation clears planner inputs and pending old learning state;
   observation collection continues. Restore profiles/receipts remain
   compatible. Production collection setup runs only with verified assets;
   failures are counted and isolated from the live map.
6. Keep `episodePlanning` omitted until the separate qualification and
   promotion gates pass. The source timetable and canonical catalogue are
   collection prerequisites; no fabricated release or permission enables it.

The source adapter, independent review reproductions, HistoryDO failures and
idempotency, month boundaries, indexed 90-day reads, real 000396/000398 geometry,
and profile-3 transient round trip are regression-tested. The offline replay
runner accepts operator-supplied corpus paths; raw inputs and detailed results
stay outside this repository.

## D2R local verification

The focused D2/D3/A unit gate passed 143 tests in 14 files, and the focused
worker/recovery gate passed 48 tests in 10 files. The final expanded HistoryDO
and extraction file passed all 23 cases, including a real month-reader fanout,
immutable export conflict/lost-acknowledgement checks, deployment pseudonym
rotation, source-clock coverage and indexed ninety-day reads.

The single full `npm test` took 137.83 seconds: 7,807 passed, two failed and
three skipped. The two new-metric vocabulary/export failures were corrected.
The skipped cases belonged to an unrelated failed suite: Vite denied the real
MapLibre worker path behind the worktree's shared dependency symlink. The
unit-project filesystem allowlist now includes that dependency directory.
All three affected files subsequently passed together, 36/36 cases. This was
a configuration failure, not a timing-only exemption. Both source/test type
gates pass. The full suite was not repeated.

The private replay record includes the source/receipt-clock assumption,
counts for every crossing, and censored shares by witnessed visit length.
Long-visit censoring remains visible and no candidate was promoted.

## X4 live backfill correction

The first integration run showed that enqueueing three hours of expected
boardings at every cold start exceeded the bounded outbox. Expected opportunities
now advance through one-minute source windows, using a release-specific cursor
stored with the observation checkpoint. The cursor advances atomically only
when every batch fits; backfill reserves half the queue for live episodes and
coverage. Restarts resume the cursor, and a release change starts its own
backfill. No extra snapshot table or forecast promotion is involved.
