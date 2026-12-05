// worker/twin/hour-counters.ts: the twin's counters leave once an hour, each
// row naming the Zagreb hour it counted, and a failed send is not lost.
import { describe, expect, it } from 'vitest';
import { HourCounters, hourKey, type HourCounterRow } from '../../worker/twin/hour-counters';

const H = Date.UTC(2026, 11, 14, 5, 0, 0); // 06:00 in Zagreb

describe('hour counters', () => {
  it('sums in memory and sends once on the first call of the next hour', async () => {
    const sent: HourCounterRow[][] = [];
    const send = async (rows: HourCounterRow[]) => { sent.push(rows); };
    const counters = new HourCounters();
    await counters.flushIfHourChanged(H + 10_000, send);
    counters.add('twin_tick', 'ok', 'warm');
    counters.add('twin_tick', 'ok', 'warm');
    counters.add('twin_hindsight', '10s', 'lt25', 7);
    for (let t = H + 20_000; t < H + 3_600_000; t += 10_000) await counters.flushIfHourChanged(t, send);
    expect(sent).toHaveLength(0);
    await counters.flushIfHourChanged(H + 3_600_000 + 2_000, send);
    expect(sent).toEqual([[
      { day: '2026-12-14', hour: 6, event: 'twin_tick', dim1: 'ok', dim2: 'warm', count: 2 },
      { day: '2026-12-14', hour: 6, event: 'twin_hindsight', dim1: '10s', dim2: 'lt25', count: 7 },
    ]]);
    counters.add('twin_tick', 'unchanged', 'warm');
    expect(counters.rows()).toEqual([{ day: '2026-12-14', hour: 7, event: 'twin_tick', dim1: 'unchanged', dim2: 'warm', count: 1 }]);
  });

  it('keeps a failed hour and sends it with the next one; survives a checkpoint', async () => {
    const counters = new HourCounters();
    await counters.flushIfHourChanged(H, async () => {});
    counters.add('twin_tick', 'ok', 'cold');
    await counters.flushIfHourChanged(H + 3_600_000, async () => { throw new Error('metrics down'); });
    counters.add('twin_tick', 'ok', 'warm');
    const restored = HourCounters.fromJSON(JSON.parse(JSON.stringify(counters.toJSON())));
    const sent: HourCounterRow[][] = [];
    await restored.flushIfHourChanged(H + 7_200_000, async (rows) => { sent.push(rows); });
    expect(sent).toEqual([[
      { day: '2026-12-14', hour: 6, event: 'twin_tick', dim1: 'ok', dim2: 'cold', count: 1 },
      { day: '2026-12-14', hour: 7, event: 'twin_tick', dim1: 'ok', dim2: 'warm', count: 1 },
    ]]);
  });

  it('says which hour a send covered, and nothing when it failed or had nothing to send', async () => {
    const counters = new HourCounters();
    expect(await counters.flushIfHourChanged(H, async () => {})).toBeNull();
    counters.add('twin_tick', 'ok', 'warm');
    expect(await counters.flushIfHourChanged(H + 3_600_000, async () => { throw new Error('metrics down'); })).toBeNull();
    counters.add('twin_tick', 'ok', 'warm');
    // The retried hour 06 and the finished hour 07 leave together: the send covered hour 07.
    expect(await counters.flushIfHourChanged(H + 7_200_000, async () => {})).toBe(hourKey('2026-12-14', 7));
    expect(await counters.flushIfHourChanged(H + 10_800_000, async () => {})).toBeNull();
    expect(hourKey('2026-12-14', 9) < hourKey('2026-12-14', 10)).toBe(true);
  });

  it('forgets, after a restore, the rows of hours a later life already sent', async () => {
    const counters = new HourCounters();
    await counters.flushIfHourChanged(H, async () => {});
    counters.add('twin_tick', 'ok', 'cold');
    await counters.flushIfHourChanged(H + 3_600_000, async () => { throw new Error('metrics down'); });
    counters.add('twin_tick', 'ok', 'warm');
    const saved = JSON.parse(JSON.stringify(counters.toJSON()));
    // Hour 06 (unsent) and hour 07 (current) were sent by the life after this checkpoint.
    const both = HourCounters.fromJSON(saved);
    both.dropThrough(hourKey('2026-12-14', 7));
    expect(both.toJSON()).toMatchObject({ rows: [], unsent: [] });
    // Only hour 06 was: hour 07 stays and leaves with the next hour.
    const one = HourCounters.fromJSON(saved);
    one.dropThrough(hourKey('2026-12-14', 6));
    const sent: HourCounterRow[][] = [];
    await one.flushIfHourChanged(H + 7_200_000, async (rows) => { sent.push(rows); });
    expect(sent).toEqual([[{ day: '2026-12-14', hour: 7, event: 'twin_tick', dim1: 'ok', dim2: 'warm', count: 1 }]]);
    // Nothing sent yet: nothing forgotten.
    const none = HourCounters.fromJSON(saved);
    none.dropThrough(null);
    expect(none.toJSON()).toEqual(saved);
  });
});
