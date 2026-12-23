# The statistics page

It has its own address, `/statistika/`, and is also the app's third tab (`app/src/layers/statistika.ts`): one code, fetched when the
tab is first opened and kept where the reader left it.

`/statistika/` shows everything the app knows: what trams show about the city, how the app works and how it is doing, how
often it is opened, and what it is made of. It is made of files, so no visitor's request reads a database: one opening of
the old operator page read 105,000 rows, and on 22 December 2026 up to sixty openings spent the whole account's free day.

## The files

All are in R2 `kajima-maps`, open to any page or script, and need no key.

| Address | File | Made | What |
|---|---|---|---|
| `/api/statistika` | `stats/page.json` | every night | the city: lateness, crossings, lines, stops, rhythm, every day (`shared/stats/page-facts.ts`) |
| `/api/statistika/aplikacija` | `stats/app.json` | every night | the app: ZET's answers by day and hour, forecast errors, corrections, sources, stored bytes, page openings (`shared/stats/app-facts.ts`) |
| `/api/statistika/krizanja` | `stats/crossings.json` | every night | every crossing: waits by hour, by the side trams come from and by line (`shared/stats/crossing-facts.ts`) |
| `/api/statistika/model` | `stats/model.json` | every night | speed of every stretch of tram track, learned from passages (`shared/stats/model-facts.ts`) |
| `/api/statistika/sada` | `stats/now.json` | every hour | timetable in use and those before it, every source, the app's own checks (`shared/stats/now-facts.ts`) |
| `/api/statistika/dan/<YYYY-MM-DD>` | `stats/days/<day>.json` | every night | one day: every line, stop, crossing and counter (`shared/stats/day-facts.ts`) |
| `/data/ride.json`, `/data/centre.json` | in the repository | once, by hand | a recorded ride and every tram on the same street on 3 December 2026 (`scripts/build-ride.mjs`) |
| `/data/code.json` | in the build | every build | files, lines and changes by week (`scripts/build-code-facts.mjs`) |

## Who makes them

- `HistoryDO` closes a day after 6 in the morning, exports it, and in its next turn writes the day's file and folds the
  newest 110 of them into the page's files (`worker/stats/publish-day.ts`). A day whose own numbers of the app were not to be
  had gets them on a later night, up to a month back. A night costs about 2,000 rows read.
- `CatalogueDO` writes the current state from its ten-minute look (`worker/stats/publish-now.ts`).
- `scripts/backfill-day-facts.mjs` makes day files from the daily exports with the same code. It uploads nothing.

## Rules

- A finding needs at least seven whole days. A day is whole when live data came in for 95 % of 5 to 23 h and the timetable
  matched what ran. Other days are shown as days with a gap and stay out of every average.
- A measurement between two GPS reports has a lowest and a highest possible value, and the page says both or the safe one.
- About a fifth of the timetabled trams never appear in ZET's data, whole runs at a time. Nothing is said about missed
  departures or gaps between trams.
- Page openings: `page_visible` and `page_engaged` by page, exact from 24 December 2026, when the privacy page began to say
  so. Earlier days, promised as rounded, are one sum to the nearest five.
- Every headline is a function of its numbers (`app/src/statistika/words.ts`, `more-words.ts`). A section whose numbers are
  missing is left out.
