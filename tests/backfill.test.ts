import { asc, eq } from "drizzle-orm";
import { type GraphQLSchema, graphql } from "graphql";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { dayOf, daysThrough } from "../shared/run-date.ts";
import { completion, replyWith, userPrompt } from "./fixtures/sse.ts";
import { dataDir, type FakeModel, fakeModel, refusalCode, until, useModel } from "./helpers.ts";

// Loading anything under server/ builds the schema against the live tables, so point the
// database somewhere disposable first.
dataDir("backfill");

let backfill: typeof import("../server/runner/backfill.ts");
let firing: typeof import("../server/scheduler/firing-days.ts");
let db: typeof import("../server/db/client.ts").db;
let tables: typeof import("../server/db/schema.ts");
let schema: GraphQLSchema;
let model: FakeModel;

/** The user message of every request the model was sent, in the order it was sent. */
let prompts: string[] = [];

beforeAll(async () => {
  model = await fakeModel((body, response) => {
    prompts.push(userPrompt(body));
    replyWith(response, completion("done"), body);
  });

  const { ensureSchema } = await import("../server/db/migrate.ts");
  await ensureSchema();
  backfill = await import("../server/runner/backfill.ts");
  firing = await import("../server/scheduler/firing-days.ts");
  db = (await import("../server/db/client.ts")).db;
  tables = await import("../server/db/schema.ts");
  ({ schema } = await import("../server/graphql/schema.ts"));
  await useModel(model);
});

beforeEach(() => {
  prompts = [];
});

afterAll(async () => {
  await model.close();
});

/** A task with the given cron triggers, as `[cron, timezone, enabled?]`. */
async function task(name: string, crons: [string, string, boolean?][]) {
  const [row] = await db
    .insert(tables.tasks)
    .values({ name, prompt: `${name} for {{run.date}}.` })
    .returning();
  for (const [cron, timezone, enabled = true] of crons) {
    await db
      .insert(tables.triggers)
      .values({ taskId: row.id, kind: "cron", cron, timezone, enabled });
  }
  return row;
}

const runsOf = (taskId: string) =>
  db
    .select()
    .from(tables.runs)
    .where(eq(tables.runs.taskId, taskId))
    .orderBy(asc(tables.runs.startedAt));

/** Monday 23 November 2026 through Sunday the 29th. */
const WEEK = daysThrough("2026-11-23", "2026-11-29");

test("a range of days is every day from the first through the last, and none when reversed", () => {
  expect(daysThrough("2026-02-27", "2026-03-02")).toEqual([
    "2026-02-27",
    "2026-02-28",
    "2026-03-01",
    "2026-03-02",
  ]);
  // Across the spring-forward night, which a range counted in local time would skip or repeat.
  expect(daysThrough("2026-03-07", "2026-03-09")).toHaveLength(3);
  expect(daysThrough("2026-03-02", "2026-03-01")).toEqual([]);
});

test("a schedule fires on the days its day fields name, read in its own zone", () => {
  expect(firing.firingDays("0 9 * * 1-5", "America/Chicago", WEEK)).toEqual(WEEK.slice(0, 5));
  // A schedule that fires many times a day fires on every day, and once is all a day needs.
  expect(firing.firingDays("*/5 * * * *", "", WEEK)).toEqual(WEEK);
  // The 1st in Kiritimati (UTC+14) — the zone is the trigger's, not the server's.
  expect(
    firing.firingDays("0 0 1 * *", "Pacific/Kiritimati", ["2026-12-01", "2026-12-02"]),
  ).toEqual(["2026-12-01"]);
});

test("a firing time the clock jumps over is not a day the schedule fired on", () => {
  // 02:30 does not exist in New York on 8 March 2026: the clocks go from 02:00 to 03:00.
  expect(
    firing.firingDays("30 2 * * *", "America/New_York", ["2026-03-07", "2026-03-08", "2026-03-09"]),
  ).toEqual(["2026-03-07", "2026-03-09"]);
});

test("a backfill queues one hand-started run per firing day, which run oldest first on their own day", async () => {
  const row = await task("weekdays", [["0 9 * * 1-5", "America/Chicago"]]);
  const { queued, skipped } = await backfill.backfillTask({
    taskId: row.id,
    from: WEEK[0],
    to: WEEK[6],
    payload: { source: "backfill" },
  });

  expect(skipped).toEqual([]);
  expect(queued.map((run) => run.runDate)).toEqual(WEEK.slice(0, 5));
  for (const run of queued) {
    expect(run).toMatchObject({
      status: "queued",
      triggerId: null,
      payload: { source: "backfill" },
    });
  }

  await until(async () => (await runsOf(row.id)).every((run) => run.status === "ok"), 10_000);
  // One row per day — not folded into one the way a trigger's repeated firings are — and each
  // prompt saw its own day. Side by side by default, so in whatever order they finished.
  expect((await runsOf(row.id)).map((run) => run.runDate)).toEqual(WEEK.slice(0, 5));
  expect(prompts.filter((prompt) => prompt.startsWith("weekdays")).sort()).toEqual(
    WEEK.slice(0, 5).map((day) => `weekdays for ${day}.`),
  );
});

test("a backfill asked to go a day at a time runs its days in order", async () => {
  const row = await task("in order", [["0 9 * * 1-5", "America/Chicago"]]);
  const { queued } = await backfill.backfillTask({
    taskId: row.id,
    from: WEEK[0],
    to: WEEK[6],
    parallel: false,
  });
  expect(queued.every((run) => !run.parallel)).toBe(true);

  await until(async () => (await runsOf(row.id)).every((run) => run.status === "ok"), 10_000);
  expect(prompts.filter((prompt) => prompt.startsWith("in order"))).toEqual(
    WEEK.slice(0, 5).map((day) => `in order for ${day}.`),
  );
});

