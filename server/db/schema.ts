import type { HookNote, RunMetrics } from "@cubicecho/agent-core";
import type { ToolHook } from "@cubicecho/agent-mcp-pool";
import { defineRelations } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { ElicitationNote } from "../../shared/elicitations.ts";
import type { ResourceRead } from "../../shared/resource-placeholder.ts";
import { LOG_LEVELS, type ServerLogNote } from "../../shared/server-logs.ts";

/**
 * The whole domain, in one place. Postgres is the only database; `client.ts` chooses which
 * postgres — embedded or a server — and nothing above this directory has to care.
 *
 * A **task** is a prompt plus the model settings to run it with, a
 * **trigger** is a reason to run it, a **step** is something that happens after the prompt,
 * and a **run** is one execution with its output.
 *
 * What each column *means* is not here: it is in `graphql/docs.ts`, which puts it on the
 * generated schema, so the one sentence reaches an agent reading a tool schema and a person
 * reading the form as well as anyone reading this file. Comments that survive here are the ones
 * that explain why a column exists or why it is shaped this way — the part no field description
 * has room for.
 *
 * Triggers are deliberately a separate table rather than a `cron` column on the task. The
 * point of the split is that "when a new email arrives" is a second row against the same task,
 * not a second column on every task that will never use it. `kind` discriminates;
 * `cron`/`timezone` belong to cron rows and `event` to event rows, and each set is the empty
 * string on a row of the other kind.
 *
 * Column names stay camelCase. Postgres folds unquoted identifiers to lower case, so the
 * generated migrations under `drizzle/` quote every one of them. This file is the only
 * definition of the tables: change it, then `npm run db:generate` to write the migration that
 * gets the change into a database.
 */

const id = () =>
  text()
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());

const createdAt = () =>
  timestamp({ mode: "date", withTimezone: true })
    .notNull()
    .$defaultFn(() => new Date());

const updatedAt = () => createdAt().$onUpdateFn(() => new Date());

/**
 * A named bundle of everything a run needs from a model, so that "the cheap local one, terse,
 * with only the calendar attached" is said once and pointed at, rather than retyped into every
 * task that wants it.
 *
 * Every column here is an *override* of the settings row, and the empty value means "ask
 * settings" — `""` for a string, `-1` for a number, the word `inherit` for the enum, which is a
 * word rather than an empty string because the enum reaches the API and a nameless member reads
 * as a bug there. Negative rather than zero because zero is a real answer to three of these:
 * zero retries is no retrying, zero seconds is no watchdog, and a profile has to be able to say
 * so. A server with no agents at all behaves exactly as it did before this table existed.
 *
 * The name is `agents` because that is what the thing is called everywhere else — not to be
 * confused with `runner/agent.ts`, which is the loop that talks to the model. This is the
 * configuration that loop is handed.
 *
 * `apiKey` is deliberately not inherited when `baseUrl` is: see `runner/profile.ts`. A key
 * issued for the operator's endpoint has no business being posted to a different one.
 */
