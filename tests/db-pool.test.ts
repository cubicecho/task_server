import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("logs a connection that drops while idle, and carries on", async () => {
  // A server nothing listens as: the pool connects only when queried.
  vi.stubEnv("DATABASE_URL", "postgres://u:p@127.0.0.1:1/db");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.resetModules();
  const { db } = await import("../server/db/client.ts");
  const pool = db.$client as unknown as pg.Pool;
  pool.emit("error", new Error("terminating connection"), undefined as never);
  expect(warn).toHaveBeenCalledWith("[db] an idle connection dropped: terminating connection");
});
