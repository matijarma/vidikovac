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
  const app=await installExperienceFixture(page,snapshots);await installCityFixture(page);
  await page.route('**/maps/**',route=>fulfillPublicMap(route));
  await page.goto(FIXTURE_DASHBOARD);
  await page.locator('.ki-tab[data-layer=u-pokretu]').first().click();
  const search=page.getByTestId('transport-search');await search.fill('Gavella');
  await expect(page.locator(`[data-action=select-place][data-id=${CITY_VENUE.id}]`)).toBeVisible();
  await search.press('Enter');
  await expect(page.getByTestId('city-detail')).toContainText('Gavella');
  await page.locator('.city-event').getByText('Večer u Gavelli').click();
  await expect(page.getByTestId('event-detail')).toContainText('Večer u Gavelli');
  await page.locator('.ki-tab[data-layer=u-pokretu]').first().click();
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
