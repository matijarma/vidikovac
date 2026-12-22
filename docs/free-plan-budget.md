# The free-plan budget

Kaj ima? runs on Cloudflare Workers Free. This page says how much of each Free limit the app may use with nobody watching, how that is measured before and after a deployment, and what to do when live use climbs. The numbers live in [`shared/free-plan-budget.ts`](../shared/free-plan-budget.ts); the design behind them is in the [rework definition](rework-2026-12.md), sections "Constraints" and "Architecture".

## The limits

Per day unless noted, for the whole account:

| Limit | Free |
|---|---:|
| Worker requests | 100,000 |
| Worker CPU per request or cron | 10 ms |
| Durable Object requests (alarms count) | 100,000 |
| Durable Object duration | 13,000 GB-s |
| SQLite rows read | 5,000,000 |
| SQLite rows written (each `setAlarm` and each delete counts) | 100,000 |
| Durable Object storage | 5 GB |
| R2 class A operations | 1,000,000 a month |
| R2 class B operations | 10,000,000 a month |
| R2 storage | 10 GB |
| KV writes | 1,000 |

Passing a limit makes further operations of that kind fail until 00:00 UTC. R2 is counted per month, so a day is compared with a thirtieth of it.

## Nothing here may cost money

Everything except R2 stops at its Free limit instead of billing. R2 has a paid subscription at 0 USD, which bills what goes over the free 10 GB, 1 million class A and 10 million class B operations a month. What keeps it at zero:
- **Reads (class B).** The buckets have no public address (no custom domain, `r2.dev` off, checked 22 December 2026), so only the Worker reads them. The Worker's own 100,000 free requests a day are about 3 million a month, with one or two reads each.
- **Writes (class A).** The app's own clocks write about 50,000 a month. Visitors add at most one copy of an answer per route, place and half an hour (`worker/last-copy.ts`), a few hundred a day.
- **Stored bytes.** 1.7 GB on 22 December 2026, growing by about 17 MB a day with the raw daily archives, which are kept a year. Once a day `CatalogueDO` adds up both buckets (`worker/city/storage-guard.ts`). Above 8 GB it writes an email, a few months before the free 10 GB are reached. It can also delete the oldest raw daily archives, never the newest three months; that is off (`MAY_DELETE`) until the owner agrees.

When the day's database allowance is spent, Cloudflare turns away requests to every SQLite object, at first only their statements and soon the requests themselves, whatever the object would do. The app keeps what it can: the router answers from the last good copies in R2 and works out departures without an object (`worker/last-copy.ts`), `TwinDO` polls on from its R2 checkpoint while it is let run, and an email says so (`worker/storage-limit.ts`). No page may read the database per visitor. The old `/stats` did, 105,000 rows per opening, and on 22 December 2026 up to sixty openings spent the whole account's day.

## The ceilings

`DAILY_CEILING` gives each Durable Object class its daily share with nobody watching. `CityDO` works only when someone asks, so its baseline is 0.

| Class | DO requests | Rows written | Rows read | GB-s | R2 class A | R2 class B |
|---|---:|---:|---:|---:|---:|---:|
| `TwinDO` | 9,000 | 9,500 | 2,000 | 2,500 | 1,500 | 10 |
| `HistoryDO` (all months) | 350 | 13,000 | 30,000 | 60 | 5 | 5 |
| `MetricsDO` | 80 | 2,500 | 3,000 | 5 | 0 | 0 |
| `CatalogueDO` | 250 | 600 | 3,000 | 150 | 200 | 1,500 |
| `FeedDO` (alerts on) | 60 | 800 | 1,500 | 200 | 60 | 60 |

Where the big ones come from:
- **Twin, rows written:** one `setAlarm` per 10-second tick is 8,640 rows a day; the hourly flush of counters, learned partitions and forecast rollups adds the rest.
- **Twin, R2 class A:** a recording batch and a checkpoint every 2 minutes is 1,440 puts.
- **History, requests:** 96 deliveries, about 100 alarms, and the cron's hourly poke of the last 4 months (96).
- **History, rows:** finalising waits, the nightly rollup, export and default report, and the prune at the retention edges.

`HEADROOM` is 0.6: the ceilings summed over every class must stay under 60% of each Free limit, which leaves 40% for viewers. One viewer-hour costs about 450 Worker requests and, only when that viewer is alone in their Cloudflare location, about 420 Durable Object requests.

## How it is measured

**Before a deployment, per class (`npm test`).** The budget tests in `test/budget/` replay recorded data through each real Durable Object in the workers test pool, on a fake clock. They count rows with SQLite's own cursor counters (`rowsWritten`, `rowsRead`), add 1 row for each `setAlarm`, and count R2 operations on a counting bucket. Each class must stay within its ceiling; `test/shared/free-plan-budget.test.ts` checks that the summed ceilings leave `HEADROOM`.

