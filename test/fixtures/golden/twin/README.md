# Twin golden outputs

**Test fixture only.** What the twin (`worker/do/twin-do.ts`) produced from three recorded frame samples before its storage was rewritten for the free plan (rework lane L5, December 2026). The rewrite changes how the twin stores things, never what it computes; `test/twin/golden.workers.test.ts` replays the same frames through the rewritten twin and requires the same outputs. The history lane builds its own goldens from the deliveries here.

Never edit these files by hand. They are written by:

```
node scripts/golden-twin.mjs           # capture and write
node scripts/golden-twin.mjs --check   # capture and compare
```

The script runs `test/twin/golden-capture.workers.test.ts` over the shared replay in `test/twin/golden-harness.ts`. The world of the replay is fixed by fixtures alone, never by `app/public/data`:

| Input | Where |
|---|---|
| frames | `test/fixtures/frames/2026-09-21-1715-1744` (162 frames, trams), `test/fixtures/frames/2026-09-28-0530-0630-peak` (332 frames, all modes, a strike deviation day) and `test/fixtures/frames/2026-12-03-0640-0704-all` (137 frames, all modes, the morning peak of a normal weekday, crossing an hour) |
| trip index and network | feed 000395, `test/fixtures/frames/2026-09-21-1715-1744/artefacts/`, for the two September samples; feed 000398, `test/fixtures/frames/2026-12-03-0640-0704-all/artefacts/` (gzipped), for the December one |
| expectation | `test/fixtures/frames/zet-expect-000395.json`; for December, feed 000398's in the sample's `artefacts/` |
| crossings | `crossings-000395.json` here: `node scripts/build-crossings.mjs --network test/fixtures/frames/2026-09-21-1715-1744/artefacts/zet-network.json --previous none --out test/fixtures/golden/twin/crossings-000395.json` (42 crossings, graph `7ad4834435980e22`); for December, the release's own `zet-crossings.json` in the sample's `artefacts/` (graph `58bec3e1a395efce`) |
| route list | `zet-routes.json` here: a copy of `app/src/data/zet-routes.json` at commit `bcb19553` |
| observation timetable | derived in the harness from each feed's trip index and expectation calendar (scheduled times of every tram trip of the services running on the sample days); synthetic, deterministic |
| dwell overrides | none |
| clock | one alarm every 10 s from 2 s after the first frame's header; the fake upstream answers each fetch with the newest frame published at least 2 s earlier, or 304 |
| identity | deployment `golden-deployment`, processing salts of 64 `a` (root) and 64 `b` (deployment) |

## Files

Per sample, gzip of one JSON document with a trailing newline:

- `<sample>.twin.json.gz`: `{fixture, ticks, hindsight, events, forecastDaily, learned}`.
  - `ticks`: one `{atMs, outcome, digest}` per alarm; `digest` is the SHA-256 of the published payload's JSON with `sources.zet.collector` removed (the collector's own health block reports how recordings are stored, which is what the rewrite changes).
  - `hindsight`: sums of `twin_hindsight`, `twin_hindsight_sign`, `twin_order` and `twin_plan` by `event|dim1|dim2`; `events`: every other counter the twin wrote.
  - `forecastDaily`: the `forecast_daily` rows at the end, ordered by mode, day, horizon and provenance.
  - `learned`: the learned aggregates the planner reads at the end (`edges`, `stops`, `nodes`, `nodePasses`), keys sorted.
- `<sample>.deliveries.json.gz`: `{fixture, complete, tail}`, each a list of `HistoryDelivery` (`worker/twin/history-delivery.ts`, version 2): what every tick of a 15-minute window produced, merged by `worker/twin/delivery.ts`. `complete` holds the windows a later tick closed (the deliveries the twin sends during the replay); `tail` holds the window still open at the last tick. `sequence` is the window index, `floor(fromMs / 900000)`; `source` is `deliverySource(rootSalt)` (`worker/twin/delivery.ts`), which outlives deployments.

## Licence

The frames and artefacts are ZET's, under the Croatian Open Licence (Otvorena dozvola); see `test/fixtures/frames/README.md` for the attribution.

## Captures

The September goldens were captured at commit 4ce34939 (lane L5 task 1). The December one was captured on the same pre-rewrite code (4ce34939, which is 8b3ae5d6 plus this harness) in a scratch worktree on 5 December 2026, with the harness taught a world per feed (`FIXTURE_FEED` in `test/twin/golden-harness.ts`); that capture rewrote the two September files byte for byte.

