# Kaj ima?

**Less screen. More city.**

Zagreb publishes the movements of its trams, the streets being repaired, the weather, cultural events and the decisions shaping the city. Kaj ima? brings those separate sources into one place: a public window onto Zagreb that you can take with you on your phone.

Find your tram. Discover an exhibition. Check what is happening around you. Then get back to the city.

[Try the prototype](https://zagreb.aningfilm.hr) · [Run locally](#run-locally) · [Under the hood](#under-the-hood) · [Project proposal](docs/prijava/prijedlog-projekta.md)

![The public city screen at Trg bana J. Jelačića: the place and one written sentence in the header, a map framed around the place with every tram and bike station, the Nearby list (U blizini) with the next departure, tonight's last trams and tomorrow's first tram, the scanning card and the safety footer.](docs/readme/wall-en-light-1280.webp)

*Actual application, English interface, September 23, 2026. Source data is real; pairing credentials are masked. This is an example capture, not current information.*

## A reason to look up

City information should help people inhabit their city, not keep them inside an app.

A screen in a café, library or neighbourhood office can be useful to anyone walking past, including someone without a phone. Scanning its rotating code gives you **ten minutes** of the city on your own device. You can give someone nearby **five minutes** through a code on your phone, once, without shortening your own session. They cannot pass it on again.

No account, installation, advertising or personal tracking. No push notifications calling you back. Access starts with a screen or another person. The code is an invitation, not proof of physical location.

When time runs out, updates stop—and the content clears, leaving the invitation to scan again. Keeping what you found, without fuss, is planned as a later layer. Safety information at [`/hitno`](https://zagreb.aningfilm.hr/hitno) stays open without a code, time limit or JavaScript.

## One city, three experiences

- **On the wall:** the screen's place and one written sentence in the header, a map framed around the place with every tram and bike station, and DHMZ's radar around Zagreb in its corner while rain is near, and **U blizini**, one list: a single line with the next departures, then what happens nearby, such as a closure ending, an event, a place open now or the last trams tonight. On the sentence's beat the list now and then shows what did not fit. The scanning invitation has its own card; safety and the on-duty pharmacy stay in the footer.
- **In your hand:** the place as the title, one sentence, the next three departures and the same **U blizini** rows, under three tabs: **Sada · Karta · Još**. Karta is the map of that list, with vehicles at once and one search field; the week's events are one row in Još. Saved stops and places stay on your device.
- **At your desk:** the phone, wider: Sada with the departures as one line and the Karta map side by side, with room to explore the map and its details.

These share data and a visual language, not an identical layout stretched to three sizes.

**Access is not control.** Scanning never interrupts the public overview or someone else's presentation. Showing a selected item on the wall is a separate action through **Screen**. Taking over another person's presentation requires confirmation; delivery is acknowledged by the screen after rendering. A five-minute shared session cannot control the wall.

## What is in the city window?

Seventeen feed modules, a reference catalogue and live city services bring together:

| Explore | What you can find | Sources |
|---|---|---|
| Transport | Moving trams and buses, routes, stops, departures, closures, rail timetables; rail departures on the first screen when a station is near, ZET's own notices and cancellations, the fleet against the timetable | ZET, City, HŽPP |
| Places | BAJS bikes, drinking water, toilets, markets, Wi-Fi, sports grounds, cycling, opening hours | BAJS / nextbike, City, OpenStreetMap contributors |
| Conditions | Weather, forecasts, rain in the next two hours and on DHMZ's radar near Zagreb, tomorrow's range, the biometeorological forecast, heat and cold waves in season, warnings, air quality, Sava bulletin, sunrise/sunset | DHMZ, national air-quality service |
| Culture | Events, exhibitions, venues, street histories, protected heritage, the City's culture calendar, library programmes, children's programmes, the libraries' multi-day programmes | Kulturpunkt, Guru za kulturu, Ethnographic Museum, Zagreb City Libraries, City, Ministry of Culture |
| Civic life | Assembly meetings, works, gazette acts and originals, consultations | City, eSavjetovanja |
| Daily life | Road state, planned power, water and gas cuts, as unofficial relays | HAK, HEP ODS, VIO, Gradska plinara Zagreb |
| Safety | Warnings, earthquakes, assembly points, emergency contacts, pharmacies | DHMZ, EMSC, city and maintained references |

These are different kinds of knowledge. ZET countdowns are **derived estimates** for tracked vehicles, using timetable and delay information with next-stop refinement from the motion model. Other departures retain clock times; HŽ Passenger Transport boards are schedule-only. A mapped garage does not imply available spaces. Heritage boundaries are not entrances. An undated notice is not a calendar event. Yellow sources, the ones without an open licence, carry “neslužbeni prikaz” (unofficial). Opening hours are OpenStreetMap's, not a confirmation that a place is open. A service state never names a cause.

<details>
<summary>See the desktop and the phone</summary>

![Desktop session at Trg bana J. Jelačića: Sada with the sentence, three departures and the Nearby rows beside the Karta map with trams, bike stations, the search field and the same list.](docs/readme/desktop-en-light-1280.webp)

<img src="docs/readme/phone-en-light-390.webp" width="260" alt="Phone Sada at Trg bana J. Jelačića: the place as title, one sentence about tram 11, a map band, three departures with blue countdowns and a grey clock time, the Nearby rows, and the Now, Map and More tabs.">

*September 23, 2026 captures from real local sessions. Interface controls are in English; original place names and event titles retain their source language.*

</details>

## Try it

1. Open the [city screen](https://zagreb.aningfilm.hr/kiosk/) on a computer or display. Type an address or a stop into its one field, **Adresa ili stajalište** (Address or stop), or leave it empty for Trg bana Jelačića, and press **Pokreni** (Start). Place, frame, view, theme and rhythm change later in **Postavke** (Settings): a press held about 0.8 s anywhere on the screen outside its touch targets (a stop ring, a list row, the pharmacy in the footer), or Enter or Space while the screen has focus.
2. Keep it open. Scan the current QR code with your phone, or type the displayed code at [code entry](https://zagreb.aningfilm.hr/s/). The same Wi-Fi network works.
3. Explore privately. Use **Screen** only when you want to show something publicly.
4. Press **Share the city** in the header to give a second person their own five-minute session.

One device is enough: keep the screen in one tab and redeem its code in another. Opening a screen does not grant a personal session. This is the real data and pairing system, not a separate demo.

Or watch a replay: [`/snimka/`](https://zagreb.aningfilm.hr/snimka/), "Tri dana bez tramvaja" (three days without trams), plays back the strike of 28 September to the following Friday noon (2 October 2026) minute by minute on one clock: the network line by line, the vehicles on the map beside the normal day's fleet, the bikes at the stations filling and emptying, and the sentences the public screen wrote. It is a recording replayed with the product's own engine, never a simulation. Its closing card, "I danas", reads the public teaser once and says so ("uživo, nije snimka"); everything else comes from a dataset derived from the recorded days. Raw ZET frames are not published, and the sources and licences are in [`docs/izvori.md`](docs/izvori.md).

## Under the hood

### Movement reconstructed, not dots connected

The server-side transit engine combines each vehicle's sparse, delayed observations with the timetable, a directed rail graph and the stops its trip actually serves. It learns travel and dwell times and publishes motion plans; the browser draws along those plans instead of independently guessing where every tram went.

Trams share track and ordering constraints; buses follow their own route geometry. The bias is conservative: prefer lagging behind to racing ahead and correcting backwards. Recorded ZET frames make real days replayable; hindsight metrics compare plans with later evidence. A tram keeps to its own trip's path and returns to it once it is moving within 60 m of it again; a tram off its route's rails is drawn at its reported positions, never on another line's track. A tram that falls silent holds at its next stop after 30 seconds, fades, and is gone after 180. The grader (`npm run replay:grade`) replays recorded days and counts path changes within a trip, foreign-path adoptions, direction flips and client jumps per 100 tram vehicle-hours; on the two recorded September days, path changes fell from 165.6 and 136.5 to 1.39 and 1.80, with a diverted tram's hops between its own line's rails (Sunday's diversion of line 11) counted apart; what remains is trip timing and short workings, not a wrong track. Guards keep the picture honest: a position stamped more than 30 seconds after its own feed's header is refused, a vehicle inside a depot or standing with a trip for at least 30 minutes (tram) or 46 minutes (bus) is held back, and the number of vehicles on the move counts fresh positions only.

### Knowing what normal looks like

From ZET's static timetable, with the calendar resolved, the build produces an expectation for every five minutes of every service day: how many vehicle runs are in service and how many trips each line has active. The server compares it with the vehicles it actually sees, with hysteresis and holds so that a gap in the feed is not read as an empty city. It publishes the resulting state (normal, reduced, silent or unknown) beside the source's freshness, with both numbers, the ratio and how long it has held. The screens change their voice by state and never by cause: in a reduced state only confirmed lines keep a timetable sentence, in a silent state no ZET departure is announced, and nothing says why, because the product does not know. Train departures remain available from the separate rail timetable.

### Data that keeps its meaning

Each source carries attribution, availability and timestamps. Observation, publication, event and retrieval times are distinct. A failed source can retain its last good data within a bounded age; another source's successful refresh must not make those old records look fresh.

Missing is not zero. An unavailable warning feed is not an all-clear. A closure whose end the City moves forward every night is shown as “u tijeku” (ongoing) and never becomes the header sentence. ZET's own no-service alerts are read: a trip they name leaves the boards unless a vehicle is driving it, while its marker for a cancelled trip alone removes nothing, because ZET drives most of those trips. ZET's traffic notices appear, one at a time, as a “ZET javlja” row in ZET's own words.

The city catalogue publishes versioned chunks before its manifest and ships a bundled starting copy. The one written sentence on the wall and the phone comes from approved templates filled with facts already on screen; optional Workers AI may only choose among those checked offers, and without it the template is shown. It writes no free text, generates no vehicle movement and fills no missing observations.

### Shared infrastructure, private exploration

A TypeScript client built with Vite talks to one Cloudflare Worker. Six SQLite-backed Durable Object classes handle the state that must outlive a request:

```text
Screen · phone · desktop
           │
Worker + static application
├─ Pairing and presentation
│  BeaconDO · RoomDO · IndexDO
├─ Transit model: TwinDO
├─ City ingestion: CatalogueDO
├─ Counters: MetricsDO
├─ Feeds: Cache API + KV
└─ R2
   Maps, catalogue, recordings
```

Signed data tokens avoid waking session objects for ordinary feed polling. Search text and private coordinates are not broadcast to the wall; saved choices stay in the browser. Temporary-screen evaluation metrics are separated from venue-pilot usage.

The counters are public at [`/statistika/`](https://zagreb.aningfilm.hr/statistika/) (data at `/api/statistika`): every number about people is a sum of the cells the City's dataset would carry (rounded to 5, no cell under 10, the folded part shown as such), while source fetches and the tram model's own measurements, which involve no one, are exact. The page explains how counting works and what the City gets from it.

### Designed to remain accessible

The application includes Croatian and English interfaces, keyboard access, visible focus, reduced motion and light/dark themes. MapLibre renders a regional Protomaps/PMTiles basemap, with tiles, glyphs and sprites served from the application's own origin.

`?lagano=1` selects a lightweight experience without map libraries, downloaded fonts or canvas animation. Safety is server-rendered and printable. Automated checks do not replace physical-display, distance-scanning and Safari/VoiceOver checks, which remain necessary before a venue pilot.

## Run locally

Use **Node.js 22 or newer** and npm, from the repository root:

```sh
npm ci
cp .dev.vars.example .dev.vars
```

Set local-only `SESSION_SECRET` and `E2E_ADMIN_BYPASS` values in `.dev.vars`, replacing the example placeholders; the bypass must be at least 32 characters. Keep `APP_ENV=test`. Never copy these development values into production.

```sh
npm run dev -- --local --port 8787
```

Wrangler runs the configured application build before serving on `http://localhost:8787`. `--local` keeps bindings local, including disabling the remote AI binding; live upstream data still requires internet access. Rebuild with `npm run build` after frontend changes if needed.

Reference and transit artifacts are already checked in. The regional basemap archive is separate: follow the [map asset instructions](app/public/maps/README.md), then load the resulting file into local R2:

```sh
npx wrangler r2 object put vidikovac-maps/zagreb-v1.pmtiles \
  --file ./zagreb-v1.pmtiles --local
```

Without the archive, map tiles are unavailable; the lightweight and alternative list views remain useful.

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
npm run build:street-points    # worker/data/street-points.json, from the street index
node scripts/osm-hours.mjs --fetch   # app/public/data/osm-hours.json from the Geofabrik extract (about 200 MB, ODbL)
npm run check:artefacts        # Fails when ZET's feed is newer than the committed files or the last-tram files are near expiry
```

Keep the network, trip index, schematic and expectation on the same GTFS feed version; tests guard compatibility, and `npm run check:artefacts` names the difference (`--offline` skips its one HEAD request to ZET). City catalogue generation reuses cached downloads; `npm run build:city -- --fresh` fetches them again. The ordinary application build does not refresh upstream datasets.

Manual dwell settings live in [`stop-dwell-overrides.json`](app/public/data/stop-dwell-overrides.json), read directly by the engine without a data-generation step. See [verification and maintenance notes](docs/kaj-verification.md) for their format and network exceptions.

</details>

## Verification and deployment

```sh
npm run typecheck
npm run typecheck:tests        # Tests, e2e/ and scripts/ type-checked as four programs
npm run build
npm test                       # Unit tests and local Worker integration tests
npx playwright install chromium
npm run e2e                    # Browser flows, including real pairing and expiry
npm run e2e:a11y               # Accessibility checks
npm run a11y:lighthouse        # Requires a running local server
npm run review:visual          # Screenshot matrix of every surface, with overflow and axe checks
npm run check:izvori           # Source coverage and external-link checks
npm run accept                 # Acceptance tier: red until the package it measures lands
npm run accept:e2e             # Acceptance tier in the browser: wall and phone scenes
E2E_PORT=8797 npm run accept:e2e -- e2e/accept/wall.spec.ts   # A second run from another checkout: app 8797, short session 8798 (default 8787/8788)
npm run replay:grade -- test/fixtures/frames/2026-09-21-1715-1744 --out <prefix> --targets stage1
node scripts/replay-twin.mjs <frames-dir> --fleet-series --standing   # Vehicle count, future pins and vehicles standing past their limit, frame by frame
node scripts/replay-twin.mjs <frames-dir> --service-log --assert-normal   # The service state over a day; exit 1 on a reduced or silent minute
node scripts/thin-spot.mjs <data-calendar dir> --from YYYY-MM-DD --hours 72   # The KPI: local, timely, new and actionable facts per place and hour
npm run frames:sample -- <recordings>/2026/09/21 --from 151500 --to 154459 --out <dir>
E2E_KIOSK_URL=<screen setup URL> npm run observe:production -- --minutes 10
```

Run build and browser work sequentially: browser tests manage local servers sharing the built app. Coverage includes single-use codes, presentation acknowledgement and takeover, expiry that clears the session, source recovery and lightweight mode. See the [verification record](docs/kaj-verification.md).

The acceptance tier, the tram-path grader (`replay:grade`, exit code 1 while a row misses its target) and the frame sampler (`frames:sample`, never into `recordings/`; `--readme-only <fixture-dir>` regenerates only the fixture's README) are described with their thresholds and measured values in [docs/kaj-verification.md](docs/kaj-verification.md), section "Prihvaćanje, companion 2026-09". The production observer only reads: it needs an existing screen's setup URL in the environment and never creates a screen, presents or opens settings. Since October 2026 its `departures` row expects the fitted count of departures (three, or two beside a first, last or notice row) and it has one more row, `silent-departures`, which stays at zero while the twin reports the fleet silent. `replay-twin.mjs` and `thin-spot.mjs` are described with their thresholds and measured values in the section "Prihvaćanje, nadogradnja 2026-10" of the same document.

Deployment uses **`git push` to `main` → Cloudflare Workers Builds**, not `wrangler deploy`. A production `SESSION_SECRET` is required. Unset `APP_ENV` means production; `E2E_ADMIN_BYPASS` works only with `APP_ENV=test`. The retired `NETWORK_CHECK` cannot enable test mode. Operator routes `/api/admin/*` and `/stats` (the raw counters and the tram model's live tables) require Cloudflare Access; unauthorised requests receive 404. The public report `/statistika/` needs no access. Workers.dev and preview URLs are disabled.

The repository, Worker and existing storage names retain the original technical name **`vidikovac`**. The product is **Kaj ima?**

## Where this could go

The public prototype opened on September 14, 2026; the funding application has been submitted to the City of Zagreb. A venue pilot and continued development depend on City funding and partnership.

The broader proposal would reuse screens venues already own, bring local publishers' announcements into public view, and eventually support face-to-face civic connections. These are future ambitions, not shipped publisher tools or a social network. The starting point is already here: public data made useful in public space.

## Explore the project

`app/` holds the interfaces, `worker/` the services, and `shared/` their common city and motion logic. `test/` and `e2e/` hold checks; `scripts/` contains builders, replay and review tools. `video/` holds the Remotion title and end cards of the demo video, cut to its [shot list](docs/video/shot-list.md).

- [Product](PRODUCT.md) and [design](DESIGN.md): governing decisions.
- [Rework, December 2026](docs/rework-2026-12.md): after the City declined the application on 4 December 2026, the app becomes a free, open web app run personally on Cloudflare's free plan, without public screens or sessions; its [execution plan](docs/rework-2026-12-plan/README.md) is in progress.
- [Statistics recovery](docs/statistics-recovery-2026-11.md): the implementation waves, measurement contracts and qualification gates; [recovery operations](docs/recovery-operations.md): private state snapshots and isolated restore verification.
- [Transit episodes](docs/transit-episodes.md): bounded passage evidence, independent history, planner candidates and integration requirements.
- [P4 integration](docs/x4-integration.md): production observation wiring, validation and release boundaries.
- [W3 integration](docs/w3-integration.md): profile-3 recovery, epoch isolation, retention and snapshot capacity, and coordinator handoff.
- [Public transit statistics API](docs/statistika-v2-api.md): catalogue, historical filters, evidence limits and the legacy API.
- [Architecture](docs/arhitektura.md), [public screens](docs/kiosk.md), and [sources and licences](docs/izvori.md): technical and operational detail.
- [Companion brief](docs/companion-2026-09-22.md): the research, interviews and plan of the September 22 round.
- [Upgrade brief, October 2026](docs/upgrade-2026-10.md): the round that added an expectation of the city, the operator's own voice and more local facts.
- [Reveal brief, October 2026](docs/reveal-2026-10.md): the round that brings the city to the screen: one departures line, a reveal scheduler on the wall's beat, and more local facts.
- [Snimka brief, October 2026](docs/snimka-2026-10.md): the public replay of the ZET strike of 28 to 30 September 2026 at `/snimka/`, built from the recordings with the product's own engine.
- [When the city stops matching the model](docs/unexpected-city-2026-09-27.md): development note of 27 September on the layer the architecture lacks: an expectation of the city, a measure of surprise, and a voice that changes when sources are healthy but the world is not.
- [Development history](docs/history/README.md): executed plans and dated implementation records, from the [city-data upgrade](docs/history/upgrade-city-2026-09-18.md) and the [readable-city refinement](docs/history/readable-city-2026-09-20.md) to the execution files of the companion and October rounds.
- [Submitted proposal](docs/prijava/prijedlog-projekta.md): the public-service vision and funded deliverables. It is a submission record, not a current UI specification; its hosted page, [/prijava/](https://zagreb.aningfilm.hr/prijava/), can show dated [development notes since submission](docs/prijava/razvojne-biljeske.md) as an optional layer.

Several supporting documents are in Croatian. Dated implementation records describe their own revisions. The [September 17 redesign](docs/history/redesign-2026-09-17.md) establishes the replacement of the historical [previous design system](newdesignsystem.md); earlier material under `docs/superpowers/` is history, not current visual guidance.

## Licence and authorship

Built by **Matija Radeljak / Aning Film d.o.o., Zagreb**.

Code: **AGPL-3.0-or-later**; see [LICENSE](LICENSE). The same code is also offered to the City of Zagreb under EUPL-1.2.

Selected derivatives are available through [`/open/`](https://zagreb.aningfilm.hr/open/), which also lists one archive dataset, `snimka-2026-09`: the derived series of the strike replay (per minute, per line, per bike station; CSV, JSON and GeoJSON) at stable addresses under `/api/snimka/v2/exports/latest/`. Eligible datasets use Croatia's Open Licence; EMSC retains its own terms. The city catalogue and session-tier feeds are not new `/open` exports. Upstream data is not blanket-relicensed. Basemap data credits OpenStreetMap contributors; see the [source register](docs/izvori.md) and [map attribution](app/public/maps/README.md).

ZET attribution: “Public dataset by ZET provided under Open license, dataset source http://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669”.

Copyright (C) 2026 Aning Film d.o.o. / Matija Radeljak.
