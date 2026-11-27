# W3 integration: history, forecasts and snapshot profile 3

The integration merges passage episodes/history and forecast issuance onto the
reviewed learning-baseline implementation. It is a local implementation and
verification record, not a production activation or accuracy qualification.

## Runtime and recovery decisions

- New captures use immutable profile 3: profile 2 plus five history tables and
  four forecast tables, all owned by TwinDO. No Metrics table was added.
  Profiles 1 and 2 retain their exact table lists, manifests and receipt roots.
  Their imports accept only empty, exactly matching higher-profile tables;
  unknown tables and altered layouts are refused before an import job opens.
- Normal Twin startup creates empty profile-3 tables. Recovery constructors
  preserve imported storage and remain inert. Capture still requires all
  three Durable Objects to report the Worker deployment. An incompatible
  interrupted older capture is stepped to completion without relabelling it,
  freeing its lock before a new UUID captures profile 3.
- Learning activation remains one synchronous transaction, including the KV
  marker. Its quarantine now also discards episode planner cells and open
  visit context, while keeping history and source cursor tombstones. The same
  cleanup runs when restored SQL is older than the object's activation marker.
  A failed transaction rolls back these changes together with legacy learning.
- Every episode learning read/write checks its configuration and active
  baseline. Candidate selection requires the state epoch to equal the candidate
  epoch and its activation time to have arrived. Warm baseline adoption clears
  optional candidate/runtime references. The production `createEngine` call
  still uses the restored planner; there is no new pre-activation learning.
- `worker/twin/transit-release.ts::transitReleaseId()` is the one release seam.
  It returns **null** pending lane B. Forecast provenance and stored history
  configuration preserve that null. History's public `releaseIds` is empty
  when unresolved, including nested waiting summaries. An observation contract
  epoch supplied by a resolver is not evidence of an activated transit release.
- D2's runtime remains opt-in: it needs D1's pinned crossing catalogue and the
  resolved served-pattern, pickup/revenue and service-spell adapter. These are
  not present on this base and are not invented. Its real SQLite path is
  integrated and tested, but deploying this merge alone does not start history
  collection. It can collect history without learning (`learningEpoch: null`),
  and later teach only after an explicit transition to the active baseline.
  The optional hook commits history, cursors and engine state together and
  receives the actual source-response receipt clock. D3 forecast collection
  runs after publication assignment and records its actual issuance clock.

## Retention and row/byte budget

These are upper-bound calculations and explicit scenarios, **not measured
production sizes**. Packed forecast rows contain a whole frame's fleet; they
are not one SQL row per vehicle. The poller permits one request start per ten
seconds. One response may straddle an interval boundary.

Let `C` be the maximum distinct public history cells in any UTC hour, `D` the
maximum distinct cells in a UTC day, `V` the number of distinct opaque vehicle
streams ever accepted, `L` the retained planner cell count, `W` the number of
waiting scope/method watermarks, and `P` the maximum forecast provenance
identities per Zagreb day. Provenance includes deployment, model and loaded
asset identity. **The code does not impose global caps on C, D, V, L, W or P.**
Thus there is no finite global worst-case database size just from retention.
For hourly cells with entirely different dimensions, `D` can be `24 × C`.

