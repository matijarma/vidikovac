import {test,expect} from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import {appReady,experienceSnapshots,installExperienceFixture,FIXTURE_DASHBOARD} from './experience-fixtures';
import {installCityFixture,cityEvents,CITY_VENUE} from './city-fixtures';
import {fulfillPublicMap} from '../scripts/review-maps.mjs';

test('320px search keeps a complete stop result above navigation and the keyboard',async({page})=>{
  await page.setViewportSize({width:320,height:568});
  const snapshots=await experienceSnapshots();cityEvents(snapshots.dogadanja);
  const app=await installExperienceFixture(page,snapshots);await installCityFixture(page);
  await page.route('**/maps/**',route=>fulfillPublicMap(route));
  await page.goto(FIXTURE_DASHBOARD);
  await appReady(page);
  await page.locator('.ki-tab[data-layer=u-pokretu]').click();
  const search=page.getByTestId('transport-search');
  await search.fill('Trg bana');
  const first=page.getByRole('option').first();
  await expect(first).toHaveAttribute('data-action','select-stop');
  await expect(page.getByTestId('transport-workspace')).toHaveAttribute('data-sheet','open');
  const visible=()=>page.evaluate(()=>{
    const row=document.querySelector('[role=option]')!.getBoundingClientRect();
    const body=document.querySelector('.t-sheet-body')!.getBoundingClientRect();
    const nav=document.querySelector('.ki-tabs')!.getBoundingClientRect();
    const viewport=visualViewport!;
    return row.top>=body.top&&row.bottom<=Math.min(body.bottom,nav.top,viewport.offsetTop+viewport.height)+1;
  });
  await expect.poll(visible).toBe(true);
  await page.screenshot({path:'test-results/readable-city/search-320.png'});
  // Chromium automation has no physical keyboard. Exercise VisualViewport
  // occlusion directly, without shrinking the layout viewport or map canvas.
  await page.evaluate(()=>{
    Object.defineProperty(visualViewport,'height',{value:290,configurable:true});
    visualViewport!.dispatchEvent(new Event('resize'));
  });
  await expect.poll(visible).toBe(true);
  await page.screenshot({path:'test-results/readable-city/search-keyboard.png'});
  await search.press('ArrowDown');await search.press('Enter');
  await expect(page.getByTestId('stop-title')).toContainText('Trg bana');
  await page.locator('[data-action=clear-selection]').click();
  await expect(search).toHaveValue('Trg bana');
  await search.fill('zzzz-unfindable');
  await expect(page.getByTestId('transport-detail')).toContainText('Nema rezultata');
  await page.reload();
  await expect(search).toHaveValue('zzzz-unfindable');
  await expect(page.getByTestId('transport-workspace')).toHaveAttribute('data-sheet','open');
  expect(app.forbidden).toEqual([]);
});

test('save, leave, retrieve, reload and keyboard search remain private',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  const snapshots=await experienceSnapshots();cityEvents(snapshots.dogadanja);
  const app=await installExperienceFixture(page,snapshots);await installCityFixture(page);
  await page.route('**/maps/**',route=>fulfillPublicMap(route));
  await page.goto(FIXTURE_DASHBOARD);
  await appReady(page);
  await page.locator('.ki-tab[data-layer=u-pokretu]').click();
  await page.getByTestId('transport-search').fill('Gavella');
  await page.getByTestId('transport-search').press('ArrowDown');
  await page.getByTestId('transport-search').press('Enter');
  await page.locator('[data-action=city-save]').click();
  await page.getByTestId('tab-more').click();
  await expect(page.getByTestId('saved-section')).toContainText('Gavella');
  await page.getByTestId('saved-section').getByRole('link').click();
  await expect(page.getByTestId('city-detail')).toHaveAttribute('data-place-id',CITY_VENUE.id);
  await page.reload();
  await expect(page.getByTestId('city-detail')).toContainText('Gavella');
  // Private: the saved place stays in the page, with no socket and no request to a retired route.
  expect(app.forbidden).toEqual([]);
  const audit=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa','wcag22aa']).analyze();
  expect(audit.violations.filter(v=>v.impact==='serious'||v.impact==='critical').map(v=>v.id)).toEqual([]);
});

for(const dpr of [1,2,3])test(`handheld map keeps CSS symbol scale at DPR ${dpr}`,async({browser})=>{
  const context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:dpr});
  try {
    const page=await context.newPage();
    const snapshots=await experienceSnapshots();cityEvents(snapshots.dogadanja);
    await installExperienceFixture(page,snapshots);await installCityFixture(page);
    await page.route('**/maps/**',route=>fulfillPublicMap(route));
    await page.goto(FIXTURE_DASHBOARD);
    await appReady(page);
    await page.locator('.ki-tab[data-layer=u-pokretu]').click();
    await expect(page.getByTestId('map-canvas')).toHaveAttribute('data-map-status','ready',{timeout:30000});
    await expect(page.getByTestId('map-canvas')).toHaveAttribute('data-presentation-profile','handheld');
    const dimensions=await page.locator('.maplibregl-canvas').evaluate(canvas=>({
      css:canvas.getBoundingClientRect().width,
      bitmap:(canvas as HTMLCanvasElement).width,
      dpr:devicePixelRatio,
    }));
    expect(dimensions.css).toBe(390);
    expect(dimensions.dpr).toBe(dpr);
    expect(dimensions.bitmap).toBeGreaterThanOrEqual(dimensions.css);
    await page.screenshot({path:`test-results/readable-city/map-dpr-${dpr}.png`});
  } finally {await context.close();}
});
