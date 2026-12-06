import { ZET_RT_ATTRIBUTION } from '../../worker/twin/zet-rt';
import { describe, expect, it } from 'vitest';
import type { FeedModuleId } from '../../worker/feed/schema';
import { FIXTURE_CONTEXTS } from './fixture-contexts';
import * as registry from '../../worker/feed/registry';
import { ATTRIBUTION, MODULES, MODULE_IDS, OPEN_LICENCE, OPEN_MODULES, isModuleId } from '../../worker/feed/registry';

describe('module registry', () => {
  it('preserves subsource health and coverage through generic and dogadanja wrappers', async () => {
    for (const id of ['ckan-geo', 'dogadanja'] as const) {
      const snapshot = await MODULES[id].fetcher(FIXTURE_CONTEXTS[id]);
      // ckan-geo has one layer since the assembly points went with the safety page (rework, December 2026).
      expect(Object.keys(snapshot.sources ?? {}).length).toBeGreaterThanOrEqual(1);
      expect(snapshot.coverage?.shown).toBe(snapshot.items.length);
      expect(Object.values(snapshot.sources!).reduce((sum, source) => sum + source.itemCount, 0)).toBe(snapshot.items.length);
    }
  });
  // Rework, December 2026: the HAK road-state relay and the planned-outage relays (prekidi) went, and with them
  // the wall's teaser selection.
  it('has the fifteen modules of the rework: no hak, no prekidi, no teaser selection', () => {
    // L12: TwinDO owns the ZET snapshot; FeedDO has 14 modules after the split.
    expect(MODULE_IDS).toHaveLength(14);
    expect(MODULE_IDS).not.toContain('hak');
    expect(MODULE_IDS).not.toContain('prekidi');
    expect(isModuleId('hak')).toBe(false);
    expect(isModuleId('prekidi')).toBe(false);
    for (const gone of ['TEASER_MODULES', 'teaserSubset', 'inTeaserBox', 'WARM_MODULES']) expect(registry).not.toHaveProperty(gone);
  });

  it('carries all fourteen modules with the refresh windows the plan fixes', () => {
    expect(MODULE_IDS).toHaveLength(14);
    const windows: Record<FeedModuleId, [number, number]> = {
      prometnice: [180, 1800],
      emsc: [60, 3600],
      'dhmz-cap': [300, 7200],
      'dhmz-now': [600, 7200],
      'dhmz-forecast': [1800, 86400],
      glasnik: [3600, 604800],
      'ckan-geo': [86400, 2592000],
      dogadanja: [900, 86400],
      // October 2026 (U3): the two large bodies (4 MB, 6.9 MB) are read once an hour; the City's programme keeps three days.
      'kultura-zg': [3600, 259200],
      programi: [3600, 259200],
      'dhmz-hourly': [3600, 21600],
      // The more-city modules (R3): the radar every five minutes, the bio forecast and the waves once an hour.
      'dhmz-radar': [300, 1800],
      'dhmz-bio': [3600, 86400],
      'dhmz-waves': [3600, 86400],
    };
    for (const [id, [ttl, maxStale]] of Object.entries(windows) as [FeedModuleId, [number, number]][]) {
      expect(MODULES[id].ttl, `ttl of ${id}`).toBe(ttl);
      expect(MODULES[id].maxStale, `maxStale of ${id}`).toBe(maxStale);
      expect(MODULES[id].id).toBe(id);
    }
  });

  it('puts the safety tier in the open tier and everything else behind a session', () => {
    expect([...OPEN_MODULES].sort()).toEqual(['ckan-geo', 'dhmz-bio', 'dhmz-cap', 'dhmz-radar', 'dhmz-waves', 'emsc', 'prometnice']);
    expect(MODULE_IDS.filter((id) => MODULES[id].tier === 'session').sort()).toEqual(
      ['dhmz-forecast', 'dhmz-hourly', 'dhmz-now', 'dogadanja', 'glasnik', 'kultura-zg', 'programi'].sort(),
    );
    expect(isModuleId('zet-rt')).toBe(false);
    expect(isModuleId('nepostojeci')).toBe(false);
  });

  it('uses the attribution strings ruling R-08 fixes, braces and all', () => {
    expect(ZET_RT_ATTRIBUTION.text).toBe(
      'Public dataset by ZET provided under Open license, dataset source http://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669',
    );
    expect(ZET_RT_ATTRIBUTION.url).toBe('http://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669');
    expect(ATTRIBUTION.prometnice.text).toBe(
      "Sadrži informacije Grada Zagreba (data.zagreb.hr) u skladu s Otvorenom dozvolom; skup 'Zatvaranje prometnica na području Grada Zagreba'",
    );
    expect(ATTRIBUTION.prometnice.url).toBe('https://data.zagreb.hr/dataset/prometnice');
    expect(ATTRIBUTION['ckan-geo'].text).toBe(
      "Sadrži informacije Grada Zagreba (data.zagreb.hr) u skladu s Otvorenom dozvolom; skup '{naziv}', posljednja izmjena {datum}",
    );
    expect(ATTRIBUTION['ckan-geo'].url).toBe('https://data.zagreb.hr/');
    for (const id of ['dhmz-cap', 'dhmz-now', 'dhmz-forecast'] as FeedModuleId[]) {
      expect(ATTRIBUTION[id].text).toBe('Izvor: DHMZ, Otvorena dozvola, {vrijeme}');
      expect(ATTRIBUTION[id].url).toBe('https://meteo.hr/proizvodi.php?section=podaci&param=xml_korisnici');
      expect(ATTRIBUTION[id].licence).toBe('Otvorena dozvola (NN 67/17)');
    }
    expect(ATTRIBUTION.emsc).toEqual({
      text: 'Izvor: EMSC, seismicportal.eu',
      url: 'https://www.seismicportal.eu/',
      licence: 'EMSC terms',
    });
    expect(ATTRIBUTION.glasnik.text).toBe('Izvor: Službeni glasnik Grada Zagreba, {broj}/{godina}, akt {id}');
    expect(ATTRIBUTION.glasnik.url).toBe('https://www1.zagreb.hr/sluzbeni-glasnik/');
    expect(ZET_RT_ATTRIBUTION.licence).toBe(OPEN_LICENCE);
    for (const id of ['prometnice', 'ckan-geo', 'glasnik'] as const) {
      expect(ATTRIBUTION[id].licence).toBe('Otvorena dozvola (NN 67/17)');
    }
    for (const id of MODULE_IDS) expect(MODULES[id].attribution).toEqual(ATTRIBUTION[id]);
  });

  // U3: the strings of the brief's table (§7 and the Data table of docs/history/upgrade-2026-10-plan/U3.md), character for character.
  it('carries the attribution, address and licence of the three October modules that stay verbatim', () => {
    expect(ATTRIBUTION['kultura-zg']).toEqual({
      text: 'Izvor: Guru za kulturu, Grad Zagreb (kultura.zagreb.hr), uz poveznicu na svako događanje',
      url: 'https://kultura.zagreb.hr/',
      licence: 'Ponovna uporaba uz navođenje izvora i poveznicu (kultura.zagreb.hr/pravila-koristenja)',
    });
    expect(ATTRIBUTION.programi).toEqual({
      text: 'Izvor: Knjižnice grada Zagreba; neslužbeni prikaz',
      url: 'https://www.kgz.hr/hr/dogadjanja/10',
      licence: 'Licenca nije navedena',
    });
    expect(ATTRIBUTION['dhmz-hourly']).toEqual({
      text: 'Izvor: DHMZ, Otvorena dozvola, {vrijeme}',
      url: 'https://meteo.hr/proizvodi.php?section=podaci&param=xml_korisnici',
      licence: OPEN_LICENCE,
    });
  });

  // R3: the three DHMZ modules of the more-city package, verbatim (docs/reveal-2026-10-plan/R3.md, registry rows).
  it('carries the attribution, address and licence of the three DHMZ modules of R3 verbatim', () => {
    expect(ATTRIBUTION['dhmz-radar']).toEqual({ text: 'Izvor: DHMZ, radarski kompozit', url: 'https://meteo.hr/podaci.php?section=podaci_mjerenja&param=radari', licence: OPEN_LICENCE });
    expect(ATTRIBUTION['dhmz-bio']).toEqual({ text: 'Izvor: DHMZ, biometeorološka prognoza', url: 'https://meteo.hr/prognoze.php?section=prognoze_specp&param=bio', licence: OPEN_LICENCE });
    expect(ATTRIBUTION['dhmz-waves']).toEqual({ text: 'Izvor: DHMZ, upozorenja na toplinske i hladne valove', url: 'https://meteo.hr/prognoze.php?section=prognoze_specp&param=toplinskival_5', licence: OPEN_LICENCE });
  });

  it('reads each October module through the registry on its saved response, with items of the kind it declares', async () => {
    for (const [id, kind] of [['kultura-zg', 'event'], ['programi', 'event'], ['dhmz-hourly', 'forecast']] as const) {
      const snapshot = await MODULES[id].fetcher(FIXTURE_CONTEXTS[id]);
      expect(snapshot.items.length, id).toBeGreaterThan(0);
      expect(new Set(snapshot.items.map((item) => item.kind)), id).toEqual(new Set([kind]));
      // Every one but the hourly forecast (a complete series, no cap) says how much of its list it shows.
      if (id !== 'dhmz-hourly') expect(snapshot.coverage?.shown, id).toBe(snapshot.items.length);
    }
  });
});
