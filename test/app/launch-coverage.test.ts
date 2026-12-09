// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { catalogueFixture, DEFAULT_PLATFORM, FIXTURE_NOW, reportFixture, todayFixture } from '../../e2e/statistika-v2-fixtures';
import { renderPeriodAnswer, renderToday } from '../../app/src/statistika/v2-render';
import { choiceNames, type Choice } from '../../app/src/statistika/v2-state';
import { publicTransitTodayProblems } from '../../shared/statistika-v2-today';
import { publicTransitReportProblems } from '../../shared/statistika-v2';
import { isReport } from '../../app/src/statistika/v2-api';

const choice: Choice = { platform: DEFAULT_PLATFORM, route: '6', direction: 1, proxy: 'arrival' };
const catalogue = catalogueFixture('ready');
const names = choiceNames(catalogue, choice);
const text = (element: Element) => (element.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('honest migration-day statistics', () => {
  it('accepts only a boolean partial marker without weakening the public field allowlist', () => {
    const fixture = todayFixture('ready');
    expect(publicTransitTodayProblems({ ...fixture, partialCollection: true })).toEqual([]);
    expect(publicTransitTodayProblems({ ...fixture, partialCollection: 'yes' }).length).toBeGreaterThan(0);
    expect(publicTransitTodayProblems({ ...fixture, partialCollection: true, vehicleIds: ['private'] }).length).toBeGreaterThan(0);
  });

  it('rejects malformed, repeated or non-calendar partial dates on the public report', () => {
    const fixture = reportFixture('ready');
    expect(publicTransitReportProblems({ ...fixture, partialCollectionDays: ['2026-11-26'] })).toEqual([]);
    for (const partialCollectionDays of ['2026-11-26', ['private-id'], ['2026-02-30'], ['2026-11-26', '2026-11-26']]) {
      expect(publicTransitReportProblems({ ...fixture, partialCollectionDays }).length).toBeGreaterThan(0);
      expect(isReport({ ...fixture, partialCollectionDays })).toBe(false);
    }
  });

  it('does not compare a partial new day to a full timetable merely because old history was imported', () => {
    const original = todayFixture('ready');
    expect(original.observedSinceMs!).toBeLessThan(original.window.fromMs);
    const marked = { ...original, partialCollection: true };
    const root = document.createElement('section');
    renderToday(root, { today: marked, error: null, loading: false, now: FIXTURE_NOW, mode: 'tram', choice, names, crossings: catalogue.crossings });
    const lead = text(root.querySelector('[data-sv="today-lead"]')!);
    expect(lead).toContain('novoj adresi');
    expect(lead).toContain('od sutra');
    expect(lead).not.toContain('po voznom redu');
    expect(marked.observedSinceMs).toBe(original.observedSinceMs);
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps a closed partial day visible in period results without inventing extra measurements', () => {
    const fixture = reportFixture('ready');
    const marked = { ...fixture, partialCollectionDays: ['2026-11-26'] };
    const root = document.createElement('section');
    renderPeriodAnswer(root, { report: marked, choice, names, mode: 'tram' });
    expect(text(root)).toContain('Djelomični dani');
    expect(text(root)).toContain('26. 11. 2026.');
    expect(marked.completeness).toEqual(fixture.completeness);
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });
});
