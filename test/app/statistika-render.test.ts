// @vitest-environment happy-dom
// The headline tiles of /statistika/ over the v1 wire: a people count whose
// days all published nothing (daily all null, total 0) is drawn as a dash, not
// as a 0, because the threshold cannot tell "under 10" from "nobody".
import { beforeEach, describe, expect, it } from 'vitest';
import type { PublicStats } from '../../shared/statistika';
import { NO_PUBLISHED_NUMBER, isPublished, publishedCount, renderKpis, renderScope, renderTrams, renderHitno } from '../../app/src/statistika/render';
import { statistikaFixture } from '../../e2e/statistika-fixtures';

function tiles(): { value: string; label: string; sub: string }[] {
  return [...document.querySelectorAll('.st-kpi')].map((el) => ({
    value: el.querySelector('.st-kpi-value')?.textContent ?? '',
    label: el.querySelector('.st-kpi-label')?.textContent ?? '',
    sub: el.querySelector('.st-kpi-sub')?.textContent ?? '',
  }));
}

/** The report with one scope's sessions published nowhere, as the wire says it: total 0, every day null. */
function unpublished(s: PublicStats, scope: 'venue' | 'evaluation'): PublicStats {
  const ev = s[scope].session_start;
  return { ...s, [scope]: { ...s[scope], session_start: { ...ev, total: 0, daily: ev.daily.map(() => null), hours: ev.hours.map(() => 0), wholeDay: 0 } } };
}

beforeEach(() => {
  document.body.innerHTML = '<div data-st="kpis" aria-busy="true"></div><div data-st="scope"></div>';
});

describe('the headline people counts', () => {
  it('keeps the v1 wire as it is: 0 in total, null for every day', () => {
    const s = statistikaFixture('empty', 30);
    expect(s.version).toBe(1);
    expect(s.venue.session_start.total).toBe(0);
    expect(s.venue.session_start.daily.every((v) => v === null)).toBe(true);
    expect(s.hitno.total).toBe(0);
    expect(isPublished(s.hitno)).toBe(false);
  });

  it('shows a dash, not a 0, where no day published a cell, and keeps the threshold note', () => {
    renderKpis(statistikaFixture('empty', 30));
    const [sessions, hitno] = tiles();
    expect(sessions.value).toBe(NO_PUBLISHED_NUMBER);
    expect(hitno.value).toBe(NO_PUBLISHED_NUMBER);
    expect(sessions.sub).toBe('nijedan dan nije prešao prag od 10');
    expect(hitno.sub).toBe('nijedan dan nije prešao prag od 10');
    expect(document.querySelector('[data-st="kpis"]')!.hasAttribute('aria-busy')).toBe(false);
  });

  it('shows the published number when a day published one, and a dash for a scope that published none', () => {
    const busy = statistikaFixture('busy', 30);
    expect(isPublished(busy.evaluation.session_start)).toBe(true);
    renderKpis(unpublished(busy, 'venue'));
    const [sessions] = tiles();
    expect(sessions.value).not.toBe(NO_PUBLISHED_NUMBER);
    expect(sessions.value).toBe(publishedCount(busy.evaluation.session_start));
    expect(sessions.sub).toBe(`lokacije ${NO_PUBLISHED_NUMBER}, privremeni zasloni ${publishedCount(busy.evaluation.session_start)}`);
  });

  it('puts the dash in the scope switch too', () => {
    const s = unpublished(statistikaFixture('busy', 30), 'venue');
    renderScope(s, 'evaluation', () => {});
    expect(document.querySelector('[data-scope="venue"] .st-scope-count')!.textContent).toBe(NO_PUBLISHED_NUMBER);
    expect(document.querySelector('[data-scope="evaluation"] .st-scope-count')!.textContent).toBe(publishedCount(s.evaluation.session_start));
    expect(document.querySelector('[data-scope="venue"]')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('labels the plan accuracy as the old model over trams and buses together', () => {
    renderKpis(statistikaFixture('busy', 30));
    const accuracy = tiles()[3];
    expect(accuracy.label).toBe('procjena unutar 50 m, stari model');
    expect(accuracy.sub).toMatch(/^30 s, tramvaji i autobusi zajedno, /);
    expect(accuracy.label).not.toContain('tramvaja');
  });

  it('does not present legacy mixed-mode graphs as validated forward tram predictions', () => {
    document.body.innerHTML = '<div data-st="trams"></div>';
    const stats = statistikaFixture('busy', 30);
    renderTrams({ ...stats, system: { ...stats.system, live: null } });
    const text = document.body.textContent ?? '';
    expect(text).toContain('tramvaji i autobusi zajedno');
    expect(text).toContain('30 s (zaglavlje)');
    expect(text).not.toContain('Cilj: najviše 10');
    expect(text).not.toContain('30 s unaprijed');
  });

  it('does not describe historical safety-page totals as uniformly filtered or human visits', () => {
    document.body.innerHTML = '<div data-st="kpis"></div><div data-st="hitno"></div>';
    const stats = statistikaFixture('busy', 30);
    renderKpis(stats);
    renderHitno(stats);
    const text = document.body.textContent ?? '';
    expect(text).toContain('moguće miješane metode brojanja; nije broj posjetitelja');
    expect(text).toContain('stari zapisi ostaju neklasificirani i nisu naknadno filtrirani');
    expect(text).not.toContain('Broji se svako otvaranje osim robota');
  });
});
