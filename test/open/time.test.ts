import { describe, expect, it } from 'vitest';
import {
  addCivilDays,
  civilDays,
  formatZagrebDateTime,
  formatZagrebTime,
  isCivilDay,
  parseIso,
  zagrebDay,
  zagrebHour,
  zagrebWindow,
} from '../../worker/open/time';

/** The window as both routes used to compute it: days x 24 h back from the instant. */
function durationWindow(now: Date, days: number): { since: string; today: string } {
  return { since: zagrebDay(new Date(now.getTime() - (days - 1) * 86_400_000)), today: zagrebDay(now) };
}

describe('civil-day arithmetic', () => {
  it('knows a real calendar date from a well-shaped impostor', () => {
    expect(isCivilDay('2026-03-29')).toBe(true);
    expect(isCivilDay('2028-02-29')).toBe(true);
    expect(isCivilDay('2026-02-29')).toBe(false);
    expect(isCivilDay('2026-13-01')).toBe(false);
    expect(isCivilDay('2026-3-29')).toBe(false);
    expect(isCivilDay('yesterday')).toBe(false);
  });

  it('steps the date, across month, year and leap-day boundaries', () => {
    expect(addCivilDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addCivilDays('2028-03-01', -1)).toBe('2028-02-29');
    expect(addCivilDays('2026-01-01', -1)).toBe('2025-12-31');
    expect(addCivilDays('2026-11-26', -364)).toBe('2025-11-27');
    expect(addCivilDays('2026-11-26', 0)).toBe('2026-11-26');
    expect(() => addCivilDays('2026-02-30', 1)).toThrow(/invalid-civil-day/);
  });

  it('lists every date of a range once, the DST days included', () => {
    expect(civilDays('2026-03-28', '2026-03-31')).toEqual(['2026-03-28', '2026-03-29', '2026-03-30', '2026-03-31']);
    expect(civilDays('2026-10-24', '2026-10-26')).toEqual(['2026-10-24', '2026-10-25', '2026-10-26']);
    expect(civilDays('2026-10-26', '2026-10-24')).toEqual([]);
    expect(civilDays('2025-11-27', '2026-11-26', 365)).toHaveLength(365);
  });
});

// Europe/Zagreb in 2026: clocks go forward at 02:00 on Sunday 29 March (a
// 23-hour day) and back at 03:00 on Sunday 25 October (a 25-hour day).
describe('zagrebWindow: N calendar days ending today, in Zagreb', () => {
  it('spring: just after midnight on the day after the 23-hour day', () => {
    const now = new Date('2026-03-29T22:30:00Z'); // Mon 30 March, 00:30 CEST
    expect(zagrebWindow(now, 2)).toEqual({ since: '2026-03-29', today: '2026-03-30' });
    expect(zagrebWindow(now, 7)).toEqual({ since: '2026-03-24', today: '2026-03-30' });
    // The old 24-hour subtraction landed a day early: a 2-day window of 3 dates.
    expect(durationWindow(now, 2).since).toBe('2026-03-28');
  });

  it('spring: exactly at local midnight', () => {
    const now = new Date('2026-03-29T22:00:00Z'); // Mon 30 March, 00:00 CEST
    expect(zagrebWindow(now, 2)).toEqual({ since: '2026-03-29', today: '2026-03-30' });
    expect(durationWindow(now, 2).since).toBe('2026-03-28');
  });

  it('autumn: the last hour of the 25-hour day', () => {
    const now = new Date('2026-10-25T22:30:00Z'); // Sun 25 October, 23:30 CET
    expect(zagrebWindow(now, 2)).toEqual({ since: '2026-10-24', today: '2026-10-25' });
    // The old subtraction landed on today itself: a 2-day window of 1 date.
    expect(durationWindow(now, 2).since).toBe('2026-10-25');
  });

  it('autumn: a 30-day window that spans the change, a minute before midnight', () => {
    const now = new Date('2026-11-03T22:59:00Z'); // Tue 3 November, 23:59 CET
    const w = zagrebWindow(now, 30);
    expect(w).toEqual({ since: '2026-10-05', today: '2026-11-03' });
    expect(civilDays(w.since, w.today)).toHaveLength(30);
    expect(durationWindow(now, 30).since).toBe('2026-10-06');
  });

  it('a one-day window is today, and the hour is the Zagreb hour', () => {
    const now = new Date('2026-10-25T00:30:00Z'); // 25 October, 02:30 CEST (before the change)
    expect(zagrebWindow(now, 1)).toEqual({ since: '2026-10-25', today: '2026-10-25' });
    expect(zagrebHour(now)).toBe(2);
    expect(zagrebHour(new Date('2026-10-25T01:30:00Z'))).toBe(2); // 02:30 CET, the repeated hour
    expect(zagrebHour(new Date('2026-03-29T22:30:00Z'))).toBe(0);
  });
});

describe('Europe/Zagreb formatting', () => {
  // 2026-09-11T22:30Z is 12 Sept 00:30 in Zagreb (CEST, UTC+2): the day flips.
  const lateEvening = new Date('2026-09-11T22:30:00Z');

  it('zagrebDay uses the Zagreb calendar day, not UTC', () => {
    expect(zagrebDay(lateEvening)).toBe('2026-09-12');
    expect(zagrebDay(new Date('2026-01-15T23:30:00Z'))).toBe('2026-01-16'); // CET, UTC+1
  });

  it('formats time as HH:mm in 24-hour clock', () => {
    expect(formatZagrebTime(lateEvening)).toBe('00:30');
    expect(formatZagrebTime(new Date('2026-09-11T08:05:00Z'))).toBe('10:05');
  });

  it('formats date and time in Croatian order without a year', () => {
    expect(formatZagrebDateTime(new Date('2026-09-11T03:00:00Z'))).toBe('11. 9. 05:00');
  });

  it('parseIso returns null for missing or garbage input', () => {
    expect(parseIso(undefined)).toBeNull();
    expect(parseIso('nije datum')).toBeNull();
    expect(parseIso('2026-09-11T05:00:00+02:00')?.toISOString()).toBe('2026-09-11T03:00:00.000Z');
  });
});
