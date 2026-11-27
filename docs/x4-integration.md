# X4 transit and statistics integration

X4 merges canonical feed-000398 crossings, isolated episode collection and
month-sharded HistoryDO, profile-3 recovery, public statistics and qualified
arrivals onto the reviewed Wave-2 integration. The restored planner remains
the default, and the arrival qualification registry remains empty.

Release builder version 2 binds the crossing catalogue and original observation
timetable, including their graph/source checks, alongside network, trips and
expectations. The source ZIP also supplies the boarding tail in departure
shards. All five assets are staged and verified for retention. A builder
version change causes a rebuild even with the same archive and sufficient
remaining timetable coverage. Older manifests remain readable during adoption
and rollback, but cannot start observation collection without the new assets.

The report reads HistoryDO directly and preserves method metadata, median
bounds and final ordering. Section-specific platform/crossing filters and
provisional-hour accounting survive the merge. Standing intervals use D1's
range ownership. Transient manifest-body reads remain unknown and retryable;
unknown evidence-validator exits cannot permanently block a candidate.

A live rehearsal exposed discarded expected-boarding batches after cold starts.
The corrected backfill persists a release-specific minute cursor and reserves
half the bounded outbox for live evidence. A full window is queued atomically
before advancing the cursor. Restart and backpressure regressions pass.

## Verification

- Source and all four test typechecking programs pass; builds pass.
- One full unit/Worker suite on the generated 000398 candidate: 8,156 passed,
  three load timeouts, 426 files. The runner reran the two affected files with
  two workers: all 38 tests passed. The timed-out cases were the offline
  artefact horizon check and two crossing-builder lineage/override checks.
- The follow-up backfill passed 25 HistoryDO cases. A fresh final-source runner
  check passed all 85 selected integration/recovery cases, both type gates,
  build, original-source joins and the offline acceptance check. The earlier
  full suite was not repeated on the shared host.
- Maintenance/installer tests: 113 passed, including profile-3 receipts,
  complete retained assets, and retry after an unknown evidence exit.
- Final browser gate: 37 passed across statistics, operations and engagement;
  40 optional screenshot cases were disabled. Eight additional real-Worker
  screenshots passed on phone/desktop in light/dark mode and were inspected.
  The kiosk test follows the collector's existing transient token retry and
  still requires exactly one stored opening and interaction.
- Both clean-clone check-mode runs reached `candidate-ready` because of
  `builder-changed`. The latest available corpus hour contained 328 frames:
  104,874/104,874 eligible reports joined, with no failing route. This recorded
  hour is evidence at its capture clock, not a claim about later live joins.
- A profile-2 archive also exported, imported and verified in a fresh profile-3
  Twin object under workerd, preserving quarantine data and leaving the new
  observation/forecast tables empty. Native SQLite tests cover profiles 1/2,
  transient forecast exclusion and invalid destination refusal.

## Local live proof

The corrected collector ran for 1279.8 seconds (21 minutes
20 seconds), with 126/126 health samples fresh. Each sample
reported 367–378 trips and zero unknown trips. The learning baseline stayed at
epoch 1 with one quarantine, and episode-learning remained empty.

During this window, HistoryDO added 1,560 stop visits and 663 crossing passages.
At the end audit it held 2,067 stop visits, 865 crossing passages, 1,175 aggregate
cells, 2,497 coverage intervals and 13,599 expected occurrences. The completed
backfill cursor range matched the source timetable exactly: 9,287 expected,
9,287 retained, zero missing. No additional batches or episodes were dropped.
The earlier discarded-batch counter was preserved as audit evidence, not reset.

Arrivals returned eight timetable rows. Private operational logs recorded
480 shadow predictions (450 operator,
30 model), with no promoted countdowns.

The post-run profile-3 snapshot imported and verified all 54,411 Twin rows and
75 Metrics rows into fresh recovery objects. All 20 authoritative Twin tables
matched their captured counts and hashes, including 147 observation checkpoints
and 66 forecast-daily rows. The live source had working forecast data; the
restored `forecast_issues`, `forecast_truth` and `forecast_grades` tables were
empty, and none was in the archive table list. HistoryDO's populated month
archive remained separate from Twin/Metrics recovery, as designed.

The real `/api/statistika/v2` returned `collecting` and actual collected bounds.
Its completed-day selection correctly had no rows on collection's first day.
A separate local, read-only invocation of the same handler advanced only the
report clock to include this day: 1194 measured rows, 1085 with
nonzero fresh/joined coverage, still `collecting` with unknown hours retained.
No source timestamps or stored evidence were changed. The report, catalogue
and arrivals all passed their public wire validators.


## Deployment order

1. Complete P3's feed activation and verified baseline quarantine first.
   Capture and verify its profile-2 snapshot before introducing profile 3.
2. Merge X4's source commits while preserving P3's generated release files.
   Deploy through the normal Git/Workers Builds workflow. Migration `v4` in
   `wrangler.jsonc` creates the SQLite HistoryDO class; no remote CLI migration
   is part of this change. Wait for all objects to adopt the code.
3. Install the reviewed frozen runner with builder version 2 and profile-3
   support. Run a supervised check, then the authorized publishing workflow:
   snapshot/verify, build from the current pinned source, stage/read back every
   shard and all five retained assets, and only then activate the generated
   manifest through Git. Recheck all release identities, joins and collection.
4. Keep private history outside the seven-day raw prefix; configure the planned
   800-day history lifecycle. Retain release assets for at least thirty days
   and the latest three releases. Refresh the qualification corpus's pinned
   release after activation.

The source branch intentionally leaves generated timetable activation to the
runner. Local candidate assets and detailed recordings are kept privately.
No production, GitHub, remote R2 or timer changes were made by X4.

After profile 3 has materialized, keep rollback code compatible with its schema;
a pre-profile-3 Worker cannot safely capture/import the new tables. HistoryDO
has its independent day export/PITR recovery path. Forecast working tables are
transient, so a restore may lose up to six hours of grading.

This is collection and recovery evidence. Fourteen-day qualification, the
independent long-visit censoring review before candidate freeze, production
capacity/latency observations and final promotion/soak gates remain outstanding.
