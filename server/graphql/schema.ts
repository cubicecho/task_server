import { errorMessage, fold, history, type RunEvent, watch } from "@cubicecho/agent-core";
import { McpPoolError } from "@cubicecho/agent-mcp-pool";
import { buildSchema, extractFilters, GraphQLDateTime } from "@vantreeseba/drizzle-graphql";
import { applyPermissions } from "@vantreeseba/graphql-casl";
import { eq, inArray } from "drizzle-orm";
import {
  GraphQLBoolean,
  type GraphQLError,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  type GraphQLOutputType,
  GraphQLSchema,
  GraphQLString,
} from "graphql";
import { GraphQLJSON } from "graphql-scalars";
import { isRunDate } from "../../shared/run-date.ts";
import { db } from "../db/client.ts";
import {
  agents,
  mcpServers,
  runs,
  SETTINGS_ID,
  settings,
  steps,
  tasks,
  triggers,
} from "../db/schema.ts";
import * as lan from "../discovery/lan.ts";
import { BackfillRefusedError, backfillTask, MAX_BACKFILL_DAYS } from "../runner/backfill.ts";
import { hookProblems, runsDeleted } from "../runner/hooks.ts";
import { listAgentModels, listModels, loadSettings } from "../runner/llm.ts";
import { mcp, probe } from "../runner/mcp.ts";
import * as mcpPrompts from "../runner/mcp-prompts.ts";
import * as mcpResources from "../runner/mcp-resources.ts";
import { findMissedRuns, runMissedRuns } from "../runner/missed-runs.ts";
import { resolveConfig } from "../runner/profile.ts";
import { drainSoon, runningRunIds, runningTaskIds, runTask, stopTask } from "../runner/run.ts";
import { flush, isValidCron, state as scheduleState, syncSoon } from "../scheduler/cron.ts";
import {
  exportAgent,
  exportSecrets,
  type ImportOptions,
  importAgent,
  previewImport,
} from "./agent-spec.ts";
import { describeColumn, describeTable } from "./docs.ts";
import { refusal } from "./errors.ts";
import { NEW_MCP_SERVER, shapeProblems } from "./mcp-server.ts";
import { permissions } from "./permissions.ts";
import { flattenSteps, foreignIds, type StepInput, writeTaskSteps } from "./steps.ts";
import {
  AgentSpecPreviewType,
  AgentSpecSecretType,
  LanMcpServerType,
  McpConnectionInput,
  McpProbeType,
  McpPromptType,
  McpResourceEntryType,
  McpResourceType,
  McpServerStatusType,
  RunEventType,
  ScheduleEntryType,
  StepInputType,
} from "./types.ts";

/** How much of a run's log `runEvents` hands back when the caller names no limit. */
const DEFAULT_EVENT_LIMIT = 200;

/** The pool's refusals that are about the server row rather than what was asked of it. */
const GONE: Partial<Record<McpPoolError["code"], string>> = {
  "unknown-server": "is not configured here any more",
  disabled: "is disabled",
};

/** What the pool's refusals to read a resource mean to the person who pressed Preview. */
const UNREADABLE = {
  ...GONE,
  unsupported: "does not serve resources, so nothing it made can be previewed",
};

/** And to expand a prompt, for the person who picked one. */
const UNEXPANDABLE = { ...GONE, unsupported: "does not offer prompts" };

/** Runs `work`, answering a {@link BackfillRefusedError} as a refusal with its code. */
async function orBackfillRefusal<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BackfillRefusedError) {
      throw refusal(error.code, error.message);
    }
    throw error;
  }
}

/**
 * A refusal the pool can name, as a sentence a dialog can show; anything else as it was thrown.
 * A plain `Error` reaches the client as "Internal server error", which says nothing about a
 * server that simply never offered resources. What the server itself answers — a uri it no
 * longer has, a prompt argument missing — passes through in its own words.
 */
function poolRefusal(
  error: unknown,
  serverId: string,
  reasons: Partial<Record<McpPoolError["code"], string>>,
): unknown {
  const reason = error instanceof McpPoolError ? reasons[error.code] : undefined;
  if (!reason) {
    return error;
  }
  const slug = mcp.state().find((server) => server.id === serverId)?.slug;
  return refusal("UNSUPPORTED", `The MCP server ${slug ?? serverId} ${reason}.`);
}

/**
 * A prompt's arguments as a `JSON` argument brings them, cut to what the protocol takes: every
 * argument is a string, and anything else in the object is not one the template declared.
 */
function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** `McpConnectionInput` as it arrives: both arms' fields, all of them optional but the transport. */
type McpConnectionArgs = {
  transport: string;
  command?: string | null;
  args?: string[] | null;
  env?: Record<string, string> | null;
  url?: string | null;
  headers?: Record<string, string> | null;
};

/** The tables the runner writes and a client only reads. */
const HISTORY = new Set(["runs", "runSteps", "runArtifacts"]);

/**
 * The CRUD half of the API is generated from the Drizzle schema — tasks, triggers, runs, MCP
 * servers and settings all get their queries, filters and mutations for free, and stay in step
 * with the tables by construction. Only the handful of operations that are *not* row edits are
 * written by hand below.
 */
