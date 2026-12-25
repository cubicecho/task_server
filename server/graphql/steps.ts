import { and, eq, getTableColumns, inArray, notInArray, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { CONTEXTS, DEFAULT_BRANCH, KINDS, MAX_DEPTH, sameCase } from "../../shared/flow.ts";
import { db } from "../db/client.ts";
import { steps, tasks } from "../db/schema.ts";
import { refusal } from "./errors.ts";

/**
 * Writing a task's flow: one call that replaces the whole tree.
 *
 * A flow is only correct as a whole — a step's parent, the arm it sits in and its place in that
 * arm are all relative to its siblings — so the generated per-row CRUD cannot express an edit
 * to it. With `nestedWrites` off (see `schema.ts`) the editor would otherwise have to issue a
 * mutation per step and hope none of them failed halfway.
 *
 * Everything is validated before anything is written, and the write is one transaction, so a
 * rejected flow leaves the task exactly as it was.
 */

export interface StepBranchInput {
  case: string;
  steps: StepInput[];
}

export interface StepInput {
  id?: string | null;
  kind?: string | null;
  name?: string | null;
  prompt: string;
  cases?: string[] | null;
  model?: string | null;
  systemPrompt?: string | null;
  replaceSystemPrompt?: boolean | null;
  context?: string | null;
  enabled?: boolean | null;
  branches?: StepBranchInput[] | null;
}

type NewStep = typeof steps.$inferInsert & { id: string };

// A declaration, not an arrow: TypeScript only narrows past a call that returns `never` when
// the callee is declared with that type, and the checks below rely on it.
function reject(message: string): never {
  throw refusal("BAD_STEPS", message);
}

/**
 * Flattens the nested input into rows, assigning `parentId`, `branch` and `position`.
 *
 * @param taskId - The task the rows belong to.
 * @param input - The steps under the task's prompt, each with its arms nested in it.
 * @param maxSteps - The most steps allowed, nested ones included; zero is no limit.
 * @returns The rows in pre-order, a parent before the children in its arms.
 * @throws BAD_STEPS if the flow has too many steps, nests too deep or holds an invalid step.
 *
 * @remarks
 * The task's own prompt is no row, so `maxSteps` does not count it.
 */
export function flattenSteps(taskId: string, input: StepInput[], maxSteps: number): NewStep[] {
  const rows: NewStep[] = [];
  const ids = new Set<string>();

  const walk = (list: StepInput[], parentId: string | null, branch: string, depth: number) => {
    if (depth > MAX_DEPTH) {
      reject(`Steps cannot nest more than ${MAX_DEPTH} deep.`);
    }

    list.forEach((item, index) => {
      const isFull = maxSteps > 0 && rows.length >= maxSteps;
      if (isFull) {
        const isSingular = maxSteps === 1;
        const noun = isSingular ? "step" : "steps";
        reject(`A task cannot have more than ${maxSteps} ${noun}. The limit is a server setting.`);
      }

      const kind = KINDS.find((option) => option === (item.kind ?? "agent"));
      if (!kind) {
        reject(`Unknown step kind "${item.kind}" — expected ${KINDS.join(" or ")}.`);
      }
      const context = CONTEXTS.find((option) => option === (item.context ?? "all"));
      if (!context) {
        reject(`Unknown context "${item.context}" — expected one of ${CONTEXTS.join(", ")}.`);
      }

      const name = (item.name ?? "").trim();
      const label = name || `step ${rows.length + 1}`;
      const prompt = item.prompt.trim();
      if (!prompt) {
        reject(`${label} has no prompt.`);
      }

      const id = (item.id ?? "").trim() || crypto.randomUUID();
      if (ids.has(id)) {
        reject(`${label} reuses the id of another step in the same flow.`);
      }
      ids.add(id);

      const cases = (item.cases ?? []).map((option) => option.trim()).filter(Boolean);
      if (kind === "decision" && cases.length === 0) {
        reject(`${label} is a decision with no cases to choose between.`);
      }
      if (kind !== "decision" && (item.branches?.length ?? 0) > 0) {
        reject(`${label} is not a decision, so it cannot have branches.`);
      }
      if (cases.some((option, at) => cases.some((other, i) => i < at && sameCase(option, other)))) {
        reject(`${label} declares the same case twice.`);
      }

      rows.push({
        id,
        taskId,
        parentId,
        branch,
        position: index,
        kind,
        name,
        prompt,
        cases: kind === "decision" ? cases : null,
        model: (item.model ?? "").trim(),
        systemPrompt: item.systemPrompt ?? "",
        replaceSystemPrompt: item.replaceSystemPrompt ?? false,
        context,
        enabled: item.enabled ?? true,
      });

      const taken = new Set<string>();
      for (const arm of item.branches ?? []) {
        // The stored `branch` has to be the exact string the decision will answer with, or the
        // runner will look up an arm that is not there.
        const declared = cases.find((option) => sameCase(option, arm.case));
        const resolved =
          declared ?? (sameCase(arm.case, DEFAULT_BRANCH) ? DEFAULT_BRANCH : undefined);
        if (!resolved) {
          reject(
            `${label} has a branch for "${arm.case}", which is not one of its cases ` +
              `(${cases.join(", ")}) or "${DEFAULT_BRANCH}".`,
          );
        }
        if (taken.has(resolved)) {
          reject(`${label} has two branches for "${arm.case}".`);
        }
        taken.add(resolved);
        walk(arm.steps ?? [], id, resolved, depth + 1);
      }
    });
  };

  walk(input, null, "", 0);
  return rows;
}

/**
 * What a colliding row overwrites: the columns an edit is allowed to move.
 *
 * Read off the table rather than listed by hand, so a column added to the schema is carried
 * through an edit without a third place to remember. `id` and `taskId` say which row this is;
 * `createdAt` is when it first appeared, which editing it does not change — and which is what
 * `buildTree` tie-breaks two siblings on when they share a position.
 */
const KEEP = new Set(["id", "taskId", "createdAt"]);

const OVERWRITE = Object.fromEntries(
  Object.entries(getTableColumns(steps))
    .filter(([field]) => !KEEP.has(field))
    .map(([field, column]) => [field, sql`excluded.${sql.identifier(column.name)}`]),
) as PgUpdateSetSource<typeof steps>;

/**
 * Replaces a task's steps with these, all of it or none of it.
 *
 * The parents are broken first because deleting a step cascades to its children, and a step
 * being *moved* out of a branch would otherwise be deleted along with the branch it left.
 * Surviving rows are updated in place rather than deleted and recreated, so a step that lives
 * through an edit keeps its id — and with it the `run_steps` rows of every past run that point
 * at it.
 *
 * The task's own `updatedAt` moves with the flow, in the same transaction. Nothing about the
 * task row changes here, so it would otherwise sit still through a rewrite of the whole flow —
 * and `updatedAt` is what "newest edit first" orders by, so an edit that only touched steps
 * would be invisible to the listing an agent uses to find its own recent work.
 */
export async function writeTaskSteps(taskId: string, rows: NewStep[]): Promise<void> {
  const keep = rows.map((row) => row.id);

  await db.transaction(async (tx) => {
    await tx.update(steps).set({ parentId: null }).where(eq(steps.taskId, taskId));
    await tx
      .delete(steps)
      .where(
        keep.length
          ? and(eq(steps.taskId, taskId), notInArray(steps.id, keep))
          : eq(steps.taskId, taskId),
      );

    // One statement, not one per step: postgres checks the self-referencing foreign key at the
    // end of it, so the pre-order that `flattenSteps` produces is still what makes it satisfiable.
    if (rows.length) {
      await tx.insert(steps).values(rows).onConflictDoUpdate({ target: steps.id, set: OVERWRITE });
    }

    await tx.update(tasks).set({ updatedAt: new Date() }).where(eq(tasks.id, taskId));
  });
}

/** Ids the client supplied that already belong to somebody else. */
export async function foreignIds(taskId: string, rows: NewStep[]): Promise<string[]> {
  const ids = rows.map((row) => row.id);
  if (ids.length === 0) {
    return [];
  }
  const existing = await db
    .select({ id: steps.id, taskId: steps.taskId })
    .from(steps)
    .where(inArray(steps.id, ids));
  return existing.filter((row) => row.taskId !== taskId).map((row) => row.id);
}
