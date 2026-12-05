---
name: "Kaj ima?"
description: "Useful city information on a phone and a desk, at a glance."
---

# Kaj ima? Design system

Approved direction: 17 September 2026, extended on 18, 19 and 20 September
2026, revised by the companion round of 22 September 2026
(`docs/history/companion-2026-09-22.md`) and cut to the phone and the desk by
the rework of 5 December 2026 (`docs/rework-2026-12.md`), which removed the
public screen. Product intent is in `PRODUCT.md`. The authoritative values are
`app/src/ui/tokens.css`, not a second palette invented by a component or this
document.

## Character and physical context

A person on a street or at a stop uses the phone to answer a practical
question and move on; at a desk the same person explores a little longer.
Light is the primary design scene. Solar mode follows the sun to a separately
tuned dark palette at night; users can select either theme.

Use low-chroma mineral surfaces, dark readable ink, confident Zagreb blue and
purposeful semantic colours. This is a product, not an ornamental brand
exercise. References are public-transport wayfinding and departure-board
legibility, without imitating a municipal document portal.

Do not restore paper/ultramarine surfaces, decorative glass, the old panorama,
meander, mandatory fixed map zoom, giant map overlays or equal-card dashboards.

## Tokens, type and components

| Role | Light | Dark |
| --- | --- | --- |
| Canvas | `#f1f4f7` | `#111922` |
| Primary surface | `#fbfcfe` | `#192430` |
| Secondary surface | `#eaf0f6` | `#23313f` |
| Primary text | `#142334` | `#eef3fa` |
| Secondary text | `#47586d` | `#b8c5d5` |
| Brand/action | `#0751bf` | `#84b5ff` |
| Text on action | `#f7faff` | `#102236` |
| Transit secondary | `#34465c` | `#b8c9dc` |
| Warning | `#89521a` | `#efbc76` |
| Danger | `#b72d39` | `#ff9aa5` |
| Success | `#176b56` | `#79d5b4` |
| Events | `#7040a2` | `#c9aff0` |
| Bike-share | `#178f7f` | `#178f7f` |

Components consume `--tone-*` semantic roles. The token file contains both
sRGB fallbacks and equivalent OKLCH values. `node scripts/sync-token-colors.mjs`
regenerates the OKLCH equivalents; `--check` verifies no drift. Rendered
contrast tests include tinted fills, not just isolated primitive pairs.

Manrope 400/500/700 is self-hosted. Use 400 for prose, 500 for labels and
700 for hierarchy. The system stack replaces it in lightweight mode.
Body is 16px, controls 14px, secondary information 13px and credits 12px.
No display font in controls. Use tabular numerals for times and values.

Use the four-point spacing scale. Related objects sit closer than separate
sections; shared baselines and consistent edges establish grouping. Cards
are for distinct actionable content, not wrappers around every paragraph.
Radii: 4px badges, 6px small controls, 10px controls, 14px panels, 18px
larger objects. Pill shapes distinguish buses and compact state marks,
not every label on the page.

Touch targets remain at least 44px, with 48px primary actions. A small
visual glyph does not justify a small hit area. Static badges and credits
are not buttons. Inline map attribution is readable text, with a separate
44px disclosure control where compact attribution is used.

All controls need keyboard focus, pressed/selected, disabled and loading
states. Motion reports a state change, not a polling cycle; use 140/180/220ms ease-out transitions and
honour reduced motion. Do not animate layout width for countdown bars.

## Screen compositions

### Phone and desktop

The app at `/` answers before it explains. The phone's destinations are the
three tabs Sada · Karta · Još; the current destination keeps a readable label
at text zoom. The desktop is the phone, wider: the Sada feed and the Karta map
stand side by side, and there is no six-domain bar; weather and civic content
arrive as rows of the feed, as search results or through Još. Do not
reintroduce the permanent competing neighbourhood-map sidebar or a Kvart
workspace.

The header carries the wordmark, which leads back to Sada, and the weather
chip, the one way into Vrijeme from the header; the desk adds Još. An app
update waiting to be applied is one small icon in the header (icon-only, a
44 px hit area, no border, no new row), never a reload in the middle of use.
At 200% text the header still fits the phone's width.

Sada reads, in this order: the place as the title; one sentence with its
coloured kicker (Promet, Kultura, Vrijeme, Bicikli, Noćas or Radovi); on the
phone a 112px still map band around the place that opens Karta; three
departures at the automatically chosen stop; then the "U blizini" list, the
time-ordered rows continuing after those departures under the circle measured
for the place ("U blizini · 2 km · ~15 min"); below the fold the sources,
crediting ZET. The sentence comes from approved templates over the facts on
screen, picked deterministically. There is no generic heading sentence, no
date line, no instruction, no count and no time filter. The place follows one
order: a saved stop, else the chosen address or area, else Trg bana J.
Jelačića; a street becomes the nearest tram stop within 400 m, else the
nearest bus stop within 300 m, else the address alone. The departures come
from the place's stop, else from the nearest platform within 800 m, so an
address near a stop still has departures; with no platform that near, Sada
shows no departures block at all.

Whenever Sada has a stop to board, a departure row exists. A blue countdown
with its dot is a vehicle ZET tracks (a screen reader announces the dot as
"uživo"), a grey clock time is the timetable, and no row carries a visible
word for its kind. While a board is on its way one row-sized placeholder holds
the place; only a source that cannot answer says so, in one line. Sada reads
the same departure cache and arrival logic as the stop detail.

