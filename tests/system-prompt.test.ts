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
    expected: { host: "H", task: "T\n\nP" },
  },
  {
    title: "a task replaces the host",
    layers: [replace("T"), add("P")],
    expected: { host: "", task: "T\n\nP" },
  },
  {
    title: "a step replaces the task and the host",
    layers: [add("T"), replace("P")],
    expected: { host: "", task: "P" },
  },
  {
    title: "a blank layer adds nothing",
    layers: [add(" \n"), add("P")],
    expected: { host: "H", task: "P" },
  },
  {
    title: "a blank layer set to replace replaces nothing",
    layers: [add("T"), replace("")],
    expected: { host: "H", task: "T" },
  },
  { title: "no layers is the host alone", layers: [], expected: { host: "H", task: "" } },
])("$title", ({ layers, expected }) => {
  expect(stackSystemPrompt(" H\n", layers)).toEqual(expected);
});

// The upgrade must not change what an existing task is told: a prompt written before the layers
// stacked was written to stand alone. Applied by hand against a bare PGlite, since the boot path
// runs every migration at once and leaves no moment to put the old rows in.
test("the upgrade marks every existing non-blank system prompt as replacing", async () => {
  const folder = path.join(import.meta.dirname, "..", "drizzle");
  const migrations = fs
    .readdirSync(folder)
    .filter((name) => fs.existsSync(path.join(folder, name, "migration.sql")))
    .sort();
  const pg = new PGlite();
  const apply = async (name: string) => {
    const sql = fs.readFileSync(path.join(folder, name, "migration.sql"), "utf8");
    for (const statement of sql.split("--> statement-breakpoint")) {
      if (statement.trim()) {
        await pg.exec(statement);
      }
    }
  };
  const stacking = migrations.findIndex((name) =>
    fs
      .readFileSync(path.join(folder, name, "migration.sql"), "utf8")
      .includes("replaceSystemPrompt"),
  );
  expect(stacking).toBeGreaterThan(0);

  for (const name of migrations.slice(0, stacking)) {
    await apply(name);
  }
  await pg.exec(`
    INSERT INTO agents (id, name, "systemPrompt", "createdAt", "updatedAt")
      VALUES ('a1', 'kept', 'Be brief.', now(), now()), ('a2', 'blank', ' ', now(), now());
    INSERT INTO tasks (id, name, prompt, "systemPrompt", "createdAt", "updatedAt")
      VALUES ('t1', 'kept', 'go', 'Be brief.', now(), now()), ('t2', 'blank', 'go', '', now(), now());
    INSERT INTO steps (id, "taskId", "systemPrompt", "createdAt")
      VALUES ('s1', 't1', 'Be brief.', now()), ('s2', 't1', '', now());
  `);
  for (const name of migrations.slice(stacking)) {
    await apply(name);
  }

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
