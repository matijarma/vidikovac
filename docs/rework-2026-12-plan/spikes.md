# Spikes on the new Free account (W0; S9 in W6)

Spec: [../rework-2026-12.md](../rework-2026-12.md). Constraints: [README.md](README.md).

**Where they run:**
- A private throwaway repository, deployed to the Worker `kajima-spike` on the new Free account with workers.dev on, by the build connection the owner sets up (checklist A in [W0.md](W0.md)).
- Nothing from the spikes enters the public repository except conclusions, recorded in `RUN.md` and, where they change a number, in `shared/free-plan-budget.ts`.

**Rules:**
- Spikes never poll live ZET. S1 and S4 replay frames from `/data/projects/kajima/recovery-private/corpus/<date>/`, read-only, uploaded to the spike bucket.
- Measure with Cloudflare GraphQL (`cpuTime`, `activeTime`, `rowsWritten`, `rowsRead`, R2 operations) using `CF_NEW_API_TOKEN`, not with in-code timers alone.
- Each spike writes `/data/projects/kajima/rework-private/spikes/S<n>.md`: setup, numbers, verdict (go or no-go), and the fallback applied if no-go.

| # | What | Go when | Fallback on no-go |
|---|---|---|---|
| S0 | Smoke test: a SQLite DO, R2 put/get, the rate-limit binding, a cron trigger, a Workers Builds deploy, the GraphQL token, Workers Logs volume | all work on Free | adjust the binding set; record what Free lacks |
| S1 | One real Twin tick per 10 s alarm: the current engine with release `000398` assets, one replayed frame per alarm, 6 h including a 05:30 to 06:30 peak | no CPU-limit errors; p99 CPU per tick ≤ 5 s; active time per tick ≤ 3 s | 15 s cadence; forecast grading on alternate ticks; recompute the budget |
| S2 | Duration billing: (a) a DO with a 10 s alarm and a 1 s await inside; (b) a DO receiving one RPC every 10 s, for 6 h each | billed GB-s within ±25% of summed handler wall time | merge FeedDO and CityDO; longer TTLs; Twin at 15 s; recompute the budget |
| S3 | Row accounting (`setAlarm`, inserts, deletes, upserts) against GraphQL `rowsWritten`, and behaviour when the daily write limit is exhausted (in a spike account day) | model within ±10%; errors documented; the watchdog cron re-arms the alarm after 00:00 UTC | re-budget; an earlier engagement cap |
| S4 | The batched recorder: 2-minute `.kjr.gz` objects for 6 h, then `scripts/unpack-recordings.mjs` and `seal-corpus.py --offline` on the unpacked mirror | batch ≤ 4 MB; R2 put p95 ≤ 1.5 s; unpacked files byte-identical to the corpus; the seal check passes | 1-minute batches; a binary-diff record format |
| S5 (local) | The new history pipeline over the sealed day `2026-12-03` (L6 code or its prototype) | ≤ 10,000 rows written a day; ≤ 15 MB a day; largest row ≤ 1.5 MB; a 90-day, all-routes report in ≤ 10 s CPU | finer partitions (hour, route, kind); visits as hourly R2 objects; the default report precomputed nightly |
| S6 | Every feed module (except hak and prekidi) fetched and parsed inside a DO from the real upstreams; 60 R2 puts in one invocation | no subrequest or memory errors; each module ≤ 5 s CPU; snapshot sizes recorded (kultura-zg in particular) | chunk R2 puts at ≤ 40 per call; stream-parse `dhmz-hourly` |
| S7 | The thin router under 2,000 mixed requests including `/maps` tile range reads | Worker CPU p99 ≤ 8 ms; no 1102 errors | move the offending route into a DO |
| S8 | Static-asset behaviour: `_redirects` keeps the `#fragment` (Chromium, plus WebKit and Firefox where installed); `!` header removal works for `/statistika/*`; no analytics script injected; `/sw.js` served `no-cache` | all hold | keep those paths Worker-first and set the headers in the Worker |
| S9 (W6) | The release builder phases under `node --max-old-space-size=110`, then in an alarm chain on the spike account | each phase ≤ 20 s CPU and ≤ 100 MB heap | keep the VM runner; record why |

**Order:** S5 first (local, no account needed), then S0, S2, S3 (they gate L5 and L6), then S1, S4, S6, S7, S8.
