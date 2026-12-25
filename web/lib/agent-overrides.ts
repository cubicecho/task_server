/** The columns a profile overrides Settings with. */
export interface ProfileColumns {
  baseUrl: string;
  model: string;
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

/** What a word column holds when it is left to settings. */
const INHERIT_WORD = "inherit";

/**
 * Whether a number column is set on the profile.
 *
 * @param value - The column's value.
 * @returns true for zero and up; a negative number is inherit.
 */
const isNumberSet = (value: number) => value >= 0;

/**
 * Whether a word column is set on the profile.
 *
 * @param word - The column's value.
 * @returns true for any word but `inherit`.
 */
const isWordSet = (word: string) => word !== INHERIT_WORD;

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
  if (isWordSet(agent.reasoningReplay)) {
    said.push(REPLAY_PHRASE[agent.reasoningReplay] ?? `thinking: ${agent.reasoningReplay}`);
  }
  if (isNumberSet(agent.maxTokens)) {
    said.push(`${agent.maxTokens} tokens`);
  }
  if (isNumberSet(agent.temperature)) {
    said.push(`temp ${agent.temperature}`);
  }
  if (isNumberSet(agent.maxToolIterations)) {
    said.push(`${agent.maxToolIterations} tool steps`);
  }
  if (isWordSet(agent.toolDiscovery)) {
    said.push(agent.toolDiscovery);
  }
  if (agent.toolSelectModel) {
    said.push(`picks tools with ${agent.toolSelectModel}`);
  }
  if (isWordSet(agent.toolExecution)) {
    said.push(EXECUTION_PHRASE[agent.toolExecution] ?? `tools: ${agent.toolExecution}`);
  }
  if (isWordSet(agent.serverInstructions)) {
    said.push(agent.serverInstructions === "on" ? "server instructions" : "no server instructions");
  }
  if (agent.compactionModel) {
    said.push(`compacts with ${agent.compactionModel}`);
  }
  if (isNumberSet(agent.requestTimeoutSeconds)) {
    said.push(`${agent.requestTimeoutSeconds}s of silence`);
  }
  if (isNumberSet(agent.maxRetries)) {
    said.push(`${agent.maxRetries} retries`);
  }
  return said;
}
