import type { Column } from "drizzle-orm";
import type { schema } from "../db/schema.ts";

/**
 * What every generated field means, written once.
 *
 * This prose used to be written twice and reach nobody twice over. It was JSDoc on the column
 * in `db/schema.ts`, which is compile-time only — an agent reading a tool schema on `/mcp` never
 * saw a word of it — and it was a `hint` string typed out again in the form that renders the
 * column, which no agent sees either and which had already drifted from the comment it was
 * copied from. Two copies, each invisible to the other's reader.
 *
 * So it lives here instead, and `describeColumn` below puts it on the schema. From there it is
 * read three ways off the one string: in the SDL, in the JSON Schema of every `/mcp` tool that
 * touches the column, and — through `@cubicecho/graphql-codegen-field-descriptions`, which emits
 * the same descriptions as a runtime map — as the note under the field in the web app.
 *
 * Write for all three. The reader is a person filling in the form *and* a model deciding what to
 * put in an argument, which mostly means the same sentence: what the value does, what an empty
 * one falls back to, and what it is not. Keep it short — a column's description is repeated at
 * every position the column generates (the object type, the create and update inputs, the filter,
 * the aggregates), so a paragraph here is a paragraph five times over in a tool listing that
 * `tests/mcp-endpoint.test.ts` holds to a budget. The rationale that explains why a column exists
 * at all is not this; that stays as commentary in `db/schema.ts` where it can run as long as it
 * needs to.
 */

type Tables = typeof schema;

/** Keyed off the tables themselves, so a renamed column is a typecheck error, not stale prose. */
type ColumnDocs = {
  [T in keyof Tables]?: { [C in keyof Tables[T]["_"]["columns"]]?: string };
};

const TABLE_DOCS: Partial<Record<keyof Tables, string>> = {
  agents:
    "A named set of overrides for the settings row — endpoint, model, ceilings, which MCP " +
    "servers to attach — that a task can point at. Empty on every column means the server " +
    "default, so a server with no agents runs exactly as one that never had the table.",
  tasks: "A prompt to run, on a schedule or on a webhook. The unit everything else hangs off.",
  triggers: "What starts a task: a cron expression, or a webhook id.",
  steps:
    "What runs after the task's own prompt. A tree rather than a list, because a `decision` " +
    "step picks which of its arms runs next.",
  runs: "One execution of a task, with what it produced and what it cost.",
  runSteps: "One step of one run: the path a run actually took through the task's tree.",
  runArtifacts:
    "Something a run's tool calls linked to as made — an MCP `resource_link` — one row per " +
    "`uri` per run. Written by the runner; read-only here. A link is what its server said then: " +
    "one since moved or deleted keeps its row, and rows go with their run when retention prunes it.",
  mcpServers: "An MCP server this one dials, and the tools it lends to every run.",
  settings: "The one row of server-wide defaults. Every task falls back to what is here.",
};

