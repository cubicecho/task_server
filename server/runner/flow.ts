import {
  askJson,
  errorMessage,
  failedRun,
  type HookNote,
  parseJson,
  type RunEventInput,
  RunEventKind,
  tryAsk,
  UNTRUSTED_PREFACE,
} from "@cubicecho/agent-core";
import { eq } from "drizzle-orm";
import { type ElicitationNote, MAX_STEP_ELICITATIONS } from "../../shared/elicitations.ts";
import { DEFAULT_BRANCH, MAX_DEPTH, MAX_STEPS, sameCase } from "../../shared/flow.ts";
import type { ResourceRead } from "../../shared/resource-placeholder.ts";
import { dayOf } from "../../shared/run-date.ts";
import { db } from "../db/client.ts";
import { type RunStep, runSteps, type Settings, type Step, type Task } from "../db/schema.ts";
import { type AgentResult, runAgent } from "./agent.ts";
import { recordArtifacts } from "./artifacts.ts";
import { describe, type HookSession, type HookStep } from "./hooks.ts";
import { loadSettings } from "./llm.ts";
import { readPromptResources } from "./prompt-resources.ts";
import { isRemoteAgent } from "./remote-agent.ts";
import { serverLogCollector } from "./server-logs.ts";
import { joinPrompts, type PromptLayer, stackSystemPrompt } from "./system-prompt.ts";

/**
 * A task as a flow: its prompt, then a tree of steps under it.
 *
 * A **sequence** is steps one after another, each shown what the ones before it produced. A
 * **decision** is a full agent run, tools and all, whose final answer has to land on one of the
 * arms it declared, and an arm is itself a sequence, so the whole thing nests. Nothing loops:
 * the flow is a tree walked depth-first, and each step's own tool loop is bounded by
 * `settings.maxToolIterations`.
 */

// The editor enforces the same three, so they live where both halves can read them, and are
// re-exported here because this is the module the rest of the server already asks.
export { DEFAULT_BRANCH, MAX_DEPTH, MAX_STEPS };

interface FlowNode {
  step: Step;
  /** Children by the arm they sit in. */
  branches: Map<string, FlowNode[]>;
}

/** What a step produced, under the name the next step refers to it by. */
interface ContextEntry {
  name: string;
  output: string;
}

/**
 * Builds the tree from the flat rows.
 *
 * A row whose `parentId` names a step that is not here — deleted, or belonging to another task
 * — is dropped rather than failing the run, and so is one that can be reached only by going
 * round in a circle. Neither should be possible through `setTaskSteps`, but the tables are also
 * writable directly, and a malformed row is not worth a task that can never run again.
 */
export function buildTree(rows: Step[]): FlowNode[] {
  const byId = new Map(rows.map((row) => [row.id, row]));

  const rooted = rows.filter((row) => {
    const seen = new Set<string>();
    let current: Step | undefined = row;
    while (current?.parentId) {
      if (seen.has(current.id)) {
        return false;
      }
      seen.add(current.id);
      current = byId.get(current.parentId);
      if (!current) {
        return false;
      }
    }
    return current !== undefined;
  });

  const nodes = new Map<string, FlowNode>(
    rooted.map((row) => [row.id, { step: row, branches: new Map<string, FlowNode[]>() }]),
  );

  const roots: FlowNode[] = [];
  // `position` is what the editor writes; the tie-breaks only matter for rows written by hand,
  // and exist so the same table always produces the same tree.
  const ordered = [...rooted].sort(
    (a, b) =>
      a.position - b.position ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.id.localeCompare(b.id),
  );

  for (const row of ordered) {
    const node = nodes.get(row.id);
    if (!node) {
      continue;
    }
    if (!row.parentId) {
      roots.push(node);
      continue;
    }
    const parent = nodes.get(row.parentId);
    if (!parent) {
      continue;
    }
    const arm = parent.branches.get(row.branch) ?? [];
    arm.push(node);
    parent.branches.set(row.branch, arm);
  }
  return roots;
}

/** The read-back answers with one case name inside one JSON object, and nothing else. */
const READ_BACK_MAX_TOKENS = 32;

