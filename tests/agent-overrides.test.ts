import { expect, test } from "vitest";
import { overrides, type ProfileColumns } from "../web/lib/agent-overrides.ts";

/** A profile's columns at their inherit sentinels, with a test's own over them. */
const columns = (over: Partial<ProfileColumns> = {}): ProfileColumns => ({
  baseUrl: "",
  model: "",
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

test("a profile that sets every column is said to override each, in the form's order", () => {
  const said = overrides({
    baseUrl: "http://box/v1",
    model: "qwen3",
    reasoningReplay: "tool_loop",
    maxTokens: 0,
    temperature: 0.5,
    maxToolIterations: 4,
    toolDiscovery: "ondemand",
    toolSelectModel: "small",
    toolExecution: "auto",
    serverInstructions: "off",
    compactionModel: "tiny",
    requestTimeoutSeconds: 30,
    maxRetries: 2,
  });

  expect(said).toEqual([
    "http://box/v1",
    "qwen3",
    "thinking sent back in tool calls",
    "0 tokens",
    "temp 0.5",
    "4 tool steps",
    "ondemand",
    "picks tools with small",
    "reads in parallel",
    "no server instructions",
    "compacts with tiny",
    "30s of silence",
    "2 retries",
  ]);
});