**Before a deployment, all classes on a real day (`scripts/budget-day.mjs`).**

```sh
node scripts/budget-day.mjs --corpus /data/projects/kajima/rework-private/corpus/2026-12-03 --hours 06-12
node scripts/budget-day.mjs --corpus /data/projects/kajima/rework-private/corpus/2026-12-03
```

It copies the sealed day (its manifest, release and accepted frames) to `rework-private/budget/<day>/` and runs `test/budget/day.workers.test.ts` with the copy bound in. The twin reads the frames every 10 seconds; its deliveries go to the real `HistoryDO`; every producer's counters go to the real `MetricsDO`; the ten-minute cron pokes the twin, the catalogue and the last four history months; and every alarm fires when the clock reaches it. It prints a table per class against `DAILY_CEILING` and a table for the account against the Free limits, and exits 1 when a class is over its ceiling or the account is over `HEADROOM`.
- `--hours 06-12` replays those Zagreb hours of the service date and compares them with the ceilings pro rata.
- Without `--hours`, it replays 04:00 to 04:00 Zagreb, then the next morning until 11:00 with only the history months' own alarms, so that the day's rollup, export and default report are counted once. Their 15-minute alarms of those morning hours are counted twice, so the history figure errs high.
- With `--hours`, the catalogue is compared with its whole day: it imports each reference source once a day, one per alarm, in one burst from the hour its object first ran.
- GB-s is shown as a local proxy (wall time in workerd at 128 MB). It is not the platform's figure and is not gated: the platform bills the time an object is active, waits on ZET included.

**Before a deployment, the twin's memory (`scripts/twin-memory-workerd.mjs`, `scripts/twin-memory.mjs`).** A Durable Object's isolate has 128 MB; past it the platform resets the object (`exceededMemoryErrors`), and spike S1 saw that 4 to 6 times an hour with the twin before the rework. Neither the workers test pool nor `budget-day.mjs` enforces the limit, so the twin's memory is measured on its own:

```sh
node scripts/twin-memory-workerd.mjs --corpus /data/projects/kajima/rework-private/corpus/2026-12-03 --out twin-memory.tsv --breakdown
node scripts/twin-memory.mjs --corpus /data/projects/kajima/rework-private/corpus/2026-12-03 --out twin-memory-node.tsv
```

Both replay the sealed day through the real `TwinDO` on a fake clock, one alarm every 10 seconds from 04:00 to 04:00 Zagreb, with its release fetched and verified through `ASSETS` as deployed, and every 15 simulated minutes write the heap after a full collection, the heap with one checkpoint's peak held, the checkpoint's size, the waiting history deliveries and the sizes of the maps the twin holds. `twin-memory-workerd.mjs` runs the twin in workerd (Miniflare) and reads the isolate's heap through the V8 inspector: that is the figure that counts, because workerd compresses V8 pointers and node's official builds do not, so node counts the twin's objects about twice over. `twin-memory.mjs` runs it in node, for the CPU per tick and the options the workerd run lacks: `--evict-at HH:MM` (a reset and a restore from the checkpoint), `--verify-checkpoint`, and survival under `node --max-old-space-size`. `--history-down` makes every history delivery fail, so the waiting deliveries reach their cap; `--breakdown` ends the run by freeing the twin's parts one at a time and printing what each held. The 3 December 2026 figures and the verdict are in the private `budget/2026-12-03/twin-memory.md`.

**Live (`scripts/free-plan-usage.mjs`).**

```sh
/data/projects/kajima/rework-private/tools/with-new-account bash -c \
  'node scripts/free-plan-usage.mjs --env "$CF_NEW_ENV_FILE" --since <YYYY-MM-DD> [--until <YYYY-MM-DD>]'
```

It reads the account's GraphQL analytics (`workersInvocationsAdaptive`, `durableObjectsPeriodicGroups`, `durableObjectsInvocationsAdaptiveGroups`, `r2OperationsAdaptiveGroups`, `r2StorageAdaptiveGroups`). The new account has no long-lived API token, and the private `new-account.env` holds ids only. `tools/with-new-account` refreshes the `cfa` login and passes its OAuth access token (about 1 h) with the account id in a temp file, `$CF_NEW_ENV_FILE`. `--account` defaults to that file's `CF_NEW_ACCOUNT_ID`, and the token is never printed. It prints each class's daily use as a share of the Free limit and of its ceiling, the account totals, and flags every limit above 60% and above 80%. It also prints each class's memory resets (`exceededMemoryErrors` of `durableObjectsPeriodicGroups`) and an account row, `DO memory resets`, whose only budget is none: any reset turns it red and names the class. It exits 1 when any account total is over `HEADROOM` or any object was reset. The twin also says how close it is: its hourly `twin_state_size` log line carries the last checkpoint's size gzipped and raw, and a checkpoint past 8 MB gzipped (about three times the measured day's largest) is counted as `twin_measurement` `checkpoint` `oversize`. With `--fixture <file>` it summarises a recorded response instead and makes no request; `test/fixtures/free-plan-usage/` holds one in the shape of the old production account's 1 to 4 December 2026, and `test/scripts/free-plan-usage.test.ts` checks that the meter reproduces those days within 1%.