export const agents = pgTable("agents", {
  id: id(),
  name: text().notNull(),
  description: text().notNull().default(""),
  baseUrl: text().notNull().default(""),
  apiKey: text().notNull().default(""),
  model: text().notNull().default(""),
  systemPrompt: text().notNull().default(""),
  /**
   * Whether `systemPrompt` takes the place of the settings row's rather than being added after
   * it. Off adds; a blank prompt is no layer either way. See `runner/system-prompt.ts`.
   */
  replaceSystemPrompt: boolean().notNull().default(false),
  maxTokens: integer().notNull().default(-1),
  temperature: real().notNull().default(-1),
  maxToolIterations: integer().notNull().default(-1),
  toolDiscovery: text({ enum: ["inherit", "eager", "ondemand"] })
    .notNull()
    .default("inherit"),
  toolSelectModel: text().notNull().default(""),
  toolExecution: text({ enum: ["inherit", "sequential", "parallel", "auto"] })
    .notNull()
    .default("inherit"),
  reasoningReplay: text({ enum: ["inherit", "all", "tool_loop", "none"] })
    .notNull()
    .default("inherit"),
  /** A word rather than a nullable boolean, for the enum's reason above: `on`, `off` or `inherit`. */
  serverInstructions: text({ enum: ["inherit", "on", "off"] })
    .notNull()
    .default("inherit"),
  compactionModel: text().notNull().default(""),
  requestTimeoutSeconds: integer().notNull().default(-1),
  maxRetries: integer().notNull().default(-1),
  /**
   * Which MCP servers a run on this profile may reach, by id. Null or empty is every enabled
   * server, which is what every run got before this column existed.
   *
   * A list of ids rather than a join table because there is nothing to say *about* the pairing
   * — no columns of its own, and it is written whole with the row it belongs to. An id whose
   * server has since been deleted is ignored rather than repaired; ids are uuids, so it can
   * never come to mean a different server.
   *
   * This is coarse on purpose. Which *tools* an agent may reach is a question for the server it
   * dials — point this at an `mcp-router` endpoint that offers exactly the tools you meant, and
   * the same scope is reusable by everything else that dials it. See `future-libs-architecture.md`.
   */
  mcpServerIds: jsonb().$type<string[]>(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const tasks = pgTable("tasks", {
  id: id(),
  name: text().notNull(),
  prompt: text().notNull(),
  agentId: text().references(() => agents.id, { onDelete: "set null" }),
  model: text().notNull().default(""),
  systemPrompt: text().notNull().default(""),
  /** Whether `systemPrompt` takes the place of the settings' and the profile's, rather than adding. */
  replaceSystemPrompt: boolean().notNull().default(false),
  enabled: boolean().notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const triggers = pgTable(
  "triggers",
  {
    id: id(),
    taskId: text()
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    kind: text({ enum: ["cron", "event"] })
      .notNull()
      .default("cron"),
    cron: text().notNull().default(""),
    timezone: text().notNull().default(""),
    /**
     * Any id is accepted by the route, and one that no trigger is listening for is answered and
     * dropped — so an unanswered delivery and a wrong id look the same from outside.
     */
    event: text().notNull().default(""),
    enabled: boolean().notNull().default(true),
    createdAt: createdAt(),
  },
  (table) => [index("triggers_task_idx").on(table.taskId)],
);

/**
 * What happens after the task's own prompt.
 *
 * A task's prompt is still the first thing that runs; these are the steps that follow it, and
 * they form a tree rather than a list because a `decision` step picks which of its arms runs
 * next — the `choose` action of a home-automation rule. A step's place in that tree is
 * `parentId` (the decision it hangs off, null at the top level), `branch` (which arm of that
 * decision) and `position` (where in its arm).
 *
 * `parentId` is a real self-referencing foreign key so deleting a decision takes its whole
 * subtree with it. It is deliberately *not* declared as a relation below: nothing needs to walk
 * it one level at a time, and both the runner and the editor would rather have the flat list
 * and build the tree themselves.
 */
export const steps = pgTable(
  "steps",
  {
    id: id(),
    taskId: text()
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    parentId: text().references((): AnyPgColumn => steps.id, { onDelete: "cascade" }),
    branch: text().notNull().default(""),
    position: integer().notNull().default(0),
    kind: text({ enum: ["agent", "decision"] })
      .notNull()
      .default("agent"),
    name: text().notNull().default(""),
    prompt: text().notNull().default(""),
    cases: jsonb().$type<string[]>(),
    model: text().notNull().default(""),
    systemPrompt: text().notNull().default(""),
    /** Whether `systemPrompt` takes the place of every layer below it, the task's included. */
    replaceSystemPrompt: boolean().notNull().default(false),
    context: text({ enum: ["all", "previous", "none"] })
      .notNull()
      .default("all"),
    enabled: boolean().notNull().default(true),
    createdAt: createdAt(),
  },
  (table) => [
    index("steps_task_idx").on(table.taskId),
    index("steps_parent_idx").on(table.parentId),
  ],
);

export const runs = pgTable(
  "runs",
  {
    id: id(),
    taskId: text()
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    triggerId: text().references(() => triggers.id, { onDelete: "set null" }),
    /**
     * A `skipped` firing is a row rather than a log line because a delivery that quietly does
     * nothing is the one thing a webhook's sender cannot see, and the run history is where
     * someone goes to look.
     *
     * `queued` is the same row before it has run: a trigger fired at a server with no slot free,
     * and the work is waiting rather than lost. It becomes `running` when a slot comes back — the
     * same row, so the id a webhook was told is the id that eventually holds the output.
     */
    status: text({ enum: ["queued", "running", "ok", "error", "stopped", "skipped"] })
      .notNull()
      .default("running"),
    startedAt: createdAt(),
    finishedAt: timestamp({ mode: "date", withTimezone: true }),
    /**
     * Kept because a run's account of itself is otherwise incomplete — the prompt the agent saw
     * depended on this. A cron tick carries no information beyond having happened, so it is
     * filled in by an `event` trigger or by a `runTask` that was handed a body; a body that would
     * not parse as JSON is a delivery with no payload, not a failed one.
     */
    payload: jsonb().$type<unknown>(),
    /**
     * The day this run stands for, which is what `{{run.date}}` renders. A cron firing writes the
     * day it was due on in its trigger's timezone, so a firing that waited in the queue past
     * midnight still reports the day it was for; a hand-started run writes the day it was asked
     * for, which is how a missed day is backfilled. Anything else writes today. Null only on rows
     * from before the column existed.
     */
    runDate: date({ mode: "string" }),
    /**
     * A backfill run that may run beside the same task's other parallel runs. Everything else
     * keeps a task to one run at a time — a cron tick or a webhook that meets its own task is a
     * skip — and so does a backfill asked to go a day at a time, for a task whose days build on
     * each other or rewrite one document. See `claim` in `server/runner/run.ts`.
     */
    parallel: boolean().notNull().default(false),
    /**
     * A skip is a fact about a pair — this trigger fired while that run was going — so it is
     * recorded against the run it collided with, and a second delivery into the same collision
     * bumps `attempts` rather than writing another row. Without that, a webhook posted every
     * second at a task that takes five minutes writes three hundred rows saying one thing.
     */
    blockedBy: text().references((): AnyPgColumn => runs.id, { onDelete: "set null" }),
    attempts: integer().notNull().default(1),
    output: text().notNull().default(""),
    error: text().notNull().default(""),
    toolCalls: jsonb().$type<{ name: string; ok: boolean }[]>(),
    /**
     * What the MCP servers' `sessionEnd` hooks said, when it was worth saying: a failure. Written
     * after the run has finished, since those hooks run once it has — so a run read the instant it
     * ends may not have them yet. The steps' own hooks are on `run_steps`.
     */
    hooks: jsonb().$type<HookNote[]>(),
    promptTokens: integer().notNull().default(0),
    completionTokens: integer().notNull().default(0),
    totalTokens: integer().notNull().default(0),
    /**
     * The run's events summed into agent-core's `RunMetrics`, written with its outcome. The events
     * themselves are gone a minute after the run ends, and the token columns above say what it
     * cost but not where — which turn was slow, whether the cache held, how many tool calls failed.
     * Those columns stay: they are what the list, the filters and the aggregates read, and a jsonb
     * field is none of the three.
     */
    metrics: jsonb().$type<RunMetrics>(),
  },
  (table) => [
    index("runs_task_idx").on(table.taskId),
    index("runs_started_idx").on(table.startedAt),
  ],
);

/**
 * One step of one run: the path a run actually took through the task's tree.
 *
 * The run row says what came out at the end; this says how it got there — which steps ran, in
 * what order, and at each decision which way it went. That last column is usually the reason
 * someone opens a run at all.
 *
 * The rendered input is deliberately absent: it is the earlier steps' outputs, which are
 * already here, and storing it again would double what a run costs on disk.
 */
export const runSteps = pgTable(
  "run_steps",
  {
    id: id(),
    runId: text()
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    stepId: text().references(() => steps.id, { onDelete: "set null" }),
    position: integer().notNull().default(0),
    depth: integer().notNull().default(0),
    name: text().notNull().default(""),
    // Typed, not an `enum`: the set is closed, but an enum here would be a second GraphQL type
    // for what `steps.kind` already names.
    kind: text().$type<"agent" | "decision">().notNull().default("agent"),
    status: text({ enum: ["running", "ok", "error", "stopped", "skipped"] })
      .notNull()
      .default("running"),
    branch: text().notNull().default(""),
    startedAt: createdAt(),
    finishedAt: timestamp({ mode: "date", withTimezone: true }),
    output: text().notNull().default(""),
    error: text().notNull().default(""),
    toolCalls: jsonb().$type<{ name: string; ok: boolean }[]>(),
    /**
     * What the MCP servers' hooks did around this step: the context each added to its prompt,
     * and every hook that failed. A hook that worked and added nothing is not here — a
     * `remember` that succeeded is not news. The prompt as sent is not stored, so this is the
     * only record of what the model was given beyond the step's own prompt.
     */
    hooks: jsonb().$type<HookNote[]>(),
    /**
     * The MCP resources this step's prompt named with `{{resource:…}}`, and when each was read.
     * Kept for `runs.payload`'s reason: what the model was asked depended on them, and a
     * resource is read fresh on every run, so what it says now is not what it said then. The
     * text itself is not kept — it is the server's, and a step's history is not a mirror of it.
     */
    resources: jsonb().$type<ResourceRead[]>(),
    /**
     * What the step's MCP servers logged at `warning` or worse while its tool calls ran. The run
     * stream shows everything a row's `logLevel` lets through, but its events are gone a minute
     * after the run, and "the tool failed" is read days later — by someone who wants the server's
     * own account of why. Beside `hooks` rather than in it: a hook note is what the host's own
     * calls did around the step, and these are what a server said during the model's.
     */
    serverLogs: jsonb().$type<ServerLogNote[]>(),
    /**
     * What the step's MCP servers stopped mid-call to ask for, each declined because a run has
     * nobody to answer. Kept so the Runs page can say a task needs a default it does not carry —
     * the field names are which. Its own column rather than hook notes, which are the host's own
     * calls, or server logs, which a server chose to say: this is a question it could not go on
     * without, and the operator's to answer by changing the task.
     */
    elicitations: jsonb().$type<ElicitationNote[]>(),
    promptTokens: integer().notNull().default(0),
    completionTokens: integer().notNull().default(0),
    totalTokens: integer().notNull().default(0),
    /**
     * The ai-router run that answered, where the step ran on one of its agents. The agent's own
     * tool calls, its thinking and its compaction happen there, and this server's run events are
     * gone a minute after the run, so the router's `GET /runs/<id>` is where that detail lasts.
     * Empty for a step on a plain model.
     */
    remoteRunId: text().notNull().default(""),
  },
  (table) => [index("run_steps_run_idx").on(table.runId)],
);

export const mcpServers = pgTable("mcp_servers", {
  id: id(),
  slug: text().notNull().unique(),
  label: text().notNull().default(""),
  enabled: boolean().notNull().default(true),
  transport: text({ enum: ["stdio", "http"] })
    .notNull()
    .default("stdio"),
  command: text().notNull().default(""),
  args: jsonb().$type<string[]>(),
  env: jsonb().$type<Record<string, string>>(),
  url: text().notNull().default(""),
  headers: jsonb().$type<Record<string, string>>(),
  /**
   * Tools of this server a run's model is never offered, by the server's own names. For a tool
   * that is the host's rather than the model's — a memory server's `remember`, called by a hook
   * after every step, would only be filed twice if the model called it as well. Hooks may still
   * call them. Read by the pool at call time, so an edit needs no reconnect.
   */
  hiddenTools: jsonb().$type<string[]>(),
  /**
   * Whether this server's tools are believed when they say they only read (`readOnlyHint`) or
   * may be repeated (`idempotentHint`). The spec calls annotations untrusted and the pool
   * believes none unless a row says so: under `toolExecution: auto` a trusted read runs beside
   * the other reads, and an identical repeat of one in the same step is answered once. A server
   * that marks a write read-only would get it run out of order, or its second call swallowed,
   * so this is a judgement about one server an operator has read. Read at call time.
   */
  trustAnnotations: boolean().notNull().default(false),
  /**
   * How much the server logs, sent as `logging/setLevel` when it connects. Null is the server's
   * own default — the pool's spelling, so the row reaches it unchanged — rather than the word
   * `inherit` the profile columns use: there is no row above this one to inherit from, and a
   * level named "inherit" would claim there was. `warning` by default, so a server is heard when
   * it complains and not when it chatters. Only a server that declared `logging` is asked.
   */
  logLevel: text({ enum: LOG_LEVELS }).default("warning"),
  /**
   * Tool calls this server wants made at points in a run — recall before a step, remember after
   * one. See `server/runner/hooks.ts` for which points a run has. Checked by `validateHooks` when
   * the row is written, so a placeholder the event does not offer is refused rather than skipped
   * on every run.
   */
  hooks: jsonb().$type<ToolHook[]>(),
});

/**
 * What a run's tool calls handed back as made: one row per `resource_link` uri per run, the
 * protocol's own "I made this", so the run and the task can link straight to it.
 *
 * A table rather than a jsonb column on `runs` because the task-level list queries across runs,
 * and a jsonb field cannot be filtered, ordered or indexed — the reason the token columns are
 * columns. `taskId` is copied off the run so "everything this task made" is one indexed lookup
 * rather than a join through every run it ever had.
 *
 * One row per uri per run, kept by the unique index the writer's `ON CONFLICT` lands on: a second
 * step linking the same document bumps `count` rather than adding a row. Across runs each run
 * keeps its own, and the task view groups them. `serverSlug` and `tool` are kept as text beside
 * `serverId` so the row still says where it came from once the server row is gone.
 *
 * Written by the runner through Drizzle, never through GraphQL, so the generated writes stay shut
 * by the permissions whitelist. Hook calls never reach `dispatch` and are not here: an artifact is
 * what the task's model chose to make. See `runner/artifacts.ts`.
 */
export const runArtifacts = pgTable(
  "run_artifacts",
  {
    id: id(),
    runId: text()
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    runStepId: text().references(() => runSteps.id, { onDelete: "set null" }),
    taskId: text()
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    serverId: text().references(() => mcpServers.id, { onDelete: "set null" }),
    serverSlug: text().notNull().default(""),
    tool: text().notNull().default(""),
    // The `resource_link`'s own fields, spelled as MCP spells them so nothing is renamed on the
    // way in — and close to A2A's `Artifact`, in case runs are ever exposed that way.
    uri: text().notNull(),
    name: text().notNull().default(""),
    title: text().notNull().default(""),
    mimeType: text().notNull().default(""),
    description: text().notNull().default(""),
    lastModified: timestamp({ mode: "date", withTimezone: true }),
    webUrl: text().notNull().default(""),
    count: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    // Also the run's index: a lookup by `runId` alone reads its leading column.
    uniqueIndex("run_artifacts_run_uri_idx").on(table.runId, table.uri),
    index("run_artifacts_task_updated_idx").on(table.taskId, table.updatedAt),
  ],
);

/** The id of the one settings row. */
export const SETTINGS_ID = "default";

/** One row, `SETTINGS_ID`. A table rather than a file so it comes free over GraphQL. */
export const settings = pgTable("settings", {
  id: text().primaryKey().default(SETTINGS_ID),
  baseUrl: text().notNull().default("http://localhost:11434/v1"),
  /** Empty falls back to $OPENAI_API_KEY. */
  apiKey: text().notNull().default(""),
  model: text().notNull().default(""),
  systemPrompt: text()
    .notNull()
    .default(
      "You are a task runner. Carry out the instruction using the tools available to you, " +
        "then report what you did and what you found. Say plainly when something failed.",
    ),
  maxTokens: integer().notNull().default(4096),
  temperature: real().notNull().default(0.7),
  maxToolIterations: integer().notNull().default(20),
  toolDiscovery: text({ enum: ["eager", "ondemand"] })
    .notNull()
    .default("eager"),
  toolSelectModel: text().notNull().default(""),
  /**
   * Whether the calls a model asks for in one reply run one after another, all at once, or —
   * `auto` — the reads together and the rest in order. The results go back in the order the
   * model asked either way. Two writes to the same file, or a create and the update that assumes
   * it, are only safe in the order they were asked, and this server cannot tell a read from a
   * write on its own: `auto` asks the pool, which believes a tool's `readOnlyHint` only on a row
   * that sets `trustAnnotations`. Every other call is a barrier, so `auto` over servers nobody
   * vouched for is `sequential`, and a read asked for after a write still sees what it did.
   *
   * `auto` is the default for a new install. The column was `sequential` by default before it
   * existed, and the migration only moves the default, so a row written then keeps its value:
   * an operator who left it sequential is not turned parallel by an upgrade.
   */
  toolExecution: text({ enum: ["sequential", "parallel", "auto"] })
    .notNull()
    .default("auto"),
  /**
   * Whether the system prompt carries what each connected MCP server says about how to use it —
   * the `instructions` of its handshake, under agent-core's per-server budget. On by default, as
   * min-agent has always had it: a server's author knows things about its tools a description
   * has no room for. It costs prompt tokens on every step, though the block is the same text on
   * each of them and so stays in the endpoint's cache; off is for a small window.
   */
  serverInstructions: boolean().notNull().default(true),
  /**
   * Which of the model's own replies carry its thinking back to it on the next request —
   * agent-core's `reasoningReplay`, whose default this is. A thinking model reads its earlier
   * reasoning between tool calls, and a transcript sent back as the endpoint first saw it keeps
   * the endpoint's prompt cache valid; stripping it client-side breaks both. `tool-loop` is
   * gpt-oss harmony's rule, for a server that renders whatever it is sent, and `none` saves the
   * context on an endpoint that drops it anyway.
   *
   * `tool_loop` is agent-core's `tool-loop` respelled, because a GraphQL enum value cannot hold a
   * hyphen and the driver names one it cannot spell `Option<n>`. `runner/profile.ts` translates.
   */
  reasoningReplay: text({ enum: ["all", "tool_loop", "none"] })
    .notNull()
    .default("all"),
  /**
   * The model that summarises the oldest stretch of a step's transcript once it fills three
   * quarters of the window, so a long tool loop keeps going instead of failing with
   * `ContextOverflow`. Empty is off, as it is in min-agent: a summary is a second request the
   * operator has to choose to pay for, and there is no falling back to the task's own model.
   */
  compactionModel: text().notNull().default(""),
  /**
   * A run row holds the whole output and error text, so a task on a five-minute cron writes
   * something over a hundred thousand of them a year. This is the ceiling on that. See
   * `scheduler/cleanup.ts`.
   */
  runRetentionDays: integer().notNull().default(0),
  requestTimeoutSeconds: integer().notNull().default(120),
  /** Only a failure before the first chunk is safe to retry — the rule is agent-core's `runTurn`. */
  maxRetries: integer().notNull().default(2),
  /**
   * How many runs may be in flight at once, across every task.
   *
   * A task is already serialised against itself; this is the other pile-up, the one where a
   * dozen unrelated triggers share a midnight and the endpoint gets a dozen concurrent streams
   * with every MCP server's tools attached to each. Four is a number that survives that without
   * getting in the way of a handful of tasks, and it is meant to be changed. Zero lifts the
   * limit entirely, which is what this did before the column existed.
   *
   * A firing that arrives with no slot free waits as a `queued` run and starts when one comes
   * back — unlike one that meets its own task already running, which is `skipped`. See
   * `runner/run.ts`.
   */
  maxConcurrentRuns: integer().notNull().default(4),
  /**
   * How many steps a task may be saved with, its own prompt not counted. Zero is no limit.
   *
   * Checked when a flow is saved and never when one runs, so a task already over a lowered cap
   * keeps running and is refused the next time its flow is saved. See `graphql/steps.ts`.
   */
  maxStepsPerTask: integer().notNull().default(64),
  /**
   * Whether this server announces its `/mcp` endpoint on the local network over mDNS, as an
   * `_mcp._tcp` service. Off by default: there is no authentication here, so an announcement
   * tells every machine on the LAN where to find an open door. The AI Catalog and the Server Card
   * are served either way; this only decides whether anyone is told to look. See
   * `discovery/lan.ts`.
   */
  lanAdvertise: boolean().notNull().default(false),
  /**
   * Whether this server watches the local network for MCP servers that announce themselves, and
   * offers them on the MCP servers page to be added. A found server is only ever a suggestion:
   * anything on the LAN can announce any name, so nothing is added without the operator. Off by
   * default, like the announcement.
   */
  lanDiscovery: boolean().notNull().default(false),
});

/**
 * What endpoints and models were found to refuse, as agent-core's `exportCapabilities` writes it:
 * one row, `SETTINGS_ID`, holding the whole snapshot. agent-core latches those refusals in
 * memory, so without this every restart spends a failed request per endpoint and model learning
 * them again. See `runner/capabilities.ts`.
 *
 * A table of its own rather than a column on `settings`, and kept out of the generated API by
 * `exclude.tables` in `graphql/schema.ts`: it is the runner's cache, not anything a person or an
 * agent configures, and a column there would be a field on the settings type and its update
 * input. The blob names endpoints by digest and holds no key.
 */
export const endpointCapabilities = pgTable("endpoint_capabilities", {
  id: text().primaryKey().default(SETTINGS_ID),
  snapshot: jsonb().$type<unknown>().notNull(),
  savedAt: updatedAt(),
});

export const schema = {
  agents,
  tasks,
  triggers,
  steps,
  runs,
  runSteps,
  runArtifacts,
  mcpServers,
  settings,
  endpointCapabilities,
};

export const relations = defineRelations(schema, (r) => ({
  agents: {
    tasks: r.many.tasks({ from: r.agents.id, to: r.tasks.agentId }),
  },
  tasks: {
    agent: r.one.agents({ from: r.tasks.agentId, to: r.agents.id }),
    triggers: r.many.triggers({ from: r.tasks.id, to: r.triggers.taskId }),
    steps: r.many.steps({ from: r.tasks.id, to: r.steps.taskId }),
    runs: r.many.runs({ from: r.tasks.id, to: r.runs.taskId }),
  },
  triggers: {
    task: r.one.tasks({ from: r.triggers.taskId, to: r.tasks.id, optional: false }),
    runs: r.many.runs({ from: r.triggers.id, to: r.runs.triggerId }),
  },
  // `steps.parentId` is a foreign key but not a relation: see the table's own note.
  steps: {
    task: r.one.tasks({ from: r.steps.taskId, to: r.tasks.id, optional: false }),
  },
  runs: {
    task: r.one.tasks({ from: r.runs.taskId, to: r.tasks.id, optional: false }),
    trigger: r.one.triggers({ from: r.runs.triggerId, to: r.triggers.id }),
    steps: r.many.runSteps({ from: r.runs.id, to: r.runSteps.runId }),
    artifacts: r.many.runArtifacts({ from: r.runs.id, to: r.runArtifacts.runId }),
  },
  runSteps: {
    run: r.one.runs({ from: r.runSteps.runId, to: r.runs.id, optional: false }),
    artifacts: r.many.runArtifacts({ from: r.runSteps.id, to: r.runArtifacts.runStepId }),
  },
  // No relation to `mcpServers`: that table is the operator's, and a relation is a field an agent
  // could walk to it through. `serverId` is a column, which says which server and nothing more.
  runArtifacts: {
    run: r.one.runs({ from: r.runArtifacts.runId, to: r.runs.id, optional: false }),
    step: r.one.runSteps({ from: r.runArtifacts.runStepId, to: r.runSteps.id }),
  },
}));

export type Agent = typeof agents.$inferSelect;
export type Task = typeof tasks.$inferSelect;
export type Step = typeof steps.$inferSelect;
export type Run = typeof runs.$inferSelect;
export type RunStep = typeof runSteps.$inferSelect;
export type RunArtifactRow = typeof runArtifacts.$inferSelect;
export type McpServerRow = typeof mcpServers.$inferSelect;
export type Settings = typeof settings.$inferSelect;
