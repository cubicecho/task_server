import { NO_KEY } from "@cubicecho/agent-core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Agent, Settings } from "../server/db/schema.ts";
import { dataDir, echoRow, settingsRow } from "./helpers.ts";

// The profile module reaches the database as soon as it is imported, so point it somewhere
// disposable before anything under server/ loads.
dataDir("agents");

let db: typeof import("../server/db/client.ts")["db"];
let schema: typeof import("../server/db/schema.ts");
let profile: typeof import("../server/runner/profile.ts");
let mcp: typeof import("../server/runner/mcp.ts")["mcp"];

beforeAll(async () => {
  const { ensureSchema } = await import("../server/db/migrate.ts");
  await ensureSchema();
  ({ db } = await import("../server/db/client.ts"));
  schema = await import("../server/db/schema.ts");
  profile = await import("../server/runner/profile.ts");
  ({ mcp } = await import("../server/runner/mcp.ts"));
});

afterAll(async () => {
  await mcp.shutdown();
});

const settings = (over: Partial<Settings> = {}) =>
  settingsRow({
    baseUrl: "http://server:11434/v1",
    apiKey: "server-key",
    model: "server-model",
    systemPrompt: "server prompt",
    maxTokens: 1000,
    temperature: 0.5,
    maxToolIterations: 8,
    toolSelectModel: "small",
    requestTimeoutSeconds: 120,
    maxRetries: 2,
    ...over,
  });

/** A profile as the table hands one over: every column at its inherit sentinel. */
const agent = (over: Partial<Agent> = {}): Agent => ({
  id: "agent-1",
  name: "Profile",
  description: "",
  baseUrl: "",
  apiKey: "",
  model: "",
  systemPrompt: "",
  replaceSystemPrompt: false,
  maxTokens: -1,
  temperature: -1,
  maxToolIterations: -1,
  toolDiscovery: "inherit",
  toolSelectModel: "",
  toolExecution: "inherit",
  reasoningReplay: "inherit",
  serverInstructions: "inherit",
  compactionModel: "",
  requestTimeoutSeconds: -1,
  maxRetries: -1,
  mcpServerIds: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});

test("no profile, and a profile that overrides nothing, are the settings row", () => {
  const base = settings();
  expect(profile.resolveConfig(base, null)).toEqual(base);
  expect(profile.resolveConfig(base, agent())).toEqual(base);
});

/**
 * The whole sentinel matrix, held as rows rather than as a rule restated. Each case names what
 * the profile and the settings row say and the columns that should differ from the settings row;
 * the comparison is of the whole row, so a column that leaks in or goes missing fails too.
 */
