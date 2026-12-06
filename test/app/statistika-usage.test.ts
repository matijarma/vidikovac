// @vitest-environment happy-dom
// The usage disclosure of /statistika/ after the screens (rework L9): public
// page openings per surface and nothing else. No sessions, no screens, no
// cohort labels, no sentence about a dataset for the City; a day on which the
// engagement cap stopped counting says so, today in plain words.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PUBLIC_USAGE_ROWS, publicUsageReportProblems } from '../../shared/statistika-v2';
import { renderUsage } from '../../app/src/statistika/v2-render';
import { usageV2Fixture } from '../../e2e/statistika-v2-fixtures';

const here = dirname(fileURLToPath(import.meta.url));
const FORBIDDEN = [/sesij/i, /zaslon/i, /Grad Zagreb dobiva/i, /dobiva Grad Zagreb/i, /skup za Grad/i, /skupin/i, /kohort/i];

function text(el: Element | null): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function draw(report: ReturnType<typeof usageV2Fixture> | null, loading = false): HTMLElement {
  const root = document.createElement('div');
  renderUsage(root, { engagement: report, engagementError: null, loading });
  return root;
}

describe('the /statistika/ usage disclosure', () => {
  it('lists public openings per surface, then the folded rest and every page together', () => {
    const report = usageV2Fixture('sparse');
    expect(publicUsageReportProblems(report)).toEqual([]);
    const root = draw(report);
    const keys = [...root.querySelectorAll('tbody tr')].map((tr) => tr.getAttribute('data-usage'));
    expect(keys).toEqual([...PUBLIC_USAGE_ROWS.map((k) => `surface-${k}`), 'all']);
    expect(text(root.querySelector('tr[data-usage="surface-statistika"] th'))).toBe('Statistika');
    expect(text(root.querySelector('tr[data-usage="surface-dashboard"] th'))).toBe('Aplikacija');
    expect(text(root.querySelector('tr[data-usage="all"] td'))).toBe(String(report.cohorts[0]!.qualified.total));
  });

  it('never mentions sessions, screens, cohorts or a dataset for the City', () => {
    for (const shape of ['sparse', 'empty', 'busy'] as const) {
      const all = text(draw(usageV2Fixture(shape)));
      for (const word of FORBIDDEN) expect(all, `${shape} ${word}`).not.toMatch(word);
    }
    const unavailable = text(draw(null));
    for (const word of FORBIDDEN) expect(unavailable).not.toMatch(word);
  });

  it('says counting stopped today when the cap was reached today', () => {
    const report = usageV2Fixture('sparse');
    const today = new Date(Date.parse(`${report.window.throughDay}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const root = draw({ ...report, pausedDay: today });
    const line = root.querySelector('[data-usage-paused]');
    expect(line).not.toBeNull();
    expect(text(line)).toMatch(/^Brojanje je danas zaustavljeno/);
    expect(text(draw(report))).not.toMatch(/zaustavljeno/);
  });

  it('names an earlier capped day as incomplete', () => {
    const report = usageV2Fixture('sparse');
    const root = draw({ ...report, pausedDay: report.window.throughDay });
    const line = text(root.querySelector('[data-usage-paused]'));
    expect(line).toMatch(/zaustavljeno/);
    expect(line).toMatch(/nepotpun/);
    expect(line).not.toMatch(/danas/);
  });

  it('the page around it carries no sessions, screens or City dataset either', () => {
    const html = readFileSync(join(here, '../../app/statistika/index.html'), 'utf8');
    const section = html.slice(html.indexOf('<section id="koristenje"'), html.indexOf('<section id="provjeri"'));
    expect(section.length).toBeGreaterThan(0);
    for (const word of FORBIDDEN) expect(section, String(word)).not.toMatch(word);
  });
});