const { entities } = buildSchema(db, {
  // `tasks` → type `Task`, queries `tasks` (list) and `task` (single).
  typeNameMapper: "singularize",
  // Built-in detection leaves a timestamp column as `JSON`. It is a date to everyone who
  // reads it, and `DateTime` transports ISO-8601.
  mapColumnType: (column) => (column.columnType === "PgTimestamp" ? GraphQLDateTime : undefined),
  // What each column means, from `docs.ts` — the one copy of that prose. It lands on the SDL,
  // and from there on the `/mcp` tool schemas and, through codegen, the notes under the fields
  // in the web app.
  describeColumn,
  describeTable,
  // The run history — the run, the steps it took and what it made — is written by the runner,
  // never by a client: a hand-made row would claim something happened that did not. An artifact
  // is not deleted on its own either; it goes with its run.
  features: {
    insert: (table) => !HISTORY.has(table) && table !== "settings",
    update: (table) => !HISTORY.has(table),
    delete: (table) => table !== "settings" && table !== "runArtifacts",
    // `nestedWrites` (triggers created inline under createTask) is off. Nothing in the driver
    // stops it any more; it is simply not earned yet — the UI writes the task and then its
    // triggers, and a flow is written by `setTaskSteps` rather than row at a time regardless.
  },
  exclude: {
    // The runner's cache of what endpoints refused, not anything a caller configures or reads:
    // no type, no query, no tool on `/mcp`. See `runner/capabilities.ts`.
    tables: ["endpointCapabilities"],
    // A key never needs to travel back to the browser; the UI only ever writes one. Both are
    // written by a mutation of their own — `setApiKey` and `setAgentApiKey` — because excluding
    // the column takes it out of the update input as well as out of the row.
    columns: { settings: ["apiKey"], agents: ["apiKey"] },
  },
  // Any write can change when things fire — a new trigger, a disabled task, an edited
  // expression — so the scheduler is rebuilt after each one rather than at named call sites
  // that would drift from the mutations that need them.
  onWrite: {
    tasks: {
      before: async ({ operation, args, tx }) => {
        if (operation === "delete") {
          refuseWhileRunning(
            args,
            runningTaskIds(),
            "A running task cannot be deleted. Stop the run first.",
          );
          // The task's runs go with it by cascade, so the hooks' `sessionDelete` has to be told
          // their ids now: by `after` there is nothing left to read them from.
          doomedRuns.set(args, await runsOfTasks(tx, args));
        }
      },
      after: ({ operation, args }) => {
        if (operation === "delete") {
          runsDeleted(doomedRuns.get(args) ?? []);
          doomedRuns.delete(args);
        }
        syncSoon();
      },
    },
    // `runs` are read-only apart from deletes, so this hook only ever guards one.
    runs: {
      before: ({ args }) =>
        refuseWhileRunning(
          args,
          runningRunIds(),
          "This run is still going. Stop it first, then delete it.",
        ),
      // Once the delete has returned its rows, so a memory server is only ever told to forget a
      // run that is really gone. A rolled-back transaction after this is the one gap, and a
      // forgotten memory of a run that still exists costs less than a remembered one that doesn't.
      after: ({ operation, rows }) => {
        if (operation === "delete") {
          runsDeleted((rows as { id: string }[]).map((row) => row.id));
        }
      },
    },
    triggers: {
      // A trigger nothing can fire — a bad expression, or a webhook with no address — is
      // caught here rather than becoming a row that looks armed and silently never runs.
      before: ({ args, tx }) => vetTrigger(tx, args),
      after: () => syncSoon(),
    },
    // Debounced past the commit, like the schedule above: this hook runs inside the mutation's
    // transaction, so reconnecting from here read the table as it was before the write.
    mcpServers: {
      before: ({ args, tx }) => vetMcpServer(tx, args),
      after: () => mcp.syncSoon(),
    },
    // Raising `maxConcurrentRuns` is the one edit that can start work on its own — whatever is
    // queued for a slot can have one now. Debounced for the same reason: a drain from inside the
    // transaction would read the limit as it stood before the write that raised it.
    //
    // Turning the LAN announcement or the watch on or off takes effect at once, after the commit
    // for the same reason.
    settings: () => {
      drainSoon();
      lan.syncSoon();
    },
  },
});

/**
 * Trims a trigger's addresses into the shape they are matched in, and refuses a write that
 * would store one nothing can ever fire.
 *
 * Both failures look identical from the outside — a row in the table, `enabled: true`, that
 * never runs — because the two things that read these columns can only skip what they cannot
 * use. The scheduler logs a cron expression it cannot parse and moves on; `POST /webhooks/<id>`
 * matches on the id, so a `kind: "event"` trigger with no id is an address nobody can reach.
 * Caught here, at the write, both are a message the client can act on.
 *
 * The sweep also trims, so that the value judged here is the value stored. Both columns are
 * matched against exactly — a webhook id against the URL path, an expression against the
 * scheduler's parser — and a padded one is unfireable in the same silent way an empty one is,
 * while looking far more plausible in the table. Judging a trimmed copy and storing the padded
 * original is what let `" deploy "` through a guard whose whole purpose is to stop it.
 *
 * Which column a trigger is held to depends on its kind, and an update need not say the kind, so
 * the change is laid over each row it lands on and the result is what is judged. Judged alone,
 * `set: { event: "" }` on an event trigger said nothing about a kind and was let through. Only
 * what the write introduces is refused, as for an MCP server below.
 */
async function vetTrigger(tx: typeof db, args: unknown) {
  const { created, changed } = writesOf(args);
  for (const written of [...created, ...changed.map(({ set }) => set)]) {
    for (const column of ["cron", "event"]) {
      const value = written[column];
      if (typeof value === "string") {
        written[column] = value.trim();
      }
    }
  }

  for (const values of created) {
    refuseTrigger({ ...NEW_TRIGGER, ...values });
  }
  for (const { where, set } of changed) {
    const filter = filterOf(triggers, "triggers", where);
    for (const stored of await tx.select().from(triggers).where(filter)) {
      refuseTrigger({ ...stored, ...set }, stored);
    }
  }
}