export const COLUMN_DOCS: ColumnDocs = {
  agents: {
    name: "What this profile is called, in the picker on a task.",
    description: "What it is for, in a sentence. Shown beside the name; never sent to a model.",
    baseUrl:
      "OpenAI-compatible endpoint for tasks on this profile. Empty uses the server's own. A " +
      "profile with an endpoint of its own never inherits the server's API key.",
    model: "Empty falls back to the server's default model.",
    systemPrompt:
      "Added after the server's system prompt, unless `replaceSystemPrompt` is on. Empty adds " +
      "nothing.",
    replaceSystemPrompt:
      "Use this profile's system prompt in place of the server's rather than after it. Does " +
      "nothing while the prompt is empty.",
    maxTokens: "Ceiling on one reply. `-1` inherits the server default; `0` is not a ceiling.",
    temperature: "Sampling temperature. `-1` inherits the server default.",
    maxToolIterations: "Ceiling on tool round-trips in a run. `-1` inherits the server default.",
    toolDiscovery: "`inherit` uses the server default; otherwise `eager` or `ondemand`.",
    toolSelectModel: "Empty inherits the server default. Unused unless discovery is on demand.",
    toolExecution:
      "`inherit` uses the server default; otherwise `sequential`, `parallel` or `auto`.",
    reasoningReplay: "`inherit` uses the server default; otherwise `all`, `tool_loop` or `none`.",
    serverInstructions: "`inherit` uses the server default; otherwise `on` or `off`.",
    compactionModel: "Empty inherits the server default, which is off unless one is set there.",
    requestTimeoutSeconds:
      "Seconds of silence before a request is given up on. `-1` inherits the server default; " +
      "`0` waits forever.",
    maxRetries: "Retries of a request that failed before answering. `-1` inherits; `0` is none.",
    mcpServerIds:
      "Which MCP servers a run on this profile may reach, as a JSON array of their ids. Empty " +
      "or absent is every enabled server, except on an ai-router agent, where it is none. " +
      "Tools outside the list cannot be called, not just not offered.",
  },

  tasks: {
    name: "What this task is called, in the task list and the run history.",
    agentId:
      "The agent profile this task runs on. Null runs it on the server's own settings, which " +
      "is the default and what every task did before profiles existed.",
    prompt:
      "What the agent is asked to do, each time this task fires. " +
      "`{{resource:<server slug>:<uri>}}` is that MCP resource, read fresh on every run, and " +
      "`{{run.date}}` the day the run stands for.",
    model: "Empty falls back to the default model in settings.",
    systemPrompt:
      "Added after the system prompt in settings (or the profile's), unless " +
      "`replaceSystemPrompt` is on. Empty adds nothing.",
    replaceSystemPrompt:
      "Use this task's system prompt in place of the settings' and the profile's rather than " +
      "after them. Does nothing while the prompt is empty.",
    enabled: "A disabled task is never started by a trigger, and can still be run by hand.",
  },

  triggers: {
    taskId: "The task this starts.",
    kind: "`cron` fires on a schedule. `event` fires when `POST /webhooks/<event>` arrives.",
    cron: 'Cron expression, for `kind: "cron"`.',
    timezone: "IANA zone the expression is read in. Empty means the server's own zone.",
    event:
      'The webhook id, for `kind: "event"`: `POST /webhooks/<this>` runs the task. It is the ' +
      "whole of the address — there is no secret — so pick something unguessable.",
    enabled: "A disabled trigger stays on the task and never fires.",
  },

  steps: {
    taskId: "The task whose flow this step belongs to.",
    parentId: "The decision this step hangs off. Null means the task's own top-level sequence.",
    branch: "Which arm of the parent decision this sits in. Empty at the top level.",
    position: "Where in its sequence this step runs, from 0.",
    kind: "`agent` does the work. `decision` does the work *and* picks the arm to run next.",
    name: "What this step is called, in the run history and in `{{steps.<name>}}`.",
    prompt:
      "What this step asks for. `{{steps.<name>}}` interpolates an earlier step's output, " +
      "`{{resource:<server slug>:<uri>}}` an MCP resource as it reads when the step starts.",
    cases: "Decision only: the arms it may choose between. `default` is always available.",
    model: "Empty falls back to the task's model, then to settings.",
    systemPrompt:
      "Added after the task's system prompt and the ones under it, unless " +
      "`replaceSystemPrompt` is on. Empty adds nothing.",
    replaceSystemPrompt:
      "Use this step's system prompt in place of the task's, the profile's and the settings' " +
      "rather than after them. Does nothing while the prompt is empty.",
    context: "How much of the run so far this step is shown before its own prompt.",
    enabled: "A disabled step is passed over, and leaves a `skipped` row in the run.",
  },

  runs: {
    taskId: "The task that was run.",
    triggerId: "The trigger that started it. Null for a run started by hand.",
    status:
      "`stopped` is a run called off by hand — not a failure, and not a result. `skipped` is a " +
      "trigger that fired at a task already running: nothing executed, and the reason is in " +
      "`error`. `queued` is a firing waiting for a free slot — it has not run yet and will, in " +
      "this same row.",
    payload:
      "The body the run was started with: a webhook's parsed JSON, or the `payload` given to " +
      "`runTask`. Null for a cron tick and for a run started with none. " +
      "It is what `{{event}}` interpolated into the prompt.",
    runDate:
      "The day this run stands for, which `{{run.date}}` rendered: the day a cron firing was due " +
      "on in its trigger's timezone, the day asked for when started by hand, otherwise the day " +
      "it started. Null on runs from before it was kept.",
    parallel:
      "Queued by a `backfillTask` that let its days run side by side: it may run beside the " +
      "same task's other parallel runs, up to the server's run limit. False for every other " +
      "run, which keeps its task to one run at a time.",
    blockedBy: "`skipped` only: the run that was in the way.",
    attempts:
      "How many firings this row accounts for. One for a run; more for a skip that the same " +
      "trigger walked into repeatedly while the same run held the task, or for a queued run " +
      "that stands for several firings and will run once, with the newest payload.",
    output: "The agent's final reply.",
    error: "Why it failed, or — on a `skipped` run — why it never started.",
    toolCalls: "Every tool the run called, in order, as JSON.",
    hooks:
      "MCP `sessionEnd` hooks that failed, as JSON. Written just after the run finishes. The " +
      "steps' own hooks are on the run's steps.",
    metrics:
      "What the run did, summed from its events: turns, requests, tool calls and errors, cache " +
      "hits, timings and how full the window got, as agent-core's `RunMetrics` JSON. Null until " +
      "the run has finished, and for one that never started.",
  },

  runSteps: {
    runId: "The run this step belongs to.",
    stepId: "Null once the step it came from has been edited away; the run's account stands.",
    position: "Execution order within the run, from 0.",
    depth: "How deep in the tree this ran, so the history can be indented the way the task is.",
    name: "The step's name when it ran; the step itself may since have been renamed or deleted.",
    status: "`skipped` is a disabled step, which is neither a success nor a failure.",
    branch: "Decision only: the arm it took.",
    output: "What this step produced, and what later steps interpolate.",
    error: "Why this step failed.",
    toolCalls: "Every tool this step called, in order, as JSON.",
    hooks:
      "What MCP hooks did around this step, as JSON: the context each added to the prompt, and " +
      "each that failed. A hook that worked and added nothing is not listed.",
    resources:
      "The MCP resources the step's prompt named with `{{resource:<slug>:<uri>}}`, as JSON: " +
      "each with when it was read, how many characters went in, whether the cap cut it, and " +
      "why a read failed. The text is not kept.",
    serverLogs:
      "What MCP servers logged at `warning` or worse during this step's tool calls, as JSON " +
      "`{ tool, level, text }`. Capped per step; the last entry counts what the cap dropped.",
    elicitations:
      "What MCP servers asked for mid-call during this step, as JSON `{ tool, server, message, " +
      "fields }`. Each was declined, since a run has nobody to answer: `fields` names the " +
      "values the task would have to supply.",
    remoteRunId:
      "The ai-router run that answered, where the step ran on one of its agents: the id its " +
      "`/runs/<id>` reads. Empty for a step on a plain model.",
  },

  runArtifacts: {
    runId: "The run that produced it.",
    runStepId: "The run step whose tool call first linked to it. Null once that step is deleted.",
    taskId: "The run's task, copied so everything a task made is one lookup.",
    serverId: "The MCP server that answered the call, which can read it back. Null once removed.",
    serverSlug: "That server's slug, kept after the server is gone.",
    tool: "The tool that linked to it, by the server's own name.",
    uri: "What the server calls it: read it back with `resources/read` on that server.",
    name: "The link's `name`.",
    title: "The link's `title`, for display. The latest one this run was given.",
    mimeType: "The link's `mimeType`, where the server gave one.",
    description: "The link's `description`, where the server gave one.",
    lastModified: "The link's `annotations.lastModified`, where the server gave one.",
    webUrl:
      'Where a person views it, from `_meta["com.cubicecho/webUrl"]`. Empty where the ' +
      "server gave none.",
    count: "How many of this run's tool calls linked to this `uri`.",
    createdAt: "When this run first linked to it.",
    updatedAt: "When this run last linked to it.",
  },

  mcpServers: {
    slug: "Namespace for this server's tools: the agent sees `<slug>__<tool name>`.",
    label: "Shown in the UI instead of the slug. Empty falls back to the slug.",
    enabled: "A disabled server is not dialled, and lends no tools to a run.",
    transport: "`stdio` spawns a local command. `http` dials a URL.",
    command: "The command to spawn, for `stdio`.",
    args: "Arguments for the command, as a JSON array of strings.",
    env:
      "Environment for the spawned command, as a JSON object. Merged over this server's own " +
      "environment, so the child still inherits `PATH`. Credentials live here.",
    url: "The endpoint to dial, for `http`.",
    headers: "Headers sent with every request, as a JSON object. Credentials live here.",
    hiddenTools:
      "Tools of this server a run's model is never offered, as a JSON array of the server's own " +
      "tool names. Its hooks can still call them — a memory server's `remember`, say.",
    trustAnnotations:
      "Believe this server's tools when they say they only read or are safe to repeat. Under " +
      "`auto` its reads then run together, and a repeat in one step is answered once. Off, " +
      "every call is treated as a write. Turn it on only for a server you have read.",
    logLevel:
      "The least serious message this server sends, shown under its tool call on the run's " +
      "live stream: `warning` sends warnings and worse. Null leaves the server's own default. " +
      "`warning` and worse are also kept on the step. Only a server that offers logging is told.",
    hooks:
      "Tool calls made at points in a run, as a JSON array of `{ id, on, tool, args, inject }`. " +
      "`on` is `sessionStart`, `beforeExchange` (before each step), `afterExchange`, `sessionEnd` or " +
      "`sessionDelete`. `args` may use `{{prompt}}`, `{{reply}}`, `{{session.id}}` (the run), " +
      "`{{vars.task.id}}` and the like. `inject` puts the result in front of the step's prompt.",
  },

  settings: {
    baseUrl:
      "Any OpenAI-compatible endpoint: Ollama `:11434/v1`, LM Studio `:1234/v1`, OpenAI, " +
      "OpenRouter, vLLM.",
    model: "The model a task uses unless it names one of its own.",
    systemPrompt:
      "What every run is told before its prompt. A profile, a task and a step add to it unless " +
      "one is set to replace it.",
    maxTokens: "Ceiling on one reply.",
    temperature: "Sampling temperature passed to the model.",
    maxToolIterations:
      "Ceiling on tool round-trips in one run, so a stuck task cannot loop forever.",
    toolDiscovery:
      "`eager` sends every MCP tool definition on every request. `ondemand` sends a name-only " +
      "catalogue and lets the model load the schemas it needs — far cheaper with many tools, at " +
      "the cost of a round trip on the runs that use them.",
    toolSelectModel:
      "Small model that guesses a run's tools before it starts, so on-demand loading usually " +
      "costs no round trip. Empty uses the task's model. Unused unless discovery is on demand.",
    toolExecution:
      "`parallel` runs the calls a model asks for in one reply together, so a step waits for " +
      "the slowest rather than the sum; two writes run together finish in no set order. `auto` " +
      "runs only the reads together — tools of a server whose annotations are trusted — and " +
      "every other call alone, in order. Results return in the order asked either way.",
    reasoningReplay:
      "Which of the model's replies carry its thinking back to it. Thinking models (gpt-oss, " +
      "DeepSeek, Qwen3, GLM) need their reasoning between tool calls, and sending it back keeps " +
      "the endpoint's prompt cache valid. `all` is every reply; `tool_loop` only replies that " +
      "call tools; `none` saves context on an endpoint that does not use it.",
    serverInstructions:
      "Put what each MCP server says about using it in the system prompt, up to 1000 tokens a " +
      "server. It is the same text on every step, so it stays in the endpoint's prompt cache.",
    compactionModel:
      "Model that summarises the oldest messages once a step fills 75% of the context window, " +
      "so a long tool loop can keep going. Empty is off, and a run that outgrows its window fails.",
    runRetentionDays:
      "How long a finished run is kept, in days. Older runs are deleted hourly. Zero keeps every " +
      "run forever.",
    requestTimeoutSeconds:
      "Seconds of *silence* from the endpoint before a request is given up on. The clock resets " +
      "on every chunk, so a long answer is never cut off. Zero waits forever.",
    maxRetries:
      "How many times a request that failed *before producing anything* is tried again. Only " +
      "that case is safe to retry. Zero turns retries off.",
    maxConcurrentRuns:
      "How many runs may be in flight at once, across every task. A trigger that fires with no " +
      "slot free leaves a `queued` run, which starts when one comes back; a person or an agent " +
      "asking for a run is refused on the spot instead. Zero lifts the limit.",
    maxStepsPerTask:
      "How many steps a task may have, not counting its own prompt. Checked when its steps are " +
      "saved, so lowering it does not stop a task that already has more from running. Zero " +
      "lifts the limit.",
    lanAdvertise:
      "Announce this server's MCP endpoint on the local network over mDNS, so other tools can " +
      "find it. There is no authentication here: anyone who finds it can use it.",
    lanDiscovery:
      "Watch the local network for MCP servers that announce themselves, and list them on the " +
      "MCP servers page to add. Nothing is added on its own.",
  },
};

// The hooks take the Drizzle schema keys as plain strings, so the lookup is widened once here
// rather than at each call. The map above is what is typed; this is only how it is read.
const columns: Record<string, Record<string, string | undefined> | undefined> = COLUMN_DOCS;
const tables: Record<string, string | undefined> = TABLE_DOCS;

/** Passed to `buildSchema`. Reaches the column everywhere it becomes a field. */
export const describeColumn = (_column: Column, info: { tableName: string; columnName: string }) =>
  columns[info.tableName]?.[info.columnName];

/** Passed to `buildSchema`. Describes the table's object type. */
export const describeTable = (tableName: string) => tables[tableName];
