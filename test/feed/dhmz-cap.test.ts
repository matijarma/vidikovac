import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CAP_SEVERITY, CAP_URL, ZAGREB_EMMA_ID, fetchDhmzCap, parseDhmzCap } from '../../worker/feed/modules/dhmz-cap';

// The regional document DHMZ published until December 2026, and the county one since (22 December 2026).
const xml = readFileSync(new URL('../fixtures/cap_hr_today.xml', import.meta.url), 'utf8');
const counties = readFileSync(new URL('../fixtures/cap_hr_counties.xml', import.meta.url), 'utf8');

describe('parseDhmzCap', () => {
  const payload = parseDhmzCap(xml);

  it('keeps only the Croatian block per Zagreb alert, exactly one item', () => {
    expect(ZAGREB_EMMA_ID).toBe('HR031');
    expect(payload.items).toHaveLength(1);
    expect(payload.items.map((item) => item.id)).toEqual([
      '2.49.0.0.191.0.HR.260911082407.LDZM:hr:Žuto upozorenje za grmljavinsku oluju@2026-09-11T00:00:00+02:00',
    ]);
    expect(payload.items[0]!.title).toBe('Žuto upozorenje za grmljavinsku oluju');
    expect(payload.items.every((item) => item.kind === 'warning')).toBe(true);
  });

  it('reads the Croatian block whole', () => {
    const hr = payload.items[0];
    expect(hr.title).toBe('Žuto upozorenje za grmljavinsku oluju');
    expect(hr.severity).toBe('moderate');
    expect(hr.at).toBe('2026-09-10T22:00:00.000Z'); // onset 2026-09-11T00:00+02:00
    expect(hr.until).toBe('2026-09-11T06:00:00.000Z'); // expires 2026-09-11T08:00+02:00
    expect(hr.summary).toContain('Lokalno obilniji pljuskovi');
    expect(hr.summary).toContain('BUDITE NA OPREZU');
    expect(hr.summary).not.toMatch(/\s{2,}/);
    expect(hr.data).toEqual({ event: 'Žuto upozorenje za grmljavinsku oluju', certainty: 'Likely', urgency: 'Future' });
  });

  it('publishes the alert timestamp as the source update time', () => {
    expect(payload.sourceUpdatedAt).toBe('2026-09-11T06:24:07.000Z');
  });

  it('maps every CAP severity word and falls back to info', () => {
    expect(CAP_SEVERITY).toEqual({ Minor: 'minor', Moderate: 'moderate', Severe: 'severe', Extreme: 'extreme' });
    const minimal = parseDhmzCap(
      `<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2"><sender>https://meteo.hr</sender><sent>2026-09-11T06:24:07Z</sent><status>Actual</status><msgType>Alert</msgType><scope>Public</scope><identifier>X</identifier><info><language>hr</language><event>Test</event>` +
        `<severity>Unknown</severity><area><areaDesc>Zagrebačka regija</areaDesc></area></info></alert>`,
    );
    expect(minimal.items[0].severity).toBe('info');
    expect(minimal.items[0].at).toBeUndefined();
    expect(minimal.items[0].data).toEqual({ event: 'Test' });
  });

  it('yields nothing when no block names Zagreb', () => {
    const other = parseDhmzCap(
      `<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2"><sender>https://meteo.hr</sender><sent>2026-09-11T06:24:07Z</sent><status>Actual</status><msgType>Alert</msgType><scope>Public</scope><identifier>Y</identifier><info><language>hr</language><event>Test</event>` +
        `<severity>Severe</severity><area><areaDesc>Osječka regija</areaDesc>` +
        `<geocode><valueName>EMMA_ID</valueName><value>HR005</value></geocode></area></info></alert>`,
    );
    expect(other.items).toEqual([]);
  });

  it('gives distinct ids to two concurrently active warning types both naming Zagreb', () => {
    // Same document identifier, same language, same region — only the hazard
    // (event/onset) differs, exactly the real shape DHMZ can publish (this
    // fixture already carries a thunderstorm warning and a rain warning as
    // separate <info> blocks, just not both for Zagreb in this instance).
    const both = parseDhmzCap(
      `<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2"><sender>https://meteo.hr</sender><sent>2026-09-11T06:24:07Z</sent><status>Actual</status><msgType>Alert</msgType><scope>Public</scope><identifier>Z</identifier>` +
        `<info><language>hr</language><event>Grmljavinska oluja</event><onset>2026-09-11T00:00:00+02:00</onset>` +
        `<severity>Moderate</severity><area><areaDesc>Zagrebačka regija</areaDesc>` +
        `<geocode><valueName>EMMA_ID</valueName><value>HR002</value></geocode></area></info>` +
        `<info><language>hr</language><event>Kiša</event><onset>2026-09-11T00:00:00+02:00</onset>` +
        `<severity>Moderate</severity><area><areaDesc>Zagrebačka regija</areaDesc>` +
        `<geocode><valueName>EMMA_ID</valueName><value>HR002</value></geocode></area></info></alert>`,
    );
    expect(both.items).toHaveLength(2);
    const ids = both.items.map((item) => item.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids).toEqual(['Z:hr:Grmljavinska oluja@2026-09-11T00:00:00+02:00', 'Z:hr:Kiša@2026-09-11T00:00:00+02:00']);
  });

  it('still yields unique ids when even event and onset coincide', () => {
    const identical = parseDhmzCap(
      `<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2"><sender>https://meteo.hr</sender><sent>2026-09-11T06:24:07Z</sent><status>Actual</status><msgType>Alert</msgType><scope>Public</scope><identifier>Z</identifier>` +
        `<info><language>hr</language><event>Grmljavinska oluja</event><onset>2026-09-11T00:00:00+02:00</onset>` +
        `<severity>Moderate</severity><area><areaDesc>Zagrebačka regija</areaDesc></area></info>` +
        `<info><language>hr</language><event>Grmljavinska oluja</event><onset>2026-09-11T00:00:00+02:00</onset>` +
        `<severity>Severe</severity><area><areaDesc>Zagrebačka regija</areaDesc></area></info></alert>`,
    );
    expect(identical.items).toHaveLength(2);
    const ids = identical.items.map((item) => item.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids).toEqual([
      'Z:hr:Grmljavinska oluja@2026-09-11T00:00:00+02:00',
      'Z:hr:Grmljavinska oluja@2026-09-11T00:00:00+02:00#2',
    ]);
  });
});

