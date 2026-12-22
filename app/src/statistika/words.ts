// Every sentence of the statistics page, in both languages. A heading that states a finding is a function of the
// numbers behind it, so it changes with them; where the numbers support nothing, the section is not drawn (page.ts).
import type { DayKind } from '../../../shared/stats/page-facts';

export type Lang = 'hr' | 'en';
const TAG: Record<Lang, string> = { hr: 'hr-HR', en: 'en-GB' };
const ZAGREB = 'Europe/Zagreb';

/** Numbers and times in one language. */
export interface Format {
  n(value: number): string;
  /** 1.2 million, 45 thousand: for a sentence. */
  round(value: number): string;
  percent(share: number): string;
  /** 46 s, 1 min 41 s. */
  span(seconds: number): string;
  /** +46 s, −1 min 41 s: minus is early. */
  signed(seconds: number): string;
  day(day: string): string;
  shortDay(day: string): string;
  time(at: string | number): string;
  hour(hour: number): string;
  plural(count: number, one: string, few: string, many: string): string;
}
export function formatOf(lang: Lang): Format {
  const number = new Intl.NumberFormat(TAG[lang], { maximumFractionDigits: 1 });
  const compact = new Intl.NumberFormat(TAG[lang], { notation: 'compact', compactDisplay: 'long', maximumSignificantDigits: 2 });
  const percent = new Intl.NumberFormat(TAG[lang], { style: 'percent', maximumFractionDigits: 0 });
  const rules = new Intl.PluralRules(TAG[lang]);
  const long = new Intl.DateTimeFormat(TAG[lang], { day: 'numeric', month: 'long', timeZone: 'UTC' });
  const short = new Intl.DateTimeFormat(TAG[lang], { day: 'numeric', month: 'numeric', timeZone: 'UTC' });
  const time = new Intl.DateTimeFormat(TAG[lang], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: ZAGREB });
  const span = (seconds: number): string => {
    const s = Math.round(Math.abs(seconds));
    return s < 90 ? `${s} s` : s % 60 === 0 ? `${s / 60} min` : `${Math.floor(s / 60)} min ${s % 60} s`;
  };
  return {
    n: (v) => number.format(v), round: (v) => compact.format(v), percent: (v) => percent.format(v), span,
    signed: (s) => (Math.round(s) === 0 ? '0 s' : `${s < 0 ? '−' : '+'}${span(s)}`),
    day: (d) => long.format(Date.parse(`${d}T12:00:00Z`)), shortDay: (d) => short.format(Date.parse(`${d}T12:00:00Z`)),
    time: (at) => time.format(new Date(at)),
    hour: (h) => (lang === 'hr' ? `${h} h` : `${String(h).padStart(2, '0')}:00`),
    plural: (count, one, few, many) => { const rule = rules.select(count); return rule === 'one' ? one : rule === 'few' ? few : many; },
  };
}