/**
 * A generated `where` as the SQL it means, and nothing for a write that has none. The driver
 * does not export the argument's type, so this is the one place it is asserted.
 */
const filterOf = (table: Parameters<typeof extractFilters>[0], name: string, where: unknown) =>
  where ? extractFilters(table, name, where as Parameters<typeof extractFilters>[2]) : undefined;

/** The columns' own defaults, which a create that leaves them out is going to get. */
const NEW_TRIGGER = {
  kind: triggers.kind.default,
  cron: triggers.cron.default,
  event: triggers.event.default,
};

/** Why nothing could ever fire this trigger, if nothing could. */
function triggerProblem(row: Record<string, unknown>): GraphQLError | undefined {
  const cron = String(row.cron ?? "");
  if (cron && !isValidCron(cron)) {
    return refusal("BAD_CRON", `"${cron}" is not a cron expression this scheduler can read.`);
  }
  if (row.kind === "cron" && !cron) {
    return refusal("BAD_CRON", "A cron trigger needs an expression — without one it never fires.");
  }
  if (row.kind === "event" && !row.event) {
    return refusal("BAD_EVENT", "An event trigger needs a webhook id — it is the whole address.");
  }
}

/** Throws for what is wrong with `row` and was not already wrong with the row it replaces. */
function refuseTrigger(row: Record<string, unknown>, stored?: Record<string, unknown>) {
  const problem = triggerProblem(row);
  if (problem && problem.message !== (stored && triggerProblem(stored))?.message) {
    throw problem;
  }
}

/**
 * The parts of a generated write, wherever its shape put them: `values` for a create, `where`
 * and `set` for an update, and `updates[]` for the many-row form of one.
 */
function writesOf(args: unknown) {
  type Row = Record<string, unknown>;
  type Update = { where?: unknown; set?: Row } | undefined;
  const arg = (args ?? {}) as { values?: Row | Row[]; updates?: Update[] } & Update;
  const created = [arg.values].flat().filter((values) => values !== undefined);
  const changed = [arg, ...(arg.updates ?? [])].flatMap((update) =>
    update?.set ? [{ where: update.where, set: update.set }] : [],
  );
  return { created, changed };
}

/**
 * Refuses a delete that would pull the ground out from under a run in flight — a task whose
 * history would go with it, or the very row the runner is about to write the outcome to.
 * Stop the run first; a stopped one deletes like any other.
 *
 * Only the `id.eq` filter the UI sends is read. A filter this cannot resolve is refused
 * outright while anything is running: a rare, recoverable no rather than a wrong yes. Throwing
 * here rolls the mutation back before it writes.
 */
function refuseWhileRunning(args: unknown, running: Set<string>, message: string) {
  if (running.size === 0) {
    return;
  }
  const where = (args as { where?: { id?: { eq?: unknown } } } | undefined)?.where;
  const id = typeof where?.id?.eq === "string" ? where.id.eq : undefined;
  if (id !== undefined && !running.has(id)) {
    return;
  }
  // A plain Error would reach the client as "Internal server error" — the library only lets a
  // GraphQLError of its own through. This one is the client's to act on, so it says why.
  throw refusal("RUN_IN_FLIGHT", message);
}

/**
 * The run ids of the tasks a delete is about to remove, keyed by the mutation's own arguments
 * object — the one both of its hooks are handed — so its `after` finds them. A `WeakMap` so a delete that fails between the two leaks
 * nothing.
 */
const doomedRuns = new WeakMap<object, string[]>();

async function runsOfTasks(tx: typeof db, args: unknown): Promise<string[]> {
  const where = (args as { where?: unknown } | undefined)?.where;
  if (!where || typeof where !== "object") {
    return [];
  }
  try {
    const filter = filterOf(tasks, "tasks", where);
    const doomed = tx.select({ id: tasks.id }).from(tasks).where(filter);
    const rows = await tx.select({ id: runs.id }).from(runs).where(inArray(runs.taskId, doomed));
    return rows.map((row) => row.id);
  } catch (error) {
    // A filter this cannot read is a delete that goes ahead with its runs' hooks unfired, not a
    // delete that fails: forgetting is the hooks' business, and deleting is the operator's.
    console.warn(`[hooks] could not list the runs of a deleted task: ${errorMessage(error)}`);
    return [];
  }
}

/**
 * Refuses an MCP server row the pool could not use as written: hooks that could never run, a
 * `hiddenTools` that is not a list of names, a stdio server with no command, a url that is not
 * http, a slug that cannot namespace a tool. The shape rules are the pool's own
 * `validateServerConfig`, the same ones the form reads, so what is refused on save is what was
 * marked as typed.
 *
 * That check wants a whole row and an update is handed part of one, so the change is laid over
 * each row it is about to land on. Only what the write introduces is refused: a row that was
 * saved before a rule existed can still be disabled, renamed or repaired a column at a time.
 */
async function vetMcpServer(tx: typeof db, args: unknown) {
  const { created, changed } = writesOf(args);
  for (const values of created) {
    refuseMcpServer({ ...NEW_MCP_SERVER, ...values });
  }
  for (const { where, set } of changed) {
    const filter = filterOf(mcpServers, "mcpServers", where);
    for (const stored of await tx.select().from(mcpServers).where(filter)) {
      refuseMcpServer({ ...stored, ...set }, stored);
    }
  }
}

