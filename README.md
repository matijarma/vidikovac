# Kaj ima?

Kaj ima? is a free, open web app for Zagreb. It brings the city's open data into one place: tram and bus departures, every vehicle live on the map, the weather and conditions in the city, and what is happening in it.

It is offered by Matija Radeljak personally, at [kajima.924732.xyz](https://kajima.924732.xyz). There is no account, no tracking, no advertising and no push notifications. It opens at once, for anyone, on a phone or a computer, and can be installed to the home screen.

[Open the app](https://kajima.924732.xyz) · [About](https://kajima.924732.xyz/o-aplikaciji/) · [Under the hood](#under-the-hood) · [Run locally](#run-locally) · [History](#history) · [Documents](#documents)

## What it does

- **Sada** (now): useful current city conditions and changes, relevant departures when a chosen location supports them, and a concise selection of upcoming local events and practical information. It works city-wide without a location; no guessed stop, proximity or compulsory place heading.
- **Karta** (map): every tram and bus on the map as it moves, the bike stations, closures and tonight's venues, with one search field over lines, stops, places and streets.
- **Još** (more): saved lines, stops and places; the week's events; weather, warnings and earthquakes; the city's culture, civic life and public consultations; preferences.

On a desktop the app is the phone, wider: Sada and the map side by side. One optional location context is shared across the app: **none**, an explicitly chosen **fixed point or stop**, or **foreground device location**. The compact context control also works without a map. Saving a place, opening details, panning and following vehicles do not change that choice. GPS permission is requested only after an explicit action; an unavailable fix leaves useful city-wide answers, not an invented position. Choices stay on the device, and GPS coordinates are not persisted as a current position.

The app keeps working offline: it shows the last live data it had, marked as stale, and the timetable. An update waits for a tap on a small icon and never reloads the page in the middle of use.

Around the app stand a few public pages, in Croatian:

| Page | What |
|---|---|
| [`/o-aplikaciji/`](https://kajima.924732.xyz/o-aplikaciji/) | About the app: who makes it, how it started, privacy, source code and contact |
| [`/statistika/`](https://kajima.924732.xyz/statistika/) | What trams show about the city, how the app works and is doing, how often it is opened, and what it is made of; everything in open files |
| [`/izvori/`](https://kajima.924732.xyz/izvori/) | Every data source with its licence and attribution |
| [`/open/`](https://kajima.924732.xyz/open/) | The derived datasets the app may republish, with a DCAT catalogue |
| [`/snimka/`](https://kajima.924732.xyz/snimka/) | "Tri dana bez tramvaja": the ZET strike of 28 to 30 September 2026 replayed minute by minute |
| [`/privatnost/`](https://kajima.924732.xyz/privatnost/), [`/pristupacnost/`](https://kajima.924732.xyz/pristupacnost/) | Privacy and accessibility |
| [`/prijava/`](https://kajima.924732.xyz/prijava/) | The funding application as filed, with the City's decision (see [History](#history)) |

## What is in it

Fifteen feed modules, a reference catalogue and live city services bring together:

| Explore | What you can find | Sources |
|---|---|---|
| Transport | Moving trams and buses, routes, stops, departures, closures, rail timetables; rail departures on Sada when a station is near, ZET's own notices and cancellations, the fleet against the timetable | ZET, City, HŽPP |
| Places | BAJS bikes, drinking water, toilets, markets, Wi-Fi, sports grounds, cycling, opening hours | BAJS / nextbike, City, OpenStreetMap contributors |
| Conditions | Weather, forecasts, rain in the next two hours and on DHMZ's radar near Zagreb, tomorrow's range, the biometeorological forecast, heat and cold waves in season, warnings, earthquakes, air quality, Sava bulletin, sunrise and sunset | DHMZ, EMSC, national air-quality service |
| Culture | Events, exhibitions, venues, street histories, protected heritage, the City's culture calendar, library programmes, children's programmes | Kulturpunkt, Guru za kulturu, Ethnographic Museum, Zagreb City Libraries, City, Ministry of Culture |
| Civic life | Assembly meetings, works, gazette acts and originals, consultations | City, eSavjetovanja |

These are different kinds of knowledge. ZET countdowns are **derived estimates** for tracked vehicles, using timetable and delay information with next-stop refinement from the motion model. Other departures keep their clock times; HŽ Passenger Transport boards are schedule-only. A mapped garage does not imply free spaces. Heritage boundaries are not entrances. An undated notice is not a calendar event. Sources without an open licence carry "neslužbeni prikaz" (unofficial). Opening hours are OpenStreetMap's, not a confirmation that a place is open; opening recommendations stop when the source extract is 30 days old, while venue lookup remains useful ([refresh policy](docs/maintenance/osm-hours.md)). A service state never names a cause.

<details>
<summary>See the desktop and the phone</summary>

![Desktop Weather in dark mode: the Zagreb-Maksimir observation with its measurement time, hourly conditions and daily forecast, alongside the shared City-wide context control.](docs/readme/weather-desktop-dark-en.png)

<img src="docs/readme/sada-phone-light-en.png" width="260" alt="Phone Sada without a location: supported city changes, the dated weather observation and local events, with a compact City-wide context control and Now, Map and More destinations; no invented nearby stop or map strip.">

*Captured on 15 December 2026 from the local daily-driver implementation using deterministic September replay data, not live advisories. Controls are in English; original source text remains in its source language. The desktop example shows Weather rather than pretending that an unavailable local basemap was loaded.*

</details>

## Under the hood

### Movement reconstructed, not dots connected

The server-side transit engine combines each vehicle's sparse, delayed observations with the timetable, a directed rail graph and the stops its trip actually serves. It learns travel and dwell times and publishes motion plans; the browser draws along those plans instead of guessing where every tram went.

Trams share track and ordering constraints; buses follow their own route geometry. The bias is conservative: prefer lagging behind to racing ahead and correcting backwards. Recorded ZET frames make real days replayable; hindsight metrics compare plans with later evidence. A tram keeps to its own trip's path and returns to it once it is moving within 60 m of it again; a tram off its route's rails is drawn at its reported positions, never on another line's track. A tram that falls silent holds at its next stop after 30 seconds, fades, and is gone after 180. The grader (`npm run replay:grade`) replays recorded days and counts path changes within a trip, foreign-path adoptions, direction flips and client jumps per 100 tram vehicle-hours. Guards keep the picture honest: a position stamped more than 30 seconds after its own feed's header is refused, a vehicle inside a depot or standing with a trip for at least 30 minutes (tram) or 46 minutes (bus) is held back, and the number of vehicles on the move counts fresh positions only.

### Knowing what normal looks like

From ZET's static timetable, with the calendar resolved, the build produces an expectation for every five minutes of every service day: how many vehicle runs are in service and how many trips each line has active. The server compares it with the vehicles it actually sees, with hysteresis and holds so that a gap in the feed is not read as an empty city. It publishes the resulting state (normal, reduced, silent or unknown) beside the source's freshness. The app changes its voice by state and never by cause: in a reduced state only confirmed lines keep a timetable sentence, in a silent state no ZET departure is announced, and nothing says why, because the app does not know. Train departures stay available from the separate rail timetable.

### Data that keeps its meaning

Each source carries attribution, availability and timestamps. Observation, publication, event and retrieval times are distinct. A failed source can keep its last good data within a bounded age; another source's successful refresh must not make those old records look fresh.

Missing is not zero. An unavailable warning feed is not an all-clear. A closure whose end the City moves forward every night is shown as "u tijeku" (ongoing). ZET's own no-service alerts are read: a trip they name leaves the boards unless a vehicle is driving it. ZET's traffic notices appear, one at a time, as a "ZET javlja" row in ZET's own words.

The one written sentence on Sada comes from approved templates filled with facts already on screen, chosen deterministically. It writes no free text, generates no vehicle movement and fills no missing observations.

### A thin router on the free plan

The app runs on Cloudflare's free Workers plan. HTML pages are static assets; only `/api/*`, `/maps/*`, `/open*` and `/stats*` reach the Worker, which is a thin router: an edge-cache lookup, on a miss a per-IP rate-limit check, then one Durable Object call or one R2 stream that returns finished bytes, and a cache write under a normalised key. It never parses a body.

```text
Phone · desktop (static app, service worker)
                 │
     Worker: edge cache, rate limit, routing
     ├─ TwinDO        ZET every 10 s, the transit engine, vehicles
     ├─ HistoryDO     observations, daily exports, the files of /statistika
     ├─ MetricsDO     hourly counters, page engagement
     ├─ FeedDO        every feed module, last-good copies, /open
     ├─ CatalogueDO   the reference catalogue, the static timetable watch
     ├─ CityDO        manifest, departures, arrivals, readiness
     └─ R2            maps, recordings, checkpoints, exports
```

The free plan is limited by storage writes, not by visitors, so every computation runs inside Durable Objects and state is kept in memory: frames and checkpoints go to R2 every 2 minutes, history every 15 minutes, counters every hour. Each Durable Object class has a daily ceiling in `shared/free-plan-budget.ts`, and the budget tests replay recorded days and fail if a class exceeds it ([free-plan budget](docs/free-plan-budget.md)). The design and its numbers are in the [rework definition](docs/rework-2026-12.md).

### Private by construction

Saved lines, stops and places, the theme and the other preferences stay in the browser and are never sent. Requests carry no identifier from the app. The only counting of people is two optional, identifier-free page events (visible for 10 seconds, then engaged), skipped under Do Not Track or Global Privacy Control. The public report at [`/statistika/`](https://kajima.924732.xyz/statistika/) shows their daily sums by page, next to the app's own measurements, which involve no one. The details are on [`/privatnost/`](https://kajima.924732.xyz/privatnost/).

### Designed to remain accessible

The app has Croatian and English interfaces, keyboard access, visible focus, 44 px targets, reduced motion and light and dark themes. MapLibre renders a regional Protomaps/PMTiles basemap, with tiles, glyphs and sprites served from the app's own origin. `?lagano=1` selects a lightweight experience without map libraries, downloaded fonts or canvas animation.

## Run locally

Use **Node.js 22 or newer** and npm, from the repository root:

```sh
npm ci
cp .dev.vars.example .dev.vars
```

Replace the placeholder `ENGAGEMENT_SECRET` and `E2E_ADMIN_BYPASS` values in `.dev.vars` with local-only ones; the bypass must be at least 32 characters. Keep `APP_ENV=test`. Never copy these development values into production.

```sh
npm run dev -- --local --port 8787
```

Wrangler runs the app build before serving on `http://localhost:8787`. `--local` keeps bindings local; live upstream data still needs internet access. Rebuild with `npm run build` after frontend changes if needed.

Reference and transit artifacts are checked in. The regional basemap archive is separate: follow the [map asset instructions](app/public/maps/README.md), then load the file into local R2:

```sh
npx wrangler r2 object put kajima-maps/zagreb-v1.pmtiles \
  --file ./zagreb-v1.pmtiles --local
```

Without the archive, map tiles are unavailable; the lightweight view and the lists stay useful.

<details>
<summary>Refreshing data artifacts</summary>

These are maintenance steps, not first-run prerequisites. They can change tracked files.

```sh
npm run gtfs:routes
npm run build:network
npm run build:trips
node scripts/gtfs-stops.mjs
npm run build:schema
npm run build:expect           # zet-expect.json: the expected fleet per five minutes, from the same timetable
node scripts/gtfs-lastrun.mjs  # last-tram files
npm run build:city
node scripts/osm-hours.mjs --fetch   # app/public/data/osm-hours.json from the Geofabrik extract (about 200 MB, ODbL)
npm run check:artefacts        # Fails when ZET's feed is newer than the committed files or the last-tram files are near expiry
```

Keep the network, trip index, schematic and expectation on the same GTFS feed version; tests guard compatibility, and `npm run check:artefacts` names the difference (`--offline` skips its one HEAD request to ZET). City catalogue generation reuses cached downloads; `npm run build:city -- --fresh` fetches them again. The ordinary app build does not refresh upstream datasets.

Manual dwell settings live in [`stop-dwell-overrides.json`](app/public/data/stop-dwell-overrides.json), read directly by the engine.

</details>

## Verification and deployment

```sh
npm run typecheck
npm run typecheck:tests        # Tests, e2e/ and scripts/ type-checked as separate programs
npm run build
npm test                       # Unit tests, local Worker integration tests and the free-plan budget replays
npx playwright install chromium
npm run e2e                    # Browser flows
npm run e2e:a11y               # Accessibility checks
npm run a11y:lighthouse        # Requires a running local server
npm run review:visual          # Screenshot matrix of every surface, with overflow and axe checks
npm run check:izvori           # Source coverage and external-link checks
npm run replay:grade -- test/fixtures/frames/2026-09-21-1715-1744 --out <prefix> --targets stage1
node scripts/replay-twin.mjs <frames-dir> --fleet-series --standing   # Vehicle count, future pins and vehicles standing past their limit, frame by frame
node scripts/replay-twin.mjs <frames-dir> --service-log --assert-normal   # The service state over a day; exit 1 on a reduced or silent minute
npm run frames:sample -- <recordings>/2026/09/21 --from 151500 --to 154459 --out <dir>
node scripts/budget-day.mjs --corpus <sealed day> [--hours 06-12]   # A recorded day through every Durable Object against its daily ceiling; exit 1 over budget
node scripts/free-plan-usage.mjs --account <id> --since <YYYY-MM-DD>   # The live account's daily use against the Free limits (docs/free-plan-budget.md)
```

Run build and browser work one at a time: browser tests manage local servers that share the built app. The tram-path grader (`replay:grade`, exit code 1 while a row misses its target) and the frame sampler are described with their thresholds and measured values in the [verification record](docs/history/kaj-verification.md).

Deployment is **`git push` to `main` → Cloudflare Workers Builds → `kajima.924732.xyz`**, never a direct `wrangler deploy`. The build also [renews ZET's timetable](docs/maintenance/transit-maintenance.md), and the Worker starts one by itself when the timetable changes. Unset `APP_ENV` means production; `E2E_ADMIN_BYPASS` works only with `APP_ENV=test`. The operator routes under `/api/admin/*` require Cloudflare Access; unauthorised requests receive 404. The old operator page `/stats` redirects to `/statistika/`. Workers.dev and preview URLs are disabled.

The repository keeps its original technical name **`vidikovac`**. The product is **Kaj ima?**. Dated recovery and rework plans are historical records, not current deployment instructions.

## History

Kaj ima? was built in September 2026 for the City of Zagreb's 2026 call for projects using open data. The application proposed public screens in cafés, libraries and neighbourhood offices: scanning a screen's rotating code gave ten minutes of the city on your own phone, you could give someone nearby five minutes once, and the City would receive a rounded dataset of use. The prototype ran publicly from 14 September 2026 at zagreb.aningfilm.hr, and the application was filed on 16 September.

On 4 December 2026 the City declined it: the project ranked 118th on the final list and received no funding ([the official letter](docs/prijava/odluka-2026-12-04.pdf)). The app stays, because its author uses it every day, and was rebuilt as what it already was for him: a free, open web app without screens, codes or sessions, offered personally and running on Cloudflare's free plan ([the rework](docs/rework-2026-12.md)).

The application stays as filed at [`/prijava/`](https://kajima.924732.xyz/prijava/), with the decision shown above it and dated [development notes since submission](docs/prijava/razvojne-biljeske.md) as an optional layer. Its masters are in [`docs/prijava/`](docs/prijava/prijedlog-projekta.md). Executed plans and dated records of the September to November work are in the [development history](docs/history/README.md).

## Documents

`app/` holds the interfaces, `worker/` the services, and `shared/` their common city and motion logic. `test/` and `e2e/` hold checks; `scripts/` holds builders, replay and review tools. `video/` holds the Remotion title and end cards of the September demo video, cut to its [shot list](docs/video/shot-list.md).

- [Product](PRODUCT.md) and [design](DESIGN.md): the governing decisions. The [September 17 redesign](docs/history/redesign-2026-09-17.md) replaced the historical [previous design system](newdesignsystem.md).
- [Rework, December 2026](docs/rework-2026-12.md): why and how the app became a free web app on Cloudflare's free plan; its [execution plan](docs/rework-2026-12-plan/README.md).
- [Free-plan budget](docs/free-plan-budget.md): each Durable Object class's daily ceiling, how a recorded day and the live account are measured against the Free limits, and the valves to apply when live use climbs.
- [Croatian copy, December 2026](docs/copy-hr-2026-12.md): every new or changed Croatian string of the rework, for the owner's read-through.
- [Architecture](docs/arhitektura.md) and [sources and licences](docs/izvori.md): technical and operational detail.
- [The statistics page](docs/statistika.md): its open files, who makes them and the rules for what it says.
- [Next departures](docs/arrivals-api.md): the contract of the arrivals route.
- [Transit episodes](docs/transit-episodes.md): bounded passage evidence, independent history, planner candidates and integration requirements.
- [Statistics recovery](docs/statistics-recovery-2026-11.md): the implementation waves, measurement contracts and qualification gates of November 2026; [recovery operations](docs/recovery-operations.md): private state snapshots and isolated restore verification.
- [Development history](docs/history/README.md): executed plans and dated records, from the [earliest plans and specification](docs/history/superpowers/) to the [snimka brief](docs/history/snimka-2026-10.md).
- [Submitted proposal](docs/prijava/prijedlog-projekta.md): a submission record, not a current specification.

Several documents are in Croatian. Dated records describe their own day.

## Licence and authorship

Made by **Matija Radeljak, Zagreb**.

Code: **AGPL-3.0-or-later**; see [LICENSE](LICENSE). The same code is also offered to the City of Zagreb under EUPL-1.2.

Selected derivatives are available through [`/open/`](https://kajima.924732.xyz/open/), which also lists one archive dataset, `snimka-2026-09`: the derived series of the strike replay (per minute, per line, per bike station; CSV, JSON and GeoJSON) at stable addresses under `/api/snimka/v2/exports/latest/`. Eligible datasets use Croatia's Open Licence; EMSC keeps its own terms. Upstream data is not blanket-relicensed. Basemap data credits OpenStreetMap contributors; see the [source register](docs/izvori.md) and [map attribution](app/public/maps/README.md).

ZET attribution: "Public dataset by ZET provided under Open license, dataset source http://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669".

Copyright (C) 2026 Matija Radeljak.
