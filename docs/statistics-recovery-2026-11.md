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

### 27 November 2026 (afternoon)

- Wave 1 collector backoff deployed at `89a08687` (10:36 UTC). Its 24-hour production observation runs until 28 November 10:36 UTC; so far the collector stayed fresh with zero consecutive failures, and the only non-200 health answers were the deployment windows below (Durable Object convergence).
- Anonymous engagement backend and the frozen observation, passenger-wait and report contracts deployed at `d82bbf02`; browser hooks at `28a8ad35` (qualified and interacted openings only, at most once per document; `/hitno` and `/open` stay without JavaScript; Do Not Track and Global Privacy Control respected; embedded, DEV, automated and operator pages excluded). The privacy page describes both events.
- Versioned learning epochs and snapshot profile 2 deployed at `ab4a7d6a`; legacy node and dwell evidence is quarantined only by an explicit, Access-protected activation that requires a verified profile-2 receipt. An independent review found two blockers (a post-commit marker failure, an interrupted pre-upgrade capture); both were fixed and the reviewer's reproductions now show the fixed behaviour before deployment.
- The private `/stats` page leads with judged system status at `7d8bde6f`. On live data its first fault is the stale timetable: none of the current trips join the deployed trip index.
- The coherent transit release and the six-hourly maintenance runner were reviewed twice independently (R2 client contract, rollback on transient readiness, interrupted snapshot locks, transient evidence blocking, durability) and rehearsed end to end against a local Worker in nine scenarios. Feed 000398's network differences against 000396 were checked against both GTFS archives: all are source changes (32 diversion-only shapes of 3–4 October removed; one platform at Kvaternikov trg moved about 98 m), none a builder regression. The full production gate passes on a generated 000398 candidate. Activation follows the collector observation window.
- Canonical crossings: an independent geometry review rejected the first catalogue (duplicate rail edges read as switches; a lone switch starving the Savska / Vukovarska approach). The corrected catalogue for feed 000398 has 42 crossings (39 junctions and 3 terminus loops); one stand is attributed to exactly one crossing.
- Passage episodes and history: an independent measurement review rejected the first implementation (a measurement failure could blank the live map; the history archive did not fit its owner; passenger-wait inputs were missing; censoring and crossing midpoints biased learning). The rework isolates measurement from transit delivery, stores history in month-sharded Durable Objects outside the recovery snapshot (point-in-time recovery plus daily private exports), and redefines snapshot profile 3 with transient forecast working tables. A local 21-minute run on feed 000398 recorded zero unjoined trips and no dropped batches.
- Qualification uses the sealed recorded corpus: calibration 28 November–4 December, holdout 5–11 December, evaluator and candidates frozen before holdout. A day qualifies only with at least 95 % fresh-feed coverage and 98 % trip joins.

- Lane F's [public v2 API](statistika-v2-api.md) reads completed Zagreb days from TwinDO and keeps the existing v1 payload explicitly legacy. Collection and publication still depend on verified releases and finalized observations.
- Lane X3a reconciles that API with the new `/statistika` page, with additive contract changes only. Every reason code now belongs to a closed list. Dwell and crossing values name their statistic (median, outer histogram bounds). Each row carries its own method and whether it is the current one. The Worker orders and ranks crossings. Page openings are published separately at `/api/statistika/v2/usage` under the existing threshold and rounding, completed days only.
- Lane X3b serves the next departures at `/api/city/arrivals` ([contract](statistika-v2-api.md#next-departures)). Before promotion the arrival qualification registry is empty: operator and model ETAs are computed and logged as shadow evidence, and the public rows show timetable times. The `/statistika` Sada view reads it and opens on the first frozen launch selection.

### 28 November 2026 — collector observation verdict

The 24-hour production observation of the repaired collector (27 November 10:36 to 28 November 10:36 UTC) passed. Over 8,669 ZET requests (8,222 answered 200, 447 answered 304) there were no throttling responses, no failed acquisitions and no consecutive failures; the collector never needed its backoff, so the backoff path itself was exercised only by its tests, not by production. The poller kept one request about every ten seconds. Accepted data age was 12 s at the median, 18 s at the 95th percentile and 28 s at most; the collector reported fresh in 2,834 of 2,835 half-minute health samples (one sample at 16:01 reported a single aged frame). The only non-200 health answers were the five deployment windows while Durable Objects adopted new code. Three raw-frame recordings timed out without affecting live delivery.

### 28 November 2026 — P3 activation and P4 source integration

- P3 published release `000398-c73c8d7360e84cf9` through the maintenance runner at `f30b39f9`. All four readiness components adopted it, live trips joined the new index, and learning baseline epoch 1 remained active. The six-hourly publishing timer is installed.
- X5 integrates that production head into P4, preserving its generated files exactly. Builder version 2 and profile 3 remain in the source; transient body reads stay unknown, unknown evidence exits are retried, and managed gates remove stale build output. The current release serves a valid catalogue while observation collection waits for a release that binds the original timetable.
- The owner's default is 90 completed days everywhere, including both usage reports, the v2 form, URLs, copy and browser fixtures. Explicit shorter periods remain selectable. The obsolete v1 browser spec remains deleted; its default-period checks are carried into v2.
- Local browser startup exposed a scheduled hour with no observations blocking the history finalization queue. Headways now require two observed boarding endpoints before building their evidence index; unresolved scheduled passages remain possible and the wait summary remains unknown. The regression reproduces under workerd, and the corrected archive code drains all 2,068 pending jobs in a private copy of the preserved local database.
- The clean-clone builder-v2 candidate passes code/build checks, but the latest complete sealed hour fails the route-level join gate: route 7 joins 598/842 reports (71.02%, required 95%), despite 99.45% overall joins. P3 and the candidate have identical trip-ID sets, and the upstream ZIP is unchanged; the unmatched trip is absent from that source. The runner remains correctly failed at `gate-joins`, so `candidate-ready` has not been established.
- P4 deployment, runner reinstallation and verification follow the [integration runbook](x4-integration.md#deployment-order). X5 changes no production storage, timers or remote branches. Qualification remains provisional, with no corrected predictor or ETA cohort promoted.

### 28 November 2026 — timetable activation and the new reports

- Collector observation passed (above). Learning was quarantined first: a verified profile-2 snapshot, then the Access-protected activation, which archived the legacy node and dwell evidence and started learning epoch 1.
- The six-hourly maintenance runner published ZET feed 000398 as one coherent release (`000398-c73c8d7360e84cf9`): motion data, catalogue and departure boards on the same identity. Trip joins went from none of the live trips to all of them (255 of 255 at activation). Readiness waited out the Durable Object deferral as designed.
- The integrated observation, history and report code then deployed (snapshot profile 3, month-sharded history objects, issued-forecast store, the new public `/statistika` with measured waiting, crossings and the next-departure view, anonymous usage counts). The runner rebuilt the release with the new builder (`000398-42e4f883e197290b`), adding the canonical crossings and the observation timetable; history collection started at 12:00 UTC.
- The join gate no longer treats a trip that ZET runs but never published in its own timetable as a defect of a release; such reports are counted separately and, if frequent, delay rather than block an update.
- Default period on every statistics page is 90 days (owner decision). The public report states its actual collection dates; until enough days are measured it says so instead of showing numbers.
- Next-tram times remain timetable times until a source/horizon cohort passes the holdout gate.
