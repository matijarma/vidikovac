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

1. P3 is complete: release `000398-c73c8d7360e84cf9` is active and the learning
   baseline is epoch 1. Before P4, the coordinator pauses the publishing timer
   and lets any active run settle, so it cannot move `main` during integration.
   Preserve a verified profile-2 snapshot; do not activate the baseline again.
2. Fetch and merge any newer `main`, preserving its generated release files,
   and re-gate changes before pushing. Deploy the integrated source through
   Git/Workers Builds. Migration `v4` in `wrangler.jsonc` creates SQLite
   HistoryDO; no remote CLI migration is needed. Wait for all four readiness
   components to adopt one deployment and still name the P3 release. Confirm
   catalogue/departures work and learning remains epoch 1. Observation history
   waits for the next release's bound timetable.
3. From the reviewed deployed checkout, reinstall the frozen runner in check
   mode with `python3 scripts/install-transit-maintenance.py --enable --access-env "$access_env"`
   (the existing protected uppercase-key Access file). Check its unit PATH
   includes `cf`, `gh`, `node` and `npm`, its frozen code has `BUILDER_VERSION = 2`
   and `SNAPSHOT_PROFILES = (1, 2, 3)`, and its acceptance command is installed.
   Start the service manually and require `candidate-ready`, with
   `builder-changed` when the archive is unchanged.
4. Reinstall with `--publish --enable --access-env "$access_env"` and supervise
   the service. The runner builds and gates the candidate, captures/verifies
   profile 3, stages/reads back every shard and all five retained assets, and
   activates the generated manifest through Git. Require `published` after
   Workers Build, Durable Object adoption and served checks. Confirm all
   release identities agree, live joins are at least 98%, and observation
   history/expected boardings accumulate without dropped batches.
5. Leave the reviewed six-hourly publishing timer enabled. Keep private history
   outside the seven-day raw prefix and configure the planned 800-day history
   lifecycle. Retain release assets for at least thirty days and the latest
   three releases. Refresh the corpus sealer's pinned release assets and
   matching ZIP after activation; do not alter completed seals or immutable
   warm-up inputs. Qualification stays provisional until calibration and
   candidate selection are complete.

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

## X5 integration onto activated P3 (28 November)

Source merge `dab7c60a` preserves every generated path from production commit
`f30b39f9`, including deletions. The additional crossing catalogue already
matches the deployed graph: `build:crossings -- --check` passes with 42 crossings.
Both parents' release identity, transient-evidence, pristine-clone and recovery
guarantees are retained. The README integration link and public catalogue
regressions pass. Transit and usage defaults are 90 completed days, including
the static form, URLs, fixtures and Croatian period labels.

Follow-up `da0ccfe0` fixes an error discovered when the local browser server
resumed a preserved history archive: scheduled hours with no observed boarding
endpoints tried to construct an empty headway index. Only hours with at least
two endpoints now construct that index; unresolved opportunities and unknown
wait bounds remain in the summary. Two regressions failed before the fix.
The corrected code drains all 2,068 pending jobs in a private SQLite copy,
retaining 2,111 cells including the original 43.

X5 gates:

- Source and all four test typechecks pass, including after the follow-up.
- One full suite: 8,212 passed and four 5-second timeouts, across 433 files.
  Both affected files pass alone on two workers: 35/35. The timed-out cases
  are the wall-fit replay at 300 reading instants and three crossing-builder
  checks: cross-graph ID lineage, retained removed-crossing records, and stale
  or unknown-street overrides. No assertion failure remains.
- Follow-up history, passenger-wait, report and qualification checks: 183/183.
  Maintenance/installer checks: 116/116. Production builds pass.
- Browser gate on port 8891: 77/77, including 40 screenshot cases. After the
  history fix, nine real-Worker cases/screenshots pass again. Phone, desktop
  and wall screenshots show the 90-day default and were visually inspected.
- A pristine clone builds candidate `000398-65f88e3b6fe9c0c1` with builder
  version 2 because of `builder-changed`, with typechecks, 125 focused tests
  and build passing. Its five replay asset hashes equal the reviewed X4
  candidate's. The full suite is not repeated in the runner, per the shared-host
  limit. Offline artefact acceptance and the candidate's crossing check also
  pass when run separately after the join failure. All uploads and activation
  remain unattempted.

**Remaining gate blocker: the latest sealed corpus hour does not pass the
route-level join threshold.** For the last full UTC hour, 28 November
03:00–04:00, the candidate joins 43,786/44,030 reports (99.45%) in 355 frames,
but route 7 joins only 598/842 (71.02%, required 95%). The initial trailing
60-minute window ending 04:22:11 also fails: 59,592/59,703 overall (99.81%),
route 7 at 1,337/1,448 (92.33%). The unmatched trip is absent from the original
GTFS source. The candidate and deployed P3 have identical trip-ID sets; a fresh
download of ZET's archive has the same SHA-256 as the pinned source. This is
not a P4 trip-index regression, but the gate correctly refuses the candidate.
No threshold, trip identity or recorded frame was changed to make it pass.
The runner therefore ends `failed` / `gate-joins`, **not `candidate-ready`**.
Require passing current evidence in the supervised check before publication.

The extractor's pre-freeze re-review was completed in PFX/PFX2 after the
original X4 report above. The qualification freeze is regenerated against the
integrated source and X5 candidate, pins both completed warm-up inputs, and
remains provisional. No candidate or ETA cohort is selected or promoted.
