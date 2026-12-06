/// <reference types="vite/client" />
// FeedDO's storage budget (docs/rework-2026-12.md, "Daily budget"): one refresh
// of every module from the saved upstream samples writes at most one row per
// module plus two (the hour's counters and its alarm), puts to R2 only the
// bodies over 1.5 MB, and a second request inside the ttl makes no upstream
// fetch at all. workerd reads no file of the host, so the samples come in as
// strings through Vite (`?raw`) and the radar composite is drawn here.
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import type { FeedDO } from '../../worker/do/feed-do';
import type { FetchContext, ModuleId, ModuleSpec } from '../../worker/feed/schema';
import { MODULE_IDS } from '../../worker/feed/registry';
import { R2_BODY_BYTES, r2LastGoodKey } from '../../worker/feed/cache';
import { FEED_ORIGIN } from '../../worker/feed/feed-stub';
import { CALIBRATION, resetRadarMemo } from '../../worker/feed/modules/dhmz-radar';
import { encodePng } from '../../worker/feed/png';
import { CETVRTI_DATASET } from '../../worker/feed/modules/ckan-geo';
import prometnice from '../fixtures/prometnice.json?raw';
import hrvatska1n from '../fixtures/hrvatska1_n.xml?raw';
import prognozaDanas from '../fixtures/prognoza_danas.xml?raw';
import prognozaSutra from '../fixtures/prognoza_sutra.xml?raw';
import cap from '../fixtures/cap_hr_today.xml?raw';
import emsc from '../fixtures/emsc.json?raw';
import sifarnici from '../fixtures/glasnik_sifarnici.json?raw';
import cetvrti from '../fixtures/gradske_cetvrti.geojson?raw';
import kultura from '../fixtures/kultura-zagreb-events.json?raw';
import kgz1 from '../fixtures/kgz-dogadjanja-p1.html?raw';
import kgz2 from '../fixtures/kgz-dogadjanja-p2.html?raw';
import hourly from '../fixtures/dhmz-7d.xml?raw';
import bio from '../fixtures/bio_novo.xml?raw';
import toplinski from '../fixtures/toplinskival_5.xml?raw';
import hladni from '../fixtures/hladnival.xml?raw';
import kulturpunkt from '../fixtures/dogadanja/kulturpunkt.json?raw';
import rokovnik from '../fixtures/dogadanja/skupstina-rokovnik.html?raw';
import sjednica from '../fixtures/dogadanja/skupstina-sjednica.html?raw';
import kvartovske from '../fixtures/dogadanja/kvartovske-novosti.html?raw';
import komunalne from '../fixtures/dogadanja/komunalne-aktivnosti.json?raw';
import rssNovosti from '../fixtures/dogadanja/zet-rss-novosti.xml?raw';
import rssPromet from '../fixtures/dogadanja/zet-rss-promet.xml?raw';
import emzDogadjanja from '../fixtures/dogadanja/etnografski-dogadjanja.json?raw';
import emzIzlozbe from '../fixtures/dogadanja/etnografski-izlozbe.json?raw';

const testEnv = env as unknown as Env;
// The instants of the samples (test/feed/fixture-contexts.ts): September, the October modules (U3), the R3 modules.
const FIXTURE_NOW = new Date('2026-09-11T12:00:00.000Z');
const U3_NOW = new Date('2026-09-29T15:45:00Z');
const R3_NOW = new Date('2026-10-01T02:10:00Z');
const RADAR_LAST_MODIFIED = 'Thu, 01 Oct 2026 02:04:10 GMT';

type Route = [needle: string, body: () => BodyInit, headers?: Record<string, string>];

function composite(): Uint8Array {
  const [width, height] = CALIBRATION.imageSize;
  return new Uint8Array(width * height * 3).fill(0xd6);
}
let radarPng: Uint8Array | null = null;

const ROUTES: Record<Exclude<ModuleId, 'zet-rt'>, [Date, Route[]]> = {
  prometnice: [FIXTURE_NOW, [['data.json', () => prometnice]]],
  'dhmz-now': [FIXTURE_NOW, [['hrvatska1_n.xml', () => hrvatska1n]]],
  'dhmz-forecast': [FIXTURE_NOW, [['prognoza_danas.xml', () => prognozaDanas], ['prognoza_sutra.xml', () => prognozaSutra]]],
  'dhmz-cap': [FIXTURE_NOW, [['cap_hr_today.xml', () => cap]]],
  emsc: [FIXTURE_NOW, [['seismicportal.eu', () => emsc]]],
  glasnik: [FIXTURE_NOW, [['sifarnici', () => sifarnici], ['akti', () => JSON.stringify({ data: [{ id: 'a1b2', naziv: 'Odluka o proračunu Grada Zagreba' }] })]]],
  'ckan-geo': [FIXTURE_NOW, [['Gradske_cetvrti', () => cetvrti]]],
  dogadanja: [FIXTURE_NOW, [
    ['kp_22_announcement', () => kulturpunkt],
    ['rokovnik-sjednica', () => rokovnik],
    ['poziv-na-13-sjednicu-gradske-skupstine-grada-zagreba', () => sjednica],
    ['15-sjednica-odbora-za-financije', () => sjednica],
    ['kvartovske-novosti', () => kvartovske],
    ['f90738b6-8bfa-4dd9-9db7-b3c532d90c97', () => komunalne],
    ['rss_novosti.aspx', () => rssNovosti],
    ['rss_promet.aspx', () => rssPromet],
    ['wp/v2/dogadjanja', () => emzDogadjanja],
    ['wp/v2/izlozbe', () => emzIzlozbe],
  ]],
  'kultura-zg': [U3_NOW, [['api/chatbot/events', () => kultura]]],
  programi: [U3_NOW, [['dogadjanja/10?page=1', () => kgz1], ['dogadjanja/10?page=2', () => kgz2]]],
  'dhmz-hourly': [U3_NOW, [['7d_graf_i_simboli.xml', () => hourly]]],
  'dhmz-radar': [R3_NOW, [['kompozit-stat.png', () => radarPng!, { 'last-modified': RADAR_LAST_MODIFIED }]]],
  'dhmz-bio': [R3_NOW, [['bio_novo.xml', () => bio]]],
  'dhmz-waves': [R3_NOW, [['toplinskival_5.xml', () => toplinski], ['hladnival.xml', () => hladni]]],
};

