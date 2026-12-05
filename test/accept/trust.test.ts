// WP6 step 8: the trust and slop guards of the companion plan
// (docs/companion-2026-09-22.md §7 P0 items, §13 slop register, §15), as one
// accept-tier file: `npm run accept -- test/accept/trust.test.ts`. Rows whose
// package has landed are green now and must stay green; the others are red by
// design until their package lands (never `skip` one). Each row names the
// package that turns it green, and the file prints the red list when it ends,
// the way test/accept/probes.test.ts does.
//
//   (a) every literal i18n key resolves in both catalogues (seam S8's scanner, test/app/i18n-scan.ts)
//   (b) the closures attribution prints no clock time: all three copies of the template, rendered alike
//   (c) a cluster pill writes its lines, never a "+N" count
//   (e) the §13 "out" strings are absent outside their allowed files; one word for the transport tab;
//       no real screen secret in e2e/, scripts/, docs/ or test/
//
// The source scans are proxies (a string in the code); e2e/accept/phone.spec.ts checks the rendered DOM in a browser.
// The wall's rows ((d) operator controls, the wall-scoped (e) rows, the pharmacy strip) left with the wall.
// Fold-back rule (vitest.config.ts): when a row is green for good it moves to the unit tier.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fillAttribution } from '../../app/src/attribution';
import izvori from '../../app/src/data/izvori.json';
import en from '../../app/src/i18n/en.json';
import hr from '../../app/src/i18n/hr.json';
import { clusterLabel, PILL_MAX_CHARS_CLUSTER, PILL_MAX_LINES, pillChars, pillRows, pillWidthPx } from '../../app/src/motion/pills';
import { ATTRIBUTION } from '../../worker/feed/registry';
import type { Attribution, ModuleSnapshot } from '../../worker/feed/schema';
import { fillAttribution as fillAttributionServer } from '../../worker/open/attribution';
import { OPEN_DATASETS } from '../../worker/open/catalog';
import { ATTRIBUTION_CASES } from '../fixtures/attribution-cases';
import { scanI18n, type I18nRef } from '../app/i18n-scan';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

type Catalogue = Record<string, unknown>;
const HR = hr as unknown as Catalogue;
const EN = en as unknown as Catalogue;
const CATALOGUES: ReadonlyArray<readonly [locale: string, catalogue: Catalogue]> = [['hr', HR], ['en', EN]];

function leaf(catalogue: Catalogue, key: string): string | undefined {
  const node = key.split('.').reduce<unknown>((acc, part) => (acc && typeof acc === 'object' ? (acc as Catalogue)[part] : undefined), catalogue);
  return typeof node === 'string' ? node : undefined;
}

/** Files under `dir` (repository-relative) whose name passes `keep`. */
function walk(dir: string, keep: (name: string) => boolean, skip: readonly string[] = [], out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = `${dir}/${name}`;
    if (skip.includes(rel)) continue;
    if (statSync(join(ROOT, rel)).isDirectory()) walk(rel, keep, skip, out);
    else if (keep(name)) out.push(rel);
  }
  return out.sort();
}

