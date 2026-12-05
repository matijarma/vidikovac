// Number and time formatting for a screen read from several steps away:
// Croatian decimal commas, tabular figures, Zagreb wall-clock times. Pure.
import { zagrebDateTime, zagrebDayKey, zagrebTime } from '../format';

/** '12,8' in hr, '12.8' in en; whole numbers stay whole ('21') and nothing is
 *  grouped ('1016 hPa'). */
export function fmtNumber(locale: string, value: number, maxDigits = 1): string {
  try {
    return new Intl.NumberFormat(locale.startsWith('en') ? 'en-GB' : 'hr-HR', { maximumFractionDigits: maxDigits, useGrouping: false }).format(value);
  } catch {
    return String(Math.round(value * 10 ** maxDigits) / 10 ** maxDigits);
  }
}

/** '12,8 °C' -- the unit spaced the way DHMZ prints it. */
export function fmtTemp(locale: string, value: number): string {
  return `${fmtNumber(locale, value, 1)} °C`;
}

/** 'HH:MM' Zagreb time, '' for nothing. */
export const clock = (value: string | number | Date | null | undefined): string => zagrebTime(value);

/** '11. 9.' -- day and month only, for an agenda line that already names the weekday. */
export function dayMonth(value: string | number | Date | null | undefined): string {
  const full = zagrebDateTime(value);
  const cut = full.lastIndexOf(' ');
  return cut === -1 ? full : full.slice(0, cut);
}

/** Same Zagreb calendar day. */
export function sameZagrebDay(a: string | number | Date, b: string | number | Date): boolean {
  const ka = zagrebDayKey(a);
  return ka !== '' && ka === zagrebDayKey(b);
}

export { zagrebDayKey as dayKey };
