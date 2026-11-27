# Statistics and transit recovery, November 2026

This is the implementation record for the owner-approved recovery plan of 26 November 2026. It separates work that is implemented, reviewed, deployed, and validated on new production observations. A passing test or a deployed collector is not evidence that a forecast is accurate.

## Delivery and review

The coordinator integrates and releases through GitHub and Cloudflare Workers Builds. Two implementation agents work in isolated checkouts, using Claude Opus for bounded implementation jobs. A separate reviewer reproduces the acceptance cases. Claude Fable reviews measurement contracts and high-risk wave evidence. Build, Worker integration, and browser gates run serially on the shared host.

Every job supplies its scope, test evidence, migration consequences, and rollback behavior. Production exports, raw recordings, credentials, and private audit logs stay outside this public repository.

## Approved sequence

| Wave | Deliverable | Exit evidence |
| --- | --- | --- |
| 0 | Preserve deployed artifacts and recordings; add fixed-object, Access-protected snapshots and isolated recovery | Checksummed coherent snapshots and a successful restore comparison before graph changes |
| 1 | Respect upstream retry deadlines; age vehicles through outages; truthful complete statistics and reliable metric delivery | Backoff/restart and >50,000-row regressions; 24-hour production observation |
| 2 | One pinned GTFS release for motion and departure boards; versioned learning; automatic gated six-hour maintenance | Adoption/rollback rehearsal, compatible identities, recent joins, complete immutable release objects |
| 3 | Actual forecast issuance clocks, canonical crossing episodes, bounded dwell observations and independent history | Duplicate-wait regression, idempotency, frozen evaluator and calibration/holdout protocol |
| 4 | Historical random-arrival waiting, public next-tram data, anonymous browser engagement | Exposure/uncertainty and arrival validation; privacy/abuse review |
| 5 | Diagnostic private report and useful public stop/crossing report | Public task completion, data-semantics and desktop/mobile review |
| 6 | Qualify and promote estimates, then observe the complete release | Fourteen complete qualification days, independent promotion decisions and 72-hour final observation |

Repairs ship incrementally. UI and implementation work may proceed during data collection. The full public release includes both transit performance and passenger waiting; an empty report is not completion.

## Contracts that must remain fixed

- `/stats` diagnoses upstream acquisition, cached delivery, decoding, matching, publication, and maintenance separately. Incomplete history is not zero. Raw JSON/CSV exports are complete; human-event publication retains the existing daily threshold of ten and rounding to five.
- A transit release pins one source archive, all related artifacts, and departure shards. The deployed manifest is the activation point. Failed generated-data builds are reverted; automation cannot change source code. Preserve all release assets for at least thirty days and at least the latest three complete releases.
- Learning and measurement epochs prevent old node/dwell aggregates, pending evidence, or recent samples from entering repaired learning. Compatible calendar changes do not erase unrelated observations.
- A physical crossing traversal contributes at most one wait per crossing/approach. Platform dwell, terminal layover, signal waiting, passenger waiting, and long blockages are distinct quantities.
- Forecast snapshots retain source/observation times and actual issuance time. Old header-clock, mixed-mode measurements remain legacy. All comparators consume the same per-frame release, without future observations.
- Passenger waiting is a GPS-derived estimate for a randomly arriving passenger, not an observation of individual people. Integrate residual waiting over declared exposure; do not drop blind intervals and claim the remaining sample describes the whole period. Generic GTFS `CANCELED` markers do not prove non-operation.
- Browser engagement means a qualified opening after ten foreground seconds and an interacted opening after a trusted activation, at most once each per document. It does not mean a unique person. No persistent visitor identifier, IP/UA history, search content, selected location, or cross-page identity enters the aggregate store. `/hitno` and `/open` remain zero-JavaScript; running kiosks are not visitors.

## Qualification

Preserve a complete immutable input/receipt corpus beyond the seven-day rolling archive. Use seven calibration days followed by seven untouched holdout days, including weekdays and weekends. Freeze candidate/evaluator code, thresholds, cohort selection, and analysis before opening holdout. Any retuning requires fresh holdout evidence.

