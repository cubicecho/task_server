import type http from "node:http";
import { eq } from "drizzle-orm";
import { type GraphQLSchema, graphql } from "graphql";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { dayOf, isRunDate } from "../shared/run-date.ts";
import { type ChatBody, completion, replyWith, userPrompt } from "./fixtures/sse.ts";
import { dataDir, type FakeModel, fakeModel, refusalCode, until, useModel } from "./helpers.ts";

// Loading anything under server/ builds the schema against the live tables, so point the
// database somewhere disposable first.
dataDir("run-date");

let runner: typeof import("../server/runner/run.ts");
let flow: typeof import("../server/runner/flow.ts");
let cron: typeof import("../server/scheduler/cron.ts");
let db: typeof import("../server/db/client.ts").db;
let tables: typeof import("../server/db/schema.ts");
let schema: GraphQLSchema;
let model: FakeModel;

/** The user message of every request the model was sent. */
let prompts: string[] = [];
/** While set, requests are held rather than answered, so a run stays in flight. */
let holding = false;
let held: { body: ChatBody; response: http.ServerResponse }[] = [];

beforeAll(async () => {
  model = await fakeModel((body, response) => {
    prompts.push(userPrompt(body));
    if (holding) {
      held.push({ body, response });
      return;
    }
    replyWith(response, completion("done"), body);
  });

  const { ensureSchema } = await import("../server/db/migrate.ts");
  await ensureSchema();
  runner = await import("../server/runner/run.ts");
  flow = await import("../server/runner/flow.ts");
  cron = await import("../server/scheduler/cron.ts");
  db = (await import("../server/db/client.ts")).db;
  tables = await import("../server/db/schema.ts");
  ({ schema } = await import("../server/graphql/schema.ts"));
  await useModel(model);
});

beforeEach(() => {
  prompts = [];
  holding = false;
  held = [];
});

afterEach(async () => {
  await db.update(tables.settings).set({ maxConcurrentRuns: 4 });
});

afterAll(async () => {
  cron.stop();
  await model.close();
});

async function task(name: string, prompt = "Write up {{run.date}}.") {
  const [row] = await db.insert(tables.tasks).values({ name, prompt }).returning();
  return row;
}

const runById = async (id: string) => {
  const [row] = await db.select().from(tables.runs).where(eq(tables.runs.id, id));
  return row;
};

/** Answers every request held so far, and stops holding. */
function release() {
  holding = false;
  for (const { body, response } of held.splice(0)) {
    replyWith(response, completion("done"), body);
  }
}

test("a day is a real calendar day spelled YYYY-MM-DD", () => {
  expect(isRunDate("2026-12-01")).toBe(true);
  expect(isRunDate("2024-02-29")).toBe(true);
  // The shape alone would let these through, and `Date` would roll them into the next month.
  expect(isRunDate("2026-02-31")).toBe(false);
  expect(isRunDate("2025-02-29")).toBe(false);
  expect(isRunDate("2026-12-1")).toBe(false);
  expect(isRunDate("12/01/2026")).toBe(false);
  expect(isRunDate("")).toBe(false);
});

test("the day of a moment is the day it falls on in the zone asked for", () => {
  const lateUtc = new Date("2026-12-01T23:30:00Z");
  expect(dayOf(lateUtc, "UTC")).toBe("2026-12-01");
  // Already the next morning east of the date line, still the evening before far west.
  expect(dayOf(lateUtc, "Pacific/Kiritimati")).toBe("2026-12-02");
  expect(dayOf(new Date("2026-12-01T05:00:00Z"), "America/Los_Angeles")).toBe("2026-11-30");
});

test("{{run.date}} renders the run's day and leaves the earlier steps' preamble standing", () => {
  const context = [{ name: "read", output: "notes" }];
  const rendered = flow.renderPrompt(
    { prompt: "Summarise {{ run.date }}.", context: "all" },
    context,
    undefined,
    undefined,
    "2026-11-30",
  );
  // The date is not step context, so placing it is not placing the earlier output.
  expect(rendered).toBe(
    "## Earlier in this task\n\n### read\n\nnotes\n\n---\n\nSummarise 2026-11-30.",
  );
});

