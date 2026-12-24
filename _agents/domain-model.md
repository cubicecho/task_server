# Domain model

What task-server is made of: its concepts, who may change them, and what always holds. It
describes the code **as it is on this branch**, not as it should be. A commit that adds or changes
a concept, a state or who may write something updates this file with it. Use these terms, and only
these, in code, tests, docs and reviews.

Code is named as a path from the repo root or as `path::Symbol`.

One thing is left out on purpose: the code can still run a step on an ai-router agent
(`server/runner/remote-agent.ts`). That is being retired and is not part of the model.

## Purpose

Run prompts against a language model on a schedule, on a webhook or on demand, with MCP servers'
tools attached, and keep an account of what each run did. The [README](../README.md) says why it
is built this way.

## Flow

How a task comes to run, and what it leaves behind:

```mermaid
flowchart LR
  trigger[Trigger] --> firing[Firing]
  firing --> run[Run]
  person[Operator or visiting agent] --> run
  run --> runStep[Run step]
  runStep --> output[Output]
  runStep --> artifact[Artifact]
```

What decides what each step is told, and the model it runs on:

```mermaid
flowchart LR
  settings[Settings] --> agent[Agent]
  agent --> task[Task]
  task --> step[Step]
  step --> told[System prompt, prompt and model]
```

- **Scheduled work:** a trigger fires, the firing becomes a run, and the run works through the
  task's prompt and then its flow.
- **Work on demand:** the operator or a visiting agent starts a run or a backfill. No trigger is
  involved, and the run names none.
- **Moving an agent:** an agent is exported as an agent spec and imported on another
  server.

Runs know about tasks, and tasks about agents. Settings know about none of them.

## Actors

There are no accounts and no sign-in. Which door a request comes through is the whole of its
identity (`server/graphql/permissions.ts::Caller`).

| Actor | Is | Reaches the system through | May change |
|---|---|---|---|
| Operator | Whoever has the web app open, or calls the API directly | `/graphql` | Tasks, triggers, steps, agents, MCP servers and settings, one row at a time. A task's whole flow, and an imported agent with the MCP servers picked from its bundle, in one write. API keys, which can be written and never read. Starts, stops and backfills runs. Deletes runs and run steps, but never creates or edits them. |
| Visiting agent | An outside AI client using this server's tools | `/mcp` | Tasks and triggers, a task's whole flow, and which agent a task names. Starts, stops and backfills runs. Cannot read or change settings, agents or MCP servers, and cannot delete a run directly. |
| Webhook sender | Any program that knows a webhook id | `POST /webhooks/<id>` | Nothing directly. It fires the event triggers with that id, and its payload is kept on the run. |
| Server | This process, acting on its own | Scheduler, runner, queue, retention and startup | Runs, run steps and artifacts: it is the only writer of their contents. Deletes runs past retention. Ends runs a restart cut off. |
| Model | The language model a step runs on | The step's request | Nothing directly. It chooses the tool calls and a decision's case, and its reply becomes the output. |
| MCP server | A program this server connects to for tools | The connection pool | Nothing directly. The server records its results, resource links, logs and questions on the run step. |

Deleting a task deletes its triggers, flow and runs with it, whoever deletes it. So a visiting
agent can remove a task's run history that way.

## Lifecycles

### Run

```mermaid
stateDiagram-v2
  [*] --> running: started by hand, or fired with a slot free
  [*] --> queued: fired at a full server, or a backfill day
  [*] --> skipped: fired at a busy task
  queued --> running: a slot frees up
  queued --> skipped: its task was disabled while it waited
  running --> ok: every step finished
  running --> error: a step failed, or the server restarted
  running --> stopped: stopped by the operator or a visiting agent
  ok --> [*]
  error --> [*]
  stopped --> [*]
  skipped --> [*]
```

The states are the `status` column of `server/db/schema.ts::runs`. The server makes every
transition, in `server/runner/run.ts`.

- **Busy task:** the task already has a run going. Runs of a side-by-side backfill are the
  exception: they may share their task with each other (`server/runner/run.ts::claim`).
- **Full server:** as many runs are going as the run limit allows. A busy task is checked first,
  so a firing at a busy task on a full server is skipped, not queued.
- **Started by hand:** a run asked for by the operator or a visiting agent. It is refused outright
  at a busy task or a full server, and leaves no row (`server/runner/run.ts::startTask`).
- **Skipped** also covers a queued run whose turn came after its task was disabled. Neither kind
  executed anything.
