# task-server

**[cubicecho.github.io/task_server](https://cubicecho.github.io/task_server/)** — the one-page
version of this file.

Scheduled AI tasks. You write a prompt, attach a cron trigger, and the server runs it against
an OpenAI-compatible model with your MCP servers' tools attached — keeping the output of every
run.

It is the shape of min-agent with the chat taken out: there is no conversation here, only
tasks that fire on their own.

## Quick start

```sh
git clone git@github.com:cubicecho/task_server.git
cd task_server
npm install
npm run dev        # express on :8787, vite on :3000
```

Open <http://localhost:3000>, go to **Settings**, point *Base URL* at any OpenAI-compatible
server (Ollama `http://localhost:11434/v1`, LM Studio `http://localhost:1234/v1`, OpenAI,
OpenRouter), pick a model, and save. Then create a task, give it a cron expression, and hit
**Run now** to try it without waiting for the clock.

The database is postgres, and with nothing configured it is an embedded one — PGlite, running
in the server's own process against `data/`. Nothing to install, nothing to start, and the
tables are created on first boot; see **Postgres**. Copy `.env.example` to `.env` if you want
to move the port, point at a postgres server, or supply the API key from the environment
instead of the UI.

## The model

- **task** — a name, a prompt, an optional model of its own and a system prompt that adds to
  the settings' (or replaces it, with **Replace the prompts below**). The prompt is the first
  thing that runs; anything after it is the task's flow.
- **step** — one node of that flow: its own prompt, optional model, a system prompt that adds
  to the task's (or replaces every layer below it), and how
  much of the run so far it is shown. A `decision` step also carries the cases it may choose
  between, and the steps that hang under each of them. See **Flows**.
- **trigger** — what starts a task. `kind: cron` fires on a schedule; `kind: event` fires when
  a `POST` arrives at `/webhooks/<its event id>` — see **Webhooks**.
- **run** — one execution: status, timings, output or error, which tools were called, tokens.
  A run in flight can be called off from either the Runs or the Tasks page (`stopTask`), which
  aborts the model request and any tool call it is waiting on — the MCP server is sent the
  protocol's cancellation — and finishes the run as `stopped`, neither a success nor a failure.
  Neither the run nor its task can be deleted while it is going: both deletes are refused
  server-side until it has stopped. Expanding a running run on the **Runs** page shows it
  happening — see below.
- **run step** — what one step of the flow actually did on one run: its status, output, tools
  and tokens, and for a decision the arm it took. A step stopped or failed mid-answer keeps what
  the model had said by then as its output. This is the record of the path a run took,
  and it survives the step being edited or deleted afterwards.
- **mcp server** — a stdio or http MCP server whose tools every run can reach, exposed to the
  model as `slug__tool-name`. The **MCP servers** page takes a `.mcp.json`-shaped paste and
  will dial a config (`testMcpServer`) to list its tools before you save it. A server that also
  offers prompt templates puts them behind a picker next to every prompt box — see
  **MCP prompts**.
- **agent profile** — a named set of overrides for that settings row, which a task can be
  pointed at: its own endpoint and key, model, ceilings, and which MCP servers a run on it may
  reach, plus a system prompt that adds to the settings' one. Everything left blank comes from
  settings, so a server with no profiles runs exactly as one that never had them. See **Agent
  profiles**.
- **settings** — a single row: base URL, key, default model and system prompt, token and
  temperature limits, the cap on tool iterations per run, how MCP tools are discovered and
  called, and whether the model's thinking is sent back to it (see below).

## Agent profiles

One settings row is the right answer until it is not: a summariser that should run on a cheap
local model, a task that has to reach a hosted one, a nightly job that may spend an hour of
retries where the rest may not. A **profile** is that bundle, made once and pointed at by as many
tasks as want it — `tasks.agentId`, null on a task that runs on settings, which is every task
until somebody makes a profile.

A profile does not add a second thing the runner reads. `server/runner/profile.ts` lays it over
the settings row and hands the result to the run, so the agent loop, the flow and the LLM client
see one `Settings` object exactly as they always did.

Blank is inherit, and the sentinels differ by column because zero is a real answer for most of
them: `""` for a text column, `-1` for a number — zero retries, zero seconds of patience and zero
tokens all mean something — and the word `inherit` for tool discovery. The form on the **Agents**
page shows an inherited number as an empty box.

Two columns are not plain overrides. The system prompt is added after the settings' one, unless
**Replace the prompts below** is on beside it.

The other is the key. A profile that names a `baseUrl` of its own never inherits the server's
API key or `$OPENAI_API_KEY`: a credential issued for one endpoint has no business being posted
to another, and "I pointed a task at a friend's server and it sent my OpenAI key" is not a
mistake worth being able to make. Such a profile uses its own key or none, which is what a local
server wants anyway. A profile on the *same* endpoint inherits the key like everything else —
and the same endpoint is the same server, so `http://host/v1/` is `http://host/v1` with a slash
on it, not somewhere else. The key is write-only in both places — `setAgentApiKey` writes it,
and it is excluded from the `Agent` type, so it cannot be read back out of the API.

`mcpServerIds` is which MCP servers a run on the profile may reach, and an empty or absent list is
every enabled server. It is a scope, not a listing: a tool outside it is refused by
`mcp.call` as one that does not exist, so a model that remembers a name from a wider run does not
reach it either. Which *tools* of a server a task may use is deliberately not here — that is what
a router endpoint in front of them is for, and scope written twice is scope that disagrees.

Profiles are the operator's, on both sides of the API: a visiting agent on `/mcp` can see that a
task runs on one — `agentId` is a column like any other — but cannot read a profile, write one,
or point a task at a different one. They carry an endpoint, a key and the tool scope, which is
the settings row's own argument. See **Permissions**.

### A profile on an ai-router agent

Point a profile at an [ai-router](https://github.com/cubicecho/ai-router) — base URL
`http://<router>:3000/v1`, a workspace key, and an agent's name as the model — and its tasks run on
that agent. The model picker marks agents as **ai-router agent**. A step on one is a thin client of
it:

- The agent keeps its own tools, compaction and tool loading, so the profile's form leaves out
  tool discovery, the tool-picking model and the compaction model.
- **MCP servers left empty reach nothing**, not every server, as they would on a plain model. A
  server picked here is handed to the agent as one of this server's own tools, run here.
- The temperature and max tokens are sent as for any step. The system prompt is sent in two
  parts: the settings' and the profile's as the leading system message (the agent's `host`
  part), and the task's and the step's as a `task` part under `agent_core.prompt`.
- The agent's own tool calls are listed on the step, and the step shows the router's run id,
  which `GET /runs/<id>` on the router reads in full.
- A decision answered in prose is read back on the settings' own endpoint.
- **Stop** ends the run here, but the router's run carries on until ai-router can cancel one.

### Moving a profile between servers

**Export** on a profile's row saves it as `<name>.agent.json`, a `cubicecho.agent/2` document —
the format [`@cubicecho/agent-core`](https://github.com/cubicecho/agent-core) defines, so the
file is one any host on that library reads. It holds what the profile overrides and nothing it
inherits, the slugs of the MCP servers it is narrowed to, and those servers' configs in a
`bundle` beside it. It holds no API key, and the bundled servers come without their `env` and
`headers`. A secret written into a server's `args` or `url` does travel; the export warns where
it looks to be one, but the check is a guess, so read a file before sending it.

**Import** takes a pasted document or a chosen file and shows what it would do before anything
is saved: the profile, what was dropped and why, and each bundled server with the command it
would run or the url it would dial.

- A profile here is its columns. Anything the document says that has no column is listed under
  *Not kept*, and will not be in a later export.
- A bundled server is created only if its box is ticked — remote ones arrive ticked, a command
  to run on this machine does not. Created servers are enabled, and are checked like any server
  saved by hand.
- Ticking a server whose slug is already here refuses the import; untick it and the profile
  uses the one that exists. Nothing is overwritten.
- A server the profile is narrowed to that is not here is dropped with a warning. If that would
  leave none, the import is refused rather than saved: a profile with no servers listed reaches
  every one, which is the opposite of what the file said.
- The imported profile has no key. One that names an endpoint of its own sends none until a key
  is set on it.

Over the API these are `agentSpec(agentId:)`, `agentSpecPreview(document:, createServers:,
name:)` and `importAgentSpec` with the same three arguments. `createServers` is the slugs to
create and defaults to none. All three are the operator's, and none is a tool on `/mcp`.

## Flows

A task's prompt runs first. What follows it is a tree of steps, run depth-first and strictly in
order — the shape of Home Assistant's `choose`, with a model doing the choosing.

- An **agent step** is a full run of the agent loop: same tools, same iteration cap, its own
  prompt. Its answer joins the run's context and the next step sees it.
- A **decision step** is the same run, with one instruction appended: end with a line naming
  one of its cases. It can call tools to make up its mind — "check the last five emails, then
  say whether any of them report an error" is one step, not two. The arm it names runs next;
  the arms it did not name do not run at all. A decision that answers with nothing recognisable
  falls to its `default` arm if there is one, and fails the run if there is not — silently
  doing nothing is the worst possible thing to have to debug.

What a step is shown of the run so far is its `context`: `all` (default), `previous` — only the
step before it — or `none`. Where the prompt itself contains `{{previous}}` or
`{{steps.<name>}}`, the output goes exactly there and no preamble is added, so
`write {{previous}} to ~/notes/errors.md` puts the data where the sentence needs it.

`{{event}}` is the third of them and behaves differently: it is the body of the webhook that
started the run, pretty-printed, and it is not step context — so placing it says nothing about
where the earlier outputs go and does not suppress the preamble. A prompt may ask for both. In
a run no webhook started, or one whose body could not be read, it renders as
`(this run has no event payload)`. See **Webhooks**.

`{{resource:<server slug>:<uri>}}` is the fourth, and is read fresh as each step starts — see
**MCP resources**. Like `{{event}}`, it leaves the preamble standing.

`{{run.date}}` is the day the run stands for, as `YYYY-MM-DD`, and leaves the preamble standing
too. A cron firing is for the day it was due on in its trigger's timezone, a run started with a
day picked in the Run dialog (the calendar button on a task, or `runDate` on `runTask`) is for
that day, and anything else is for today. That is how a task that missed some days is caught
up, and the dialog does a range of them in one go: give "Through" as well as "Run as of" (or call
`backfillTask`) and it queues one run for each day in the range the task's enabled cron triggers
would have fired on — one a day however often the schedule fires, started oldest first, each
asked about its own day. They run side by side up to the run limit in Settings; untick "Run days
side by side" for a task whose days build on each other, and they go one at a time. Days that
already have a run that finished `ok` are left out unless you untick "Skip days that already
ran". A range ends today at the latest and covers at
most 366 days, and a task with no enabled cron trigger is refused: with no schedule there is no
day it would have run on, so it is caught up a day at a time.

To find out which days were missed first, press **Find missed runs** on a task (or ask
`missedRuns`). Give it a past period and it lists the days an enabled cron trigger was due on that
have no run, or only `skipped` ones; a day that ran and failed, or was run by hand, is not missed.
Looking starts nothing. From the list you can queue exactly those days (`runMissedRuns`), or close
it. The check reads the triggers as they are now, each in its own timezone and from when it was
created, so a schedule you have since edited, or a time the task was switched off, is not known
to it. Days older than **Keep runs for** are left out, since a deleted run looks like a missed
one; if you raised that setting recently, days already deleted under the old one can still be
listed.

Flows are capped at 64 executed steps and 8 levels of nesting per run, which is what stops a
mis-parented tree from running away. Edit one on a task's page, either as cards or as YAML —
the two are the same tree, and the text tab keeps step ids, so a round trip through it leaves
the run history attached. Over the API it is one mutation, `setTaskSteps(taskId:, steps:)`,
which validates and writes the whole tree in a single transaction and refuses while the task is
running.

That mutation takes the tree nested — a decision carries its arms in `branches` — while `steps`
reads it back flat, as rows carrying `parentId` and `branch`. The two are not each other's
inverse, and the gap has a sharp edge worth knowing about before you write a client: those two
columns are not input fields, so a read handed straight back is refused, and a read handed back
with the unrecognised keys stripped out is *accepted* and arrives entirely at the top level,
which leaves each decision holding its `cases` with nothing under them. Nothing on the server
can tell that apart from a flow that was meant to be flat, so the `set_task_steps` tool
description says it outright and `tests/mcp-endpoint.test.ts` pins that it still does.

## MCP prompts

A server's tools are the half of it a model drives. The other half is its **prompts** — the
author's own phrasing of the jobs their server is good at — and the protocol calls those
user-controlled: they are meant to reach a person as a menu item, not a model as a tool. So they
are offered where a person writes a prompt. Wherever there is a prompt box — the task's own, and
every step's in the flow editor — a **MCP prompt** button sits beside it when any connected
server offers one, lists what they have, asks for whatever arguments the template declares, and
puts the expansion in the box.

It lands as text, and that is the whole design. What the task saves is the expansion, not a
reference to the template: it is readable on the page, editable afterwards, and it cannot change
under a task that has been running fine for a month because the server's author rephrased it.
A template resolved at run time would be a prompt whose text nobody can read back off the task.
Insert appends after a blank line rather than replacing, since the half-written prompt in the
box is usually what sent somebody looking for a template.

`server/runner/mcp-prompts.ts` is the whole of the server side, and it is thin: the pool's
`prompts()`, `expandPrompt()` and `complete()` do the protocol work. Only the servers whose
handshake declared the `prompts` capability are asked, and each list is read to its last page. A
template answers with a list of messages; a picker takes one string. One message unwraps
verbatim, several are joined with their roles in front (`assistant: …`), and content that carries
no text at all — an image, a resource link — is named in square brackets rather than dropped,
because a gap where it was would read as a template that simply said less. That rule is the
pool's `promptText`, shared with every other host that puts a prompt in a box.

Each argument is a box you type into, with what the server suggests for it underneath — a server
that supports completion is asked once typing pauses, and is told the arguments above it, so it
can narrow a document by the folder already picked. A server that does not just offers nothing.

The three fields are `mcpPrompts`, `mcpPrompt(server:, name:, args:)` and
`mcpPromptCompletion(server:, name:, argument:, value:, context:)`, and all are the operator's,
alongside `mcpStatus`: the listing is which servers this one dials and what each of them is for. They are not on the `/mcp` surface. An agent writing a task through that endpoint
writes the prompt itself, which is the same text it would have got.

## MCP resources

A prompt is somebody's phrasing, and is copied in so that it cannot change under a working task.
A **resource** is the opposite case: it is data — a ragdown document of house rules, this week's
notes — and the point of naming it is to get what it says on the day. So a prompt names it with
a placeholder, `{{resource:<server slug>:<uri>}}`, and every run reads it again:

```text
Summarise what changed this week, in the house style:

{{resource:ragdown:ragdown://notes/weekly.md}}
```

The slug is in it as well as the uri because a uri's scheme is the server's own and says nothing
about which configured row serves it. Beside the **MCP prompt** button, an **MCP resource**
button lists what the connected servers serve, resources and resource templates both, fills a
template's variables with what the server suggests for each, and inserts the placeholder.

At run time, as each step starts and before its hooks, `server/runner/prompt-resources.ts` reads
every placeholder in that step's prompt — each distinct one once — and puts the text where it was
named, fenced in `<untrusted source="<slug>:<uri>">` with agent-core's `untrusted`, and the
fence's standing rule added to that step's system prompt. Only the prompt as written is scanned:
a placeholder that arrives in an earlier step's output, a webhook body or another resource stays
text, since nobody who wrote the task wrote it.

- **Scope.** A read is held to the run profile's MCP servers, as its tools are. A slug outside
  them fails the step in the same words as a slug nothing here has, so a task an agent wrote
  cannot learn which servers exist beyond its own.
- **A failed read fails the step**, with the reason, before the model is asked anything: a prompt
  missing its input is a different prompt.
- **Size.** Each placeholder is cut to 40,000 characters (`RESOURCE_MAX_CHARS`), head and tail
  kept around a marker, and the watcher is told in a notice when one was.
- **What is kept.** `run_steps.resources` records each read — the slug and uri, when, how many
  characters, whether it was cut, and why one failed — for the reason `runs.payload` is kept: the
  prompt the model saw depended on it. The text is not kept.

The picker's fields are `mcpResources` and `mcpResourceCompletion(server:, uri:, variable:,
value:, context:)`, the operator's like `mcpPrompts` and not on `/mcp`. An agent writing a task
there writes the placeholder itself; the field description of a task's and a step's `prompt`
says how.

## Watching a run

A run row is a before and an after. Everything in between — the thinking, the tool the model
reached for, the argument it got wrong — is what you need when a task misbehaves, and it is
gone by the time the row is written. So the runner streams its completions and reports what it
is doing as it does it: reasoning and reply tokens, each tool call with its arguments, each
result, the turn boundaries of the agent loop, and which flow step each of them happened in —
the live view groups by step the same way the finished run does.

Those events go to an in-memory bus (`@cubicecho/agent-core`) and out over a GraphQL
subscription, `runEvents(runId:)`, which yoga serves as SSE — the browser reads it with its own
`EventSource`, so the client needs no library for it. Expand a running run on the **Runs** page
to watch. A watcher that joins halfway through is replayed the run so far, so opening it late
reads the same as having watched from the start.

It is debugging output, not the record: nothing is persisted, nothing survives a restart, and a
finished run is forgotten a minute later. The row remains the lasting account of what happened.

### What a server said

An MCP server can log while it works, and when a tool call fails its log is usually the only
account of why. Each server row has a **log level** — `warning` by default, any of MCP's eight
from `debug` to `emergency`, or none for the server's own default — which the pool sends as
`logging/setLevel` when it connects, to a server that declared `logging`. What the server then
logs during a call arrives on the stream as a `server-log` event, drawn under the call it
belongs to.

This is a 2025-era feature. The 2026-07-28 revision deprecated MCP logging and has no
`logging/setLevel`, so a server the pool reaches on that revision sends nothing here and its
steps keep no server logs; one that only speaks the 2025 handshake is heard as before.

The stream is forgotten with the rest, so the part worth keeping is kept: whatever a server
logged at `warning` or worse goes on the step as `run_steps.serverLogs`, beside its hook notes,
up to twenty per step with one more entry counting what that dropped. The run's metrics count
every one of them, kept or not, as `serverWarnings` and `serverErrors`, which the run detail
shows on the **Metrics** panel.

A message is put down to a call by elimination, not by id: MCP's log notification names no
request, so the pool hears it as a call's only when that call is the one request in flight on
its connection. Two calls to one server at once — parallel tool execution, or a hook beside the
model's call — and neither is told; the messages go to the pool's general handler and reach no
run. The pool also caps what one call hears at fifty, with a summary for the rest.

### What a server asked

An MCP server can stop in the middle of a tool and ask the client for something — "which
folder?", "overwrite it?" — which MCP calls elicitation. A run has nobody to ask: it was started
by a schedule, a webhook, or a person who has since looked away. So task-server declares the
capability and answers every question **decline**, which tells the server there is no one to
ask, where a client that never offered would leave it to fail or guess.

Each question is said on the stream as a notice — `server echo asked: Which folder? (fields:
folder, overwrite) — declined: task-server runs unattended` — and kept on the step as
`run_steps.elicitations`, up to twenty, with the tool, the server's slug, its message and the
names of the fields its form asked for. The run detail shows them in a warning under the step:
the fields are the defaults the task needs and does not have, and the fix is to put them in the
prompt.

A question is tied to a call the way a log message is, by elimination, so one asked beside
another call to the same server, or during a hook or a resource read, reaches no handler. The
pool declines it all the same; it is only not noted.

A run's status is `running`, then one of `ok`, `error` or `stopped`. Two more are rows that have
not run: `queued` is a firing waiting for a free slot, which becomes `running` in that same row
when one comes back, and `skipped` never ran at all — a trigger that fired at a task that could
not start. Only `error` is a failure; the other four are outlined rather than coloured on the
**Runs** page for that reason.

A skipped row names the run that was in the way in `blockedBy`, and counts the firings it stands
for in `attempts`: a sender posting faster than the task runs meets the same wall over and over,
and each of those bumps the existing row rather than adding another. Three hundred rows saying
one thing would bury the runs you opened the page to read.

### How many at once

**Runs at once** in **Settings** (`maxConcurrentRuns`, four by default) is the ceiling across
every task, not per task. The per-task rule is separate and absolute: one run of a task at a
time, however much room is left. The ceiling exists because a run is a model call with every MCP
server's tools attached, and a dozen tasks whose crons share a minute will happily start twelve
of those at once — into one API key's rate limit, one machine's memory, and whatever the stdio
servers spawn. Zero lifts it, for a server where something else is doing the limiting.

A firing that arrives with no slot free waits: it is written down as a `queued` run, which starts
by itself in that same row the moment a slot comes back. Nothing about it has failed — every
slot is spoken for this minute and will not be the next — and the difference between a task that
ran late and a task that did not run is the whole of why the queue is there. One row per waiting
trigger, not per firing, so a sender posting every second at a full server does not build a queue
that takes an hour to drain; `attempts` counts the deliveries it stands for, and it runs once,
with the newest of their bodies. Deleting the row is how you call it off, and a task disabled
while its firing waited does not run — "stop firing this" honoured minutes late is not honouring
it.

A firing that meets *its own task* still running is a different fact, and is still turned away:
a `skipped` run saying so, with the run in the way as its `blockedBy`. The work is already in
flight, and queueing a second copy behind it is how a five-minute task ends up running twelve
times over an hour it was never meant to. So is a person or an agent pressing **Run now** at a
full server — they are asking for a run now and are told on the spot, rather than handed a row
that starts at some point they are not watching.

Both show on the **Runs** page, and **Status** keeps them apart: a refusal gathers the task under
**Turned away**, a firing still queued under **Waiting**. Waiting is not a fault — it says the
ceiling is low for what is pointed at this server, or that a task is slower than its schedule —
and it is worth seeing before the queue is where the work lives.

Each run also shows what started it — the cron expression, or the webhook path — where it still
has a trigger to point at. Nothing is shown when it does not, because deleting a trigger clears
the reference and a run started by hand is then indistinguishable from one whose reason has been
thrown away.

### Finding one again

Retention defaults to keeping every run forever, so the history outgrows a page of it quickly.
The **Runs** page filters by status, by task and by how far back to look, and searches the
output, the error and the task's name at once — the three places the thing you half remember
could have been written. It is `ilike` through the generated `where`, not an index: no column
was added and no library is involved, and the same filters were already there for anything else
that asks this schema a question.

The list grows a page at a time rather than paging by offset, because rows arrive at the top
while you read and an offset over a list being prepended to shows one run twice and skips
another. For the same reason the five-second poll runs only on the newest page unfiltered:
once you are searching or have loaded more, new rows would move what you are reading, and a
poll behind a search re-scans every run that was ever kept. **Refresh** is the way back to live.

The controls are the page's, but the question is the server's, so `web/lib/run-filters.ts`
holds the builder on its own and `tests/run-history.test.ts` puts what it builds — and the
document the browser sends, printed rather than retyped — against a real database. Whether an
escaped `%`, an enum `eq` and an `OR` across a relation mean what the controls say they mean is
a question about SQL, and nothing in the browser can answer it.

`/runs?run=<id>` narrows the list to that one run and opens it, which is what a link to a run
from elsewhere in the app is. The filter bar shows it as a **One run** chip, and taking the chip
off — or Clear — goes back to every run.

### What a task has made

A run's **Outputs** are the `resource_link`s its tool calls answered with. The task page adds
**Produced**: the same rows across every run the task has had, one per `uri`, newest first, with
a link to the run that last touched each — so a weekly task that rewrites one document shows it
once, not fifty-two times. It is the generated `runArtifacts` list with `distinct: [uri]`, which
keeps the newest row of each uri before the page is cut, so twenty rows are twenty documents.
`tests/task-artifacts.test.ts` asks it of a real database. **Artifacts** in the sidebar is the
same list across every task, filtered by task and by when a run last linked each document;
Produced's "See all" opens it on that task. Two things neither does:

- **A link can go stale.** A row is what the server said when the run linked it. A document
  moved or deleted on its server keeps its old link here; a move shows up as a new row under the
  new uri, and the old row stays.
- **It reaches back only as far as runs are kept.** An artifact goes with its run, so retention
  (below) prunes this list along with the history.

With several servers connected, tool definitions cost more per request than the task's own
prompt — they are mostly JSON Schema, and every one is sent on every turn. Settings offers two
discovery modes (`@cubicecho/agent-core`):

- **eager** — every definition on every request. Simple, and fine with a handful of tools.
- **on demand** — the system prompt carries a name-only catalogue and the model calls
  `load_tools` for the schemas it wants, which arrive on the turn after. Names cost roughly a
  fortieth of what the schemas do. Before the run starts, an optional small **tool-picking
  model** reads the same catalogue and guesses the tools the task needs; when it guesses well
  the first step opens with that shortlist alone — no catalogue, no `load_tools`, no extra
  round trip. A wrong guess only costs an unused definition for one run, and the model can
  still load whatever it actually wanted.

**Send thinking back to the model** (`reasoningReplay`, on settings and on a profile) says which
of a thinking model's replies carry their reasoning on the next request: **all turns**, the
default and agent-core's; **only during tool calls**, gpt-oss harmony's rule for a server that
renders whatever it is sent; or **never**. gpt-oss, DeepSeek, Qwen3.x and GLM read their earlier
reasoning between tool calls, and a transcript sent back as the endpoint first saw it keeps its
prompt cache valid. Never saves context on an endpoint that drops it anyway. The reasoning goes
back under the field it arrived in, and an endpoint that refuses it is latched and not sent it
again. In an exported agent spec it is `model.reasoningReplay`.

**Tool calls in one reply** (`toolExecution`, on settings and on a profile) is **reads
together** (`auto`, the default on a new install), **one at a time** or **all at once**. Reads
together runs a server's read-only tools side by side and every other call alone, in the order
the model asked — but only on a server whose row has **Believe this server's read-only and
idempotent hints** (`trustAnnotations`) on, since MCP calls a tool's own annotations untrusted.
Turn it on for a server you have read; on any other, reads together is one at a time. A trusted
read asked twice in one reply is also answered once. An install from before this setting keeps
the value it had.

**Give the model the servers' instructions** (`serverInstructions`, on by default; a profile
can say on, off or inherit) puts what each MCP server's handshake says about using it in the
system prompt, up to 1000 tokens a server. And every step of a run is sent with the run id as
its session: on a llama.cpp server that reports slots, the steps share one slot and its prompt
cache, and the run's stream says which.

MCP tool schemas are normalised before they reach the model (`@cubicecho/agent-core`):
llama.cpp-backed servers compile every tool into one grammar, so a single shape their
converter dislikes — a `type: ["string", "null"]`, a lookaround `pattern`, a bare type name
where a schema belongs — fails the whole request rather than the one tool. If the server still
reports a grammar failure, the advisory `pattern` and `format` keywords are dropped and the
call is retried once. Cloud providers accept all of it, so the retry never fires against them.

Disabling a task disables its triggers with it — the switch on the task is what a user reaches
for to make it stop.

## Is anything wrong

The **Status** page answers that and nothing else. It is seven tiles counting tasks, and a list
of the ones something is wrong with.

The words on the tiles are deliberately not the run statuses. `ok`, `error` and `stopped`
describe one run; what a person opening this page wants is what is true of the *task* now, and
three of the answers worth having are not run statuses at all:

- **Turned away** — a trigger fired while the task was still running, and nothing has run since.
  The firings in between were refused and left `skipped` rows, which is exactly what those rows
  are for. The tile counts the tasks; the row says how many deliveries the collision stands for.
  A webhook posted faster than its task runs looks perfectly healthy on the Tasks page, because
  its last run finished fine.
- **Waiting** — a firing found the server at its limit and is queued. Nothing has failed and
  nothing is lost, and the task is still behind by a delivery it has not run yet; the last run
  finished cleanly and says nothing about the one it owes.
- **Manual only** — enabled, and nothing arms it. It runs when you press play and not otherwise.
  This never fails and never appears in the run history, and on the Tasks page it is
  indistinguishable from a task that is working.

The other four are **Broken** (the last run errored), **Running**, **Off** (disabled), and
**Fine**. A task is in exactly one heap: collisions outrank everything, because a task that is
falling behind is nearly always also running, and ranking `running` first would hide every one
of them behind the fact that it is busy. `broken` outranks `off` for a related reason — turning
a task off is not the same as having fixed it. Only **Turned away** and **Broken** are listed
when no tile is picked, because only those two are something to fix; **Waiting** is the server
doing what it was told, reported so that a ceiling set too low does not go unnoticed.

Two things below the list are not about tasks at all. **Servers that did not connect** reads
`mcpStatus`, because an enabled MCP server that failed to connect means every run since went out
with fewer tools than its prompt was written for, and nothing else in the app says so without
opening the servers page. **Failures with nothing standing behind them** is the recent `error`
runs whose task has since run cleanly, or whose task is gone: the tiles cannot count those,
since the task now looks well, and a failure is worth seeing once even after something has
papered over it.

Which heap a task is in is decided in `web/lib/task-health.ts` rather than in the page, for the
reason [Finding one again](#finding-one-again) gives about the run filter: `tests/status.test.ts`
seeds a task per answer, runs the printed `StatusDocument` against a real database, and asks the
same function the browser asks. The case that earns the test is *recovered* — a task with a
skipped row older than its last run, which a rule that only asked whether a skipped row exists
would call behind when it has caught up.

## Layout

```
server/
  db/          drizzle schema and client; migrate.ts applies drizzle/ on boot
  graphql/     the schema: drizzle-graphql entities plus a few hand-written fields;
               permissions.ts says who may call what, applied to the schema itself;
               docs.ts is the one copy of what every column means
  runner/      the agent loop and the flow that drives it, over @cubicecho/agent-core
               and @cubicecho/agent-mcp-pool; llm.ts is the settings row, mcp.ts the pool
               wired to the mcp_servers table, profile.ts an agent profile laid over
               settings, mcp-prompts.ts the templates those servers offer a person,
               mcp-resources.ts a run's outputs read back for a preview
  scheduler/   node-cron, rebuilt from the triggers table on every relevant write;
               cleanup.ts prunes old runs hourly
  webhooks.ts  POST /webhooks/:id, which fires matching event triggers
  index.ts     express + yoga + the MCP endpoint + the webhook route + the built SPA
web/           vite + react + tanstack router/query/form + shadcn and @cubeui shells
               (status, tasks, runs, mcp servers, agents, settings)
  __generated__/  codegen output, gitignored — see GraphQL below
tests/         vitest
```

### The two packages under the runner

The endpoint-agnostic half of the agent loop is not here any more. It is
[`@cubicecho/agent-core`](https://github.com/cubicecho/agent-core) — the pooled OpenAI client,
the retry rules, one streamed turn read back into a message, the negotiation that answers an
endpoint — or one model on it — refusing part of a request, the tool-schema compatibility pass,
on-demand tool loading,
the one-shot side tasks and the run-event bus — and
[`@cubicecho/agent-mcp-pool`](https://github.com/cubicecho/agent-mcp-pool), which is the MCP
connection pool
that offers a run its tools as `<slug>__<tool name>`. Three servers had grown their own copies
of both and the copies had begun to disagree; this one now consumes them.

Neither package imports anything of this server's. agent-core takes the narrowest structural
config each function reads — an endpoint, a model, a tool policy — and the Drizzle `settings`
row satisfies all of them, which is why a task's agent profile still costs the loop no branch.
agent-mcp-pool takes a `load()` that returns the configured servers, and here that is a select
against `mcp_servers`.

The two do not depend on each other. agent-mcp-pool duplicates the one expression it wanted from
agent-core (`errorMessage`) and satisfies `CatalogServer` structurally instead of importing it, so
neither can drag in a second copy of the other. `openai` is a peer dependency of agent-core, and
therefore this server's single copy; agent-mcp-pool wanted it for one type position and declares
its own `ToolDefinition` instead, so proxying MCP no longer costs a consumer the whole SDK.

The pool's `tools()` takes one named object — `tools({ names, servers })` — since 2.0.0. Both
arguments were collections of strings in an order nothing could check, and the answer to a
transposition is an empty array, which is also the right answer for a run scoped to servers that
offer nothing: a swap compiled, connected, and offered its model no tools at all. `catalog` and
`call` stay positional, neither having two arguments that could be confused for each other.

## MCP hooks

A server row can carry `hooks`: tool calls made at points in a run rather than by the model. The
usual use is memory — recall before each step, remember after it:

```json
[
  { "id": "recall", "on": "beforeExchange", "tool": "recall",
    "args": { "query": "{{prompt}}", "scope": "{{vars.task.id}}" }, "inject": true, "maxTokens": 500 },
  { "id": "remember", "on": "afterExchange", "tool": "remember",
    "args": { "scope": "{{vars.task.id}}", "messages": "{{turn.messages}}" } }
]
```

| Event | When, in a run |
| --- | --- |
| `sessionStart` | Before the first step, alongside its `beforeExchange` |
| `beforeExchange` | Before each step that executes; `inject: true` puts the result ahead of its prompt |
| `afterExchange` | Once a step has its output (`{{reply}}`, `{{turn.messages}}`: the prompt, any text beside its tool calls, and the answer) |
| `beforeCompact` | When a step fills 75% of its window and the oldest of it is summarised (needs a compaction model) |
| `sessionEnd` | Once the run has finished (`{{status}}`: `ok`, `stopped` or `error`) |
| `sessionDelete` | When the run is deleted, by hand, with its task, or by retention |

`{{session.id}}` is the run id, so it changes every run; key memory that should outlast one on
`{{vars.task.id}}` (also `{{vars.task.name}}`, `{{vars.step.name}}`, `{{vars.trigger}}`).
`beforeCompact` fires when a step is compacted, which only happens with a compaction model set in
Settings.

Each message in `{{turn.messages}}` carries a uuid, `<run id>:<position>:<digest>`, where the
position is the message's place in the run as if its steps were one transcript laid end to end.
**Memory written before 7.20.0 is keyed differently:** a step's prompt and answer were then at
`2 × step` and `2 × step + 1`, with nothing said beside a tool call. A memory server that
dedupes on the uuid will not match a turn it stored before the upgrade with the same turn after
it. Injected context shares a 2000-token budget per
step. A hook that fails never fails the step — it leaves a note, shown under the step on the Runs
page. `hiddenTools` hides a server's tools from the model while its hooks can still call them.

## GraphQL

The API is generated from the Drizzle tables by
[`@vantreeseba/drizzle-graphql`](https://github.com/vantreeseba/drizzle-graphql), so a new
column is queryable as soon as it exists. Hand-written fields fill the gaps that CRUD cannot
express: `models`, `mcpStatus`, `schedule`, `runEvents`, `agentSpec`, `agentSpecSecrets` and
`agentSpecPreview` on the query side, `runTask`, `stopTask`, `reconnectMcp`, `setApiKey`,
`setAgentApiKey` and `importAgentSpec` on the mutation side.

- **`POST /graphql`** — the API, plus GraphiQL in a browser.
- **`/mcp`** — the same server offered to agents as MCP tools; see below. Not for the web app,
  which talks only GraphQL.

One schema, two doors, and one set of rules over both — see **Permissions**.

Out of the box, the only page that can call `/graphql` from a browser is the web app it serves,
on its own origin. Two things hold that: it sends no CORS headers unless `CORS_ORIGINS` names an
origin, and it answers a POST that is not `application/json` (or `application/graphql+json`) with
a 415, since a browser sends a form post to another origin without asking. `CORS_ORIGINS` is a
comma-separated list (`https://symphony.example,https://other.example`) of the pages that may
call it as well, such as a dashboard served from somewhere else. A listed origin is answered
without credentials, and an unlisted one gets no CORS headers at all. There is no login here,
so the door is the identity: a page on a listed origin is the operator, with every query and
mutation the operator has. List only pages you trust as you trust yourself. `*` lets every
origin in, which is what the default is closed to prevent; do not use it.
`/mcp` and `/webhooks` send no CORS headers either way.

Writes go through `onWrite` hooks that rebuild the cron schedule and reconcile the MCP pool, so
editing a trigger in the UI takes effect immediately.

`features.nestedWrites` is off, so the UI saves a task and its triggers as separate mutations.
A flow is written by `setTaskSteps` rather than a row at a time in any case — see **Flows**.

## Webhooks

A trigger with `kind: event` carries an `event` id, and that id is the whole of its address:

```sh
curl -X POST http://localhost:8787/webhooks/nightly-import
```

The route always answers `200`, whether or not anything was listening — a caller learns
nothing about what exists here from the status code. What it started, and what it would not,
come back in the body:

```json
{
  "ok": true,
  "event": "nightly-import",
  "dispatched": [{ "taskId": "...", "name": "Import", "runId": "..." }],
  "queued": [
    { "taskId": "...", "name": "Digest", "runId": "...", "reason": "4 runs already going, and the limit is 4" }
  ],
  "refused": [
    { "taskId": "...", "name": "Sync", "runId": "...", "reason": "task \"Sync\" is already running" }
  ]
}
```

A post fires every enabled `event` trigger on an enabled task whose `event` matches exactly,
and returns as soon as those runs are started — or written down as waiting — rather than
waiting for them to finish. Watch them on the **Runs** page like any other run.

A JSON body is the event's payload. It is handed to every task the post fires, kept on the run
row, shown under **Event payload** when you expand the run, and written into the prompt wherever
it says `{{event}}`:

```sh
curl -X POST http://localhost:8787/webhooks/nightly-import \
  -H 'content-type: application/json' -d '{"branch": "main"}'
```

```
Summarise what changed on {{event}} and write it to ~/notes/deploys.md
```

The server never looks inside it. A body is an argument to the event and never a condition of
it: one that is not JSON, is not declared as JSON, or is larger than 1 MB is a delivery with no
payload, not a failed delivery, and still answers `200` and still fires the task. A skipped or
queued run keeps the payload too — one is a delivery that started nothing and would otherwise
leave no trace of what was in it, the other is the body the run will be given when its turn
comes.

A `config` column on the trigger once held matching rules for exactly this — free-form JSON the
server would test a body against before firing. It was dropped rather than finished, because it
contradicts the line above: rules are the payload being a condition. While it existed an agent
could read its description, set rules on a trigger, and get no error and no effect.

### Running one by hand

A body is not only a sender's to provide. **Run again with this body** on an expanded run
replays the payload it was given, and pressing play on a task that has a webhook asks for one
first, prefilled with the last body that task saw. Both open the same box, and what is in it is
what the prompt reads as `{{event}}`.

The two things that fixes were the same thing from either end. A delivery that failed left its
body on the run row and nothing that could hand it back, so the only way to try a fix was to ask
the sender to send again — and a sender that fires on a merge does not oblige. A prompt with
`{{event}}` in it could not be tried at all before a sender existed: the first honest test of the
template was in production, or it was `curl` and a trigger id copied by hand.

A run started this way names no trigger. It is a hand-started run that happens to have a body,
and one that claimed the webhook it was copied from would put a delivery in the history that
nobody sent. Over GraphQL and `/mcp` it is the same argument — `runTask(taskId:, payload:)` —
so an agent can replay a failed delivery as well as read about it.

Only a task that actually started is in `dispatched`. The other two arrays are the deliveries
that arrived perfectly well and did not become a run there and then. A task already running is
the refusal worth expecting — anything that fires faster than it runs meets it routinely — and
it is named in `refused` with the reason. One that found the server at its limit is in `queued`
instead, and the distinction is not cosmetic: that one is going to run, in the row named here,
as soon as a slot comes back.

All three carry a `runId`, because all three are written down: a delivery that started nothing
now is recorded as a run of status **skipped** or **queued**, so it appears on the **Runs** page
next to the run it collided with rather than only in the server's log. That is the whole point
of it. A trigger that fires into a wall and a trigger that is broken look identical from the
outside, and only one of them is worth investigating.

The same is true of a cron tick that lands on a task still running from the last one, or on a
server with no slot free: it leaves a skipped run for the first and a queued one for the
second.

There is no signature, no secret, and no auth — the id is all there is, so pick one that is
not worth guessing if it matters. This is deliberate: the server is meant to sit somewhere you
already trust.

**Webhooks** on a task's edit page adds and removes them. **Add** generates an unguessable id
and shows the full URL to copy; **New id** replaces it, which is how a webhook is revoked — the
old address stops matching the moment the change is saved. The id is editable if you would
rather it read as something (`nightly-import`), at the cost of being guessable. A task can have
several, and several tasks can share one: a post fires all of them.

Every trigger, schedule and webhook alike, has its own switch beside it. Off is not deleted:
a silenced webhook keeps its id, so it can be armed again without the sender having to be
repointed, and a paused schedule is not one you have to remember to rebuild. The task's own
switch overrides all of them — disabling a task disables its triggers with it.

Both halves of a trigger are checked when it is written, over the UI or the API alike, because
either mistake produces the same thing — a row that looks armed and never runs. A cron
expression the scheduler cannot parse is refused, and so is an `event` trigger with no id.

## Retention

**Settings → Keep runs for** sets how many days of runs to keep. At `0`, the default, nothing
is ever deleted. Above zero, an hourly sweep — and one at boot — deletes runs that started
longer ago than that, along with their run steps. A run that is still going is never touched,
however old it is.

## MCP endpoint

`/mcp` serves this server's own API as MCP tools over Streamable HTTP, so another client —
Claude Code, Claude Desktop, anything that speaks MCP — can read and write tasks here without
going through the web app. In dev it is on the server's own port (`:8787`); vite proxies
`/graphql` alone.

```sh
claude mcp add --transport http tasks http://localhost:8787/mcp
```

Seventeen tools, chosen in `server/mcp-endpoint.ts` rather than projected from the whole schema:

- **read** — `tasks`, `steps`, `runs`, `run_steps`, `triggers`, `schedule`, `models`
- **write** — `create_task`, `update_task`, `delete_task`, and the same three for
  triggers, plus `set_task_steps` for a task's whole flow
- **run** — `run_task`, `stop_task`, `run_events`

Tool names are snake_case while the GraphQL fields they come from are camelCase: an MCP client
reads a tool name as a name, and snake_case is the convention it meets everywhere else. The
arguments and the fields in the answer are the schema's own, so they keep their spelling.

Six tools are marked `destructiveHint`: the two updates, `set_task_steps`, the two deletes, and
`stop_task`, which throws away whatever the run it aborts had done. The driver's own default
marks every mutation destructive, so creating a task would look the same to a client as dropping
one, and a client that stops to ask before a destructive call would spend that interruption in
the wrong place. `mutationHints: "byName"` reads the conventional `create`/`delete` prefixes off
the field name instead, which settles seven of the nine; `runTask` and `stopTask` are named after
neither and are corrected by hand.

`idempotentHint` follows from the same reading: the deletes land the same way twice, and so does
a second `stop_task`, which finds nothing in flight and says so. `run_task` does not, and that is
the one a client must not retry blind — running a task twice runs it twice.

The schema has forty-odd root fields, and the rest are left out on purpose: the settings row and
`setApiKey` (the server's own credentials are the operator's business, not a visiting agent's),
the MCP-server rows, the aggregates and group-bys, and every bulk mutation — `deleteTasks` with
no `where` empties the table, where `deleteTask` cannot. Each tool selects one level of
fields, so a listing of tasks does not drag every run's output along with it.

The whole listing is about 155 kB, which is worth saying because it very nearly was not. The
generated filters reach through relations — a task filtered by its runs, each run filtered back by
its task — which costs nothing in the SDL, where a type is named rather than written out. As the
JSON Schema a tool advertises, a driver that rebuilds each type per route has to spell that
recursion out at every level: `tasks` alone came to 2.8 MB and the seventeen together to 18 MB,
some four and a half million tokens of tool definitions handed over before a client can call
anything. graphql-mcp 1.0.1 builds each input type once and emits a `$ref` for the repeats,
which is what made the surface readable at all. A test keeps it that way.

Two later changes took it from ~379 kB to ~155 kB, and both came out of measuring what agents on
this surface actually send. Across a hundred logged calls the only operator any of them used was
`eq`. drizzle-graphql 12 stopped generating the ones that cannot mean anything for the column —
`startsWith` on a boolean, `ilike` on a timestamp, ordering on a two-member enum — which is ~94
kB here. graphql-mcp 2.9.0's `inputField` then pruned the relation filters out of the projection,
another ~130 kB: `where: { triggers: { some: { event: { eq: "…" } } } }` was a question worth
being able to ask, and no agent ever asked it, so on this surface it is asked from the trigger
end instead, where `taskId` is a column. The pruning is on the projection alone — the same schema
object serves the web app, which still has every one of them.

A nullable argument used to be advertised twice over — absent from `required`, and carrying an
explicit `null` branch as well — and on a surface that is mostly generated filter types the
second was about a fifth of the bytes. It is now dropped from the reads and kept on the writes.
That split is the only version of the trade that works: on a mutation input the branch is how a
caller clears a column, and it is also how a model says "this optional is absent" — `"cases":
null` beside the fields it did fill in is the ordinary thing to write, and turning that into a
validation error is a worse surface than a larger one. On a `where` or an `orderBy` an explicit
null means nothing at all. Dropping it everywhere was tried first, and reverted.

Each argument whose type is an input object also carries a literal JSON example in its
description, as of 2.6.0 — `shape: {"id":{"eq":"string"}}` for a filter, `{"id":{"direction":
"asc","priority":0}}` for an `orderBy`. That is aimed squarely at the failure this surface
actually has: in the A/B runs behind the `HINTS` table, every failed call was an argument shape
guessed from the argument's *name*, and the right answer was in the JSON Schema the whole time —
inside 400 kB that nothing reads. The prose is what gets read, so the shape goes in the prose.

Unknown fields in a tool's arguments are rejected rather than dropped, as of 1.0.2: a misspelled
key comes back as `Unrecognized key: "order"` instead of a success with that part of the request
quietly discarded, which is the correction an agent can act on.

`run_task` does not answer until the run is over, which for a real task is minutes. To watch one
meanwhile, poll `run_events(runId, afterSeq)` — the snapshot form of the subscription the Runs
page uses, with consecutive thinking and output tokens folded into one entry each. Pass the
`seq` of the last entry you read as `afterSeq` and you get what came after it, and nothing
twice.

It is stateless: each request builds its own server, so there is no session to keep alive and
a client can reconnect whenever it likes. It speaks both protocol eras on the one URL — a
2026-07-28 client per request, a 2025-era client without a session. The endpoint is mounted for
every method, not just `POST`, so the `GET` a 2025-era client uses to offer a notification
stream and the `DELETE` it uses to end a session are answered by the transport in JSON-RPC (a
`405` naming `POST`, since there is no stream or session to give) rather than by Express's 404
page.

No CORS headers, deliberately: this server has no authentication, so anyone who can reach the
port can drive it, and there is no reason to also let a web page from another origin do so.

### The surface that was measured against this one

A spike put a second endpoint beside this one, `/mcp-docs`, built from hand-written GraphQL
operations rather than projected root fields: the tool was the operation, its arguments were the
operation's flat named variables, and its description was the comment block above it. Sixteen
tools in ~25 kB, against seventeen in ~155 kB here, and ~60% of those bytes prose an agent reads
rather than schema it skims, against ~9% on this one.

Fifteen isolated agents — five errands across three surfaces, each with its own fixture server
and database, writes verified against the tables rather than taken on the agent's word — got
5/5 errands right on every surface, with no failed calls on any of them. So the smaller listing
bought no accuracy that this one did not already have, and it cost a curated API: a new column
is unreachable until somebody writes a document asking for it, and every document is a file to
keep in step with the schema. The generated surface is what stayed.

What the spike did leave behind is here rather than there. The listing went from ~379 kB to
~155 kB on two upstream changes filed off those runs, both above, and the reads gave up their
null branches. Across a hundred logged calls the only filter operator any agent sent was `eq`,
which is the finding both of those act on.

## Network discovery

Other tools can find `/mcp` without being told its address, and this server can find the MCP
servers on its network, both through
[`@cubicecho/mcp-discovery`](https://github.com/cubicecho/mcp-discovery).

**What is served, always.** An AI Catalog at `/.well-known/ai-catalog.json` lists one MCP Server
Card, at `/mcp/server-card`. The card is named `io.github.cubicecho.task-server.<host>/tasks`,
after the machine's hostname, so two task servers on one network stay apart, and it names `/mcp`
at whatever address the client used. Both are public and mounted ahead of everything else; there
is no authentication here, so the card asks a client for no header.

**Announcing, off by default** (Settings → Server → Local network, or `lanAdvertise` on the
settings row). The server announces itself over mDNS as an `_mcp._tcp` service named
`Task Server on <host>`, after it is listening, and says goodbye on shutdown. It is off by default
because an announcement tells every machine on the LAN where an unauthenticated door is.

**Looking, off by default** (`lanDiscovery`). The server watches the network for other MCP
servers' announcements, reads each host's catalog and card, and lists what it found under
**On your network** on the MCP servers page (the `lanMcpServers` query). **Add** opens the usual
new-server form, started as an `http` server at the found URL with a free slug and an empty value
for each header the card says it needs, usually `Authorization`. Nothing is ever added on its own:
mDNS and cards are unauthenticated, anything on the LAN can announce any name and any URL, and a
server added here hands its tools to every run. Its own announcement is skipped, and a found
server that a configured `http` server already points at is not offered again.

Both switches take effect at once, without a restart. mDNS needs multicast, which Docker's default
bridge network drops: in a container, run with `network_mode: host` (see `docker-compose.yml`)
for either to reach the LAN.

## Permissions

`TOOLS` above is a listing, not a lock. The eighteen tools are what a visiting agent is *told
about* — the settings row, the MCP server rows and every bulk write were left out of it on
purpose — but both endpoints are one schema in one process, so nothing about that list decided
what an agent could *reach*. `server/graphql/permissions.ts` is that decision, written once with
[`@vantreeseba/graphql-casl`](https://github.com/cubicecho/graphql-casl) and applied to the
schema itself rather than to either endpoint, which is what makes it true of both.

There are no accounts and there is no token. What there is instead is two doors used by two
different kinds of thing: `/mcp` is where agents call in and `/graphql` is where the web app
does, and each says which it is when it builds the context. A request with no context at all —
a test calling `graphql()`, this server executing its own schema in process — is the operator.

The operator may do anything; the web app is the whole of the API. An agent writes and runs
tasks: it makes them, edits their flows with `setTaskSteps`, schedules them, starts and stops
them, and reads what happened. Four things it may not touch:

- **The settings row.** The operator's account of their own server — endpoint, model, key.
  `setApiKey` writes a credential, and an agent that could repoint `baseUrl` would have
  redirected every future run to a server of its choosing. Guarded in all four of the ways a
  generated schema offers a table, because `settingsGroupBy(groupBy: [baseUrl])` answers with the
  same values under a different heading.
- **The MCP server rows.** `env` and `headers` on one of those are credentials in all but name,
  and `testMcpServer` spawns whatever stdio command it is handed, so it is arbitrary execution on
  this host for anyone who reaches it. `mcpStatus` and `mcpPrompts` are the same list answered
  from the live pool, carrying no credentials but saying just as plainly what this server dials.
  `mcpResource` reads back whatever uri a configured server will serve, so it is shut with them,
  and so are `mcpResources` and `mcpResourceCompletion`, the resource picker's listing.
- **The agent profiles.** The settings row again in miniature, one per profile: an endpoint, a
  key, and which MCP servers a task on it may reach. An agent that could write one could point a
  task at a model of its choosing and hand it every tool this server has. A task still carries
  its `agentId`, so a visiting agent can see that a task runs on a profile — it just cannot
  choose or change which, or read what the profile says.
- **The run history.** An agent tidying away the run that recorded what it did is the one edit
  nobody can audit afterwards.

Mutations are a whitelist — `"*": deny` at the head of the map — so a write added by a new table
ships shut rather than open, and so does every bulk form. That last part holds for the operator
too: `deleteTasks` with no `where` empties the table where `deleteTask` cannot, and every
document under `web/graphql/` already uses a single-row form, so shutting them costs no caller
anything.

Two tests keep it honest. `tests/permissions.test.ts` asks the schema as each caller and checks
what comes back, and it also runs every rule named in `TOOLS` as an agent: a field added to the
listing that the map denies would otherwise be a tool that is advertised, called, and refuses
every time, which an agent cannot tell from a broken server.

What this does *not* buy, today: `/graphql` has no authentication, so it is the operator's door
by definition, and anyone who can reach the port is the operator. The split earns its keep on
`/mcp`, where it is defence in depth under a surface that already offers only eighteen tools,
and it is what a shared token would switch on — a `Bearer` header on `/graphql` would then be an
agent that found the query endpoint, held to an agent's rules there as it is here.

## Docker

```sh
docker compose up --build
```

The server is on `http://localhost:8787` — the dashboard, `/graphql`, and `/mcp` all from the
one container, the same as `npm start`. The embedded postgres keeps its data on the volume,
bind-mounted at `./data`, so the tasks survive the container.

For a postgres server of its own, `docker-compose.pg.yml` is the same image beside a
`postgres:17` service, with `DATABASE_URL` pointed at it and the tasks in a named volume:

```sh
docker compose -f docker-compose.pg.yml up --build
```

Nothing in the image changes between the two — see **Postgres** below.

Set `TZ` in a `.env` beside the compose file if cron triggers should fire on your clock rather
than UTC. `CORS_ORIGINS` names the other origins whose pages may call `/graphql` — see
**GraphQL** for what listing one grants. `OPENAI_API_KEY` is optional and only a fallback: the
key the settings screen saves lives in the database and wins.

The image builds the client with the dev dependencies and then throws them away, and the
runtime stage has no `tsx` in it — Node runs the server's TypeScript by stripping the types.
That is the one thing about the image that could break on a source change, so CI builds it,
boots it, and asks it a question on every pull request.

### Without the dashboard

The `-headless` image is the same server with no web app in it: `/graphql`, `/mcp`, the webhooks
and the discovery documents (`/.well-known/ai-catalog.json` and `/mcp/server-card`), and a plain
404 for every other path. It is for a server driven from somewhere else —
an agent on `/mcp`, or a dashboard on another origin, which `CORS_ORIGINS` lets call `/graphql`
(see **GraphQL** for what that grants). There is no login to lose with the web app, since there
never was one; whoever reaches `/graphql` is the operator. Introspection is on in production,
and the image carries `schema.graphql` for a client that would rather read the SDL.

```sh
docker build --target runtime-headless -t task-server:headless .
```

It typechecks like the full image and never runs vite. Both images get the same production
install, which includes `react` and `@radix-ui/react-slot` (listed under `dependencies`), so the
difference in size is the bundle itself.

### Releases

Releases are cut from the commit log by semantic-release and push eight tags — `latest` and the
version, to both `ghcr.io/<owner>/<repo>` and Docker Hub, and each again with `-headless` on
the end for the image above. GHCR authenticates with the built-in `GITHUB_TOKEN`, so it is
never a setup step. Docker Hub is the optional half: it authenticates
with `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`, which the organisation shares with this repo,
and when they are missing the workflow drops those four tags and publishes to GHCR alone rather
than failing. Worth knowing, because it is not obvious: an organisation secret on the free plan
is readable from public repositories only, so a private repo sees them as empty.
Only `feat:`/`fix:` commits produce a version, so the Release workflow also takes a manual run
with a version typed in, which publishes the images without tagging a release.

## Codegen

The schema is built at runtime from the tables, so codegen needs it written out first:

```sh
npm run codegen    # prints schema.graphql, then generates web/__generated__/
```

That produces two files. `web/__generated__/graphql/graphql.ts` is a typed document node per
operation, so a query whose shape changes breaks compilation rather than at runtime;
`descriptions.ts` is the schema's field descriptions as a runtime map — see **Field
descriptions** below. It is gitignored rather
than committed — nothing reads it but the typechecker and the bundler, and both regenerate it
themselves, so a stale copy checked in could only go stale silently instead of being caught.

You rarely run it by hand: `npm run typecheck` and `npm run build` both regenerate it first, and
in development both halves of `npm run dev` keep it current from the side they can see:

- the **server** rewrites `schema.graphql` on boot, and regenerates the types with it — that is
  the moment after a table changes, and it only does the work when the SDL actually moved
- **vite** watches `schema.graphql` and `web/graphql/**/*.graphql` through
  `vite-plugin-graphql-codegen`, so editing a document regenerates its typed node and hot-reloads

Both are dev-only. The production image has no codegen in it and nothing to regenerate: it
serves a `dist/` that was built against the types it was typechecked with, and `npm start` never
calls `runCodegen`.

`schema.graphql` itself is the one artefact still committed, because it is the schema the API
actually serves and worth reading without running anything. CI regenerates it and diffs against
what is committed, so a table changed without a `npm run schema` is caught as drift rather than
a puzzling type error two steps later.

## Field descriptions

Every column's description is written once, in `server/graphql/docs.ts`, and read three ways.

It used to be written twice and reach nobody twice over. The prose was JSDoc on the column in
`server/db/schema.ts` — compile-time only, so it became JSDoc on a generated type and vanished,
and an agent reading a tool schema on `/mcp` never saw a word of it. And it was a `hint` string
typed out again in the form that renders the column, which no agent sees either. Two copies,
each invisible to the other's reader, and by the time this was noticed they had drifted: the
note under **Retries** in settings and the comment on `maxRetries` were different sentences.

So the prose moved to one place, and the schema carries it:

- `drizzle-graphql`'s `describeColumn` hook puts it on the generated schema, which reaches every
  position the column generates — the row type, the create and update inputs, the filter, the
  aggregates
- from there it is in `schema.graphql`, and in the JSON Schema of every `/mcp` tool that touches
  the column, so an agent filling in `create_task` reads what `prompt` is for
- `@cubicecho/graphql-codegen-field-descriptions` reads the same schema and emits
  `web/__generated__/graphql/descriptions.ts`, a runtime map, which `web/lib/docs.ts` wraps as
  `describe("Setting", "maxRetries")` — the note under the field in the web app

The web helper is typed against the generated map, so renaming a column and regenerating turns
a stale reference in a form into a typecheck error rather than a note that quietly disappears.
`tests/docs.test.ts` holds the three readings against each other, because each can break on its
own — a hook dropped from `buildSchema`, a plugin dropped from `codegen.ts` — and nothing else
would fail: descriptions would just stop arriving.

Write these for both readers, which is usually the same sentence: what the value does, what an
empty one falls back to, and what it is not. Keep them short. A description is repeated at every
position its column generates, which is what took the `/mcp` listing from ~155 kB to ~167 kB
against the 250 kB the size test allows.

What stays in `server/db/schema.ts` is the other kind of comment: why a column exists at all,
why it is shaped the way it is, what would go wrong without it. That has no room in a field
description and no business in a form.

## Postgres

Postgres is the only database, and it comes in two shapes.

With nothing set, the server runs **PGlite**: postgres itself, compiled to WebAssembly and
running inside the Node process against a directory under `data/`. A fresh clone has a database
the moment it boots, with nothing installed and nothing to start — and it is the same engine,
the same SQL and the same types as the deployed thing, which is the point of it. The tests run
one in memory, a throwaway per suite.

With `DATABASE_URL` set it is a postgres server over `pg`, for the deployment that has outgrown
a single process — more than one server, a managed backup, storage that is not the app's own
disk.

```sh
DATABASE_URL=postgres://tasks:tasks@localhost:5432/tasks npm start
```

That variable is the whole switch, and `server/db/client.ts` is the only place in the server
that acts on it — everything above `server/db/` is written against one `db` and one set of
tables. The schema is created on first boot either way, so an empty database is all a postgres
server has to arrive with; `docker-compose.pg.yml` is the same image against a `postgres:17`
service — see **Docker** above.

The schema comes from the migrations committed in `drizzle/`, which `server/db/migrate.ts`
applies on boot against either database. Changing `server/db/schema.ts` means running
`npm run db:generate` and committing the migration it writes.

It is a swap, not a migration: the two databases share no data, and moving tasks from one to
the other is your own `pg_dump`-shaped problem.

`npm run db:generate`, `db:migrate` and `db:studio` follow `DATABASE_URL` too.

## Scripts

| | |
| --- | --- |
| `npm run dev` | server and web together |
| `npm run build` | typecheck, then build the SPA into `dist/` |
| `npm start` | production: express serves `dist/` and the API on one port |
| `npm run codegen` | print `schema.graphql` and regenerate `web/__generated__/` |
| `npm test` | vitest |
| `npm run lint` / `format` | biome |
| `npm run db:generate` | write a migration into `drizzle/` after a schema change |
| `npm run db:migrate` | apply `drizzle/` by hand; the server does it on boot anyway |
| `npm run db:studio` | drizzle studio |