describe('CAP validity before geographic filtering', () => {
  it.each([
    '<html><body>Maintenance</body></html>',
    '<response><status>ok</status></response>',
    '<alert/>',
    xml.replace('</alert>', ''),
    '<alert>temporarily unavailable</alert>',
    xml.replace('urn:oasis:names:tc:emergency:cap:1.2', 'urn:unrelated'),
    xml.replace(/<identifier>.*?<\/identifier>/s, ''),
    xml.replace(/<sent>.*?<\/sent>/s, '<sent>unknown</sent>'),
    xml.replace('<status>Actual</status>', '<status>Test</status>'),
    xml.replace(/<info>[\s\S]*<\/info>/, ''),
    xml.replace(/<area>[\s\S]*?<\/area>/, '<area>missing structure</area>'),
    xml.replace(/<valueName>EMMA_ID<\/valueName>/, '<valueName/>'),
    xml.replace(/<sent>.*?<\/sent>/, '<sent>2026-02-30T06:24:07Z</sent>'),
    xml + '<foreign/>',
  ])('refuses a foreign or malformed warning document instead of confirming no warnings', badXml => {
    expect(() => parseDhmzCap(badXml)).toThrow();
  });

  it('accepts a valid national document with no Zagreb blocks as confirmed empty', () => {
    const elsewhere = xml.replaceAll('HR002', 'HR005').replaceAll('Zagrebačka regija', 'Osječka regija');
    expect(parseDhmzCap(elsewhere)).toMatchObject({ items: [], sourceUpdatedAt: '2026-09-11T06:24:07.000Z' });
  });
});

describe('the county document (since December 2026)', () => {
  // The document's yellow warnings, moved from Šibensko-kninska (HR025) to Zagreb.
  const forZagreb = counties.replaceAll('Šibensko-kninska', 'Grad Zagreb').replaceAll('HR025', 'HR031');

  it('confirms no warnings while Zagreb is green, though other counties are yellow', () => {
    expect(parseDhmzCap(counties)).toEqual({ items: [], sourceUpdatedAt: '2026-12-22T07:50:46.000Z' });
  });

  it('reads a Zagreb warning whose times have a space instead of a T', () => {
    const { items } = parseDhmzCap(forZagreb);
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => item.severity === 'moderate' && item.title.startsWith('Žuto upozorenje'))).toBe(true);
    expect(items[0]).toMatchObject({ at: '2026-12-21T23:00:00.000Z', until: '2026-12-22T07:00:00.000Z' });
  });

  it('does not take the county around Zagreb for the city', () => {
    const around = counties.replaceAll('Šibensko-kninska', 'Zagrebačka').replaceAll('HR025', 'HR011');
    expect(parseDhmzCap(around).items).toEqual([]);
  });

  it('keeps a Zagreb warning whose end cannot be read, without an end', () => {
    const [item] = parseDhmzCap(forZagreb.replace(/<expires>.*?<\/expires>/, '<expires>invalid date</expires>')).items;
    expect(item).toMatchObject({ title: 'Žuto upozorenje za grmljavinsku oluju', at: '2026-12-21T23:00:00.000Z' });
    expect(item!.until).toBeUndefined();
  });

  it('skips a malformed block of another county, and refuses one about Zagreb', () => {
    const broken = (document: string) => document.replace('<event>', '<event><broken>').replace('</event>', '</broken></event>');
    expect(parseDhmzCap(broken(counties)).items).toEqual([]);
    expect(() => parseDhmzCap(broken(forZagreb))).toThrow('dhmz-cap-invalid-document');
  });
});

describe('fetchDhmzCap', () => {
  it('asks DHMZ for today CAP file through the injected context', async () => {
    const asked: string[] = [];
    const payload = await fetchDhmzCap({
      now: () => new Date('2026-09-11T10:00:00.000Z'),
      fetch: async (url) => {
        asked.push(url);
        return new Response(xml);
      },
    });
    expect(asked).toEqual([CAP_URL]);
    expect(CAP_URL).toBe('https://meteo.hr/upozorenja/cap_hr_today.xml');
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0]!.title).toBe('Žuto upozorenje za grmljavinsku oluju');
  });
});
