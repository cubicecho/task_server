import type { RunArtifactFilters } from "@/__generated__/graphql/graphql";
import { ANY } from "@/lib/run-filters";

/**
 * What the Artifacts page is asking for, as the `where` the server is asked it in.
 *
 * Beside `run-filters.ts` for the same reason: `tests/artifact-history.test.ts` puts what this
 * builds, in the document the browser sends, against a real database, because whether a window
 * and a task narrow a `distinct` list the way the controls say is a question about SQL.
 */

export type ArtifactFilters = {
  taskId: string;
  window: string;
  /** The cutoff `window` resolved to when it was chosen (see `pickWindow`); null for any time. */
  from: string | null;
};

export const NO_ARTIFACT_FILTERS: ArtifactFilters = { taskId: ANY, window: ANY, from: null };

/** Whether any control is set: what a Clear button is offered for. */
export const isArtifactFiltered = (filters: ArtifactFilters) =>
  filters.taskId !== ANY || filters.window !== ANY;

/**
 * The controls as one `where`, or nothing when none are set.
 *
 * The window is on `updatedAt`, the last time a run linked the document, because a row is the
 * document as its latest link left it: "made in the last week" is a document some run touched
 * in the last week, however long ago it was first written.
 */
export function artifactWhere(filters: ArtifactFilters): RunArtifactFilters | undefined {
  const and: RunArtifactFilters[] = [];
  if (filters.taskId !== ANY) {
    and.push({ taskId: { eq: filters.taskId } });
  }
  if (filters.from) {
    and.push({ updatedAt: { gte: filters.from } });
  }
  return and.length ? { AND: and } : undefined;
}
