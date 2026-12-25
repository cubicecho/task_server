import { type GraphQLSchema, graphql } from "graphql";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { type ChatBody, completion, replyWith, userPrompt } from "./fixtures/sse.ts";
import {
  capSteps,
  dataDir,
  type FakeModel,
  fakeModel,
  refusalCode,
  until,
  useModel,
} from "./helpers.ts";

// The schema and the runner are built against the live tables at import time, so the database
// has to be pointed somewhere disposable before anything under server/ is loaded.
dataDir("flow-run");

/** Replies the fake model server hands back, one per request, in order. */
let replies: string[] = [];
/** The user message of every request it received, so a test can see what a step was shown. */
let prompts: string[] = [];
/** The system message of every request, so a test can see how the layers stacked. */
let systems: string[] = [];
/** The `response_format` of every request, so a test can see which ones were held to a schema. */
let formats: unknown[] = [];
/** Requests to leave unanswered, so a run can be caught mid-flow and stopped. */
let hangAfter = Number.POSITIVE_INFINITY;
let received = 0;
let model: FakeModel;

let client: typeof import("../server/db/client.ts");
let tables: typeof import("../server/db/schema.ts");
let runner: typeof import("../server/runner/run.ts");
let cron: typeof import("../server/scheduler/cron.ts");
let schema: GraphQLSchema;

beforeAll(async () => {
  model = await fakeModel((body, response) => {
    formats.push(body.response_format);
    systems.push(systemOf(body));
    prompts.push(userPrompt(body));
    // Accepted and never answered: the run stays in flight until it is stopped.
    if (++received > hangAfter) {
      return;
    }
    replyWith(response, completion(replies.shift() ?? ""), body);
  });

  const { ensureSchema } = await import("../server/db/migrate.ts");
  await ensureSchema();
  client = await import("../server/db/client.ts");
  tables = await import("../server/db/schema.ts");
  runner = await import("../server/runner/run.ts");
  cron = await import("../server/scheduler/cron.ts");
  schema = (await import("../server/graphql/schema.ts")).schema;
  await useModel(model);
});

afterAll(async () => {
  cron.stop();
  await model.close();
});

beforeEach(async () => {
  await settingsPrompt("");
  await capSteps(64);
  replies = [];
  prompts = [];
  systems = [];
  formats = [];
  hangAfter = Number.POSITIVE_INFINITY;
  received = 0;
});

const systemOf = (body: ChatBody) =>
  body.messages.find((message) => message.role === "system")?.content ?? "";

/** Sets the bottom layer of every run's system prompt. */
async function settingsPrompt(systemPrompt: string) {
  const { eq } = await import("drizzle-orm");
  await client.db
    .update(tables.settings)
    .set({ systemPrompt })
    .where(eq(tables.settings.id, "default"));
}

/** A task with its own prompt, plus whatever steps hang off it. */
async function task(name: string, prompt: string) {
  const [row] = await client.db.insert(tables.tasks).values({ name, prompt }).returning();
  return row;
}

const addStep = async (values: Partial<typeof tables.steps.$inferInsert> & { taskId: string }) => {
  const [row] = await client.db.insert(tables.steps).values(values).returning();
  return row;
};

/** Saves a flow of `count` steps through the API, one after another. */
const saveFlow = (taskId: string, count: number) =>
  graphql({
    schema,
    source: `mutation Save($taskId: String!, $steps: [StepInput!]!) {
      setTaskSteps(taskId: $taskId, steps: $steps) { id }
    }`,
    variableValues: {
      taskId,
      steps: Array.from({ length: count }, (_, at) => ({ name: `step ${at}`, prompt: "go on" })),
    },
  });

/** The run's own account of what it did, in the order it did it. */
async function stepsOf(runId: string) {
  const { asc, eq } = await import("drizzle-orm");
  return client.db
    .select()
    .from(tables.runSteps)
    .where(eq(tables.runSteps.runId, runId))
    .orderBy(asc(tables.runSteps.position));
}

