/** The columns a profile overrides Settings with. */
export interface ProfileColumns {
  baseUrl: string;
  model: string;
  systemPrompt: string;
  reasoningReplay: string;
  maxTokens: number;
  temperature: number;
  maxToolIterations: number;
  toolDiscovery: string;
  toolSelectModel: string;
  toolExecution: string;
  serverInstructions: string;
  compactionModel: string;
  requestTimeoutSeconds: number;
  maxRetries: number;
}

/** How the profile list says a tool-execution mode. */
const EXECUTION_PHRASE: Record<string, string> = {
  sequential: "tools one at a time",
  parallel: "tools in parallel",
  auto: "reads in parallel",
};

/** How the profile list says a replay policy, which is not a word a person would pick. */
const REPLAY_PHRASE: Record<string, string> = {
  all: "thinking sent back",
  tool_loop: "thinking sent back in tool calls",
  none: "thinking not sent back",
};

/**
 * What a profile changes, one phrase per column that is not at its inherit sentinel.
 *
 * A profile is mostly inherit, so listing what it *is* would be listing the settings page.
 *
 * @param agent - The profile's columns, sentinels and all.
 * @returns The phrases, in the order the form asks for them; empty for one that changes nothing.
 */
export function overrides(agent: ProfileColumns): string[] {
  const said: string[] = [];
  if (agent.baseUrl) {
    said.push(agent.baseUrl);
  }
  if (agent.model) {
    said.push(agent.model);
  }
  if (agent.systemPrompt) {
    said.push("system prompt");
  }
  if (agent.reasoningReplay !== "inherit") {
    said.push(REPLAY_PHRASE[agent.reasoningReplay] ?? `thinking: ${agent.reasoningReplay}`);
  }
  if (agent.maxTokens >= 0) {
    said.push(`${agent.maxTokens} tokens`);
  }
  if (agent.temperature >= 0) {
    said.push(`temp ${agent.temperature}`);
  }
  if (agent.maxToolIterations >= 0) {
    said.push(`${agent.maxToolIterations} tool steps`);
  }
  if (agent.toolDiscovery !== "inherit") {
    said.push(agent.toolDiscovery);
  }
  if (agent.toolSelectModel) {
    said.push(`picks tools with ${agent.toolSelectModel}`);
  }
  if (agent.toolExecution !== "inherit") {
    said.push(EXECUTION_PHRASE[agent.toolExecution] ?? `tools: ${agent.toolExecution}`);
  }
  if (agent.serverInstructions !== "inherit") {
    said.push(agent.serverInstructions === "on" ? "server instructions" : "no server instructions");
  }
  if (agent.compactionModel) {
    said.push(`compacts with ${agent.compactionModel}`);
  }
  if (agent.requestTimeoutSeconds >= 0) {
    said.push(`${agent.requestTimeoutSeconds}s of silence`);
  }
  if (agent.maxRetries >= 0) {
    said.push(`${agent.maxRetries} retries`);
  }
  return said;
}
