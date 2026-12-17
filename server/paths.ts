import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseOrigins } from "./cors.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

export const ROOT = path.resolve(here, "..");
export const DATA_DIR = process.env.TASK_SERVER_DATA_DIR ?? path.join(ROOT, "data");
export const PORT = Number(process.env.PORT ?? 8787);

/**
 * A postgres server to connect to. Empty — the default — runs PGlite inside the process
 * against `DATA_DIR`, so a fresh clone needs no database of its own. See `db/client.ts`.
 */
export const DATABASE_URL = process.env.DATABASE_URL ?? "";

/**
 * The other origins a browser may call `/graphql` from, such as a symphony dashboard. Empty — the
 * default — is none. Each one listed gets the operator's whole API, so list only pages you trust
 * as you trust yourself. See `cors.ts`.
 */
export const CORS_ORIGINS = parseOrigins(process.env.CORS_ORIGINS);