test("a second step is shown what the first one produced", async () => {
  const { id: taskId } = await task("digest", "list the subjects");
  await addStep({ taskId, name: "write", prompt: "write them down", position: 0 });
  replies = ["one subject", "written"];

  const run = await runner.runTask(taskId);
  expect(run.status).toBe("ok");
  // The run's output is the last step's, and its cost is every step's.
  expect(run.output).toBe("written");
  expect(run.totalTokens).toBe(30);

  expect(prompts[0]).toBe("list the subjects");
  expect(prompts[1]).toContain("one subject");
  expect(prompts[1]).toContain("write them down");

  const rows = await stepsOf(run.id);
  expect(rows.map((row) => [row.name, row.status, row.depth])).toEqual([
    ["digest", "ok", 0],
    ["write", "ok", 0],
  ]);
  // The task's own prompt is a step of the run without being a row in the flow.
  expect(rows[0].stepId).toBeNull();
  expect(rows[1].stepId).not.toBeNull();
});

test("a decision runs the arm it chose and nothing else", async () => {
  const { id: taskId } = await task("mail", "read the last five emails");
  const decision = await addStep({
    taskId,
    name: "any errors?",
    kind: "decision",
    prompt: "do any of these report an application error?",
    cases: ["error", "clean"],
    position: 0,
  });
  await addStep({
    taskId,
    parentId: decision.id,
    branch: "error",
    name: "write it up",
    prompt: "write an md file",
    position: 0,
  });
  await addStep({
    taskId,
    parentId: decision.id,
    branch: "clean",
    name: "just print",
    prompt: "print the subject lines",
    position: 0,
  });
  replies = ["five emails, one from the build", 'Looks bad.\n{"case": "error"}', "wrote it"];

  const run = await runner.runTask(taskId);
  expect(run.status).toBe("ok");

  const rows = await stepsOf(run.id);
  expect(rows.map((row) => [row.name, row.status, row.branch, row.depth])).toEqual([
    ["mail", "ok", "", 0],
    ["any errors?", "ok", "error", 0],
    ["write it up", "ok", "", 1],
  ]);
  // The arm not taken never ran, so it left nothing behind.
  expect(rows.some((row) => row.name === "just print")).toBe(false);
  // A decision is a step like any other: what it said is context for what runs next.
  expect(prompts[2]).toContain("five emails");
  expect(prompts[2]).toContain("Looks bad.");
});

test("a disabled step is recorded as skipped, and the run carries on", async () => {
  const { id: taskId } = await task("partly off", "start");
  await addStep({ taskId, name: "off", prompt: "never", position: 0, enabled: false });
  await addStep({ taskId, name: "on", prompt: "carry on", position: 1 });
  replies = ["started", "carried on"];

  const run = await runner.runTask(taskId);
  const rows = await stepsOf(run.id);
  expect(rows.map((row) => [row.name, row.status])).toEqual([
    ["partly off", "ok"],
    ["off", "skipped"],
    ["on", "ok"],
  ]);
  // The skipped step said nothing, so it is not part of what the next one was shown.
  expect(prompts[1]).not.toContain("never");
});

test("a decision answered in prose is read back against a schema of its arms", async () => {
  const { id: taskId } = await task("wordy", "look");
  const decision = await addStep({
    taskId,
    name: "pick",
    kind: "decision",
    prompt: "which is it?",
    cases: ["error", "clean"],
    position: 0,
  });
  await addStep({
    taskId,
    parentId: decision.id,
    branch: "clean",
    name: "tidy",
    prompt: "tidy up",
  });
  // The decision never names an arm on a line of its own, so the read-back is what settles it.
  replies = ["looked", "Nothing in there worries me.", '{"case": "clean"}', "tidied"];

  const run = await runner.runTask(taskId);
  expect(run.status).toBe("ok");
  expect(run.output).toBe("tidied");

  // Only the read-back is held to a schema, and the schema offers the arms and nothing else.
  expect(formats.map(Boolean)).toEqual([false, false, true, false]);
  expect(formats[2]).toMatchObject({
    type: "json_schema",
    json_schema: {
      name: "decision",
      schema: { properties: { case: { enum: ["error", "clean"] } } },
    },
  });
});