/**
 * What a prompt can ask for by hand: `{{previous}}`, `{{steps.<name>}}`, `{{event}}`,
 * `{{run.date}}` and `{{resource:<slug>:<uri>}}` — the last spelled as
 * `shared/resource-placeholder.ts` reads it.
 */
const PLACEHOLDER =
  /\{\{\s*(previous|event|run\.date|steps\.[^}]+?|resource:[^:}\s]+:.+?)\s*\}\}/gi;

/**
 * The webhook body as a prompt reads it.
 *
 * Pretty-printed rather than compact: the model is being asked to read it, and the indentation
 * is what makes a nested body legible to one. Null covers both a run no webhook started and a
 * delivery whose body could not be kept — neither has a payload, and the prompt only needs to
 * know that it is not there.
 */
function renderPayload(payload: unknown): string {
  if (payload === null || payload === undefined) {
    return "(this run has no event payload)";
  }
  return JSON.stringify(payload, null, 2);
}

/** The earlier steps a step is shown under its `context` mode. */
function visibleTo(mode: Step["context"], context: ContextEntry[]): ContextEntry[] {
  if (mode === "none") {
    return [];
  }
  if (mode === "previous") {
    return context.slice(-1);
  }
  return context;
}

/**
 * The user message a step is sent: what came before it, then what it was asked to do.
 *
 * By default the earlier outputs are a preamble above the prompt, as much of them as the step's
 * `context` mode allows. A prompt that places them itself with `{{previous}}` or
 * `{{steps.<name>}}` gets the substitution and no preamble, since a second copy would only be
 * something for the model to reconcile. `{{event}}` is the webhook body, not step context, so
 * placing it does not suppress the preamble, and nor does a `{{run.date}}` or a `{{resource:…}}`,
 * for the same reason.
 *
 * `runDate` is the day the run stands for (`runs.runDate`), which is not always today: a
 * backfilled run is asked about a day that has passed, and that is the whole of why a prompt
 * would name the date rather than leave the model to assume it. Left out is today.
 *
 * `resources` is what `readPromptResources` read for this prompt, fenced, by `resourceKey`. The
 * reads happen before this is called because they are I/O and can fail the step; one that is not
 * in the map is said to be missing rather than left as a placeholder the model would read as an
 * instruction to go and fetch it.
 */
export function renderPrompt(
  step: Pick<Step, "prompt" | "context">,
  context: ContextEntry[],
  payload?: unknown,
  resources?: ReadonlyMap<string, string>,
  runDate?: string,
): string {
  // One pass says both whether the prompt places its own context and what that reads as —
  // `test` on a global regex would leave `lastIndex` behind for the next call to trip over.
  let placed = false;
  const substituted = step.prompt.replace(PLACEHOLDER, (_match, token: string) => {
    const key = token.toLowerCase();
    if (key === "event") {
      return renderPayload(payload);
    }
    if (key === "run.date") {
      return runDate ?? dayOf(new Date());
    }
    if (key.startsWith("resource:")) {
      const ref = token.slice("resource:".length);
      return resources?.get(ref) ?? `(the resource ${ref} was not read)`;
    }
    placed = true;
    if (key === "previous") {
      return context[context.length - 1]?.output ?? "";
    }
    const wanted = token.slice("steps.".length);
    const entry = context.find((item) => sameCase(item.name, wanted));
    // Saying so beats substituting an empty string and leaving the model to invent the rest.
    return entry ? entry.output : `(no step named "${wanted.trim()}" has run)`;
  });
  if (placed) {
    return substituted;
  }

  // `substituted` from here down, not `step.prompt`: `{{event}}` leaves the preamble standing
  // but has still been replaced, and putting the raw prompt back would undo it.
  const visible = visibleTo(step.context, context);
  if (visible.length === 0) {
    return substituted;
  }

  const earlier = visible.map((entry) => `### ${entry.name}\n\n${entry.output}`).join("\n\n");
  return `## Earlier in this task\n\n${earlier}\n\n---\n\n${substituted}`;
}

/** The instruction that turns an ordinary agent run into an answer this can act on. */
export function decisionInstruction(cases: string[]): string {
  return (
    "When you have what you need, end your reply with exactly one line, and nothing after it:\n" +
    `{"case": "<one of: ${cases.join(", ")}>"}`
  );
}

