/**
 * The GraphQL types with no table behind them.
 *
 * The CRUD half of the API is generated from the Drizzle schema, so a type there follows its
 * table by construction. These follow nothing: a live MCP connection, the scheduler's next
 * firing, a run event held in memory for a minute, a flow as the tree the editor holds rather
 * than the rows it is stored as. They are declared apart from `schema.ts` because changing a
 * shape and wiring up the field that returns it are different edits, and one file doing both
 * meant neither was easy to find.
 *
 * Every `description` here is read twice — once as SDL, and once by an agent on `/mcp` deciding
 * whether this is the field it wants.
 */

import { type RunEvent, RunEventKind } from "@cubicecho/agent-core";
import { GraphQLDateTime } from "@vantreeseba/drizzle-graphql";
import {
  GraphQLBoolean,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
} from "graphql";
import { GraphQLJSON } from "graphql-scalars";

const McpToolType = new GraphQLObjectType({
  name: "McpTool",
  fields: {
    name: { type: new GraphQLNonNull(GraphQLString) },
    description: { type: new GraphQLNonNull(GraphQLString) },
    hidden: {
      type: new GraphQLNonNull(GraphQLBoolean),
      description:
        "In the row's `hiddenTools`: never offered to a run's model, still callable by its hooks. " +
        "Always false on a probe, which tests a connection before there is a row to hide from.",
      // A probe's tools come back without the flag, and a non-null field left undefined is an
      // error for the whole probe rather than a false.
      resolve: (tool: { hidden?: boolean }) => tool.hidden === true,
    },
  },
});

export const McpServerStatusType = new GraphQLObjectType({
  name: "McpServerStatus",
  description: "Live connection state for a configured MCP server, and the tools it offers.",
  fields: {
    id: { type: new GraphQLNonNull(GraphQLString) },
    slug: { type: new GraphQLNonNull(GraphQLString) },
    label: { type: new GraphQLNonNull(GraphQLString) },
    status: { type: new GraphQLNonNull(GraphQLString) },
    error: { type: new GraphQLNonNull(GraphQLString) },
    tools: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(McpToolType))) },
    pid: {
      type: GraphQLInt,
      description:
        "The stdio child's process id. Null over http, and while the server is not connected. " +
        "What to look for in `ps`, or to `kill` when a child has wedged past what a reconnect " +
        "fixes — the pool owns the transport, so nothing else can say which process this is.",
    },
    startedAt: {
      type: GraphQLString,
      description:
        "When this connection became ready, ISO 8601. Null while the server is not connected. " +
        "How a server that is quietly crash-looping is spotted: `status` reads `ready` either " +
        "side of a restart, and only the start time says the restart happened.",
    },
  },
});

const McpPromptArgumentType = new GraphQLObjectType({
  name: "McpPromptArgument",
  description: "One blank in a prompt template, as the server that wrote it declared.",
  fields: {
    name: { type: new GraphQLNonNull(GraphQLString) },
    description: { type: new GraphQLNonNull(GraphQLString) },
    required: { type: new GraphQLNonNull(GraphQLBoolean) },
  },
});

export const McpPromptType = new GraphQLObjectType({
  name: "McpPrompt",
  description:
    "A prompt a connected MCP server offers — the server author's own phrasing of a job that " +
    "server is good at. `server` and `name` together identify it: a name is unique only " +
    "within the server that offers it.",
  fields: {
    server: {
      type: new GraphQLNonNull(GraphQLString),
      description: "The MCP server row's id, which is what `mcpPrompt` is addressed with.",
    },
    serverLabel: { type: new GraphQLNonNull(GraphQLString) },
    name: { type: new GraphQLNonNull(GraphQLString) },
    title: {
      type: new GraphQLNonNull(GraphQLString),
      description: "What the server calls it for a person. Empty where it gave none; show `name`.",
    },
    description: { type: new GraphQLNonNull(GraphQLString) },
    arguments: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(McpPromptArgumentType))),
    },
  },
});

export const McpResourceEntryType = new GraphQLObjectType({
  name: "McpResourceEntry",
  description:
    "A resource, or a resource template, a connected MCP server offers — something a prompt " +
    "can name as `{{resource:<serverSlug>:<uri>}}` to have it read on every run.",
  fields: {
    server: {
      type: new GraphQLNonNull(GraphQLString),
      description: "The MCP server row's id, which `mcpResourceCompletion` is addressed with.",
    },
    serverSlug: {
      type: new GraphQLNonNull(GraphQLString),
      description: "The server's slug, which is what a placeholder names.",
    },
    serverLabel: { type: new GraphQLNonNull(GraphQLString) },
    template: {
      type: new GraphQLNonNull(GraphQLBoolean),
      description:
        "Whether `uri` is an RFC 6570 template whose variables are filled in before it is " +
        "named — a document by its path, say.",
    },
    uri: { type: new GraphQLNonNull(GraphQLString) },
    name: { type: new GraphQLNonNull(GraphQLString) },
    title: {
      type: new GraphQLNonNull(GraphQLString),
      description: "What the server calls it for a person. Empty where it gave none; show `name`.",
    },
    description: { type: new GraphQLNonNull(GraphQLString) },
    mimeType: { type: new GraphQLNonNull(GraphQLString) },
  },
});