export interface Words {
  title: string; skip: string; other: string; nav: Record<'tocnost' | 'krizanja' | 'ritam' | 'linije' | 'stajalista' | 'kako', string>; navLabel: string;
  numbers: string; loading: string; missing: string; retry: string; broken: string;
  hero: { h: string; trams(n: number): string; buses(n: number): string; bikes(n: number): string; lead(since: string, seen: string): string; quiet: string; old(time: string): string; map: string; open: string };
  late: {
    h(median: number): string; p(f: Format, median: number, early: number, late: number): string;
    figure: string; early: string; onTime: string; late: string; timetable: string; departures: string; share: string; before(min: number): string; after(min: number): string;
    hours: string; hoursNote(f: Format, early: [number, number], best: [number, number]): string; hour: string; median: string;
  };
  cross: { h(f: Format, hours: number): string; p(f: Format, high: number, name: string, wait: [number, number], passes: number): string; figure: string; list: string; name: string; wait: string; passes: string; total: string; map(name: string): string; perPass(f: Format, low: number, high: number): string };
  rhythm: { h(f: Format, workday: number, sunday: number | null): string; p: string; kind: Record<DayKind, string>; perDay(f: Format, n: number): string; arrivals: string };
  lines: { h(line: string): string; p(share: string): string; figure: string; line: string; middle: string; spread: string; late: string; seen: string; pick(line: string): string; chosen(line: string): string; facts(f: Format, seen: number, timetabled: number, early: number, late: number): string; days: string; day: string };
  stops: { h: string; p: string; label: string; none: string; towards(next: string): string; ends(names: string): string; platform(n: string): string; seen(f: Format, seen: number, timetabled: number): string; late(f: Format, median: number, p10: number, p90: number): string; dwell(low: number, high: number): string; results(n: number): string; lines: string };
  how: string;
  signal: { h: string; lead: string; line(line: string, headsign: string): string; steps: [string, string][]; read(ago: number): string; track(f: Format, at: number, length: number): string; plan(points: number, seconds: number, stop: string | null): string; draw: string; now: string; last: string; none: string; strip: string };
  accuracy: { h(f: Format, share: number, m: number, seconds: number): string; p: string; after(seconds: number): string; within(m: number): string; figure: string };
  self: {
    h: string; p: string; requests: string; frames: string; sources: string; cost: string; perDay: string; timetable(f: Format, version: string, published: string, until: string): string;
    days: string; daysNote(whole: number, all: number): string; whole: string; broken: string; sourcesHead: string; read(time: string): string; silent: string; names: Record<string, string>; at(time: string): string;
  };
  data: { h: string; files: [string, string][]; fileNote: string; method: string; notes(f: Format, unseen: number, days: number, from: string, to: string): [string, string][]; code: string; codeText: string; author: string; authorText: string };
}

