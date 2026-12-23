// The sentences of the page's later parts, in both languages: speeds, days, the engine, visits and the code. Like in
// words.ts, a heading that states a finding is made from its numbers.
import type { Format, Lang } from './words';

export type Chapter = 'grad' | 'kako' | 'posjeti' | 'kod';
export interface More {
  chapters: Record<Chapter, { name: string; h: string }>;
  pause: string; play: string;
  totals: { arrivals: string; passes: string; lines(n: number): string; platforms(n: number): string; days(n: number): string };
  week: { figure: string; days: string[]; note: string; key: [string, string, string] };
  crossHours: { figure: string; note(hour: string): string };
  crossing: { nav: string; h(name: string, side: string): string; one(name: string): string; side(street: string | null, compass: string): string; pick: string; figure: string; low: string; high: string; sides: string; lines: string; hours: string; few: string; passes(f: Format, n: number): string; note(f: Format, days: number): string };
  centre: { nav: string; h(f: Format, n: number, min: number): string; p(a: string, b: string, day: string, time: string): string; figure: string; read: string; hint: string; pick(line: string): string; pickLabel: string; towards(stop: string): string; line(f: Format, line: string, n: number): string; tram(f: Format, line: string, from: string, to: string, at: string, sec: number, metres: number): string };
  speed: { nav: string; h(f: Format, kmh: number): string; p(f: Format, stretches: number, passages: number): string; figure: string; map: string; slow: string; fast: string; near(a: string, b: string): string; at(name: string): string; passages(f: Format, n: number): string; stretch: string; key(from: number | null, to: number | null): string };
  ranks: { figure: string; busy: string; early: string; late: string; stand: string; perDay(f: Format, n: number): string };
  days: { nav: string; h(f: Format, best: string, n: number): string; p: string; seen: string; middle: string; wait: string; covered: string; day: string; broken: string };
  vitals: { age: string; planned: string; answer: string; size: string; note: string };
  path: { nav: string; h: string; p: string; steps(f: Format, d: { asked: number; frames: number; corrected: number; seen: number }): [string, string, string][] };
  off: { nav: string; h(f: Format, m: number, s: number): string; p(f: Format, ahead: number | null, behind: number | null): string; after(s: number): string; within(m: number): string; figure: string; mean: string; trend(s: number): string; graded(f: Format, n: number): string };
  learn: { nav: string; h: string; p: string; stretches: string; stands: string; crossings: string; corrections: string; names: Record<string, [string, string]>; perDay: string; what: string };
  watch: { nav: string; h(f: Format, share: number): string; p(f: Format, asked: number): string; figure: string; frames(f: Format, n: number): string; none: string; asked: string; newer: string; failed: string; daily: string };
  sources: { nav: string; h(live: number, all: number): string; p: string; asked(f: Format, n: number): string; ok(share: string): string; spark(name: string): string; read(time: string): string; silent: string; names: Record<string, string> };
  self: { nav: string; h: string; p: string; checks: string; at(time: string): string; live(f: Format, s: number): string; trips(f: Format, total: number, unknown: number): string; until(day: string): string; sources(live: number, all: number): string; db: string; dbFull: string; stored(used: string, free: string): string; storedName: string; fine: string; problems(n: number): string; renewals: string; renewalNote: string; version(v: string): string; days: string };
  visits: { nav: string; h(f: Format, n: number): string; none(since: string): string; p(since: string): string; before(from: string, to: string, n: string): string; days: string; hours: string; pages: string; opened: string; used: string; names: Record<string, string>; counted: string };
  traffic: { nav: string; h(f: Format, n: number, days: number): string; p: string; days: string; countries: string; others: string; requests: string; visits: string; bytes: string; cpu(f: Format, usual: number, slow: number): string; day: string };
  limits: { cost: string; stored: string; nav: string; h(share: string): string; p: string; names: Record<string, string>; of(used: string, free: string): string; trend: string; day: string };
  code: { nav: string; h(f: Format, commits: number, since: string): string; hShort: string; p: string; weeks: string; week(day: string): string; changes: string; lines: string; parts: Record<string, string>; files(f: Format, n: number): string; tests(share: string): string };
}

const many = (n: number, one: string, few: string, rest: string): string => (n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? few : rest);

