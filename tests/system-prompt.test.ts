import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";
import { stackSystemPrompt } from "../server/runner/system-prompt.ts";

const add = (text: string) => ({ text, replace: false });
const replace = (text: string) => ({ text, replace: true });

test.each([
  {
    title: "every layer adds",
    layers: [add("T"), add("P")],
    expected: "H\n\nT\n\nP",
  },
  {
    title: "a task replaces the settings'",
    layers: [replace("T"), add("P")],
    expected: "T\n\nP",
  },
  {
    title: "a step replaces the task and the settings'",
    layers: [add("T"), replace("P")],
    expected: "P",
  },
  {
    title: "a blank layer adds nothing",
    layers: [add(" \n"), add("P")],
    expected: "H\n\nP",
  },
  {
    title: "a blank layer set to replace replaces nothing",
    layers: [add("T"), replace("")],
    expected: "H\n\nT",
  },
  { title: "no layers is the settings' alone", layers: [], expected: "H" },
])("$title", ({ layers, expected }) => {
  expect(stackSystemPrompt(" H\n", layers)).toEqual(expected);
});

const DRIZZLE = path.join(import.meta.dirname, "..", "drizzle");

const migrationSql = (name: string) =>
  fs.readFileSync(path.join(DRIZZLE, name, "migration.sql"), "utf8");

/** Every migration, oldest first. */
const MIGRATIONS = fs
  .readdirSync(DRIZZLE)
  .filter((name) => fs.existsSync(path.join(DRIZZLE, name, "migration.sql")))
  .sort();

/**
 * Applies migrations by hand to a bare PGlite. The boot path runs them all at once, which leaves no
 * moment to put a row in that was written before one of them.
 */
async function migrate(pg: PGlite, names: string[]) {
  for (const name of names) {
    for (const statement of migrationSql(name).split("--> statement-breakpoint")) {
      if (statement.trim()) {
        await pg.exec(statement);
      }
    }
  }
}

/** Where the migrations stop being older than the first one whose SQL holds `text`. */
function firstWith(text: string) {
  const index = MIGRATIONS.findIndex((name) => migrationSql(name).includes(text));
  expect(index, text).toBeGreaterThan(0);
  return index;
}

const CARRYING = '"carried"';

// The upgrade must not change what an existing task is told: a prompt written before the layers
// stacked was written to stand alone.
test("the upgrade marks every existing non-blank system prompt as replacing", async () => {
  const pg = new PGlite();
  const stacking = firstWith("replaceSystemPrompt");
  await migrate(pg, MIGRATIONS.slice(0, stacking));
  await pg.exec(`
    INSERT INTO agents (id, name, "systemPrompt", "createdAt", "updatedAt")
      VALUES ('a1', 'kept', 'Be brief.', now(), now()), ('a2', 'blank', ' ', now(), now());
    INSERT INTO tasks (id, name, prompt, "systemPrompt", "createdAt", "updatedAt")
      VALUES ('t1', 'kept', 'go', 'Be brief.', now(), now()), ('t2', 'blank', 'go', '', now(), now());
    INSERT INTO steps (id, "taskId", "systemPrompt", "createdAt")
      VALUES ('s1', 't1', 'Be brief.', now()), ('s2', 't1', '', now());
  `);

  await migrate(pg, MIGRATIONS.slice(stacking, firstWith(CARRYING)));

  for (const table of ["agents", "tasks", "steps"]) {
    const { rows } = await pg.query<{ id: string; replaceSystemPrompt: boolean }>(
      `SELECT id, "replaceSystemPrompt" FROM ${table} ORDER BY id`,
    );
    expect(
      rows.map((row) => row.replaceSystemPrompt),
      table,
    ).toEqual([true, false]);
  }
  await pg.close();
});

