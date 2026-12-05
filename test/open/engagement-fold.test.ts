// Page-engagement counters stay out of the City's set and the public report,
// and their own folded read keeps every day apart. One cohort is left: public.
import { describe, expect, it } from 'vitest';
import { ENGAGEMENT_COHORTS, ENGAGEMENT_EVENTS } from '../../shared/engagement';
import type { MetricsDailyRow } from '../../worker/metrics-rows';
import { SERVER_EVENTS } from '../../shared/metric-events';
import { CITY_EXCLUDED_EVENTS, CITY_MIN_CELL, CITY_ROUND_TO, cityCsv, cityRows } from '../../worker/stats/export';
import { foldEngagement } from '../../worker/stats/engagement';
import { PUBLIC_USAGE_EVENTS, foldPublic } from '../../worker/stats/public';

function row(day: string, hour: number, event: string, dim1: string, dim2: string, count: number): MetricsDailyRow {
  return { day, hour, event, dim1, dim2, count };
}

const DAY = '2026-11-26';

describe('engagement vocabulary', () => {
  it('is server-only, outside the City set and outside the public report', () => {
    for (const event of ENGAGEMENT_EVENTS) {
      expect(SERVER_EVENTS as readonly string[]).toContain(event);
      expect(CITY_EXCLUDED_EVENTS.has(event)).toBe(true);
      expect(PUBLIC_USAGE_EVENTS as readonly string[]).not.toContain(event);
    }
  });
});

describe('engagement never enters the City or venue export', () => {
  const engagement = [
    row(DAY, 10, 'page_visible', 'statistika', 'public', 500),
    row(DAY, 10, 'page_engaged', 'statistika', 'public', 200),
    row(DAY, 10, 'page_visible', 'dashboard', 'public', 120),
  ];
  const venue = [row(DAY, 10, 'session_start', 'kiosk', 'donji-grad', 25)];

  it('leaves grad.csv, cityRows and publicCells exactly as without it', () => {
    expect(cityRows([...venue, ...engagement])).toEqual(cityRows(venue));
    expect(cityCsv([...venue, ...engagement])).toBe(cityCsv(venue));
    expect(cityCsv(engagement)).not.toMatch(/page_/);
    const folded = foldPublic([...venue, ...engagement]);
    expect(Object.keys(folded).sort()).toEqual(['city', 'evaluation']);
    expect(folded).toEqual(foldPublic(venue));
  });
});

describe('foldEngagement', () => {
  it('has the public cohort alone, and ignores rows of the retired session cohorts', () => {
    const cells = foldEngagement([
      row(DAY, 9, 'page_visible', 'dashboard', 'session-venue', 120),
      row(DAY, 9, 'page_visible', 'dashboard', 'session-evaluation', 40),
      row(DAY, 9, 'page_visible', 'dashboard', 'public', 12),
      row(DAY, 9, 'page_visible', 'statistika', 'public', 23),
    ]);
    expect(Object.keys(cells)).toEqual(['public']);
    expect([...ENGAGEMENT_COHORTS]).toEqual(['public']);
    expect(cells.public).toEqual([
      { month: '2026-11', day: DAY, hour: '9', event: 'page_visible', dim1: 'dashboard', dim2: '', count: 10 },
      { month: '2026-11', day: DAY, hour: '9', event: 'page_visible', dim1: 'statistika', dim2: '', count: 25 },
    ]);
  });

  it('never merges days, and only publishes rounded cells at or over the threshold', () => {
    const cells = foldEngagement([
      row('2026-11-25', 9, 'page_visible', 'sources', 'public', 6),
      row('2026-11-26', 9, 'page_visible', 'sources', 'public', 6),
      row('2026-11-26', 9, 'page_visible', 'privacy', 'public', 3),
      row('2026-11-26', 11, 'page_visible', 'privacy', 'public', 4),
    ]);
    // 6 + 6 across two days would pass the threshold; the fold must not add them.
    // On the 26th, sources 6 + privacy 3 (hour 9) + privacy 4 (hour 11) fold into the day's ostalo: 13 -> 15.
    expect(cells.public).toEqual([
      { month: '2026-11', day: '2026-11-26', hour: '', event: 'page_visible', dim1: 'ostalo', dim2: 'ostalo', count: 15 },
    ]);
    for (const c of cells.public) {
      expect(c.count).toBeGreaterThanOrEqual(CITY_MIN_CELL);
      expect(c.count % CITY_ROUND_TO).toBe(0);
    }
  });

  it('keeps the two milestones as separate events and drops unknown cohorts, surfaces and events', () => {
    const cells = foldEngagement([
      row(DAY, 9, 'page_visible', 'statistika', 'public', 10),
      row(DAY, 9, 'page_engaged', 'statistika', 'public', 10),
      row(DAY, 9, 'page_visible', 'statistika', 'dev', 50),
      row(DAY, 9, 'page_visible', 'statistika', '', 50),
      row(DAY, 9, 'page_visible', 'admin', 'public', 50),
      row(DAY, 9, 'page_visible', 'landing', 'public', 50),
      row(DAY, 9, 'page_visible', 'code-entry', 'public', 50),
      row(DAY, 9, 'page_visible', 'kiosk-setup', 'public', 50),
      row(DAY, 9, 'session_start', 'statistika', 'public', 50),
    ]);
    expect(cells.public.map((c) => [c.event, c.dim1, c.count])).toEqual([
      ['page_engaged', 'statistika', 10],
      ['page_visible', 'statistika', 10],
    ]);
  });

  it('counts the app at / (dashboard) and /o-aplikaciji/ (about) under public', () => {
    const cells = foldEngagement([
      row(DAY, 9, 'page_visible', 'dashboard', 'public', 10),
      row(DAY, 9, 'page_visible', 'about', 'public', 10),
    ]);
    expect(cells.public.map((c) => [c.event, c.dim1, c.count])).toEqual([
      ['page_visible', 'about', 10],
      ['page_visible', 'dashboard', 10],
    ]);
  });
});