/** Throws for what is wrong with `row` and was not already wrong with the row it replaces. */
function refuseMcpServer(row: Record<string, unknown>, stored?: Record<string, unknown>) {
  const known = stored ? [...shapeProblems(stored), ...hookProblems(stored.hooks)] : [];
  const fresh = (problems: string[]) => problems.filter((problem) => !known.includes(problem));

  const problems = fresh(shapeProblems(row));
  if (problems.length) {
    throw refusal(
      "BAD_MCP_SERVER",
      `This server cannot be saved as written: ${problems.join("; ")}`,
      { problems },
    );
  }
  const hooks = fresh(hookProblems(row.hooks));
  if (hooks.length) {
    throw refusal("BAD_HOOKS", `These hooks cannot run as written: ${hooks.join("; ")}`, {
      problems: hooks,
    });
  }
}

/** Generated types are keyed by the mapped name; a rename should fail loudly, not silently. */
function generatedType(name: string): GraphQLOutputType {
  const type = entities.types[name as keyof typeof entities.types];
  if (!type) {
    throw new Error(
      `drizzle-graphql did not generate a "${name}" type; it has: ${Object.keys(entities.types).join(", ")}`,
    );
  }
  return type as GraphQLOutputType;
}

/**
 * The preview and the write take the same arguments, declared once: a preview that could be
 * asked a different question from the import it stands for is not a preview of it.
 */
const IMPORT_ARGS = {
  document: {
    type: new GraphQLNonNull(GraphQLJSON),
    description: "The agent spec, as parsed JSON.",
  },
  createServers: {
    type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
    description:
      "The bundled MCP servers to create, by slug. Absent or empty creates none, and a slug " +
      "in the document then means the server of that name already here.",
  },
  name: {
    type: GraphQLString,
    description: "Save the profile under this name instead of the document's own.",
  },
};

type ImportArgs = ImportOptions & { document: unknown };

