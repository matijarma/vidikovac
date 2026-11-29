# Transit qualification

Use a private corpus and output directory outside the repository. Python 3 with
Zagreb timezone data, Node 22+, and the repository's locked npm dependencies
are required. Only the seal reads R2. Replay and freeze work offline.

```sh
python3 scripts/qualification/seal-corpus.py --date 2026-11-27 \
  --output "$corpus" --gtfs "$archive" --release-dir "$recorded_release"
python3 scripts/qualification/install-seal-timer.py --unit-dir "$staging" \
  --output "$corpus" --gtfs "$archive" --release-dir "$recorded_release"
```

The release directory must contain the descriptor, network, trip index,
expected fleet and dwell overrides. Observation assets are required and sealed
if named by the descriptor. Motion assets may be in its `artefacts/` directory.
Supply the GTFS ZIP used to build the descriptor. The sealer checks the ZIP,
asset hashes and service date. Use `--backfill FROM TO` for an inclusive range
with the same applicable release. `--offline` verifies an existing inventory
without fetching anything or changing its cutoff. Incomplete days can be
resumed; a completed seal's input inventory and cutoff are immutable. Keep the
raw objects, receipt and processing evidence, manifest and release assets
together. Legacy header-only
recordings cannot supply a replay clock. The staged timer runs at 04:30 Zagreb
time, waits for the previous day's overnight service when necessary, and has
`Persistent=true`. The generator does not install it.

D12 permits incomplete frame evidence for up to 1% of receipts when at least
95% of the full service window still has fresh feed coverage after those frames
are excluded. The 98% trip join threshold still applies to usable evidence.
The manifest lists each affected receipt in `evidenceIssues` and records the
count and share in `incompleteFrames`. Replay excludes those receipts from
learning and scoring and reports the exclusion by day.

```sh
python3 scripts/qualification/seal-corpus.py --requalify 2026-11-28 --output "$corpus"
```

Requalification verifies the complete seal locally and uses its pinned
timetable, trip index and receipt window. It replaces only qualification fields
in `manifest.json` and preserves the exact original as `manifest.v1.json`.
This changes the current manifest hash. If the run is still in calibration,
regenerate the provisional freeze with the usual command and no selected
candidate. A final freeze must keep its pinned manifests.

Before calibration, build the learner warm-up inputs once (decision D8). Each
is one recorded service day inside the release calendar, copied and hashed
under `warmup/<date>/` of the corpus, and is never scored. Preserved
header-only recordings use the R2 upload time from their listing as the clock,
an upper bound on receipt; a complete seal keeps its recorded receipts and
fills only headers no receipt has. Warm-up inputs are immutable.

```sh
node scripts/qualification/warmup-corpus.mjs --date 2026-11-26 --corpus "$corpus" \
  --release "$x4_release" --recordings "$preserved/recordings" \
  --listing "$preserved/recording-index.json" --overrides "$dwell_overrides"
node scripts/qualification/warmup-corpus.mjs --date 2026-11-27 --corpus "$corpus" \
  --release "$x4_release" --sealed
```

```sh
node scripts/qualification/run.mjs --phase smoke --dates 2026-11-27 \
  --corpus "$corpus" --output "$qualification" --release "$x4_release"
node scripts/qualification/run.mjs --phase calibration --dates "$calibration_day" \
  --corpus "$corpus" --output "$qualification" --release "$x4_release"
node scripts/qualification/freeze.mjs --corpus "$corpus" \
  --output "$qualification/freeze.json" --release "$x4_release" --selected-candidate "$selected"
node scripts/qualification/run.mjs --phase holdout --dates "$holdout_days" \
  --corpus "$corpus" --output "$qualification" --release "$x4_release"
```

The X5 candidate `000398-65f88e3b6fe9c0c1` supplies the full release for the
legacy November 27 seal (recorded under `000398-0bc19f0a3fa9beba`). The X4 trip
index has a different hash from that seal; X5 retains all five X4 motion asset
hashes (`000398-175daecb4ff3d04f`). The source ZIP, feed version and network must
match; the release loader then checks all five motion assets against the fallback
descriptor. A newer seal that includes both observation assets supplies its
own verified release, even if its timetable has changed. Reports name the
recorded and replayed IDs and include the replay descriptors and asset hashes.
Use the same fallback when creating or verifying a freeze.