/** Every string a TypeScript source can print: string literals and the text parts of templates; comments never count. */
function stringLiterals(file: string, source: string): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      out.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
  return out;
}
/** The source as code: every comment dropped, literals kept as written. */
function withoutComments(file: string, source: string): string {
  return ts.createPrinter({ removeComments: true }).printFile(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
}
const where = (refs: readonly I18nRef[]): string => refs.map((r) => `${r.file}:${r.line}`).join(', ');

const APP_TS = walk('app/src', (name) => name.endsWith('.ts'));
const APP_JSON = walk('app/src', (name) => name.endsWith('.json'));
/** The static HTML entries Vite serves: app/*.html and every app/<dir>/index.html (app/dist is output). */
const STATIC_HTML = [
  ...readdirSync(join(ROOT, 'app')).filter((name) => name.endsWith('.html')).map((name) => `app/${name}`),
  ...readdirSync(join(ROOT, 'app'))
    .filter((dir) => dir !== 'dist' && statSync(join(ROOT, 'app', dir)).isDirectory() && readdirSync(join(ROOT, 'app', dir)).includes('index.html'))
    .map((dir) => `app/${dir}/index.html`),
].sort();
const LITERALS = new Map(APP_TS.map((file) => [file, stringLiterals(file, read(file))] as const));

/** One string a surface can print: the file it lives in (exact, repository-relative), where in it, and the text. */
interface Place { file: string; where: string; text: string }

/** Every string value of a parsed JSON document, with its dotted path (array indices included). */
function jsonStrings(node: unknown, path = ''): Array<[path: string, text: string]> {
  if (typeof node === 'string') return [[path, node]];
  if (node && typeof node === 'object') return Object.entries(node as Catalogue).flatMap(([k, v]) => jsonStrings(v, path ? `${path}.${k}` : k));
  return [];
}
/** Every text node and attribute value of an HTML document, parsed (so markup and entities never count as copy). */
function htmlStrings(html: string): string[] {
  const out: string[] = [];
  const visit = (node: Node): void => {
    if (node.nodeType === 3) out.push(node.textContent ?? '');
    if (node.nodeType === 1) for (const attr of Array.from((node as Element).attributes)) out.push(attr.value);
    for (const child of Array.from(node.childNodes)) visit(child);
  };
  visit(new DOMParser().parseFromString(html, 'text/html').documentElement);
  return out.filter((text) => text.trim() !== '');
}

let appStringsMemo: Place[] | undefined;
/**
 * Every string the app can print, read the way it is printed: the parsed values of every JSON file
 * under app/src (the two catalogues, app/src/data/*.json), the string literals of every TypeScript
 * file under app/src (comments never count), and the text and attribute values of the static HTML.
 */
function appStrings(): Place[] {
  if (appStringsMemo) return appStringsMemo;
  const out: Place[] = [];
  for (const file of APP_JSON) for (const [path, text] of jsonStrings(JSON.parse(read(file)))) out.push({ file, where: `${file} ${path}`, text });
  for (const file of APP_TS) for (const text of LITERALS.get(file)!) out.push({ file, where: file, text });
  for (const file of STATIC_HTML) for (const text of htmlStrings(read(file))) out.push({ file, where: file, text });
  appStringsMemo = out;
  return out;
}

// --- A DOM for the HTML parser ---------------------------------------------------------------

// The file runs in node (the S8 scanner resolves its root from a file: URL, which the web
// transform of a happy-dom environment rewrites), so the DOM the HTML parser needs is a
// happy-dom window whose globals are installed for the file's tests and removed after them: every
// global node lacks, plus the DOM's own window, document, navigator, location and event classes.
const DOM_OVERRIDES = new Set(['window', 'self', 'document', 'navigator', 'location', 'Event', 'CustomEvent', 'EventTarget']);
let removeDom: (() => void) | null = null;
beforeAll(() => {
  const win = new Window({ url: 'https://example.test/', width: 1920, height: 1080 });
  const names = new Set<string>();
  for (let o: object | null = win; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const name of Object.getOwnPropertyNames(o)) names.add(name);
  names.add('window');
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const name of names) {
    if (name === 'constructor' || (name in globalThis && !DOM_OVERRIDES.has(name))) continue;
    let value: unknown;
    try { value = name === 'window' || name === 'self' ? win : (win as unknown as Record<string, unknown>)[name]; } catch { continue; }
    // Methods (requestAnimationFrame, matchMedia, getComputedStyle) keep the window as `this`; classes stay as they are.
    if (typeof value === 'function' && !/^[A-Z]/.test(name)) value = (value as (...args: unknown[]) => unknown).bind(win);
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  removeDom = () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
    void win.happyDOM.close();
  };
});
afterAll(() => { removeDom?.(); });

// --- The row register and the red list ------------------------------------------------------

/** 'now': the package has landed and the row must be green; otherwise the package that turns it green. */
type Due = 'now' | 'WP1' | 'WP2' | 'WP3' | 'WP4' | 'WP5' | 'WP1·WP3';
interface RowResult { id: string; due: Due; title: string; ok: boolean }
const results: RowResult[] = [];

/** One accept row: an `it` whose title carries the row id and its due package, recorded for the summary. */
function row(id: string, due: Due, title: string, body: () => void | Promise<void>): void {
  it(`${id} [${due === 'now' ? 'green now' : `red until ${due}`}] ${title}`, async () => {
    try {
      await body();
      results.push({ id, due, title, ok: true });
    } catch (error) {
      results.push({ id, due, title, ok: false });
      throw error;
    }
  });
}

afterAll(() => {
  const sorted = [...results].sort((a, b) => a.id.localeCompare(b.id));
  const green = sorted.filter((r) => r.ok);
  const byDesign = sorted.filter((r) => !r.ok && r.due !== 'now');
  const regressions = sorted.filter((r) => !r.ok && r.due === 'now');
  const line = (r: RowResult): string => `  ${r.id.padEnd(22)} ${(r.due === 'now' ? '' : r.due).padEnd(7)} ${r.title}`;
  console.log([
    `Trust guards: ${green.length} green, ${byDesign.length} red by design, ${regressions.length} red that must be green`,
    ...(regressions.length ? ['RED, due now (a regression):', ...regressions.map(line)] : []),
    ...(byDesign.length ? ['red by design (waiting for the package named):', ...byDesign.map(line)] : []),
    ...(green.length ? ['green:', ...green.map(line)] : []),
  ].join('\n'));
});

