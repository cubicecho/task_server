import { asc, eq } from "drizzle-orm";
import { type GraphQLSchema, graphql } from "graphql";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { addDays, dayOf, daysThrough } from "../shared/run-date.ts";
import { completion, replyWith, userPrompt } from "./fixtures/sse.ts";
import { dataDir, type FakeModel, fakeModel, refusalCode, until, useModel } from "./helpers.ts";

// Loading anything under server/ builds the schema against the live tables, so point the
// database somewhere disposable first.
dataDir("missed-runs");

let missed: typeof import("../server/runner/missed-runs.ts");
let db: typeof import("../server/db/client.ts").db;
let tables: typeof import("../server/db/schema.ts");
let schema: GraphQLSchema;
let model: FakeModel;

/** The user message of every request the model was sent. */
let prompts: string[] = [];

beforeAll(async () => {
  model = await fakeModel((body, response) => {
    prompts.push(userPrompt(body));
    replyWith(response, completion("done"), body);
  });
  const { ensureSchema } = await import("../server/db/migrate.ts");
  await ensureSchema();
  missed = await import("../server/runner/missed-runs.ts");
  db = (await import("../server/db/client.ts")).db;
  tables = await import("../server/db/schema.ts");
  ({ schema } = await import("../server/graphql/schema.ts"));
  await useModel(model);
});

beforeEach(() => {
  prompts = [];
});

afterEach(() => retention(0));

afterAll(async () => {
  await model.close();
});

const retention = (days: number) =>
  db
    .update(tables.settings)
    .set({ runRetentionDays: days })
    .where(eq(tables.settings.id, "default"));

/** Monday 23 November 2026 through Sunday the 29th. */
const WEEK = daysThrough("2026-11-23", "2026-11-29");
const LONG_AGO = new Date("2026-01-01T00:00:00Z");

interface TriggerSpec {
  cron: string;
  timezone?: string;
  enabled?: boolean;
  createdAt?: Date;
}

/** A task with the given cron triggers, which are older than any day here unless they say so. */
async function task(name: string, crons: TriggerSpec[]) {
  const [row] = await db
    .insert(tables.tasks)
    .values({ name, prompt: `${name} for {{run.date}}.` })
    .returning();
  for (const spec of crons) {
    await db
      .insert(tables.triggers)
      .values({ taskId: row.id, kind: "cron", timezone: "UTC", createdAt: LONG_AGO, ...spec });
  }
  return row;
}

const runsOf = (taskId: string) =>
  db
    .select()
    .from(tables.runs)
    .where(eq(tables.runs.taskId, taskId))
    .orderBy(asc(tables.runs.startedAt));

test("a day the schedule was due on is missed when it has no run, or only skipped ones", async () => {
  const row = await task("statuses", [{ cron: "0 9 * * *" }]);
  const statuses = ["skipped", "queued", "running", "ok", "error", "stopped"] as const;
  await db
    .insert(tables.runs)
    .values(statuses.map((status, index) => ({ taskId: row.id, status, runDate: WEEK[index] })));
  // Skipped, and then run by hand: the day has its run.
  const both = await task("skipped then run", [{ cron: "0 9 * * *" }]);
  await db.insert(tables.runs).values([
    { taskId: both.id, status: "skipped", runDate: WEEK[0] },
    { taskId: both.id, status: "ok", runDate: WEEK[0], triggerId: null },
  ]);

  expect(await missed.findMissedRuns(row.id, WEEK[0], WEEK[6])).toEqual({
    days: [WEEK[0], WEEK[6]],
    checkedFrom: WEEK[0],
  });
  expect((await missed.findMissedRuns(both.id, WEEK[0], WEEK[1])).days).toEqual([WEEK[1]]);
  // Looking starts nothing.
  expect(await runsOf(row.id)).toHaveLength(statuses.length);
});

test("only days an enabled trigger fires on are missed, once each", async () => {
  const row = await task("weekdays", [
    { cron: "0 9 * * 1-2" },
    { cron: "*/5 * * * 2" },
    { cron: "0 9 * * 6", enabled: false },
  ]);
  expect((await missed.findMissedRuns(row.id, WEEK[0], WEEK[6])).days).toEqual(WEEK.slice(0, 2));
});

test("another task's run does not stand in for this one's", async () => {
  const row = await task("mine", [{ cron: "0 9 * * *" }]);
  const other = await task("other", []);
  await db.insert(tables.runs).values({ taskId: other.id, status: "ok", runDate: WEEK[0] });
  expect((await missed.findMissedRuns(row.id, WEEK[0], WEEK[0])).days).toEqual([WEEK[0]]);
});

