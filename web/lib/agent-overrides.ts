/** The columns a profile overrides Settings with. */
export interface ProfileColumns {
  /** The endpoint's base URL; `""` is inherit. */
  baseUrl: string;
  /** The model's id; `""` is inherit. */
  model: string;
  /** Which replies carry their thinking back: `all`, `tool_loop`, `none`, or `inherit`. */
  reasoningReplay: string;
  /** The most tokens a reply may hold; `-1` is inherit, and `0` is no ceiling. */
  maxTokens: number;
  /** The sampling temperature; `-1` is inherit, and `0` is a real answer. */
  temperature: number;
  /** The most tool round-trips in a run; `-1` is inherit. */
  maxToolIterations: number;
  /** How tools are offered to the model: `eager`, `ondemand`, or `inherit`. */
  toolDiscovery: string;
  /** The model that picks tools; `""` is inherit. */
  toolSelectModel: string;
  /** How a turn's tool calls run: `sequential`, `parallel`, `auto`, or `inherit`. */
  toolExecution: string;
  /** Whether the servers' instructions are sent: `on`, `off`, or `inherit`. */
  serverInstructions: string;
  /** The model that folds a full transcript; `""` is inherit. */
  compactionModel: string;
  /** Seconds of silence before a request is given up on; `-1` is inherit, and `0` waits forever. */
  requestTimeoutSeconds: number;
  /** Retries after a failed request; `-1` is inherit, and `0` is none. */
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
 * @param agent - The profile's columns, sentinels and all.
 * @returns The phrases, in the order the form asks for them; empty for one that changes nothing.
 *
 * @remarks
 * A column at its sentinel takes the settings' value and is left out.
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