Run calibration one qualified date at a time, in order. Every phase first
replays the protocol warm-up days (smoke: those before its date), then earlier
qualified calibration dates, all for learner state only and never scored. A
freeze without `--selected-candidate` is provisional and cannot open holdout.
Every freeze records the warm-up dates, the hashes of the warm-up inputs that
exist, the learned-state lifecycle and the protocol decisions (D1, D7, D8, D12,
C-2); a final freeze needs every warm-up input. After seven qualified
calibration days, select the candidate and freeze the committed evaluator
before the first complete holdout seal. The defaults-only comparator cannot be
selected. Give the scorer all seven qualified holdout dates, separated by
commas. A completed disqualified day shifts subsequent dates; a missing or
partial day remains pending. Both phases need weekday and weekend service.
Holdout checks the fallback pin, evaluator and candidate hashes, the cohort,
calibration seals, warm-up inputs and phase before it opens raw frames. It can advance the online learner from prior calibration/holdout
observations, while the models and gate stay fixed.

Every planner goes through production `runTick`, matcher, and position
projection. The restored planner and the four corrected planners each have
their own tick, cruise, dwell and crossing state, and one lifecycle (review
C-2): all start empty at the first warm-up receipt and carry their learned
tables across every replayed day, as production does after the baseline
activation. The restored planner carries its legacy cruise, dwell and node
tables and its recent dwell window; the corrected planners carry the same
legacy tables plus their episode cells. No comparator is reset per day; every
planner starts each replayed day with cold tracks. The four corrected planners
use the D2R extractor, learning epoch, stop default and D6 crossing rule.
Historical lookups exclude the current Zagreb civil day; recent lookups use
only lessons already received. Service days overlap, so the next day starts
from an as-of snapshot taken at its first usable receipt and applies each later
lesson of the previous day only when its receipt time has passed. A changed
crossing catalogue resets carried episode cells; a changed rail graph also
drops the edge-keyed cruise table, as TwinDO does. Rule comparators use the
same raw reports. The defaults-only comparator is the corrected planner with
owner and timetable defaults and no learning at all; it is reported beside the
fixed baselines, is never a baseline and can never be selected.

D3 supplies position eligibility, movement, horizons, target and maturity
clocks, along-route projection, plan sampling, and nearest GPS selection.
The replay substitutes receipt for live publication and uses every accepted
fresh unique frame, instead of the Worker's one frame per 10-second bucket.
It retains exact wire GPS for position evidence where the Worker uses rounded
coordinates. Frames for a neighboring service date, missing or future report
times, and truth beyond the scoring day's sealed frame span are excluded.
Live aging-only ticks and the live warm state are not reconstructed. The
reports give physical distance first, with signed arc error and paired
position gates separately.

ETA uses the published stop/sequence/ETA and operator delay, with the
production arrival clock (scheduled passage plus delay for operator; modeled
ETA for the exact next occurrence). The restored matcher supplies D2R truth
for all versions. Intermediate stops use the observed arrival bound, and
outbound terminals the departure bound. Unknown pickup, ambiguous duplicate
occurrences, missing endpoints and bounds wider than 30 s are ungradable.
The score is the largest absolute error within the bound.

ETA age histograms count every emitted shadow forecast, grouped by scope,
source, model, geometry and horizon. Source age is the feed header age for
both sources; vehicle age is the vehicle report age. The live share applies
the actual source/vehicle 30 s and issuance 20 s rule at issuance, when issue
age is zero. It is an upper bound on the share that can pass the age rule
after real publication and client polling delays. The report supplies
separate errors for the earliest shadow and earliest live-fresh issuance per
occurrence and cohort; only live-fresh pairs count toward ETA qualification.
The ten frozen selections count toward launch; historical waiting is a
separate requirement.

Every report prints, for 10, 30 and 60 s, each comparator's eligible
moving-tram forecasts, issued and graded shares, MAE, p95 and ahead share, its
strongest fixed baseline, and the paired gate deltas against it (MAE gain, p95
ratio, ahead-share delta, coverage) with the gates they fail. At 30 s these
are the gate's exact numbers and verdict; at 10 and 60 s they are
informational, with p95 to 0.1 m. A per-day launch cohort table gives, for
each frozen selection, the restored matcher's platform visits, qualified
passages, ETA truth within the 30 s bracket and what removes the rest.

Smoke writes under `calibration/` with `phase: smoke` and cannot promote
anything. Positions stream to gzip NDJSON and ETA pairs to NDJSON. JSON also
reports timing, peak Node RSS, coverage and age histograms; Markdown summarizes
the results. For an on-host load test pass `--benchmark-blocks 1` to the smoke
command. The benchmark runs the verified pre-calibration excerpt at shifted
clocks across seven service dates, with all comparators and output enabled.
Reports go under `benchmark/` and are synthetic load evidence only. More
blocks increase the number of replayed frames; they do not add any measured
service or accuracy evidence.
