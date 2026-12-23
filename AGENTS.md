# AGENTS.md — task-server

Scheduled AI tasks. A **task** is a prompt; a **trigger** starts it (`cron` on a schedule,
`event` when `POST /webhooks/<id>` arrives); a **run** is one execution, with its status,
output, token counts and error kept. The runner sends the prompt to any OpenAI-compatible
model with every enabled MCP server's tools attached, streaming as it goes. The same API is
served three ways from one process: GraphQL at `/graphql`, MCP tools at `/mcp`, and the built
React app on everything else, with `POST /webhooks/:id` alongside them.

Read [`README.md`](README.md) first — it holds the design decisions this file only summarises.
When the question is what to build or adopt *next* rather than how this works today, read
[`future-libs-architecture.md`](future-libs-architecture.md) — see [Future work](#future-work).

Single package, no workspaces: `server/` (Express 5 + graphql-yoga + Drizzle), `web/` (Vite +
React 19 + TanStack Router/Query + shadcn), `tests/` (Vitest).

## Commands

```bash
# Dev
npm run dev              # express on :8787 + vite on :3000, concurrently
npm run dev:server       # tsx watch server/index.ts
npm run dev:web          # vite only (proxies /graphql to :8787)

# Quality — run all three before every commit; CI fails otherwise
npm run lint             # biome check (use `npx biome ci .` for the read-only form)
npm run format           # biome check --write
npm run typecheck        # tsc --noEmit
npm test                 # vitest run

# Schema and types
npm run schema           # prints the runtime schema to schema.graphql
npm run codegen          # schema, then graphql-codegen into web/__generated__/graphql/graphql.ts
npm run db:generate      # drizzle-kit, after a change to server/db/schema.ts
npm run db:migrate       # apply drizzle/ by hand; the server does this on boot anyway
npm run db:studio

# Build / run
npm run build            # typecheck, then vite build into dist/
npm start                # NODE_ENV=production tsx server/index.ts
docker compose up --build
```

## Tech stack

| Choice | Why |
| --- | --- |
| **Postgres + Drizzle** | One dialect everywhere. With no `DATABASE_URL` the server runs PGlite — postgres as WebAssembly, in-process, against `data/` — so a clone and the tests need no database of their own; set the variable and it is a `pg` pool instead. Same SQL, same types, either way |
| **`@vantreeseba/drizzle-graphql`** | The API is generated from the tables — a new column is queryable as soon as it exists. Hand-written fields fill what CRUD cannot say |
| **graphql-yoga** | Serves the query API and the `runEvents` subscription as SSE, which the browser reads with a plain `EventSource` |
| **`@vantreeseba/graphql-casl`** | Who may call what, as CASL rules over the schema rather than over an endpoint. `applyPermissions` wraps the schema `server/graphql/schema.ts` exports, so `/graphql` and `/mcp` are held to one map — see below |
| **`@cubicecho/graphql-codegen-field-descriptions`** | The SDL descriptions authored in `server/graphql/docs.ts` reach the browser as data, not as JSDoc that erases. One string is the note under a form field and the tool-schema description an agent reads |
| **`@cubicecho/graphql-mcp`** | Projects the same schema as MCP tools. `server/mcp-endpoint.ts` curates which ones — see below |
| **`@cubicecho/agent-core`** and **`@cubicecho/agent-mcp-pool`** | The endpoint-agnostic half of the runner, and the MCP connection pool. Three servers had grown their own copies and the copies had begun to disagree. A fix to retry, tool loading or the event bus belongs upstream — see below |
| **Node type stripping** | The container runs `node server/index.ts`; `tsx` is a devDependency and is not in the image. Nothing under `server/` may use syntax that survives erasure — no enums, no parameter properties |
| **Biome** | One formatter and linter. `noExplicitAny` and `noNonNullAssertion` are errors here, not warnings |

## Key conventions

**Relative imports carry the `.ts`/`.tsx` extension.** Both tsx and Node's type stripping
require it, and `allowImportingTsExtensions` is on for that reason.

**The schema is the contract, and it is generated.** Add a column to `server/db/schema.ts` and
the typed documents in `web/graphql/*.graphql` see it. Never hand-write a type that codegen
produces, and never edit `web/__generated__/graphql/graphql.ts` — it's gitignored, not committed,
because it is output: `typecheck`, `build` and the dev server all regenerate it themselves, so a
checked-in copy could only go stale silently instead of being caught.

`npm run codegen` does it explicitly, but you rarely need to: `typecheck` and `test` each
regenerate it first via a `pre*` script, `build` runs `typecheck`, and under `npm run dev` the
server rewrites `schema.graphql` on boot and regenerates with it when the SDL moved, while vite
runs codegen off its own watcher for the documents. The dev-server and vite paths are dev-only —
`@graphql-codegen/cli` is a devDependency and `server/dev/codegen.ts` is behind a
`NODE_ENV !== "production"` guard, because the image has neither codegen nor the sources it
would write; production serves a `dist/` built against the types it was typechecked with, and
`npm start` never calls it. `schema.graphql` is the one artefact still committed — CI
regenerates and diffs it against what is committed, so a table changed without a `npm run
schema` is caught as drift.

**A schema change is an edit and a generate.** Change `server/db/schema.ts`, then run
`npm run db:generate` and commit what lands in `drizzle/` — the SQL and the snapshot both.
`server/db/migrate.ts` applies that folder on boot, against PGlite or a `pg` pool alike, so
nothing hand-writes DDL any more. Never edit a migration that has shipped; generate another.

**Only `client.ts` knows which postgres this is.** It reads `DATABASE_URL` and opens either a
`pg` pool or a PGlite instance, and hands out one `db` under one set of types. Nothing above
`server/db/` should branch on it.

It also claims the data directory, because PGlite does not: two processes on one directory both
open it and then stop seeing each other's writes. A pid in `<store>.lock` refuses the second
one, takes over a lock whose holder is gone, and does nothing at all for a `postgres://` URL or
`memory://`. It cannot see across a pid namespace, so a container sharing the bind-mounted
`./data` with a host process is still on its own — that case is what `DATABASE_URL` is for.

**Hand-written GraphQL fields go in `server/graphql/`**, beside the generated entities:
`models`, `mcpStatus`, `lanMcpServers`, `schedule`, `runEvents`, `agentSpec`, `agentSpecSecrets`,
`agentSpecPreview`, `missedRuns` on the query side;
`runTask`, `stopTask`, `runMissedRuns`, `reconnectMcp`, `setApiKey`, `setAgentApiKey`, `importAgentSpec` on the
mutation side. Give every one of them a `description` — it is what an agent on `/mcp` reads to
decide whether to call it.

**A trigger that fires at a task that cannot start leaves a row either way.** `startTask` refuses
it — right for a person or an agent, who are told on the spot — but nothing is watching a cron
tick or a webhook delivery, and a refusal used to leave no trace but a log line. `fireTask` in
`server/runner/run.ts` is the entry point for both dispatchers: it starts the task, writes a run
of status `skipped` with the reason in `error`, or writes a `queued` one that runs when a slot
comes back — see the two paragraphs below for which. A firing that did nothing has to be as
visible as one that did, or a broken trigger and a busy one look the same. Only a refusal becomes
a row; a missing task or an unwritable database still throws, and the caller logs.

One row per collision, not per firing. A skip records the run that was in the way in
`blockedBy`, and a second firing that meets the same trigger, task and blocking run finds that
row and increments `attempts` rather than adding another — otherwise a sender posting faster
than the task runs buries the history it is meant to be visible in. The row keeps the most
recent payload of the firings it stands for, and `finishedAt` moves with them while `startedAt`
stays at the first, so it spans the collision instead of naming a moment in the middle of it.

There are two refusals and they come to different rows. `TaskBusyError` is the task's own run in
the way and stays a skip: the work is in flight, and queueing a second copy behind it runs a
five-minute task twelve times over an hour it was never meant to. `AtCapacityError` is
`settings.maxConcurrentRuns` runs already in flight across every task (four by default, zero for
no ceiling), and that firing waits — `enqueue` writes a `queued` run, and the difference between
a task that ran late and a task that did not run is the whole of why. Both extend
`RunRefusedError`, which is what `fireTask` catches, so a new reason to turn a firing away is a
subclass and a branch there rather than an edit to either dispatcher. `startTask` itself is
unchanged and still throws for both, because a person or an agent asking for a run now is owed
an answer now, not a row that starts while they are not looking.

**The queue is the run table.** A `queued` row *is* the run, before it has run: `startQueued`
updates it in place to `running`, so the id a webhook was told when the delivery arrived is the
id that ends up holding the output. It survives a restart for free (`server/index.ts` drains
once on boot), and the wait is visible on the Runs page rather than only in this process's
memory. `startedAt` is reset when it starts, or the duration would include the waiting.

One row per waiting trigger, for the reason skips collapse: `enqueue` finds an existing `queued`
row for the same task and trigger, bumps `attempts` and takes the newest payload. A sender
posting every second at a full server would otherwise write a queue that takes an hour to drain,
of three hundred copies of one delivery.

Draining is chained, never concurrent — `drainQueue` appends to a promise, and two runs finishing
in the same tick would otherwise both pick the same waiting row. It runs from `execute`'s
`finally`, from boot, and from the settings `onWrite` hook, that last one through `drainSoon`'s
50 ms debounce because a hook runs inside the mutation's transaction and would read the limit as
it stood before the write that raised it. `drainOnce` steps over tasks already in flight rather
than waiting for them, takes the oldest waiting row, and stops the moment one cannot start. A
task disabled while its firing waited finishes the row as `skipped` instead: "stop firing this"
honoured minutes late is not honouring it.

`startTask` claims the slot before it writes anything, with no `await` between the check and the
`inFlight.set`, and deletes the entry if the inserts then throw. Node is single-threaded but not
uninterruptible: `loadSettings` and the run insert both yield, and two firings that arrive in
the same tick would otherwise both read `size < limit` and both start.
`tests/concurrency.test.ts` races two `Promise.all`'d firings for the last slot — one starts and
one queues — and it fails if the claim moves back down. `runningRunIds()` filters empty ids out for the same reason — a
claimed entry has no run id for the width of the insert.

**The runner's generic half is `@cubicecho/agent-core`'s, and it does not come back.** The
pooled OpenAI client, the retry rules and their backoff, one streamed turn read back into a
message, the negotiation that answers an endpoint refusing part of a request, the tool-schema
compatibility pass, on-demand tool loading, the step loop that drives all of them
(`runAgentLoop`), the one-shot side tasks and the run-event bus all live there;
`@cubicecho/agent-mcp-pool` holds the MCP pool that offers a run its tools as
`<slug>__<tool name>`. What stays under `server/runner/` is what is *this* server's: `llm.ts`
reads the settings row, `mcp.ts` hands the pool a `load()` that selects from `mcp_servers`,
`profile.ts` lays an agent profile over settings, `agent.ts` maps one step onto `runAgentLoop`
and `flow.ts` drives the steps.
`mcp-prompts.ts` and `mcp-resources.ts` answer a person rather than a run from the rest of the
protocol, and neither reaches past the pool to do it: listing, expansion, completion and reads
are the pool's — see below.
`mcp.ts` also says who this process is — `clientName` and `clientVersion` are the `clientInfo` of
every handshake, and the whole of what a dialled server can log or gate on. The version is
`package.json`'s, the same string `/mcp` answers a client with; left unset the pool reports its
own, so a server would be told `task-server` at a version that is agent-mcp-pool's.
`tests/mcp-pool.test.ts` reads it back off the fixture, which is the only witness there is —
nothing on this side of a connection reports what it sent.
Neither package imports anything of this server's — agent-core takes the narrowest structural
config each function reads, and the Drizzle `Settings` row satisfies all of them, which is why a
per-task endpoint still costs the loop no branch. A fix to retry, tool loading or the event bus
belongs upstream and comes back through the dependency; a copy re-grown here is the drift the
extraction was for.

`$OPENAI_API_KEY` is folded in by `loadSettings`, not at the call that uses it. agent-core takes
a config and asks no questions of it, so a fallback applied in one caller and not another is a
run whose side tasks authenticate and whose turns do not.

**Neither package depends on the other, and that is deliberate.** agent-mcp-pool duplicates the
one expression it wanted from agent-core (`errorMessage`, which is one line) and satisfies
`CatalogServer` structurally rather than importing it. A dependency between them would put a
second `openai` in the tree the moment their ranges disagreed, and two sets of its classes do not
typecheck against each other. `openai` is a peer dependency of agent-core, and therefore this
server's single copy. agent-mcp-pool dropped its own peer in 1.0.0: it needed the type for one
position — what `tools()` hands back — and declares `ToolDefinition` for it instead, the function
arm of `ChatCompletionTool` and structurally assignable to it, so a consumer that proxies MCP
without ever calling a model no longer installs 24 MB to satisfy a type that is erased anyway.
Do not "tidy" either of these into a shared dependency.

**The LAN is only ever a suggestion.** `server/discovery/` serves the AI Catalog and `/mcp`'s
Server Card (always, ahead of every other route), announces the server over mDNS while
`settings.lanAdvertise` is on, and watches for other servers while `settings.lanDiscovery` is on.
What the watch finds is listed by `lanMcpServers` and added, if at all, by the operator through
the ordinary `createMcpServer`: announcements and cards are unauthenticated, so nothing found on
the network becomes a row on its own. Do not add an auto-link.

**Writes go through `onWrite` hooks** that rebuild the cron schedule and reconcile the MCP
pool, so a trigger edited in the UI takes effect without a restart. A write that should change
either of those belongs in a hook, not in a route handler.

**`features.nestedWrites` is off.** Nothing in the driver stops it; it is simply not earned —
a task and its triggers save as separate mutations, and a flow is written whole by
`setTaskSteps` rather than a row at a time.

**Permissions go on the schema, never on an endpoint.** `server/graphql/permissions.ts` is the
one place that says who may call what, and `applyPermissions` puts it on the schema that both
doors serve. `TOOLS` in `mcp-endpoint.ts` is a listing — what an agent's context is spent on —
and never a lock: both endpoints are one schema in one process, so a rule bolted onto `/mcp`
says nothing about the same field reached over `/graphql`.

The identity is the door. There are no accounts and no token: `/graphql` sets `caller:
"operator"`, `/mcp` sets `caller: "agent"` through `contextFromRequest`, and a request with no
context at all — a test calling `graphql()`, the server executing its own schema — is the
operator. An agent writes and runs tasks; it may not read or write the settings row (the
operator's endpoint, model and key), the agent profiles (the same three per task, plus the
server scope), the MCP server rows (`env` and `headers` are credentials, and `testMcpServer`
spawns a stdio command), or delete run history. `/graphql` has no
authentication, so today the split is defence in depth over `/mcp`; a shared token is what would
make a `Bearer` on `/graphql` an agent too.

Mutations are a whitelist — `"*": deny` heads the map — so a write a new table generates ships
shut. Every bulk form is shut for *everyone*, the operator included: `deleteTasks` with no
`where` empties the table where `deleteTask` cannot, and every document under
`web/graphql/` uses a single-row form already. Reads are the other way round, `"*": accept` with
the three guarded tables named, each in all four generated spellings (`x`, `xs`, `xsAggregate`,
`xsGroupBy`) — guarding the plural alone guards the front door of a room with two. A rule on the
type goes with them, since `Task.agent` is a relation an agent may walk to from a task it may
read, and a rule on `Query.agents` is not there to meet it.

`tests/permissions.test.ts` asks the schema as each caller, and runs every rule named in `TOOLS`
as an agent: a field added to the listing that the map denies is a tool that is advertised,
called, and refuses every time, which an agent cannot tell from a broken server.

**The `/mcp` surface is curated, not the whole schema.** `server/mcp-endpoint.ts` lists the
eighteen tools an outside client gets. Nothing that empties a table in one call, and nothing
that reads the API key. A new tool goes in that list deliberately, with a `HINTS` entry if the
generated description does not say enough. The driver renames after it filters, so the `include`
list names GraphQL fields in camelCase while `HINTS` — and the client — sees the snake_case tool
name: `Mutation.createTask` is the tool `create_task`.

The spelling is the driver's own `applyNameCase` and nothing else. Since drizzle-graphql 13,
under a `typeNameMapper`, the single-row writes are `updateTask` and `deleteTask`, and the bulk
forms take the plural, `updateTasks` and `deleteTasks`. Before that the single-row form was
`updateTaskSingle` and a function here took the qualifier off, because agents read it as a
variant to choose between rather than as the update; the tool was `update_task` then and is now.
The rename moved the dangerous name — `deleteTask` used to be the one that empties a table —
which is what the whitelist is for: the bulk forms are new names, and a name the map does not
hold is denied. `TOOL_NAMES` and the handler's `toolName` both call `applyNameCase`, so a name
written in prose and the tool it names cannot drift.

Descriptions are written once and read twice, so a cross-reference between fields is respelled
on the way out: `useToolNames` rewrites a backticked root-field name to its tool name in the
prose, leaving the driver's generated footer — which is a claim about the GraphQL schema — as it
found it. Write `runEvents` in a description under `server/graphql/` and an agent reads
`run_events`. Only names that are tools here are touched, so result columns keep their spelling.

**The tool listing has a size test, and it is not incidental.** The generated relation filters
recurse between tables, and written out as JSON Schema rather than named as SDL they once made
the listing 18 MB — more than a model will read, and it arrives before any call. graphql-mcp
1.0.1 builds each input type once so the repeats become `$ref`s, which brought it to ~456 kB with
the relation filters intact; before that this file pruned them out by hand. It went to ~528 kB on
zod 4 — 2.0.0 made zod a peer dependency, and v4 rendered the same schema less compactly than the
v3 copy the package used to bundle — and back to ~419 kB on 2.2.0, which also named the shared
types after the GraphQL types they came from rather than by position, and was unchanged on 2.3.0.
It went to ~379 kB on 2.7.0, where the reads gave up their explicit `null` branches — see below.
Two changes upstream then took it to **~155 kB**: drizzle-graphql 12 gave each column type only
the operators it can use, which is ~94 kB of `startsWith` on a boolean and `ilike` on a
timestamp, and graphql-mcp 2.9.0's `inputField` took the relation filters out of the projection,
which is ~130 kB more — see below. `tests/mcp-endpoint.test.ts` holds every tool under 40 kB and
the listing under 250 kB. The bounds sit above the real figure on purpose: it is the driver's to
move, and what the test is for is the order of magnitude. Anything added here that grows it needs
to answer to that test rather than raise the bound.

**Reads drop their null branches; writes keep theirs.** A nullable argument is advertised twice
over — absent from `required`, *and* carrying an explicit `null` branch — and on a surface that
is mostly generated filter types the second is about a fifth of the bytes. Dropping it everywhere
was tried and reverted: on a mutation input the branch is how a caller clears a column, and also
how a model says "this optional is absent", so `"cases": null` beside the fields it did fill in
became a validation error. On a `where` or an `orderBy` there is nothing an explicit null means.
2.6.0 made `nullBranches` a per-field decision, so `mcp-endpoint.ts` splits it by kind and gets
both answers. If you ever flatten the tools' `$defs` into one namespace downstream, note that
the same input type now renders two ways across the surface.

2.10.0 added `{ byType }` for the rule this actually wants — a filter never takes an explicit
null, wherever it appears — and it does not reach it. The mode resolves at each *position's* own
named type, and a filter's bytes are in its leaves: `StringFilter.eq` is a `String`, and so is
`CreateTaskInput.model`. Keyed that way the write payloads lose their branches along with the
filters, which is the reverted regression above, so the per-kind split is what is expressible
and `byType` stays unused here. Measured on a three-tool probe: `never` everywhere is −22.6%,
the per-kind split gets −11.3%, and the `byType` example from the driver's own docs gets −5.4%.

**Relation filters are pruned from the projection, not from the schema.** `TaskFilters` takes
`triggers`/`steps`/`runs` as list-relation filters, each pulling in the neighbouring table's
whole filter type, which carries its own relation fields back — the closure that was most of
this listing's weight, for a question no agent asked across 100 logged calls. 2.9.0's
`inputField` drops those three fields on the way out, and `agent` with them: a one-relation
costs a whole `AgentFilters` for a table this surface does not offer at all. The scalar
`agentId` stays, since a column costs one `StringFilter`. It is the same `schema` object yoga serves
the web app from, and the app keeps all of them; a question about a task's triggers is asked
from the trigger end here, where `taskId` is a column.

**Hand-written operation tools were tried here and are not coming back.** A spike mounted a
second endpoint, `/mcp-docs`, whose tools were documents rather than projected root fields —
sixteen tools in ~25 kB against seventeen in ~155 kB. Five errands across both surfaces came out
5/5 either way with no failed calls, so the smaller listing bought no accuracy, and it cost a
file per question that has to be kept in step with the schema. What the runs were worth is in
the two size sections above, which act on the finding behind them: across a hundred logged calls
the only filter operator any agent sent was `eq`. Adding a document surface again needs a reason
the measurement did not already answer.

**A column is described once, in `server/graphql/docs.ts`.** That file is the only copy of what
a generated field means. `describeColumn` puts it on the schema, so it lands in `schema.graphql`,
in the JSON Schema of every `/mcp` tool that touches the column, and — through the codegen plugin,
as `web/__generated__/graphql/descriptions.ts` — under the field in the web app, where
`web/lib/docs.ts` reads it as `describe("Setting", "maxRetries")` — or, since a form is usually
one table, `describeFor("Setting")`. It renders as a node rather than a string because these
sentences are written for two readers at once: `ticks()` turns the backticks a model reads as
markdown into `<code>` for everyone else. That function is the registry's, exported beside
`FormField` ([cubeui#20](https://github.com/cubicecho/cubeui/issues/20)) — rendering a description
written for a model and a person at once is not this app's problem, and the copy that used to live
here dropped an unpaired backtick's worth of the sentence on the floor.

It was written twice before and reached nobody twice: JSDoc on the column, which is compile-time
only and so never reached an agent, and a `hint` literal in the form, which never reached one
either. The two had already drifted. Never reintroduce the second copy — a form that needs a
note names the column instead, and the helper is typed against the generated map, so a renamed
column is a typecheck error rather than a note that silently disappears.

Write for both readers at once: what the value does, what an empty one falls back to, what it is
not. Keep it short — a description repeats at every position its column generates (row type,
create and update inputs, filter, aggregates), and the `/mcp` listing has a size test. The
comment that explains *why* a column exists stays in `server/db/schema.ts`, where it has room.
`tests/docs.test.ts` holds the schema, the generated map and the authored copy against each
other, since any one of the three can break silently.

**A webhook is an id and nothing else.** `POST /webhooks/<id>` always answers 200; it starts
a task only when an enabled `event` trigger on an enabled task carries that exact id, and
reports the ones that actually started in `dispatched` and the ones that would not in
`refused`, with the reason and a `runId` for both. `startTask` is what makes that answerable:
it settles once the run row exists, so the reply says what started without waiting for it. There
is no signature and no secret — the id is the whole of the address, so make it unguessable if it
matters.

The route mounts its own JSON parser rather than `app.use`, because yoga and the MCP handler
read their own bodies, and it swallows that parser's failures instead of passing them to
Express: malformed JSON or a body over the 1 MB limit would otherwise be a 500 here and a 400
in a bare router, telling a sender its delivery failed when the id arrived perfectly well. A
body is an argument to the event and never a condition of it, so an unreadable one is logged
and the request goes on with no payload.

**The payload is threaded, stored and templated.** A parsed body goes `webhooks.ts` →
`fireTask` → `startTask` → `runFlow` → `renderPrompt`, is written to `runs.payload` on the way
past, and appears in a prompt as `{{event}}`. It is stored because the prompt the agent saw
depended on it, and a run that kept its output but not its input could not be read back. It is
kept on `skipped` rows too. `{{event}}` deliberately does *not* set `renderPrompt`'s `placed`
flag — that flag means the prompt has said where the earlier *step* context goes, and the
webhook body says nothing about that — so a prompt can place the payload and still get its
preamble. The server never looks inside a payload; whole-body `{{event}}` is the whole of the
feature, and there is no `{{event.field}}` path access.

A webhook is not the only entrance. `runTask(taskId:, payload:)` takes the same body from a
person or an agent — `RunDialog` in the web app, the `run_task` tool over `/mcp` — and passes
it to `startTask` with **no** `triggerId`. That is deliberate: a replay of a failed delivery is
a hand-started run, and one that named the trigger it was copied from would write a delivery
into the history that nobody sent. Everything downstream is unchanged, which is the point —
there is one path a payload travels, and the argument only decides where it entered.

**A run is for a day, and `{{run.date}}` says which.** `runs.runDate` is a calendar day, not a
moment: what a backfill names is "Tuesday's run", and a cron firing is turned into the day it was
due on in its trigger's timezone (`dayOf` in `shared/run-date.ts`, off node-cron's
`context.date`) where it fires, so a firing that waits in the queue past midnight still reports
the day it was for. `runTask(runDate:)` and the Run dialog's "Run as of" set it by hand and
still name no trigger, for the reason a replayed payload does not; everything else writes
today. It threads `fireTask` → `startTask` → `runFlow` → `renderPrompt` beside the payload, is
kept on `queued` and `skipped` rows, and a collapsed row takes the newest day with the newest
payload. Like `{{event}}` it does not set `placed`.

**A range of missed days is a backfill, and it writes past `enqueue`.** `backfillTask(taskId,
from, to, payload, skipDone, parallel)` (`server/runner/backfill.ts`, the Run dialog's "Through") queues one
`queued` row per day in the range that the task's *enabled cron triggers* would have fired on —
`firingDays` in `server/scheduler/firing-days.ts` asks node-cron's own `match` in each trigger's
zone, one candidate moment per day, since only an expression's day fields depend on the day. A
day is one run however often the schedule fires on it, because a run stands for a day. A task
with no enabled cron trigger is refused (`NO_SCHEDULE`) rather than given every day: that was
decided, not left. The rows are inserted directly, not through `enqueue`, whose
one-row-per-trigger collapse would fold the days into the last one; they name no trigger, as a
"Run as of" does, and each `startedAt` is a millisecond after the last because that is the
column the drain orders by — so the days start oldest first. `skipDone` (default on) leaves out days with a run that finished
`ok`; a failed day is still missing its work. A range ends today at the latest and covers at most
`MAX_BACKFILL_DAYS` (366). It is a tool on `/mcp` (`backfill_task`), with `run_task`'s hints.

`parallel` (default on, the dialog's "Run days side by side") is the one way a task holds more
than one slot. The rows carry `runs.parallel`, `inFlight` holds a set of slots per task, and
`claim` lets a run share its task only when it and everything the task has going are parallel:
the drain starts the next day beside the last until `maxConcurrentRuns` is reached, while a cron
tick or a webhook that lands mid-backfill is still a skip, and a backfill day waits behind a
run that is not one. `stopTask` stops every run the task has going. Off, the days run one at a
time, oldest first, for a task whose days build on each other or rewrite one document — a
parallel backfill finishes its days in whatever order they end. `tests/concurrency.test.ts`
holds all four rules.

**Missed runs are looked for before they are run.** `missedRuns(taskId, from, to)`
(`server/runner/missed-runs.ts`, the task list's "Find missed runs") lists the days an enabled
cron trigger was due on with no run but `skipped` ones, and writes nothing. `firingDays` takes a
window for it, `[trigger.createdAt, now]`, so the day a trigger was created and today are judged by
the firing and not by the date. The period may end on today in the zone furthest ahead, since a
browser or a trigger can be a day ahead of the server; `runMissedRuns` takes days up to the later
of the server's today and today in the task's cron triggers' zones. A day that began before
`retentionCutoff` is not checked, and `checkedFrom` says where checking began.
`runMissedRuns(taskId, days)` queues the days it is given rather than a range, because `backfillTask` over the same range would also queue the days that ran
and failed; it re-checks them under a lock on the task's row, so a stale list or a double press
queues a day once. Range checks, the schedule lookup and the insert are `backfill.ts`'s. Neither
is in `TOOLS`. `tests/missed-runs.test.ts` holds the rules.

**An agent profile is a settings row, not a second config.** A task may name one
(`tasks.agentId`, null for the settings row, which is every task until somebody makes a profile),
and `server/runner/profile.ts` lays the profile over the settings row and hands the run the
result. The laying-over is agent-core's `resolveAgentSpec`: each row is projected to a spec
layer, a column at its inherit sentinel becoming a field the layer does not have, and only the
settings columns are copied back. `tests/agents.test.ts` holds the whole sentinel matrix as a
table of rows; the one thing the resolver does that the old merge did not is trim the server's
system prompt when a profile is in play. Nothing downstream branches: `agent.ts`, `flow.ts` and `llm.ts` read one `Settings`
exactly as they always did, which is why per-task endpoints cost the agent loop nothing. Blank
is inherit, and the sentinel differs by column because zero is a real answer for most of them —
`""` for text, `-1` for a number, the word `inherit` for `toolDiscovery`, `toolExecution`,
`reasoningReplay` and `serverInstructions` — the last a boolean in settings, and `on`/`off` here.

**A step's system prompt is layers that add up.** Settings, then the profile, then the task,
then the step: each adds after the ones below it unless its `replaceSystemPrompt` is on, and a
blank one is no layer, its switch included, so a switch left on over an emptied box cannot send
a step no system prompt. The profile's layer is the resolver's — `agentLayer` writes its `system`
part with `mode: "extend"`, or `replace` with the switch on, and that mode is what an exported
spec carries; an imported part with no mode overwrites in place, which is what every export
before this said, so it arrives replacing. The task's and the step's are stacked by
`stackSystemPrompt` in `server/runner/system-prompt.ts`, after which `flow.ts` puts the untrusted
preface and a decision's instruction, so no layer can replace them. The task's own first step is
no step: its layer is the task's, once. The two halves stay apart as far as `runAgent`, which
joins them for a plain model and, on an ai-router agent, sends the host half as the leading
system message and the task half as an `agent_core.prompt` part named `task`. Every row that
had a prompt when the column arrived was migrated to replace, so the upgrade changed no running
task's prompt; a new row adds.

`reasoningReplay` is agent-core's own `model.reasoningReplay` — which of the model's replies
carry its thinking back to it — and is laid over by the resolver like any spec field. The one
wrinkle is a spelling: agent-core's `tool-loop` is `tool_loop` in both columns, because a GraphQL
enum value cannot hold a hyphen and the driver names one it cannot spell `Option<n>`.
`replayPolicy` and `replayColumn` in `profile.ts` translate, at the layers, at the import and in
`agent.ts`, and nowhere else; the typecheck catches a fourth place that forgets, since the
column's word is not one `ReasoningReplay` accepts. The settings default is `all`, agent-core's.

`toolExecution` and `serverInstructions` are the two columns a spec has no field for, so they are
laid over in `resolveConfig` by hand rather than by the resolver, and they travel in an export
under this server's own extension, `extensions["com.cubicecho.task-server"]` (`SPEC_EXTENSION` in
`profile.ts`) — the format's place for what a host has a name for and it does not, and kept by
every reader where an unknown key under `tools` would be dropped on the way back in. The import
reads that one extension and drops every other, as before.

Beside the system prompt, the key is the one column that is not a plain override. A profile naming
a `baseUrl` of its own never inherits `settings.apiKey` or `$OPENAI_API_KEY` — it uses its own key
or `NO_KEY`, agent-core's constant for "there is no key here, do not fall through to the
environment". A credential issued for one endpoint has no business being posted to another. A
profile on the *same* endpoint inherits it like anything else. The rule is agent-core's
`resolveApiKey`, and "same" is `normalizeBaseUrl`'s: a trailing slash, the host's case and a
default port are the one server a key was issued for, and a path in another case is not.
agent-core caches a client per endpoint for the same reason: two profiles on two servers would
otherwise evict each other's connection pool on every request.

`mcpServerIds` is a jsonb array rather than a join table — there is nothing to say about the
pairing, it is written whole with its row, and a table would generate CRUD, permissions and
tools for it. Empty or absent is every enabled server. The scope is enforced in `mcp.call` as
well as in `tools()` and `catalog()`, and an out-of-scope tool is refused with the same words as
one that does not exist: a model that remembers a name from a wider run must not be taught to ask
again. Which *tools* of a server a task may use is deliberately not here — that belongs to a
router endpoint in front of them, where every app in the ecosystem gets the same answer, and
scope written twice is scope that disagrees.

Profiles are the operator's on both sides: they carry an endpoint, a key and the tool scope,
which is the settings row's own argument. `agentId` on a task stays readable, so an agent on
`/mcp` can see that a task runs on a profile without being able to read or choose one.

**A step on an ai-router agent is a thin client of it.** ai-router serves agents at `/v1`, the
agent's name as the model, and marks each on `GET /models` with `"agent_core": { "kind": "agent"
}`. `server/runner/remote-agent.ts` reads that mark once per endpoint, key and model — a copy of
min-agent's until agent-core reads it
([agent-core#238](https://github.com/cubicecho/agent-core/issues/238)), when the file goes — and
`runAgent` then runs the loop under `remoteAgent: true`. The agent keeps its own tools,
compaction, pruning, tool loading and context window, so no preselection, compaction model or
window lookup is asked of an endpoint that serves agents and no plain model. The sampling and the
system prompt are sent as for any step: the settings' and the profile's prompt becomes the
agent's `host` prompt part, and the task's and the step's an app part, `task`, after it.

Such a run reaches only the MCP servers its profile names, and **none where it names none** —
the one place an empty `mcpServerIds` is not every server, since every server this one dials
would otherwise reach the agent as tools of the app's. `configForTask` narrows the hook session
the same way, and `runAgent` checks again per step, for a step whose model is an agent on a
profile that is not. A server that is named reaches the agent as app tools, handed back to run
here through `mcp.call`.

What the agent did lives on the router. Its progress events are forwarded to the run's bus (each
carries its own `seq`), its own tool calls are added to the step's `toolCalls` from them, and
`run_steps.remoteRunId` keeps the router's run id, which the run page shows. A decision answered
in prose is read back on the settings row's own endpoint instead, and goes straight to `default`
when that is an agent too. The listing is asked on the run's signal, so a stop is a stop before
the first request as well. Known gaps: a stop ends this server's loop but not the router's run,
which an `Idempotency-Key` keeps alive until ai-router has a cancel
([ai-router#27](https://github.com/cubicecho/ai-router/issues/27)); and the silence watchdog
does not see the router's keep-alive comments
([agent-core#239](https://github.com/cubicecho/agent-core/issues/239)), so a router profile
wants a generous `requestTimeoutSeconds`.

**A profile leaves and arrives as an agent spec, and the columns are still the only copy.**
`agentSpec` writes one as a `cubicecho.agent/2` document and `importAgentSpec` reads one back,
with `agentSpecPreview` answering what the write would do, from the same three arguments and
without doing it. All three are in `server/graphql/agent-spec.ts`, and the parsing, the
redaction and the document's shape are agent-core's — `parseSpec`, `exportSpec` — not rewritten
here. A `cubicecho.agent/1` file, which is every export made before agent-core 7, is run through
`upgradeSpec` first rather than refused, and what the conversion lost is a warning beside the
parser's. The export is `agentLayer` with a name on it, so a file says what a run on the profile is
told and nothing a run is not; it carries no key, and `exportSpec` takes `env` and `headers` off
every bundled server. A secret written into a server's `args` or `url` still travels, since
cutting it would point the document at a different server; `agentSpecSecrets` answers where
agent-core's `findSpecSecrets` thinks one is — the place and the reason, never the value — and
the export button says it in a warning once the file is saved. It is a guess both ways, and a
warning rather than a refusal for that reason.

Four things about the import were decided rather than left, and each has a test in
`tests/agent-spec.test.ts`:

- **No column for the document.** A field maps onto the column `agentLayer` reads it from, an
  absent one lands on the inherit sentinel, and the rest is dropped. A key this server has no
  column for is therefore gone from the next export, which is accepted — what is not accepted is
  losing it quietly, so the preview lists every one under `dropped`. Storing the document beside
  the row would be the second copy of a profile that the settings merge was written to not have.
- **A bundled server is created only when it is named.** `createServers` is a list of slugs and
  defaults to none: a bundle is a command line somebody else wrote, and this host would spawn it.
  Unnamed, a slug in `tools.servers` means the server of that name already here. The dialog ticks
  the remote ones and leaves the stdio ones for a person to tick, on `createByDefault`, which the
  server computes so no second client has to re-derive the rule.
- **A named slug that is already a server here refuses the whole import.** Nothing is
  overwritten and nothing is renamed; the refusal names the slug, and unticking it is the way to
  use the row that exists. The write re-plans inside its transaction, so a refusal leaves no
  half — not the profile, not the first of two servers.
- **Narrowing never widens.** A slug that is not here is dropped with a warning. If that empties
  a list the document did have, the import is refused, because an empty `mcpServerIds` is every
  enabled server and a profile written to reach one would arrive reaching all of them. An
  explicit `servers: []` is refused for the same reason.

A created server goes through the checks every MCP server write does — `shapeProblems` in
`server/graphql/mcp-server.ts` and `hookProblems` in `server/runner/hooks.ts`, which
`vetMcpServer` calls too — so a server the form would refuse does not get in through a file.

All three fields are the operator's and none is in `TOOLS`: the document is the profile, and the
bundle beside it is both guarded tables in one answer. The preview is gated as the write is,
since it answers which slugs are servers here.

**An MCP prompt is expanded into a prompt box, not resolved at run time.**
`server/runner/mcp-prompts.ts` is the pool's `prompts()`, `expandPrompt()` and `complete()` with
each server's label put on the rows, and the web app's `McpPromptButton` sits beside the task
prompt and every step's. What the task stores is the
expanded text: readable on the page, editable afterwards, and unable to change under a working
task because a server's author rephrased their template. Prompts are the user-controlled half of
the protocol, so they reach a person as a menu item and never a run as a tool.

The rules are the pool's and are not restated here. `prompts()` asks only the servers whose
handshake declared `prompts` and reads each list to its last page; a server that fails to answer
is a server with none in the picker. `expandPrompt()` flattens the messages by `promptText` —
one verbatim, several with their roles in front, non-text named in brackets — and refuses a
server that offers no prompts with `unsupported`, which the resolver turns into an `UNSUPPORTED`
refusal the dialog shows, as it does for the resource preview. `mcpPromptCompletion` is the
pool's `complete()`: each argument in the picker is a free-text `Combobox` whose rows are what
the server suggests for the text typed so far, asked once typing pauses and only while the menu
is open, with the arguments above it as `context` so a server can narrow a later one by an
earlier one. A server that cannot complete answers none rather than an error. The search text
reaches the picker through `onSearchChange`, a local addition to the vendored `combobox.tsx`
until cubeui ships one — check a refresh did not drop it.

`mcpPrompts`, `mcpPrompt` and `mcpPromptCompletion` are the operator's, with `mcpStatus` and for
its reason — the listing is which servers this one dials and what each is for — and are
deliberately not in `TOOLS`. An agent writing a task through `/mcp` writes the prompt itself.

**An MCP resource is read into a prompt on every run, never stored as one.** The inverse of a
prompt: `{{resource:<slug>:<uri>}}` names data whose point is what it says now. The grammar is
`shared/resource-placeholder.ts`, read by the runner and written by the web app's
`McpResourceButton` (beside `McpPromptButton`, listing `mcpResources` and filling a template's
variables through `mcpResourceCompletion`, the pool's `complete()` with a `ref/resource`; the
template is expanded by the SDK's own `UriTemplate`, in `web/lib/resource-template.ts`, imported from
`@cubicecho/mcp-host/browser` because the package root reaches `node:http` and breaks the bundle). Both
fields are the operator's and not in `TOOLS`. The free-text blank with suggestions under it is
`web/components/completion-field.tsx`, shared by both pickers.

`server/runner/prompt-resources.ts` reads them as a step starts, inside `execute`'s `try` and
before the hooks, so a failure is the step's `error` and `beforeExchange` is told the prompt as sent.
Four decisions, each with a test in `tests/prompt-resources.test.ts`: a read goes through
`readResource` with the profile's `servers`, and a slug outside them is refused in the words of
a slug that is not there, as `call()` refuses a tool; a failed read fails the step before the
model is asked; each read is capped at `RESOURCE_MAX_CHARS` (40,000, fixed rather than a column)
with a notice when it cut; and `run_steps.resources` records each read and when, failed ones too,
but not the text. The text is fenced with agent-core's `untrusted` and the step's system prompt
gets `UNTRUSTED_PREFACE` — only a step that read something, so the others keep the prompt they
had. `renderPrompt` stays synchronous and takes the reads as a map; a resource does not set
`placed`, as `{{event}}` does not. Only the prompt as written is scanned: a placeholder in an
earlier step's output or a webhook body is passed on as text, since a read it could ask for is
a read a model or a sender could aim.

**A run's artifact is previewed from its server, fresh.** `mcpResource(serverId, uri)` is the
Outputs section's Preview on the runs page: `server/runner/mcp-resources.ts` calls the pool's
`readResource`, which checks the handshake declared `resources` and refuses with `unsupported`
otherwise, and the resolver turns that — and a server since removed or disabled — into an
`UNSUPPORTED` refusal a dialog can show. It is text only, capped at `PREVIEW_MAX_CHARS`: binary
parts are named with their type and size and never sent. Nothing is cached, so a doc edited since
the run reads as it is now, and the dialog shows the row's `lastModified` beside it so a person
can tell. It is the operator's, gated with `mcpPrompts` and not in `TOOLS`, because its argument
is any uri and it reads whatever a configured server will serve. Which of Open, Preview and Copy a
row gets is `web/lib/run-artifacts.ts`, and a `webUrl` is a link only when it parses as `http(s)`.

**An MCP server's hooks fire at a run's points, and a run is the session.** A row's `hooks` are
tool calls the pool makes on the host's behalf — a memory server's `recall` before a step and its
`remember` after — in the vocabulary min-agent and kanban_server fire them in, so one server's
documented config works on all three. `server/runner/hooks.ts` is the mapping: `{{session.id}}`
is the run id, each executed step is a turn (the task's own prompt is turn 0, and
`sessionStart` fires ahead of it), `sessionEnd` fires once the run's outcome is written, and
`sessionDelete` for a run deleted by hand, with its task, or by retention. `beforeCompact`
fires when a step's transcript is folded, which happens only on a compaction model.

`afterExchange` and `beforeCompact` are the two events the *loop* fires: `HookSession.loop` hands
`runAgentLoop` the run's hooks with `fire: [HookEvent.BeforeCompact, HookEvent.AfterExchange]`,
leaving out `sessionStart` and `beforeExchange`, which `before` gathers ahead of the request so the
context is on the question before the loop sees it. `question` is the step's prompt as written,
so a memory server files what was asked rather than what was recalled for it; `turnBase` is the
step's index, so `turn.index` is its place in the run; and `offset` is `HookStep.at`, the count of
messages the steps before it ended with, which `flow.ts` keeps from each step's `messageCount`. A
run keeps no transcript, so that lays the steps end to end as if it kept one, and a folded
message reaches a memory server under the uuid its `afterExchange` uses. The loop's `turn.messages`
is the step's whole exchange — the question, any text the model wrote beside its tool calls, and
the answer — each at its real position, tool results skipped but keeping their places.

Memory written before 7.20.0 is keyed differently. Until then `afterExchange` was a `notify` written
here, which told a step's prompt at `index * 2` and its answer at `index * 2 + 1` and nothing in
between; a step that called a tool now puts its answer further on, and the next step's question
after that. The positions are a message's place in the run either way, but a memory server
deduping on the uuid will not match a turn remembered before the change with the same turn
remembered after it. Accepted rather than worked around: the old scheme dropped what a model
said beside its calls, and with the loop's real positions a stride of two would put a tool-using
step's answer where the next step's question is.

The loop does not wait for `afterExchange`; it hands the promise back as `result.afterExchange`, and
`HookSession.after` keeps what failed on the step's row once the row is closed — closing writes
its notes whole, so an earlier append would be overwritten. An `afterExchange` note is therefore only
said on the stream as it lands, and a `beforeCompact` that fails is kept on `run_steps.hooks`
with the rest. A decision step whose answer could not be read back had still answered, so its
turn is told and kept as well. `{{vars.task.id}}` is the key for memory that should outlast one
run.

The host side is agent-core's: `gather` before a step, the loop's `afterExchange` after it, and
`withContext` putting
what was gathered on the step's question with this server's preface, which `hooks.ts` sets once
with `configureHooks` rather than passing at each call; the runner each of them is handed is
the pool's `hookRunner`, bound to the run's MCP scope. What stays here is the
mapping and the persistence — each hook that injected or failed leaves a note on
`run_steps.hooks`, and a failed `sessionEnd` on `runs.hooks`, since run events are gone a minute
later. `afterExchange` and `sessionEnd` are not awaited by the run; `sessionEnd` waits for the steps'
`afterExchange`s so a memory server hears them in order, and `hooksSettled()` is the test seam.

`hiddenTools` keeps a tool out of every run's listing and still callable by the row's hooks, and
both columns are checked on write in `vetMcpServer` with the pool's `validateHooks`: a
placeholder the event has no value for is a refusal on save, not a silent skip every step.

The rest of the row is checked there too, by the pool's `validateServerConfig` — a stdio server
with no command, a url that is not http, a slug that cannot namespace a tool. `fieldProblem` in
`web/lib/mcp-config.ts` asks the same function a field at a time, so the form and the write
cannot disagree. The check wants a whole row and an update is part of one, so the change is laid
over each row it lands on, and only what the write *introduces* is refused: a row saved before a
rule existed can still be disabled or repaired a column at a time. A pasted config is read by
the pool's `fromMcpServersJson` for the same reason — one reading of that JSON across every
host — which is why an SSE server is refused on paste
([agent-mcp-pool#103](https://github.com/cubicecho/agent-mcp-pool/issues/103)).
`tests/hooks.test.ts` reads what the stdio fixture was called with from `MCP_ECHO_CALL_LOG`,
because a hook's call never appears in a run's tool calls.

**The LLM call retries only before the model has spoken.** agent-core's `runTurn` owns that
rule, not the OpenAI SDK, whose own retries are off: once a chunk has arrived the turn is
unrepeatable, so a failure after that propagates. `requestTimeoutSeconds` is a silence watchdog
that rearms on every chunk, not a deadline on the request.

`agent.ts` sends no request of its own. It hands `runAgentLoop` the settings row with the step's
model laid over it, the pool's tools and catalogue, a `dispatch` that is `mcp.call` under the
profile's scope and the signal the loop hands it — dropped, a stop left the tool call running to
its end — and an `onEvent` that forwards to the run-event bus and copies notices to the
log. A retry and a capability downgrade both arrive as notices, because a watcher reading an
unexplained pause wants to be told either way. The step loop, the request body, the silence
watchdog and the endpoint's latched refusals were all written here once and are not to be
written here again — see [Future work](#future-work).

One of the loop's defaults is turned off and one narrowed, and both were decided rather than
left. `toolOrder: false` sends tools in the order the pool lists them: sorted by name, a tool
loaded on demand lands mid-array and moves every definition after it, where unsorted it is
appended and the prefix an endpoint cached still matches — and the pool's order is configuration
order, so there is no shuffle for a sort to undo. Reopen it with evidence that the order moves
between requests. `dedupeToolCalls` answers an identical repeat in one step once only for a
tool `mcp.readsOnly` vouches for, and leaves every other pair as two calls, since a counter or a
"next page" is meant to answer differently the second time and a trusted read is neither.

`parallel` is the operator's, as `settings.toolExecution` (and a profile's), and two writes run
together land in whichever order they finish — the results go back to the model in the order it
asked either way. This server cannot tell a tool that reads from one that writes, but the pool
can where an operator lets it: `mcp_servers.trustAnnotations` makes the pool believe that
server's `readOnlyHint`, and `auto` hands the loop
`(call) => mcp.readsOnly(call.name, { servers })` as the predicate, so consecutive trusted reads
run together and every other call is a barrier. Fail-closed is the pool's — an unknown, out-of-scope or untrusted tool is a write — so
`auto` over servers nobody vouched for is `sequential`. It is the default for a new install; the
migration that added it only moved the column's default, so a row written before it keeps the
`sequential` it had, and an upgrade turns no one's writes parallel. Trust is not bundled in an
agent spec: like `enabled` it is a judgement about this host, and a server arrives untrusted.
`tests/tool-execution.test.ts` reads the overlap off the fixture's own timing log, since nothing
on this side of the connection can see two calls in flight.

`serverInstructions` is on by default, as min-agent has always had it: what a server's
handshake says about using it goes in the system prompt, under agent-core's per-server budget.
It costs prompt tokens on every step, but the block is the same text on each, so past the first
request it is prefix the endpoint has cached; off is for a small window. And every step of a
run passes the run id as `session`, so on a llama.cpp server that reports slots the steps share
one, and the up to `maxConcurrentRuns` runs in flight stop evicting each other's prompt cache.
It has no setting — an endpoint without `/props` slots is simply not pinned — and the loop's
"pinned to slot" notice reaches the run stream with the rest.

Recovery is on: a call the model wrote into its reply as text — a
server whose parser misses the model's template streams it as content — is run as a call rather
than stored as the step's answer, and the watcher is told in a notice.
`firstTokenSeconds` is set to `requestTimeoutSeconds`, where the loop would otherwise give the
first token five times the silence it gives the rest. Tool preselection is the loop's
(`preselect: true`), on the tool-selection model or the step's own where that is blank, and it
is handed the prompt as written in `preselectQuery`: the hooks' context is already on
`messages`, and a preselector shown both picks tools for whatever memory recalled. The loop says
what it picked in a notice, which is what the watcher is told.

The catalogue in the system prompt does not mark what is loaded. It used to, and the loop
deliberately does not: the system prompt is then the same text on every step, so a load does not
cost the endpoint its cache of the whole transcript. A repeat load is answered "already loaded"
in the `load_tools` result instead.

**Some of what a request is refused over is the model's, not the endpoint's.** `strictSchemas`
and `usageInStream` are facts about a server and latch on its base URL. A ceiling spelled
`max_completion_tokens` and a temperature that is not ours to pick are facts about one *model*,
and they cannot latch on the endpoint: one key reaches every model a provider offers, so the
first turn on a chat model would otherwise stop a reasoning model on the same key ever being
sent the right spelling. agent-core keys those at `(baseUrl, model)`, and `runAgentLoop` builds
each attempt's `max_tokens` and `temperature` from what that model has refused. This server lets
an operator pick any name the endpoint lists, so it is one selection away from meeting both.
`reasoningEffort` is the third and goes unread here: there is no column for an effort to send.

**What was refused outlives the process.** agent-core holds those latches in memory, so each
restart paid one refused request per endpoint and model to learn them again.
`server/runner/capabilities.ts` imports `exportCapabilities`' snapshot on boot and writes it when
a run ends — compared first, so the write is as rare as the lesson rather than one per run, and
chained so two runs ending together do not race. It lives in `endpoint_capabilities`, a one-row
table that `exclude.tables` keeps out of the generated schema: it is the runner's cache, not
configuration, so it is no field on the settings type, no `/mcp` tool and no bytes in the
listing. The blob names endpoints by digest and carries no key. A snapshot `importCapabilities`
will not read — a version bump upstream — is logged and overwritten by the next save rather than
failing boot. A latch is believed for `CAPABILITY_MAX_AGE_MS`, a day from when the endpoint was
first met, and `expireCapabilities` sweeps on boot and before each save: a server upgraded behind
the same URL is otherwise sent the downgraded request for as long as the row keeps being saved.

**Three more of the loop's answers are taken rather than rebuilt.** A reply cut off at the
ceiling (`finish_reason: "length"`) is carried on, up to `MAX_CONTINUATIONS` times, instead of
being stored as the step's answer with its last sentence missing. A request the model cannot
read is refused before it is sent: `agent.ts` asks `contextLimitFor` what the model's window is
and hands it to the loop as `contextLength`, and the run fails with `ContextOverflow` and no
request made. The lookup takes the run's signal, so a stop ends it, and bounds itself — ten
seconds, or the request timeout where that is shorter — upstream rather than in a race written
here; an endpoint that will not say in time gets no guard, which is what every run had before. And a decision
step answered in prose is read back with `askJson` against a schema whose only field is an enum
of the step's arms, so the second opinion cannot name a case that does not exist.

**A step that fills its window clears its old tool results first.** That is the loop's `prune`
option, given `COMPACTION_DEFAULTS.compactAtShare` and `PRUNE_DEFAULTS.minShare` as its gate: past that share of a window the endpoint
reported, every result but the latest five is stubbed, behind a boundary that moves only when
the window fills again so a request between moves is the last one with its tail added. The fold
— when a compaction model is set — then plans from what is left, and the boundary moves again
after a fold, since the cache is already lost. A step is one question and a tool loop, and
agent-core folds inside one since 4.5: the question is kept, the oldest assistant/tool pairs after
it become a summary at the head, and the tail resumes at an assistant message.
`tests/compaction.test.ts` runs both end to end, and it is the only test that would notice a fold
or a prune that silently never happens — which is what the fold's wiring did for its first release. Both rewrite the prefix and cost the prompt cache,
which is why neither runs a little on every step, and a prune that would win back less than
`PRUNE_DEFAULTS.minShare` of the window is not done at all. It has no column: it makes no request, so there
is nothing for an operator to choose to pay for, and with no window known it is inert like the
fold.

**Run events are debugging output and are not persisted.** They live in an in-memory bus for a
minute after the run ends. Anything worth keeping goes in the run row.
A server's `server-log` events are the case in point: `dispatch` hands the pool `onLog:
report.log` at the row's `logLevel` (null is the server's own default — the pool's spelling, so
the row reaches it unmapped, and there is no row above it for an `inherit` to mean), and
`server-logs.ts` keeps what is `warning` or worse on `run_steps.serverLogs`, capped per step. A
sibling of `hooks` rather than more notes in it, since a hook note is what the host's own calls
did and these are what a server said during the model's. The pool ties a message to a call only
when it is the one request in flight on that connection, so a parallel call or a hook on the same
server goes unheard.
Logging is 2025-era only: the 2026-07-28 revision has no `logging/setLevel` and a server on it
sends the pool nothing, so `tests/server-logs.test.ts` holds the fixture to the 2025 handshake
(`MCP_ECHO_LEGACY`) and has one test for what a modern server leaves on a step, which is nothing.
An elicitation rides the same path and the same limit: the pool declares the capability
(`elicitation: true`, no pool-wide handler), `dispatch` hands each call an `onElicit` from
`elicitations.ts` that answers `decline` — a run is unattended, and `decline` is what lets a
server act on that — and the question is a notice on the stream and a note on
`run_steps.elicitations`, its own column because it is neither the host's call nor a server's
log but something the operator has to fix in the task. Waiting for a person on a watched run, or
a `waiting` status, were looked at in #107 and not taken.
What is kept of them is `runs.metrics`, agent-core's `runMetrics` over the run's events, which
`server/runner/metrics.ts` collects as the run emits them rather than reading back off the bus —
the bus caps a run's backlog and drops its oldest, which is exactly the tool calls a summary
counts.

agent-core calls a flow step an *exchange*: `runAgentLoop` is handed the step's name as
`exchange` and opens and closes it with `exchange` and `exchange-end` events of its own, so
`flow.ts` sends no boundary of its own — one would count every step twice in `runMetrics`.
`RunEvent` on the GraphQL side keeps this server's word: its `kind` says `step` and `step-end`,
and its `step` field is the event's `exchange`, so the `run_events` tool and the web stream read
as they always did.

**What a run made is the `resource_link`s its tools answered with, and nothing else.**
`dispatch` calls the pool with `links: true`, so the model reads the same text as before and the
loop collects the links beside it as the step's `artifacts`; `flow.ts` hands them to
`server/runner/artifacts.ts`, which writes `run_artifacts`. One row per `uri` per run: the loop
dedupes within a step, and a later step linking the same uri lands on the unique
`(runId, uri)` index and bumps `count`, with the latest `title` winning. A step that fails or is stopped after its tools wrote keeps
what they wrote too, read off the loop's failure (`failedRun(error).artifacts`): a write made
before the budget ran out was made. `webUrl` is the producing
server's `_meta["com.cubicecho/webUrl"]`, since MCP has no field for where a person views a
thing. Hook calls never reach `dispatch` and are not captured, and links marked for the model
alone are dropped by the pool. The table is history: `features` gives it no generated writes, it
goes with its run by cascade, reads are open to an agent, and it is not in `TOOLS`. No regexes
over result text, and no `record_artifact` tool — see #98 for why.

The task page's **Produced** is the same table across runs, and the generated list says it:
`TaskArtifacts` in `web/graphql/tasks.graphql` asks `runArtifacts` with `distinct: [uri]`, which
keeps the first row of each uri under `orderBy` *before* `limit`, so the latest per uri, newest
first, needs no hand-written field and no client-side dedupe. `tests/task-artifacts.test.ts` holds
that rule against a real database. The driver sorts the highest `priority` first, so a tie-break
takes the lower number. A row links to its run as `/runs?run=<id>`, which narrows the runs list
to that run and opens it. Stale links and retention are accepted, and written in `docs.ts`.

The **Artifacts** page (`/artifacts`) is the same list without the task: `Artifacts` in
`web/graphql/artifacts.graphql`, the same `distinct` and `orderBy`, under a `where` that
`web/lib/artifact-filters.ts` builds from a task and a time window, and
`tests/artifact-history.test.ts` runs that document against a real database. The window is on
`updatedAt`, the last time a run linked the document. A document two tasks linked is one row,
under whichever linked it last. Rows carry no `task` relation, so the name comes through
`run { task }`. `?task=<id>` opens it filtered, which is where Produced's "See all" goes. Every
list of artifacts is `ArtifactList` in `run-outputs.tsx`, which puts a row's facts on a line
under the uri rather than in `ListItem`'s `meta`: `meta` never shrinks, and beside three buttons
it left a phone's row no room for the title.

**Frontend:** shadcn primitives in `web/components/ui/` with no app logic; routes in
`web/routes/`; `@/` maps to `web/`. Every query goes through `request()` in `web/lib/gql.ts`
with a typed document — no raw `fetch` in a component — and every mutation invalidates the
query keys it affected.

**The shapes come from `@cubeui`, and they take parts rather than children.** `components.json`
registers `https://cubicecho.github.io/cubeui/r/{name}.json`, and `npx shadcn add @cubeui/<name>`
copies a shell into `web/components/` rewritten against the local aliases — there is no runtime
dependency, and an installed file is this repo's to edit. What is here: `PageLayout` (every
route's header, trail, action row and body), `DialogLayout` (title, body, `footerSlot` for a side
control and `footerActionsSlot` for cancel/confirm, and the unsaved-changes guard), `Section`,
`CardLayout`, `SplitLayout`, `LoadState` with `LoadError`, `Collapsible`, `CollapsibleRow`,
`List`, `StatTile`, `ConfirmButton`, `FormField`, `FieldRow`, `Combobox`, `PasswordInput`,
`ModelSelect`'s field wrapper, `CodeBlock`, `CopyButton` and `Markdown` — and, since the registry began shipping its own, every primitive under
`web/components/ui/`. **No cubeui component takes `children`** — the body is `contentSlot`, and
every other place an element goes is a prop ending in `Slot` (`actionSlot`, `emptySlot`,
`iconSlot`, `backSlot`, `controlSlot`…), which is what stops a shell from being subclassed
by nesting. A slot takes an element, never a bare string; words go in `title`, `description`,
`label` and `meta`. Never hand-write `mx-auto max-w-3xl` or a
`<header className="border-b px-6 py-4">`: that is `PageLayout` being re-derived, and the point
of taking the registry was to stop having four of them.

**`Button` takes no children either.** The words are `content`, the glyph is `iconSlot` — passed
bare, the button sizes it — and a button that is a link takes `linkSlot={<Link to="…" />}` where
it used to take `asChild`. An icon size (`icon`, `icon-sm`…) does not typecheck without an
`aria-label`, which is the job `ActionButton`'s required `label` did before that component was
folded into this one. `hint` is the one tooltip, and with it `disabled` becomes `aria-disabled`,
so the reason a control is off can still be hovered and tabbed to; a bare `title` on a disabled
button reaches nobody. `type` defaults to `button`, so a row action inside a `<form>` does not
submit it. `ConfirmButton` is a `Button` with `title`, `description` and `onConfirm` in place of
`onClick`.

**A button's variant says what pressing it does.** `positive` makes or keeps something — the
New buttons (New task, New server, New profile) and every `form.SubmitButton` but the run
dialog's, which starts a run rather than keeping anything; `info-outline` adds a row to what is
already open (Add, Add step, Add case); `destructive-outline` deletes or
removes, `ConfirmButton` included; `outline` is everything quiet — Cancel, a row's edit and play
icons, Test connection, Import. `default` is for the one emphasis nothing else names. `ghost`,
`link` and `secondary` are not picked here: the first two exist for porting, and the third is
for an icon inside a field's own border.

**Icons come from `@/components/ui/icons`, and the rest straight from `lucide-react`.** The
registry ships a set and its own controls draw from it, so a glyph in the set is imported from
there and is the same `Trash2` a shell draws (`Bot`, `Zap` and lucide's `History`, which the set
calls `RotateCcwClock`, are in it now). One outside it (`ClipboardPaste`, `FileUp`) is
imported from `lucide-react` directly — there is no local wrapper file, which is for apps that
render off the DOM.

**The shell is cubeui's `Sidebar`, and the links are `createLink` over its rows.**
`app-shell.tsx` hands `SidebarLayout` a `Sidebar` of `SidebarItem`s and, for under `md`, the
same list as `AppBarItem`s in `navSlot` — the sidebar is hidden there and the bar takes its
place, which is why `NAV` is one array read twice. Settings sits apart from it in the
sidebar's `footerSlot`, as telos keeps it, and is the bar's last icon; Agents and MCP servers
are not places of their own but tabs of Settings (`/settings/agents`, `/settings/servers`, the
old paths redirecting), in the one row with the settings row's own panels — never a second row of
tabs under the first. `SettingsTabsRoot` wraps each page so the list in its `headerContentSlot`
and the panels in its body are one set of tabs. Neither row
knows a router: TanStack's `createLink` wraps each, so `to` is typed against the route tree and
`active` is this file's to say.

**A toast is `useToast()`, and it is a hook.** `ToastProvider` wraps the app in `main.tsx`;
`const toast = useToast()` gives `toast(message, tone?)`, where the tone defaults to `error` and
a success says `"positive"`. The query client is made inside the provider for that reason — its
`MutationCache.onError` is where every failed mutation is said, and it needs the hook. There is
no imperative `toast.success` to import, so nothing outside a component or a hook can raise one.

`DialogLayout`'s `footerActionsSlot` takes a function, and every dialog here uses that form: it
is handed the dialog's own `close`, which is the one Escape, the overlay and the X go through, so
`hasUnsavedChanges` asks on the way out of Cancel too
([cubeui#2](https://github.com/cubicecho/cubeui/issues/2)). Wired straight to the caller's
`onClose` — which is what all three did — Cancel was the fourth way out of a dialog and the only
one that skipped the ask, which is also the one people click.

**A choice from a list is `Combobox`, and it takes `options`.** The primitive at
`@/components/ui/select` takes seven parts to assemble; the control at `@/components/combobox`
takes a list — `SelectEntry` from `@/lib/select-options`: `{ value, label }`, plus
`{ separator: true }` for a rule and `group` for a heading
([cubeui#5](https://github.com/cubicecho/cubeui/issues/5),
[#10](https://github.com/cubicecho/cubeui/issues/10)) — and spreads the rest of its props onto the
trigger. That is what `FormField`'s function form hands a control, so it drops into one without a
wrapper. `multiple` makes it the many-of-a-list control, chips on the trigger and a Clear in the
menu; the local `OptionSelect`, `MultiSelect` and `MultiSelectField` it replaced are gone, so do
not reinstall them. The runs filter bar and the step editor's "Sees" are on it. So is `ModelSelect`, which fetches `/models` when the menu opens
and says "Loading…" or the endpoint's error in it: `onOpenChange` is how it hears the opening, and
a `{ note }` entry is a row that is not a choice — hidden from the listbox and announced from a
status region beside the trigger, rather than a disabled option the keyboard walks onto
([cubeui#37](https://github.com/cubicecho/cubeui/issues/37)). An option's `className` is the
row's, which is how a model id is `font-mono`.

**Updating is `npx shadcn add -o @cubeui/<name>`, and it is a refresh of the whole set.** An
item brings every primitive it draws with, so one control taken alone leaves the rest of
`web/components/ui/` a version behind it; name every installed item in one command. The
primitives are cubeui's own now, compiled from its React Native sources, each with a `*-base.ts`
beside it — there is no shadcn copy left to put back, and all of them import `cn` from
`@/lib/utils`. `cubeui-tokens.css` and `cubeui-reset.css` land beside `components.json` and are
generated: `web/index.css` imports the first straight after `tailwindcss`, and it is the palette
— this app defines no colours of its own, and a colour a component names (`neutral`, `hover`,
`info`, `positive`…) exists nowhere else. Three things to check afterwards. The CLI rewrites
dependency ranges to what an item declares, and one of them pins `@types/react-dom` a minor
behind `@types/react` (`~19.2.0`) on every refresh; read the `package.json` diff and put the
caret back. And the linter is off for
`web/components/ui/**` in `biome.json` for the reason it is off upstream — the files are vendored,
and which of Biome's rules an update trips is not this repo's question to answer per rule.
And `-o` overwrites local edits to a shell without asking — `PageLayout`'s `gap-4 py-4` on the
body was lost to a refresh once, before it moved upstream — so read the diff of every file under
`web/components/` the command touched.

**App code names the meaning tokens, not shadcn's.** `primary`, `destructive`, `accent`,
`muted`, `card` and `ring` are aliases the registry keeps so `web/components/ui/` reads the way
shadcn wrote it, and they stay there. Outside it a colour says what it is: `text-foreground/60`
for muted text (muted is an opacity, `/10` to `/90`, not a colour), `negative` for an error,
`hover`, `active` for a focus ring, `secondary` for a raised surface, and `positive`, `warning`
and `info` for state. A chosen card is ringed with `border-active`, not filled. `Badge` is the one
exception: its variant is still called `destructive`.

**A copy is `CopyButton`, and it says its own failure through `onError`.** It falls back to
`execCommand` where `navigator.clipboard` is missing, which is every plain-http LAN address this
server is likely reached on, and passes `onError` a toast rather than claiming a copy that did
not happen. It takes no `disabled` and no `hint`, so a copy that has nothing to copy yet is a
disabled `Button` with the `Copy` glyph in its place (`trigger-editor.tsx`).

**Forms are `@tanstack/react-form`, through `web/components/app-form.tsx`.** Every field is one
line, taking the form and the name — `<InputField form={form} name="name" label="Name" required
validators={…} />` — and the error lands under the input as it is typed rather than as a toast on
the way out. `name` is checked against the store, so a renamed field is a build error. That is the
form to write: `form.AppField` with a render prop is the escape hatch for a field that has to read
a sibling, and there is none of it in this app. The bound controls are `InputField`, `NumberField`,
`TextareaField`, `SelectField`, `ComboboxField` (`multiple` for a list of ids), `CheckboxField`
and `SwitchField` from `app-form.tsx`, plus `ModelSelectField`, `PasswordField` and
`RadioGroupField` from their own files,
used exactly the same way.

Nothing at a call site writes `id`, `aria-describedby`, `aria-invalid`, or a `disabled` that
re-derives `canSubmit`/`isSubmitting` — `FormField` and `SubmitButton` own those. `SubmitButton`'s
own `disabled` is OR-ed with the store's two, so it can only tighten. The two edit dialogs pass
`requireChanges`, which adds the store's `isDefaultValue`, because a form that holds what it
opened with has nothing to save. The run dialog does not — replaying the body already in the box
is the whole feature. A `NumberField` over an integer column takes `integer`, which stores a
fraction as `null`, so its validator says "whole number" rather than "number". A dialog
passes `() => !form.state.isDefaultValue` to `DialogLayout`'s `hasUnsavedChanges`: a function, so
it is read at the click and subscribes to nothing, and `isDefaultValue` rather than `isDirty`,
which stays true for a field typed into and back out of and so asks about edits that are gone.

One thing the driver cannot do: it types a field's `name` by walking the whole store's shape,
with no depth limit, so a value that contains itself is `TS2589` — reported at the *first* field
in the form, not at the recursive one. `task-edit.tsx` holds the flow as `unknown` for that
reason (a step has branches, and a branch has steps) and casts at the two places it is read.

**A `where` a person assembles goes in `web/lib/`, not in the route.** `run-filters.ts` builds
the runs page's filter, and `tests/run-history.test.ts` runs what it builds — with the printed
`RunsDocument`, so the test cannot drift from the query the browser sends — against a real
database. The shape typechecks either way; whether an escaped `%`, an enum `eq` and an `OR`
across a relation mean what the controls above the list say they mean is a question about SQL,
and the `@` alias is in `vitest.config.ts` so a server test can ask it. A filter built inside a
`.tsx` is a filter nothing can test.

The same goes for a rule a page draws conclusions from. `task-health.ts` decides which of seven
heaps a task is in for the status page, and `tests/status.test.ts` seeds a task per answer and
asks that function what the browser asks it. Whether a skipped row older than the last run means
the task is still falling behind is a question with a right answer, and it is not one a
screenshot settles.

## Code style

- Biome-enforced: double quotes, semicolons, trailing commas, 2-space indent, 100 line width,
  `import type` for type-only imports, imports organised on save
- Files `kebab-case.ts(x)`; components `PascalCase`; vars and functions `camelCase`; true
  constants `SCREAMING_SNAKE_CASE`
- Prefix an unused parameter with `_`; `unknown` over `any`, which is an error
- Every `if`, `else`, `for` and `while` body is braced, one-liners included — Biome's
  `useBlockStatements`, an error. It is off for the cubeui shells listed in `biome.json`, which
  are vendored and arrive unbraced; a shell installed later goes on that list
- Comments explain why, not what. A comment that restates the line below it is noise
- Tests are `tests/*.test.ts`, flat Vitest `test`/`expect` with a sentence for a title that says
  what holds ("a blanked saved trigger is refused"), against a temp `TASK_SERVER_DATA_DIR` — no mocks of the database, and MCP tests drive a real stdio fixture. `tests/fixtures/mcp-echo.mjs` is built on `@cubicecho/mcp-host` and serves both protocol eras (the pool settles on the modern one); `MCP_ECHO_LEGACY` in its env holds it to the 2025 handshake. `/mcp` is tested on both eras with `BOTH_ERAS` from `@cubicecho/mcp-host/testing`

## Git

- Use **Conventional Commits**, always: `feat:`, `fix:`, `perf:`, `refactor:`, `docs:`,
  `test:`, `build:`, `ci:`, `chore:`, with an optional scope (`feat(web): …`) and breaking
  changes via `!` or a `BREAKING CHANGE:` footer. semantic-release derives the version and the
  Docker image tags from these on `main`, so a `feat:` or `fix:` is what makes a release happen
  and anything else ships nothing
- Subject in the imperative, lowercase after the colon, no trailing period. The body says why,
  wrapped at 80
- Run `npm run lint`, `npm run typecheck` and `npm test` before every commit
- Branch for the work; `main` is what CI and release watch
- **Never rebase — merge.** To bring `main` into a branch, `git merge origin/main`. Rebasing
  rewrites commits other checkouts and worktrees may already have, and this repo is worked on
  from several at once; a merge commit records what actually happened instead

## CI / release

- `.github/workflows/ci.yml` — biome, typecheck, vitest, build; plus a job that builds the
  Docker image, boots it, and waits for it to answer a GraphQL query, and one that does the
  same for the headless image (`--target runtime-headless`) and checks its 404s, introspection
  and CORS
- `.github/workflows/release.yml` — after CI passes on `main`, semantic-release cuts the
  release and one build pushes `latest` and the version to `ghcr.io/<owner>/<repo>` and
  `<user>/task-server` on Docker Hub; a second, after it, pushes the headless image to the
  same places as `latest-headless` and `<version>-headless`. GHCR uses the built-in `GITHUB_TOKEN` and needs no
  setup. Docker Hub is optional: `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` come from the
  organisation's shared secrets, and when they are absent those tags and the login are
  skipped rather than failing the release. Note that an organisation secret on the free
  plan reaches public repositories only. A `workflow_dispatch` with a version publishes
  the images without cutting a release

## Future work

Before proposing a library, a search feature, an audit log, or client-side form validation,
read [`future-libs-architecture.md`](future-libs-architecture.md). It is the standing answer to
"would this help here?" for the libraries next door — what each would buy this server, what
blocks it, and what would have to be true first. Five were looked at and ruled out with
reasons, so a proposal that reopens one of those needs to answer the reason rather than restate
the idea. Findings age: correct the file when one stops being true.

## Finding code

Prefer an LSP (definitions, references) over grep when navigating.