The finite dwell experiment is quantile 0.50/0.75 crossed with recent-window precedence off/on. Historical cells use up to twenty-eight prior complete days with thirty episodes; the recent window uses thirty episodes in ninety minutes and needs ten. Midpoints may be planner proxies, never exact public measurements. Crossing waits use the median, a lower stop-share bound of at least 0.40, and thirty qualified passages; blockages of at least 300 seconds remain separate.

Position promotion needs at least 10,000 eligible moving-tram thirty-second forecasts, at least ten percent lower paired mean error than the strongest fixed baseline, supporting clustered bootstrap analysis, p95 no more than five percent worse, ahead share no more than 0.5 percentage points worse, and at least ninety-five percent of baseline coverage. Adequately sampled routes must not worsen mean error by more than ten percent. There must be no new wrong-route, backward-motion, or duplicate-stop regressions.

ETA promotion is independent: each claimed source/horizon cohort needs 500 paired arrivals, median error at most sixty seconds and p90 at most 120 seconds, accounting conservatively for arrival-time uncertainty. Unsupported cohorts show a valid timetable time. Expired data is unavailable.

Freeze ten pickup-enabled platform/direction selections at Trg bana J. Jelačića, Glavni kolodvor, Savski most, Črnomerec, and Dubrava, spanning at least five tram routes, before training. Historical waiting needs thirty qualified headways on three service dates and adequate observation/opportunity coverage. Wide uncertainty remains visible. Do not replace failed selections after inspecting holdout.

## Execution record

- Starting production source: `cd02dd17`; deployment of 5 October 2026.
- Wave 0 deployed through GitHub/Workers Builds (`faeb29c3`, followed by capture-boundary diagnostics `439f99b6`). Private production export and isolated restore verification completed at 2026-11-27T01:09:16.508099+00:00: all 100,943 Twin rows and 89,537 Metrics rows matched their captured content hashes. Deployment artifacts and catalogue release-0 data are preserved privately. The rolling raw-recording copy continues separately.
- Baseline: both TypeScript gates pass; all 7,139 unit/Worker regressions pass. The pure acceptance tier has 110 passes and one pre-existing wrong-turn target failure (E=1, G=3, G_p95=75.40 m, H=611 m). The allowance is limited to those recorded failures; preconditions and all other acceptance tests must pass. A worktree dependency-symlink issue was resolved locally without changing product code.
- Wave 1 reporting is deployed at `2e925867`. All 7,298 regression cases are covered and passing after updating one stale method-marker expectation; build and source/test type gates pass. Production JSON and CSV each returned 89,608 rows, including 11 September onward, with exact completed-day agreement. Desktop/mobile production checks passed with no JavaScript errors or horizontal overflow. Collector backoff/health and anonymous engagement remain in isolated implementation/review lanes.
- A coherent feed 000398 candidate builds locally, with verified motion hashes and departure shards. Its initial overnight probe joined all 25 fresh eligible reports; this is a sample, not the full activation/qualification gate. It is not deployed.
- No corrected predictor or passenger-wait performance has been promoted. Fresh qualification and production observation gates remain mandatory.

- Deployment readiness includes Durable Objects: Cloudflare defaults to deferred object code updates for up to 300 seconds. The first new `/stats` RPCs temporarily reached the previous MetricsDO version; after adoption the live export checks passed. A successful Workers Build alone is not the readiness gate.

- Lane F's [public v2 API](statistika-v2-api.md) reads completed Zagreb days from TwinDO and keeps the existing v1 payload explicitly legacy. Collection and publication still depend on verified releases and finalized observations.
- Lane X3a reconciles that API with the new `/statistika` page, with additive contract changes only. Every reason code now belongs to a closed list. Dwell and crossing values name their statistic (median, outer histogram bounds). Each row carries its own method and whether it is the current one. The Worker orders and ranks crossings. Page openings are published separately at `/api/statistika/v2/usage` under the existing threshold and rounding, completed days only.
- Lane X3b serves the next departures at `/api/city/arrivals` ([contract](statistika-v2-api.md#next-departures)). Before promotion the arrival qualification registry is empty: operator and model ETAs are computed and logged as shadow evidence, and the public rows show timetable times. The `/statistika` Sada view reads it and opens on the first frozen launch selection.
