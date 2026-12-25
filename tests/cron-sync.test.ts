import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { dataDir } from "./helpers.ts";

// Loading anything under server/ opens the database, so point it somewhere disposable first.
dataDir("cron-sync");

let cron: typeof import("../server/scheduler/cron.ts");
let db: typeof import("../server/db/client.ts").db;
let tables: typeof import("../server/db/schema.ts");
let taskId: string;

beforeAll(async () => {
  const { ensureSchema } = await import("../server/db/migrate.ts");
  await ensureSchema();
  cron = await import("../server/scheduler/cron.ts");
  db = (await import("../server/db/client.ts")).db;
  tables = await import("../server/db/schema.ts");
});

beforeEach(async () => {
  const [task] = await db
    .insert(tables.tasks)
    .values({ name: "digest", prompt: "summarise" })
    .returning();
  taskId = task.id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db.delete(tables.tasks);
});

afterAll(() => cron.stop());

/** Stores a trigger past the GraphQL write check, as one saved before that check was. */
async function storeTrigger(expression: string, timezone: string) {
  const [trigger] = await db
    .insert(tables.triggers)
    .values({ taskId, kind: "cron", cron: expression, timezone })
    .returning();
  return trigger;
}

const armed = () => cron.state().map((entry) => entry.triggerId);

test.each([
  { flaw: "an unknown time zone", expression: "0 9 * * *", zone: "Nope/Zone", named: "Nope/Zone" },
  { flaw: "an unreadable expression", expression: "every day", zone: "UTC", named: "every day" },
])(
  "a stored trigger with $flaw is logged and skipped, and the next one is armed",
  async ({ expression, zone, named }) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const bad = await storeTrigger(expression, zone);
    const good = await storeTrigger("0 9 * * *", "America/Chicago");

    await cron.sync();

    expect(armed()).toEqual([good.id]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(bad.id));
    expect(log).toHaveBeenCalledWith(expect.stringContaining(named));
  },
);

test("an armed trigger whose stored time zone becomes unknown is disarmed", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const trigger = await storeTrigger("0 9 * * *", "UTC");
  await cron.sync();
  expect(armed()).toEqual([trigger.id]);

  await db
    .update(tables.triggers)
    .set({ timezone: "Nope/Zone" })
    .where(eq(tables.triggers.id, trigger.id));
  await cron.sync();

  expect(armed()).toEqual([]);
});

test("a trigger is armed in any zone the scheduler can run, an offset and an alias included", async () => {
  const stored = [];
  for (const zone of ["", "UTC", "Etc/UTC", "US/Central", "+05:30"]) {
    stored.push((await storeTrigger("0 9 * * *", zone)).id);
  }

  await cron.sync();

  expect(armed().sort()).toEqual(stored.sort());
});
