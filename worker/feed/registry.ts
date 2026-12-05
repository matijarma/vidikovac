import type { Attribution, FetchContext, ModuleId, ModuleSpec, Tier } from './schema';
import type { FeedPayload } from './payload';
import { fetchCkanGeo } from './modules/ckan-geo';
import { fetchDhmzCap } from './modules/dhmz-cap';
import { fetchDhmzForecast } from './modules/dhmz-forecast';
import { fetchDhmzHourly } from './modules/dhmz-hourly';
import { fetchDhmzNow } from './modules/dhmz-now';
import { fetchDhmzRadar } from './modules/dhmz-radar';
import { fetchDhmzBio } from './modules/dhmz-bio';
import { fetchDhmzWaves } from './modules/dhmz-waves';
import { fetchEmsc } from './modules/emsc';
import { fetchGlasnik } from './modules/glasnik';
import { fetchKulturaZg } from './modules/kultura-zg';
import { fetchProgrami } from './modules/programi';
import { fetchPrometnice } from './modules/prometnice';
import { fetchZetRt } from './modules/zet-rt';
import { DOGADANJA_ATTRIBUTION, fetchDogadanja } from './modules/dogadanja';

// The registry is the single source of truth for tier, refresh windows and
// attribution. Module files know only how to parse their own source.

export const OPEN_LICENCE = 'Otvorena dozvola (NN 67/17)';
export const EMSC_LICENCE = 'EMSC terms';

// Controller ruling R-08 fixes these strings. Braces are templates filled at
// render time from the snapshot (sourceUpdatedAt, item title, act number); the
// registry stores the template verbatim and never substitutes.
export const ATTRIBUTION: Record<ModuleId, Attribution> = {
  'zet-rt': {
    text: 'Public dataset by ZET provided under Open license, dataset source http://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669',
    url: 'http://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669',
    licence: OPEN_LICENCE,
  },
  prometnice: {
    text: "Sadrži informacije Grada Zagreba (data.zagreb.hr) u skladu s Otvorenom dozvolom; skup 'Zatvaranje prometnica na području Grada Zagreba'",
    url: 'https://data.zagreb.hr/dataset/prometnice',
    licence: OPEN_LICENCE,
  },
  'dhmz-now': {
    text: 'Izvor: DHMZ, Otvorena dozvola, {vrijeme}',
    url: 'https://meteo.hr/proizvodi.php?section=podaci&param=xml_korisnici',
    licence: OPEN_LICENCE,
  },
  'dhmz-forecast': {
    text: 'Izvor: DHMZ, Otvorena dozvola, {vrijeme}',
    url: 'https://meteo.hr/proizvodi.php?section=podaci&param=xml_korisnici',
    licence: OPEN_LICENCE,
  },
  'dhmz-cap': {
    text: 'Izvor: DHMZ, Otvorena dozvola, {vrijeme}',
    url: 'https://meteo.hr/proizvodi.php?section=podaci&param=xml_korisnici',
    licence: OPEN_LICENCE,
  },
  emsc: {
    text: 'Izvor: EMSC, seismicportal.eu',
    url: 'https://www.seismicportal.eu/',
    licence: EMSC_LICENCE,
  },
  glasnik: {
    text: 'Izvor: Službeni glasnik Grada Zagreba, {broj}/{godina}, akt {id}',
    url: 'https://www1.zagreb.hr/sluzbeni-glasnik/',
    licence: OPEN_LICENCE,
  },
  'ckan-geo': {
    text: "Sadrži informacije Grada Zagreba (data.zagreb.hr) u skladu s Otvorenom dozvolom; skup '{naziv}', posljednja izmjena {datum}",
    url: 'https://data.zagreb.hr/',
    licence: OPEN_LICENCE,
  },
  // Blends two licences (CC BY-SA 3.0 HR for Kulturpunkt, Otvorena dozvola for
  // the other five) -- see dogadanja/index.ts's own header for why this one
  // row can't state a single licence the way every other module's row does.
  dogadanja: DOGADANJA_ATTRIBUTION,
  // The October 2026 modules (U3). The yellow one (programi) carries the label "neslužbeni prikaz".
  'kultura-zg': {
    text: 'Izvor: Guru za kulturu, Grad Zagreb (kultura.zagreb.hr), uz poveznicu na svako događanje',
    url: 'https://kultura.zagreb.hr/',
    licence: 'Ponovna uporaba uz navođenje izvora i poveznicu (kultura.zagreb.hr/pravila-koristenja)',
  },
  programi: {
    text: 'Izvor: Knjižnice grada Zagreba; neslužbeni prikaz',
    url: 'https://www.kgz.hr/hr/dogadjanja/10',
    licence: 'Licenca nije navedena',
  },
  'dhmz-hourly': {
    text: 'Izvor: DHMZ, Otvorena dozvola, {vrijeme}',
    url: 'https://meteo.hr/proizvodi.php?section=podaci&param=xml_korisnici',
    licence: OPEN_LICENCE,
  },
  // The more-city modules (R3): DHMZ's products under its open licence, credited "Izvor: DHMZ" (NN 66/19, art. 17).
  'dhmz-radar': {
    text: 'Izvor: DHMZ, radarski kompozit',
    url: 'https://meteo.hr/podaci.php?section=podaci_mjerenja&param=radari',
    licence: OPEN_LICENCE,
  },
  'dhmz-bio': {
    text: 'Izvor: DHMZ, biometeorološka prognoza',
    url: 'https://meteo.hr/prognoze.php?section=prognoze_specp&param=bio',
    licence: OPEN_LICENCE,
  },
  'dhmz-waves': {
    text: 'Izvor: DHMZ, upozorenja na toplinske i hladne valove',
    url: 'https://meteo.hr/prognoze.php?section=prognoze_specp&param=toplinskival_5',
    licence: OPEN_LICENCE,
  },
};

