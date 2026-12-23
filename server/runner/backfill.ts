import { and, eq, inArray } from "drizzle-orm";
import { dayOf, daysThrough, isRunDate } from "../../shared/run-date.ts";
import { db } from "../db/client.ts";
import { type Run, runs, tasks, triggers } from "../db/schema.ts";
import { firingDays } from "../scheduler/firing-days.ts";
import { drainSoon } from "./run.ts";

/** The longest range one backfill covers, in days: a year, leap day included. */
export const MAX_BACKFILL_DAYS = 366;

type Trigger = typeof triggers.$inferSelect;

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
 * stands for a day and `{{run.date}}` is all a prompt is told. A task with no cron trigger is
 * refused rather than given every day: with nothing to say when it runs, a range has no answer.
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
  const range = passedDays(from, to, dayOf(new Date()));
  const crons = await scheduleOf(taskId);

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

  const queued = await queueDays(db, {
    taskId,
    days,
    reason: `queued by a backfill of ${from} to ${to}`,
    payload,
    parallel,
  });
  drainSoon();
  return { queued, skipped: [...done].sort() };
}

/**
 * Every day from `from` through `to`, once the range is known to be one that can be caught up:
 * real days, in order, ending today at the latest and no longer than {@link MAX_BACKFILL_DAYS}.
 *
 * @param from - The first day, `YYYY-MM-DD`.
 * @param to - The last day, included.
 * @param today - The latest day the range may end on, `YYYY-MM-DD`.
 * @returns The days, oldest first.
 * @throws {@link BackfillRefusedError} `BAD_RUN_DATE` if either end is not a real day.
 * @throws {@link BackfillRefusedError} `BAD_RANGE` if it is reversed, too long or ends too late.
 */
export function passedDays(from: string, to: string, today: string): string[] {
  requirePassedDays([from, to], today);
  if (to < from) {
    throw new BackfillRefusedError(
      "BAD_RANGE",
      `The range ends (${to}) before it starts (${from}).`,
    );
  }
  const range = daysThrough(from, to);
  requireDayCount(range.length);
  return range;
}

/**
 * Refuses a day that is not one, or is still ahead: its run is the schedule's to start.
 *
 * @param days - The days to check.
 * @param today - The latest day allowed, `YYYY-MM-DD`. The caller says whose clock it is read on.
 * @throws {@link BackfillRefusedError} `BAD_RUN_DATE` if a day is not a real one.
 * @throws {@link BackfillRefusedError} `BAD_RANGE` if a day is after `today`.
 */
export function requirePassedDays(days: string[], today: string): void {
  for (const day of days) {
    if (!isRunDate(day)) {
      throw new BackfillRefusedError(
        "BAD_RUN_DATE",
        `"${day}" is not a day — spell it YYYY-MM-DD.`,
      );
    }
    if (day > today) {
      throw new BackfillRefusedError(
        "BAD_RANGE",
        `${day} is after today (${today}). Only days that have passed can be caught up.`,
      );
    }
  }
}

/**
 * Refuses more days than one request covers.
 *
 * @param count - How many days were asked for.
 * @throws {@link BackfillRefusedError} `BAD_RANGE` if `count` is over {@link MAX_BACKFILL_DAYS}.
 */
export function requireDayCount(count: number): void {
  if (count > MAX_BACKFILL_DAYS) {
    throw new BackfillRefusedError(
      "BAD_RANGE",
      `That is ${count} days; at most ${MAX_BACKFILL_DAYS} can be asked for at once.`,
    );
  }
}

/**
 * The task's enabled cron triggers, for a caller that has nothing to answer without one.
 *
 * @param taskId - The task whose schedule to read.
 * @returns At least one trigger, each with a cron expression.
 * @throws {@link BackfillRefusedError} `NOT_FOUND` if no task has that id.
 * @throws {@link BackfillRefusedError} `NO_SCHEDULE` if the task has no enabled cron trigger.
 */
export async function scheduleOf(taskId: string): Promise<Trigger[]> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!task) {
    throw new BackfillRefusedError("NOT_FOUND", `No task with id ${taskId}.`);
  }
  const crons = await enabledCrons(taskId);
  if (crons.length === 0) {
    throw new BackfillRefusedError(
      "NO_SCHEDULE",
      `"${task.name}" has no enabled cron trigger, so there is no day it would have run on. Run it for one day at a time instead.`,
    );
  }
  return crons;
}

/**
 * The cron triggers a task's schedule is made of.
 *
 * @param taskId - The task whose triggers to read.
 * @returns The enabled ones that have an expression; none for a task that does not exist.
 */
export async function enabledCrons(taskId: string): Promise<Trigger[]> {
  const rows = await db
    .select()
    .from(triggers)
    .where(and(eq(triggers.taskId, taskId), eq(triggers.kind, "cron"), eq(triggers.enabled, true)));
  return rows.filter((row) => row.cron);
}

/** What {@link queueDays} writes. */
export interface QueuedDays {
  taskId: string;
  /** The days, oldest first. */
  days: string[];
  /** Why the rows are waiting, kept in `runs.error` until each one starts. */
  reason: string;
  /** Rendered as `{{event}}` in every run. */
  payload?: unknown;
  /** Let the days run side by side, up to the server's run limit, rather than one at a time. */
  parallel: boolean;
}

/**
 * Writes one `queued` row per day, naming no trigger.
 *
 * @param writer - The database, or the transaction the rows belong to.
 * @param request - The task, its days, and what each row says.
 * @returns The rows written, one per day, oldest first.
 *
 * @remarks
 * Each `startedAt` is a millisecond after the one before, since that is the column the drain
 * orders by. The caller asks for the drain, once the rows are committed.
 */
export async function queueDays(
  writer: Pick<typeof db, "insert">,
  { taskId, days, reason, payload, parallel }: QueuedDays,
): Promise<Run[]> {
  const start = Date.now();
  const queued = await writer
    .insert(runs)
    .values(
      days.map((runDate, index) => ({
        taskId,
        triggerId: null,
        status: "queued" as const,
        error: reason,
        payload: payload ?? null,
        runDate,
        parallel,
        startedAt: new Date(start + index),
      })),
    )
    .returning();
  return queued.sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
}
