import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { transitReportResponse, transitTodayResponse } from '../../worker/twin/history-reader';
import { publicTransitTodayProblems } from '../../shared/statistika-v2-today';
import { catalogueFixture, DEFAULT_QUERY, FIXTURE_NOW, reportFixture, todayFixture } from '../../e2e/statistika-v2-fixtures';

const BASE = env as unknown as Env;
const q = DEFAULT_QUERY;
const todayUrl = new URL(`https://site.test/api/statistika/v2/today?platform=${q.platform}&route=${q.route}&direction=${q.direction}&proxy=${q.proxy}&mode=tram`);
const catalogue = async () => catalogueFixture('ready');

describe('public partial-day annotation', () => {
  it('keeps the historical observation start while marking only the new activation day partial', async () => {
    const scoped = { ...BASE, HISTORY_CANONICAL_FROM: '2026-11-27' };
    const fixture = todayFixture('ready', { now: FIXTURE_NOW });
    const response = await transitTodayResponse(scoped, todayUrl, FIXTURE_NOW, { catalogue, today: async () => fixture });
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect(body).toMatchObject({ observedSinceMs: fixture.observedSinceMs, partialCollection: true });
    expect(publicTransitTodayProblems(body)).toEqual([]);
    const next = FIXTURE_NOW + 86_400_000;
    const following = await transitTodayResponse(scoped, todayUrl, next, { catalogue, today: async () => todayFixture('ready', { now: next }) });
    expect(await following.json()).not.toHaveProperty('partialCollection');
  });

  it('uses the Zagreb civil date rather than the UTC date for the partial-day marker', async () => {
    const at = Date.parse('2026-11-27T23:15:00Z');
    const response = await transitTodayResponse({ ...BASE, HISTORY_CANONICAL_FROM: '2026-11-28' }, todayUrl, at,
      { catalogue, today: async () => todayFixture('ready', { now: at }) });
    expect(await response.json()).toMatchObject({ serviceDate: '2026-11-28', partialCollection: true });
  });

  it.each([
    { boundary: '2026-11-26', included: true },
    { boundary: '2026-11-27', included: false },
    { boundary: '2026-08-01', included: false },
  ])('marks closed partial days only inside the requested period ($boundary)', async ({ boundary, included }) => {
    const fixture = reportFixture('ready');
    const response = await transitReportResponse({ ...BASE, HISTORY_CANONICAL_FROM: boundary },
      new URL('https://site.test/api/statistika/v2?days=90'), new Date(FIXTURE_NOW), { catalogue, history: async () => fixture });
    const body = await response.json<Record<string, unknown>>();
    if (included) expect(body.partialCollectionDays).toEqual([boundary]);
    else expect(body).not.toHaveProperty('partialCollectionDays');
    expect(body.collected).toEqual(fixture.collected);
    expect(body.completeness).toEqual(fixture.completeness);
  });
});