const hr: More = {
  chapters: {
    grad: { name: 'Grad', h: 'Što tramvaji pokazuju o gradu' }, kako: { name: 'Kako radi', h: 'Kako aplikacija radi' },
    posjeti: { name: 'Posjeti', h: 'Koliko se ovo koristi' }, kod: { name: 'Kod i podaci', h: 'Sve je otvoreno' },
  },
  pause: 'Zaustavi tramvaje', play: 'Pokreni tramvaje',
  totals: { arrivals: 'dolazaka na stajališta', passes: 'prolazaka kroz križanja', lines: (n) => many(n, 'linija', 'linije', 'linija'), platforms: (n) => many(n, 'peron', 'perona', 'perona'), days: (n) => many(n, 'dan mjerenja', 'dana mjerenja', 'dana mjerenja') },
  week: { figure: 'Kad žure, a kad kasne', days: ['pon', 'uto', 'sri', 'čet', 'pet', 'sub', 'ned'], note: 'Srednje odstupanje za svaki dan u tjednu i svaki sat. Prazna polja su sati s premalo tramvaja.', key: ['ranije', 'po voznom redu', 'kasnije'] },
  crossHours: { figure: 'Koliko svi zajedno stoje, sat po sat', note: (hour) => `Najviše se stoji oko ${hour}. Stupac ide od najmanje do najveće moguće vrijednosti, u satima stajanja unutar jednog sata.` },
  crossing: {
    nav: 'Jedno križanje', h: (name, side) => `${name}: najdulje čeka tko dolazi ${side}`, one: (name) => name, side: (street, c) => `${({ N: 'sa sjevera', NE: 'sa sjeveroistoka', E: 's istoka', SE: 's jugoistoka', S: 's juga', SW: 's jugozapada', W: 'sa zapada', NW: 'sa sjeverozapada' } as Record<string, string>)[c] ?? c}${street ? ` (${street})` : ''}`,
    pick: 'Odaberi križanje', figure: 'Što je krak dulji, čeka se dulje', low: 'najmanje', high: 'najviše', sides: 'Odakle dolaze', lines: 'Koje linije najviše gube', hours: 'Prosječno čekanje po satu', few: 'premalo prolazaka', passes: (f, n) => `${f.n(n)} na dan`, note: (f, days) => `Prosjek ${f.n(days)} cijelih dana. Između dva javljanja ne vidi se kad je tramvaj točno stao i krenuo, pa svaka vrijednost ima najmanju i najveću moguću.`,
  },
  centre: {
    nav: 'Kroz centar', h: (f, n, min) => `${f.n(n)} prolazaka u ${f.n(min)} minuta`, p: (a, b, day, time) => `Svi tramvaji između stajališta ${a} i ${b}, ${day} od ${time}. Svaka je crta jedan tramvaj.`,
    figure: 'Vrijeme vodoravno, put okomito', read: 'Strma crta je brza vožnja, a vodoravna stajanje. Gdje su crte blizu, tramvaji idu jedan za drugim. Gdje se križaju, mimoilaze se.', hint: 'Odaberi liniju ili prijeđi preko crte.', pick: (line) => `Istakni liniju ${line}`, pickLabel: 'Linije na slici', towards: (stop) => `prema stajalištu ${stop}`,
    line: (f, line, n) => `Linija ${line}: ${f.n(n)} ${many(n, 'prolazak', 'prolaska', 'prolazaka')}.`, tram: (f, line, from, to, at, sec, metres) => `Linija ${line}, ${from} – ${to}, od ${at}: ${f.n(Math.round(metres / 100) / 10)} km za ${f.span(sec)}, prosječno ${f.n(Math.round((36 * metres) / sec) / 10)} km/h sa stajanjima.`,
  },
  speed: {
    nav: 'Brzina', h: (f, kmh) => `Između stajanja tramvaj vozi ${f.n(kmh)} km/h`,
    p: (f, n, passages) => `Aplikacija mjeri koliko tramvaju treba za svaki dio pruge kad ne stoji. Dosad je naučila ${f.n(n)} ${many(n, 'dionicu', 'dionice', 'dionica')} iz ${f.n(passages)} ${many(passages, 'prolaska', 'prolaska', 'prolazaka')}. Što je crta jača, vožnja je sporija.`,
    figure: 'Brzina po dionicama', map: 'Karta tramvajskih pruga obojenih po brzini vožnje', slow: 'Najsporije dionice', fast: 'Najbrže dionice',
    near: (a, b) => `${a} – ${b}`, at: (name) => `kod stajališta ${name}`, passages: (f, n) => `${f.n(n)} ${many(n, 'prolazak', 'prolaska', 'prolazaka')}`, stretch: 'Dionica',
    key: (from, to) => (from === null ? `do ${to} km/h` : to === null ? `iznad ${from}` : `${from}–${to}`),
  },
  ranks: { figure: 'Stajališta koja odskaču', busy: 'Najprometnija', early: 'Najviše žure', late: 'Najviše kasne', stand: 'Najdulje stoje', perDay: (f, n) => `${f.n(n)} na dan` },
  days: {
    nav: 'Dan po dan', h: (f, best, n) => `Najviše dolazaka bilo je ${best}: ${f.n(n)}`, p: 'Svaki dan od početka mjerenja. Dani s prekidom ostaju prazni, osim u broju dolazaka.',
    seen: 'Zabilježeni dolasci', middle: 'Srednje odstupanje od voznog reda', wait: 'Najmanje sati stajanja na križanjima', covered: 'Udio voznog reda koji se vidio', day: 'Dan', broken: 'dan s prekidom',
  },
  vitals: { age: 'staro najnovije stanje', planned: 'vozila s planom kretanja', answer: 'odgovor poslužitelja', size: 'jedno stanje cijelog grada', note: 'Izmjereno upravo sada, u tvom pregledniku.' },
  path: {
    nav: 'Put podatka', h: 'Od pitanja ZET-u do karte', p: 'Jedan prosječan dan, od prvog upita do onoga što vidiš.',
    steps: (f, d) => [
      [f.n(d.asked), 'puta aplikacija pita ZET', 'Svakih deset sekundi, danju i noću.'],
      [f.n(d.frames), 'novih stanja svih vozila', 'Ostali odgovori ponavljaju već poznato.'],
      [f.n(d.corrected), 'ispravaka plana', 'Tramvaj ne prolazi kroz onaj ispred sebe, a na križanju čeka kao i u stvarnosti.'],
      [f.n(d.seen), 'dolazaka na stajališta', 'Svaki s vremenom, linijom i odstupanjem od voznog reda.'],
    ],
  },
  off: {
    nav: 'Preciznost', h: (f, m, s) => `Nakon ${s} sekundi promaši za ${f.n(m)} m`,
    p: (f, ahead, behind) => `Aplikacija zapamti gdje je nacrtala tramvaj, pa to usporedi s onim što on poslije javi. Tako sama sebe ocjenjuje cijeli dan.${ahead !== null && behind !== null ? ` Više od 50 m ispred stvarnog bude u ${f.percent(ahead)} slučajeva, a toliko iza u ${f.percent(behind)}.` : ''}`,
    after: (s) => `nakon ${s} s`, within: (m) => `do ${m} m`, figure: 'Udio položaja unutar zadane udaljenosti', mean: 'prosjek', trend: (s) => `Prosječna pogreška nakon ${s} s, dan po dan`, graded: (f, n) => `Iz ${f.round(n)} usporedbi.`,
  },
  learn: {
    nav: 'Učenje', h: 'Uči iz svake vožnje', p: 'Iz toga koliko tramvaji stvarno voze i stoje nastaje plan za sljedeću minutu. Kad stvarnost odstupi, plan se ispravi.',
    stretches: 'prolazaka po dionicama pruge', stands: 'stajanja na stajalištima', crossings: 'prolazaka kroz križanja', corrections: 'Što se u planu ispravlja', perDay: 'na dan', what: 'Ispravak',
    names: {
      'order/established': ['Tko je iza koga', 'Dva tramvaja na istoj tračnici dobiju redoslijed.'],
      'order/dropped': ['Redoslijed prestaje', 'Putevi im se razdvoje ili jedan prestane javljati položaj.'],
      'order/hold': ['Čeka tramvaj ispred', 'Plan se skrati da tramvaj ne prođe kroz prethodni.'],
      'order/push': ['Prethodni se pomakne', 'Tramvaj iza je javio dalje nego što bi onaj ispred smio biti.'],
      'order/concession': ['Zamjena na stajalištu', 'Tri javljanja zaredom pokažu drukčiji redoslijed.'],
      'order/swap': ['Zamijenjen redoslijed', 'Potvrđeno je da je jedan tramvaj ispred drugoga.'],
      'plan/floor': ['Bez vožnje unatrag', 'GPS je pokazao malo iza nacrtanog, pa tramvaj pričeka umjesto da se vrati.'],
      'plan/junction_wait': ['Stajanje na križanju', 'U plan ulazi čekanje ondje gdje tramvaji doista stoje.'],
      'plan/stand_fix': ['Još stoji na stajalištu', 'Tramvaj ostaje na stajalištu dok ne javi da je krenuo.'],
      'plan/eta_bound_skipped': ['Preuranjen odlazak', 'ZET tvrdi da je tramvaj otišao, a položaj kaže da nije.'],
    },
  },
  watch: {
    nav: 'Praćenje', h: (f, share) => `ZET je odgovorio na ${f.n(Math.floor(share * 1000) / 10)} % upita`, p: (f, asked) => `Oko ${f.n(asked)} upita na dan. Svako polje je jedan sat: što je punije, više je novih stanja stiglo. Prazna polja su rupe u praćenju.`,
    figure: 'Nova stanja vozila, sat po sat', frames: (f, n) => `${f.n(n)} novih stanja`, none: 'bez podataka', asked: 'Upita', newer: 'Novih stanja', failed: 'Bez odgovora', daily: 'Brojke po danu',
  },
  sources: {
    nav: 'Izvori', h: (live, all) => (live === all ? `Svih ${all} izvora odgovara` : `Odgovara ${live} od ${all} izvora`), p: 'Osim tramvaja aplikacija čita vrijeme, potrese, zatvorene ulice, događanja i još ponešto. Svaki izvor čita kad njegova kopija zastari.',
    asked: (f, n) => `${f.n(n)} ${many(n, 'dohvat', 'dohvata', 'dohvata')} na dan`, ok: (share) => `${share} uspjelo`, spark: (name) => `${name}: udio uspjelih dohvata po danu`, read: (t) => `pročitano u ${t}`, silent: 'trenutačno ne odgovara',
    names: {
      prometnice: 'Zatvorene prometnice, Grad Zagreb', 'dhmz-now': 'Trenutačno vrijeme, DHMZ', 'dhmz-forecast': 'Prognoza, DHMZ', 'dhmz-cap': 'Upozorenja na vrijeme, DHMZ', emsc: 'Potresi, EMSC', glasnik: 'Službeni glasnik Grada Zagreba',
      'ckan-geo': 'Otvoreni podaci Grada Zagreba', dogadanja: 'Događanja', 'kultura-zg': 'Kulturni program', programi: 'Program knjižnica, KGZ', 'dhmz-hourly': 'Prognoza po satima, DHMZ', 'dhmz-radar': 'Radar, DHMZ', 'dhmz-bio': 'Biometeorologija, DHMZ', 'dhmz-waves': 'Toplinski i hladni valovi, DHMZ',
    },
  },
  self: {
    nav: 'Stanje', h: 'Stanje podataka i pohrane', p: 'Što aplikacija upravo zna o podacima na kojima stoji, i vozni redovi koje je dosad koristila.',
    checks: 'Zadnja provjera', at: (t) => `Stanje u ${t}.`, live: (f, s) => `Najnoviji položaji vozila stari su ${f.span(s)}.`, trips: (f, total, unknown) => (unknown ? `Od ${f.n(total)} vožnji na cesti vozni red ne prepoznaje ${f.n(unknown)}.` : `Vozni red prepoznaje svih ${f.n(total)} vožnji na cesti.`),
    until: (day) => `Polasci su izračunati do ${day}.`, sources: (live, all) => `Odgovara ${live} od ${all} izvora.`, db: 'Baza je unutar besplatne dnevne granice.', dbFull: 'Baza je potrošila besplatnu dnevnu granicu i nastavlja u 1 h.',
    stored: (used, free) => `${used} od ${free} GB`, storedName: 'Zauzeto u besplatnoj pohrani', fine: 'Nema otvorenih problema.', problems: (n) => `Otvorenih problema: ${n}.`,
    renewals: 'Preuzeti vozni redovi', renewalNote: 'ZET ga mijenja otprilike svaki tjedan. Novi ostaje samo ako po njemu ne prepoznaje manje vozila nego dotad.', version: (v) => `br. ${v}`, days: 'Dani mjerenja',
  },
  visits: {
    nav: 'Otvaranja', h: (f, n) => `Stranice su otvorene ${f.n(n)} ${many(n, 'put', 'puta', 'puta')}`, none: (since) => `Otvaranja se objavljuju od ${since}`,
    p: () => 'Broji se samo da je stranica bila otvorena barem deset sekundi i je li na njoj nešto dodirnuto. Ne zna se tko, odakle ni s kojeg uređaja.',
    before: (from, to, n) => `Od ${from} do ${to} bilo ih je oko ${n}.`, days: 'Otvaranja po danu', hours: 'U koje doba dana', pages: 'Po stranicama', opened: 'otvaranja', used: 'dodirnuto',
    names: { dashboard: 'Aplikacija', about: 'O aplikaciji', statistika: 'Statistika', snimka: 'Snimka', proposal: 'Prijava', sources: 'Izvori', privacy: 'Privatnost', accessibility: 'Pristupačnost' }, counted: 'Kako se broji',
  },
  traffic: {
    nav: 'Promet', h: (f, n, days) => `${f.round(n)} zahtjeva u ${f.n(days)} ${many(days, 'dan', 'dana', 'dana')}`, p: 'Ovako promet vidi Cloudflare, na čijoj mreži aplikacija radi. U tome su i roboti i provjere tijekom izrade (one iz Austrije), a jedno otvaranje aplikacije šalje više desetaka zahtjeva.',
    days: 'Zahtjevi po danu', countries: 'Odakle stižu', others: 'Ostale zemlje', requests: 'zahtjeva', visits: 'dolazaka na stranicu', bytes: 'poslano podataka', cpu: (f, usual, slow) => `Za jedan zahtjev poslužitelju obično treba ${f.n(usual)} ms rada, a najsporijem od sto ${f.n(slow)} ms.`, day: 'Dan',
  },
  limits: {
    cost: 'mjesečni trošak poslužitelja i pohrane', stored: 'zauzeto od 10 GB pohrane', nav: 'Trošak i granice', h: (share) => `Prosječan dan potroši do ${share} granice`, p: 'Besplatni plan svakoj vrsti rada daje dnevnu granicu. Ovdje je prosječan dan i dan kad se koristilo najviše.',
    names: { workerRequests: 'Zahtjevi poslužitelju', doRequests: 'Pozivi objekata', doGbSeconds: 'Rad u memoriji, GB-s', rowsRead: 'Pročitani redci baze', rowsWritten: 'Zapisani redci baze', r2Writes: 'Zapisi u pohranu', r2Reads: 'Čitanja iz pohrane' },
    of: (used, free) => `${used} od ${free}`, trend: 'Pročitani redci baze, dan po dan', day: 'Dan',
  },
  code: {
    nav: 'Kod', h: (f, commits, since) => `${f.n(commits)} izmjena od ${since}`, hShort: 'Kod je javan', p: 'Cijela aplikacija, od čitanja ZET-ovih podataka do ove stranice, u jednom je javnom repozitoriju. Svaka izmjena prolazi testove prije objave.',
    weeks: 'Izmjene po tjednu', week: (day) => `tjedan od ${day}`, changes: 'izmjena', lines: 'Redaka koda', parts: { tests: 'Testovi', app: 'Aplikacija u pregledniku', scripts: 'Priprema podataka', worker: 'Poslužitelj', shared: 'Zajednički izračuni' },
    files: (f, n) => `${f.n(n)} datoteka`, tests: (share) => `${share} koda su testovi: provjeravaju ostatak prije svake objave.`,
  },
};

