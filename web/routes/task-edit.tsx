import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useRef, useState } from "react";
import {
  AgentOptionsDocument,
  CreateTaskDocument,
  CreateTriggerDocument,
  DeleteTriggerDocument,
  SetTaskStepsDocument,
  type TaskDetailFieldsFragment,
  TaskDocument,
  TriggersKindEnum,
  UpdateTaskDocument,
  UpdateTriggerDocument,
} from "@/__generated__/graphql/graphql";
import {
  InputField,
  SelectField,
  SwitchField,
  TextareaField,
  useAppForm,
} from "@/components/app-form";
import { FieldRow } from "@/components/field-row";
import { LoadState } from "@/components/load-state";
import { ModelSelectField } from "@/components/model-select-field";
import { PageLayout } from "@/components/page-layout";
import { McpPromptButton, withPrompt } from "@/components/prompt-picker";
import { McpResourceButton } from "@/components/resource-picker";
import { Section } from "@/components/section";
import { StepList } from "@/components/step-editor";
import { TaskProduced } from "@/components/task-produced";
import { type DraftTrigger, TriggerEditor, toDraftTriggers } from "@/components/trigger-editor";
import { Button } from "@/components/ui/button";
import { ArrowLeft } from "@/components/ui/icons";
import { useToast } from "@/components/ui/toast";
import { describeFor } from "@/lib/docs";
import { type DraftStep, toDraft, toInput } from "@/lib/flow";
import { request } from "@/lib/gql";
import { isBlank, triggerProblem } from "@/lib/triggers";
import { required } from "@/lib/validators";

/** The notes under this form's fields are the columns' own descriptions. */
const doc = describeFor("Task");

// Radix refuses an empty item value, so "no profile" — which is null in the column — carries one.
const NO_AGENT = "__settings__";

const DESCRIPTION = "The prompt is step one. Everything in the flow runs after it, in order.";

/** Back to the list, in the slot a page's back link belongs in. */
const BackLink = () => (
  <Link to="/tasks" className="flex items-center gap-1 hover:underline">
    <ArrowLeft className="size-3.5" />
    Tasks
  </Link>
);

/**
 * The page behind `/tasks/new` and `/tasks/$taskId`.
 *
 * An existing task is fetched whole — triggers and flow included — before the form is built,
 * so the form is initialised once from real data rather than patched into shape afterwards.
 */
export function TaskEditRoute() {
  const { taskId } = useParams({ strict: false });

  const task = useQuery({
    queryKey: ["task", taskId],
    queryFn: () => request(TaskDocument, { id: taskId as string }),
    enabled: Boolean(taskId),
  });

  if (!taskId) {
    return <TaskForm />;
  }
  if (task.isPending || task.isError || !task.data?.task) {
    return (
      <PageLayout
        title="Task"
        width="prose"
        description={DESCRIPTION}
        backSlot={<BackLink />}
        loading={task.isPending}
        contentSlot={
          // A task that is simply not there is not a failed request, so it is said as an absence
          // rather than as an error with a Try again that could never work.
          <LoadState
            query={task}
            what="that task"
            record={task.data?.task}
            notFoundLabel="Task not found"
            level={2}
          />
        }
      />
    );
  }
  // Keyed so that navigating between two tasks rebuilds the form instead of keeping the
  // first one's edits.
  return <TaskForm key={task.data.task.id} task={task.data.task} />;
}

/**
 * Everything the page edits, in one store.
 *
 * The triggers and the flow are in here beside the five columns rather than in `useState` of
 * their own, so "are there unsaved changes" has one answer and the save writes one value.
 */
interface Form {
  name: string;
  prompt: string;
  agentId: string;
  model: string;
  systemPrompt: string;
  replaceSystemPrompt: boolean;
  triggers: DraftTrigger[];
  /**
   * The flow, held as `unknown` and cast at the two places it crosses this boundary.
   *
   * A step holds branches and a branch holds steps, so the type contains itself — and
   * TanStack Form types a field's `name` by walking the whole store's shape, which on a tree
   * like that does not terminate (`TS2589`, on the first field in the form rather than on the
   * flow). `unknown` is the one thing that walk stops at, so it is what keeps the flow in the
   * same store as the rest and the tree still typed everywhere it is actually edited.
   */
  steps: unknown;
}

