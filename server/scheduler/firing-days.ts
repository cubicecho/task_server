import { createTask, parse } from "node-cron";
import { dayOf } from "../../shared/run-date.ts";

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;

/** The stretch of time a firing has to fall in to count, both ends included. */
export interface FiringWindow {
  from: Date;
  until: Date;
}

/**
 * Which of `days` a cron expression fires on at least once, read in `timezone` — the trigger's
 * own, or the process's when it has none, as the live schedule reads it.
 *
 * The answer is node-cron's own `match`, so a backfill and the live schedule cannot disagree
 * about what an expression means. Only the day fields depend on the day: the hours, minutes and
 * seconds an expression names are the same on every one. So one candidate moment per day is
 * enough, and the rest of the hours are tried only for the day a daylight-saving jump swallowed
 * the first. That keeps a year of an every-second expression a few hundred calls, not millions.
 *
 * @param cron - A valid expression (five or six fields).
 * @param timezone - An IANA zone, or empty for the process's own.
 * @param days - `YYYY-MM-DD` days, in the order they are wanted back.
 * @param [window] - Counts only the firings inside it, so a day it covers in part is in only
 *   when the expression fires during that part.
 * @returns The days the expression fires on, in the order given.
 */
export function firingDays(
  cron: string,
  timezone: string,
  days: string[],
  window?: FiringWindow,
): string[] {
  const fields = parse(cron);
  // `parse` keeps the order the expression was written in.
  const seconds = ascending(fields.second);
  const minutes = ascending(fields.minute);
  const second = seconds[0] ?? 0;
  const minute = minutes[0] ?? 0;
  // How long after an hour's first firing each of its firings comes, in milliseconds, in order.
  const offsets = window
    ? minutes.flatMap((m) =>
        seconds.map((s) => ((m - minute) * SECONDS_PER_MINUTE + (s - second)) * MS_PER_SECOND),
      )
    : [0];
  const zone = timezone || undefined;
  const candidates = window ? daysTouching(window, days, zone) : days;
  // `createTask` builds a task without starting it; destroying it takes it back out of
  // node-cron's registry, so a backfill leaves nothing scheduled behind it.
  const matcher = createTask(cron, () => undefined, zone ? { timezone: zone } : {});
  try {
    return candidates.filter((day) =>
      fields.hour.some((hour) => {
        const first = wallClock(day, hour, minute, second, zone);
        const at = window ? firstInside(first, offsets, window) : first;
        return at !== undefined && dayOf(at, zone) === day && matcher.match(at);
      }),
    );
  } finally {
    void matcher.destroy();
  }
}

/**
 * The first moment of `day` in `timezone`.
 *
 * @param day - A `YYYY-MM-DD` day.
 * @param timezone - An IANA zone, or empty for the process's own.
 * @returns The moment that day's midnight comes on the zone's wall clock.
 */
export function startOfDay(day: string, timezone: string): Date {
  return wallClock(day, 0, 0, 0, timezone || undefined);
}

function ascending(values: number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

/** Which of `days` have any part inside `window` on the wall clock of `zone`. */
function daysTouching(window: FiringWindow, days: string[], zone?: string): string[] {
  const first = dayOf(window.from, zone);
  const last = dayOf(window.until, zone);
  return days.filter((day) => day >= first && day <= last);
}

/** The first of an hour's firings that falls inside `window`, or undefined when none does. */
function firstInside(first: Date, offsets: number[], window: FiringWindow): Date | undefined {
  const start = first.getTime();
  const from = window.from.getTime();
  const until = window.until.getTime();
  const isOutside = start > until || start + (offsets.at(-1) ?? 0) < from;
  if (isOutside) {
    return undefined;
  }
  const offset = offsets.find((ms) => start + ms >= from);
  const isInside = offset !== undefined && start + offset <= until;
  return isInside ? new Date(start + offset) : undefined;
}

/** The moment `day` at `hour:minute:second` on the wall clock of `zone`. */
function wallClock(day: string, hour: number, minute: number, second: number, zone?: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  const wall = Date.UTC(year, month - 1, date, hour, minute, second);
  // An offset read at the wall time can be an hour off across a change, so it is read again at
  // the first guess, which is on the right side of it.
  const guess = wall - offsetAt(new Date(wall), zone);
  return new Date(wall - offsetAt(new Date(guess), zone));
}

/** How far `zone`'s wall clock is ahead of UTC at `at`, in milliseconds. */
function offsetAt(at: Date, zone?: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
      .formatToParts(at)
      .map((part) => [part.type, Number(part.value)]),
  );
  const wall = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}
