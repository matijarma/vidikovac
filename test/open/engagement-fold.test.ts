// Page-engagement counters folded for the public usage report (rework L9): the
// public cohort alone, summed per day and surface, under the publication rule;
// days never merge; "every page together" is the published cells summed, so it
// can never reveal a dropped cell by subtraction.
import { describe, expect, it } from 'vitest';
import { ENGAGEMENT_COHORTS, ENGAGEMENT_EVENTS } from '../../shared/engagement';
import { SERVER_EVENTS } from '../../shared/metric-events';
import { PUBLIC_USAGE_ROWS, publicUsageReportProblems, type PublicUsageWindow } from '../../shared/statistika-v2';
import type { MetricsDailyRow } from '../../worker/metrics-rows';
import { PUBLISH_MIN_CELL, PUBLISH_ROUND_TO } from '../../worker/stats/export';
import { buildPublicUsage, foldUsage } from '../../worker/stats/engagement';
import { PUBLIC_SYSTEM_EVENTS } from '../../worker/stats/public';

function row(day: string, hour: number, event: string, dim1: string, dim2: string, count: number): MetricsDailyRow {
  return { day, hour, event, dim1, dim2, count };
}

const DAY = '2026-11-26';

describe('engagement vocabulary', () => {
  it('is server-only and outside the system report', () => {
    for (const event of ENGAGEMENT_EVENTS) {
      expect(SERVER_EVENTS as readonly string[]).toContain(event);
      expect(PUBLIC_SYSTEM_EVENTS as readonly string[]).not.toContain(event);
    }
    expect([...ENGAGEMENT_COHORTS]).toEqual(['public']);
  });
});

describe('foldUsage', () => {
  it('sums the hours of a day per surface, and ignores rows of the retired session cohorts', () => {
    const cells = foldUsage([
      row(DAY, 9, 'page_visible', 'dashboard', 'session-venue', 120),
      row(DAY, 9, 'page_visible', 'dashboard', 'session-evaluation', 40),
      row(DAY, 9, 'page_visible', 'dashboard', 'public', 6),
      row(DAY, 15, 'page_visible', 'dashboard', 'public', 6),
      row(DAY, 9, 'page_visible', 'statistika', 'public', 23),
    ]);
    expect(cells).toEqual([
      { month: '2026-11', day: DAY, hour: '', event: 'page_visible', dim1: 'dashboard', dim2: '', count: 10 },
      { month: '2026-11', day: DAY, hour: '', event: 'page_visible', dim1: 'statistika', dim2: '', count: 25 },
    ]);
  });

  it('never merges days, folds a small surface-day into the day\'s ostalo, and drops what even that cannot protect', () => {
    const cells = foldUsage([
      row('2026-11-25', 9, 'page_visible', 'sources', 'public', 6),
      row('2026-11-26', 9, 'page_visible', 'sources', 'public', 6),
      row('2026-11-26', 9, 'page_visible', 'privacy', 'public', 3),
      row('2026-11-26', 11, 'page_visible', 'privacy', 'public', 4),
    ]);
    // 6 + 6 across two days would pass the threshold; the fold must not add them.
    // On the 26th, sources 6 + privacy 7 fold into the day's ostalo: 13 -> 15.
    expect(cells).toEqual([
      { month: '2026-11', day: '2026-11-26', hour: '', event: 'page_visible', dim1: 'ostalo', dim2: 'ostalo', count: 15 },
    ]);
    for (const c of cells) {
      expect(c.count).toBeGreaterThanOrEqual(PUBLISH_MIN_CELL);
      expect(c.count % PUBLISH_ROUND_TO).toBe(0);
    }
  });

  it('keeps the two milestones as separate events and drops unknown cohorts, surfaces and events', () => {
    const cells = foldUsage([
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
    expect(cells.map((c) => [c.event, c.dim1, c.count])).toEqual([
      ['page_engaged', 'statistika', 10],
      ['page_visible', 'statistika', 10],
    ]);
  });
});

describe('buildPublicUsage', () => {
  const window: PublicUsageWindow = { days: 7, fromDay: '2026-11-20', throughDay: '2026-11-26', timeZone: 'Europe/Zagreb', completedDaysOnly: true };
  const rows = [
    row('2026-11-26', 9, 'page_visible', 'dashboard', 'public', 41),
    row('2026-11-26', 9, 'page_engaged', 'dashboard', 'public', 12),
    row('2026-11-26', 9, 'page_visible', 'about', 'public', 7),
    row('2026-11-26', 9, 'page_visible', 'sources', 'public', 4),
    row('2026-11-25', 9, 'page_visible', 'statistika', 'public', 18),
    // Today: counting, never published.
    row('2026-11-27', 9, 'page_visible', 'statistika', 'public', 90),
  ];

  it('lists every surface and the folded rest in wire order; every page together is the published cells summed', () => {
    const report = buildPublicUsage({ cells: foldUsage(rows), pausedDay: null }, window, 0);
    expect(publicUsageReportProblems(report)).toEqual([]);
    expect(report.surfaces.map((s) => s.surface)).toEqual([...PUBLIC_USAGE_ROWS]);
    const by = Object.fromEntries(report.surfaces.map((s) => [s.surface, s]));
    expect(by.dashboard!.qualified.daily.at(-1)).toBe(40);
    expect(by.dashboard!.interacted.daily.at(-1)).toBe(10);
    // about 7 + sources 4 fold into ostalo: 11 -> 10.
    expect(by.ostalo!.qualified.daily.at(-1)).toBe(10);
    expect(by.about!.qualified.total).toBeNull();
    expect(by.statistika!.qualified.daily.at(-2)).toBe(20);
    expect(report.cohorts.map((c) => c.cohort)).toEqual(['public']);
    expect(report.cohorts[0]!.qualified.daily.slice(-2)).toEqual([20, 50]);
    expect(report.cohorts[0]!.qualified.total).toBe(70);
    expect(report.pausedDay).toBeNull();
  });

  it('keeps a paused day only when it is today or a day of the window', () => {
    const cells = foldUsage(rows);
    expect(buildPublicUsage({ cells, pausedDay: '2026-11-27' }, window, 0).pausedDay).toBe('2026-11-27');
    expect(buildPublicUsage({ cells, pausedDay: '2026-11-22' }, window, 0).pausedDay).toBe('2026-11-22');
    expect(buildPublicUsage({ cells, pausedDay: '2026-11-01' }, window, 0).pausedDay).toBeNull();
    for (const pausedDay of ['2026-11-27', '2026-11-22']) expect(publicUsageReportProblems(buildPublicUsage({ cells, pausedDay }, window, 0))).toEqual([]);
  });

  it('the contract check refuses an every-pages figure that is not the surfaces summed', () => {
    const report = buildPublicUsage({ cells: foldUsage(rows), pausedDay: null }, window, 0);
    const daily = [...report.cohorts[0]!.qualified.daily];
    daily[daily.length - 1] = 55;
    const forged = { ...report, cohorts: [{ ...report.cohorts[0]!, qualified: { total: 75, daily } }] };
    expect(publicUsageReportProblems(forged).join()).toMatch(/must be the surfaces' published cells summed/);
  });
});