interface Upgraded {
  title: string;
  /** The agent's prompt before the upgrade. Absent is a task on no agent. */
  agent?: { text: string; replace: boolean };
  task: { text: string; replace: boolean };
  /** The task's row after it. */
  row: { text: string; replace: boolean };
  /** What the task is told over a settings prompt of "S", before the upgrade and after it. */
  told: string;
}

const UPGRADED: Upgraded[] = [
  {
    title: "both add",
    agent: add("A"),
    task: add("T"),
    row: add("A\n\nT"),
    told: "S\n\nA\n\nT",
  },
  {
    title: "the agent's replaces",
    agent: replace("A"),
    task: add("T"),
    row: replace("A\n\nT"),
    told: "A\n\nT",
  },
  {
    title: "the task's replaces an agent's that adds",
    agent: add("A"),
    task: replace("T"),
    row: replace("T"),
    told: "T",
  },
  {
    title: "the task's replaces an agent's that replaces",
    agent: replace("A"),
    task: replace(" T"),
    row: replace(" T"),
    told: "T",
  },
  { title: "the task has none", agent: add("A"), task: add(""), row: add("A"), told: "S\n\nA" },
  {
    title: "the task has none and the agent's replaces",
    agent: replace("A"),
    task: add(""),
    row: replace("A"),
    told: "A",
  },
  {
    title: "the task's switch is on over a blank prompt",
    agent: add("A"),
    task: replace(" \n"),
    row: add("A"),
    told: "S\n\nA",
  },
  {
    title: "the agent's switch is on over a blank prompt",
    agent: replace("\u00a0\n\u3000\ufeff"),
    task: add(" T "),
    row: add(" T "),
    told: "S\n\nT",
  },
  {
    title: "both are padded",
    agent: add("\ufeff\tA\n\nB\u00a0"),
    task: add("\u2003T\n"),
    row: add("A\n\nB\n\nT"),
    told: "S\n\nA\n\nB\n\nT",
  },
  { title: "the task is on no agent", task: replace("T"), row: replace("T"), told: "T" },
];

/** Writes each case's agent, where it has one, and its task, both named by the case's title. */
async function seedUpgraded(pg: PGlite) {
  for (const { title, agent, task } of UPGRADED) {
    if (agent) {
      await pg.query(
        `INSERT INTO agents (id, name, "systemPrompt", "replaceSystemPrompt", "createdAt", "updatedAt")
           VALUES ($1, $1, $2, $3, now(), now())`,
        [title, agent.text, agent.replace],
      );
    }
    await pg.query(
      `INSERT INTO tasks (id, name, prompt, "agentId", "systemPrompt", "replaceSystemPrompt", "createdAt", "updatedAt")
         VALUES ($1, $1, 'go', $2, $3, $4, now(), now())`,
      [title, agent ? title : null, task.text, task.replace],
    );
  }
}

test("the upgrade carries an agent's prompt onto its tasks, which are told what they were", async () => {
  const pg = new PGlite();
  const carrying = firstWith(CARRYING);
  await migrate(pg, MIGRATIONS.slice(0, carrying));
  await seedUpgraded(pg);

  await migrate(pg, MIGRATIONS.slice(carrying));

  const { rows } = await pg.query<{ id: string; text: string; replace: boolean }>(
    `SELECT id, "systemPrompt" AS text, "replaceSystemPrompt" AS replace FROM tasks`,
  );
  const byTitle = new Map(rows.map(({ id, ...row }) => [id, row]));
  const after = UPGRADED.map(({ title }) => ({ title, row: byTitle.get(title) }));
  expect(after).toEqual(UPGRADED.map(({ title, row }) => ({ title, row })));
  await pg.close();
});

test.each(UPGRADED)(
  "a task is told the same over the upgrade: $title",
  ({ agent, task, row, told }) => {
    const before = stackSystemPrompt("S", [...(agent ? [agent] : []), task]);
    const after = stackSystemPrompt("S", [row]);

    expect(before).toBe(told);
    expect(after).toBe(told);
  },
);
