import type { GraphQLSchema } from "graphql";
import { createYoga } from "graphql-yoga";
import { beforeAll, expect, test } from "vitest";
import { dataDir } from "./helpers.ts";

dataDir("cors");

let schema: GraphQLSchema;
let cors: typeof import("../server/cors.ts");

beforeAll(async () => {
  const { ensureSchema } = await import("../server/db/migrate.ts");
  await ensureSchema();
  schema = (await import("../server/graphql/schema.ts")).schema;
  cors = await import("../server/cors.ts");
});

const UNLISTED = "https://evil.example";
const SYMPHONY = "https://symphony.example";
const OTHER = "https://other.example";

/**
 * @param origins - What `CORS_ORIGINS` would hold.
 * @returns `/graphql` as `server/index.ts` builds it, with CORS from `graphqlCors`.
 */
function door(origins: string[] = []) {
  return createYoga({ schema, graphqlEndpoint: "/graphql", ...cors.graphqlCors(origins) });
}

/**
 * @param origin - The page's origin.
 * @returns A browser's preflight for a JSON POST to `/graphql` from `origin`.
 */
function preflight(origin: string): Request {
  return new Request("http://localhost/graphql", {
    method: "OPTIONS",
    headers: {
      origin,
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
}

/**
 * @param origin - The page's origin.
 * @returns A JSON POST of a small query to `/graphql` from `origin`.
 */
function post(origin: string): Request {
  return new Request("http://localhost/graphql", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ query: "{ tasks { id } }" }),
  });
}

test("a preflight from another origin is not allowed", async () => {
  const response = await door().fetch(preflight(UNLISTED));
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
  expect(response.headers.get("access-control-allow-credentials")).toBeNull();
});

test("a POST from another origin carries no CORS headers", async () => {
  const response = await door().fetch(post(UNLISTED));
  expect(response.status).toBe(200);
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
});

test("a listed origin is allowed on the preflight and the POST, without credentials", async () => {
  const yoga = door([SYMPHONY]);
  const allowed = await yoga.fetch(preflight(SYMPHONY));
  expect(allowed.headers.get("access-control-allow-origin")).toBe(SYMPHONY);
  expect(allowed.headers.get("access-control-allow-methods")).toContain("POST");
  expect(allowed.headers.get("access-control-allow-credentials")).toBeNull();

  const answered = await yoga.fetch(post(SYMPHONY));
  expect(answered.status).toBe(200);
  expect(answered.headers.get("access-control-allow-origin")).toBe(SYMPHONY);
});

test("an unlisted origin gets no CORS headers, with one origin listed or several", async () => {
  for (const origins of [[SYMPHONY], [SYMPHONY, OTHER]]) {
    const yoga = door(origins);
    for (const request of [preflight(UNLISTED), post(UNLISTED)]) {
      const response = await yoga.fetch(request);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
  }
});

test("each of several listed origins is answered with its own origin", async () => {
  const yoga = door([SYMPHONY, OTHER]);
  for (const origin of [SYMPHONY, OTHER]) {
    const response = await yoga.fetch(post(origin));
    expect(response.headers.get("access-control-allow-origin")).toBe(origin);
  }
});

test("with origins listed, every response varies on Origin, allowed or not", async () => {
  const yoga = door([SYMPHONY]);
  for (const origin of [SYMPHONY, UNLISTED]) {
    for (const request of [preflight(origin), post(origin)]) {
      const vary = (await yoga.fetch(request)).headers.get("vary") ?? "";
      expect(vary.split(",").map((name) => name.trim())).toContain("Origin");
    }
  }
});

test("a * entry lets every origin in", async () => {
  const response = await door(["*"]).fetch(post(UNLISTED));
  expect(response.headers.get("access-control-allow-origin")).toBe(UNLISTED);
});

test("CORS_ORIGINS is comma-separated, trimmed, without trailing slashes or empty entries", () => {
  expect(cors.parseOrigins(undefined)).toEqual([]);
  expect(cors.parseOrigins("   ")).toEqual([]);
  expect(cors.parseOrigins(` ${SYMPHONY}/ ,, ${OTHER} ,`)).toEqual([SYMPHONY, OTHER]);
});