## When live use climbs: the valves

Read the meter daily while the new deployment runs beside the old one, and for the 72 hours after cutover. For each limit:
- **Under 60%:** nothing to do.
- **Above 60%:** apply the next valve that has not been applied yet, then read the meter again the next day.
- **Above 80%:** act the same day: apply the next valve, and the one after it if one day's growth would cross 100%.

The valves, in order:
1. **Slower vehicle polling while the map is hidden.** The phone asks for vehicles less often when the map is not on screen. It cuts Worker and Durable Object requests per viewer-hour.
2. **Vehicles served from an R2 object.** The twin writes the vehicle snapshot to R2 and viewers read it there, not from the Durable Object. It takes viewer reads off Durable Object requests and duration, at the cost of R2 class A puts by the twin.
3. **Departures computed on the phone.** The phone computes departures from the static timetable instead of asking `CityDO`.
4. **Longer cache times.** Longer edge cache times on public answers mean fewer Worker and Durable Object requests per viewer.

The valves are about viewers. One valve is about the twin itself:

**The twin's poll interval, `ZET_POLL_INTERVAL_MS`: the fallback of spike S2 (duration) and S1 (CPU per tick).** It sets how often the twin polls ZET and wakes: 10000 (the default) to 30000 in steps of 5000. Any other value runs at 10000, and the twin logs `twin_poll_interval_rejected` once. Every alarm, fetch, ageing and published `validUntil` follows it. The grid becomes `epoch % interval === ZET_POLL_PHASE_MS % interval`, with one `setAlarm` per tick, and a `Retry-After` from ZET still wins. The collector's health reads stale past three intervals, and the router's edge TTL follows `validUntil` (at most 60 s), so neither needs its own change. Set it as a Worker variable in the dashboard; `keep_vars` keeps it across Git builds, so no code change is needed. Its daily effect at 15000, from the measured day below:
- twin DO requests and alarms: 8,640 → 5,760;
- twin rows written: about 9,100 → about 6,200;
- duration: the twin wakes a third less often, so its active time should fall by about a third. Confirm that on the live meter.

While the old collector still polls on its own 10 s grid, pair 15000 or 25000 with `ZET_POLL_PHASE_MS=2500`. With the default phase 5000, every other slot at those intervals lands on the old collector's second. At 20000 and 30000 the default phase is fine. Vehicles then move on frames up to 15 s apart; the engine's thresholds (silence after 30 s, forecast issues on 10 s slots) are unchanged and still hold at 15 s.

If the baseline itself climbs (the meter on a quiet night, or `budget-day.mjs` on a recorded day), the fault is in the code: find the class that moved and fix its writes.

## Measured

The sealed day 2026-12-03 (feed 000398), replayed on 6 December 2026 with `scripts/budget-day.mjs`, whole day:

| Class | DO requests | Rows written | Rows read | R2 class A | R2 class B |
|---|---:|---:|---:|---:|---:|
| `TwinDO` | 8,784 | 9,127 | 351 | 1,438 | 1 |
| `HistoryDO` | 313 | 714 | 4,854 | 3 | 1 |
| `MetricsDO` | 29 | 1,007 | 324 | 0 | 0 |
| `CatalogueDO` | 42 | 53 | 35 | 17 | 34 |
| **Account** | **9,168 (9.2%)** | **10,901 (11%)** | **5,564 (0.1%)** | **1,458 (4.4%)** | **36 (0.0%)** |

- The twin's requests are its 8,640 alarms and the cron's 144 pokes; its rows written are 8,641 `setAlarm` and 486 SQL rows.
- Measured before the timetable keeper: it adds 120 cron pokes of `CatalogueDO` a day (144 instead of 24), each one health request to the twin and three or four R2 reads, and with alerts on, 24 requests to `FeedDO`.
- Hours 06 to 12 Zagreb alone use the same shares.
- GB-s cannot be measured locally: the replay's wall-time proxy is 185 GB-s a day, while the old production twin, polling ZET every 10 seconds, was active about 51,700 seconds a day (6,600 GB-s). Read GB-s from the live meter.
