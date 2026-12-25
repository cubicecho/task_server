/**
 * A step's system prompt, as the layers it is written in add up.
 *
 * The layers are, bottom first, the settings row, the task's agent profile, the task and the step.
 * Each adds to the ones below it unless it replaces them. A blank one is no layer, and its replace
 * switch does nothing. The bottom two arrive here as one text, laid over each other in `profile.ts`.
 */

/** One layer: a task's or a step's own system prompt. */
export interface PromptLayer {
  text: string;
  /** Take the place of every layer below, the settings' included, rather than add to them. */
  replace: boolean;
}

/**
 * Joins texts as agent-core's plain layout does: trimmed, blank-line separated, empty ones left out.
 *
 * @param texts - The texts, in reading order.
 * @returns One text, empty when every one of them is.
 */
export const joinPrompts = (texts: readonly string[]): string =>
  texts
    .map((text) => text.trim())
    .filter(Boolean)
    .join("\n\n");

/**
 * Stacks layers onto the text at the bottom.
 *
 * @param base - The settings' and the profile's prompt, already resolved.
 * @param layers - The task's, then the step's where there is one.
 * @returns The prompt as one text.
 */
export function stackSystemPrompt(base: string, layers: readonly PromptLayer[]): string {
  const stack = [{ text: base, replace: false }, ...layers].filter(
    (layer) => layer.text.trim() !== "",
  );
  const top = stack.findLastIndex((layer) => layer.replace);
  return joinPrompts(stack.slice(Math.max(top, 0)).map((layer) => layer.text));
}