const en: More = {
  chapters: {
    grad: { name: 'The city', h: 'What trams show about the city' }, kako: { name: 'How it works', h: 'How the app works' },
    posjeti: { name: 'Visits', h: 'How much this is used' }, kod: { name: 'Code and data', h: 'Everything is open' },
  },
  pause: 'Pause the trams', play: 'Run the trams',
  totals: { arrivals: 'arrivals at stops', passes: 'passages through crossings', lines: (n) => (n === 1 ? 'line' : 'lines'), platforms: (n) => (n === 1 ? 'platform' : 'platforms'), days: (n) => (n === 1 ? 'day measured' : 'days measured') },
  week: { figure: 'When they run early and when late', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], note: 'The middle value for every weekday and hour. Empty cells are hours with too few trams.', key: ['early', 'on time', 'late'] },
  crossHours: { figure: 'How long all of them stand, hour by hour', note: (hour) => `They stand the most around ${hour}. A column runs from the lowest to the highest possible value, in hours of standing within one hour.` },
  crossing: {
    nav: 'One crossing', h: (name, side) => `${name}: trams ${side} wait the longest`, one: (name) => name, side: (street, c) => `${({ N: 'from the north', NE: 'from the north-east', E: 'from the east', SE: 'from the south-east', S: 'from the south', SW: 'from the south-west', W: 'from the west', NW: 'from the north-west' } as Record<string, string>)[c] ?? c}${street ? ` (${street})` : ''}`,
    pick: 'Choose a crossing', figure: 'The longer the arm, the longer the wait', low: 'at least', high: 'at most', sides: 'Where they come from', lines: 'Lines that lose the most', hours: 'Average wait by hour', few: 'too few passages', passes: (f, n) => `${f.n(n)} a day`, note: (f, days) => `The average of ${f.n(days)} whole days. Between two reports it can’t be seen when exactly a tram stopped and left, so every value has a lowest and a highest possible one.`,
  },
  centre: {
    nav: 'Through the centre', h: (f, n, min) => `${f.n(n)} passages in ${f.n(min)} minutes`, p: (a, b, day, time) => `Every tram between ${a} and ${b} on ${day}, from ${time}. Each line is one tram.`,
    figure: 'Time across, distance up', read: 'A steep line is a fast ride, a level one a halt. Where lines are close, trams follow one another. Where they cross, trams pass each other.', hint: 'Choose a line, or point at one in the picture.', pick: (line) => `Highlight line ${line}`, pickLabel: 'Lines in the picture', towards: (stop) => `towards ${stop}`,
    line: (f, line, n) => `Line ${line}: ${f.n(n)} ${n === 1 ? 'passage' : 'passages'}.`, tram: (f, line, from, to, at, sec, metres) => `Line ${line}, ${from} – ${to}, from ${at}: ${f.n(Math.round(metres / 100) / 10)} km in ${f.span(sec)}, ${f.n(Math.round((36 * metres) / sec) / 10)} km/h on average with halts.`,
  },
  speed: {
    nav: 'Speed', h: (f, kmh) => `Between halts a tram runs at ${f.n(kmh)} km/h`,
    p: (f, n, passages) => `The app measures how long a tram needs for every part of the track when it isn’t standing. It has learned ${f.n(n)} stretches from ${f.n(passages)} passages. The stronger the line, the slower the ride.`,
    figure: 'Speed by stretch', map: 'Map of tram tracks coloured by speed', slow: 'Slowest stretches', fast: 'Fastest stretches',
    near: (a, b) => `${a} – ${b}`, at: (name) => `near ${name}`, passages: (f, n) => `${f.n(n)} passages`, stretch: 'Stretch',
    key: (from, to) => (from === null ? `up to ${to} km/h` : to === null ? `over ${from}` : `${from}–${to}`),
  },
  ranks: { figure: 'Stops that stand out', busy: 'Busiest', early: 'Earliest', late: 'Latest', stand: 'Longest halts', perDay: (f, n) => `${f.n(n)} a day` },
  days: {
    nav: 'Day by day', h: (f, best, n) => `The most arrivals came on ${best}: ${f.n(n)}`, p: 'Every day since measuring began. Days with a gap stay empty, except for the number of arrivals.',
    seen: 'Arrivals recorded', middle: 'Middle distance from the timetable', wait: 'Least hours of standing at crossings', covered: 'Share of the timetable that was seen', day: 'Day', broken: 'day with a gap',
  },
  vitals: { age: 'age of the newest picture', planned: 'vehicles with a planned path', answer: 'server’s answer', size: 'one picture of the whole city', note: 'Measured right now, in your browser.' },
  path: {
    nav: 'Path of the data', h: 'From asking ZET to the map', p: 'One average day, from the first request to what you see.',
    steps: (f, d) => [
      [f.n(d.asked), 'times the app asks ZET', 'Every ten seconds, day and night.'],
      [f.n(d.frames), 'new pictures of all vehicles', 'The other answers repeat what is already known.'],
      [f.n(d.corrected), 'corrections of the plan', 'A tram doesn’t pass through the one ahead of it, and waits at crossings as it does in reality.'],
      [f.n(d.seen), 'arrivals at stops', 'Each with its time, line and distance from the timetable.'],
    ],
  },
  off: {
    nav: 'Precision', h: (f, m, s) => `After ${s} seconds it is ${f.n(m)} m off`,
    p: (f, ahead, behind) => `The app remembers where it drew a tram and compares that with what the tram reports later. That way it grades itself all day.${ahead !== null && behind !== null ? ` It is over 50 m ahead of the real tram ${f.percent(ahead)} of the time, and as far behind ${f.percent(behind)}.` : ''}`,
    after: (s) => `after ${s} s`, within: (m) => `within ${m} m`, figure: 'Share of positions within a distance', mean: 'average', trend: (s) => `Average error after ${s} s, day by day`, graded: (f, n) => `From ${f.round(n)} comparisons.`,
  },
  learn: {
    nav: 'Learning', h: 'It learns from every ride', p: 'How long trams really run and stand becomes the plan for the next minute. When reality differs, the plan is corrected.',
    stretches: 'passages over stretches of track', stands: 'halts at stops', crossings: 'passages through crossings', corrections: 'What gets corrected in the plan', perDay: 'a day', what: 'Correction',
    names: {
      'order/established': ['Who is behind whom', 'Two trams on the same track are put in order.'],
      'order/dropped': ['The order ends', 'Their ways part, or one stops reporting.'],
      'order/hold': ['Waits for the tram ahead', 'The plan is cut short so a tram doesn’t pass through the one before it.'],
      'order/push': ['The one ahead moves on', 'The tram behind reported further than the one ahead could be.'],
      'order/concession': ['Swapped at a stop', 'Three reports in a row show a different order.'],
      'order/swap': ['Order reversed', 'It is confirmed that one tram is ahead of the other.'],
      'plan/floor': ['No running backwards', 'GPS showed a little behind the drawing, so the tram waits instead of going back.'],
      'plan/junction_wait': ['Standing at a crossing', 'The plan includes a wait where trams really do stand.'],
      'plan/stand_fix': ['Still at the stop', 'The tram stays at its stop until it reports having left.'],
      'plan/eta_bound_skipped': ['Left too soon', 'ZET says the tram has gone, its position says it hasn’t.'],
    },
  },
  watch: {
    nav: 'Watching', h: (f, share) => `ZET answered ${f.n(Math.floor(share * 1000) / 10)}% of requests`, p: (f, asked) => `About ${f.n(asked)} requests a day. Each cell is one hour: the fuller it is, the more new pictures came in. Empty cells are gaps in the watching.`,
    figure: 'New pictures of the vehicles, hour by hour', frames: (f, n) => `${f.n(n)} new pictures`, none: 'no data', asked: 'Requests', newer: 'New pictures', failed: 'No answer', daily: 'Figures by day',
  },
  sources: {
    nav: 'Sources', h: (live, all) => (live === all ? `All ${all} sources are answering` : `${live} of ${all} sources are answering`), p: 'Besides trams, the app reads the weather, earthquakes, closed streets, events and a few more. It reads each source again when its copy has aged.',
    asked: (f, n) => `${f.n(n)} ${n === 1 ? 'read' : 'reads'} a day`, ok: (share) => `${share} worked`, spark: (name) => `${name}: share of reads that worked, by day`, read: (t) => `read at ${t}`, silent: 'not answering right now',
    names: {
      prometnice: 'Closed roads, City of Zagreb', 'dhmz-now': 'Current weather, DHMZ', 'dhmz-forecast': 'Forecast, DHMZ', 'dhmz-cap': 'Weather warnings, DHMZ', emsc: 'Earthquakes, EMSC', glasnik: 'Official gazette, City of Zagreb',
      'ckan-geo': 'Open data, City of Zagreb', dogadanja: 'Events', 'kultura-zg': 'Culture programme', programi: 'Library programme, KGZ', 'dhmz-hourly': 'Hourly forecast, DHMZ', 'dhmz-radar': 'Radar, DHMZ', 'dhmz-bio': 'Biometeorology, DHMZ', 'dhmz-waves': 'Heat and cold waves, DHMZ',
    },
  },
  self: {
    nav: 'State', h: 'The state of data and storage', p: 'What the app knows right now about the data it stands on, and the timetables it has used so far.',
    checks: 'Latest check', at: (t) => `As of ${t}.`, live: (f, s) => `The newest vehicle positions are ${f.span(s)} old.`, trips: (f, total, unknown) => (unknown ? `Of ${f.n(total)} trips on the road, the timetable doesn’t know ${f.n(unknown)}.` : `The timetable knows all ${f.n(total)} trips on the road.`),
    until: (day) => `Departures are worked out until ${day}.`, sources: (live, all) => `${live} of ${all} sources are answering.`, db: 'The database is within its free daily limit.', dbFull: 'The database has used up its free daily limit and goes on at 01:00.',
    stored: (used, free) => `${used} of ${free} GB`, storedName: 'Used of the free storage', fine: 'No open problems.', problems: (n) => `Open problems: ${n}.`,
    renewals: 'Timetables taken over', renewalNote: 'ZET changes it about once a week. A new one stays only if the app recognises no fewer vehicles with it than before.', version: (v) => `no. ${v}`, days: 'Days measured',
  },
  visits: {
    nav: 'Openings', h: (f, n) => `The pages were opened ${n === 1 ? 'once' : `${f.n(n)} times`}`, none: (since) => `Openings are published from ${since}`,
    p: () => 'All that is counted is that a page was open for at least ten seconds, and whether anything on it was touched. Who it was, from where or on what device isn’t known.',
    before: (from, to, n) => `From ${from} to ${to} there were about ${n}.`, days: 'Openings by day', hours: 'Time of day', pages: 'By page', opened: 'opened', used: 'touched',
    names: { dashboard: 'The app', about: 'About', statistika: 'Statistics', snimka: 'Snapshot', proposal: 'Proposal', sources: 'Sources', privacy: 'Privacy', accessibility: 'Accessibility' }, counted: 'How it is counted',
  },
  traffic: {
    nav: 'Traffic', h: (f, n, days) => `${f.round(n)} requests in ${f.n(days)} days`, p: 'This is the traffic as Cloudflare sees it, on whose network the app runs. Robots and checks made during development (those from Austria) are in it too, and opening the app once sends dozens of requests.',
    days: 'Requests by day', countries: 'Where they come from', others: 'Other countries', requests: 'requests', visits: 'arrivals at a page', bytes: 'of data sent', cpu: (f, usual, slow) => `One request usually takes the server ${f.n(usual)} ms of work, and the slowest in a hundred ${f.n(slow)} ms.`, day: 'Day',
  },
  limits: {
    cost: 'monthly cost of servers and storage', stored: 'used of 10 GB of storage', nav: 'Cost and limits', h: (share) => `An average day uses up to ${share} of a limit`, p: 'The free plan gives every kind of work a daily limit. Here is an average day, and the day that used the most.',
    names: { workerRequests: 'Requests to the server', doRequests: 'Calls to objects', doGbSeconds: 'Work in memory, GB-s', rowsRead: 'Database rows read', rowsWritten: 'Database rows written', r2Writes: 'Writes to storage', r2Reads: 'Reads from storage' },
    of: (used, free) => `${used} of ${free}`, trend: 'Database rows read, day by day', day: 'Day',
  },
  code: {
    nav: 'Code', h: (f, commits, since) => `${f.n(commits)} changes since ${since}`, hShort: 'The code is public', p: 'The whole app, from reading ZET’s data to this page, is in one public repository. Every change passes the tests before it is released.',
    weeks: 'Changes by week', week: (day) => `week of ${day}`, changes: 'changes', lines: 'Lines of code', parts: { tests: 'Tests', app: 'App in the browser', scripts: 'Data preparation', worker: 'Server', shared: 'Shared calculations' },
    files: (f, n) => `${f.n(n)} files`, tests: (share) => `${share} of the code is tests: they check the rest before every release.`,
  },
};
export const MORE: Record<Lang, More> = { hr, en };