test("a firing still to come today is not missed, read in the trigger's own zone", async () => {
  // 03:00 UTC on the 25th: 21:00 the day before in Chicago, noon on the 25th in Tokyo.
  const now = new Date("2026-11-25T03:00:00Z");
  const due = async (name: string, spec: TriggerSpec) => {
    const row = await task(name, [spec]);
    return (await missed.findMissedRuns(row.id, "2026-11-24", "2026-11-25", now)).days;
  };
  expect(await due("utc", { cron: "0 9 * * *" })).toEqual(["2026-11-24"]);
  expect(await due("tokyo", { cron: "0 9 * * *", timezone: "Asia/Tokyo" })).toEqual([
    "2026-11-24",
    "2026-11-25",
  ]);
  expect(await due("chicago", { cron: "0 22 * * *", timezone: "America/Chicago" })).toEqual([]);
  // Several firings today, one of them past: the day was due.
  expect(await due("half past", { cron: "30 2,23 * * *" })).toEqual(["2026-11-24", "2026-11-25"]);
});

test("a trigger is not expected to have fired before it was created", async () => {
  const created = async (at: string, cron: string) => {
    const row = await task(`created ${at} ${cron}`, [{ cron, createdAt: new Date(at) }]);
    return (await missed.findMissedRuns(row.id, WEEK[0], WEEK[3])).days;
  };
  expect(await created("2026-11-25T08:00:00Z", "0 9 * * *")).toEqual([WEEK[2], WEEK[3]]);
  expect(await created("2026-11-25T10:00:00Z", "0 9 * * *")).toEqual([WEEK[3]]);
  // Within one hour: the half-hour firing came after it, the hour's own did not.
  expect(await created("2026-11-25T09:10:00Z", "0,30 9 * * *")).toEqual([WEEK[2], WEEK[3]]);
  expect(await created("2026-11-25T09:40:00Z", "0,30 9 * * *")).toEqual([WEEK[3]]);

  // An older trigger still answers for the days before a newer one.
  const row = await task("two ages", [
    { cron: "0 9 * * 1" },
    { cron: "0 9 * * *", createdAt: new Date("2026-11-26T00:00:00Z") },
  ]);
  expect((await missed.findMissedRuns(row.id, WEEK[0], WEEK[3])).days).toEqual([WEEK[0], WEEK[3]]);
});

test("a day created and still running out has to have fired in between", async () => {
  const row = await task("today only", [
    { cron: "0 9,18 * * *", createdAt: new Date("2026-11-25T10:00:00Z") },
  ]);
  const at = async (now: string) =>
    (await missed.findMissedRuns(row.id, WEEK[2], WEEK[2], new Date(now))).days;
  expect(await at("2026-11-25T17:00:00Z")).toEqual([]);
  expect(await at("2026-11-25T18:00:00Z")).toEqual([WEEK[2]]);
});

test("the minutes of an expression count in any order they are written", async () => {
  const row = await task("minutes out of order", [
    { cron: "30,0 9 * * *", createdAt: new Date("2026-11-24T09:10:00Z") },
  ]);
  const at = async (now: string) =>
    (await missed.findMissedRuns(row.id, "2026-11-24", now.slice(0, 10), new Date(now))).days;

  // Created between the 24th's two firings, so only the second is owed.
  expect(await at("2026-11-24T09:20:00Z")).toEqual([]);
  expect(await at("2026-11-24T12:00:00Z")).toEqual(["2026-11-24"]);
  // The first of the 25th's two firings has come.
  expect(await at("2026-11-25T09:10:00Z")).toEqual(["2026-11-24", "2026-11-25"]);
});

test("a day that has begun only in a zone ahead of the server's can be checked and run", async () => {
  // 01:00 on the 26th in Kiritimati, and still the 25th in UTC.
  const now = new Date("2026-11-25T11:00:00Z");
  const ahead = await task("ahead", [{ cron: "0 0 * * *", timezone: "Pacific/Kiritimati" }]);
  const behind = await task("behind", [{ cron: "0 0 * * *" }]);
  const look = async (taskId: string) =>
    (await missed.findMissedRuns(taskId, "2026-11-25", "2026-11-26", now)).days;
  const run = (taskId: string) =>
    missed.runMissedRuns({ taskId, days: ["2026-11-26"], parallel: true }, now);

  expect(await look(ahead.id)).toEqual(["2026-11-25", "2026-11-26"]);
  expect((await run(ahead.id)).queued.map((queued) => queued.runDate)).toEqual(["2026-11-26"]);
  await until(async () => (await runsOf(ahead.id)).every((row) => row.status === "ok"), 10_000);

  expect(await look(behind.id)).toEqual(["2026-11-25"]);
  await expect(run(behind.id)).rejects.toMatchObject({ code: "BAD_RANGE" });
  await expect(
    missed.findMissedRuns(ahead.id, "2026-11-25", "2026-11-27", now),
  ).rejects.toMatchObject({ code: "BAD_RANGE" });
});

test("days older than retention keeps are left out, and the answer says where it began", async () => {
  await retention(3);
  const row = await task("retained", [{ cron: "0 9 * * *" }]);
  const now = new Date("2026-11-28T12:00:00Z");
  // Runs are kept from noon on the 25th, so the 26th is the first day kept whole.
  expect(await missed.findMissedRuns(row.id, WEEK[0], WEEK[5], now)).toEqual({
    days: ["2026-11-26", "2026-11-27", "2026-11-28"],
    checkedFrom: "2026-11-26",
  });
  expect(await missed.findMissedRuns(row.id, WEEK[0], WEEK[1], now)).toEqual({
    days: [],
    checkedFrom: null,
  });
});

