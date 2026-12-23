/**
 * The day a run stands for, spelled `YYYY-MM-DD`, as `{{run.date}}` renders it and `runs.runDate`
 * stores it.
 *
 * A day and not a moment, because what a backfill names is "the run for Tuesday": a cron firing
 * is due at an instant, but the prompt it feeds wants the calendar day that instant falls on in
 * the trigger's timezone, and a person picking a missed day picks a day.
 *
 * Read by the server, which runs under Node's type stripping, and by the web app. Nothing in
 * here may import anything.
 */

/** A UTC day in milliseconds. */
const MS_PER_DAY = 86_400_000;

const SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Whether `value` is a real calendar day in the `YYYY-MM-DD` spelling. The shape alone lets
 * `2026-02-31` through, which `Date` would quietly roll into March.
 */
export function isRunDate(value: string): boolean {
  const match = SHAPE.exec(value);
  if (!match) {
    return false;
  }
  const [, year, month, day] = match.map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/**
 * Every day from `from` through `to`, both included, in order — empty when `to` comes first.
 * Both must already be {@link isRunDate} days. Counted in UTC, where a day is always 24 hours,
 * so a daylight-saving change cannot skip or repeat one.
 */
export function daysThrough(from: string, to: string): string[] {
  const days: string[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let at = Date.parse(`${from}T00:00:00Z`); at <= end; at += MS_PER_DAY) {
    days.push(new Date(at).toISOString().slice(0, 10));
  }
  return days;
}

/**
 * The day `count` days after `day`, or before it when `count` is negative.
 *
 * @param day - A {@link isRunDate} day.
 * @param count - How many days to move by.
 * @returns The day moved to, `YYYY-MM-DD`.
 */
export function addDays(day: string, count: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + count * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * The calendar day `at` falls on in `timeZone`, or in the process's own zone when there is none —
 * the zone a cron trigger with no timezone fires in.
 */
export function dayOf(at: Date, timeZone?: string | null): string {
  // `en-CA` is the locale whose short date is already `YYYY-MM-DD`.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZone || undefined,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}
