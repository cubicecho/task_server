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
 * @returns `/graphql` as `server/index.ts` builds it, with the options from `crossOriginOptions`.
 */
function door(origins: string[] = []) {
  return createYoga({ schema, graphqlEndpoint: "/graphql", ...cors.crossOriginOptions(origins) });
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

/** The content type of a urlencoded form post. */
const URLENCODED = "application/x-www-form-urlencoded";

/** A task creation as each kind of body a page can post without a preflight. */
const createByUrlencoded = (name: string) => new URLSearchParams({ query: createTask(name) });
const createByMultipart = (name: string) => {
  const form = new FormData();
  form.set("operations", JSON.stringify({ query: createTask(name) }));
  form.set("map", "{}");
  return form;
};

/** A mutation that leaves a task called `name` behind if it runs. */
function createTask(name: string): string {
  return `mutation { createTask(values: { name: "${name}", prompt: "x" }) { id } }`;
}

/** A POST to `/graphql` from an unlisted page, with the content type its body implies. */
function postBody(body: BodyInit, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/graphql", {
    method: "POST",
    headers: { origin: UNLISTED, ...headers },
    body,
  });
}

/** The names of the tasks in the database, read past `/graphql`. */
async function taskNames(): Promise<string[]> {
  const { db } = await import("../server/db/client.ts");
  const { tasks } = await import("../server/db/schema.ts");
  return (await db.select({ name: tasks.name }).from(tasks)).map((row) => row.name);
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

test.each([
  { kind: "urlencoded", listed: "no origin", origins: [], bodyOf: createByUrlencoded },
  { kind: "urlencoded", listed: "one origin", origins: [SYMPHONY], bodyOf: createByUrlencoded },
  { kind: "multipart", listed: "no origin", origins: [], bodyOf: createByMultipart },
  { kind: "multipart", listed: "one origin", origins: [SYMPHONY], bodyOf: createByMultipart },
])("a $kind mutation is refused and does not run, with $listed listed", async (row) => {
  const name = `${row.kind}, ${row.listed}`;

  const response = await door(row.origins).fetch(postBody(row.bodyOf(name)));

  expect(response.status).toBe(415);
  expect(await taskNames()).not.toContain(name);
});

test.each([
  "text/plain",
  "application/graphql",
  "text/plain; charset=application/json",
  `${URLENCODED}; charset=application/json`,
])("a POST sent as %s is refused", async (contentType) => {
  const body = JSON.stringify({ query: "{ tasks { id } }" });

  const response = await door().fetch(postBody(body, { "content-type": contentType }));

  expect(response.status).toBe(415);
});

test("a POST with no content type is refused", async () => {
  const body = new TextEncoder().encode(JSON.stringify({ query: "{ tasks { id } }" }));

  const response = await door().fetch(postBody(body));

  expect(response.status).toBe(415);
});

test.each(["application/json", "application/json; charset=utf-8", "application/graphql+json"])(
  "a mutation sent as %s runs",
  async (contentType) => {
    const name = `sent as ${contentType}`;
    const body = JSON.stringify({ query: createTask(name) });

    const response = await door().fetch(postBody(body, { "content-type": contentType }));

    expect(response.status).toBe(200);
    expect(await taskNames()).toContain(name);
  },
);

test("CORS_ORIGINS is comma-separated, trimmed, without trailing slashes or empty entries", () => {
  expect(cors.parseOrigins(undefined)).toEqual([]);
  expect(cors.parseOrigins("   ")).toEqual([]);
  expect(cors.parseOrigins(` ${SYMPHONY}/ ,, ${OTHER} ,`)).toEqual([SYMPHONY, OTHER]);
});
