import { useQuery } from "@tanstack/react-query";
import { LastPayloadDocument } from "@/__generated__/graphql/graphql";
import { CheckboxField, InputField, TextareaField, useAppForm } from "@/components/app-form";
import { DialogLayout } from "@/components/dialog-layout";
import { Button } from "@/components/ui/button";
import { request } from "@/lib/gql";
import { jsonProblem, parseJson } from "@/lib/json";
import type { RunRequest } from "@/lib/use-task-run";
import { dayOf, daysThrough, isRunDate } from "../../shared/run-date.ts";

/** The longest range the server queues in one go — `MAX_BACKFILL_DAYS` in `server/runner/backfill.ts`. */
const MAX_RANGE_DAYS = 366;

const pretty = (value: unknown) => JSON.stringify(value, null, 2);

/**
 * Starts a task with a webhook body typed by hand.
 *
 * The two things this exists for are the same thing from either end. A delivery that failed has
 * its body stored on the run and nothing that could hand it back, so the only way to try the fix
 * was to ask the sender to send again. A prompt with `{{event}}` in it had no way to be tried at
 * all before a sender existed — the first honest test of the template was in production.
 *
 * The body is shown rather than replayed silently, and the run it starts is a hand-started one:
 * this is a person deciding to run something, and the dialog is where they see exactly what
 * they are about to run it with.
 *
 * It is also where a missed day is run late: "Run as of" is the day `{{run.date}}` renders, so
 * a daily task that did not run on Tuesday can be asked to do Tuesday's work on Thursday. With
 * "Through" as well it is a range: one run is queued for each day in it the task's schedule
 * would have fired on, and they run one after another.
 */
export function RunDialog({
  taskId,
  taskName,
  body,
  runDate,
  onClose,
  onRun,
}: {
  taskId: string;
  taskName: string;
  /** The body to start from. Left out, the last one this task saw is fetched and offered. */
  body?: unknown;
  /** The day to start from — a replayed run's own. Left out, the box is empty, which is today. */
  runDate?: string;
  onClose: () => void;
  onRun: (request: RunRequest) => void;
}) {
  const last = useQuery({
    queryKey: ["last-payload", taskId],
    queryFn: () => request(LastPayloadDocument, { taskId }),
    enabled: body === undefined,
  });

  // The box is filled once, when the form mounts, so nothing lands in it behind the cursor.
  // Waiting for the fetch rather than filling it late is why this shows nothing for the moment
  // it takes: the query is one row by id, and only runs when there is no body to start from.
  if (body === undefined && last.isPending) {
    return null;
  }

  const { prefill, description } = startingBody(body, last.data?.runs[0]);

  return (
    <BodyForm
      taskName={taskName}
      prefill={prefill}
      runDate={runDate}
      description={description}
      onClose={onClose}
      onRun={onRun}
    />
  );
}

/** What is wrong with a range from `from` through `through`, if anything. Empty `through` is one day. */
function rangeProblem(from: string, through: string): string | undefined {
  if (!through) {
    return undefined;
  }
  if (!isRunDate(through)) {
    return "A day, as YYYY-MM-DD.";
  }
  if (!from) {
    return "Pick the first day in Run as of.";
  }
  if (through < from) {
    return "The range ends before it starts.";
  }
  if (through > dayOf(new Date())) {
    return "A range catches up days that have passed; end it today at the latest.";
  }
  if (isRunDate(from) && daysThrough(from, through).length > MAX_RANGE_DAYS) {
    return `At most ${MAX_RANGE_DAYS} days at once.`;
  }
  return undefined;
}

/** What the box opens holding, and the line under it that says where that came from. */
function startingBody(body: unknown, lastRun?: { payload?: unknown }) {
  if (body !== undefined) {
    return {
      prefill: pretty(body),
      description: "The body this run was given. Edit it to try something else.",
    };
  }
  if (lastRun) {
    return {
      prefill: pretty(lastRun.payload),
      description: "The last body this task saw. Edit it, or empty the box to run with none.",
    };
  }
  return {
    prefill: "",
    description: "JSON. Empty runs the task with no body, as pressing play does.",
  };
}