test("a decision that answers with nothing on offer fails the run, loudly", async () => {
  const { id: taskId } = await task("undecided", "look");
  await addStep({
    taskId,
    name: "pick",
    kind: "decision",
    prompt: "which is it?",
    cases: ["error", "clean"],
    position: 0,
  });
  // Both the decision itself and the extraction call that follows it answer off the menu.
  replies = ["looked", "no idea", "still no idea"];

  const run = await runner.runTask(taskId);
  expect(run.status).toBe("error");
  expect(run.error).toMatch(/did not answer with one of: error, clean/);

  const rows = await stepsOf(run.id);
  expect(rows.map((row) => [row.name, row.status])).toEqual([
    ["undecided", "ok"],
    ["pick", "error"],
  ]);
});

test("stopping mid-flow ends the run and the step it was in as stopped", async () => {
  const { id: taskId } = await task("slow", "first");
  await addStep({ taskId, name: "hangs", prompt: "second", position: 0 });
  replies = ["done"];
  // The task's own prompt answers; the step after it never does.
  hangAfter = 1;

  const finished = runner.runTask(taskId);
  await until(() => received >= 2);
  expect(runner.stopTask(taskId)).toBe(true);

  const run = await finished;
  expect(run.status).toBe("stopped");

  const rows = await stepsOf(run.id);
  expect(rows.map((row) => [row.name, row.status])).toEqual([
    ["slow", "ok"],
    ["hangs", "stopped"],
  ]);
  // A stopped step did what was asked of it, so it has no error to report.
  expect(rows[1].error).toBe("");
  expect(rows[1].finishedAt).not.toBeNull();
});

test("a run started by hand can carry a payload, and it reaches the prompt and the row", async () => {
  const { id: taskId } = await task("replay", "the delivery said {{event}}");
  replies = ["read it"];

  // Through the schema rather than the runner directly: the argument is the point of the
  // feature — a failed webhook run is replayed by handing its stored body back — and the
  // wiring from that argument to the prompt is what would break silently.
  const { schema } = await import("../server/graphql/schema.ts");
  const { graphql } = await import("graphql");
  const result = await graphql({
    schema,
    source: `mutation Run($taskId: String!, $payload: JSON) {
       runTask(taskId: $taskId, payload: $payload) { id status triggerId }
     }`,
    variableValues: { taskId, payload: { pushed: ["a", "b"] } },
  });
  expect(result.errors).toBeUndefined();
  const run = (result.data as { runTask: { id: string; status: string; triggerId: null } }).runTask;
  expect(run.status).toBe("ok");
  // No trigger fired. A replay that claimed the webhook it was copied from would put a delivery
  // in the history that nobody sent.
  expect(run.triggerId).toBeNull();

  expect(prompts[0]).toContain(`"pushed"`);

  const { eq } = await import("drizzle-orm");
  const [row] = await client.db.select().from(tables.runs).where(eq(tables.runs.id, run.id));
  expect(row.payload).toEqual({ pushed: ["a", "b"] });
});

test("the settings', the task's and a step's system prompts add up, in that order", async () => {
  await settingsPrompt("You run on a schedule.");
  const [{ id: taskId }] = await client.db
    .insert(tables.tasks)
    .values({ name: "stack", prompt: "go", systemPrompt: "Reply in French." })
    .returning();
  await addStep({ taskId, name: "next", prompt: "go on", systemPrompt: "Be brief." });
  replies = ["un", "deux"];

  const run = await runner.runTask(taskId);
  expect(run.status).toBe("ok");
  // The task's own prompt is no step: its layer is the task's, and it is not said twice.
  expect(systems[0]).toBe("You run on a schedule.\n\nReply in French.");
  expect(systems[1]).toBe("You run on a schedule.\n\nReply in French.\n\nBe brief.");
});

test("a task set to replace drops the settings' system prompt, and a step still adds to it", async () => {
  await settingsPrompt("You run on a schedule.");
  const [{ id: taskId }] = await client.db
    .insert(tables.tasks)
    .values({ name: "own", prompt: "go", systemPrompt: "Only this.", replaceSystemPrompt: true })
    .returning();
  await addStep({ taskId, name: "next", prompt: "go on", systemPrompt: "Be brief." });
  replies = ["one", "two"];

  await runner.runTask(taskId);
  expect(systems).toEqual(["Only this.", "Only this.\n\nBe brief."]);
});