const hr: Words = {
  title: 'Statistika · Kaj ima?', skip: 'Prijeđi na sadržaj', other: 'English', navLabel: 'Na ovoj stranici',
  nav: { tocnost: 'Točnost', krizanja: 'Križanja', ritam: 'Ritam dana', linije: 'Linije', stajalista: 'Stajališta', kako: 'Kako radi' },
  numbers: 'Brojke', loading: 'Učitavam…', missing: 'Podaci se trenutačno ne mogu učitati.', retry: 'Pokušaj ponovno', broken: 'dan s prekidom',
  hero: {
    h: 'Zagreb se upravo vozi',
    trams: (n) => (n % 10 === 1 && n % 100 !== 11 ? 'tramvaj' : 'tramvaja'), buses: (n) => (n % 10 === 1 && n % 100 !== 11 ? 'autobus' : 'autobusa'),
    bikes: (n) => (n % 10 === 1 && n % 100 !== 11 ? 'slobodan bicikl' : 'slobodnih bicikala'),
    lead: (since, seen) => `Kaj ima? svakih deset sekundi čita gdje su ZET-ova vozila i crta ih na karti. Od ${since} zabilježeno je ${seen} dolazaka tramvaja na stajališta. Ovo se iz njih vidi.`,
    quiet: 'Nijedno vozilo trenutačno ne javlja položaj.', old: (time) => `Novi položaji trenutačno ne stižu. Zadnji su od ${time}.`,
    map: 'Shema tramvajske mreže s tramvajima koji upravo voze', open: 'Otvori aplikaciju',
  },
  late: {
    h: (m) => (m <= -20 ? 'Tramvaji žure' : m < 20 ? 'Tramvaji se drže voznog reda' : 'Tramvaji kasne'),
    p: (f, m, early, late) => `Polovica tramvaja ode sa stajališta ${m < 0 ? `barem ${f.span(m)} prije` : `najranije ${f.span(m)} nakon`} vremena iz voznog reda. Najmanje ${f.percent(early)} ode više od minute ranije, a najmanje ${f.percent(late)} kasni više od pet minuta.${early > 0.25 ? ' Na stajalište se isplati doći minutu-dvije ranije.' : ''}`,
    figure: 'Koliko polasci odstupaju od voznog reda', early: 'više od minute ranije', onTime: 'po voznom redu', late: 'više od pet minuta kasnije', timetable: 'vozni red',
    departures: 'polazaka', share: 'udio polazaka', before: (m) => `${m} min ranije`, after: (m) => `${m} min kasnije`,
    hours: 'Srednje odstupanje po satu', hoursNote: (f, early, best) => `Najviše žure u ${early[0]} h (${f.span(early[1])} ranije), a voznom redu su najbliže u ${best[0]} h.`, hour: 'Sat', median: 'Srednje odstupanje',
  },
  cross: {
    h: (f, hours) => `Na križanjima svaki dan odstoje barem ${f.n(hours)} ${f.plural(hours, 'sat', 'sata', 'sati')}`,
    p: (f, high, name, wait, passes) => `Toliko zajedno stoje svi tramvaji dok se ne otvori put. GPS javlja položaj svakih 10 do 20 sekundi, pa je to najmanja moguća vrijednost; najveća je ${f.n(high)} ${f.plural(high, 'sat', 'sata', 'sati')}. Najduže se čeka na križanju ${name}: prosječno između ${wait[0]} i ${wait[1]} sekundi, ${f.n(passes)} puta na dan.`,
    figure: 'Gdje se stoji: veći krug, više sati na dan', list: 'Prosječno čekanje po prolasku', name: 'Križanje', wait: 'Čekanje', passes: 'Prolazaka na dan', total: 'Sati na dan',
    map: (name) => `Karta tramvajskih križanja. Najviše se čeka na križanju ${name}.`, perPass: (_f, low, high) => `${low}–${high} s`,
  },
  rhythm: {
    h: (_f, w, s) => (s === null || s === w ? `Najviše ih stiže oko ${w} sati` : `Radnim danom vrhunac je u ${w} sati, nedjeljom u ${s}`),
    p: 'Broj dolazaka tramvaja na sva stajališta, sat po sat, u prosječnom danu. Broje se samo tramvaji koji su javljali položaj.',
    kind: { workday: 'Radni dan', saturday: 'Subota', sunday: 'Nedjelja i praznik' }, perDay: (f, n) => `${f.n(n)} na dan`, arrivals: 'dolazaka',
  },
  lines: {
    h: (line) => `Najčešće kasni linija ${line}`, p: (share) => `Najmanje ${share} njezinih polazaka kasni više od pet minuta. Crta pokazuje raspon u kojem je osam od deset polazaka, a točka sredinu. Dodirni liniju za njezine dane.`,
    figure: 'Odstupanje od voznog reda po linijama', line: 'Linija', middle: 'Sredina', spread: 'Osam od deset', late: 'Kasni više od 5 min', seen: 'Viđeno na dan', pick: (l) => `Pokaži dane linije ${l}`, chosen: (l) => `Linija ${l}`,
    facts: (f, seen, all, early, late) => `Na dan u prosjeku ${f.n(seen)} viđenih dolazaka od ${f.n(all)} u voznom redu. Najmanje ${f.percent(early)} polazaka je više od minute ranije, a ${f.percent(late)} više od pet minuta kasnije.`,
    days: 'Srednje odstupanje, dan po dan', day: 'Dan',
  },
  stops: {
    h: 'Tvoje stajalište', p: 'Upiši ime tramvajskog stajališta.', label: 'Stajalište', none: 'Nema tramvajskog stajališta s tim imenom.', towards: (next) => `Sljedeće stajalište: ${next}`, ends: (names) => `Smjer ${names}`, platform: (n) => `peron ${n}`,
    seen: (f, seen, all) => `${f.n(seen)} viđenih tramvaja na dan, ${f.n(all)} u voznom redu`, late: (f, m, a, b) => `Srednji polazak ${Math.round(m) === 0 ? 'je točno po voznom redu' : `je ${f.span(m)} ${m < 0 ? 'ranije' : 'kasnije'}`}; osam od deset između ${f.signed(a)} i ${f.signed(b)}`,
    dwell: (a, b) => `Stoje prosječno ${a} do ${b} sekundi`, results: (n) => `Rezultata: ${n}`, lines: 'Linije',
  },
  how: 'Kako to radi',
  signal: {
    h: 'Od signala do karte', lead: 'ZET javlja položaj vozila tek svakih 10 do 20 sekundi. Da tramvaj na karti ne bi skakao, aplikacija računa gdje je između dva javljanja. Ovo je jedan pravi tramvaj, upravo sada.',
    line: (line, to) => `Linija ${line}, smjer ${to}`, strip: 'Tračnica ispred tramvaja, izravnana',
    steps: [['Signal', ''], ['Tračnica', ''], ['Plan', ''], ['Crtanje', '']],
    read: (s) => `Tramvaj se zadnji put javio prije ${s} s.`, track: (f, at, length) => `GPS promaši za nekoliko metara, pa poslužitelj svaki položaj vraća na tračnicu. Ovaj je na ${f.n(at)}. metru od ${f.n(length)}.`,
    plan: (n, s, stop) => `Poslužitelj računa kretanje za sljedećih ${s} s${stop ? `, sa stajanjem na stajalištu ${stop}` : ''}, i šalje ga kao ${n} ${n % 10 === 1 && n !== 11 ? 'točku' : n % 10 >= 2 && n % 10 <= 4 && (n < 12 || n > 14) ? 'točke' : 'točaka'}.`,
    draw: 'Tvoj uređaj iz toga crta gladak pomak, na svako osvježenje zaslona.', now: 'ovdje ga crtamo', last: 'zadnje javljanje', none: 'Trenutačno nema tramvaja s kojim bi se to pokazalo.',
  },
  accuracy: {
    h: (f, share, m, s) => `Nakon ${s} sekundi ${f.percent(share)} tramvaja je unutar ${m} metara`, p: 'Svaki izračunati položaj uspoređuje se s onim što tramvaj poslije stvarno javi. Ovoliko ih je bilo blizu.',
    after: (s) => `nakon ${s} s`, within: (m) => `do ${m} m`, figure: 'Udio položaja unutar zadane udaljenosti',
  },
  self: {
    h: 'Radi sam, za 0 € na mjesec', p: 'Nema poslužitelja koji netko održava. Sve radi u besplatnom planu Cloudflarea: aplikacija sama prati novi vozni red, sama ga ugradi i sama javi ako nešto ne može.',
    requests: 'upita ZET-u', frames: 'novih stanja svih vozila', sources: 'dohvata ostalih izvora uspjelo', cost: 'računa za poslužitelj', perDay: 'na dan',
    timetable: (_f, v, published, until) => `U upotrebi je ZET-ov vozni red br. ${v}, objavljen ${published}. Polasci su izračunati do ${until}.`,
    days: 'Dani mjerenja', daysNote: (whole, all) => `${whole} od ${all} dana izmjereno je bez prekida. Dani s prekidom su prazni kvadrati i ne ulaze u prosjeke.`, whole: 'cijeli dan', broken: 'dan s prekidom',
    sourcesHead: 'Izvori', read: (t) => `pročitano u ${t}`, silent: 'trenutačno ne odgovara', at: (t) => `Stanje u ${t}.`,
    names: {
      prometnice: 'Zatvorene prometnice, Grad Zagreb', 'dhmz-now': 'Trenutačno vrijeme, DHMZ', 'dhmz-forecast': 'Prognoza, DHMZ', 'dhmz-cap': 'Upozorenja na vrijeme, DHMZ', emsc: 'Potresi, EMSC', glasnik: 'Službeni glasnik Grada Zagreba',
      'ckan-geo': 'Otvoreni podaci Grada Zagreba', dogadanja: 'Događanja', 'kultura-zg': 'Kulturni program', programi: 'Program knjižnica, KGZ', 'dhmz-hourly': 'Prognoza po satima, DHMZ', 'dhmz-radar': 'Radar, DHMZ', 'dhmz-bio': 'Biometeorologija, DHMZ', 'dhmz-waves': 'Toplinski i hladni valovi, DHMZ',
    },
  },
  data: {
    h: 'Podaci', files: [['Sve brojke s ove stranice', '/api/statistika'], ['Rad aplikacije, dan po dan', '/api/statistika/aplikacija'], ['Naučene brzine', '/api/statistika/model'], ['Trenutačno stanje', '/api/statistika/sada']], fileNote: 'Datoteka jednog dana, sa svim linijama, stajalištima i križanjima:',
    method: 'Kako je mjereno',
    notes: (f, unseen, days, from, to) => [
      ['Što se broji', `Dolasci tramvaja na stajališta iz ZET-ovih javnih podataka o položaju vozila. Stajališta autobusa se ne mjere.`],
      ['Prosjeci', `${days} ${f.plural(days, 'cijeli dan', 'cijela dana', 'cijelih dana')}, od ${from} do ${to}. Dan je cijeli kad je između 5 i 23 h praćeno barem 95 % vremena.`],
      ['Tramvaji kojih nema', `U ZET-ovim podacima nedostaje ${f.percent(unseen)} dolazaka iz voznog reda, i to cijelim vožnjama. Ne vidi se jesu li ti tramvaji vozili bez signala ili nisu vozili, pa ovdje nema tvrdnji o propuštenim polascima ni o razmacima između tramvaja.`],
      ['Odstupanje od voznog reda', 'Uspoređuje se isti polazak u voznom redu i na ulici, samo kad je stvarni polazak poznat na minutu. Provjereno je sa ZET-ovom vlastitom procjenom: na 5.872 ista polaska 20. prosinca 2026. podudaranje je 0,92 od 1.'],
      ['Čekanje na križanju', 'Vrijeme koje tramvaj provede stojeći pred križanjem. Između dva GPS javljanja ne vidi se kad je točno stao i krenuo, pa svaka vrijednost ima najmanju i najveću moguću.'],
    ],
    code: 'Izvorni kod', codeText: 'Sve je javno, od računanja položaja do ove stranice.', author: 'Matija Radeljak', authorText: 'Aplikaciju smišlja, izrađuje i održava jedna osoba, u Zagrebu.',
  },
};

