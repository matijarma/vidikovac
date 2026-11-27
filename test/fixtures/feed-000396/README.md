# Feed 000396 fixtures

Two artefacts of ZET's static GTFS feed **000396**, kept exactly as `app/public/data` held them while that feed was the deployed one (28 September to the first transit release of November 2026). The tests that replay a day of September 2026 read them here, so a newer release in `app/public/data` (the transit maintenance runner rewrites that folder from every new archive, `docs/maintenance/transit-maintenance.md`) cannot fail a historical replay merely by being newer.

| File | What it is | Read by |
|---|---|---|
| `zet-expect.json.gz` | `app/public/data/zet-expect.json` of feed 000396 (`scripts/gtfs-expect.mjs`), gzip -9n: 761,168 B raw, sha256 `fa1e1953…41887db1` before compression | `test/motion/expect.test.ts`, `test/twin/service.test.ts`, `test/snimka/expect-merge.test.ts`, `test/scripts/replay-published.test.ts`, `test/accept/service-state.test.ts` |
| `lastrun/112_1.json` | `app/public/data/lastrun/112_1.json` (Branimirova tržnica) as committed on 1 October 2026, 3,450 B | `test/app/kiosk-nearby.test.ts` |

`fixtures.ts` reads them (`readFeed000396`, `expect000396`).

| | |
|---|---|
| source | `zet-gtfs-scheduled-000-000396.zip`, https://www.zet.hr/gtfs-scheduled/latest, Last-Modified Mon 28 Sep 2026 06:34:58 GMT (12,760,995 B, sha256 `ee824045…4c69e27b`), a local copy kept outside the repository |
| feed version | 000396 (`feed_info.txt`), calendar from Monday 28 September 2026 |
| licence | ZET, Otvorena dozvola (Croatian Open Licence, NN 67/17) |

Attribution, verbatim:

> Public dataset by ZET provided under Open license, dataset source http://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669

The expectation rebuilds byte for byte from that archive with today's builder:

```
node scripts/build-transit-release.mjs --zip <zet-gtfs-scheduled-000-000396.zip> --built-at 2026-09-28T06:34:58Z --now 2026-09-28T12:00:00Z
```

(with the two `stopPositions` overrides feed 000396 needed, which feed 000398 retired). The same run reproduces the committed `zet-network.json`, `zet-schema.json`, `stops.json` and `zet-routes.json` byte for byte too; `zet-trips.json` differs only in its `builtAt`.
