import { useQuery } from "@tanstack/react-query";
import { CalendarSearch } from "lucide-react";
import { useState } from "react";
import {
  MissedRunsDocument,
  type MissedRunsQuery,
  type TaskFieldsFragment,
} from "@/__generated__/graphql/graphql";
import { InputField, useAppForm } from "@/components/app-form";
import { DialogLayout } from "@/components/dialog-layout";
import { FieldRow } from "@/components/field-row";
import { FormField } from "@/components/form-field";
import { List } from "@/components/list";
import { ListItem } from "@/components/list-item";
import { LoadState } from "@/components/load-state";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { NOT_A_DAY, periodProblem } from "@/lib/day-period";
import { formatCount, formatDate } from "@/lib/format";
import { request } from "@/lib/gql";
import { useRunMissedRuns } from "@/lib/use-task-run";
import { addDays, dayOf, isRunDate } from "../../shared/run-date.ts";

/** How many days the period covers when the dialog opens, today included. */
const OPENING_PERIOD_DAYS = 7;

interface Period {
  from: string;
  through: string;
}

/**
 * Looks back over a period for the days a task should have run on and did not, and offers to run
 * them.
 *
 * @remarks
 * Looking starts nothing. The answer stands for the period it was asked about, so editing either
 * day takes it off the screen until the next check.
 */
export function MissedRunsDialog({
  task,
  onClose,
}: {
  task: TaskFieldsFragment;
  onClose: () => void;
}) {
  const today = dayOf(new Date());
  const [period, setPeriod] = useState<Period>();
  const [parallel, setParallel] = useState(true);
  const runMissed = useRunMissedRuns();

  const missed = useQuery({
    queryKey: ["missed-runs", task.id, period],
    queryFn: () =>
      request(MissedRunsDocument, {
        taskId: task.id,
        from: period?.from ?? "",
        to: period?.through ?? "",
      }),
    enabled: period !== undefined,
    // The list a person is reading is the one Run queues, so nothing refetches it behind them.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0,
  });

  const form = useAppForm({
    defaultValues: { from: addDays(today, 1 - OPENING_PERIOD_DAYS), through: today },
    onSubmit: ({ value }) => {
      const isSamePeriod = value.from === period?.from && value.through === period?.through;
      if (isSamePeriod) {
        void missed.refetch();
      } else {
        setPeriod(value);
      }
    },
  });

  const hasSchedule = task.triggers.some((trigger) => trigger.kind === "cron" && trigger.enabled);
  const hasFailed = missed.isError && !missed.isFetching;
  const isSettled = period !== undefined && missed.isSuccess && !missed.isFetching;
  const result = isSettled ? missed.data.missedRuns : undefined;
  const days = result?.days ?? [];

  const run = () =>
    runMissed.mutate({ taskId: task.id, days, parallel }, { onSuccess: () => onClose() });

  return (
    <DialogLayout
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Missed runs of ${task.name}`}
      description="Lists the days this task's schedule was due on and that have no run. Checking starts nothing."
      contentSlot={
        hasSchedule ? (
          <>
            <form
              className="flex flex-col items-start gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                form.handleSubmit();
              }}
            >
              <FieldRow
                className="w-full"
                contentSlot={
                  <>
                    <InputField
                      form={form}
                      name="from"
                      label="From"
                      type="date"
                      max={today}
                      validators={{
                        onChange: ({ value }: { value: string }) =>
                          isRunDate(value) ? undefined : NOT_A_DAY,
                      }}
                      listeners={{ onChange: () => setPeriod(undefined) }}
                    />
                    <InputField
                      form={form}
                      name="through"
                      label="Through"
                      type="date"
                      max={today}
                      validators={{
                        onChangeListenTo: ["from"],
                        onChange: ({ value, fieldApi }) =>
                          periodProblem(fieldApi.form.getFieldValue("from"), value),
                      }}
                      listeners={{ onChange: () => setPeriod(undefined) }}
                    />
                  </>
                }
              />
              <form.AppForm>
                <form.SubmitButton
                  variant="outline"
                  createLabel="Check"
                  disabled={missed.isFetching}
                />
              </form.AppForm>
            </form>
            {period ? (
              <div className="flex flex-col gap-4">
                <LoadState
                  // A second check of one period is a refetch, and its old answer is not shown.
                  query={{
                    isPending: missed.isFetching,
                    isError: hasFailed,
                    error: missed.error,
                    refetch: missed.refetch,
                  }}
                  what="the missed runs"
                  count={1}
                />
                {result ? <Result period={period} result={result} /> : null}
              </div>
            ) : null}
            {days.length > 1 ? (
              <FormField
                label="Run days side by side"
                description="Start several days at once, up to the run limit in Settings. Untick it for a task whose days build on each other or rewrite one document."
                orientation="horizontal"
                controlSlot={
                  <Checkbox checked={parallel} onCheckedChange={(on) => setParallel(on === true)} />
                }
              />
            ) : null}
          </>
        ) : (
          <Alert
            title="No schedule to check"
            description="This task has no enabled cron trigger, so nothing says which days it should have run on."
          />
        )
      }
      footerActionsSlot={(close) => (
        <>
          <Button variant="outline" onClick={close} content="Close" />
          {days.length > 0 ? (
            <Button
              variant="positive"
              onClick={run}
              loading={runMissed.isPending}
              loadingLabel="Queueing…"
              disabled={!task.enabled}
              hint={
                task.enabled
                  ? undefined
                  : "Turn the task on first: a disabled task's runs are skipped"
              }
              content={`Run ${formatCount(days.length, "missed run")}`}
            />
          ) : null}
        </>
      )}
    />
  );
}

/** What a check found: the missed days, or that there were none, and any days it could not check. */
function Result({ period, result }: { period: Period; result: MissedRunsQuery["missedRuns"] }) {
  const { days, checkedFrom } = result;
  if (checkedFrom === null) {
    return (
      <Alert
        title="These days are too old to check"
        description="Their runs may have been deleted by the retention setting, so a missed run can't be told from a deleted one. Pick a later period."
      />
    );
  }
  return (
    <>
      {checkedFrom > period.from ? (
        <Alert
          title={`Checked from ${formatDate(checkedFrom)}`}
          description="Runs of earlier days may have been deleted by the retention setting, so those days are left out."
        />
      ) : null}
      {days.length === 0 ? (
        <Alert
          title="Nothing was missed"
          description="Every day the schedule was due on has a run."
        />
      ) : (
        <>
          <p role="status" className="text-foreground/60 text-sm">
            {formatCount(days.length, "missed run")}
          </p>
          <List
            label="Missed runs"
            contentSlot={days.map((day) => (
              <ListItem
                key={day}
                leadingSlot={<CalendarSearch className="size-4" />}
                title={formatDate(day)}
                meta={day}
              />
            ))}
          />
        </>
      )}
    </>
  );
}
