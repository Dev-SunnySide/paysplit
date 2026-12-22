/**
 * Timezone-aware calendar helpers. Pay cycles and expected salary dates are
 * computed in the user's own timezone (default Africa/Lagos), never in server time.
 */

export type LocalDate = { year: number; month: number; day: number }; // month 1..12

export function localDateIn(timezone: string, at: Date = new Date()): LocalDate {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Pay cycle key "YYYY-MM" for an instant, in the user's timezone. */
export function payCycleOf(timezone: string, at: Date = new Date()): string {
  const d = localDateIn(timezone, at);
  return `${d.year}-${String(d.month).padStart(2, '0')}`;
}

export function formatLocalDate(d: LocalDate): string {
  return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}

/** The expected salary date within a given month; a day that does not exist uses the month's last day (FR-08). */
export function expectedDateInMonth(year: number, month: number, salaryDay: number): LocalDate {
  return { year, month, day: Math.min(salaryDay, daysInMonth(year, month)) };
}

/** Next expected salary date on or after "today" in the user's timezone. */
export function nextExpectedSalaryDate(salaryDay: number, timezone: string, now: Date = new Date()): LocalDate {
  const today = localDateIn(timezone, now);
  const thisMonth = expectedDateInMonth(today.year, today.month, salaryDay);
  if (thisMonth.day >= today.day) return thisMonth;
  const nextMonth = today.month === 12 ? { y: today.year + 1, m: 1 } : { y: today.year, m: today.month + 1 };
  return expectedDateInMonth(nextMonth.y, nextMonth.m, salaryDay);
}

export function addDaysLocal(d: LocalDate, days: number): LocalDate {
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day + days));
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

/** UTC instant of local midnight for a local date in a timezone (good enough for range filters). */
export function startOfLocalDay(d: LocalDate, timezone: string): Date {
  const guess = Date.UTC(d.year, d.month - 1, d.day);
  const offsetMin = tzOffsetMinutes(timezone, new Date(guess));
  return new Date(guess - offsetMin * 60_000);
}

function tzOffsetMinutes(timezone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - at.getTime()) / 60_000);
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
