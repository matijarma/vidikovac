# Kaj ima?

## Register

product

## Users

Kaj ima? is a free, open web app for Zagreb, offered by Matija Radeljak personally. Its first user is its author, who opens it every day for four things: departures, the live tram map, the weather and conditions, and what is happening in the city. Everyone else gets the same app: people on a Zagreb street or at a stop with a phone, and people at a desk exploring the city on a larger screen.

It works without an account, installation or personal tracking, and can be installed to the home screen. Only the operator page `/stats` and the operator routes sit behind Cloudflare Access.

## Product Purpose

Make the city's existing open data useful at a glance, through careful design and interaction. The app opens at once at `/`, for anyone, with no code and no time limit. The place it opens on is the saved stop, else the chosen address or area, else Trg bana J. Jelačića. The map's my-location button is optional and stays as it is.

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
- `/statistika/` stays and keeps measuring. `/prijava/` stays as filed, with the decline and the official letter.
- `/hitno` and the Sigurnost layer go; DHMZ warnings and EMSC earthquakes stay with the weather. The road-state relay of HAK and the planned-outage relays of HEP ODS, VIO and Gradska plinara go.
- The engine stays on the server, slimmed to the free plan, with no GitHub Actions.
- Contact through GitHub Issues only. Copyright under Matija Radeljak.

Earlier approvals, from the redesign of 17 September 2026 to the companion round of 22 September and the October passes, governed the public screen and the ten-minute session as well as the phone. Their phone rules that still hold are carried in `DESIGN.md`; the approvals themselves are records in `docs/history/` (`redesign-2026-09-17.md`, `upgrade-city-2026-09-18.md`, `companion-2026-09-22.md`, `upgrade-2026-10.md`, `reveal-2026-10.md`).

The submitted application documents in `docs/prijava` and the article of `app/prijava` stay as filed. Review real rendered interfaces, not only tests.