test("a run from before runs named their day counts for the day it started", async () => {
  const row = await task("undated", [{ cron: "0 22 * * *", timezone: "America/Chicago" }]);
  const [trigger] = await db
    .select()
    .from(tables.triggers)
    .where(eq(tables.triggers.taskId, row.id));
  // 22:00 on the 24th in Chicago.
  await db.insert(tables.runs).values({
    taskId: row.id,
    triggerId: trigger.id,
    status: "ok",
    runDate: null,
    startedAt: new Date("2026-11-25T04:00:00Z"),
  });
  expect((await missed.findMissedRuns(row.id, WEEK[0], WEEK[2])).days).toEqual([WEEK[0], WEEK[2]]);
});

const FIND = `query ($taskId: String!, $from: String!, $to: String!) {
  missedRuns(taskId: $taskId, from: $from, to: $to) { days checkedFrom }
}`;
const RUN = `mutation ($taskId: String!, $days: [String!]!) {
  runMissedRuns(taskId: $taskId, days: $days) { queued { runDate triggerId } skipped }
}`;

test("running them queues each listed day and no other, each asked about its own day", async () => {
  const row = await task("catch up", [{ cron: "0 9 * * 1-5" }]);
  await db.insert(tables.runs).values([
    { taskId: row.id, status: "error", runDate: WEEK[1] },
    { taskId: row.id, status: "skipped", runDate: WEEK[2] },
  ]);
  const found = await graphql({
    schema,
    source: FIND,
    variableValues: { taskId: row.id, from: WEEK[0], to: WEEK[6] },
  });
  const days = [WEEK[0], WEEK[2], WEEK[3], WEEK[4]];
  expect(found.errors).toBeUndefined();
  expect(found.data?.missedRuns).toMatchObject({ days });

  const result = await graphql({ schema, source: RUN, variableValues: { taskId: row.id, days } });
  expect(result.errors).toBeUndefined();
  expect(result.data?.runMissedRuns).toMatchObject({
    queued: days.map((runDate) => ({ runDate, triggerId: null })),
    skipped: [],
  });

  const ran = async () => (await runsOf(row.id)).filter((run) => run.status === "ok");
  await until(async () => (await ran()).length === days.length, 10_000);
  expect(prompts.filter((prompt) => prompt.startsWith("catch up")).sort()).toEqual(
    days.map((day) => `catch up for ${day}.`),
  );
  expect(await runsOf(row.id)).toHaveLength(days.length + 2);
  expect((await missed.findMissedRuns(row.id, WEEK[0], WEEK[6])).days).toEqual([]);
});

test("asking twice for the same days queues them once", async () => {
  const row = await task("twice", [{ cron: "0 9 * * *" }]);
  const request = { taskId: row.id, days: [WEEK[0], WEEK[1], WEEK[0]], parallel: true };
  const results = await Promise.all([missed.runMissedRuns(request), missed.runMissedRuns(request)]);
  expect(results.map((result) => result.queued.length).sort()).toEqual([0, 2]);
  expect(results.find((result) => result.queued.length === 0)?.skipped).toEqual([WEEK[0], WEEK[1]]);
  await until(async () => (await runsOf(row.id)).every((run) => run.status === "ok"), 10_000);
  expect(await runsOf(row.id)).toHaveLength(2);
});

test("a task with no enabled cron trigger is refused, rather than told nothing was missed", async () => {
  const webhookOnly = await task("webhook only", []);
  await db
    .insert(tables.triggers)
    .values({ taskId: webhookOnly.id, kind: "event", event: "missed-hook" });
  const switchedOff = await task("switched off", [{ cron: "0 9 * * *", enabled: false }]);
  for (const row of [webhookOnly, switchedOff]) {
    const variableValues = { taskId: row.id, from: WEEK[0], to: WEEK[6] };
    expect(refusalCode(await graphql({ schema, source: FIND, variableValues }))).toBe(
      "NO_SCHEDULE",
    );
  }
});

test("days that are not days, or have not come, are refused and queue nothing", async () => {
  const row = await task("bad days", [{ cron: "0 9 * * *" }]);
  // Two days on, since the trigger's zone may be a day ahead of the server's.
  const ahead = addDays(dayOf(new Date()), 2);
  for (const [days, code] of [
    [["2026-02-30"], "BAD_RUN_DATE"],
    [[WEEK[0], ahead], "BAD_RANGE"],
    [daysThrough("2025-01-01", "2026-01-02"), "BAD_RANGE"],
  ] as const) {
    const result = await graphql({ schema, source: RUN, variableValues: { taskId: row.id, days } });
    expect(refusalCode(result)).toBe(code);
  }
  const unknown = { taskId: "nobody", days: [WEEK[0]] };
  expect(refusalCode(await graphql({ schema, source: RUN, variableValues: unknown }))).toBe(
    "NOT_FOUND",
  );
  expect(await runsOf(row.id)).toHaveLength(0);
});
