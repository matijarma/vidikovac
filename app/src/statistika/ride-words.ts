// What the page says while the recorded ride runs, in both languages.
import type { Format, Lang } from './words';
import type { Moment } from './ride-model';

export interface RideWords {
  h: string; p(line: string, from: string, to: string, day: string): string; play: string; pause: string; speed(n: number): string; time: string; mode: string; ours: string; raw: string; rawNote: string;
  map: string; ours1: string; dot: string; planned: string; other: string; graph: string; graphNote: string; stop: string;
  now: { report(ago: number): string; track(off: number): string; plan(f: Format, sec: number, metres: number): string; stands(stop: string): string; ahead(line: string, metres: number): string; free: string; error(metres: number): string };
  names: Record<'report' | 'track' | 'plan' | 'ahead' | 'error', string>;
  moments: Record<Moment['id'], [title: string, text: string]>; score(f: Format, median: number, share: number, n: number): string; live: string;
}
const hr: RideWords = {
  h: 'Jedna vožnja, rastavljena', p: (line, from, to, day) => `Ovo je pravi tramvaj linije ${line}, od stajališta ${from} do stajališta ${to}, u jutarnjoj gužvi ${day}. ZET je javio njegov položaj 127 puta. Sve između izračunala je aplikacija, a ovdje se vidi kako.`,
  play: 'Pokreni vožnju', pause: 'Zaustavi vožnju', speed: (n) => `${n}×`, time: 'Trenutak vožnje', mode: 'Prikaz', ours: 'S izračunom', raw: 'Samo javljanja', rawNote: 'Ovako bi tramvaj izgledao bez izračuna: stoji do sljedećeg javljanja, pa skoči.',
  map: 'Vožnja izbliza: tramvaj, njegova javljanja i plan na tračnici', ours1: 'nacrtani tramvaj', dot: 'javljanje s GPS-a', planned: 'plan', other: 'tramvaj ispred', graph: 'Cijela vožnja: vrijeme vodoravno, put okomito', graphNote: 'Vodoravni dijelovi crte su stajanja. Povuci po slici za drugi trenutak.', stop: 'Stajalište',
  now: { report: (s) => `prije ${s} s`, track: (m) => `${m} m od tračnice`, plan: (f, s, m) => `sljedećih ${f.n(m)} m za ${f.span(s)}`, stands: (stop) => `stoji: ${stop}`, ahead: (line, m) => `linija ${line}, ${m} m ispred`, free: 'nitko ispred', error: (m) => (Math.abs(m) < 5 ? 'pogođeno' : m > 0 ? `${m} m prerano` : `${-m} m prekasno`) },
  names: { report: 'Zadnje javljanje', track: 'GPS', plan: 'Plan', ahead: 'Ispred', error: 'Na zadnjem javljanju' },
  moments: {
    report: ['Stiže javljanje', 'ZET otprilike svakih deset sekundi objavi položaje svih vozila. Pojedini tramvaj javi se svakih 10 do 20 sekundi, a javljanje je već nekoliko sekundi staro kad stigne.'],
    track: ['Točka ide na tračnicu', 'GPS između zgrada zna promašiti cijelu ulicu. Aplikacija zna kojim tračnicama linija vozi, pa točku vraća na njih. Ako je u blizini više tračnica, bira onu koja se slaže s dosadašnjom vožnjom.'],
    plan: ['Nastaje plan', 'Iz položaja, voznog reda i naučenih vremena računa se sljedećih minutu i pol: koliko traje svaki dio puta, gdje tramvaj stane i koliko stoji. Plan je samo nekoliko točaka, pa stigne brzo i do sporog mobitela.'],
    stop: ['Stoji na stajalištu', 'Stajanje je dio plana. Koliko traje, uči se iz prijašnjih stajanja na istom peronu. Tramvaj ostaje na stajalištu dok javljanje ne pokaže da je krenuo.'],
    ahead: ['Netko je ispred', 'Tramvaji se na tračnici ne pretječu. Aplikacija pamti tko je iza koga i skrati plan da nacrtani tramvaj ne prođe kroz onaj ispred sebe.'],
    correct: ['Stvarnost ispravlja plan', 'Novo javljanje pokaže da je nacrtani tramvaj otišao predaleko. Ne vraća se unatrag, nego pričeka da ga stvarni sustigne. Kad zaostaje, ubrza.'],
  },
  score: (f, m, share, n) => `U ovoj vožnji nacrtani je tramvaj u polovici od ${f.n(n)} provjera bio najviše ${f.n(m)} m od javljenog mjesta, a u ${f.percent(share)} najviše 50 m.`, live: 'Isto to, upravo sada',
};
const en: RideWords = {
  h: 'One ride, taken apart', p: (line, from, to, day) => `This is a real tram on line ${line}, from ${from} to ${to}, in the morning rush of ${day}. ZET reported its position 127 times. The app worked out everything in between, and here you can see how.`,
  play: 'Run the ride', pause: 'Pause the ride', speed: (n) => `${n}×`, time: 'Moment of the ride', mode: 'View', ours: 'Calculated', raw: 'Reports only', rawNote: 'This is how the tram would look without the calculation: it stands until the next report, then jumps.',
  map: 'The ride up close: the tram, its reports and the plan on the track', ours1: 'drawn tram', dot: 'GPS report', planned: 'plan', other: 'tram ahead', graph: 'The whole ride: time across, distance up', graphNote: 'The level parts of the line are halts. Drag across the picture for another moment.', stop: 'Stop',
  now: { report: (s) => `${s} s ago`, track: (m) => `${m} m off the track`, plan: (f, s, m) => `next ${f.n(m)} m in ${f.span(s)}`, stands: (stop) => `standing: ${stop}`, ahead: (line, m) => `line ${line}, ${m} m ahead`, free: 'nobody ahead', error: (m) => (Math.abs(m) < 5 ? 'spot on' : m > 0 ? `${m} m too far` : `${-m} m behind`) },
  names: { report: 'Last report', track: 'GPS', plan: 'Plan', ahead: 'Ahead', error: 'At the last report' },
  moments: {
    report: ['A report arrives', 'About every ten seconds ZET publishes the positions of all vehicles. A single tram reports every 10 to 20 seconds, and a report is already a few seconds old when it arrives.'],
    track: ['The point goes onto the track', 'Between buildings GPS can miss by a whole street. The app knows which tracks the line runs on and puts the point back on them. With several tracks nearby, it picks the one that fits the ride so far.'],
    plan: ['A plan is made', 'Position, timetable and learned times give the next minute and a half: how long each part takes, where the tram halts and for how long. The plan is only a few points, so it reaches even a slow phone quickly.'],
    stop: ['Standing at a stop', 'Halts are part of the plan. How long one lasts is learned from earlier halts at the same platform. The tram stays at the stop until a report shows it has left.'],
    ahead: ['Someone is ahead', 'Trams don’t overtake on a track. The app remembers who is behind whom, and cuts the plan short so the drawn tram never passes through the one ahead.'],
    correct: ['Reality corrects the plan', 'A new report shows the drawn tram has gone too far. It doesn’t run backwards; it waits for the real one to catch up. When it is behind, it speeds up.'],
  },
  score: (f, m, share, n) => `On this ride, in half of ${f.n(n)} checks the drawn tram was at most ${f.n(m)} m from the reported place, and in ${f.percent(share)} at most 50 m.`, live: 'The same thing, right now',
};
export const RIDE: Record<Lang, RideWords> = { hr, en };