const baseSchema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: "Query",
    fields: {
      ...entities.queries,
      models: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
        description:
          "Model ids the configured OpenAI-compatible server reports. Pass `agentId` to ask " +
          "that agent's endpoint instead — an agent with no endpoint of its own answers the " +
          "same as the server does.",
        args: {
          agentId: {
            type: GraphQLString,
            description: "Ask this agent profile's endpoint. Omit for the server's own.",
          },
        },
        resolve: async (_source, args: { agentId?: string | null }) => {
          if (!args.agentId) {
            return listModels();
          }
          const [agent] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, args.agentId))
            .limit(1);
          return listModels(resolveConfig(await loadSettings(), agent));
        },
      },
      agentModels: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
        description:
          "Which of `models` the endpoint marks as ai-router agents — models that run a loop of " +
          "their own, with their own tools and compaction. A step on one reaches only the MCP " +
          "servers its profile names. Empty for an endpoint that is not an ai-router.",
        args: {
          agentId: {
            type: GraphQLString,
            description: "Ask this agent profile's endpoint. Omit for the server's own.",
          },
        },
        resolve: async (_source, args: { agentId?: string | null }) => {
          if (!args.agentId) {
            return listAgentModels();
          }
          const [agent] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, args.agentId))
            .limit(1);
          return listAgentModels(resolveConfig(await loadSettings(), agent));
        },
      },
      agentSpec: {
        type: new GraphQLNonNull(GraphQLJSON),
        description:
          "One agent profile as an agent spec (`cubicecho.agent/2`), the document another host " +
          "reads a profile from. A column left to inherit is a field the document does not " +
          "have. The MCP servers the profile is narrowed to are named by slug under " +
          "`tools.servers` and defined under `bundle.mcpServers`. It carries no credential: " +
          "not the profile's API key, and not a bundled server's `env` or `headers`.",
        args: { agentId: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_source, args: { agentId: string }) => exportAgent(args.agentId),
      },
      agentSpecSecrets: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(AgentSpecSecretType))),
        description:
          "Where the document `agentSpec` writes for this profile looks to carry a credential " +
          "the export could not take out: a token among a bundled server's `args` or in its " +
          "`url`, which travel as written. Empty when nothing looks like one. Read before " +
          "sharing the file.",
        args: { agentId: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_source, args: { agentId: string }) => exportSecrets(args.agentId),
      },
      agentSpecPreview: {
        type: new GraphQLNonNull(AgentSpecPreviewType),
        description:
          "What `importAgentSpec` would do with the same arguments, without writing anything: " +
          "the profile it would save, each thing dropped on the way, the MCP servers the " +
          "document bundles, and any reason the import would be refused. Read this before " +
          "importing — a bundled server is a command line somebody else wrote.",
        args: IMPORT_ARGS,
        resolve: (_source, { document, ...options }: ImportArgs) =>
          previewImport(document, options),
      },
      mcpStatus: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(McpServerStatusType))),
        description:
          "Which of the configured MCP servers this one actually reached, and the tools it " +
          "found on each. A server that is enabled but absent here failed to connect, and its " +
          "tools are not offered to any run.",
        // A reconnect owed from a write that just landed is paid off here, so that reading this
        // straight after `create_mcp_server` answers about the server you just wrote.
        resolve: async () => {
          await mcp.flush();
          return mcp.state();
        },
      },
      lanMcpServers: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(LanMcpServerType))),
        description:
          "MCP servers other hosts announce on the local network, to add as `http` servers. " +
          "Empty unless the settings row's `lanDiscovery` is on. Nothing here is added on its " +
          "own: a host can announce any name and any URL, so each one is the operator's call.",
        resolve: () => lan.lanServers.list(),
      },
      mcpPrompts: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(McpPromptType))),
        description:
          "The prompts the connected MCP servers offer, for a picker — a prompt is the server " +
          "author's own phrasing of a job that server is good at. Expand one with `mcpPrompt` " +
          "and the text becomes a task's or a step's prompt, editable before it is saved. " +
          "Empty when no connected server offers any; a server that cannot be listed is left " +
          "out rather than failing the query. Each server's list is read to its last page.",
        resolve: () => mcpPrompts.list(),
      },
      mcpPrompt: {
        type: new GraphQLNonNull(GraphQLString),
        description:
          "One prompt from `mcpPrompts`, expanded with the arguments given and flattened to " +
          "the single string a prompt is. A template that answers with more than one message " +
          "comes back with its roles labelled. Refused with `UNSUPPORTED` for a server that " +
          "does not offer prompts, or is disabled or gone.",
        args: {
          server: {
            type: new GraphQLNonNull(GraphQLString),
            description: "The MCP server row's id, as `mcpPrompts` reports it.",
          },
          name: { type: new GraphQLNonNull(GraphQLString) },
          args: {
            type: GraphQLJSON,
            description: "The prompt's arguments by name. Absent is the same as none.",
          },
        },
        resolve: async (_source, args: { server: string; name: string; args?: unknown }) => {
          try {
            return await mcpPrompts.get(args.server, args.name, stringRecord(args.args));
          } catch (error) {
            throw poolRefusal(error, args.server, UNEXPANDABLE);
          }
        },
      },
      mcpPromptCompletion: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
        description:
          "What the server behind a prompt from `mcpPrompts` suggests for one of its " +
          "arguments, given what has been typed into it so far — at most a hundred, in the " +
          "server's order. Empty, never an error, for a server that cannot complete.",
        args: {
          server: {
            type: new GraphQLNonNull(GraphQLString),
            description: "The MCP server row's id, as `mcpPrompts` reports it.",
          },
          name: {
            type: new GraphQLNonNull(GraphQLString),
            description: "The prompt's name.",
          },
          argument: {
            type: new GraphQLNonNull(GraphQLString),
            description: "The argument being filled in.",
          },
          value: {
            type: new GraphQLNonNull(GraphQLString),
            description: "What is in it so far. Empty asks for the server's opening suggestions.",
          },
          context: {
            type: GraphQLJSON,
            description:
              "The arguments already filled in, by name, which a server may narrow by — a " +
              "folder before the document in it. Absent is the same as none.",
          },
        },
        resolve: async (
          _source,
          args: {
            server: string;
            name: string;
            argument: string;
            value: string;
            context?: unknown;
          },
        ) => {
          try {
            return await mcpPrompts.complete(
              args.server,
              args.name,
              { name: args.argument, value: args.value },
              stringRecord(args.context),
            );
          } catch (error) {
            throw poolRefusal(error, args.server, UNEXPANDABLE);
          }
        },
      },
      mcpResources: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(McpResourceEntryType))),
        description:
          "The resources and resource templates the connected MCP servers offer, for the picker " +
          "that names one in a prompt as `{{resource:<serverSlug>:<uri>}}` — read fresh on " +
          "every run, unlike an expanded `mcpPrompt`. Empty when no connected server serves " +
          "any; a server that cannot be listed is left out rather than failing the query.",
        resolve: () => mcpResources.list(),
      },
      mcpResourceCompletion: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
        description:
          "What the server behind a template from `mcpResources` suggests for one of its " +
          "variables, given what has been typed into it so far — at most a hundred, in the " +
          "server's order. Empty, never an error, for a server that cannot complete.",
        args: {
          server: {
            type: new GraphQLNonNull(GraphQLString),
            description: "The MCP server row's id, as `mcpResources` reports it.",
          },
          uri: {
            type: new GraphQLNonNull(GraphQLString),
            description: "The template's own `uri`, with its variables unfilled.",
          },
          variable: {
            type: new GraphQLNonNull(GraphQLString),
            description: "The variable being filled in.",
          },
          value: {
            type: new GraphQLNonNull(GraphQLString),
            description: "What is in it so far. Empty asks for the server's opening suggestions.",
          },
          context: {
            type: GraphQLJSON,
            description:
              "The variables already filled in, by name, which a server may narrow by. Absent " +
              "is the same as none.",
          },
        },
        resolve: async (
          _source,
          args: { server: string; uri: string; variable: string; value: string; context?: unknown },
        ) => {
          try {
            return await mcpResources.complete(
              args.server,
              args.uri,
              { name: args.variable, value: args.value },
              stringRecord(args.context),
            );
          } catch (error) {
            throw poolRefusal(error, args.server, UNREADABLE);
          }
        },
      },
      mcpResource: {
        type: new GraphQLNonNull(McpResourceType),
        description:
          "One resource read back from an MCP server with `resources/read` — a run's artifact, " +
          "previewed. Read fresh, so a document edited since the run reads as it is now. Text " +
          "only: binary contents are named, not sent. Refused with `UNSUPPORTED` for a server " +
          "that does not serve resources, or is disabled or gone.",
        args: {
          serverId: {
            type: new GraphQLNonNull(GraphQLString),
            description: "The MCP server row's id — an artifact's `serverId`.",
          },
          uri: { type: new GraphQLNonNull(GraphQLString) },
        },
        resolve: async (_source, args: { serverId: string; uri: string }) => {
          try {
            const read = await mcpResources.read(args.serverId, args.uri);
            return { ...read, mimeType: read.mimeType ?? "" };
          } catch (error) {
            throw poolRefusal(error, args.serverId, UNREADABLE);
          }
        },
      },
      missedRuns: {
        type: new GraphQLNonNull(
          new GraphQLObjectType({
            name: "MissedRuns",
            description:
              "The days a task should have run on and did not, and how far back that is known.",
            fields: {
              days: {
                type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
                description: "The missed days, `YYYY-MM-DD`, oldest first.",
              },
              checkedFrom: {
                type: GraphQLString,
                description:
                  "The first day of the period that was checked. Later than `from` when run " +
                  "retention no longer keeps the days before it, and null when it keeps none of " +
                  "the period.",
              },
            },
          }),
        ),
        description:
          "The days from `from` through `to` (both `YYYY-MM-DD`, at most " +
          `${MAX_BACKFILL_DAYS} days, ending no later than today is anywhere) that one of the task's enabled ` +
          "cron triggers was due on and that have no run, or only `skipped` ones. Starts nothing: " +
          "hand the days to `runMissedRuns` for that. A run started by hand for a day counts, and " +
          "so does one that failed. The triggers are read as they are now, each in its own " +
          "timezone and from when it was created. A task with no enabled cron trigger is refused " +
          "(`NO_SCHEDULE`).",
        args: {
          taskId: { type: new GraphQLNonNull(GraphQLString) },
          from: { type: new GraphQLNonNull(GraphQLString) },
          to: { type: new GraphQLNonNull(GraphQLString) },
        },
        resolve: (_source, args: { taskId: string; from: string; to: string }) =>
          orBackfillRefusal(() => findMissedRuns(args.taskId, args.from, args.to)),
      },
      schedule: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(ScheduleEntryType))),
        description:
          "When each armed cron trigger fires next, read from the running scheduler rather " +
          "than the table — so it answers what will happen, not what was asked for. A `cron` " +
          "trigger missing here is not armed, which usually means it or its task is disabled. " +
          "`event` triggers never appear; they fire on a webhook, not a clock.",
        // A rebuild owed from a write that just landed is paid off here, so that reading this
        // straight after `createTrigger` answers about the trigger you just wrote.
        resolve: async () => {
          await flush();
          return scheduleState();
        },
      },
      runEvents: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(RunEventType))),
        description:
          "What a run has said so far, oldest first, with consecutive thinking and output " +
          "tokens folded into one entry each. The snapshot form of the `runEvents` " +
          "subscription, for a client that polls rather than holds a stream open: pass the " +
          "`seq` of the last entry you read as `afterSeq` to pick up exactly where you left " +
          "off. Empty for a run that has not started, or one that finished over a minute ago.",
        args: {
          runId: { type: new GraphQLNonNull(GraphQLString) },
          afterSeq: {
            type: GraphQLInt,
            description: "Only what is numbered above this. Omit for the whole run.",
          },
          limit: {
            type: GraphQLInt,
            description: `At most this many entries, oldest first. Default ${DEFAULT_EVENT_LIMIT}.`,
          },
        },
        resolve: (
          _source,
          args: { runId: string; afterSeq?: number | null; limit?: number | null },
        ) =>
          fold(history(args.runId).filter((event) => event.seq > (args.afterSeq ?? 0))).slice(
            0,
            args.limit ?? DEFAULT_EVENT_LIMIT,
          ),
      },
    },
  }),
  mutation: new GraphQLObjectType({
    name: "Mutation",
    fields: {
      ...entities.mutations,
      runTask: {
        type: new GraphQLNonNull(generatedType("Run")),
        description:
          "Runs a task immediately and resolves with the finished run — which means it does " +
          "not answer until the run is over, and a long task is a long call. Read `runEvents` " +
          "meanwhile to watch it, or `stopTask` to call it off.\n\n" +
          "Finished is not the same as succeeded. A run that failed comes back the same way a " +
          "run that worked does, and `status` is what separates them — `ok`, `error` with the " +
          "reason in `error`, or `stopped` if it was called off. Only a task that could not be " +
          "started at all is an error here, and the usual reason is that it is already running " +
          "— or that as many runs are already going as the server allows.\n\n" +
          "`payload` is a webhook body handed over by hand: it is stored on the run and " +
          "rendered as `{{event}}` in the prompt, exactly as a real delivery would be. Pass " +
          "the payload of an earlier run to replay it, or one you have made up to try an " +
          "`{{event}}` prompt before any sender exists. The run is still a hand-started one " +
          "and names no trigger.\n\n" +
          "`runDate` is the day the run stands for, as `YYYY-MM-DD`, and is what `{{run.date}}` " +
          "renders in the prompt. Left out it is today. Give a day that has passed to run a " +
          "missed day's work late — one run per day, each after the last has finished, or " +
          "`backfillTask` for a range of them.",
        args: {
          taskId: { type: new GraphQLNonNull(GraphQLString) },
          payload: { type: GraphQLJSON },
          runDate: { type: GraphQLString },
        },
        resolve: (
          _source,
          args: { taskId: string; payload?: unknown; runDate?: string | null },
        ) => {
          if (args.runDate && !isRunDate(args.runDate)) {
            throw refusal(
              "BAD_RUN_DATE",
              `"${args.runDate}" is not a day — \`runDate\` is spelled YYYY-MM-DD.`,
            );
          }
          return runTask(
            args.taskId,
            undefined,
            args.payload ?? undefined,
            args.runDate || undefined,
          );
        },
      },
      backfillTask: {
        type: new GraphQLNonNull(
          new GraphQLObjectType({
            name: "Backfill",
            description: "What a `backfillTask` queued, and the days it left out.",
            fields: {
              queued: {
                type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(generatedType("Run")))),
                description: "The runs written to the queue, one per day, oldest first.",
              },
              skipped: {
                type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
                description:
                  "Days the schedule fires on that were left out because a run for them " +
                  "already finished `ok`. Empty when `skipDone` is false.",
              },
            },
          }),
        ),
        description:
          "Catches up a range of days a task missed: queues one run for each day from `from` " +
          "through `to` (both `YYYY-MM-DD`, at most " +
          `${MAX_BACKFILL_DAYS} days, ending no later than today) that the task's enabled ` +
          "cron triggers would have fired on, each rendering its own day as `{{run.date}}`. " +
          "A day is one run however often the schedule fires on it. The runs wait in the " +
          "queue and start oldest first, so this answers at once with what it queued rather " +
          "than waiting for them. `parallel`, on by default, runs the days side by side up to " +
          "the server's run limit; false runs them one at a time, for a task whose days build " +
          "on each other. A task with no enabled cron trigger is " +
          "refused (`NO_SCHEDULE`): use `runTask` with `runDate` for a single day instead.\n\n" +
          "`skipDone`, on by default, leaves out days that already have a run that finished " +
          "`ok`. `payload` is given to every run, as `runTask`'s is. The runs are " +
          "hand-started and name no trigger.",
        args: {
          taskId: { type: new GraphQLNonNull(GraphQLString) },
          from: { type: new GraphQLNonNull(GraphQLString) },
          to: { type: new GraphQLNonNull(GraphQLString) },
          payload: { type: GraphQLJSON },
          skipDone: { type: GraphQLBoolean, defaultValue: true },
          parallel: { type: GraphQLBoolean, defaultValue: true },
        },
        resolve: async (
          _source,
          args: {
            taskId: string;
            from: string;
            to: string;
            payload?: unknown;
            skipDone?: boolean | null;
            parallel?: boolean | null;
          },
        ) => {
          return orBackfillRefusal(() =>
            backfillTask({
              taskId: args.taskId,
              from: args.from,
              to: args.to,
              payload: args.payload ?? undefined,
              skipDone: args.skipDone ?? true,
              parallel: args.parallel ?? true,
            }),
          );
        },
      },
      runMissedRuns: {
        type: new GraphQLNonNull(
          new GraphQLObjectType({
            name: "QueuedMissedRuns",
            description: "What `runMissedRuns` queued, and the days it left out.",
            fields: {
              queued: {
                type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(generatedType("Run")))),
                description: "The runs written to the queue, one per day, oldest first.",
              },
              skipped: {
                type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
                description: "Days left out because the task already has a run for them.",
              },
            },
          }),
        ),
        description:
          "Queues one run for each of `days` and for no other, each rendering its own day as " +
          "`{{run.date}}` — meant for the days `missedRuns` listed. A day that has a run by now, " +
          "in any status but `skipped`, is left out. The runs are hand-started, name no trigger " +
          "and start oldest first. `parallel`, on by default, runs them side by side up to the " +
          "server's run limit, as `backfillTask`'s does.",
        args: {
          taskId: { type: new GraphQLNonNull(GraphQLString) },
          days: {
            type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
            description:
              "Days as `YYYY-MM-DD`, none after today on the server or in the timezone of one of " +
              `the task's enabled cron triggers; at most ${MAX_BACKFILL_DAYS}.`,
          },
          parallel: { type: GraphQLBoolean, defaultValue: true },
        },
        resolve: (_source, args: { taskId: string; days: string[]; parallel?: boolean | null }) =>
          orBackfillRefusal(() =>
            runMissedRuns({
              taskId: args.taskId,
              days: args.days,
              parallel: args.parallel ?? true,
            }),
          ),
      },
      stopTask: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description:
          "Calls off a running task. False means it was not running — a stale button, not a " +
          "failure. The run is recorded as `stopped`.",
        args: { taskId: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_source, args: { taskId: string }) => stopTask(args.taskId),
      },
      setTaskSteps: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(generatedType("Step")))),
        description:
          "Replaces a task's whole flow in one transaction, and returns it flattened into rows " +
          "in the order it runs. A flow is only correct as a whole — a step's parent, its arm " +
          "and its place in that arm are all relative to its siblings — so it is written as a " +
          "whole rather than a row at a time. Steps sent back with their existing ids are " +
          "edited in place and keep the run history that points at them; the rest are replaced. " +
          "Pass an empty list to run the task's own prompt and nothing else.",
        args: {
          taskId: { type: new GraphQLNonNull(GraphQLString) },
          steps: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(StepInputType))) },
        },
        resolve: async (_source, args: { taskId: string; steps: StepInput[] }) => {
          const [task] = await db.select().from(tasks).where(eq(tasks.id, args.taskId)).limit(1);
          if (!task) {
            throw refusal("NOT_FOUND", `There is no task with id ${args.taskId}.`);
          }
          // The run in flight read the flow when it started and is recording what it executed
          // against those very rows; editing them now would make its own account of itself lie.
          if (runningTaskIds().has(args.taskId)) {
            throw refusal(
              "RUN_IN_FLIGHT",
              "This task is running. Stop it first, then edit its steps.",
            );
          }

          const rows = flattenSteps(args.taskId, args.steps);
          const foreign = await foreignIds(args.taskId, rows);
          if (foreign.length) {
            throw refusal(
              "BAD_STEPS",
              `These step ids already belong to another task: ${foreign.join(", ")}.`,
            );
          }
          await writeTaskSteps(args.taskId, rows);

          const written = await db.select().from(steps).where(eq(steps.taskId, args.taskId));
          const order = new Map(rows.map((row, at) => [row.id, at]));
          return written.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
        },
      },
      testMcpServer: {
        type: new GraphQLNonNull(McpProbeType),
        description:
          "Connects to a config that need not be saved yet and lists its tools, so a server " +
          "can be checked before a task depends on it.",
        args: { config: { type: new GraphQLNonNull(McpConnectionInput) } },
        // The input is flat, the connection a union on `transport`: only the arm it names is built,
        // so a stdio probe is never handed a `url` it would not read.
        resolve: (_source, { config }: { config: McpConnectionArgs }) =>
          probe(
            config.transport === "http"
              ? { transport: "http", url: config.url ?? "", headers: config.headers ?? null }
              : {
                  transport: "stdio",
                  command: config.command ?? "",
                  args: config.args ?? null,
                  env: config.env ?? null,
                },
          ),
      },
      reconnectMcp: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(McpServerStatusType))),
        description: "Tears down and rebuilds every MCP connection.",
        resolve: async () => {
          await mcp.shutdown();
          await mcp.sync();
          return mcp.state();
        },
      },
      importAgentSpec: {
        type: new GraphQLNonNull(generatedType("Agent")),
        description:
          "Saves an agent spec (`cubicecho.agent/2`) as a new agent profile, and answers with " +
          "it. A field the document leaves out is left to inherit, and one a profile has no " +
          "column for is dropped — `agentSpecPreview` lists which. The profile has no API key " +
          "until `setAgentApiKey` gives it one.\n\n" +
          "Refused whole, with nothing written, when the document is not a spec; when " +
          "`createServers` names a slug that is already an MCP server here; or when none of " +
          "the servers the agent is narrowed to exist here, since a profile with none listed " +
          "reaches every server. A slug that is merely missing is dropped from the list.",
        args: IMPORT_ARGS,
        resolve: (_source, { document, ...options }: ImportArgs) => importAgent(document, options),
      },
      setAgentApiKey: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description:
          "Writes one agent profile's API key. Separate from updateAgent for the reason " +
          "`setApiKey` is separate from updateSetting: the key is write-only, excluded from the " +
          "Agent type so it can never be read back out. An empty string clears it, which puts " +
          "the profile back on the server's key — unless it has an endpoint of its own, which " +
          "is never sent the server's key.",
        args: {
          agentId: { type: new GraphQLNonNull(GraphQLString) },
          apiKey: { type: new GraphQLNonNull(GraphQLString) },
        },
        resolve: async (_source, args: { agentId: string; apiKey: string }) => {
          const updated = await db
            .update(agents)
            .set({ apiKey: args.apiKey })
            .where(eq(agents.id, args.agentId))
            .returning({ id: agents.id });
          if (!updated.length) {
            throw refusal("NOT_FOUND", `There is no agent with id ${args.agentId}.`);
          }
          return true;
        },
      },
      setApiKey: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description:
          "Writes the API key. Separate from updateSetting because the key is write-only: " +
          "it is excluded from the Setting type so it can never be read back out.",
        args: { apiKey: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: async (_source, args: { apiKey: string }) => {
          await db
            .update(settings)
            .set({ apiKey: args.apiKey })
            .where(eq(settings.id, SETTINGS_ID));
          return true;
        },
      },
    },
  }),
  subscription: new GraphQLObjectType({
    name: "Subscription",
    fields: {
      runEvents: {
        type: new GraphQLNonNull(RunEventType),
        description:
          "Watches a run as it happens. Replays what the run has said so far, then follows it " +
          "live, and completes when the run ends. Subscribing to a run that has not started " +
          "waits for it; subscribing to one long finished ends straight away.",
        args: { runId: { type: new GraphQLNonNull(GraphQLString) } },
        // The request's signal is how a client that leaves early is let go: without it the watcher
        // waits at an `await` for the next event, and holds the run's backlog past its deadline.
        subscribe: (_source, args: { runId: string }, context?: { request?: Request }) =>
          watch(args.runId, context?.request?.signal),
        resolve: (event: RunEvent) => event,
      },
    },
  }),
  types: [...Object.values(entities.types), ...Object.values(entities.inputs)],
});

/**
 * The schema every caller gets, rules and all.
 *
 * Wrapped here rather than at either endpoint, because there is one schema and two doors: a
 * rule bolted onto `/mcp` says nothing about the same field reached over `/graphql`, and the
 * MCP endpoint projects its tools from this very object. Wrapping the export is what makes
 * there be no unguarded path — `permissions.ts` says who may call what, and this is the only
 * place it is put on.
 *
 * `allowExternalErrors` stays at its default: a refusal that came from a resolver — the cron
 * expression `vetTrigger` will not store, the delete `refuseWhileRunning` holds off — is the
 * whole of what the caller needs told, and replacing it with `Forbidden` would lose it.
 */
export const schema = applyPermissions(baseSchema, permissions, {
  fallbackError: (_original, _parent, _args, _context, info) =>
    refusal("FORBIDDEN", `Not authorized to call ${info.parentType.name}.${info.fieldName}.`),
});
