import { type GraphQLSchema, graphql, print } from "graphql";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  type ArtifactFilters,
  artifactWhere,
  isArtifactFiltered,
  NO_ARTIFACT_FILTERS,
} from "@/lib/artifact-filters";
import { pickWindow } from "@/lib/run-filters";
import { ArtifactsDocument } from "../web/__generated__/graphql/graphql.ts";
import { dataDir } from "./helpers.ts";

dataDir("artifact-history");

let schema: GraphQLSchema;
let cron: typeof import("../server/scheduler/cron.ts");
const taskIds: Record<string, string> = {};

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

beforeAll(async () => {
  const { ensureSchema } = await import("../server/db/migrate.ts");
  await ensureSchema();
  schema = (await import("../server/graphql/schema.ts")).schema;
  cron = await import("../server/scheduler/cron.ts");
  const { db } = await import("../server/db/client.ts");
  const tables = await import("../server/db/schema.ts");

  const link = async (task: string, days: number, uris: string[]) => {
    const [run] = await db
      .insert(tables.runs)
      .values({ taskId: taskIds[task], status: "ok", startedAt: daysAgo(days) })
      .returning();
    await db.insert(tables.runArtifacts).values(
      uris.map((uri) => ({
        runId: run.id,
        taskId: taskIds[task],
        uri,
        serverSlug: "docs",
        createdAt: daysAgo(days),
        updatedAt: daysAgo(days),
      })),
    );
  };

  for (const name of ["weekly report", "inbox digest"]) {
    const [task] = await db.insert(tables.tasks).values({ name, prompt: "go" }).returning();
    taskIds[name] = task.id;
  }
  // The report is rewritten weekly; the old draft was linked once, long ago.
  await link("weekly report", 21, ["docs://report.md", "docs://draft.md"]);
  await link("weekly report", 3, ["docs://report.md"]);
  await link("inbox digest", 10, ["docs://digest.md"]);
  // Both tasks have linked the shared log; the digest did so last.
  await link("weekly report", 6, ["docs://log.md"]);
  await link("inbox digest", 1, ["docs://log.md"]);
});

afterAll(() => {
  cron.stop();
});

/** The page's question, in the document the browser sends, of a real database. */
async function ask(filters: ArtifactFilters, limit = 50) {
  const result = await graphql({
    schema,
    source: print(ArtifactsDocument),
    variableValues: { where: artifactWhere(filters), limit },
  });
  expect(result.errors).toBeUndefined();
  const rows = (
    result.data as {
      runArtifacts: { uri: string; taskId: string; run: { task: { name: string } } }[];
    }
  ).runArtifacts;
  return rows.map((row) => `${row.uri} (${row.run.task.name})`);
}

test("unfiltered, every document is one row, as its latest link left it, newest first", async () => {
  expect(await ask(NO_ARTIFACT_FILTERS)).toEqual([
    // Linked by both tasks: the row is the latest link's, so it names the digest.
    "docs://log.md (inbox digest)",
    "docs://report.md (weekly report)",
    "docs://digest.md (inbox digest)",
    "docs://draft.md (weekly report)",
  ]);
});

test("a task narrows the list to the documents it linked last", async () => {
  expect(await ask({ ...NO_ARTIFACT_FILTERS, taskId: taskIds["weekly report"] })).toEqual([
    // The log is here too: within one task, its own latest link to it is the row.
    "docs://report.md (weekly report)",
    "docs://log.md (weekly report)",
    "docs://draft.md (weekly report)",
  ]);
});

test("a window keeps the documents some run linked inside it, however long ago they began", async () => {
  // The report was first linked three weeks ago and again three days ago, so it is in.
  expect(await ask({ ...NO_ARTIFACT_FILTERS, ...pickWindow("week") })).toEqual([
    "docs://log.md (inbox digest)",
    "docs://report.md (weekly report)",
  ]);
  expect(await ask({ ...NO_ARTIFACT_FILTERS, ...pickWindow("day") })).toEqual([]);
});

test("a task and a window together are both applied", async () => {
  expect(await ask({ taskId: taskIds["inbox digest"], ...pickWindow("week") })).toEqual([
    "docs://log.md (inbox digest)",
  ]);
});

test("the limit is a count of documents, not of links", async () => {
  expect(await ask(NO_ARTIFACT_FILTERS, 2)).toEqual([
    "docs://log.md (inbox digest)",
    "docs://report.md (weekly report)",
  ]);
});

test("only a set control counts as filtering, and none builds no where at all", () => {
  expect(isArtifactFiltered(NO_ARTIFACT_FILTERS)).toBe(false);
  expect(artifactWhere(NO_ARTIFACT_FILTERS)).toBeUndefined();
  expect(isArtifactFiltered({ ...NO_ARTIFACT_FILTERS, ...pickWindow("hour") })).toBe(true);
  expect(isArtifactFiltered({ ...NO_ARTIFACT_FILTERS, taskId: "t" })).toBe(true);
});