Karta is the timeline's map. It opens on a frame of the stops around the
place, with every vehicle drawn at once as a full-number pill and the curated
marks (every BAJS station counted, venues with a programme tonight named,
closures); there is no group taxonomy, no chip row and no map menu, and there
are no geographic clusters. One small control in the sheet head switches
between the map and the schematic network ("Shema" / "Karta") and is
remembered on the device. The optional my-location button finds the device's
position only when pressed. A selected place stays drawn whatever the search.
A stop chosen on the phone opens the sheet with its departures in view,
without fitting the map to it. A browser without WebGL2 gets no map, stated as
unavailable, while the sheet, its lists and the search keep working.

Karta has one map, one search field over routes, stops, places and streets,
a peek/detail/open sheet on a phone and a board column on the desk. The peek
names the place and its circle; the open sheet lists the same "U blizini"
rows. Categories (toilets, water, markets and the like) appear only as
search results and, once searched, as pins. A stop's detail leads with three
departures in Sada's row, then "Vozni red" with the rest of the list, then
the one note that says the blue times are ZET's estimate.

Search focus opens the full available sheet immediately. Its geometry uses
the visual viewport, visible navigation and keyboard occlusion. Short
landscape is list-first. The peek state keeps search visible; focus must not
wait for an animation to clear the navigation bar. Routes, stops, places and
streets share one keyboard result system and one scoped count. Detail/back
preserves the query and the list position. Map symbols use explicit handheld
and desktop profiles; visual size is independent of hit tolerance and device
pixel ratio. Venue programmes open the in-app event detail before their
original source. Street stories have map-label and search paths. Heritage
selections draw the protection outline, never an assumed entrance. Every
search result has a map-free list path.

Događanja is not a destination: timed events live in "U blizini", venues with
a programme tonight on the map, and the week's agenda is one row in Još,
"Događanja ovaj tjedan" with its count line. That page keeps a dated agenda,
the day choices and a compact category selection; a multi-day item says until
when ("do 25. 9.") rather than "cijeli dan". Ongoing exhibitions and undated
notices are separate. Još separates Spremljeno (saved lines, stops and
places), the destinations (the week's agenda, then Kultura, Zrak i nebo and
Uprava i pravo as full pages), preferences and the pages (`/o-aplikaciji/`,
sources, privacy, accessibility). "In-app highlights" describes local
emphasis, never push delivery. Weather uses actual observations and daily
ranges; DHMZ warnings and EMSC earthquakes stand with it. Civic content
remains attributable metadata and original documents, never invented legal
summaries.

### Offline and updates

With a service-worker cache the app opens offline on the last live data,
marked as stale, and on the timetable chunks it has; visited map tiles stay.
It never shows an empty map as if no trams ran. No push and no background
sync.

### Public pages

`/o-aplikaciji/`, `/izvori/`, `/privatnost/`, `/pristupacnost/`,
`/statistika/` and `/snimka/` are prose-family pages in Croatian: a skip link,
the accent wordmark in the banner, one h1, and the shared seven-link page nav
in the footer (Aplikacija, O aplikaciji, Statistika, Izvori, Otvoreni podaci,
Privatnost, Pristupačnost), the current page marked. `/open/` renders the
same nav from `PAGE_LINKS`. `/prijava/` keeps the look of the submitted
document; the decision on the application stands in a band between its status
line and the document.

## Data, access and acceptance

Missing is not zero. A request time is not an observation or event time.
An unavailable warning source is not an all-clear. Vehicle positions are
estimates; a route's median delay is a reading of the line, not a forecast for
one rider's vehicle. A vehicle silent in ZET's feed for more than 30 s is held
at its next stop and fades; after 180 s it leaves the map. A tram is drawn only
on its own line's rails; off them it is drawn at its reported positions. On the
schematic, a tram on a terminus loop is drawn at the circle of the loop's first
stop, or of its other end where ZET's artwork does not print the first
(Mandlova); where its line's artwork prints neither end (the Mandlova to
Ravnice loop of a line that does not serve Ravnice, a depot loop from
Ljubljanica to Selska, a turn at another line's terminus), the schematic does
not draw the tram, which stays on the geographic map.
BAJS counts require a recent observation; air is a
preliminary station observation. A ZET countdown exists only where a tracked
vehicle carries that trip, built from the scheduled departure and ZET's own
reported delay for that vehicle; every other departure keeps its scheduled
clock time. In the "U blizini" list colour and form carry the difference,
never a caption on the row: a blue countdown for a tracked vehicle, a grey
clock time for the timetable, and no row anywhere says "procjena". On the
phone a tracked row's marker is announced as "uživo", and the one sentence on
where the estimate comes from stands once, in a stop's detail. No tracked
vehicle, no countdown; HŽ boards stay scheduled times only. The Sada sentence
is a derived reading of the app's own facts and is never republished as a
source. Text from a register or feed that no one here edits (names, titles,
addresses, descriptions) is checked before the app shows it, and a value that
fails is left out with its row or sentence, never repaired or shortened.
Inventory capacity is never live availability. No push delivery or
unverified open-now claims are implied.

Verify both themes, Croatian/English, reduced motion, 200% text, keyboard
navigation, small phones (360, 390 and 430 px) and the desk (1440 px), with
`?DEV` on and off and with live or replayed data. Check content usefulness in
addition to geometry. Keep the submitted application artifacts unchanged.