- **Restart:** a run left `running` becomes `error` at the next startup. Queued runs survive and
  carry on (`server/db/migrate.ts::ensureSchema`, `server/runner/run.ts::drainQueue`).

A run keeps its row and its id from `queued` to the end, and its start time moves to when it
really started.

### Run step

```mermaid
stateDiagram-v2
  [*] --> running: its turn came
  [*] --> skipped: the step is disabled
  running --> ok: the model finished, and a decision chose a case
  running --> error: it failed, or the server restarted
  running --> stopped: its run was stopped
  ok --> [*]
  error --> [*]
  stopped --> [*]
  skipped --> [*]
```

The states are the `status` column of `server/db/schema.ts::runSteps`, set in
`server/runner/flow.ts::runFlow`. Here `skipped` means a disabled step was passed over and the run
carried on. On a run it means nothing executed.

### Trigger

A trigger has no stored state beyond its on/off switch. It is **armed** when both it and its task
are enabled. For cron triggers `server/scheduler/cron.ts::sync` decides that and rebuilds the
schedule after each write. For event triggers it is asked at each delivery, in
`server/webhooks.ts::mountWebhooks`.

## Invariants

### Starting runs

| Invariant | Enforced by |
|---|---|
| While a task has a run going, the server shall start no other run of it, unless all of them are parallel. | `server/runner/run.ts::claim`. Tests: `tests/concurrency.test.ts`. |
| While as many runs are going as the run limit allows, the server shall start no other. A limit of zero is no limit. | `server/runner/run.ts::claim`. Tests: `tests/concurrency.test.ts`. |
| When a trigger fires at a busy task, the server shall record a skipped run, and count further firings into the same run on that row. | `server/runner/run.ts::fireTask`. Tests: `tests/fire-task.test.ts`. Firings that arrive at the same moment can each record a skipped run: nothing in the database prevents it. |
| When a trigger fires at a full server, the server shall queue a run, or count the firing on the run that trigger already has waiting and keep the newest payload. | `server/runner/run.ts::fireTask`. Tests: `tests/concurrency.test.ts`. Firings that arrive at the same moment can each queue a run: nothing in the database prevents it. |
| When a slot frees up, the server shall start the run that has waited longest among those whose task can take it. | `server/runner/run.ts::drainQueue`. Tests: `tests/concurrency.test.ts`. |
| If a queued run's task is disabled when its turn comes, then the server shall finish it as skipped. | `server/runner/run.ts::drainQueue`. Tests: `tests/concurrency.test.ts`. |
| While a trigger or its task is disabled, the server shall not fire that trigger. | `server/scheduler/cron.ts::sync` for cron. `server/webhooks.ts::mountWebhooks` for events. Tests: `tests/graphql.test.ts`, `tests/webhooks.test.ts`. |
| If a write would leave a cron trigger without a readable expression, or an event trigger without a webhook id, then the server shall refuse it. | The `triggers` write hook in `server/graphql/schema.ts`. Tests: `tests/graphql.test.ts`. The time zone is not checked. |
| When a backfill is asked for, the server shall queue at most one run per day, only for days an enabled cron trigger would have fired on. | `server/runner/backfill.ts::backfillTask`. Tests: `tests/backfill.test.ts`. |

### Running a flow

| Invariant | Enforced by |
|---|---|
| When a flow is saved, the server shall store all of it or none of it, and refuse one that nests too deep, has too many steps or has a step with no prompt. | `server/graphql/steps.ts::flattenSteps` checks it. `server/graphql/steps.ts::writeTaskSteps` writes it in one transaction. The limits are `shared/flow.ts::MAX_DEPTH` and `shared/flow.ts::MAX_STEPS`. Tests: `tests/graphql.test.ts`, for a step with no prompt. No test covers the depth and step limits. The operator's single-step writes skip these checks. |
| The server shall execute at most 64 steps in one run, the task's own prompt included. | `server/runner/flow.ts::runFlow`, with `shared/flow.ts::MAX_STEPS`. No test. |
| If a decision's answer matches none of its cases and it has no default arm, then the server shall fail the run. | `server/runner/flow.ts::runFlow`. Tests: `tests/flow-run.test.ts`. |
| If a resource named in a step's prompt cannot be read, then the server shall fail the step before asking the model. | `server/runner/prompt-resources.ts::readPromptResources`. Tests: `tests/prompt-resources.test.ts`. |

