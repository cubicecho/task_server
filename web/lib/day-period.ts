import { dayOf, daysThrough, isRunDate } from "../../shared/run-date.ts";

/** The longest period the server takes — `MAX_BACKFILL_DAYS` in `server/runner/backfill.ts`. */
const MAX_PERIOD_DAYS = 366;

/** What a date box says when what it holds is no day. */
export const NOT_A_DAY = "A day, as YYYY-MM-DD.";

/**
 * What is wrong with a past period from `from` through `through`, if anything, as the message
 * under the second box. A `from` that is no day is that box's own to report.
 */
export function periodProblem(from: string, through: string): string | undefined {
  if (!isRunDate(through)) {
    return NOT_A_DAY;
  }
  if (through < from) {
    return "The range ends before it starts.";
  }
  if (through > dayOf(new Date())) {
    return "A range catches up days that have passed; end it today at the latest.";
  }
  if (isRunDate(from) && daysThrough(from, through).length > MAX_PERIOD_DAYS) {
    return `At most ${MAX_PERIOD_DAYS} days at once.`;
  }
  return undefined;
}