const en: Words = {
  title: 'Statistics · Kaj ima?', skip: 'Skip to content', other: 'Hrvatski', navLabel: 'On this page',
  nav: { tocnost: 'Punctuality', krizanja: 'Crossings', ritam: 'Daily rhythm', linije: 'Lines', stajalista: 'Stops', kako: 'How it works' },
  numbers: 'Figures', loading: 'Loading…', missing: 'The data can’t be loaded right now.', retry: 'Try again', broken: 'day with a gap',
  hero: {
    h: 'Zagreb is on the move', trams: (n) => (n === 1 ? 'tram' : 'trams'), buses: (n) => (n === 1 ? 'bus' : 'buses'), bikes: (n) => (n === 1 ? 'bike to rent' : 'bikes to rent'),
    lead: (since, seen) => `Every ten seconds, Kaj ima? reads where ZET’s vehicles are and draws them on a map. Since ${since} it has recorded ${seen} trams arriving at stops. Here is what they show.`,
    quiet: 'No vehicle is reporting its position right now.', old: (time) => `No new positions are coming in right now. The last ones are from ${time}.`,
    map: 'Diagram of the tram network with the trams running right now', open: 'Open the app',
  },
  late: {
    h: (m) => (m <= -20 ? 'Trams run early' : m < 20 ? 'Trams keep to the timetable' : 'Trams run late'),
    p: (f, m, early, late) => `Half of all trams leave a stop ${m < 0 ? `at least ${f.span(m)} before` : `${f.span(m)} or more after`} the time in the timetable. At least ${f.percent(early)} leave more than a minute early, and at least ${f.percent(late)} run more than five minutes late.${early > 0.25 ? ' It pays to be at the stop a minute or two ahead.' : ''}`,
    figure: 'How far departures are from the timetable', early: 'over a minute early', onTime: 'on time', late: 'over five minutes late', timetable: 'timetable',
    departures: 'departures', share: 'share of departures', before: (m) => `${m} min early`, after: (m) => `${m} min late`,
    hours: 'Middle value by hour', hoursNote: (f, early, best) => `They run furthest ahead at ${f.hour(early[0])} (${f.span(early[1])} early) and are closest to the timetable at ${f.hour(best[0])}.`, hour: 'Hour', median: 'Middle value',
  },
  cross: {
    h: (f, hours) => `Trams stand at crossings for at least ${f.n(hours)} hours a day`,
    p: (f, high, name, wait, passes) => `That is all trams together, waiting for the way to clear. GPS reports a position every 10 to 20 seconds, so this is the lowest possible value; the highest is ${f.n(high)} hours. The longest wait is at ${name}: between ${wait[0]} and ${wait[1]} seconds on average, ${f.n(passes)} times a day.`,
    figure: 'Where trams stand: a larger circle means more hours a day', list: 'Average wait per passage', name: 'Crossing', wait: 'Wait', passes: 'Passages a day', total: 'Hours a day',
    map: (name) => `Map of tram crossings. The longest waits are at ${name}.`, perPass: (_f, low, high) => `${low}–${high} s`,
  },
  rhythm: {
    h: (f, w, s) => (s === null || s === w ? `Most trams arrive around ${f.hour(w)}` : `Workdays peak at ${f.hour(w)}, Sundays at ${f.hour(s)}`),
    p: 'Trams arriving at all stops, hour by hour, on an average day. Only trams that reported their position are counted.',
    kind: { workday: 'Workday', saturday: 'Saturday', sunday: 'Sunday and holiday' }, perDay: (f, n) => `${f.n(n)} a day`, arrivals: 'arrivals',
  },
  lines: {
    h: (line) => `Line ${line} is late most often`, p: (share) => `At least ${share} of its departures are more than five minutes late. The bar shows the range eight in ten departures fall in, the dot the middle. Tap a line to see its days.`,
    figure: 'Distance from the timetable by line', line: 'Line', middle: 'Middle', spread: 'Eight in ten', late: 'Over 5 min late', seen: 'Seen a day', pick: (l) => `Show the days of line ${l}`, chosen: (l) => `Line ${l}`,
    facts: (f, seen, all, early, late) => `On average ${f.n(seen)} arrivals seen a day, of ${f.n(all)} in the timetable. At least ${f.percent(early)} of departures are more than a minute early and ${f.percent(late)} more than five minutes late.`,
    days: 'Middle value, day by day', day: 'Day',
  },
  stops: {
    h: 'Your stop', p: 'Type the name of a tram stop.', label: 'Stop', none: 'There is no tram stop with that name.', towards: (next) => `Next stop: ${next}`, ends: (names) => `To ${names}`, platform: (n) => `platform ${n}`,
    seen: (f, seen, all) => `${f.n(seen)} trams seen a day, ${f.n(all)} in the timetable`, late: (f, m, a, b) => `The middle departure is ${Math.round(m) === 0 ? 'exactly on time' : `${f.span(m)} ${m < 0 ? 'early' : 'late'}`}; eight in ten between ${f.signed(a)} and ${f.signed(b)}`,
    dwell: (a, b) => `They stand for ${a} to ${b} seconds on average`, results: (n) => `Results: ${n}`, lines: 'Lines',
  },
  how: 'How it works',
  signal: {
    h: 'From signal to map', lead: 'ZET reports a vehicle’s position only every 10 to 20 seconds. To keep trams on the map from jumping, the app works out where they are in between. This is one real tram, right now.',
    line: (line, to) => `Line ${line} to ${to}`, strip: 'The track ahead of the tram, straightened',
    steps: [['Signal', ''], ['Track', ''], ['Plan', ''], ['Drawing', '']],
    read: (s) => `The tram last reported ${s} s ago.`, track: (f, at, length) => `GPS misses by a few metres, so the server puts every position back on the track. This one is ${f.n(at)} m along a line of ${f.n(length)} m.`,
    plan: (n, s, stop) => `The server works out its movement for the next ${s} s${stop ? `, including a halt at ${stop}` : ''}, and sends it as ${n} points.`,
    draw: 'Your device turns that into smooth motion, on every screen refresh.', now: 'where we draw it', last: 'last report', none: 'There is no tram to show this with right now.',
  },
  accuracy: {
    h: (f, share, m, s) => `After ${s} seconds, ${f.percent(share)} of trams are within ${m} metres`, p: 'Every calculated position is compared with what the tram later really reports. This is how many were close.',
    after: (s) => `after ${s} s`, within: (m) => `within ${m} m`, figure: 'Share of positions within a given distance',
  },
  self: {
    h: 'Runs by itself, for €0 a month', p: 'There is no server for anyone to look after. Everything runs on Cloudflare’s free plan: the app watches for a new timetable, builds it in, and writes when something is beyond it.',
    requests: 'requests to ZET', frames: 'new states of all vehicles', sources: 'of other sources’ fetches worked', cost: 'server bill', perDay: 'a day',
    timetable: (_f, v, published, until) => `ZET’s timetable no. ${v}, published on ${published}, is in use. Departures are worked out until ${until}.`,
    days: 'Days measured', daysNote: (whole, all) => `${whole} of ${all} days were measured without a gap. Days with a gap are empty squares and stay out of the averages.`, whole: 'whole day', broken: 'day with a gap',
    sourcesHead: 'Sources', read: (t) => `read at ${t}`, silent: 'not answering right now', at: (t) => `As of ${t}.`,
    names: {
      prometnice: 'Road closures, City of Zagreb', 'dhmz-now': 'Current weather, DHMZ', 'dhmz-forecast': 'Forecast, DHMZ', 'dhmz-cap': 'Weather warnings, DHMZ', emsc: 'Earthquakes, EMSC', glasnik: 'Official Gazette of the City of Zagreb',
      'ckan-geo': 'City of Zagreb open data', dogadanja: 'Events', 'kultura-zg': 'Culture programme', programi: 'Library programme, KGZ', 'dhmz-hourly': 'Hourly forecast, DHMZ', 'dhmz-radar': 'Radar, DHMZ', 'dhmz-bio': 'Biometeorology, DHMZ', 'dhmz-waves': 'Heat and cold waves, DHMZ',
    },
  },
  data: {
    h: 'Data', files: [['Every number on this page', '/api/statistika'], ['How the app did, day by day', '/api/statistika/aplikacija'], ['Learned speeds', '/api/statistika/model'], ['Current state', '/api/statistika/sada']], fileNote: 'One day’s file, with every line, stop and crossing:',
    method: 'How it was measured',
    notes: (f, unseen, days, from, to) => [
      ['What is counted', 'Trams arriving at stops, from ZET’s public data on vehicle positions. Bus stops are not measured.'],
      ['Averages', `${days} whole ${days === 1 ? 'day' : 'days'}, from ${from} to ${to}. A day is whole when at least 95% of the time between 05:00 and 23:00 was watched.`],
      ['Trams that are missing', `ZET’s data lacks ${f.percent(unseen)} of the arrivals in the timetable, whole runs at a time. It doesn’t show whether those trams ran without a signal or didn’t run, so this page says nothing about missed departures or the gaps between trams.`],
      ['Distance from the timetable', 'The same departure is compared in the timetable and on the street, only when the real departure is known to the minute. It was checked against ZET’s own estimate: across 5,872 identical departures on 20 December 2026 the correlation is 0.92.'],
      ['Waiting at a crossing', 'The time a tram spends standing in front of a crossing. Between two GPS reports nobody can see when exactly it stopped and left, so every value has a lowest and a highest possible one.'],
    ],
    code: 'Source code', codeText: 'All of it is public, from the position engine to this page.', author: 'Matija Radeljak', authorText: 'One person in Zagreb designs, builds and maintains the app.',
  },
};

export const WORDS: Record<Lang, Words> = { hr, en };