/** The declared case a label names, spelled as it was declared. */
const caseNamed = (cases: string[], label: string) =>
  cases.find((option) => sameCase(option, label));

/**
 * Reads the arm out of a decision's reply.
 *
 * The trailing JSON line is what was asked for and what usually arrives, so it is looked for
 * last-first — a model that reasons out loud may well have written the word "error" several
 * times before choosing "clean". A bare label on the final line is accepted too; models that
 * cannot be talked out of answering in prose still tend to end on the answer.
 */
export function parseCase(output: string, cases: string[]): string | undefined {
  const match = (value: string) => caseNamed(cases, value);

  const objects = output.match(/\{[^{}]*"case"[^{}]*\}/g);
  for (const candidate of objects?.reverse() ?? []) {
    const parsed = parseJson<{ case?: unknown }>(candidate);
    if (typeof parsed?.case === "string") {
      const found = match(parsed.case);
      if (found) {
        return found;
      }
    }
  }

  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines.reverse()) {
    // A final line is an answer, not a sentence: strip the punctuation a model wraps it in.
    const bare = line.replace(/^[`"'*\s]+|[`"'*.,!\s]+$/g, "");
    const found = match(bare);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/** One step as the runner sees it: a row from the tree, or the task's own prompt. */
interface Plan {
  stepId: string | null;
  name: string;
  kind: "agent" | "decision";
  prompt: string;
  /**
   * Decision only: the answers this step may give. That is the arms it declared, plus
   * `default` — but only when a `default` arm actually has something in it, because there is
   * no point offering the model a way out that leads nowhere.
   */
  cases: string[];
  model: string;
  /** The step's own layer of the system prompt. Absent on the task's own prompt, whose is the task's. */
  systemPrompt?: PromptLayer;
  context: Step["context"];
  depth: number;
}

/**
 * What a whole flow did, summed over its steps. Its artifacts are not here: a uri two steps
 * linked to is one artifact of the run, and the one place that is so is `run_artifacts`.
 */
export type FlowResult = Omit<
  AgentResult,
  "artifacts" | "afterExchange" | "messageCount" | "remote" | "remoteRunId"
>;

export interface FlowOptions {
  runId: string;
  task: Task;
  steps: Step[];
  /** The settings row with the task's agent profile laid over it. See `runner/profile.ts`. */
  config: Settings;
  /** The profile's MCP scope, passed to every step's turn. Undefined is every server. */
  servers?: ReadonlySet<string>;
  /** The body of the webhook that started this run, for `{{event}}`. See `renderPayload`. */
  payload?: unknown;
  /** The day the run stands for, for `{{run.date}}`. See `runs.runDate`. */
  runDate?: string;
  /** The run's MCP hooks, fired around every step that executes. See `runner/hooks.ts`. */
  hooks?: HookSession;
  signal?: AbortSignal;
  onEvent?: (event: RunEventInput) => void;
}

/**
 * The settings row's endpoint and model, where they are a plain model a side question can be
 * asked of — `undefined` where the row has no model, or names an ai-router agent too.
 */
async function plainEndpoint(
  signal?: AbortSignal,
): Promise<{ config: Settings; model: string } | undefined> {
  const settings = await loadSettings();
  if (!settings.model || (await isRemoteAgent(settings, settings.model, signal))) {
    return undefined;
  }
  return { config: settings, model: settings.model };
}

/**
 * Runs a task's flow to completion and returns the rollup for its run row.
 *
 * Every step it executes leaves a `run_steps` row behind, including the task's own prompt, so
 * the history reads the same for a one-prompt task as for a branching one. A step that throws
 * is recorded before the throw is passed on, which is what lets `run.ts` write the run's
 * outcome without knowing anything about steps.
 */
export async function runFlow({
  runId,
  task,
  steps,
  config,
  servers,
  payload,
  runDate,
  hooks,
  signal,
  onEvent,
}: FlowOptions): Promise<FlowResult> {
  const context: ContextEntry[] = [];
  const result: FlowResult = {
    output: "",
    toolCalls: [],
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };
  /** Where in the run's history the next row goes — skipped steps take a place in it too. */
  let position = 0;
  /** How many steps have actually run, which is what the cap is about. */
  let executed = 0;
  /** Where the next step's question sits among the run's messages. See `HookStep.at`. */
  let at = 0;

  /**
   * Stamps everything a step says with the step it said it in, for whoever is watching. The loop
   * opens each step with its own `exchange` event, named for the step, and the step's kind is put
   * on it here so a watcher can head a decision as one.
   */
  const scope =
    (plan: Plan) =>
    (event: RunEventInput): void =>
      onEvent?.({
        ...event,
        exchange: event.exchange || plan.name,
        ...(event.kind === RunEventKind.Exchange ? { text: plan.kind } : {}),
      });

  /** The model a step runs on: its own, else the task's, else the one in settings. */
  const modelFor = (plan: Plan) => plan.model || task.model || config.model;

  async function record(plan: Plan, status: RunStep["status"]): Promise<RunStep> {
    const [row] = await db
      .insert(runSteps)
      .values({
        runId,
        stepId: plan.stepId,
        position: position++,
        depth: plan.depth,
        name: plan.name,
        kind: plan.kind,
        status,
        // Only a step that is going to run has an end to wait for.
        ...(status === "running" ? {} : { finishedAt: new Date() }),
      })
      .returning();
    return row;
  }

  const close = (id: string, patch: Partial<RunStep>) =>
    db
      .update(runSteps)
      .set({ ...patch, finishedAt: new Date() })
      .where(eq(runSteps.id, id));

  /** Runs one step, records it, and returns the arm to take next if it was a decision. */
  async function execute(plan: Plan): Promise<string | undefined> {
    if (executed >= MAX_STEPS) {
      throw new Error(`Stopped after ${MAX_STEPS} steps — check the task for a runaway branch.`);
    }
    if (plan.kind === "decision" && plan.cases.length === 0) {
      throw new Error(`Decision "${plan.name}" has no arms to choose between.`);
    }
    signal?.throwIfAborted();

    const emit = scope(plan);
    const row = await record(plan, "running");
    const index = executed++;

    // Kept on the row whether the step works or not: a recall that failed is as much a part of
    // why a step went the way it did as one that worked, and a resource that could not be read
    // is why it did not run at all.
    const notes: HookNote[] = [];
    const reads: ResourceRead[] = [];
    // What a server complained of during a call is often the whole of why the step failed, so it
    // is kept on the row on the failing path too.
    const logs = serverLogCollector();
    // A question nobody answered is the likeliest reason a tool failed, so it is kept on failure
    // too.
    const asked: ElicitationNote[] = [];
    // The step's `afterExchange`, once the loop has fired it.
    let told: Promise<HookNote[]> | undefined;
    const noted = (): Partial<
      Pick<RunStep, "hooks" | "resources" | "serverLogs" | "elicitations">
    > => {
      const serverLogs = logs.entries();
      return {
        ...(notes.length ? { hooks: notes } : {}),
        ...(reads.length ? { resources: reads } : {}),
        ...(serverLogs.length ? { serverLogs } : {}),
        ...(asked.length ? { elicitations: asked } : {}),
      };
    };

    try {
      // Inside the `try`, so a read that fails is this step's error on its row, and before the
      // hooks, which are told the prompt as it was sent — with what was read in it.
      const fetched = await readPromptResources(plan.prompt, { servers, signal, onEvent: emit });
      reads.push(...fetched.reads);
      if (fetched.failure) {
        throw new Error(fetched.failure);
      }
      const turn: HookStep = {
        index,
        name: plan.name,
        kind: plan.kind,
        prompt: renderPrompt(plan, context, payload, fetched.texts, runDate),
        at,
      };

      const stacked = stackSystemPrompt(config.systemPrompt, [
        { text: task.systemPrompt, replace: task.replaceSystemPrompt },
        ...(plan.systemPrompt ? [plan.systemPrompt] : []),
      ]);
      // After every layer, so no layer can replace them. The standing rule about what an
      // `<untrusted>` block is goes in the system prompt, as agent-core asks, and only for a step
      // that has one: the rest keep the prompt they had.
      const taskPrompt = joinPrompts([
        stacked.task,
        reads.length ? UNTRUSTED_PREFACE : "",
        plan.kind === "decision" ? decisionInstruction(plan.cases) : "",
      ]);

      const gathered = await hooks?.before(turn, signal, emit);
      notes.push(...(gathered?.notes ?? []));
      // A `beforeCompact` that failed mid-step is kept beside what `before` noted.
      const loopHooks = hooks?.loop(
        turn,
        (note) => {
          notes.push(note);
          emit({ kind: RunEventKind.Notice, text: describe(note) });
        },
        emit,
      );

      const agentResult = await runAgent({
        config,
        model: modelFor(plan),
        systemPrompt: stacked.host,
        taskPrompt,
        prompt: turn.prompt,
        exchange: plan.name,
        context: gathered?.context,
        servers,
        signal,
        onEvent: (event) => {
          logs.observe(event);
          emit(event);
        },
        onElicitation: (note) => {
          if (asked.length < MAX_STEP_ELICITATIONS) {
            asked.push(note);
          }
        },
        hooks: loopHooks,
        // Every step of the run on one llama.cpp slot. The loop says which in a notice, which
        // `emit` puts on the run's stream with the rest.
        session: runId,
      });
      told = agentResult.afterExchange;
      at += agentResult.messageCount;
      // Before the decision is read back, which can still fail the step: what the tools made
      // was made either way.
      await recordArtifacts({
        runId,
        taskId: task.id,
        runStepId: row.id,
        artifacts: agentResult.artifacts,
        servers,
      });

      result.toolCalls.push(...agentResult.toolCalls);
      result.promptTokens += agentResult.promptTokens;
      result.completionTokens += agentResult.completionTokens;
      result.totalTokens += agentResult.totalTokens;
      result.output = agentResult.output;
      context.push({ name: plan.name, output: agentResult.output });

      const {
        output,
        artifacts: _artifacts,
        afterExchange: _afterExchange,
        messageCount: _messageCount,
        remote,
        remoteRunId,
        ...tokens
      } = agentResult;
      let branch: string | undefined;
      if (plan.kind === "decision") {
        branch = await resolveCase(plan, output, emit, remote === true);
        emit({ kind: RunEventKind.Decision, name: plan.name, text: branch });
      }
      await close(row.id, {
        status: "ok",
        output,
        branch,
        ...tokens,
        ...(remoteRunId ? { remoteRunId } : {}),
        ...noted(),
      });
      return branch;
    } catch (error) {
      const stopped = signal?.aborted === true;
      // What the model had said when the request in flight was cut off — the answer a person
      // watching had been shown, up to the moment they pressed stop. It is no turn the endpoint
      // would take back, but it is what the step got to, and a row with nothing in it reads as a
      // step that said nothing.
      const failure = failedRun(error);
      const partial = failure?.partial?.content;
      await close(row.id, {
        status: stopped ? "stopped" : "error",
        error: stopped ? "" : errorMessage(error),
        ...(partial ? { output: partial } : {}),
        ...noted(),
      });
      // A step that failed after its tools wrote still wrote: the document a call made before the
      // budget ran out, or before the stop, exists either way. Only a failure out of the loop
      // carries them — one after it, in the decision's read-back, was recorded above already.
      // Logged rather than thrown, so the run is failed for what failed the step.
      await recordArtifacts({
        runId,
        taskId: task.id,
        runStepId: row.id,
        artifacts: failure?.artifacts ?? [],
        servers,
      }).catch((cause: unknown) =>
        console.error(`[run] ${plan.name}: artifacts not kept: ${errorMessage(cause)}`),
      );
      throw error;
    } finally {
      // After the row is closed either way, since closing writes its notes whole. A step whose
      // decision could not be read back had still answered, and the loop told its turn.
      if (told) {
        hooks?.after(told, row.id);
      }
    }
  }

  /**
   * Turns a decision's reply into one of its arms.
   *
   * The reply is read first; a model that answered in prose gets one cheap extraction call to
   * say which arm it meant. Only when neither lands does `default` come into it, and a decision
   * with no `default` fails the run rather than quietly running nothing — a branch that silently
   * does nothing is the worst outcome to have to debug.
   *
   * A step that ran on an ai-router agent is read back on the settings row's own endpoint, since
   * the router serves agents and no plain model to ask; where that is a router too, there is
   * nothing to ask, and the reply goes straight to `default`.
   */
  async function resolveCase(
    plan: Plan,
    output: string,
    emit: (event: RunEventInput) => void,
    remote: boolean,
  ): Promise<string> {
    const direct = parseCase(output, plan.cases);
    if (direct) {
      return direct;
    }

    const reader = remote ? await plainEndpoint(signal) : { config, model: modelFor(plan) };
    const extracted = reader
      ? await readBack(plan, output, reader.config, reader.config.toolSelectModel || reader.model)
      : undefined;
    const guessed =
      typeof extracted?.case === "string" ? caseNamed(plan.cases, extracted.case) : undefined;
    if (guessed) {
      emit({ kind: RunEventKind.Notice, text: `decision "${plan.name}" read back as ${guessed}` });
      return guessed;
    }
    if (!reader) {
      emit({
        kind: RunEventKind.Notice,
        text: `decision "${plan.name}" was not read back: the settings' endpoint is an agent too`,
      });
    }

    if (caseNamed(plan.cases, DEFAULT_BRANCH)) {
      emit({
        kind: RunEventKind.Notice,
        text: `decision "${plan.name}" fell through to ${DEFAULT_BRANCH}`,
      });
      return DEFAULT_BRANCH;
    }
    throw new Error(
      `Decision "${plan.name}" did not answer with one of: ${plan.cases.join(", ")}. ` +
        `Give it a "${DEFAULT_BRANCH}" arm if it should be allowed to fall through.`,
    );
  }

  /**
   * The one cheap extraction call that says which arm a prose answer meant. Asked with the arms
   * as a schema, so an endpoint that can hold a reply to one does: the answer to "which did it
   * mean" cannot itself come back as prose.
   */
  function readBack(plan: Plan, output: string, endpoint: Settings, model: string) {
    return tryAsk("decision", () =>
      askJson<{ case?: unknown }>(
        endpoint,
        model,
        `Which of these did the following answer choose? Reply with exactly one of: ${plan.cases.join(", ")}.`,
        output,
        {
          type: "object",
          properties: { case: { type: "string", enum: plan.cases } },
          required: ["case"],
          additionalProperties: false,
        },
        { name: "decision", maxTokens: READ_BACK_MAX_TOKENS, signal },
      ),
    );
  }

  async function runSequence(nodes: FlowNode[], depth: number): Promise<void> {
    if (depth > MAX_DEPTH) {
      throw new Error(`Steps are nested more than ${MAX_DEPTH} deep.`);
    }
    for (const node of nodes) {
      const { step } = node;
      const plan = toPlan(node, step.name.trim() || `step ${position + 1}`, depth);

      if (!step.enabled) {
        await record(plan, "skipped");
        continue;
      }

      const branch = await execute(plan);
      if (branch === undefined) {
        continue;
      }
      // An arm with nothing in it is a legitimate "then do nothing"; only an unanswerable
      // decision is a failure, and `resolveCase` has already thrown by here if it was one.
      await runSequence(node.branches.get(branch) ?? [], depth + 1);
    }
  }

  // The task's own prompt is the first step, and always was. Everything in `steps` is what
  // happens after it, which is why it has no row of its own to point at.
  await execute({
    stepId: null,
    name: task.name.trim() || "task",
    kind: "agent",
    prompt: task.prompt,
    cases: [],
    model: task.model,
    context: "none",
    depth: 0,
  });

  await runSequence(buildTree(steps), 0);
  return result;
}

function toPlan(node: FlowNode, name: string, depth: number): Plan {
  const { step } = node;
  const declared = (step.cases ?? []).map((option) => option.trim()).filter(Boolean);
  // `default` is offered only when there is a `default` arm to run. Telling a model it may
  // answer "default" and then having nowhere to go is how a decision silently does nothing.
  const hasDefault = (node.branches.get(DEFAULT_BRANCH)?.length ?? 0) > 0;
  return {
    stepId: step.id,
    name,
    kind: step.kind,
    prompt: step.prompt,
    cases: hasDefault ? [...declared, DEFAULT_BRANCH] : declared,
    model: step.model,
    systemPrompt: { text: step.systemPrompt, replace: step.replaceSystemPrompt },
    context: step.context,
    depth,
  };
}
