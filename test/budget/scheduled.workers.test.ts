import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { HISTORY_WATCHDOG_MONTHS, recentZagrebMonths } from '../../worker/do/names';
import worker from '../../worker/index';

// The ten-minute cron (worker/index.ts scheduled): the twin's watchdog and the catalogue's look at the timetable
// every run; the history months only at the first run of each hour. History every ten minutes would be 4 x 144 = 576 requests a day against
// the class's ceiling; hourly it is 96 (L6's integration item, decided 5 Dec 2026).

function counting(): { namespace: DurableObjectNamespace; pokes: string[] } {
  const pokes: string[] = [];
  const namespace = {
    idFromName: (name: string) => ({ name, toString: () => name }),
    get: (id: { name: string }) => ({
      ensureRunning: async () => {
        pokes.push(id.name);
        return { alarmMs: null, armed: false };
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { namespace, pokes };
}

async function cron(scheduledTime: number) {
  const twin = counting(), catalogue = counting(), history = counting();
  const testEnv = { ...(env as unknown as Env), TWIN_DO: twin.namespace, CATALOGUE_DO: catalogue.namespace,
    HISTORY_DO: history.namespace } as Env;
  const controller = { scheduledTime, cron: '*/10 * * * *', noRetry: () => undefined } as ScheduledController;
  await worker.scheduled(controller, testEnv);
  return { twin: twin.pokes, catalogue: catalogue.pokes, history: history.pokes };
}

describe('the scheduled watchdog', () => {
  it('pokes the twin and the catalogue every run, and the last four history months at the first run of an hour', async () => {
    const first = await cron(Date.parse('2026-12-05T21:00:00Z'));
    expect(first.twin).toHaveLength(1);
    expect(first.catalogue).toHaveLength(1);
    expect(first.history).toEqual(['history:2026-12', 'history:2026-11', 'history:2026-10', 'history:2026-09']);
    for (const minute of [10, 20, 30, 40, 50]) {
      const later = await cron(Date.parse(`2026-12-05T21:${minute}:00Z`));
      expect(later.twin, `:${minute}`).toHaveLength(1);
      expect(later.catalogue, `:${minute}`).toHaveLength(1);
      expect(later.history, `:${minute}`).toEqual([]);
    }
  });

  it('a day of runs pokes history 96 times', async () => {
    let total = 0;
    for (let run = 0; run < 144; run++) total += (await cron(Date.parse('2026-12-05T00:00:00Z') + run * 600_000)).history.length;
    expect(total).toBe(24 * HISTORY_WATCHDOG_MONTHS);
  });

  it('counts months in Zagreb time, across the year', () => {
    // 23:30 UTC on 30 November is already 1 December in Zagreb.
    expect(recentZagrebMonths(Date.parse('2026-11-30T23:30:00Z'), 4)).toEqual(['2026-12', '2026-11', '2026-10', '2026-09']);
    expect(recentZagrebMonths(Date.parse('2027-02-10T12:00:00Z'), 4)).toEqual(['2027-02', '2027-01', '2026-12', '2026-11']);
  });
});