### What a step is told

| Invariant | Enforced by |
|---|---|
| The server shall build a step's system prompt by adding up its layers in order: settings, agent, task, step. | `server/runner/profile.ts::agentLayer` for the agent. `server/runner/system-prompt.ts::stackSystemPrompt` for the task and the step. Tests: `tests/flow-run.test.ts`. |
| If a layer is marked to replace, then the server shall drop every layer below it. | The same two. Tests: `tests/flow-run.test.ts`. |
| If a layer is blank, then the server shall treat it as no layer, whatever its replace switch says. | The same two. Tests: `tests/flow-run.test.ts`. |
| When an agent spec is imported, the server shall mark its system prompt to replace, unless every non-empty part of it says `mode: "extend"`. | `server/graphql/agent-spec.ts::planImport`. Tests: `tests/agent-spec.test.ts`. |

### Reach and secrets

| Invariant | Enforced by |
|---|---|
| The server shall send no API key to an endpoint it was not issued for: an agent with its own endpoint uses its own key or none. | `server/runner/profile.ts::resolveConfig`. Tests: `tests/agents.test.ts`. |
| The server shall never hand an API key back to a reader. | `exclude.columns` in `server/graphql/schema.ts`. Tests: `tests/graphql.test.ts`. |
| If a model calls a tool outside its run's server scope, then the server shall refuse the call as if the tool did not exist. | The scope passed to the pool in `server/runner/agent.ts::runAgent`. Tests: `tests/agents.test.ts`. |
| If importing an agent spec would leave a narrowed server scope empty, then the server shall refuse the import, because an empty scope means every server. | `server/graphql/agent-spec.ts::planImport`. Tests: `tests/agent-spec.test.ts`. |
| If a visiting agent asks for settings, agents or MCP servers, then the server shall refuse. | `server/graphql/permissions.ts::permissions`. Tests: `tests/permissions.test.ts`. |
| The server shall refuse every bulk create, update or delete of a table's rows, whoever asks. | `server/graphql/permissions.ts::permissions`. Tests: `tests/permissions.test.ts`. |

### History

| Invariant | Enforced by |
|---|---|
| The server shall let no caller create or edit a run, a run step or an artifact. | `features` in `server/graphql/schema.ts` and `server/graphql/permissions.ts::permissions`. Tests: `tests/permissions.test.ts`, for artifacts. |
| While a run is going, the server shall refuse to delete it or its task, and to replace its task's flow. | The `runs` and `tasks` write hooks and `setTaskSteps`, all in `server/graphql/schema.ts`. Tests: `tests/run-stop.test.ts`. |
| The server shall keep one artifact per link per run, and count repeats on it. | The unique index on `server/db/schema.ts::runArtifacts`. `server/runner/artifacts.ts::recordArtifacts` counts. Tests: `tests/artifacts.test.ts`. |
| The server shall never delete a queued or running run for its age. | `server/scheduler/cleanup.ts::prune`. Tests: `tests/cleanup.test.ts`. |
| When the server starts, it shall end every run and run step still marked running as an error. | `server/db/migrate.ts::ensureSchema`. No test. |

## Glossary

An **agent** is what a task runs on, and nothing else goes by the bare word. A **visiting agent**
and an **agent step** are different things, always named in full.

### Tasks and flows

#### Task

A prompt to run, with its own optional model, system prompt and flow. Everything else hangs off
it. Owner: `server/db/schema.ts::tasks`.

#### Flow

The steps that run after a task's own prompt. They form a tree, because a decision picks which
steps run next. Owner: `server/runner/flow.ts::runFlow` runs it, and
`server/graphql/steps.ts::writeTaskSteps` stores it.

#### Step

One prompt in a flow. It is either an agent step or a decision. Owner:
`server/db/schema.ts::steps`.

#### Agent step

A step that does its work and passes its output on. Owner: `shared/flow.ts::KINDS`, as `agent`.

#### Decision

A step that does its work and also chooses one of its cases, which picks the arm to run next.
Owner: `shared/flow.ts::KINDS`, as `decision`.

#### Case

An answer a decision may give. The default case is offered only when its arm has steps in it.
Owner: the `cases` column of `server/db/schema.ts::steps`; names are compared by
`shared/flow.ts::sameCase`.

#### Arm (branch)

The steps that run when a decision chooses a case. An arm may be empty, which means "do nothing".
Owner: the `branch` column of `server/db/schema.ts::steps`; `branches` in the API.

