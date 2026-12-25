import { expect, test } from "vitest";
import { overrides, type ProfileColumns } from "../web/lib/agent-overrides.ts";

/** A profile's columns at their inherit sentinels, with a test's own over them. */
const columns = (over: Partial<ProfileColumns> = {}): ProfileColumns => ({
  baseUrl: "",
  model: "",
  systemPrompt: "",
  reasoningReplay: "inherit",
  maxTokens: -1,
  temperature: -1,
  maxToolIterations: -1,
  toolDiscovery: "inherit",
  toolSelectModel: "",
  toolExecution: "inherit",
  serverInstructions: "inherit",
  compactionModel: "",
  requestTimeoutSeconds: -1,
  maxRetries: -1,
  ...over,
});

test("a profile that inherits everything is said to override nothing", () => {
  expect(overrides(columns())).toEqual([]);
});

test("a profile is summarised by the columns it sets, and a zero is one of them", () => {
  const said = overrides(columns({ model: "qwen3", maxToolIterations: 4, maxRetries: 0 }));

  expect(said).toEqual(["qwen3", "4 tool steps", "0 retries"]);
});