const GOLDEN: {
  name: string;
  settings?: Partial<Settings>;
  agent: Partial<Agent>;
  expected: Partial<Settings>;
}[] = [
  {
    name: "every column filled in",
    agent: {
      model: "gpt-5",
      systemPrompt: "profile prompt",
      replaceSystemPrompt: true,
      maxTokens: 4000,
      temperature: 1.5,
      maxToolIterations: 3,
      toolDiscovery: "ondemand",
      toolSelectModel: "tiny",
      toolExecution: "parallel",
      reasoningReplay: "none",
      serverInstructions: "off",
      compactionModel: "summary",
      requestTimeoutSeconds: 30,
      maxRetries: 5,
    },
    expected: {
      model: "gpt-5",
      systemPrompt: "profile prompt",
      maxTokens: 4000,
      temperature: 1.5,
      maxToolIterations: 3,
      toolDiscovery: "ondemand",
      toolSelectModel: "tiny",
      toolExecution: "parallel",
      reasoningReplay: "none",
      serverInstructions: false,
      compactionModel: "summary",
      requestTimeoutSeconds: 30,
      maxRetries: 5,
    },
  },
  {
    name: "every number at zero",
    agent: {
      maxTokens: 0,
      temperature: 0,
      maxToolIterations: 0,
      requestTimeoutSeconds: 0,
      maxRetries: 0,
    },
    expected: {
      maxTokens: 0,
      temperature: 0,
      maxToolIterations: 0,
      requestTimeoutSeconds: 0,
      maxRetries: 0,
    },
  },
  {
    name: "any negative number inherits, not only -1",
    agent: {
      maxTokens: -5,
      temperature: -0.5,
      maxToolIterations: -2,
      requestTimeoutSeconds: -100,
      maxRetries: -3,
    },
    expected: {},
  },
  {
    name: "a zero in settings survives a profile that inherits it",
    settings: { maxTokens: 0, temperature: 0, maxToolIterations: 0, maxRetries: 0 },
    agent: { model: "gpt-5" },
    expected: { model: "gpt-5" },
  },
  {
    name: "whitespace in every string column",
    agent: {
      baseUrl: "  ",
      model: " \t",
      systemPrompt: "\n\n",
      toolSelectModel: " ",
      compactionModel: " ",
    },
    expected: {},
  },
  {
    name: "a padded string is trimmed on the way in",
    agent: { model: "  gpt-5 ", systemPrompt: "\n  be brief\n", toolSelectModel: " tiny " },
    expected: {
      model: "gpt-5",
      systemPrompt: "server prompt\n\nbe brief",
      toolSelectModel: "tiny",
    },
  },
  {
    name: "a profile's prompt adds to the server's",
    agent: { systemPrompt: "profile prompt" },
    expected: { systemPrompt: "server prompt\n\nprofile prompt" },
  },
  {
    name: "a profile's prompt set to replace takes the server's place",
    agent: { systemPrompt: "profile prompt", replaceSystemPrompt: true },
    expected: { systemPrompt: "profile prompt" },
  },
  {
    name: "a profile's prompt adds to nothing where the server has none",
    settings: { systemPrompt: "" },
    agent: { systemPrompt: "profile prompt" },
    expected: { systemPrompt: "profile prompt" },
  },
  {
    // A blank prompt is no part at all, so its mode has nothing to say.
    name: "a blank profile prompt set to replace leaves the server's alone",
    agent: { systemPrompt: " ", replaceSystemPrompt: true },
    expected: {},
  },
  {
    name: "an empty string in settings stays empty under a profile that inherits it",
    settings: { toolSelectModel: "", systemPrompt: "" },
    agent: { model: "gpt-5" },
    expected: { model: "gpt-5" },
  },
  {
    // The one row that moved when the merge became agent-core's: the resolver joins prompt
    // parts and trims the result, so the server's prompt loses its padding once a profile is in
    // play. With no profile the settings row is returned untouched, padding and all.
    name: "a settings prompt with space around it, under a profile that inherits it",
    settings: { systemPrompt: "  server prompt\n" },
    agent: { model: "gpt-5" },
    expected: { model: "gpt-5", systemPrompt: "server prompt" },
  },
  {
    name: "a profile turns compaction on where settings leaves it off",
    agent: { compactionModel: "summary" },
    expected: { compactionModel: "summary" },
  },
  {
    name: "a profile that leaves compaction blank inherits the server's",
    settings: { compactionModel: "summary" },
    agent: { model: "gpt-5" },
    expected: { model: "gpt-5" },
  },
  {
    name: "inherit over parallel",
    settings: { toolExecution: "parallel" },
    agent: { toolExecution: "inherit" },
    expected: {},
  },
  {
    name: "sequential over parallel",
    settings: { toolExecution: "parallel" },
    agent: { toolExecution: "sequential" },
    expected: { toolExecution: "sequential" },
  },
  {
    name: "auto over sequential",
    settings: { toolExecution: "sequential" },
    agent: { toolExecution: "auto" },
    expected: { toolExecution: "auto" },
  },
  {
    name: "inherit over instructions off",
    settings: { serverInstructions: false },
    agent: { serverInstructions: "inherit" },
    expected: {},
  },
  {
    name: "instructions on over off",
    settings: { serverInstructions: false },
    agent: { serverInstructions: "on" },
    expected: { serverInstructions: true },
  },
  {
    name: "inherit over a narrowed replay",
    settings: { reasoningReplay: "tool_loop" },
    agent: { reasoningReplay: "inherit" },
    expected: {},
  },
  {
    // The one value whose column spelling is not agent-core's, so it is translated both ways.
    name: "tool_loop over all",
    agent: { reasoningReplay: "tool_loop" },
    expected: { reasoningReplay: "tool_loop" },
  },
  {
    name: "all over none",
    settings: { reasoningReplay: "none" },
    agent: { reasoningReplay: "all" },
    expected: { reasoningReplay: "all" },
  },
  {
    name: "inherit over ondemand",
    settings: { toolDiscovery: "ondemand" },
    agent: { toolDiscovery: "inherit" },
    expected: {},
  },
  {
    name: "eager over ondemand",
    settings: { toolDiscovery: "ondemand" },
    agent: { toolDiscovery: "eager" },
    expected: { toolDiscovery: "eager" },
  },
  {
    name: "another endpoint and no key",
    agent: { baseUrl: "http://friend/v1" },
    expected: { baseUrl: "http://friend/v1", apiKey: NO_KEY },
  },
  {
    name: "another endpoint, padded, and no key",
    agent: { baseUrl: "  http://friend/v1 " },
    expected: { baseUrl: "http://friend/v1", apiKey: NO_KEY },
  },
  {
    name: "another endpoint with its own key",
    agent: { baseUrl: "http://friend/v1", apiKey: "friend-key" },
    expected: { baseUrl: "http://friend/v1", apiKey: "friend-key" },
  },
  {
    name: "another endpoint when the server has no key either",
    settings: { apiKey: "" },
    agent: { baseUrl: "http://friend/v1" },
    expected: { baseUrl: "http://friend/v1", apiKey: NO_KEY },
  },
  {
    name: "the same endpoint written out again",
    agent: { baseUrl: " http://server:11434/v1 " },
    expected: {},
  },
  {
    name: "the same endpoint with a key of its own",
    agent: { apiKey: "other-key" },
    expected: { apiKey: "other-key" },
  },
  {
    // agent-core's spelling of "none", which sends what an empty key did: no auth header.
    name: "the same endpoint when the server has no key",
    settings: { apiKey: "" },
    agent: { model: "gpt-5" },
    expected: { model: "gpt-5", apiKey: NO_KEY },
  },
  {
    // A trailing slash is the same server, so the key it was issued for still goes to it.
    name: "the same endpoint with a trailing slash",
    agent: { baseUrl: "http://server:11434/v1/" },
    expected: { baseUrl: "http://server:11434/v1/" },
  },
  {
    name: "the same endpoint with the host in capitals and its default port",
    settings: { baseUrl: "https://api.example.com/v1" },
    agent: { baseUrl: "HTTPS://API.Example.com:443/v1" },
    expected: { baseUrl: "HTTPS://API.Example.com:443/v1" },
  },
  {
    // A path's case is the server's to read, so it is another endpoint.
    name: "a path in another case is another endpoint",
    agent: { baseUrl: "http://server:11434/V1" },
    expected: { baseUrl: "http://server:11434/V1", apiKey: NO_KEY },
  },
  {
    name: "a server scope changes nothing in the row",
    agent: { mcpServerIds: ["a", "b"] },
    expected: {},
  },
];

