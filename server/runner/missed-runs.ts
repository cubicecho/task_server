import { and, eq, gte, inArray, isNull, lt, ne, or } from "drizzle-orm";
import { addDays, dayOf } from "../../shared/run-date.ts";
import { db } from "../db/client.ts";
import { type Run, runs, tasks, triggers } from "../db/schema.ts";
import { retentionCutoff } from "../scheduler/cleanup.ts";
import { firingDays, startOfDay } from "../scheduler/firing-days.ts";
import {
  BackfillRefusedError,
  enabledCrons,
  passedDays,
  queueDays,
  requireDayCount,
  requirePassedDays,
  scheduleOf,
} from "./backfill.ts";
import { drainSoon } from "./run.ts";

/** The zone where a new day begins first, at UTC+14: no zone's today is later than its. */
const EARLIEST_DAY_ZONE = "Pacific/Kiritimati";

/** What {@link findMissedRuns} found. */
export interface MissedRuns {
  /** The missed days, `YYYY-MM-DD`, oldest first. */
  days: string[];
  /** The first day of the period that was checked, or null when retention covers none of it. */
  checkedFrom: string | null;
}

/** What {@link runMissedRuns} is asked to queue. */
export interface MissedRunsRequest {
  taskId: string;
  /** The days to run, `YYYY-MM-DD`. */
  days: string[];
  /** Let the days run side by side, as a backfill's do. */
  parallel: boolean;
}

/** What {@link runMissedRuns} did with each day it was given. */
export interface QueuedMissedRuns {
  /** The runs written to the queue, one per day, oldest first. */
  queued: Run[];
  /** The days left out because a run for them has appeared since. */
  skipped: string[];
}

/**
 * Lists the days in a period that a task should have run on and did not, writing nothing.
 *
 * @param taskId - The task to check.
 * @param from - The first day, `YYYY-MM-DD`.
 * @param to - The last day, included. Not after today in the zone furthest ahead.
 * @param [now] - The moment firings have to have come by.
 * @returns The missed days, and where checking began.
 * @throws {@link BackfillRefusedError} For a range or a task a backfill would refuse.
 *
 * @remarks
 * A day is missed when an enabled cron trigger, read as it is now, was due on it between the
 * trigger's creation and now, and the task has no run for it but `skipped` ones. A day that began
 * before the retention cutoff is not checked: its run may have been deleted.
 */
export async function findMissedRuns(
  taskId: string,
  from: string,
  to: string,
  now = new Date(),
): Promise<MissedRuns> {
  const range = passedDays(from, to, dayOf(now, EARLIEST_DAY_ZONE));
  const crons = await scheduleOf(taskId);

  const cutoff = await retentionCutoff(now);
  const checked = cutoff
    ? range.filter((day) => crons.every((row) => startOfDay(day, row.timezone) >= cutoff))
    : range;

  const due = new Set(
    crons.flatMap((row) =>
      firingDays(row.cron, row.timezone, checked, { from: row.createdAt, until: now }),
    ),
  );
  const covered = await daysWithRun(db, taskId, [...due]);
  return {
    days: checked.filter((day) => due.has(day) && !covered.has(day)),
    checkedFrom: checked[0] ?? null,
  };
}

/**
 * Queues one hand-started run for each of `days`, and for no other day.
 *
 * @param request - The task, the days, and whether they may run side by side.
 * @param [now] - The moment the days have to have begun by.
 * @returns The runs queued, and the days left out.
 * @throws {@link BackfillRefusedError} `BAD_RUN_DATE` if a day is not a real one.
 * @throws {@link BackfillRefusedError} `BAD_RANGE` if a day is still ahead, or there are too many.
 * @throws {@link BackfillRefusedError} `NOT_FOUND` if no task has that id.
 *
 * @remarks
 * A day has begun once it has on the server's clock or in the zone of one of the task's enabled
 * cron triggers. A day that has gained a run since it was listed is left out. The task's row is
 * locked while the days are checked and written, so two requests for the same days queue them once.
 */
export async function runMissedRuns(
  { taskId, days, parallel }: MissedRunsRequest,
  now = new Date(),
): Promise<QueuedMissedRuns> {
  const asked = [...new Set(days)].sort();
  requirePassedDays(asked, await latestToday(taskId, now));
  requireDayCount(asked.length);

  const result = await db.transaction(async (tx) => {
    const [task] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for("update");
    if (!task) {
      throw new BackfillRefusedError("NOT_FOUND", `No task with id ${taskId}.`);
    }
    const covered = await daysWithRun(tx, taskId, asked);
    const missing = asked.filter((day) => !covered.has(day));
    const skipped = asked.filter((day) => covered.has(day));
    if (missing.length === 0) {
      return { queued: [], skipped };
    }
    const queued = await queueDays(tx, {
      taskId,
      days: missing,
      reason: "queued to catch up a missed run",
      parallel,
    });
    return { queued, skipped };
  });
  drainSoon();
  return result;
}

/** The later of the server's today and today in each zone the task's schedule is read in. */
async function latestToday(taskId: string, now: Date): Promise<string> {
  const crons = await enabledCrons(taskId);
  const todays = [dayOf(now), ...crons.map((row) => dayOf(now, row.timezone))];
  return todays.reduce((latest, day) => (day > latest ? day : latest));
}

/**
 * Which of `days` the task has a run for, in any status but `skipped`.
 *
 * @param reader - The database, or the transaction to read in.
 * @param taskId - The task whose runs to read.
 * @param days - `YYYY-MM-DD` days, in any order.
 * @returns The days with a run. May hold a day just outside `days`, from a row with no `runDate`.
 *
 * @remarks
 * A row with no `runDate` stands for the day it started, in its trigger's timezone when it still
 * has a trigger.
 */
async function daysWithRun(
  reader: Pick<typeof db, "select">,
  taskId: string,
  days: string[],
): Promise<Set<string>> {
  const sorted = [...days].sort();
  const first = sorted.at(0);
  const last = sorted.at(-1);
  if (!first || !last) {
    return new Set();
  }
  // No zone is a whole day from UTC, so a day either side covers every one of them.
  const undated = and(
    isNull(runs.runDate),
    gte(runs.startedAt, new Date(`${addDays(first, -1)}T00:00:00Z`)),
    lt(runs.startedAt, new Date(`${addDays(last, 2)}T00:00:00Z`)),
  );
  const rows = await reader
    .select({
      runDate: runs.runDate,
      startedAt: runs.startedAt,
      timezone: triggers.timezone,
    })
    .from(runs)
    .leftJoin(triggers, eq(runs.triggerId, triggers.id))
    .where(
      and(
        eq(runs.taskId, taskId),
        ne(runs.status, "skipped"),
        or(inArray(runs.runDate, sorted), undated),
      ),
    );
  return new Set(rows.map((row) => row.runDate ?? dayOf(row.startedAt, row.timezone)));
}