#### Context

How much of the run so far a step is shown before its own prompt: everything, only the previous
step, or nothing. Owner: `shared/flow.ts::CONTEXTS`.

#### Placeholder

A marker in a prompt that is filled in when the step starts, such as the previous output, the
payload, the run date or a resource. Owner: `server/runner/flow.ts::renderPrompt`;
`{{previous}}`, `{{steps.<name>}}`, `{{event}}`, `{{run.date}}` and `{{resource:<slug>:<uri>}}`.

### Triggers and firings

#### Trigger

A reason to run a task without being asked: a schedule or a webhook. A task may have several, or
none. Owner: `server/db/schema.ts::triggers`.

#### Cron trigger

A trigger that fires on a schedule, read in its own time zone. Owner:
`server/scheduler/cron.ts::sync`.

#### Event trigger (webhook trigger)

A trigger that fires when something is posted to its webhook id. Owner:
`server/webhooks.ts::mountWebhooks`.

#### Webhook id

The last part of the address an event trigger listens on. There is no other secret, so it should
be hard to guess. Owner: the `event` column of `server/db/schema.ts::triggers`.

#### Armed

Said of a trigger that will fire: it is enabled, and so is its task. Owner:
`server/scheduler/cron.ts::sync` for cron triggers, `server/webhooks.ts::mountWebhooks` for event
triggers.

#### Firing

One occasion on which a trigger went off. It always leaves a trace: a run that started, one that
is queued, or one that was skipped. Owner: `server/runner/run.ts::fireTask`; the `attempts` column
counts the firings a row stands for.

#### Payload

The data a run was started with: what a webhook sender posted, or what was typed in when the run
was started by hand. Owner: the `payload` column of `server/db/schema.ts::runs`.

### Runs

#### Run

One execution of a task, or the record of one that is waiting or was skipped, with its status,
output, cost and errors. Owner: `server/db/schema.ts::runs`; `server/runner/run.ts` moves it
between states.

#### Run step

What one step did on one run. It outlives the step, so the history stands after the flow is
edited. The task's own prompt is the first one. Owner: `server/db/schema.ts::runSteps`.

#### Output

The model's final reply. A run's output is that of the last step that ran. Owner:
`server/runner/flow.ts::runFlow`.

#### Run date

The day a run stands for, which may not be the day it ran. Owner: the `runDate` column of
`server/db/schema.ts::runs`; `shared/run-date.ts::dayOf` works it out.

#### Slot

Room for one run. A run takes a slot when it starts and gives it back when it ends. Owner:
`server/runner/run.ts::claim`.

#### Run limit

How many slots the server has, across every task. Owner: the `maxConcurrentRuns` column of
`server/db/schema.ts::settings`.

#### Queue

The runs waiting for a slot, oldest first. Owner: `server/runner/run.ts::drainQueue`; it is the
rows whose status is `queued`, not a table of its own.

#### Backfill

A request to run a task for each past day in a range that its schedule covers, either side by side
or one day at a time. Owner: `server/runner/backfill.ts::backfillTask`.

#### Parallel run

A run from a side-by-side backfill, which may share its task with others like it. Owner: the
`parallel` column of `server/db/schema.ts::runs`.

#### Artifact

Something a run's tools reported making, such as a document, kept as a link. Owner:
`server/db/schema.ts::runArtifacts`; `server/runner/artifacts.ts::recordArtifacts` writes it from
an MCP `resource_link`.

#### Retention

How long finished runs are kept before they are deleted. Zero keeps them forever. Owner:
`server/scheduler/cleanup.ts::prune`.

### Agents and prompts

#### Settings

The server-wide defaults: the endpoint, its key, the default model, the system prompt and the
limits. There is one set. Owner: `server/db/schema.ts::settings`.

#### Agent (agent profile)

What a task runs on, saved under a name so that tasks can share it: a model with its endpoint and
API key, the MCP servers it may reach, and other settings such as limits. Whatever it leaves blank
comes from the settings, and so does everything for a task with no agent. It can also hold a
system prompt. Owner: `server/db/schema.ts::agents`; `server/runner/profile.ts::resolveConfig`
lays it over the settings. Code comments, the README and the web app also say "profile".

#### Model

The language model that answers. A step uses its own choice, or else the task's, the agent's or the
settings' one. Owner: the `model` columns of `server/db/schema.ts::settings`,
`server/db/schema.ts::agents`, `server/db/schema.ts::tasks` and `server/db/schema.ts::steps`;
`server/runner/flow.ts::runFlow` picks one for each step.

