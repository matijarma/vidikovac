# Transit qualification

Use a private corpus and output directory outside the repository. Python 3 with
Zagreb timezone data, Node 22+, and the repository's locked npm dependencies
are required. Only the seal reads R2. Replay and freeze work offline.

```sh
python3 scripts/qualification/seal-corpus.py --date 2026-11-27 \
  --output "$corpus" --gtfs "$archive" --release-dir "$release"
python3 scripts/qualification/install-seal-timer.py --unit-dir "$staging" \
  --output "$corpus" --gtfs "$archive" --release-dir "$release"
```

The release directory must contain the descriptor, network, trip index, expected
fleet and dwell overrides. Supply the GTFS ZIP used to build that descriptor;
the sealer checks the archive hash and service date. Use `--backfill FROM TO`
in place of `--date` for an inclusive range with the same applicable release.
Use `--offline` on an existing manifest to verify its inventory without fetching
anything or changing its cutoff. Incomplete days can be resumed online; completed
manifests are immutable. Keep the manifest, release artifacts, raw objects, and
receipt/processing evidence together. Legacy header-only recordings are preserved
but cannot supply an issuance clock. The staged user timer runs at 04:30 Zagreb
time, waits for the previous day's overnight service when necessary, and has
`Persistent=true`. The generator does not install it. After downtime, backfill
any missed days while the R2 recordings are still retained.

```sh
node scripts/qualification/run.mjs --phase smoke --dates 2026-11-27 \
  --corpus "$corpus" --output "$qualification"
node scripts/qualification/run.mjs --phase calibration --dates "$calibration_day" \
  --corpus "$corpus" --output "$qualification"
node scripts/qualification/freeze.mjs --corpus "$corpus" \
  --output "$qualification/freeze.json" --selected-candidate "$selected"
node scripts/qualification/run.mjs --phase holdout --dates "$holdout_days" \
  --corpus "$corpus" --output "$qualification"
```

Run calibration one qualified date at a time. A freeze without `--selected-candidate`
is a provisional record; it cannot open holdout. After seven qualified calibration
days, select the candidate and create the final freeze from the committed evaluator
before the first complete holdout seal. Give the scorer all seven qualified holdout
dates as a comma-separated list. Each completed disqualified day shifts subsequent
dates by one; a missing or partial day remains pending. Holdout verifies source
hashes, the policy and cohort, the calibration seals, and the phase before loading
raw frames. Both phases must include weekday and weekend service.

The JSON reports cover support, missing truth, physical and signed error, paired
gates, and ETA by source, horizon, model version and boarding scope. Markdown
summarizes the run. Detailed positions are gzip NDJSON; arrivals are NDJSON.
Smoke uses the `calibration/` output directory with `phase: smoke` and cannot
promote anything. Inputs are ordered by recorded receipt time. Forecasts are issued
before later raw observations are made available to the grader. ETA uses the worst
endpoint of a bounded platform passage; other selections never count toward the
ten frozen launch selections. Historical waiting is a separate launch requirement.

The restored comparator uses the production `runTick` with cold initial state per
service day, the pinned timetable and causal updates; it does not import a live
learning snapshot. The four corrected candidates deliberately report unavailable
until D2 supplies the learner. That integration must preserve causal prior-day
learning and keep per-candidate state independent. Review and commit the candidate
adapters before writing the final freeze.
