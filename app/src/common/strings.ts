// The typed adapter over the shared `city.*` catalogue groups
// (i18n/hr.json, en.json): the weather detail words weatherNow fills
// (common/local.ts), the facts-breadth row words of the nearby list
// (city/nearby.ts) and the header sentence's templates (city/sentence.ts).
// Built once per locale and read as `s.group.leaf`. The compass words are the
// app's own (motion.compass.*). Every catalogue key named here is checked
// against the Croatian JSON at compile time; hr/en parity is the i18n test's.
import type { OpenKind } from '../../../shared/city/osm-hours';
import { createDefaultI18n, type SupportedLocale } from '../i18n/create-default-i18n';
import hr from '../i18n/hr.json';

export interface CityStrings {
  weather: {
    humidity: string;
    wind: string;
    windCalm: string;
    /** A measured speed whose direction the station did not state. */
    windNoDir: string;
    /** The eight compass points, the same words the app's vehicle cards use (motion.compass.*). */
    compass: Record<'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW', string>;
    pressure: string;
  };
  /** Labels for rain, radar and places that are open now. */
  nearby: {
    rain: Record<'slaba' | 'kisa' | 'jaka', string>;
    openKind: Record<OpenKind, string>;
    rainRadar: string;
  };
  /** The header sentence (city.sentence.*): the templates the deterministic fallback fills, one fact each. */
  sentence: Record<SentenceTemplate, string>;
}

/** The header sentence's templates (city.sentence.*), each filled from one fact. */
export type SentenceTemplate =
  | 'departureIn' | 'departureAt' | 'busIn' | 'busAt' | 'closureUntil' | 'weather' | 'weatherNoRange' | 'weatherTemperature'
  | 'bikes' | 'sunset' | 'sunsetAt' | 'sunsetTime' | 'sunrise' | 'sunriseAt' | 'sunriseTime' | 'lastTram' | 'firstTram'
  | 'event' | 'opening' | 'always' | 'outage' | 'notice' | 'service' | 'serviceNone'
  | 'trainAt' | 'rainAt' | 'forecastTomorrow' | 'openUntil'
  | 'eventLastTram' | 'bikesEmpty' | 'airIndex' | 'warningUntil'
  | 'rainNow' | 'bioToday' | 'heatWave' | 'coldWave' | 'dryUntil' | 'hourlyTemp';

type CityCatalogue = typeof hr.city;
type Group = { [G in keyof CityCatalogue]: CityCatalogue[G] extends string ? never : G }[keyof CityCatalogue];
type Leaf<G extends Group> = keyof CityCatalogue[G] & string;

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

function build(code: SupportedLocale): CityStrings {
  const i18n = createDefaultI18n(code);
  const t = (key: string): string => i18n.t(key);
  /** The named leaves of one `city.*` group. */
  const group = <G extends Group, K extends Leaf<G>>(name: G, keys: readonly K[]): Record<K, string> =>
    Object.fromEntries(keys.map((key) => [key, t(`city.${name}.${key}`)])) as Record<K, string>;
  const record = <K extends string>(keys: readonly K[], key: (k: K) => string): Record<K, string> =>
    Object.fromEntries(keys.map((k) => [k, t(key(k))])) as Record<K, string>;

  return {
    weather: {
      ...group('weather', ['humidity', 'wind', 'windCalm', 'windNoDir', 'pressure']),
      compass: record(COMPASS, (point) => `motion.compass.${point}`),
    },
    nearby: {
      rain: record(['slaba', 'kisa', 'jaka'] as const, (word) => `city.nearby.rain.${word}`),
      openKind: record([
        'ljekarna', 'posta', 'knjiznica', 'trznica', 'trgovina', 'pekara', 'kafic', 'bar', 'restoran', 'kino', 'banka', 'benzinska', 'ordinacija',
      ] as const satisfies readonly OpenKind[], (kind) => `city.nearby.openKind.${kind}`),
      ...group('nearby', ['rainRadar']),
    },
    sentence: group('sentence', [
      'departureIn', 'departureAt', 'busIn', 'busAt', 'closureUntil', 'weather', 'weatherNoRange', 'weatherTemperature',
      'bikes', 'sunset', 'sunsetAt', 'sunsetTime', 'sunrise', 'sunriseAt', 'sunriseTime', 'lastTram', 'firstTram',
      'event', 'opening', 'always', 'outage', 'notice', 'service', 'serviceNone',
      'trainAt', 'rainAt', 'forecastTomorrow', 'openUntil',
      'eventLastTram', 'bikesEmpty', 'airIndex', 'warningUntil',
      'rainNow', 'bioToday', 'heatWave', 'coldWave', 'dryUntil', 'hourlyTemp',
    ]),
  };
}

const BUILT = new Map<SupportedLocale, CityStrings>();

/** The strings for a locale code, built once; anything that is not English reads Croatian. */
export function cityStrings(locale: string): CityStrings {
  const code: SupportedLocale = locale.slice(0, 2).toLowerCase() === 'en' ? 'en' : 'hr';
  let strings = BUILT.get(code);
  if (!strings) {
    strings = build(code);
    BUILT.set(code, strings);
  }
  return strings;
}

/** `{name}` interpolation, the same shape the shared i18n uses. */
export function fill(template: string, vars: Record<string, string | number>): string {
  let out = template;
  for (const [key, value] of Object.entries(vars)) out = out.split(`{${key}}`).join(String(value));
  return out;
}