test("a day two triggers fire on is one run, and a disabled trigger fires on none", async () => {
  const row = await task("two schedules", [
    ["0 9 * * 1", ""],
    ["0 18 * * 1,3", ""],
    ["0 9 * * 5", "", false],
  ]);
  const { queued } = await backfill.backfillTask({ taskId: row.id, from: WEEK[0], to: WEEK[6] });

  expect(queued.map((run) => run.runDate)).toEqual(["2026-11-23", "2026-11-25"]);
});

test("days that already ran are left out unless asked for", async () => {
  const row = await task("catching up", [["0 6 * * *", ""]]);
  await db.insert(tables.runs).values([
    { taskId: row.id, status: "ok", runDate: "2026-11-24" },
    // A failed day is still missing its work, so it is not one that ran.
    { taskId: row.id, status: "error", runDate: "2026-11-25" },
  ]);

  const first = await backfill.backfillTask({
    taskId: row.id,
    from: "2026-11-23",
    to: "2026-11-26",
  });
  expect(first.skipped).toEqual(["2026-11-24"]);
  expect(first.queued.map((run) => run.runDate)).toEqual([
    "2026-11-23",
    "2026-11-25",
    "2026-11-26",
  ]);

  await until(
    async () =>
      (await runsOf(row.id)).every((run) => run.status !== "queued" && run.status !== "running"),
    10_000,
  );
  const again = await backfill.backfillTask({
    taskId: row.id,
    from: "2026-11-23",
    to: "2026-11-26",
    skipDone: false,
  });
  expect(again.skipped).toEqual([]);
  expect(again.queued).toHaveLength(4);
  await until(
    async () =>
      (await runsOf(row.id)).every((run) => run.status !== "queued" && run.status !== "running"),
    10_000,
  );
});

test("nothing is queued when every day already ran", async () => {
  const row = await task("all done", [["0 6 * * *", ""]]);
  await db.insert(tables.runs).values([
    { taskId: row.id, status: "ok", runDate: "2026-11-23" },
    { taskId: row.id, status: "ok", runDate: "2026-11-24" },
  ]);
  const result = await backfill.backfillTask({
    taskId: row.id,
    from: "2026-11-23",
    to: "2026-11-24",
  });
  expect(result).toEqual({ queued: [], skipped: ["2026-11-23", "2026-11-24"] });
});

const BACKFILL = `mutation ($taskId: String!, $from: String!, $to: String!) {
  backfillTask(taskId: $taskId, from: $from, to: $to) { queued { id runDate } skipped }
}`;

async function backfillOverGraphql(taskId: string, from: string, to: string) {
  return graphql({ schema, source: BACKFILL, variableValues: { taskId, from, to } });
}

test("backfillTask answers with what it queued", async () => {
  const row = await task("over graphql", [["0 9 * * 1-5", ""]]);
  const result = await backfillOverGraphql(row.id, WEEK[3], WEEK[6]);

  expect(result.errors).toBeUndefined();
  expect(result.data?.backfillTask).toMatchObject({
    queued: [{ runDate: "2026-11-26" }, { runDate: "2026-11-27" }],
    skipped: [],
  });
  await until(async () => (await runsOf(row.id)).every((run) => run.status === "ok"), 10_000);
});

test("a task with no enabled schedule is refused, since no day is one it would have run on", async () => {
  const webhookOnly = await task("webhook only", []);
  await db
    .insert(tables.triggers)
    .values({ taskId: webhookOnly.id, kind: "event", event: "hook-id" });
  const switchedOff = await task("switched off", [["0 9 * * *", "", false]]);

  for (const row of [webhookOnly, switchedOff]) {
    expect(refusalCode(await backfillOverGraphql(row.id, WEEK[0], WEEK[6]))).toBe("NO_SCHEDULE");
    expect(await runsOf(row.id)).toHaveLength(0);
  }
});

test("a backfill leaves out a trigger that cannot fire, and queues the days of one that can", async () => {
  const row = await task("one bad zone", [
    ["0 9 * * *", "Nope/Zone"],
    ["every day", ""],
    ["0 9 * * 1", "UTC"],
  ]);

  const { queued } = await backfill.backfillTask({ taskId: row.id, from: WEEK[0], to: WEEK[6] });

  expect(queued.map((run) => run.runDate)).toEqual([WEEK[0]]);
});

test("a task whose only trigger has an unknown time zone is refused as having no schedule", async () => {
  const row = await task("only a bad zone", [["0 9 * * *", "Nope/Zone"]]);

  const rejected = await backfillOverGraphql(row.id, WEEK[0], WEEK[6]);

  expect(refusalCode(rejected)).toBe("NO_SCHEDULE");
  expect(await runsOf(row.id)).toHaveLength(0);
});

test("a range that is backwards, reaches past today, is too long, or names no real day is refused", async () => {
  const row = await task("bad ranges", [["0 9 * * *", ""]]);
  const tomorrow = dayOf(new Date(Date.now() + 86_400_000));

  for (const [from, to, code] of [
    ["2026-11-29", "2026-11-23", "BAD_RANGE"],
    [dayOf(new Date()), tomorrow, "BAD_RANGE"],
    ["2024-01-01", "2025-01-02", "BAD_RANGE"],
    ["2026-02-30", "2026-03-02", "BAD_RUN_DATE"],
  ]) {
    expect(refusalCode(await backfillOverGraphql(row.id, from, to))).toBe(code);
  }
  expect(await runsOf(row.id)).toHaveLength(0);
});