// --- (a) literal i18n keys ------------------------------------------------------------------

describe('(a) every literal i18n key resolves in hr.json and en.json (P0.3)', () => {
  row('a-keys', 'now', 'every key app/src names literally is a string (or a full plural) in both catalogues', () => {
    const scan = scanI18n();
    const missing: string[] = [];
    for (const [locale, catalogue] of CATALOGUES) {
      const forms = (base: string): string[] => new Intl.PluralRules(locale).resolvedOptions().pluralCategories.map((c) => `${base}_${c}`);
      for (const [key, refs] of scan.keys) {
        if (leaf(catalogue, key) !== undefined) continue;
        if (forms(key).every((form) => leaf(catalogue, form) !== undefined)) continue;
        missing.push(`${locale}: ${key} (${where(refs)})`);
      }
      for (const [base, refs] of scan.plurals) {
        const absent = forms(base).filter((form) => leaf(catalogue, form) === undefined);
        if (absent.length) missing.push(`${locale}: ${absent.join(', ')} (${where(refs)})`);
      }
    }
    expect(missing.sort()).toEqual([]);
    // The key that reached the share dialog raw before WP0 (app/src/dashboard.ts, real key kiosk.invite.qrLabel).
    expect(scan.keys.has('kiosk.qrLabel'), 'kiosk.qrLabel is referenced again').toBe(false);
  });
});

// --- (b) the closures attribution -----------------------------------------------------------

describe('(b) the closures attribution prints no clock time (P0.4)', () => {
  const CLOCK = /\b\d{1,2}[:.]\d{2}\b/;
  const CHANGE_WITH_VALUE = /posljednja izmjena\s*\S/;
  /** The three copies of the closures template: the feed's (wall, phone), /open's and /izvori's. */
  const TEMPLATES: ReadonlyArray<readonly [file: string, attribution: Attribution | undefined]> = [
    ['worker/feed/registry.ts', ATTRIBUTION.prometnice],
    ['worker/open/catalog.ts', OPEN_DATASETS.find((d) => d.module === 'prometnice')?.source],
    ['app/src/data/izvori.json', izvori.sources.find((source) => source.module === 'prometnice')],
  ];
  /** The fixture's prometnice snapshots, WP6 step 8's own fetch of 21 Sep 17:36 Zagreb, and the same with a source time. */
  const SNAPSHOTS: ReadonlyArray<Pick<ModuleSnapshot, 'sourceUpdatedAt' | 'fetchedAt'>> = [
    ...ATTRIBUTION_CASES.filter((c) => c.attribution.text === ATTRIBUTION.prometnice.text).map((c) => c.snapshot),
    { fetchedAt: '2026-09-21T15:36:00.000Z' },
    { fetchedAt: '2026-09-21T15:36:00.000Z', sourceUpdatedAt: '2026-09-21T15:30:00.000Z' },
  ];

  row('b-templates', 'now', 'each whole copy of the closures template (registry, /open catalogue, izvori.json) holds no placeholder, no clock time and no "posljednja izmjena"', () => {
    for (const [file, attribution] of TEMPLATES) {
      expect(attribution?.text, `${file} carries the closures template`).toBeTypeOf('string');
      const text = attribution!.text;
      expect(text, file).not.toMatch(/[{}]/);
      expect(text, file).not.toMatch(CLOCK);
      expect(text, file).not.toMatch(/posljednja izmjena|dohvaćeno/i);
    }
  });

  row('b-rendered', 'now', 'the three copies render alike through both fillAttribution copies, with no HH:MM, no fetch time and no "posljednja izmjena" value', () => {
    expect(SNAPSHOTS.length, 'test/fixtures/attribution-cases.ts carries a prometnice case').toBeGreaterThan(2);
    for (const snapshot of SNAPSHOTS) {
      const rendered = TEMPLATES.flatMap(([file, attribution]) => [
        [`${file} (browser copy)`, fillAttribution(attribution!, snapshot)],
        [`${file} (server copy)`, fillAttributionServer(attribution!, snapshot)],
      ] as const);
      const reference = rendered[0]![1];
      for (const [label, text] of rendered) {
        expect(text, `${label} renders as the registry does`).toBe(reference);
        expect(text, label).not.toMatch(CLOCK);
        expect(text, label).not.toMatch(CHANGE_WITH_VALUE);
        expect(text, label).not.toMatch(/dohvaćeno/i);
      }
    }
  });
});

