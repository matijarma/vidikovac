# Kaj ima?

## Register

product

## Users

Kaj ima? is a free, open web app for Zagreb, offered by Matija Radeljak personally. Its first user is its author, who opens it every day for four things: departures, the live tram map, the weather and conditions, and what is happening in the city. Everyone else gets the same app: people on a Zagreb street or at a stop with a phone, and people at a desk exploring the city on a larger screen.

It works without an account, installation or personal tracking, and can be installed to the home screen. Only the operator routes sit behind Cloudflare Access.

## Product Purpose

Make the city's existing open data useful at a glance, through careful design and interaction. The app opens at once at `/`, for anyone, with no code and no time limit. Sada answers what is useful now across the city; it is not a fixed-place presentation. One optional device-local location context is shared across the app: none, an explicitly chosen fixed point or stop, or foreground device location. New installations start with none and remain useful without proximity claims. Saving a place, opening a detail, searching, panning or following a vehicle does not choose a location. The map's location control uses the same context rather than a separate GPS state.

The app runs for years on Cloudflare's free Workers plan, so its server work is shaped by that plan's limits (`docs/rework-2026-12.md`). Privacy is part of the product, not a setting: no account, no tracking, no advertising, no push notifications. Saved choices stay on the device; the only counting of people is the identifier-free page engagement described on `/privatnost/`.

## Brand Personality

Local, capable, alive. The name **Kaj ima?** stays as chosen, knowingly shared with the City newsletter's name; do not reopen that decision or add disclaimers about it. The app is a personal project and says so plainly; it does not present itself as a City service and pitches nothing.

## Anti-references

The previous Modrotisak treatment, panorama, meander, gallery numbering and captions are rejected. Do not substitute another decorative banner or mandatory graphic motif. Avoid municipal document portals, tables disguised as dashboards, endless equal cards, washed-out surfaces, generic SaaS, ornamental glass, and visual complexity without a useful interaction. No growth mechanics: no streaks, no badges, no notifications that call people back.

## Design Principles

1. Design and UX deliver the capability. Transport, weather, events and civic activity need distinct, useful experiences, not feeds of text disguised as a dashboard.
2. The first viewport belongs to the city, not the clock or brand ornament.
3. Identity is the coordinated system of typography, cartography, colour, composition, language and interaction.
4. Show only what the data supports. Missing data is not zero; fetch time is not observation, publication or event time.
5. Preserve the valuable data, motion and accessibility engineering. Replace presentation and interaction where needed.
6. Private navigation stays private. Search, position and saved choices never leave the device.
7. Useful content is an acceptance criterion. An empty panel cannot pass simply because its content was hidden until nothing overflowed.
8. "Small, subtle" means icon-only, a 44 px hit area, no border and no new row.

## Accessibility & Inclusion

WCAG AA rendered contrast, visible keyboard focus, 44px minimum targets, 48px primary touch actions, 16px body text, 14px controls and 12px metadata. Croatian and English; reduced motion; 200% zoom; keyboard and screen-reader access. Preserve `?lagano=1` without map libraries, fonts or canvas animations. Nothing times out.

## Approval

On 5 December 2026 the owner approved the rework in `docs/rework-2026-12.md`, after the City of Zagreb declined the funding application on 4 December. In the owner's words: "no kiosks or any of that mechanic, just a spa/pwa free to use". Decided then:

- No public screen, code entry, pairing, sessions, sharing or presenting on a screen; no landing page. An about page, `/o-aplikaciji/`, takes its place.
- `/statistika/` stays and keeps measuring. Since 22 December 2026 it is the one public page for everything the app knows, itself included; the private `/stats` is gone (owner's decision). `/prijava/` stays as filed, with the decline and the official letter.
- `/hitno` and the Sigurnost layer go; DHMZ warnings and EMSC earthquakes stay with the weather. The road-state relay of HAK and the planned-outage relays of HEP ODS, VIO and Gradska plinara go.
- The engine stays on the server, slimmed to the free plan, with no GitHub Actions.
- Contact through GitHub Issues only. Copyright under Matija Radeljak.

On 14 December 2026 the owner superseded the saved-stop/default-centre opening premise and standalone map GPS rule: one optional none/fixed/device context, and a Sada composed around useful current answers rather than the view from a permanent place. The daily-driver pass also requires hierarchical Back/Forward (not a click log), platform-limited double-Back from mobile Sada root, and temporary line isolation without unrelated city overlays or preference changes. The older decision records remain intact; this is their explicit supersession for the active app.

Earlier approvals, from the redesign of 17 September 2026 to the companion round of 22 September and the October passes, governed the public screen and the ten-minute session as well as the phone. Their phone rules that still hold are carried in `DESIGN.md`; the approvals themselves are records in `docs/history/` (`redesign-2026-09-17.md`, `upgrade-city-2026-09-18.md`, `companion-2026-09-22.md`, `upgrade-2026-10.md`, `reveal-2026-10.md`).

The submitted application documents in `docs/prijava` and the article of `app/prijava` stay as filed. Review real rendered interfaces, not only tests.
