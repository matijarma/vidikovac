import {test,expect} from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { analyzeAtRest } from './axe-at-rest';
import {experienceSnapshots,installExperienceFixture,FIXTURE_DASHBOARD} from './experience-fixtures';
import {cityEvents,installCityFixture,CITY_VENUE} from './city-fixtures';
import {fulfillPublicMap} from '../scripts/review-maps.mjs';

for(const light of [false,true])test(`city discovery: accessible venue, event, heritage and street paths${light?' without a map':''}`,async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.addInitScript(light=>{localStorage.setItem('vidikovac-theme','light');localStorage.setItem('vidikovac-lagano',light?'1':'0');},light);
  const snapshots=await experienceSnapshots();cityEvents(snapshots.dogadanja);
  const extra = [
    ['kultura-zg', 'kultura-zagreb', 'Film u Gavelli', 'https://kulturazagreb.hr/film'],
    ['programi', 'kgz', 'Čitanje u Gavelli', 'https://kgz.hr/citanje'],
  ] as const;
  const start = Date.parse(snapshots.dogadanja.items[0]!.at!);
  for (const [i, [module, source, title, link]] of extra.entries()) snapshots[module].items.unshift({
    id: 'city-browser-event', module, kind: 'event', tier: 'open', title, link,
    at: new Date(start + (i + 1) * 3_600_000).toISOString(), dateBasis: 'event',
    data: { source, precision: 'time', venue: CITY_VENUE.name },
  });
  const app=await installExperienceFixture(page,snapshots);await installCityFixture(page);
  await page.route('**/maps/**',route=>fulfillPublicMap(route));
  await page.goto(FIXTURE_DASHBOARD);
  await page.locator('.ki-tab[data-layer=u-pokretu]').first().click();
  const search=page.getByTestId('transport-search');await search.fill('Gavella');
  await expect(page.locator(`[data-action=select-place][data-id=${CITY_VENUE.id}]`)).toBeVisible();
  await search.press('Enter');
  await expect(page.getByTestId('city-detail')).toContainText('Gavella');
  for (const [module, , title, link] of [['dogadanja', 'kulturpunkt', 'Večer u Gavelli', 'https://www.gavella.hr/'] as const, ...extra]) {
    if (module !== 'dogadanja') {
      await search.fill('Gavella');
      await page.locator(`[data-action=select-place][data-id=${CITY_VENUE.id}]`).click();
    }
    await page.getByTestId('city-detail').getByRole('button', { name: new RegExp(title) }).click();
    const detail = page.getByTestId('event-detail');
    await expect(detail).toContainText(title);
    await expect(detail.locator('a.link-ext')).toHaveAttribute('href', link!);
    await expect(detail.locator(`[data-action=ics-item][data-module="${module}"]`)).toBeVisible();
    await expect(detail.locator(`[data-action=share-item][data-module="${module}"]`)).toBeVisible();
    await page.locator('.ki-tab[data-layer=u-pokretu]').first().click();
  }
  await search.fill('Ilica');await page.locator('[data-action=select-street]').first().click();
  await expect(page.getByTestId('street-story')).toContainText('Opis imena iz izvornog registra.');
  await search.fill('Povijesna');await page.locator('[data-action=select-place]').first().click();
  await expect(page.getByTestId('city-detail')).toContainText('Obuhvat zaštite, ne ulaz');
  // Bikes are a search, not a group or a category (WP4): the station's detail says what it lends and what it takes back.
  await search.fill('BAJS');await page.locator('[data-action=select-place][data-id=bajs-test-bike]').click();
  await expect(page.getByTestId('city-detail')).toContainText('BAJS Trg');
  await expect(page.getByTestId('city-detail').locator('.city-bike-count')).toHaveText(['4','0']);
  await expect(page.getByTestId('city-detail')).toContainText('mjesta za povrat');
  const violations=(await analyzeAtRest(page,()=>new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa','wcag22aa']).analyze())).violations;
  expect(violations.filter(v=>v.impact==='serious'||v.impact==='critical').map(v=>({id:v.id,targets:v.nodes.map(n=>n.target)}))).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  if(light)expect(await page.locator('canvas').count()).toBe(0);
  expect(app.forbidden).toEqual([]);
});

test('a station shows a new air observation, exposes a failure, and retries concentrations separately', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('vidikovac-lagano', '1'));
  const app = await installExperienceFixture(page, await experienceSnapshots());
  await installCityFixture(page);
  const first = '2026-09-11T11:30:00.000Z';
  const second = '2026-09-11T12:00:00.000Z';
  const pollutantTime = '2026-09-11T11:45:00.000Z';
  let observedAt = first;
  let airRequests = 0;
  await page.route('**/api/city/live', (route) => route.fulfill({ json: {
    schema: 1, generatedAt: new Date(app.now()).toISOString(),
    sources: [{ id: 'air', name: 'Air monitoring', url: 'https://example.test/air', licence: 'Open', status: 'live', count: 1 }],
    air: [{ id: '1', name: 'Zagreb Centar', lon: 15.97, lat: 45.81, index: 2, observedAt }], bikes: [], consultations: [],
  } }));
  await page.route('**/api/city/air?station=1', (route) => {
    airRequests += 1;
    if (airRequests === 2) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    return route.fulfill({ json: { pollutants: [airRequests === 1 ? { name: 'PM10', value: 23, index: null } : { name: 'PM10', value: 41, index: null, observedAt: pollutantTime }] } });
  });
  await page.goto(FIXTURE_DASHBOARD);
  await page.locator('.ki-tab[data-layer=u-pokretu]').first().click();
  await page.getByTestId('transport-search').fill('Zagreb Centar');
  await page.locator('[data-action=select-place][data-id=air-1]').click();
  const details = page.locator('[data-city-air="1"]');
  await expect(details).toContainText('23 µg/m³');
  await expect(details.locator('time')).toHaveCount(0);
  observedAt = second;
  await page.clock.fastForward(61_000);
  const retry = details.locator('[data-action=retry-air-details]');
  await expect(retry).toBeVisible();
  await expect(details).not.toContainText('23 µg/m³');
  await expect(page.locator('[data-air-index] time')).toHaveAttribute('datetime', second);
  await retry.click();
  await expect(details).toContainText('41 µg/m³');
  await expect(details.locator('time')).toHaveAttribute('datetime', pollutantTime);
  expect(airRequests).toBe(3);
});

test('a saved city selection survives the polls, and nothing about it leaves the page',async({page})=>{
  await page.setViewportSize({width:1440,height:900});
  const snapshots=await experienceSnapshots();cityEvents(snapshots.dogadanja);
  const app=await installExperienceFixture(page,snapshots);await installCityFixture(page);
  await page.route('**/maps/**',route=>fulfillPublicMap(route));
  await page.goto(FIXTURE_DASHBOARD);
  // No domain bar at the desk (WP4): Karta stands beside Sada on the page, its search field in the first view.
  await page.getByTestId('transport-search').fill('Gavella');await page.locator('[data-action=select-place]').first().click();
  await page.locator('[data-action=city-save]').click();
  await expect(page.locator('[data-action=city-save]')).toHaveText('Spremljeno');
  await page.clock.fastForward(65_000);
  await expect(page.getByTestId('city-detail')).toContainText('Gavella');
  await expect(page.locator('[data-action=city-save]')).toHaveText('Spremljeno');
  // There is no screen to present on any more (rework 2026-12), and the saved place stays on this device.
  await expect(page.locator('[data-testid=share-city], [data-testid=present-view]')).toHaveCount(0);
  expect(app.forbidden).toEqual([]);
});