test("{{run.date}} with no day given is today", () => {
  const rendered = flow.renderPrompt({ prompt: "{{run.date}}", context: "none" }, []);
  expect(rendered).toBe(dayOf(new Date()));
});

test("a run started for a past day stores that day, names no trigger, and the prompt sees it", async () => {
  const row = await task("backfill");
  const run = await runner.runTask(row.id, undefined, undefined, "2026-11-28");

  expect(run.status).toBe("ok");
  expect(run.runDate).toBe("2026-11-28");
  // A backfill is a person deciding to run a day late, not the trigger having fired.
  expect(run.triggerId).toBeNull();
  expect(prompts.at(-1)).toContain("Write up 2026-11-28.");
});

test("a run started with no day is for today", async () => {
  const row = await task("today");
  const run = await runner.runTask(row.id);

  expect(run.runDate).toBe(dayOf(new Date()));
  expect(prompts.at(-1)).toContain(`Write up ${dayOf(new Date())}.`);
});

test("runTask refuses a day that does not exist, before anything runs", async () => {
  const row = await task("refused");
  const result = await graphql({
    schema,
    source: `mutation ($taskId: String!) { runTask(taskId: $taskId, runDate: "2026-02-31") { id } }`,
    variableValues: { taskId: row.id },
  });

  expect(refusalCode(result)).toBe("BAD_RUN_DATE");
  expect(await db.select().from(tables.runs).where(eq(tables.runs.taskId, row.id))).toHaveLength(0);
});

test("runTask passes the day through to the run", async () => {
  const row = await task("over graphql");
  const result = await graphql({
    schema,
    source: `mutation ($taskId: String!) {
      runTask(taskId: $taskId, runDate: "2026-11-27") { id status runDate }
    }`,
    variableValues: { taskId: row.id },
  });

  expect(result.errors).toBeUndefined();
  expect(result.data?.runTask).toMatchObject({ status: "ok", runDate: "2026-11-27" });
});

test("a firing that waits for a slot keeps the day it was for, and runs on it", async () => {
  await db.update(tables.settings).set({ maxConcurrentRuns: 1 });
  const busy = await task("busy", "hold");
  const late = await task("late");

  holding = true;
  const first = await runner.fireTask(busy.id);
  expect(first.started).toBe(true);
  await until(() => held.length === 1);

  const waiting = await runner.fireTask(late.id, undefined, undefined, "2026-11-29");
  expect(waiting).toMatchObject({ started: false, queued: true });
  expect(waiting.run.runDate).toBe("2026-11-29");

  release();
  await until(async () => (await runById(waiting.run.id)).status === "ok");
  // The queued row ran in place, on the day it was written down for rather than the day it ran.
  expect((await runById(waiting.run.id)).runDate).toBe("2026-11-29");
  expect(prompts).toContain("Write up 2026-11-29.");
});

test("a cron firing stores the day it was due on in its trigger's timezone", async () => {
  const row = await task("ticking");
  // Kiritimati is UTC+14, so for most of the day its date is not the server's: a firing stored
  // under the process's own zone would fail this.
  const zone = "Pacific/Kiritimati";
  const [trigger] = await db
    .insert(tables.triggers)
    .values({ taskId: row.id, kind: "cron", cron: "* * * * * *", timezone: zone })
    .returning();
  await cron.sync();

  try {
    await until(
      async () =>
        (await db.select().from(tables.runs).where(eq(tables.runs.triggerId, trigger.id))).some(
          (run) => run.status === "ok",
        ),
      5000,
    );
  } finally {
    await db.delete(tables.triggers).where(eq(tables.triggers.id, trigger.id));
    await cron.sync();
  }

  const [run] = await db.select().from(tables.runs).where(eq(tables.runs.taskId, row.id));
  expect(run.runDate).toBe(dayOf(run.startedAt, zone));
});