// --- (c) pills ------------------------------------------------------------------------------

describe('(c) a cluster pill writes every line, never "+N" (P0.2, slop #26)', () => {
  const THIRTEEN = ['4', '5', '6', '7', '8', '11', '12', '13', '14', '15', '31', '33', '34'];
  // Every route of the fourteen Črnomerec platforms in app/public/data/stops.json (trams and
  // buses, all modes), copied here so a GTFS rebuild cannot change the case under the test.
  const CRNOMEREC_27 = [
    '2', '6', '11', '31', '109', '117', '119', '120', '121', '122', '123', '124', '125', '126',
    '127', '128', '130', '131', '134', '135', '136', '137', '144', '146', '172', '176', '177',
  ];

  row('c-pills', 'now', 'clusterLabel of 13 and of 27 labels contains no "+"; the 13-label pill is wider than a 4-character one', () => {
    expect(CRNOMEREC_27).toHaveLength(27);
    const label13 = clusterLabel(THIRTEEN);
    expect(label13).toBe(THIRTEEN.join('·'));
    expect(label13).not.toContain('+');
    expect(pillWidthPx(pillChars(label13))).toBeGreaterThan(pillWidthPx(4));
    const label27 = clusterLabel(CRNOMEREC_27);
    expect(label27).not.toContain('+');
    // Decision 23 (revised): a hub label wraps at a '·' onto at most PILL_MAX_LINES rows of at most
    // PILL_MAX_CHARS_CLUSTER characters each, and the 27 lines (101 characters) all fit, so every
    // line is written whole, in order, the lowest first; nothing is folded or dropped.
    expect(label27.startsWith('2·6·11·31')).toBe(true);
    const rows = pillRows(label27);
    expect(rows.length, `rows of ${JSON.stringify(label27)}`).toBeLessThanOrEqual(PILL_MAX_LINES);
    for (const r of rows) expect(r.length, `row "${r}"`).toBeLessThanOrEqual(PILL_MAX_CHARS_CLUSTER);
    expect(rows.flatMap((r) => r.split('·'))).toEqual(CRNOMEREC_27);
  });

  row('c-no-fold', 'now', 'app/src/motion/pills.ts keeps no fold: no CLUSTER_MAX_NUMBERS below 27 and no " +${…}" tail', () => {
    const code = withoutComments('app/src/motion/pills.ts', read('app/src/motion/pills.ts'));
    const cap = /CLUSTER_MAX_NUMBERS\s*=\s*(\d+)/.exec(code);
    if (cap) expect(Number(cap[1]), 'CLUSTER_MAX_NUMBERS').toBeGreaterThanOrEqual(27);
    expect(code).not.toContain(' +${');
  });
});

// --- (e) the slop register's "out" strings --------------------------------------------------