#### Endpoint

The address of the service that runs the model. Owner: the `baseUrl` columns of
`server/db/schema.ts::settings` and `server/db/schema.ts::agents`.

#### System prompt

What the model is told ahead of a step's prompt. It is built from layers. Owner:
`server/runner/system-prompt.ts::stackSystemPrompt`.

#### Layer

One level's part of the system prompt. The levels are settings, agent, task and step. Each
adds to the ones below it, unless it is marked to replace them. A blank layer counts as none.
Owner: `server/runner/system-prompt.ts::PromptLayer`; the switch is `replaceSystemPrompt`.

#### Server scope

The MCP servers a run may reach, as its agent names them. An empty scope means every
enabled server. Owner:
`server/runner/profile.ts::resolveServers`; the `mcpServerIds` column.

#### Agent spec

An agent written as a file, for moving it to another server. It
carries no API key. Owner: `server/graphql/agent-spec.ts::agentToSpec` writes it, and
`server/graphql/agent-spec.ts::planImport` reads it.

#### Bundle

The MCP server definitions an agent spec carries. On import, only the ones the operator picks are
created. Owner: `server/graphql/agent-spec.ts::planImport`.

### MCP servers

#### MCP server

A program that lends its tools, prompts and resources to runs. Owner:
`server/db/schema.ts::mcpServers`; `server/runner/mcp.ts::mcp` holds the connections.

#### Visiting agent

An outside AI client that operates this server through its tools, to create and run tasks. Owner:
`server/mcp-endpoint.ts::mcpHandler`; `agent` in `server/graphql/permissions.ts::Caller`.

#### Tool

Something an MCP server can do when a model asks for it. Owner: `server/runner/agent.ts::runAgent`
offers them, named `<slug>__<tool name>`.

#### Hidden tool

A tool that models are never offered. The server's own hooks can still use it. Owner: the
`hiddenTools` column of `server/db/schema.ts::mcpServers`.

#### Trusted server

An MCP server the operator believes when it says a tool only reads. Those reads may then run
together. Owner: the `trustAnnotations` column of `server/db/schema.ts::mcpServers`.

#### Hook

A tool call the server makes by itself at a set point in a run, such as recalling memory before a
step. Owner: `server/runner/hooks.ts::hookSession`.

#### Prompt template (MCP prompt)

Ready-made wording an MCP server offers. Picking one copies its text into a prompt, so later
changes to the template do not reach the task. Owner: `server/runner/mcp-prompts.ts`.

#### Resource

Something an MCP server can be asked to read out. Named in a prompt, it is read fresh on every
run. Owner: `server/runner/prompt-resources.ts::readPromptResources`.

#### Server question (elicitation)

Something an MCP server asked for in the middle of a call. Nobody is there to answer during a run,
so it is always declined, and kept on the run step. Owner: `server/runner/elicitations.ts`.

### Internals

#### Door

An address requests come in by, which decides who the caller is: `/graphql` is the operator,
`/mcp` a visiting agent. Owner: `server/graphql/permissions.ts::Caller`.

#### Inherit value

What an agent column holds to mean "ask the settings": an empty string, `-1` or `inherit`,
depending on the column. Owner: `server/runner/profile.ts::agentLayer`.

#### Run event

One line of a run's live account. It is kept in memory for about a minute after the run ends, and
never stored. Owner: `server/runner/run.ts`, which emits to `@cubicecho/agent-core`'s event bus.

#### Endpoint capability

Something an endpoint or model was found to refuse, remembered for up to a day so it is not asked
again. Owner: `server/runner/capabilities.ts`; stored in
`server/db/schema.ts::endpointCapabilities`.

## Explain test

A task is a prompt, optionally followed by a flow of steps. Some steps are agent steps, and some
are decisions, which choose a case and so the arm that runs next. A trigger that is armed fires on
a schedule or on a webhook, and each firing becomes a run: started if there is a slot, queued if
the run limit is reached, skipped if the task is busy. The operator and visiting agents can also
start runs by hand, or backfill the days a task missed. The settings, the task's agent, the task
and the step decide between them the endpoint, the model, the system prompt's layers and the
server scope. Each step may use the tools and resources of the MCP servers in that scope, and
leaves a run step with its output and any artifacts. Finished runs are kept until
retention deletes them.