function TaskForm({ task }: { task?: TaskDetailFieldsFragment }) {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  // Not a field: it is the tail of what the *last* save has to delete, not a value being edited.
  const [removed, setRemoved] = useState<string[]>([]);

  // Names only, and shared with every other form that needs them: a page that lists two tasks
  // side by side asks the server once.
  const agents = useQuery({
    queryKey: ["agents", "options"],
    queryFn: () => request(AgentOptionsDocument),
  });

  // What a save has already written, kept across attempts. A save is several requests, and one
  // that fails part-way has still created whatever came before it: without this a second press
  // of Save created the task again, and every trigger the first attempt had got to.
  const progress = useRef({
    taskId: task?.id,
    /** Draft key to the id the server gave it. */
    triggers: new Map<string, string>(),
    deleted: new Set<string>(),
  });

  const save = useMutation({
    mutationFn: async (form: Form) => {
      const done = progress.current;
      // Null rather than "": the column is a foreign key, and an empty string is not a profile.
      const values = {
        name: form.name.trim(),
        prompt: form.prompt.trim(),
        agentId: form.agentId === NO_AGENT ? null : form.agentId,
        model: form.model,
        systemPrompt: form.systemPrompt,
        replaceSystemPrompt: form.replaceSystemPrompt,
      };

      if (done.taskId) {
        await request(UpdateTaskDocument, { id: done.taskId, set: values });
      } else {
        done.taskId = (await request(CreateTaskDocument, { values })).createTask.id;
      }
      const taskId = done.taskId;

      // Triggers are saved one by one because `nestedWrites` is off (see
      // `server/graphql/schema.ts`). The flow is not: `setTaskSteps` writes the tree in one
      // transaction, so a flow either lands whole or not at all.
      for (const id of removed) {
        if (done.deleted.has(id)) {
          continue;
        }
        await request(DeleteTriggerDocument, { id });
        done.deleted.add(id);
      }
      const saved: DraftTrigger[] = [];
      for (const trigger of form.triggers) {
        // A row left blank is one that was added and never filled in, which is not an edit to
        // save. A webhook with no id would be worse than nothing: no address reaches it. A
        // *saved* row left blank never gets this far — the field's validator refuses it.
        if (isBlank(trigger)) {
          saved.push(trigger);
          continue;
        }
        const cron = trigger.cron.trim();
        const event = trigger.event.trim();

        const kind = trigger.kind === "cron" ? TriggersKindEnum.Cron : TriggersKindEnum.Event;
        const set = {
          kind,
          cron,
          timezone: trigger.timezone.trim(),
          event,
          enabled: trigger.enabled,
        };
        let id = trigger.id ?? done.triggers.get(trigger.key);
        if (id) {
          await request(UpdateTriggerDocument, { id, set });
        } else {
          id = (await request(CreateTriggerDocument, { values: { taskId, ...set } })).createTrigger
            .id;
          done.triggers.set(trigger.key, id);
        }
        // The trimmed values go back too, so the row reads as what was actually stored.
        saved.push({ ...trigger, id, cron, event, timezone: set.timezone });
      }

      const written = await request(SetTaskStepsDocument, {
        taskId,
        steps: toInput(form.steps as DraftStep[]),
      });
      return { taskId, triggers: saved, steps: toDraft(written.setTaskSteps) };
    },
  });

  // Annotated, not `satisfies`: the form's field names are typed from what is passed here, so
  // the flow has to arrive as `Form` says it does — opaquely — rather than as `toDraft` returns it.
  const defaults: Form = {
    name: task?.name ?? "",
    prompt: task?.prompt ?? "",
    agentId: task?.agentId ?? NO_AGENT,
    model: task?.model ?? "",
    systemPrompt: task?.systemPrompt ?? "",
    replaceSystemPrompt: task?.replaceSystemPrompt ?? false,
    triggers: toDraftTriggers(task?.triggers ?? []),
    steps: toDraft(task?.steps ?? []),
  };

  const form = useAppForm({
    defaultValues: defaults,
    onSubmit: async ({ value, formApi }) => {
      const written = await save.mutateAsync(value);
      toast(task ? "Task saved" : "Task created", "positive");
      // The name and the triggers are drawn on the status page, in the runs filter and under a
      // profile as well as in the list.
      for (const key of ["tasks", "status", "agents", "run-filter-tasks"]) {
        queryClient.invalidateQueries({ queryKey: [key] });
      }
      queryClient.invalidateQueries({ queryKey: ["task", written.taskId] });
      // The ids the server assigned come back, so a second save edits the same rows rather
      // than replacing them and orphaning their run history. The form is keyed on the task, so
      // the refetch behind these invalidations does not rebuild it — without this a second save
      // created every trigger a second time, and deleting one it had just created deleted
      // nothing, because the draft still had no id to delete by.
      formApi.reset({ ...value, triggers: written.triggers, steps: written.steps });
      setRemoved([]);
      progress.current.deleted.clear();
      if (!task) {
        navigate({ to: "/tasks/$taskId", params: { taskId: written.taskId } });
      }
    },
  });

  return (
    <PageLayout
      title={task ? "Edit task" : "New task"}
      width="prose"
      description={DESCRIPTION}
      backSlot={<BackLink />}
      actionSlot={
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={() => navigate({ to: "/tasks" })} content="Cancel" />
          <form.AppForm>
            <form.SubmitButton form="task" />
          </form.AppForm>
        </div>
      }
      contentSlot={
        <div className="flex flex-col gap-6">
          <form
            id="task"
            className="flex flex-col gap-6"
            onSubmit={(event) => {
              event.preventDefault();
              form.handleSubmit();
            }}
          >
            <InputField
              form={form}
              name="name"
              label="Name"
              required
              placeholder="Morning brief"
              validators={required("A task needs a name.")}
            />

            <div className="flex flex-col gap-2">
              <TextareaField
                form={form}
                name="prompt"
                label="Prompt"
                required
                description={doc("prompt")}
                // The label row's far end, which is where a control that writes into the field
                // belongs — beside its name rather than under the box it fills.
                actionSlot={
                  <div className="flex gap-2 empty:hidden">
                    <McpResourceButton
                      onInsert={(placeholder) =>
                        form.setFieldValue("prompt", (current) => withPrompt(current, placeholder))
                      }
                    />
                    <McpPromptButton
                      onInsert={(text) =>
                        form.setFieldValue("prompt", (current) => withPrompt(current, text))
                      }
                    />
                  </div>
                }
                rows={5}
                placeholder="Check the build status and summarise anything that broke overnight."
                validators={required("A task needs a prompt.")}
              />
              {/* Only worth saying where there is a webhook to say it about — on a task started by
                hand or on a schedule the placeholder has nothing to put there. */}
              <form.Subscribe
                selector={(state) => state.values.triggers.some((t) => t.kind === "event")}
              >
                {(hasWebhook) =>
                  hasWebhook ? (
                    <p className="text-foreground/60 text-sm">
                      Write <code>{"{{event}}"}</code> to place the body of the webhook that started
                      the run. A run started any other way renders it as a note saying there was
                      none.
                    </p>
                  ) : null
                }
              </form.Subscribe>
            </div>

            <SelectField
              form={form}
              name="agentId"
              label="Agent profile"
              description={doc("agentId")}
              options={[
                { value: NO_AGENT, label: "Server settings" },
                // A rule, because the first row is not one of the profiles: it is the absence of
                // one. Flush against them it reads as a profile somebody named "Server settings".
                { separator: true },
                ...(agents.data?.agents ?? []).map((agent) => ({
                  value: agent.id,
                  label: (
                    <>
                      {agent.name}
                      {agent.description ? (
                        <span className="text-foreground/60"> — {agent.description}</span>
                      ) : null}
                    </>
                  ),
                })),
              ]}
            />

            {/* The model picker asks the *profile's* endpoint for its models, so it is subscribed
              to the field above rather than reading a snapshot taken on render. */}
            <form.Subscribe selector={(state) => state.values.agentId}>
              {(agentId) => (
                <FieldRow
                  contentSlot={
                    <>
                      <ModelSelectField
                        form={form}
                        name="model"
                        label="Model"
                        description={
                          agentId === NO_AGENT
                            ? doc("model")
                            : "Empty falls back to the profile above, then to Settings."
                        }
                        defaultLabel={
                          agentId === NO_AGENT
                            ? "Default from Settings"
                            : "Default from the profile"
                        }
                        agentId={agentId === NO_AGENT ? undefined : agentId}
                      />
                      <InputField
                        form={form}
                        name="systemPrompt"
                        label="System prompt"
                        description={doc("systemPrompt")}
                        placeholder="(adds nothing)"
                      />
                    </>
                  }
                />
              )}
            </form.Subscribe>
            <SwitchField
              form={form}
              name="replaceSystemPrompt"
              label="Replace the prompts below"
              description={doc("replaceSystemPrompt")}
              className="rounded-md border p-3"
            />

            <form.Field
              name="triggers"
              validators={{
                // The rows say which one and why; this is what holds the Save button.
                onChange: ({ value }) => value.map(triggerProblem).find(Boolean),
              }}
            >
              {(field) => (
                <TriggerEditor
                  triggers={field.state.value}
                  onChange={field.handleChange}
                  onRemoveSaved={(id) => setRemoved((current) => [...current, id])}
                />
              )}
            </form.Field>

            <Section
              title="Flow"
              description={
                <>
                  Each step is shown what came before it. Write <code>{"{{previous}}"}</code> or{" "}
                  <code>{"{{steps.<name>}}"}</code> in a prompt to place that output yourself. A
                  decision runs like any other step — tools included — and then picks which of its
                  cases runs next.
                </>
              }
              contentSlot={
                <form.Field name="steps">
                  {(field) => (
                    <StepList
                      steps={field.state.value as DraftStep[]}
                      onChange={field.handleChange}
                    />
                  )}
                </form.Field>
              }
            />
          </form>
          {/* Below the form rather than in it: it is history, and nothing in it is saved. A new
            task has made nothing yet. */}
          {task ? <TaskProduced taskId={task.id} /> : null}
        </div>
      }
    />
  );
}