interface ModuleDefinition {
  id: ModuleId;
  tier: Tier;
  /** Seconds a live snapshot is served before FeedDO refetches it. */
  ttl: number;
  /** Seconds FeedDO's last-good copy may still be served as 'stale'. */
  maxStale: number;
  load: (ctx: FetchContext) => Promise<FeedPayload>;
  twin?: boolean;
  degradeOnSources?: boolean;
}

function defineModule(def: ModuleDefinition): ModuleSpec {
  const attribution = ATTRIBUTION[def.id];
  return {
    id: def.id,
    tier: def.tier,
    ttl: def.ttl,
    maxStale: def.maxStale,
    attribution,
    ...(def.twin ? { twin: true } : {}),
    ...(def.degradeOnSources === false ? { degradeOnSources: false } : {}),
    fetcher: async (ctx) => {
      const payload = await def.load(ctx);
      return {
        module: def.id,
        tier: def.tier,
        fetchedAt: ctx.now().toISOString(),
        ...(payload.sourceUpdatedAt ? { sourceUpdatedAt: payload.sourceUpdatedAt } : {}),
        ...(payload.validUntil ? { validUntil: payload.validUntil } : {}),
        ...(payload.sources ? { sources: payload.sources } : {}),
        ...(payload.coverage ? { coverage: payload.coverage } : {}),
        attribution,
        items: payload.items.map((item) => ({ ...item, module: def.id, tier: def.tier })),
      };
    },
  };
}