describe('FeedDO budget: one refresh of every module from the saved samples', () => {
  it('writes at most one row per module plus two, puts only large bodies to R2, and refetches nothing inside the ttl', async () => {
    resetRadarMemo();
    radarPng = await encodePng({ width: CALIBRATION.imageSize[0], height: CALIBRATION.imageSize[1], data: composite() });
    const upstream: string[] = [];
    const missing: string[] = [];
    const stub = testEnv.FEED_DO.get(testEnv.FEED_DO.idFromName('budget')) as DurableObjectStub<FeedDO>;
    let clock = FIXTURE_NOW.getTime();
    // The object's schema is made once in its life, when it starts; the budget is what one refresh writes.
    const schema = await runInDurableObject(stub, (instance: FeedDO) => {
      instance.now = () => new Date(clock);
      instance.moduleContext = (spec: ModuleSpec): FetchContext => {
        if (spec.id === 'zet-rt') {
          return {
            now: () => new Date(clock),
            fetch: async () => { throw new Error('ZET is never fetched by FeedDO'); },
            // The twin's payload: FeedDO keeps it until its validUntil and never writes it.
            twin: async () => {
              upstream.push('twin');
              return { items: [], sources: { zet: { status: 'live', itemCount: 0 } }, validUntil: new Date(clock + 10_000).toISOString() };
            },
          };
        }
        const [now, routes] = ROUTES[spec.id];
        return {
          now: () => now,
          fetch: async (url) => {
            upstream.push(url);
            const route = routes.find(([needle]) => url.includes(needle));
            if (!route) { missing.push(url); throw new Error(`no sample for ${url}`); }
            return new Response(route[1](), route[2] ? { headers: route[2] } : undefined);
          },
        };
      };
      return instance.rowsWritten;
    });

    const bodies = new Map<ModuleId, string>();
    for (const id of MODULE_IDS) {
      const response = await stub.fetch(new Request(`${FEED_ORIGIN}/api/data/${id}`));
      expect(response.status, id).toBe(200);
      bodies.set(id, await response.text());
    }
    expect(missing).toEqual([]);
    for (const [id, body] of bodies) {
      const status = (JSON.parse(body) as { status: string }).status;
      expect(status, `${id} is live from its sample`).toBe('live');
    }
    expect(MODULE_IDS).toHaveLength(15);
    const firstPass = upstream.length;
    expect(firstPass).toBeGreaterThanOrEqual(MODULE_IDS.length);

    const { rowsWritten, r2Puts, rows } = await runInDurableObject(stub, (instance: FeedDO, state) => ({
      rowsWritten: instance.rowsWritten - schema,
      r2Puts: instance.r2Puts,
      rows: state.storage.sql.exec<{ module: string; body: string }>('SELECT module, body FROM snapshot').toArray(),
    }));
    expect(rowsWritten).toBeLessThanOrEqual(MODULE_IDS.length + 2);
    // Every module but the twin's has its last-good row.
    expect(rows.map((row) => row.module).sort()).toEqual(MODULE_IDS.filter((id) => id !== 'zet-rt').sort());
    const large = [...bodies].filter(([id, body]) => id !== 'zet-rt' && new TextEncoder().encode(body).byteLength > R2_BODY_BYTES).map(([id]) => id);
    expect(r2Puts).toBe(large.length);
    for (const row of rows) {
      expect(row.body.startsWith('r2:'), row.module).toBe(large.includes(row.module as ModuleId));
    }
    for (const id of large) expect(await testEnv.MAPS!.head(r2LastGoodKey(id)), id).not.toBeNull();
    // The districts are the one layer ckan-geo still reads.
    expect(Object.keys((JSON.parse(bodies.get('ckan-geo')!) as { sources: object }).sources)).toEqual([CETVRTI_DATASET]);

    // Five seconds on, inside every module's ttl (the twin's runs to its validUntil, ten seconds): no upstream at all.
    clock += 5_000;
    for (const id of MODULE_IDS) await stub.fetch(new Request(`${FEED_ORIGIN}/api/data/${id}`));
    expect(upstream.length).toBe(firstPass);
    const after = await runInDurableObject(stub, (instance: FeedDO) => instance.rowsWritten - schema);
    expect(after).toBe(rowsWritten);
  });
});