describe('(e) the §13 "out" strings are absent outside their allowed files', () => {
  interface SlopOut {
    id: string;
    text: string;
    /** 'includes': anywhere in a string; 'exact': a whole string (a segment word such as "Zatim"). */
    match: 'includes' | 'exact';
    /** Repository-relative files that may keep it, compared exactly. */
    allowedIn: readonly string[];
    due: Due;
    slop: number;
  }
  /** WP6 step 8's table (file:line in review.local/companion/code-reality/copy-audit.md §6), reconciled with §13. */
  const SLOP_OUT: readonly SlopOut[] = [
    { id: 'e-odaberi', text: 'Odaberi i spremi stajalište', match: 'includes', allowedIn: [], due: 'WP4', slop: 2 },
    { id: 'e-referentna', text: 'Gradska referentna točka', match: 'includes', allowedIn: [], due: 'WP4', slop: 1 },
    { id: 'e-upoznaj', text: 'Upoznaj ovo mjesto', match: 'includes', allowedIn: [], due: 'WP5', slop: 12 },
    { id: 'e-nepotvrdeno', text: '? nepotvrđeno', match: 'includes', allowedIn: [], due: 'WP2', slop: 14 },
    { id: 'e-sto-trazis', text: 'Što tražiš?', match: 'includes', allowedIn: [], due: 'WP5', slop: 9 },
    { id: 'e-zivi-grad', text: 'Živi grad', match: 'includes', allowedIn: [], due: 'WP5', slop: 10 },
    { id: 'e-sada-u-gradu', text: 'Sada u gradu.', match: 'includes', allowedIn: [], due: 'WP5', slop: 5 },
    // The "Zatim" segment (timeband.next): the word alone as a string, not "Zatim uzmi grad sa sobom." (landing).
    // app/prijava/index.html is the filed application, which may never be edited (COMMON hard rule); its
    // figure of the old phone keeps the word, and no city surface shows that document.
    { id: 'e-zatim', text: 'Zatim', match: 'exact', allowedIn: ['app/prijava/index.html'], due: 'WP5', slop: 8 },
  ];

  /** As written in app/src. */
  function matches(slop: SlopOut, text: string): boolean {
    return slop.match === 'exact' ? text.trim() === slop.text : text.includes(slop.text);
  }

  row('e-scan-reads', 'now', 'the app scan reads parsed catalogue values, TypeScript literals and the static HTML, not file text', () => {
    const files = new Set(appStrings().map((place) => place.file));
    for (const file of ['app/src/i18n/hr.json', 'app/src/i18n/en.json', 'app/src/data/izvori.json', 'app/src/city/strings.ts', 'app/izvori/index.html']) {
      expect(files.has(file), file).toBe(true);
    }
    // A value, not the JSON around it: the transport tab's word is read as "Karta" under its key.
    expect(appStrings().filter((place) => place.where === 'app/src/i18n/hr.json layers.u-pokretu').map((place) => place.text)).toEqual([leaf(HR, 'layers.u-pokretu')]);
    // Markup never reads as copy.
    expect(htmlStrings('<p class="x">Tekst &amp; <b>još</b></p><!-- komentar -->')).toEqual(['x', 'Tekst & ', 'još']);
  });

  for (const slop of SLOP_OUT) {
    const allowed = slop.allowedIn.length ? ` outside ${slop.allowedIn.join(', ')}` : '';
    const shown = slop.match === 'exact' ? `'${slop.text}' as a whole string` : `'${slop.text}'`;
    row(slop.id, slop.due, `#${slop.slop} ${shown} is absent in app/src and the static HTML${allowed}`, () => {
      const places = appStrings().filter((place) => matches(slop, place.text));
      const outside = places.filter((place) => !slop.allowedIn.includes(place.file)).map((place) => place.where);
      expect([...new Set(outside)].sort()).toEqual([]);
    });
  }
});

describe('(e) one word for the transport destination (slop #11, [O-51])', () => {
  /** The destination's one word. "Promet" survives only as the subject word (the kicker keys kiosk.sentence.kicker.promet, kiosk.say.transit), which this row leaves alone. */
  const TRANSPORT_TAB_WORD = 'Karta';

  row('e-tab-word', 'WP4', `the transport tab (layers.u-pokretu) reads '${TRANSPORT_TAB_WORD}'`, () => {
    expect(leaf(HR, 'layers.u-pokretu')).toBe(TRANSPORT_TAB_WORD);
  });

  row('e-tab-synonyms', 'WP5', `app/src/city/strings.ts names the transport surface '${TRANSPORT_TAB_WORD}' or not at all (no 'Kretanje', no 'Prijevoz i raspored')`, () => {
    const literals = LITERALS.get('app/src/city/strings.ts')!;
    expect(literals.filter((literal) => literal === 'Kretanje' || literal === 'Prijevoz i raspored')).toEqual([]);
  });
});

describe('(e) no real screen secret is written down in the repository', () => {
  // A screen URL's fragment is `#<8-character code>.<secret>`; a real secret is at least 24
  // characters, so the short fake ones of the fixtures (s3cr3t-part, nova, S3CR3TXYZ) never match.
  const SECRET = /kiosk\/#[0-9A-HJKMNP-TV-Z]{8}\.[A-Za-z0-9_-]{24,}/;
  const DIRS = ['e2e', 'scripts', 'docs', 'test'];
  const SKIP = ['docs/superpowers'];

  row('e-secret', 'now', `no ${SECRET.source} in ${DIRS.join(', ')} (docs/superpowers excluded)`, () => {
    // The pattern itself must fire on a real-shaped URL, built here so this file never holds one.
    expect(SECRET.test(`https://example.test/kiosk/#${'K7M2P9QX'}.${'a'.repeat(12)}${'B_-9'.repeat(4)}`)).toBe(true);
    expect(SECRET.test('https://example.test/kiosk/#K7M2P9QX.s3cr3t-part')).toBe(false);
    const hits: string[] = [];
    for (const dir of DIRS) {
      for (const file of walk(dir, () => true, SKIP)) {
        const bytes = readFileSync(join(ROOT, file));
        if (bytes.includes(0)) continue; // binary (frames, fonts, images)
        const text = bytes.toString('utf8');
        const match = SECRET.exec(text);
        if (match) hits.push(`${file}:${text.slice(0, match.index).split('\n').length}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