test("a step set to replace drops the task's and the settings' system prompts", async () => {
  await settingsPrompt("You run on a schedule.");
  const [{ id: taskId }] = await client.db
    .insert(tables.tasks)
    .values({ name: "step-own", prompt: "go", systemPrompt: "Reply in French." })
    .returning();
  await addStep({
    taskId,
    name: "alone",
    prompt: "go on",
    systemPrompt: "Answer in one word.",
    replaceSystemPrompt: true,
  });
  await addStep({ taskId, name: "after", prompt: "and then", position: 1 });
  replies = ["un", "word", "trois"];

  await runner.runTask(taskId);
  expect(systems).toEqual([
    "You run on a schedule.\n\nReply in French.",
    "Answer in one word.",
    // The replace is the step's own: the step after it is back to the task's stack.
    "You run on a schedule.\n\nReply in French.",
  ]);
});

test("a blank layer set to replace is no layer, and replaces nothing", async () => {
  await settingsPrompt("You run on a schedule.");
  const [{ id: taskId }] = await client.db
    .insert(tables.tasks)
    .values({ name: "blank", prompt: "go", systemPrompt: "  \n", replaceSystemPrompt: true })
    .returning();
  await addStep({ taskId, name: "next", prompt: "go on", replaceSystemPrompt: true });
  replies = ["one", "two"];

  await runner.runTask(taskId);
  expect(systems).toEqual(["You run on a schedule.", "You run on a schedule."]);
});

test("a decision's instruction comes after every layer, a replacing one included", async () => {
  await settingsPrompt("You run on a schedule.");
  const [{ id: taskId }] = await client.db
    .insert(tables.tasks)
    .values({ name: "decide", prompt: "go", systemPrompt: "Reply in French." })
    .returning();
  await addStep({
    taskId,
    name: "check",
    kind: "decision",
    prompt: "is it done?",
    cases: ["yes", "no"],
    systemPrompt: "Judge strictly.",
    replaceSystemPrompt: true,
  });
  replies = ["ok", '{"case": "yes"}'];

  await runner.runTask(taskId);
  const { decisionInstruction } = await import("../server/runner/flow.ts");
  expect(systems[1]).toBe(`Judge strictly.\n\n${decisionInstruction(["yes", "no"])}`);
});

test("a profile's system prompt sits between the settings' and the task's", async () => {
  await settingsPrompt("You run on a schedule.");
  const [profile] = await client.db
    .insert(tables.agents)
    .values({ name: "careful", systemPrompt: "Cite what you read." })
    .returning();
  const [{ id: taskId }] = await client.db
    .insert(tables.tasks)
    .values({
      name: "profiled",
      prompt: "go",
      agentId: profile.id,
      systemPrompt: "Reply in French.",
    })
    .returning();
  replies = ["oui"];

  await runner.runTask(taskId);
  expect(systems[0]).toBe("You run on a schedule.\n\nCite what you read.\n\nReply in French.");
});

test("a task saved with as many steps as the cap allows runs to the end", async () => {
  await capSteps(3);
  const { id: taskId } = await task("full", "start");
  const saved = await saveFlow(taskId, 3);
  expect(saved.errors).toBeUndefined();

  const run = await runner.runTask(taskId);

  expect(run.error).toBe("");
  expect(run.status).toBe("ok");
  // The task's own prompt runs as well, and is not one of the steps the cap counts.
  expect(await stepsOf(run.id)).toHaveLength(4);
});

test("a task over a lowered cap still runs, and is refused the next time its flow is saved", async () => {
  const { id: taskId } = await task("over", "start");
  await saveFlow(taskId, 3);
  await capSteps(2);

  const run = await runner.runTask(taskId);
  expect(run.status).toBe("ok");
  expect(await stepsOf(run.id)).toHaveLength(4);

  const again = await saveFlow(taskId, 3);
  expect(refusalCode(again)).toBe("BAD_STEPS");
});