export const McpResourceType = new GraphQLObjectType({
  name: "McpResource",
  description:
    "One resource read back from the MCP server that serves it, as text and as it is now — not " +
    "as it was when a run linked to it.",
  fields: {
    uri: { type: new GraphQLNonNull(GraphQLString) },
    mimeType: {
      type: new GraphQLNonNull(GraphQLString),
      description:
        "The contents' type where every part the server answered with agreed on one. Empty " +
        "where it gave none, or where the parts disagreed.",
    },
    text: {
      type: new GraphQLNonNull(GraphQLString),
      description:
        "Text parts verbatim, joined by newlines. A binary part is named with its type and " +
        "size in brackets, never sent.",
    },
    truncated: {
      type: new GraphQLNonNull(GraphQLBoolean),
      description: "Whether `text` was cut to the preview's limit.",
    },
  },
});

export const McpConnectionInput = new GraphQLInputObjectType({
  name: "McpConnectionInput",
  description: "How to reach an MCP server — the connection half of a row, without its identity.",
  fields: {
    transport: { type: new GraphQLNonNull(GraphQLString) },
    command: { type: GraphQLString },
    args: { type: new GraphQLList(new GraphQLNonNull(GraphQLString)) },
    env: { type: GraphQLJSON },
    url: { type: GraphQLString },
    headers: { type: GraphQLJSON },
  },
});

export const McpProbeType = new GraphQLObjectType({
  name: "McpProbe",
  description: "The result of dialling an MCP server once, without saving or pooling it.",
  fields: {
    ok: { type: new GraphQLNonNull(GraphQLBoolean) },
    error: { type: new GraphQLNonNull(GraphQLString) },
    tools: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(McpToolType))) },
  },
});

export const LanMcpServerType = new GraphQLObjectType({
  name: "LanMcpServer",
  description:
    "An MCP server another host announced on the local network, offered to be added as an " +
    "`http` server. Only a suggestion: what a host announces is unchecked, so read the URL " +
    "before adding it.",
  fields: {
    key: {
      type: new GraphQLNonNull(GraphQLString),
      description: "Unique on the network: the announcing host's name, a `/`, the card's name.",
    },
    cardName: {
      type: new GraphQLNonNull(GraphQLString),
      description: "The name on its Server Card, e.g. `io.github.cubicecho.mcp-skills.nas/skills`.",
    },
    title: {
      type: new GraphQLNonNull(GraphQLString),
      description: "What its card calls it for a person. Empty where it gave none.",
    },
    description: { type: new GraphQLNonNull(GraphQLString) },
    version: { type: new GraphQLNonNull(GraphQLString) },
    host: {
      type: new GraphQLNonNull(GraphQLString),
      description: "The name the host announced itself under, e.g. `MCP Skills on nas`.",
    },
    url: {
      type: new GraphQLNonNull(GraphQLString),
      description: "The streamable-HTTP endpoint, for the row's `url`.",
    },
    requiredHeaders: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
      description:
        "Headers the server says a client must send, by name only — usually `Authorization`. " +
        "The values are for the operator to supply in the row's `headers`.",
    },
    suggestedSlug: {
      type: new GraphQLNonNull(GraphQLString),
      description: "A slug no configured server uses yet, from the card's name.",
    },
    addedAs: {
      type: GraphQLString,
      description:
        "The slug of the configured `http` server that already points at `url`. Null when none does.",
    },
  },
});

export const ScheduleEntryType = new GraphQLObjectType({
  name: "ScheduleEntry",
  description: "A cron trigger that is currently armed, and when it next fires.",
  fields: {
    triggerId: { type: new GraphQLNonNull(GraphQLString) },
    taskId: { type: new GraphQLNonNull(GraphQLString) },
    cron: { type: new GraphQLNonNull(GraphQLString) },
    nextRun: { type: GraphQLString },
  },
});

/**
 * A flow, as the editor holds it: steps nested inside the branches of the decisions above them.
 *
 * Recursive input objects are legal GraphQL, and this shape is the tree itself rather than the
 * flattened rows — so a client never has to compute a `parentId`, a `branch` or a `position`,
 * and cannot get one wrong.
 */
