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

/** @returns `/graphql` as `server/index.ts` builds it, with CORS from `graphqlCors()`. */
function door() {
  return createYoga({ schema, graphqlEndpoint: "/graphql", cors: cors.graphqlCors() });
}

/** @returns A browser's preflight for a JSON POST to `/graphql` from `origin`. */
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

/** @returns A JSON POST of a small query to `/graphql` from `origin`. */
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
