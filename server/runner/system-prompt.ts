/**
 * A step's system prompt, as the layers it is written in add up.
 *
 * The layers are, bottom first, the settings row, the task and the step. Each adds to the ones
 * below it unless it replaces them. A blank one is no layer, and its replace switch does nothing.
 */

/** One layer above the settings': a task's or a step's own system prompt. */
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
 * Stacks layers onto the settings' prompt.
 *
 * @param settingsPrompt - The bottom layer.
 * @param layers - The task's, then the step's where there is one.
 * @returns The prompt as one text.
 */
export function stackSystemPrompt(settingsPrompt: string, layers: readonly PromptLayer[]): string {
  const stack = [{ text: settingsPrompt, replace: false }, ...layers].filter(
    (layer) => layer.text.trim() !== "",
  );
  const top = stack.findLastIndex((layer) => layer.replace);
  return joinPrompts(stack.slice(Math.max(top, 0)).map((layer) => layer.text));
}
