import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { dataDir } from "./helpers.ts";

// Loading anything under server/ opens the database, so point it somewhere disposable first.
dataDir("boot");

// The hook and the test load the whole server between them, which is slow on a busy machine.
const LOAD_TIMEOUT_MS = 120_000;

let goodTriggerId: string;

beforeAll(async () => {
  // Production skips the codegen that rewrites files in the checkout, and port 0 is any free one.
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("PORT", "0");
  const { ensureSchema } = await import("../server/db/migrate.ts");
  await ensureSchema();
  const { db } = await import("../server/db/client.ts");
  const { settings, tasks, triggers } = await import("../server/db/schema.ts");
  await db.update(settings).set({ lanAdvertise: false, lanDiscovery: false });
  const [task] = await db.insert(tasks).values({ name: "digest", prompt: "summarise" }).returning();
  const daily = { taskId: task.id, kind: "cron", cron: "0 9 * * *" } as const;
  await db.insert(triggers).values({ ...daily, timezone: "Nope/Zone" });
  const [good] = await db
    .insert(triggers)
    .values({ ...daily, timezone: "UTC" })
    .returning();
  goodTriggerId = good.id;
  // Most of what the server loads, so the test's own time goes to starting it.
  await import("../server/mcp-endpoint.ts");
}, LOAD_TIMEOUT_MS);

afterAll(async () => {
  const { stop } = await import("../server/scheduler/cron.ts");
  stop();
  vi.unstubAllEnvs();
});

test(
  "the server starts with an unknown time zone in the table, and arms the other triggers",
  async () => {
    // The module awaits its whole startup, so the import settles only once the server is up.
    await import("../server/index.ts");

    const { state } = await import("../server/scheduler/cron.ts");
    expect(state().map((entry) => entry.triggerId)).toEqual([goodTriggerId]);
  },
  LOAD_TIMEOUT_MS,
);
