# How ZET's timetable stays current

Everything runs on Cloudflare. No machine of ours takes part, and nobody has to do anything for a new timetable to go live.

```
CatalogueDO, every 10 min ──► deploy hook ──► Workers Builds ──► R2 + deploy ──► CatalogueDO confirms or rejects
 (release-keeper.ts)                          (ci-release.mjs)
```

## 1. The Worker decides when (`worker/city/release-keeper.ts`)

The cron wakes `CatalogueDO`, which compares the live timetable with what ZET publishes and what the vehicles do. It asks for a build when:

| Reason | When |
|---|---|
| `new-archive` | ZET has a file no build has looked at |
| `timetable-starts` | the start date of a file that was too early has come |
| `archive-again` | a file that could not be used is due another try |
| `trips-unmatched` | over half of the live trips have been unknown for 15 minutes |
| `departures-short` | departures reach less than 7 days ahead (about once a week) |
| `not-deployed` | a build ended well but its release is not live |
| `release-rejected` | the live release was rejected |
| `files-missing` | a departure file of the live release is not in R2 |

A cause that stays waits 1, 2, 4 … 24 hours between tries, with at most 8 builds a day. The hook's address is the Worker secret `RELEASE_DEPLOY_HOOK`; whoever has it can start a build, so it is never logged.

After a deploy, the same object watches the new release. Two looks in a row with at least 90 % of live trips known and all departure files stored **confirm** it: later builds fall back to its source file. Three looks in a row where most trips became unknown, while they were known before, **reject** it, and a build from the confirmed file follows.

## 2. The build decides what (`scripts/ci-release.mjs`)

This is the build command of Workers Builds, so it also runs on every push. It downloads ZET's file and judges it:

- **same**: already live. The current departure window is reused while 10 or more days of it are left, so an ordinary push uploads nothing new.
- **waiting**: its service has not started. It is left for the day it does.
- **used**: its trips match the live vehicles at least as well as the current timetable's.
- **worse**, **unproven**, **rejected**, **failed**, **unavailable**: not used.

If the newest file is not usable, the build cuts from the last confirmed one, then from the live one. If none works, the build fails, nothing is deployed and the live version stays.

It builds in tolerant mode: a hand-made fix (`scripts/gtfs-shapes-overrides.json`, the crossings, the tram diagram) that no longer fits the new file is dropped and listed under `relaxed` in the status instead of stopping the timetable. Locally the builder is strict, so a stale fix is still noticed there.

Still fatal: an unreadable file, no trips today, a missing departure file, an asset over 25 MiB, a manifest that does not match its files.

## 3. What is kept in R2 (`kajima-maps`)

| Key | Written by | What |
|---|---|---|
| `transit/builds/last.json` | build | the last build: what it decided, what it released, what it dropped |
| `transit/builds/confirmed.json` | Worker | the last release seen working |
| `transit/builds/rejected.json` | Worker | source files that made things worse |
| `transit/source/<sha256>.zip`, `index.json` | build | the last 5 source files |
| `transit/releases/manifests/<id>.json`, `retained.json` | build | releases and the departure files each uses |
| `city/v1/chunks/<sha256>.json` | build | departure files, uploaded before the release that names them is deployed |

Departure files used only by releases older than 14 days are deleted once a day. The live release, the confirmed one, the latest build's and the two newest are never touched.

## When a person is needed

`worker/city/alerts.ts` writes an email, at most once a day per problem and once when it is over: departures reach less than 4 days ahead, live trips unmatched for 2 hours, no live data for 1 hour of service, a source down for a day. It needs the `EMAIL` binding and the secret `ALERT_EMAIL_TO`. If the whole Worker is down, it cannot write.

To look: `/stats`, "Obnova voznog reda"; the build's log in the Cloudflare dashboard (Workers & Pages, kajima, Builds); `transit/builds/last.json`.

To start a build by hand: push to `main`, or press *Retry build* in the dashboard.

To rehearse without publishing anything:

```sh
node scripts/ci-release.mjs --store <empty directory>    # R2 is that directory; rewrites the generated files in app/ and worker/
git checkout -- app worker                               # puts the committed ones back
```

The generated timetable files in git are test data. Every build on Cloudflare replaces them.

## The readiness contract

`GET /api/admin/transit/health` (behind Cloudflare Access, `worker/routes/transit-health.ts`) says whether every object runs the same version and serves the same release. `ready` is true when the deployment has settled, all versions are equal and every capability is ok. A check that could not see what it checks is `unknown`, which is not a fault. `test/fixtures/transit-readiness-contract.json` pins it in twelve scenarios.