export const MODULES: Record<ModuleId, ModuleSpec> = {
  // Served by the twin (R-TE8): ttl 10 matches ZET's own republish, and the
  // snapshot actually lasts until the twin's validUntil (worker/feed/cache.ts).
  // ZET going quiet is told by sources.zet, never by degrading the snapshot
  // (R-TE5).
  'zet-rt': defineModule({ id: 'zet-rt', tier: 'session', ttl: 10, maxStale: 300, load: fetchZetRt, twin: true, degradeOnSources: false }),
  prometnice: defineModule({ id: 'prometnice', tier: 'open', ttl: 180, maxStale: 1800, load: fetchPrometnice }),
  'dhmz-now': defineModule({ id: 'dhmz-now', tier: 'session', ttl: 600, maxStale: 7200, load: fetchDhmzNow }),
  'dhmz-forecast': defineModule({ id: 'dhmz-forecast', tier: 'session', ttl: 1800, maxStale: 86400, load: fetchDhmzForecast }),
  'dhmz-cap': defineModule({ id: 'dhmz-cap', tier: 'open', ttl: 300, maxStale: 7200, load: fetchDhmzCap }),
  emsc: defineModule({ id: 'emsc', tier: 'open', ttl: 60, maxStale: 3600, load: fetchEmsc }),
  glasnik: defineModule({ id: 'glasnik', tier: 'session', ttl: 3600, maxStale: 604800, load: fetchGlasnik }),
  'ckan-geo': defineModule({ id: 'ckan-geo', tier: 'open', ttl: 86400, maxStale: 2592000, load: fetchCkanGeo }),
  // Not built through defineModule: its own fetcher already returns the
  // complete snapshot and the legacy `sourceCounts`. Generic payload metadata
  // (sources/coverage) is preserved by defineModule for the other modules too.
  dogadanja: {
    id: 'dogadanja',
    tier: 'session',
    ttl: 900,
    maxStale: 86400,
    attribution: DOGADANJA_ATTRIBUTION,
    fetcher: fetchDogadanja,
  },
  // One read an hour of 4 MB (kultura-zg, 1,000 rows) and 6.9 MB (dhmz-hourly) is the most the two large
  // bodies should cost the sources; the last good copy of the City's programme serves for three days.
  'kultura-zg': defineModule({ id: 'kultura-zg', tier: 'session', ttl: 3600, maxStale: 259200, load: fetchKulturaZg }),
  programi: defineModule({ id: 'programi', tier: 'session', ttl: 3600, maxStale: 259200, load: fetchProgrami }),
  'dhmz-hourly': defineModule({ id: 'dhmz-hourly', tier: 'session', ttl: 3600, maxStale: 21600, load: fetchDhmzHourly }),
  // DHMZ's radar around Zagreb, the biometeorological forecast and the heat and cold waves (R3): open, like the warnings.
  // The two wave files fail one at a time: one failing leaves the other's item live.
  'dhmz-radar': defineModule({ id: 'dhmz-radar', tier: 'open', ttl: 300, maxStale: 1800, load: fetchDhmzRadar }),
  'dhmz-bio': defineModule({ id: 'dhmz-bio', tier: 'open', ttl: 3600, maxStale: 86400, load: fetchDhmzBio }),
  'dhmz-waves': defineModule({ id: 'dhmz-waves', tier: 'open', ttl: 3600, maxStale: 86400, load: fetchDhmzWaves, degradeOnSources: false }),
};

export const MODULE_IDS = Object.keys(MODULES) as ModuleId[];

export function isModuleId(value: string): value is ModuleId {
  return Object.prototype.hasOwnProperty.call(MODULES, value);
}

/** Republished under /open/ (worker/open/catalog.ts keeps its own selection of these). */
export const OPEN_MODULES: ModuleId[] = MODULE_IDS.filter((id) => MODULES[id].tier === 'open');

const FETCHER_OVERRIDES = new Map<ModuleId, ModuleSpec['fetcher']>();

/** Every read of a spec goes through here, so tests can stand in for an upstream. */
export function moduleSpec(id: ModuleId): ModuleSpec {
  const spec = MODULES[id];
  if (!spec) throw new Error(`unknown feed module: ${id}`);
  const override = FETCHER_OVERRIDES.get(id);
  return override ? { ...spec, fetcher: override } : spec;
}

/** Test seam. Production code never calls this; `null` removes the override. */
export function setFetcherForTest(id: ModuleId, fetcher: ModuleSpec['fetcher'] | null): void {
  if (fetcher) FETCHER_OVERRIDES.set(id, fetcher);
  else FETCHER_OVERRIDES.delete(id);
}

export function clearFetcherOverrides(): void {
  FETCHER_OVERRIDES.clear();
}