const StepBranchInputType: GraphQLInputObjectType = new GraphQLInputObjectType({
  name: "StepBranchInput",
  description: "One arm of a decision: the case it answers to, and what runs if it does.",
  fields: () => ({
    case: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'One of the decision\'s own cases, or "default" for the fall-through arm.',
    },
    steps: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(StepInputType))) },
  }),
});

export const StepInputType: GraphQLInputObjectType = new GraphQLInputObjectType({
  name: "StepInput",
  description: "A step of a task's flow, with whatever hangs off it.",
  fields: () => ({
    id: {
      type: GraphQLString,
      description:
        "Send back the id of an existing step to edit it in place, so the run history that " +
        "points at it stays pointed at it. Omit for a new step.",
    },
    kind: { type: GraphQLString, description: "agent (default) | decision." },
    name: {
      type: GraphQLString,
      description: "What this step is called, in the run history and in `{{steps.<name>}}`.",
    },
    prompt: {
      type: new GraphQLNonNull(GraphQLString),
      description:
        "What this step is asked to do. Required on a `decision` too, and for the same reason: " +
        "a decision is a full agent run — reading the mail, checking the build — that has to " +
        "end on one of its `cases`. The prompt is the work it does to decide, and `cases` is " +
        "only the shape of the answer, so a decision with no prompt has nothing to go on.",
    },
    cases: {
      type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
      description: "Decision only, and required for one: the arms it may choose between.",
    },
    model: { type: GraphQLString, description: "Empty falls back to the task's, then Settings'." },
    systemPrompt: { type: GraphQLString },
    replaceSystemPrompt: {
      type: GraphQLBoolean,
      description:
        "Use this step's system prompt in place of the task's and the ones under it, rather than " +
        "after them. Off (default) adds.",
    },
    context: {
      type: GraphQLString,
      description:
        "How much of the run so far this step is shown before its own prompt: all (default) | " +
        "previous | none. Ignored where the prompt places `{{previous}}` or `{{steps.<name>}}` " +
        "itself.",
    },
    enabled: { type: GraphQLBoolean },
    branches: {
      type: new GraphQLList(new GraphQLNonNull(StepBranchInputType)),
      description: "Decision only: what runs under each case.",
    },
  }),
});

/** agent-core's names for a step's boundaries, as this server's API has always spelled them. */
const STEP_KINDS: Partial<Record<string, string>> = {
  [RunEventKind.Exchange]: "step",
  [RunEventKind.ExchangeEnd]: "step-end",
};

export const RunEventType = new GraphQLObjectType({
  name: "RunEvent",
  description:
    "Something a run did while it was running — a token, a tool call, a step boundary. Held in " +
    "memory for the length of the run and a minute after; the run row is the lasting record.",
  fields: {
    runId: { type: new GraphQLNonNull(GraphQLString) },
    seq: {
      type: new GraphQLNonNull(GraphQLInt),
      description: "Per-run counter from 1, so a client can order and de-duplicate.",
    },
    at: { type: new GraphQLNonNull(GraphQLDateTime) },
    kind: {
      type: new GraphQLNonNull(GraphQLString),
      description:
        "step | step-end | decision | turn | thinking | output | tool-call | tool-result | " +
        "artifact | server-log | notice | usage | done. An `artifact` is a tool call linking to something " +
        "new: `text` is its title or uri, `name` the tool. A `server-log` is what a tool's MCP " +
        "server logged while the call ran: `text` is the message, `level` how serious.",
      // agent-core calls a step an exchange. This server's flow has steps, and so does its API.
      resolve: (event: RunEvent) => STEP_KINDS[event.kind] ?? event.kind,
    },
    text: { type: new GraphQLNonNull(GraphQLString) },
    name: {
      type: new GraphQLNonNull(GraphQLString),
      description: "Tool name, where there is one.",
    },
    step: {
      type: new GraphQLNonNull(GraphQLString),
      description:
        "The flow step this happened inside, so a watcher can group a run the way the task is " +
        "written. Empty for what belongs to the run rather than to any one step.",
      resolve: (event: RunEvent) => event.exchange ?? "",
    },
    ok: { type: GraphQLBoolean },
    id: {
      type: GraphQLString,
      description:
        "The tool call's id on the tool kinds and `server-log`, which pairs a result or a log " +
        "with its call when one tool is called twice in a step.",
    },
    level: {
      type: GraphQLString,
      description: "On `server-log` only: the server's level, `debug` up to `emergency`.",
    },
  },
});