| Table | New SQL rows per day / writes | Retained rows and bytes |
| --- | --- | --- |
| `transit_episode_checkpoint` | At most one new row per newly observed stream; up to 8,641 checkpoint updates per stream/day at the production poll rate | `V` rows. Each checkpoint body is capped at 128,000 bytes. After a day without source evidence, previous context is cleared; the cursor tombstone is deliberately permanent. |
| `transit_history_hourly` | Up to `24C` new rows/day; each affected cell is updated for final episodes | Daily pruning permits at most `2,184C` hourly rows (90 days plus up to one cleanup day). At the design estimate of 2,000 bytes/cell: `4,368,000C` body bytes. |
| `transit_history_daily` | Up to `D` new rows/day; updated alongside every hourly aggregate | Up to `731D` UTC daily rows (730 prior days and the current day). At 2,000 bytes/cell: `1,462,000D` body bytes. |
| `transit_episode_learning` | At most the number of newly qualified planner cells; affected cells update once per frame | `L` rows; 28 previous civil-day histograms plus today, and at most 30 recent samples per cell, trimmed at 90 minutes. At daily cleanup the oldest day can lag by under a day. Histograms have at most 301 one-second bins/day. Cardinality and JSON digit widths determine actual bytes. |
| `transit_observation_meta` | Configuration/persistence records plus one watermark per new waiting scope/method | Approximately `W + 2` rows. Watermarks intentionally survive history pruning to reject delayed replays. |
| `forecast_issues` | At most 8,640 ten-second receipt slots/day | At most 2,161 rows (six hours plus the cutoff slot). Body cap 768 KiB: **1.583 GiB**. |
| `forecast_truth` | At most 8,641 accepted response frames/day under the production poller | Retained 425 seconds; a conservative production bound is 44 frames including a straddling response. At 768 KiB: **33 MiB**. The collector API itself does not rate-limit arbitrary internal callers. |
| `forecast_grades` | At most 25,920 rows/day (three horizons per issue; late catch-up can write several days' work in one call) | At most `3 × 2,161 = 6,483` rows; body cap 768 KiB: **4.748 GiB**. |
| `forecast_daily` | At most `6P` new rows/day (two modes × three horizons) | At most `540P` rows for 90 Zagreb dates; body cap 768 KiB: **405P MiB**. Routes, movement and age cohorts are packed inside each row. |

The conservative forecast retained-body bound at `P = 1` is **6.759 GiB**.
It deliberately applies the row cap even to grades, whose ordinary bodies are
much smaller. The daily body-write ceiling for issues + grades alone is
`8,640 × 4 × 768 KiB = 25.3125 GiB/day`, plus up to 6.329 GiB/day of truth
and repeated daily rollup rewrites. This is a capacity ceiling, not a traffic
prediction. The fleet cap is 1,024 vehicles per frame, or at most 8,847,360
eligible vehicle issues and 26,542,080 vehicle/horizon targets per full day.
Overflow rejects the entire collection transaction; it never writes a partial
sample or fabricated zero. Due issues are streamed from SQLite after an
outage so the six-hour issue backlog is not materialized in memory at once.

History's 1–2 KB figure is a sizing estimate, **not a row cap**. Its keys,
service dates and scope cardinality also consume bytes. SQLite's row limit
still applies; a failed history write rolls back its cursor and state write.
The planner's cold in-memory map scales with `L`; prune bounds its dates, not
its total cells. A production history activation therefore still needs
measured retained bytes, cold heap, per-tick time and maximum outage catch-up.

Examples at 2,000 bytes per history row:

- The **same 1,000 cells throughout every hour/day** (`C = D = 1,000`) retain
  up to 2,915,000 hourly/daily rows, **5.430 GiB** of bodies.
- **1,000 new distinct cells each hour** (`C = 1,000`, `D = 24,000`) retain
  up to 19,728,000 rows, **36.746 GiB** of bodies. This exceeds the snapshot
  envelope before forecasts, indexes, cursor tombstones or the old tables.

## Snapshot consequences

Profile 3 allows 65,536 chunks of at most 256 KiB, **16 GiB per source**, and a
16-MiB manifest. It keeps four chunks per export/import step, 256 source rows
per chunk, and readback limits of 1,000 rows or 32 MiB per call. A full 16-GiB
archive needs at least 16,384 export steps and 16,384 import steps, plus
readback calls. Limits still fail explicitly; larger bounds do not promise
that the object has enough storage or execution time.

Bodies are JSON strings inside archive records, so quotes/backslashes are
escaped again. Forecast JSON body bytes can approach twice their stored size
before row keys and record framing. Source SQLite indexes and page overhead
add further storage, and coherent capture keeps a second native copy of all
captured tables until export completes. The isolated destination is another
full data copy. Even the 5.430-GiB history scenario plus the conservative
6.759-GiB forecast bound can exceed 16 GiB after archive encoding.

The reported production capture/restore observation was roughly **46 minutes
for 100,000 Twin rows** (with Metrics processed alongside). Using that solely
as a rough row-rate extrapolation, 2,915,000 *additional* history rows cost
about **22.35 hours**; 19,728,000 cost **151.25 hours**. Packed forecast rows
are much wider, so extrapolating only their row count is misleading. No local
synthetic test establishes a new production throughput figure.

A six-hour receipt freshness gate at that approximate row rate corresponds
to only **782,609 total rows**, before wider rows or verification overhead.
The existing six-hour freshness and maintenance safety gates remain intact.
Do not enable a high-cardinality history collector on the assumption that
raising the archive cap solves maintenance timing. The coordinator must
measure actual populations, constrain collection scopes or design separate
archival/maintenance capacity before such activation. No retention has been
shortened and no audit evidence has been deleted to hide this constraint.

## Coordinator handoff

1. Lane B's maintenance runner must change its receipt allowlist from
   `SNAPSHOT_PROFILES = (1, 2)` to **`SNAPSHOT_PROFILES = (1, 2, 3)`** in
   `scripts/transit-maintenance.py` (currently line 688). Its receipt-shape
   docstring should also list 3. This worktree does not edit lane B's file.
2. Resolve `transitReleaseId()` through B's `vehicleReleaseId` only after it
   verifies the loaded index and network. Do not substitute the feed version
   or current deployment ID. Keep null until that wiring is available.
3. Wire D1 and the explicit episode context resolver when their release is
   available. Rebuild optional runtimes after baseline/method/catalogue
   transition; compatible calendar changes preserve observations. Keep
   production `episodePlanning` omitted until separately qualified.
4. Profile-2-only rollback code cannot snapshot a profile-3 database. Keep a
   profile-3-compatible recovery implementation; reverting code alone neither
   removes tables nor reverses quarantine. Existing receipt roots remain valid.

## Local verification

Validation on 27 November 2026:

| Check | Result |
| --- | --- |
| Focused D2/D3, profile registry/receipt, baseline and export unit tests | 119 passed, 10 files |
| Focused recovery, activation/faults/readiness, history/forecasts, epoch/restore and statistics Worker tests | 77 passed, 13 files |
| Final graph-migration/tick/profile compatibility unit checks | 32 passed, 4 files |
| Forecast overflow/retention and graph-change Worker checks | 9 passed, 3 files |
| Final retention/history checks including activation rollback | 17 passed, 2 files |
| Final cold epoch transition, retention and post-activation snapshot checks | 21 passed, 3 files |
| `npm run typecheck` | Passed |
| `npm run typecheck:tests` | Zero errors in all four programs |

The single full `npm test` took **130.04 seconds**: **7,778 passed, one failed,
three skipped**, 402 passing files and two failed files. The failure was the
new document missing from the README index; adding the link made all **22**
documentation tests pass. The three skipped WebGL tests had failed during
suite setup because Vite denied the worktree's external dependency symlink
(`maplibre-gl-worker.mjs?worker&url`). They also failed in isolation under the
unmodified configuration, then **all three passed** with a temporary,
local-only Vite `server.fs.allow` containing this worktree and the real path
of its `node_modules`. That temporary configuration was removed; no application
or shared dependency change was needed. There were **no timing-only failures**.

Thus all **7,782 regression cases** are covered and passing across the full run
and the focused rechecks. The full command itself was not rerun. The final
cold-transition safeguard was also checked in the 21-case Worker run after
that full attempt. Focused counts overlap; they are not additive.

Tests use synthetic public fixtures and isolated SQLite/workerd storage; no
production writes, release activation or remote deployment are part of this
integration.
