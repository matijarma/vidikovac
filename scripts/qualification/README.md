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
resumed; completed seals are immutable. Keep the raw objects, receipt and
processing evidence, manifest and release assets together. Legacy header-only
recordings cannot supply a replay clock. The staged timer runs at 04:30 Zagreb
time, waits for the previous day's overnight service when necessary, and has
`Persistent=true`. The generator does not install it.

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

The X4 candidate `000398-175daecb4ff3d04f` supplies the full release for the
legacy November 27 seal (recorded under `000398-0bc19f0a3fa9beba`). The X4 trip
index has a different hash. The source ZIP, feed version and network must
match; the release loader then checks all five motion assets against the X4
descriptor. A newer seal that includes both observation assets supplies its
own verified release, even if its timetable has changed. Reports name the
recorded and replayed IDs and include the replay descriptors and asset hashes.
Use the same fallback when creating or verifying a freeze.

Run calibration one qualified date at a time, in order. Earlier qualified
calibration dates are replayed for learner state only. A freeze without
`--selected-candidate` is provisional and cannot open holdout. After seven
qualified calibration days, select the candidate and freeze the committed
evaluator before the first complete holdout seal. Give the scorer all seven
qualified holdout dates, separated by commas. A completed disqualified day
shifts subsequent dates; a missing or partial day remains pending. Both phases
need weekday and weekend service. Holdout checks the fallback pin, evaluator
and candidate hashes, the cohort, calibration seals and phase before it opens
raw frames. It can advance the online learner from prior calibration/holdout
observations, while the models and gate stay fixed.

Every planner goes through production `runTick`, matcher, and position
projection. The restored planner and the four corrected planners each have
their own tick, cruise, dwell and crossing state. Each day starts with cold
tracks and legacy aggregates; no live learning snapshot is imported. The four
corrected planners use the D2R extractor, learning epoch, stop default and
D6 crossing rule. Historical lookups exclude the current Zagreb civil day;
recent lookups use only lessons already received. If service days overlap,
the next one starts from an as-of snapshot and applies the previous day's tail
only when its actual receipt time has passed. Geometry or crossing catalogue
changes reset carried episode cells. Rule comparators use the same raw reports.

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

Smoke writes under `calibration/` with `phase: smoke` and cannot promote
anything. Positions stream to gzip NDJSON and ETA pairs to NDJSON. JSON also
reports timing, peak Node RSS, coverage and age histograms; Markdown summarizes
the results. For an on-host load test pass `--benchmark-blocks 1` to the smoke
command. The benchmark runs the verified pre-calibration excerpt at shifted
clocks across seven service dates, with all comparators and output enabled.
Reports go under `benchmark/` and are synthetic load evidence only. More
blocks increase the number of replayed frames; they do not add any measured
service or accuracy evidence.
