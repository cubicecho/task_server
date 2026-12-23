import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  BackfillTaskDocument,
  RunMissedRunsDocument,
  RunTaskDocument,
  StopTaskDocument,
} from "@/__generated__/graphql/graphql";
import { useToast } from "@/components/ui/toast";
import { request } from "@/lib/gql";

/** Every list a run starting, ending, being stopped or being deleted is drawn in. */
// `task-artifacts` and `artifacts` too: a deleted run takes its links with it, and a finished one
// may add some.
const SHOWN_IN = ["tasks", "runs", "status", "task-artifacts", "artifacts"];

/** Refetches every page that draws a run, for whichever mutation just changed one. */
export function useRefreshRuns() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of SHOWN_IN) {
      queryClient.invalidateQueries({ queryKey: [key] });
    }
  };
}

/**
 * Starts a task by hand, from whichever page offers the button.
 *
 * `runTask` answers only when the run is over, so success here is not "started": it is an
 * outcome, and the toast says which. Written per page, one of the three announced a failed run
 * as a success.
 */
export function useRunTask() {
  const toast = useToast();
  const refresh = useRefreshRuns();
  return useMutation({
    mutationFn: (variables: { taskId: string; payload?: unknown; runDate?: string }) =>
      request(RunTaskDocument, variables),
    onSuccess: ({ runTask: { status, error } }) => {
      if (status === "error") {
        toast(error || "Run failed");
      } else if (status === "stopped") {
        toast("Run stopped", "positive");
      } else {
        toast("Run finished", "positive");
      }
      refresh();
    },
  });
}

/**
 * Queues a range of missed days. Unlike `useRunTask` this settles at once, so the toast says
 * what was queued, not how it went: the runs follow one at a time and the Runs page shows them.
 */
export function useBackfillTask() {
  const toast = useToast();
  const refresh = useRefreshRuns();
  return useMutation({
    mutationFn: (variables: {
      taskId: string;
      from: string;
      to: string;
      payload?: unknown;
      skipDone: boolean;
      parallel: boolean;
    }) => request(BackfillTaskDocument, variables),
    onSuccess: ({ backfillTask: { queued, skipped } }) => {
      const already = skipped.length ? ` (${plural(skipped.length, "day")} already ran)` : "";
      if (queued.length === 0) {
        toast(`Nothing to queue${already}`, "info");
      } else {
        toast(`Queued ${plural(queued.length, "run")}${already}`, "positive");
      }
      refresh();
    },
  });
}

/**
 * Queues the missed days a person was shown, and says how many were.
 *
 * @returns The mutation, which takes the task, its days and whether they may run side by side.
 */
export function useRunMissedRuns() {
  const toast = useToast();
  const refresh = useRefreshRuns();
  return useMutation({
    mutationFn: (variables: { taskId: string; days: string[]; parallel: boolean }) =>
      request(RunMissedRunsDocument, variables),
    onSuccess: ({ runMissedRuns: { queued, skipped } }) => {
      const already = skipped.length ? ` (${plural(skipped.length, "day")} ran meanwhile)` : "";
      if (queued.length === 0) {
        toast(`Nothing to queue${already}`, "info");
      } else {
        toast(`Queued ${plural(queued.length, "run")}${already}`, "positive");
      }
      refresh();
    },
  });
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** What the run dialog asks for: one run, or with `through` a range of days. */
export interface RunRequest {
  payload: unknown;
  runDate?: string;
  /** The last day of a range; set, `runDate` is its first and the days are queued. */
  through?: string;
  /** Leave out the days in the range that already ran. */
  skipDone: boolean;
  /** Run the range's days side by side, up to the run limit. */
  parallel: boolean;
}

/**
 * Starts what the run dialog asked for: a run now, or a backfill of the days in its range.
 * Handed the page's own `useRunTask`, so a run started from the dialog shows as pending on the
 * same buttons a run started from them does.
 */
export function useStartRun(run: ReturnType<typeof useRunTask>) {
  const backfill = useBackfillTask();
  return (taskId: string, { payload, runDate, through, skipDone, parallel }: RunRequest) => {
    if (through && runDate) {
      backfill.mutate({ taskId, from: runDate, to: through, payload, skipDone, parallel });
    } else {
      run.mutate({ taskId, payload, runDate });
    }
  };
}

/** Stops a task's run. A run is stopped through its task: the runner keys what is in flight by task. */
export function useStopTask() {
  const toast = useToast();
  const refresh = useRefreshRuns();
  return useMutation({
    mutationFn: (taskId: string) => request(StopTaskDocument, { taskId }),
    onSuccess: ({ stopTask }) => {
      // False means the run had already finished on its own — nothing was stopped, and the
      // refresh is what shows that.
      if (stopTask) {
        toast("Stopping…", "info");
      }
      refresh();
    },
  });
}