function BodyForm({
  taskName,
  prefill,
  runDate,
  description,
  onClose,
  onRun,
}: {
  taskName: string;
  prefill: string;
  runDate?: string;
  description: string;
  onClose: () => void;
  onRun: (request: RunRequest) => void;
}) {
  const form = useAppForm({
    defaultValues: {
      body: prefill,
      runDate: runDate ?? "",
      through: "",
      skipDone: true,
      parallel: true,
    },
    onSubmit: ({ value }) => {
      onRun({
        // Already known to parse — the field refuses to submit otherwise.
        payload: parseJson<unknown>(value.body, "The body", null),
        runDate: value.runDate || undefined,
        through: value.through || undefined,
        skipDone: value.skipDone,
        parallel: value.parallel,
      });
      onClose();
    },
  });

  return (
    <DialogLayout
      open
      onOpenChange={(open) => !open && onClose()}
      hasUnsavedChanges={() => !form.state.isDefaultValue}
      size="lg"
      title={`Run ${taskName}`}
      description={
        <>
          The prompt sees the body as <code>{"{{event}}"}</code>, exactly as a delivery to one of
          this task's webhooks would be, and the day as <code>{"{{run.date}}"}</code>. The run is a
          hand-started one and names no trigger. Give a range to catch up several missed days at
          once.
        </>
      }
      contentSlot={
        <form
          id="run-body"
          onSubmit={(event) => {
            event.preventDefault();
            form.handleSubmit();
          }}
        >
          <InputField
            form={form}
            name="runDate"
            label="Run as of"
            description="The day this run is for. Empty is today; pick a missed day to run it late."
            type="date"
            validators={{
              onChange: ({ value }: { value: string }) =>
                value && !isRunDate(value) ? "A day, as YYYY-MM-DD." : undefined,
            }}
          />
          <InputField
            form={form}
            name="through"
            label="Through"
            description="Optional. A later day makes this a range: one run for each day in it the task's schedule would have fired on, queued to run as slots free up."
            type="date"
            max={dayOf(new Date())}
            validators={{
              onChangeListenTo: ["runDate"],
              onChange: ({ value, fieldApi }) =>
                rangeProblem(fieldApi.form.getFieldValue("runDate"), value),
            }}
          />
          <CheckboxField
            form={form}
            name="skipDone"
            label="Skip days that already ran"
            description="For a range: leave out days that already have a run that finished ok."
          />
          <CheckboxField
            form={form}
            name="parallel"
            label="Run days side by side"
            description="For a range: start several days at once, up to the run limit in Settings. Untick it for a task whose days build on each other or rewrite one document."
          />
          <TextareaField
            form={form}
            name="body"
            label="Body"
            description={description}
            rows={10}
            className="font-mono text-xs"
            placeholder={'{ "repository": "task_server", "status": "failed" }'}
            validators={{
              // Malformed JSON used to be a toast on the way out, which arrived after the dialog
              // was already gone and said nothing about where in the box the fault was.
              onChange: ({ value }: { value: string }) => jsonProblem(value, "The body"),
            }}
          />
        </form>
      }
      // A function, so Cancel closes through the dialog's own door: `hasUnsavedChanges` guards
      // Escape, the overlay and the X, and a Cancel wired straight to `onClose` was the fourth
      // way out — the one people actually click — going around the ask.
      footerActionsSlot={(close) => (
        <>
          <Button variant="outline" onClick={close} content="Cancel" />
          <form.AppForm>
            <form.SubmitButton form="run-body" createLabel="Run" loadingLabel="Starting…" />
          </form.AppForm>
        </>
      )}
    />
  );
}