test.each(GOLDEN)("profile over settings: $name", ({ settings: base, agent: over, expected }) => {
  const row = settings(base);
  expect(profile.resolveConfig(row, agent(over))).toEqual({ ...row, ...expected });
});

test("an empty server list is every server, not none", () => {
  expect(profile.resolveServers(null)).toBeUndefined();
  expect(profile.resolveServers(agent())).toBeUndefined();
  expect(profile.resolveServers(agent({ mcpServerIds: [] }))).toBeUndefined();
  expect(profile.resolveServers(agent({ mcpServerIds: ["a", "b"] }))).toEqual(new Set(["a", "b"]));
});

test("a task reads its own profile, and a task with none reads settings", async () => {
  const [row] = await db
    .insert(schema.agents)
    .values({ name: "Local", baseUrl: "http://localhost:1234/v1", model: "qwen" })
    .returning();
  const [onProfile] = await db
    .insert(schema.tasks)
    .values({ name: "on profile", prompt: "go", agentId: row.id })
    .returning();
  const [plain] = await db.insert(schema.tasks).values({ name: "plain", prompt: "go" }).returning();

  const configured = await profile.configForTask(onProfile);
  expect(configured.config.baseUrl).toBe("http://localhost:1234/v1");
  expect(configured.config.model).toBe("qwen");

  const bare = await profile.configForTask(plain);
  expect(bare.config).toEqual(await (await import("../server/runner/llm.ts")).loadSettings());
  expect(bare.servers).toBeUndefined();

  // Deleting the profile leaves the task, running on the server's own settings again.
  await db.delete(schema.agents);
  const [after] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, onProfile.id));
  expect(after.agentId).toBeNull();
});

test("a run scoped to one server cannot see or call another's tools", async () => {
  await mcp.sync([
    echoRow({ id: "mine", slug: "mine" }),
    echoRow({ id: "theirs", slug: "theirs" }),
  ]);

  const names = (servers?: ReadonlySet<string>) =>
    mcp
      .tools({ servers })
      .flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []));

  expect(names()).toEqual(expect.arrayContaining(["mine__echo", "theirs__echo"]));
  const scoped = names(new Set(["mine"]));
  expect(scoped).toContain("mine__echo");
  expect(scoped.every((name) => name.startsWith("mine__"))).toBe(true);
  expect(mcp.catalog(new Set(["mine"])).map((entry) => entry.id)).toEqual(["mine"]);

  // A name the model remembers from a wider run is refused, not merely unlisted.
  await expect(mcp.call("theirs__echo", { text: "hi" }, new Set(["mine"]))).rejects.toThrow(
    /no connected MCP server offers a tool/,
  );
  await expect(mcp.call("mine__echo", { text: "hi" }, new Set(["mine"]))).resolves.toContain("hi");

  // Loading a schema by name is the same door, so it is held to the same scope.
  expect(mcp.tools({ names: ["theirs__echo"], servers: new Set(["mine"]) })).toEqual([]);
});

test("$OPENAI_API_KEY is the key when the settings row has none, and only then", async () => {
  const { loadSettings } = await import("../server/runner/llm.ts");
  const key = (apiKey: string) =>
    db.update(schema.settings).set({ apiKey }).where(eq(schema.settings.id, "default"));
  const before = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "from-the-environment";
  try {
    await key("");
    // Folded in where the row is read, so the turns and the side tasks cannot disagree about it.
    expect((await loadSettings()).apiKey).toBe("from-the-environment");

    await key("from-the-row");
    expect((await loadSettings()).apiKey).toBe("from-the-row");
  } finally {
    await key("");
    if (before === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = before;
    }
  }
});
