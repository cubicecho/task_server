import { and, eq, inArray } from "drizzle-orm";
import { dayOf, daysThrough, isRunDate } from "../../shared/run-date.ts";
import { db } from "../db/client.ts";
import { type Run, runs, tasks, triggers } from "../db/schema.ts";
import { scheduleProblem } from "../scheduler/cron.ts";
import { firingDays } from "../scheduler/firing-days.ts";
import { drainSoon } from "./run.ts";

/** The longest range one backfill covers, in days: a year, leap day included. */
export const MAX_BACKFILL_DAYS = 366;

/** Why a backfill was turned away before it wrote anything. */
export type BackfillRefusal = "BAD_RUN_DATE" | "BAD_RANGE" | "NO_SCHEDULE" | "NOT_FOUND";

/** A backfill refused for something the caller can fix; the code says which. */
export class BackfillRefusedError extends Error {
  readonly code: BackfillRefusal;
  constructor(code: BackfillRefusal, message: string) {
    super(message);
    this.code = code;
  }
}

export interface Backfill {
  taskId: string;
  /** The first day, `YYYY-MM-DD`. */
  from: string;
  /** The last day, included. Not after today. */
  to: string;
  /** Rendered as `{{event}}` in every run, as `runTask`'s is. */
  payload?: unknown;
  /** Leave out the days that already have a run that finished `ok`. */
  skipDone?: boolean;
  /**
   * Let the days run side by side, up to the server's run limit, rather than one at a time.
   * Off for a task whose days build on each other, or rewrite one document.
   */
  parallel?: boolean;
}

/** What a backfill queued, and which of the schedule's days it left out because they ran. */
export interface BackfillResult {
  queued: Run[];
  skipped: string[];
}

/**
 * Queues one run for each day in a range that the task's schedule would have fired on.
 *
 * "Would have fired" is the task's enabled cron triggers, read in each trigger's own zone, and
 * a day is in if any of them fires on it — once, however many times it fires, because a run
 * stands for a day and `{{run.date}}` is all a prompt is told. A trigger the live schedule cannot
 * arm would have fired on none. A task with no trigger left is refused rather than given every
 * day: with nothing to say when it runs, a range has no answer.
 *
 * The rows are hand-started runs, so they name no trigger, as a "Run as of" does. They are
 * written straight into the queue, past `enqueue`'s one-waiting-row-per-trigger rule, which
 * exists to fold a sender's repeats into one and would fold the days into the last of them.
 * Each row's `startedAt` is a millisecond after the one before, because that is the column the
 * drain orders by, so the days start oldest first. With `parallel` the rows say so, and the
 * drain starts the next day beside the last, up to `settings.maxConcurrentRuns`; without it
 * they run one at a time, since the drain steps over a task already in flight.
 *
 * A disabled task is queued like any other, and each row is finished as `skipped` when its
 * turn comes — the queue's own rule, and the same answer a waiting cron firing gets.
 */
export async function backfillTask({
  taskId,
  from,
  to,
  payload,
  skipDone = true,
  parallel = true,
}: Backfill): Promise<BackfillResult> {
  for (const day of [from, to]) {
    if (!isRunDate(day)) {
      throw new BackfillRefusedError(
        "BAD_RUN_DATE",
        `"${day}" is not a day — spell it YYYY-MM-DD.`,
      );
    }
  }
  if (to < from) {
    throw new BackfillRefusedError(
      "BAD_RANGE",
      `The range ends (${to}) before it starts (${from}).`,
    );
  }
  // The server's own today, as a run that names no day is for. A day still ahead has not been
  // missed, and its run is the schedule's to start.
  const today = dayOf(new Date());
  if (to > today) {
    throw new BackfillRefusedError(
      "BAD_RANGE",
      `The range ends on ${to}, after today (${today}). A backfill catches up days that have passed.`,
    );
  }
  const range = daysThrough(from, to);
  if (range.length > MAX_BACKFILL_DAYS) {
    throw new BackfillRefusedError(
      "BAD_RANGE",
      `The range is ${range.length} days; one backfill covers at most ${MAX_BACKFILL_DAYS}.`,
    );
  }

  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!task) {
    throw new BackfillRefusedError("NOT_FOUND", `No task with id ${taskId}.`);
  }
  const schedules = await db
    .select({ cron: triggers.cron, timezone: triggers.timezone })
    .from(triggers)
    .where(and(eq(triggers.taskId, taskId), eq(triggers.kind, "cron"), eq(triggers.enabled, true)));
  const crons = schedules.filter((row) => !scheduleProblem(row));
  if (crons.length === 0) {
    throw new BackfillRefusedError(
      "NO_SCHEDULE",
      `"${task.name}" has no enabled cron trigger that can fire, so there is no day it would have run on. Run it for one day at a time instead.`,
    );
  }

  const firing = new Set(crons.flatMap((row) => firingDays(row.cron, row.timezone, range)));
  const due = range.filter((day) => firing.has(day));

  const done = new Set<string>();
  if (skipDone && due.length > 0) {
    const ran = await db
      .selectDistinct({ runDate: runs.runDate })
      .from(runs)
      .where(and(eq(runs.taskId, taskId), eq(runs.status, "ok"), inArray(runs.runDate, due)));
    for (const { runDate } of ran) {
      if (runDate) {
        done.add(runDate);
      }
    }
  }
  const days = due.filter((day) => !done.has(day));
  if (days.length === 0) {
    return { queued: [], skipped: [...done].sort() };
  }

  const start = Date.now();
  const reason = `queued by a backfill of ${from} to ${to}`;
  const queued = await db
    .insert(runs)
    .values(
      days.map((runDate, index) => ({
        taskId,
        triggerId: null,
        status: "queued" as const,
        // Why it is waiting, as a firing that met a full server says; cleared when it starts.
        error: reason,
        payload: payload ?? null,
        runDate,
        parallel,
        startedAt: new Date(start + index),
      })),
    )
    .returning();
  drainSoon();
  return {
    queued: queued.sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime()),
    skipped: [...done].sort(),
  };
}
