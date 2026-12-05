import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { pairedShell } from '../../app/src/kiosk/paired';
import { kioskStrings } from '../../app/src/common/strings';

// The old suite pinned the rejected composition, including row hiding.
// Keep structural invariants here; rendered geometry and useful content are
// verified by e2e/redesign.spec.ts across the actual display sizes.
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const css = read('app/src/ui/kiosk.css').replace(/\/\*[\s\S]*?\*\//g, '');
const cityCss = read('app/src/ui/kiosk-city.css').replace(/\/\*[\s\S]*?\*\//g, '');
const tokens = read('app/src/ui/tokens.css');
const invitation = read('app/src/kiosk/invitation.ts');
const timeline = read('app/src/common/timeline.ts');
const ruleIn = (sheet: string, selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]+)}`).exec(sheet)?.[1] ?? '';
};
const rule = (selector: string) => ruleIn(css, selector);
const windowRule = (selector: string) => ruleIn(cityCss, selector);
// The one line clamp on the wall (upgrade U1): a ZET notice's title, held to two lines. It is ZET's own headline with
// no shorter form, and timeline.ts reserves the row (NOTICE_TITLE_MAX_LINES); every other rule here stays whole.
const NOTICE_TITLE_RULE = '.kiosk .k-nearby .nearby-row[data-kind="notice"] .nearby-title';
// R0 (vis1 F2): the same clamp at three lines, taken only from room the fitter has left (timeline.ts lines3).
const NOTICE_TITLE_3_RULE = '.kiosk .k-nearby .nearby-row[data-kind="notice"][data-title-lines="3"] .nearby-title';
// The touch panel's last resort (5 Oct 2026, timeline.ts TOUCH_FITS): only when no variant of a detail holds whole is
// its title clamped, to two lines and then one, so the title shows instead of being cut away below the time.
const TOUCH_TITLE_CLAMPS = [
  '.kiosk .k-touch-body[data-fit=clamp] .k-touch-title',
  '.kiosk .k-touch-body[data-fit=tight] .k-touch-title',
];

it('keeps the measured dark compact departures glyph spill inside the row', () => {
  expect(windowRule(":root[data-theme-resolved='dark'] .kiosk[data-size=compact]:not([data-portrait='1']) .k-nearby .nearby-row[data-kind='departures']"))
    .toBe('padding-block-end:calc(var(--k-gap) * .2 + 4px * var(--k-zoom,1))');
});

describe('the start screen (round 2, F16)', () => {
  it('keeps the place field\u2019s suggestion box and its status in the flow, so Pokreni is never covered', () => {
    // The wall's settings row and the handheld already have it so; the start screen's absolute box lay over Pokreni.
    expect(rule('.k-start .k-suggest-box')).toContain('position: static');
    expect(rule('.k-settings .k-suggest-box')).toContain('position: static');
  });
});

describe('public-screen design invariants', () => {
  it('uses the shared semantic palette, including the scanner-safe QR pair', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    for (const role of ['surface-canvas', 'surface-1', 'text-primary', 'text-muted', 'action-brand', 'qr-ink', 'qr-plate']) {
      expect(css).toContain(`var(--tone-${role})`);
    }
  });
  it('draws the window in four compositions: the map beside the aside, stacked on a totem, in one column on a phone', () => {
    for (const selector of ["data-size='wide'", "data-size='compact'", "data-portrait='1'", "data-size='handheld'"]) expect(css).toContain(selector);
    expect(windowRule('.kiosk .k-city-window').replace(/\s/g,'')).toContain('grid-template-columns:minmax(0,1fr)var(--k-side-w)');
    expect(cityCss).toContain(".kiosk[data-portrait='1'] .k-city-window");
    expect(cityCss).toContain(".kiosk[data-size=handheld] .k-city-window");
    // Two regions in the aside: "U blizini" takes the slack above the card.
    expect(windowRule('.kiosk .k-city-window .k-overview')).toContain('grid-template-rows:minmax(0,1fr) auto');
    expect(cityCss).not.toContain('.k-discovery-slot');
    // The three panels the front page draws, and no shell of the ones it dropped.
    for (const dead of ['k-local', 'k-local-facts', 'k-neighborhood', 'k-context-stack', 'k-column', 'k-bottom', 'k-provision', 'k-front'])
      for (const sheet of [css, cityCss]) expect(sheet, dead).not.toMatch(new RegExp(`\\.${dead}(?![\\w-])`));
  });
  // "U blizini" (common/timeline.ts): whole rows and whole words. A row is at
  // least the row budget tall and grows with its words; timeline.ts fits the
  // rows to the box by measuring, so nothing is hidden, clipped or ellipsised.
  // The read tier for title and time, the walk-up tier for the rest, in every
  // wall composition; one fade for a new row, none where motion is unwanted.
  const timelineRules = cityCss.split('\n').filter((line) => /k-nearby|nearby-(row|title|when|sub)/.test(line) && !line.startsWith('.kiosk[data-size=handheld]')).join('\n');
  /** The one cut on the wall (U0 step 7): an event title with no shorter form stops at two lines (timeline.ts EVENT_TITLE_MAX_LINES). */
  const EVENT_CLAMP = ".kiosk .k-nearby .nearby-row[data-kind='event'] .nearby-title";
  it('draws the timeline as whole rows at least 64-92 px tall that are sliced, never hidden', () => {
    const rows = windowRule('.kiosk .k-nearby-rows');
    // The track is min-content, never minmax(<row>, auto) or auto: in a box too short for the words a fixed
    // minimum (the row's min-height counts as one) shares the box out below the content, the words spill into
    // the next row and the box never overflows, so the fit could not see it. The row's own min-height holds
    // the 64-92 px floor.
    expect(rows).toContain('grid-auto-rows:min-content');
    expect(rows).not.toMatch(/grid-auto-rows:minmax/);
    expect(rows).toContain('align-content:start');
    const row = windowRule('.kiosk .k-nearby .nearby-row');
    expect(row).toContain('min-height:calc(var(--k-nearby-row,64px) * var(--k-zoom,1))');
    expect(row).toContain('box-sizing:border-box');
    // The time column is the widest time shown; an engine without subgrid keeps the fixed column declared first.
    expect(row).toMatch(/grid-template-columns:4\.8em [^;]+;grid-template-columns:subgrid/);
    expect(windowRule('.kiosk .k-nearby-host')).toContain('grid-template-rows:minmax(0,1fr)');
    expect(cityCss).toContain(".kiosk[data-portrait='1'] .k-overview{grid-template-columns:minmax(0,1fr);grid-template-rows:calc(560px * var(--k-zoom)) auto}");
    expect(cityCss).toContain('.kiosk[data-size=handheld] .k-nearby-host{order:2}');
    expect(windowRule('.kiosk[data-size=handheld] .k-nearby-rows')).toContain('overflow:visible');
    // The component slices and fits; it never hides a row.
    expect(timeline).not.toMatch(/\.hidden\s*=\s*true/);
    expect(timeline).not.toMatch(/setAttribute\('hidden'/);
    expect(timeline).toContain('reconcile(list, next)');
    // The highlight is gone from both sheets.
    for (const sheet of [css, cityCss]) expect(sheet).not.toMatch(new RegExp(`\\.${['k', 'highlight'].join('-')}(?![\\w-])`));
  });
  it('never cuts a word: no ellipsis, no clipped title, sub or head, no one-line squeeze', () => {
    expect(timelineRules.length).toBeGreaterThan(0);
    // The two title clamps are the only exceptions, and each is exactly that: the event title (U0 step 7) and the
    // ZET notice title (U1).
    expect(windowRule(EVENT_CLAMP)).toBe('display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden');
    expect(windowRule(NOTICE_TITLE_RULE)).toContain('-webkit-line-clamp:2;line-clamp:2;overflow:hidden');
    expect(windowRule(NOTICE_TITLE_3_RULE)).toBe('-webkit-line-clamp:3;line-clamp:3');
    expect(timelineRules).not.toContain('text-overflow');
    const uncut = timelineRules.split('\n').filter((line) => !line.startsWith(`${EVENT_CLAMP}{`) && !line.startsWith(NOTICE_TITLE_RULE) && !line.startsWith(NOTICE_TITLE_3_RULE)).join('\n');
    expect(uncut).not.toContain('line-clamp');
    expect(timelineRules).not.toContain("data-lines");
    for (const selector of ['.kiosk .k-nearby .nearby-title', '.kiosk .k-nearby .nearby-sub', '.kiosk .k-nearby-heading', '.kiosk .k-nearby .nearby-row', '.kiosk .k-nearby-text']) {
      const rule = windowRule(selector);
      expect(rule, selector).not.toBe('');
      expect(rule, selector).not.toContain('nowrap');
      expect(rule, selector).not.toContain('overflow:hidden');
    }
    for (const selector of ['.kiosk .k-nearby .nearby-title', '.kiosk .k-nearby .nearby-sub', '.kiosk .k-nearby-heading']) expect(windowRule(selector), selector).toContain('overflow-wrap:break-word');
    // The time never breaks inside itself ("za 4 min"), and its column is as wide as the widest time, so nothing is cut.
    expect(windowRule('.kiosk .k-nearby-at')).toContain('white-space:nowrap');
    expect(windowRule('.kiosk .k-nearby-rows')).toContain('grid-template-columns:max-content');
  });
  it('sets row title and time on the read tier and the rest of the timeline on the walk-up tier, in every wall composition', () => {
    const nearby = windowRule('.kiosk .k-nearby');
    expect(nearby).toContain('--k-nearby-read-floor:40px');
    expect(nearby).toContain('--k-nearby-walk-floor:28px');
    expect(nearby).toContain('--k-nearby-title-size:max(var(--k-nearby-read-floor),var(--k-main-size))');
    expect(nearby).toContain('--k-nearby-sub-size:max(var(--k-nearby-walk-floor),var(--k-sup-size))');
    expect(windowRule('.kiosk .k-nearby .nearby-title')).toContain('font-size:calc(var(--k-nearby-title-size) * var(--k-nearby-scale,1))');
    expect(windowRule('.kiosk .k-nearby .nearby-when')).toContain('font-size:calc(var(--k-nearby-title-size) * var(--k-nearby-scale,1))');
    expect(windowRule('.kiosk .k-nearby .nearby-sub')).toContain('font-size:calc(var(--k-nearby-sub-size) * var(--k-nearby-scale,1))');
    expect(windowRule('.kiosk .k-nearby-day')).toContain('font-size:calc(var(--k-nearby-sub-size) * var(--k-nearby-scale,1))');
    expect(windowRule('.kiosk .k-nearby-heading')).toContain('font-size:calc(var(--k-nearby-sub-size))');
    // Only a phone leaves the wall floors (test/app/kiosk-timeline.test.ts computes the sizes per composition).
    expect(windowRule('.kiosk[data-size=handheld] .k-nearby')).toContain('--k-nearby-title-size:var(--k-main-size)');
    // The section head and the row titles are two classes, with two rule sets.
    for (const sheet of [css, cityCss]) expect(sheet).not.toMatch(/\.k-nearby-title(?![\w-])/);
    // Blue a tracked departure, grey the timetable, the third ink "uvijek".
    expect(windowRule(".kiosk .k-nearby .nearby-when")).toContain('color:var(--k-ink-2)');
    expect(windowRule(".kiosk .k-nearby .nearby-row[data-live='1'] .nearby-when")).toContain('color:var(--k-action)');
    expect(windowRule(".kiosk .k-nearby .nearby-row[data-always='1'] .nearby-when")).toContain('color:var(--k-ink-3)');
    // The pharmacy row's mark is the green cross.
    expect(windowRule(".kiosk .k-nearby .nearby-row[data-kind='pharmacy'] .k-nearby-mark::after")).toContain('var(--k-green)');
  });
  it('fades a new row in once, and not at all under reduced motion or lagano', () => {
    expect(windowRule(".k-nearby .nearby-row[data-enter='1']")).toContain('animation:k-nearby-in 220ms var(--ease-enter) both');
    expect(cityCss).toContain('@keyframes k-nearby-in{from{opacity:0}}');
    const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    expect(reduced).toContain(".kiosk .k-nearby .nearby-row[data-enter='1'], .kiosk .k-nearby .k-dep-cell[data-enter='1'] { animation: none; }");
    expect(css).toContain(":root[data-lagano='1'] .kiosk .k-nearby .nearby-row[data-enter='1'], :root[data-lagano='1'] .kiosk .k-nearby .k-dep-cell[data-enter='1'] { animation: none; }");
    // R1: a new departure fades in its cell of the line, with the same fade.
    expect(windowRule(".k-nearby .k-dep-cell[data-enter='1']")).toContain('animation:k-nearby-in 220ms var(--ease-enter) both');
    // R2: a page turn's rows slide in under the same 220 ms, clipped to the list while they run; the cut under reduced motion and lagano.
    expect(windowRule(".k-nearby .nearby-row[data-enter='1'][data-slide='1']")).toContain('animation:k-nearby-slide 220ms var(--ease-enter) both');
    expect(windowRule(".k-nearby .k-nearby-rows:has(> .nearby-row[data-slide='1'])")).toContain('clip-path:inset(0)');
    expect(reduced).toContain(".kiosk .k-nearby .nearby-row[data-enter='1'][data-slide='1'] { animation: none; }");
    expect(css).toContain(":root[data-lagano='1'] .kiosk .k-nearby .nearby-row[data-enter='1'][data-slide='1'] { animation: none; }");
  });
  // R1 (docs/reveal-2026-10-plan/R1.md §0.2(e)): the wall's one departures line, three equal cells, drawn per composition.
  it('draws the departures line as three equal cells of whole words: no ellipsis, no clamp, no clipping', () => {
    const lineRules = cityCss.split('\n').filter((line) => line.includes('k-dep-') || line.includes("[data-kind='departures']"));
    expect(lineRules.length).toBeGreaterThanOrEqual(10);
    for (const line of lineRules) {
      expect(timelineRules, line).toContain(line);
      expect(line).not.toContain('text-overflow');
      expect(line).not.toContain('line-clamp');
      expect(line).not.toContain('overflow:hidden');
    }
    expect(windowRule(".kiosk .k-nearby .nearby-row[data-kind='departures']")).toContain('grid-template-columns:repeat(3,minmax(0,1fr))');
    expect(windowRule(".kiosk .k-nearby .nearby-row[data-kind='departures']")).toContain('column-gap:calc(16px * var(--k-zoom,1))');
    const headsign = windowRule('.kiosk .k-nearby .k-dep-headsign');
    expect(headsign).toContain('overflow-wrap:normal');
    expect(headsign).not.toContain('nowrap');
    expect(headsign).toContain('font-size:calc(var(--k-nearby-sub-size))');
    const when = windowRule(".kiosk .k-nearby .nearby-row[data-kind='departures'] .k-dep-cell .nearby-when");
    expect(when).toContain('white-space:nowrap');
    expect(when).toContain('font-size:calc(var(--k-nearby-title-size))');
    expect(when).toContain('color:var(--k-ink-2)');
    expect(windowRule(".kiosk .k-nearby .nearby-row[data-kind='departures'] .k-dep-cell[data-live='1'] .nearby-when")).toContain('color:var(--k-action)');
    expect(windowRule('.kiosk .k-nearby .k-dep-cell .k-line-badge')).toContain('font-size:calc(var(--k-nearby-title-size))');
    // Stacked on the landscape walls, inline on the totem.
    expect(windowRule('.kiosk .k-nearby .k-dep-cell')).toContain("grid-template-areas:'badge head' 'time time'");
    expect(windowRule(".kiosk[data-portrait='1'] .k-nearby .k-dep-cell")).toContain("grid-template-areas:'badge time' 'head head'");
    expect(windowRule(".kiosk .k-nearby .k-dep-cell[data-headsign='0'] .k-dep-headsign")).toBe('display:none');
    // The cells never grow with the row budget's type scale: growth would push a countdown past its cell.
    for (const line of lineRules) expect(line).not.toContain('--k-nearby-scale');
  });
  // Postavke's suggestion list stays an exact number of whole control rows.
  it('bounds the settings suggestion list to whole rows', () => {
    const list = rule('.k-settings .k-suggest');
    expect(list).toContain('--k-suggest-row: var(--k-control)');
    expect(list).toContain('grid-auto-rows: var(--k-suggest-row)');
    expect(list).toContain('gap: 0');
    // The list must not be flex-shrunk to whatever the panel's grid leaves it:
    // that lands the edge mid-row whatever the max-height says.
    expect(list).toContain('flex: none');
    // The height is rows only -- no bare rem cap that could land mid-row.
    expect(list).toMatch(/max-height: calc\(var\(--k-suggest-row\) \* 4\)/);
    expect(list).not.toMatch(/max-height:\s*\d/);
    // Inside the panel the box is part of its row, never a layer over the rows below it.
    expect(rule('.k-settings .k-suggest-box')).toContain('position: static');
    // A row that fills its fixed box clips inside it rather than growing past it.
    expect(rule('.k-settings .k-suggest > li')).toContain('height: 100%');
    // The list is still a scroller, so nothing below the last whole row is unreachable,
    // and a hidden list stays hidden under its own display rule.
    expect(list).toContain('overflow-y: auto');
    expect(rule('.k-settings .k-suggest[hidden]')).toContain('display: none');
    // The area/stop panel's list is gone with it.
    expect(css).not.toContain('.k-settings .k-stop-list');
  });
  it('carries a whole header sentence with a permanent measuring twin and reduced-motion support', () => {
    expect(rule('.k-sentence')).toContain('font-size: var(--k-sentence-size)');
    expect(rule('.k-sentence-text')).toContain('text-overflow: clip');
    expect(rule('.k-sentence-text')).not.toContain('ellipsis');
    expect(rule('.k-sentence-probe')).toContain('visibility: hidden');
    expect(rule('.k-sentence-probe')).not.toContain('display: none');
    expect(rule(".k-sentence[data-swap='1']")).toContain('animation: k-sentence-in 220ms');
    expect(rule(".kiosk[data-size='wide']")).toContain('--k-sentence-size: calc(40px * var(--k-zoom))');
    expect(rule(".kiosk[data-size='compact']")).toContain('--k-sentence-size: calc(40px * var(--k-zoom))');
    expect(css).toContain(".kiosk .k-sentence[data-swap='1'] { animation: none; }");
    // While ZET's state is at hand (kiosk.ts data-sentence-lines), its sentence may take two whole lines, the middle
    // holds their height for the state's span, and the twin wraps alike (the silent night of 30 September 2026: one
    // line at 1920 x 1080 beside Jelačić held 1061 px of the 1243 the fleet's sentence needs).
    const twoLines = ".kiosk[data-phase='invitation'][data-sentence-lines='2']";
    expect(rule(`${twoLines} .k-sentence-text`)).toContain('white-space: normal');
    expect(rule(`${twoLines} .k-sentence-text`)).toContain('max-height: 2.5em');
    expect(rule(`${twoLines} .k-head-mid`)).toContain('min-height: calc(2.5 * var(--k-sentence-size))');
    // The header's weather group is gone for good: the card owns the weather (T3).
    expect(css).not.toMatch(/\.k-weather(?![\w-])/);
    expect(css).not.toMatch(/\.k-sun(?![\w-])/);
  });
  // The place is an owner string ("Trg bana J. Jelačića"): at 1080 × 1920 a 30vw cap printed
  // "Trg bana J. Jela…". The chip takes the header row it has and wraps before it is ever cut;
  // the header grows for a second line instead of cutting it.
  it('shows the whole place in the header: the chip wraps, never ellipsised, and the header grows for it', () => {
    const chip = rule('.k-context');
    expect(chip).not.toContain('ellipsis');
    expect(chip).not.toContain('nowrap');
    expect(chip).not.toMatch(/(?:^|[;\s])(?:max-)?height:/);
    expect(chip).toContain('overflow-wrap: break-word');
    // On the two-row compact and portrait header the chip shares its row with the clock only.
    expect(rule(".kiosk[data-size='compact'][data-phase='invitation'] .k-context")).toContain('max-width: none');
    // It stays on the read tier there, above the 28 px walk-up floor.
    expect(rule(".kiosk[data-phase='invitation']:not([data-size='handheld']) .k-context")).toContain('font-size: var(--k-main-size)');
    // The header row is at least the drawn height and grows with a wrapped place, never overflows it.
    expect(rule('.kiosk').replace(/\s+/g, ' ')).toContain('grid-template-rows: minmax(var(--k-head-h), auto) auto minmax(0, 1fr) minmax(var(--k-strip-h), auto)');
    expect(rule('.k-head')).toContain('min-height: var(--k-head-h)');
    expect(rule('.k-head')).not.toMatch(/(?:^|[;\s])height: var\(--k-head-h\)/);
    expect(rule(".kiosk[data-size='compact'][data-phase='invitation'] .k-head")).toContain('grid-template-rows: auto auto');
  });
  // No wall text is cut: a public screen shows a whole name, a whole line or a whole sentence. A line
  // that does not fit wraps (the header and the strip grow; a card or a row takes the height its words
  // need), and where a box is fixed the fitters let go of whole things instead: whole rows
  // (kiosk/paired.ts fitRows, common/timeline.ts), whole sentences of a source's paragraph, whole
  // Osnovno cards (kiosk/essentials.ts fitEssentials). The one text kept to one line by design, the
  // header sentence, is measured by its twin before it is chosen (text-overflow: clip, never reached).
  // The pin covers every stylesheet the wall loads: the kiosk entry's own (static and lazy) and every
  // sheet a shared module imports for itself (the schema's, MapLibre's).
  const walk = (dir: string): string[] => readdirSync(new URL(`../../${dir}`, import.meta.url), { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory() ? walk(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]);
  const cssImports = (file: string): string[] => [...read(file).matchAll(/import\s*\(?\s*'([^']+\.css)'/g)].map(([, spec]) => spec!.startsWith('.')
    ? new URL(spec!, new URL(`../../${file}`, import.meta.url)).pathname.replace(new URL('../../', import.meta.url).pathname, '')
    : `node_modules/${spec}`);
  const wallSheets = [...new Set([
    ...cssImports('app/src/entries/kiosk.ts'),
    ...walk('app/src').filter((file) => file.endsWith('.ts') && !file.startsWith('app/src/entries/')).flatMap(cssImports),
  ])].sort();
  /** Every style rule of a sheet with its selector list, @media and @supports blocks opened. */
  const cssRules = (sheet: string): { selectors: string[]; body: string }[] => {
    const out: { selectors: string[]; body: string }[] = [];
    const open: string[] = [];
    let text = '';
    for (const ch of sheet.replace(/\/\*[\s\S]*?\*\//g, '')) {
      if (ch === '{') { open.push(text.trim()); text = ''; }
      else if (ch === '}') {
        const selector = open.pop();
        if (selector !== undefined && !selector.startsWith('@') && text.trim()) out.push({ selectors: selector.split(',').map((sel) => sel.trim()), body: text });
        text = '';
      } else text += ch;
    }
    return out;
  };
  // Besides the title clamps above (the event, the ZET notice and the touch panel's last resort), the two exceptions,
  // neither of them the wall's product text: the operator's own address field in
  // Postavke and on the start screen, whose suggestion list is a fixed whole-row listbox; and the
  // phone's tiles (signage.css .tl-*), which the wall loads but no wall renderer draws.
  const operatorField = new Set(['.k-suggest-name', '.k-suggest-meta']);
  const phoneTile = (file: string, sel: string) => file === 'app/src/ui/signage.css' && /\.tl(?:-[\w-]+)?(?![\w-])/.test(sel) && !/\.k-/.test(sel);
  const excepted = (file: string, sel: string) => operatorField.has(sel) || phoneTile(file, sel)
    || (file === 'app/src/ui/kiosk-city.css' && (sel === EVENT_CLAMP || sel === NOTICE_TITLE_RULE || sel === NOTICE_TITLE_3_RULE || TOUCH_TITLE_CLAMPS.includes(sel)));
  it('loads the stylesheets the pin reads: the entry\'s own and the ones shared modules import', () => {
    expect(wallSheets).toEqual([
      'app/src/motion/schema.css', 'app/src/motion/schematic.css', 'app/src/ui/base.css', 'app/src/ui/city.css', 'app/src/ui/fonts.css',
      'app/src/ui/kiosk-city.css', 'app/src/ui/kiosk.css', 'app/src/ui/qr.css', 'app/src/ui/signage.css', 'app/src/ui/tokens.css',
      'node_modules/maplibre-gl/dist/maplibre-gl.css',
    ]);
    for (const file of wallSheets) expect(cssRules(read(file)).length, file).toBeGreaterThan(file.endsWith('fonts.css') ? -1 : 0);
  });
  it('cuts no wall text: no ellipsis and no line clamp in any stylesheet the wall loads', () => {
    const cut = wallSheets.flatMap((file) => cssRules(read(file))
      .filter(({ body }) => /text-overflow:\s*ellipsis/.test(body) || /(?:^|[;\s])(?:-webkit-)?line-clamp:\s*(?!\s|none\b|unset\b)/.test(body))
      .flatMap(({ selectors }) => selectors.filter((sel) => !excepted(file, sel)).map((sel) => `${file} ${sel}`)));
    expect(cut).toEqual([]);
    // Each exception is still what it claims to be: the operator field ellipsises only in its listbox rows, and the phone's tiles stay the phone's.
    expect(rule('.k-suggest')).toContain('grid-auto-rows: var(--k-suggest-row)');
    for (const source of ['app/src/kiosk.ts', 'app/src/kiosk/paired.ts', 'app/src/kiosk/front.ts', 'app/src/kiosk/invitation.ts',
      'app/src/common/timeline.ts', 'app/src/kiosk/markup.ts', 'app/src/kiosk/frame.ts', 'app/src/kiosk/essentials.ts', 'app/src/city/markup.ts']) {
      expect(read(source), source).not.toMatch(/class="[^"]*\btl(?:-[\w-]+)?\b/);
    }
    // The strip's trail and pharmacy wrap in every composition, and the strip grows with them.
    expect(rule('.k-strip-item')).toContain('overflow-wrap: break-word');
    expect(rule('.k-strip-item')).not.toContain('nowrap');
    expect(rule('.k-strip')).toContain('min-height: var(--k-strip-h)');
    // The portrait totem's strip is two aligned rows (round 1 F12): the items take a row of their own and the pharmacy line stays whole.
    expect(rule(".kiosk[data-portrait='1'][data-phase='invitation'] .k-strip")).toContain('flex-wrap: wrap');
    expect(rule(".kiosk[data-portrait='1'][data-phase='invitation'] .k-strip-items")).toContain('flex: 1 0 100%');
    expect(rule(".kiosk[data-portrait='1'][data-phase='invitation'] .k-strip-pharmacy")).toContain('white-space: nowrap');
  });
  it('clips no wall text either: nothing both forbids wrapping and hides what overflows', () => {
    // A visually hidden label (clip: rect(0 ...)) is not shown text; the header sentence is the one line
    // kept by design, chosen only once its twin measures it whole (kiosk.ts sentenceOverflows).
    const oneLine = new Set(['.k-sentence-text']);
    const clipped = wallSheets.flatMap((file) => cssRules(read(file))
      .filter(({ body }) => /white-space:\s*nowrap/.test(body) && /overflow(?:-x)?:\s*(?:hidden|clip)/.test(body) && !/clip:\s*rect\(0/.test(body))
      .flatMap(({ selectors }) => selectors.filter((sel) => !excepted(file, sel) && !oneLine.has(sel)).map((sel) => `${file} ${sel}`)));
    expect(clipped).toEqual([]);
    expect(read('app/src/kiosk.ts')).toContain('function sentenceOverflows(');
  });
  // The rows, cards and paragraphs the old clamps cut ("Nema podataka o kašnjenju · nijedno vozilo u
  // blizini" in the Sada board; the forecast's text in Vrijeme; a warning's description; Osnovno's
  // detail and credit lines) wrap whole, and Osnovno is exactly the stage's box, whatever height the
  // header and the strip have grown to, so its fitter measures the room there really is.
  it('wraps the paired rows, the forecast and Osnovno whole, and gives Osnovno the stage\'s own box', () => {
    for (const selector of ['.k-fr-title', '.k-fr-sub', '.k-row-sub', '.k-text', '.k-ess-detail', '.k-ess-row .k-meta']) {
      const body = rule(selector);
      expect(body, selector).not.toBe('');
      expect(body, selector).toContain('overflow-wrap: break-word');
      expect(body, selector).not.toMatch(/overflow: hidden|-webkit-box|nowrap/);
    }
    expect(rule('.k-basics')).toContain('grid-row: 3 / 4; top: 0; right: 0; bottom: 0; left: 0;');
    expect(rule('.k-basics')).not.toMatch(/var\(--k-(?:head|strip)-h\)/);
  });
  // The presented rail (review W, P2): 448 px beside the main region at 1920 and 1366 (the main
  // region is then 1404 and 868 px wide), and on the totem a row across the foot, the blocks beside
  // the card at its own width (392 px measured). The width is the owner's call at D2: this pin
  // makes a later change deliberate, it does not endorse the number.
  it('pins the presented rail: 448 px at 1920 and 1366, a row across the foot of the totem', () => {
    expect(rule(".kiosk[data-size='wide']")).toContain('--k-paired-side-w: calc(448px * var(--k-sign-zoom))');
    expect(rule(".kiosk[data-size='compact']")).toContain('--k-paired-side-w: calc(448px * var(--k-sign-zoom))');
    expect(rule('.k-paired')).toContain('grid-template-columns: minmax(0, 1fr) var(--k-paired-side-w)');
    expect(rule(".kiosk[data-portrait='1'] .k-paired")).toContain('grid-template-columns: minmax(0, 1fr);');
    expect(rule(".kiosk[data-portrait='1'] .k-paired .k-side")).toContain('grid-template-columns: minmax(0, 1fr) auto');
    expect(rule(".kiosk[data-size='handheld']")).toContain('--k-paired-side-w: 100%');
  });
  it('keeps the QR on a plate whose quiet zone is drawn inside the SVG (four modules, round 2 F7), with no padding of its own: 288px wide, 264px compact', () => {
    expect(rule(".kiosk[data-size='wide']")).toContain('--k-qr: calc(288px * var(--k-sign-zoom))');
    // The compact wall keeps its 264 px plate: 24 px more took the paired rail's summary past its box at 1366 x 768
    // (kiosk-layout.spec, grad-sada: 134/110); its code is 207 px, larger on a 43 inch panel at 1366 than the wide wall's.
    expect(rule(".kiosk[data-size='compact']")).toContain('--k-qr: calc(264px * var(--k-sign-zoom))');
    expect(windowRule('.kiosk[data-size=wide]')).toContain('--k-qr:max(288px,calc(288px * var(--k-sign-zoom)))');
    expect(windowRule('.kiosk[data-size=compact]')).toContain('--k-qr:max(264px,calc(264px * var(--k-sign-zoom)))');
    expect(rule('.k-qr')).toContain('width: var(--k-qr)');
    expect(windowRule('.kiosk .k-city-window .k-invite')).toContain('var(--k-qr)');
    expect(rule('.k-qr .qr')).toContain('var(--k-qr-plate)');
    expect(rule('.k-qr .qr')).toContain('padding: 0');
    expect(rule(".kiosk[data-size='handheld']")).toContain('--k-qr: 240px');
  });
  it('uses the walk-up floor for the head, map note and card, with a 1.1 dark read multiplier', () => {
    const overview = rule(".kiosk[data-phase='invitation']:not([data-size='handheld'])");
    expect(overview).toContain('--k-sub-size: max(28px');
    expect(overview).toContain('--k-card-lead: max(28px');
    expect(overview).toContain('--k-card-hint: max(28px');
    expect(overview).toContain('var(--k-read-scale)');
    expect(rule(":root[data-theme-resolved='dark'] .kiosk")).toContain('--k-read-scale: 1.1');
    expect(windowRule('.k-map-note')).toContain('font-size:var(--k-sub-size)');
    expect(windowRule('.k-map-legend')).toContain('font-size:var(--k-sub-size)');
    expect(rule(".k-sentence[data-kicker='bicikli'] .k-sentence-kicker")).toContain('var(--k-green)');
  });
  it('sets the pairing code at a fixed monospace size, left-aligned, its groups a third of a space apart', () => {
    expect(rule('.k-code')).toContain('var(--font-mono)');
    expect(rule('.k-code')).toContain('font-variant-numeric: tabular-nums');
    expect(rule('.k-code')).toContain('justify-content: flex-start');
    expect(rule('.k-code')).toContain('gap: 0.35em');
    expect(rule('.k-code')).toContain('font-size: var(--k-code-size)');
    // Never a container query and never spread across the card: both made the code a decoration.
    expect(rule('.k-code')).not.toContain('clamp(');
    expect(rule('.k-code')).not.toContain('space-between');
    expect(css).not.toContain('container-type');
    expect(rule(".kiosk[data-size='wide']")).toContain('--k-code-size: calc(36px * var(--k-sign-zoom))');
    // The card is one row in the window and stood up in the narrow rails; either way one column of words the code closes.
    expect(windowRule('.kiosk .k-city-window .k-invite')).toContain("grid-template-areas:'qr side'");
    expect(rule('.k-invite')).toContain("grid-template-areas: 'qr' 'side'");
    expect(rule('.k-invite-side')).toContain('grid-area: side');
  });
  it('progress animates by transform, not layout width', () => {
    expect(rule('.k-progress-bar')).toContain('transition: transform');
    expect(rule('.k-progress-bar')).not.toContain('transition: width');
  });
  it('never hides useful overview rows as a fitting strategy', () => {
    expect(timeline).not.toMatch(/\.hidden\s*=\s*true/);
    expect(invitation).toContain('mountTimeline');
  });
  it('keeps the transit board outside the map in presented mode', () => {
    const shell = pairedShell('u-pokretu', kioskStrings('hr'), false);
    expect(shell).not.toContain('k-lines--overlay');
    expect(css).not.toContain('k-lines--overlay');
    expect(shell).toContain('k-present-board');
    expect(shell).toContain('kiosk-map-host');
    expect(shell).toContain('kiosk-qr');
  });
  it('does not make Sada another copy of the transit map, even for a legacy kvart target (it renders as plain Sada)', () => {
    const shell = pairedShell('grad-sada', kioskStrings('hr'), false);
    expect(shell).toContain('kiosk-main');
    expect(shell).not.toContain('kiosk-map-host');
  });
  it('retains reduced-motion and lightweight paths', () => {
    expect(css).toContain('prefers-reduced-motion: reduce');
    expect(css).toContain("data-lagano='1'");
    expect(css).toContain("data-size='handheld']) { overflow: visible;");
  });
  it('retains accessible controls instead of shrinking their hit areas', () => {
    expect(tokens).toContain('--target: 2.75rem');
    expect(tokens).toContain('--target-primary: 3rem');
    // The settings toggles: never smaller than a finger, whatever the display zoom does to --k-control.
    expect(rule('.k-toggle')).toContain('min-width: 44px');
    expect(rule('.k-toggle')).toContain('min-height: max(44px, var(--k-control))');
  });
});
