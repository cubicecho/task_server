/**
 * A step's system prompt, as the layers it is written in add up.
 *
 * The layers are, bottom first, the settings row, the task's agent profile, the task and the step.
 * Each adds to the ones below it unless it is set to replace them, and a blank one is no layer at
 * all — its replace switch included, so a switch left on over an emptied box cannot silently send a
 * step no system prompt. The bottom two are laid over each other by agent-core's resolver in
 * `profile.ts` and arrive here as one `host` text; the task and the step are stacked here.
 *
 * The two halves are kept apart because an ai-router agent is told them apart: the host text is the
 * request's leading system message and the task's half is a prompt part of its own. See `agent.ts`.
 */

/** One layer above the host's: a task's or a step's own system prompt. */
export interface PromptLayer {
  text: string;
  /** Take the place of every layer below, the host's included, rather than add to them. */
  replace: boolean;
}

/** What a step is told, in the two halves an ai-router agent is sent separately. */
export interface StackedSystemPrompt {
  /** The settings' and the profile's, as `resolveConfig` laid them over each other. */
  host: string;
  /** The task's and the step's, in that order. */
  task: string;
}

/** Joins texts as agent-core's plain layout does: trimmed, blank-line separated, empty ones left out. */
export const joinPrompts = (texts: readonly string[]): string =>
  texts
    .map((text) => text.trim())
    .filter(Boolean)
    .join("\n\n");

/**
 * Stacks the layers above the host's onto it.
 *
 * @param host - The settings' and the profile's prompt, already resolved.
 * @param layers - The task's, then the step's where there is one.
 */
export function stackSystemPrompt(
  host: string,
  layers: readonly PromptLayer[],
): StackedSystemPrompt {
  const present = layers.filter((layer) => layer.text.trim() !== "");
  const top = present.findLastIndex((layer) => layer.replace);
  return {
    host: top === -1 ? host.trim() : "",
    task: joinPrompts(present.slice(Math.max(top, 0)).map((layer) => layer.text)),
  };
}
