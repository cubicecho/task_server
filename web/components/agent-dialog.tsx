import { useStore } from "@tanstack/react-form";
import { useMutation } from "@tanstack/react-query";
import { useRef } from "react";
import {
  type AgentFieldsFragment,
  type AgentsQuery,
  AgentsReasoningReplayEnum,
  AgentsServerInstructionsEnum,
  AgentsToolDiscoveryEnum,
  AgentsToolExecutionEnum,
  CreateAgentDocument,
  SetAgentApiKeyDocument,
  UpdateAgentDocument,
} from "@/__generated__/graphql/graphql";
import {
  ComboboxField,
  InputField,
  NumberField,
  SwitchField,
  TextareaField,
  useAppForm,
} from "@/components/app-form";
import { DialogLayout } from "@/components/dialog-layout";
import { FieldRow } from "@/components/field-row";
import { ModelSelectField } from "@/components/model-select-field";
import { PasswordField } from "@/components/password-field";
import { Button } from "@/components/ui/button";
import { RadioGroupField } from "@/components/ui/radio-group-field";
import { useToast } from "@/components/ui/toast";
import { useAgentModels } from "@/lib/agent-models";
import { describeFor } from "@/lib/docs";
import { request } from "@/lib/gql";
import { stringList } from "@/lib/json";
import { required } from "@/lib/validators";

type Server = AgentsQuery["mcpServers"][number];

/** The notes under this form's fields are the columns' own descriptions. */
const doc = describeFor("Agent");

/**
 * The form's own shape: the row without its id, its timestamps or the tasks on it.
 *
 * `mcpServerIds` is a list here rather than the nullable JSON the column holds — an absent
 * list and an empty one both mean "every server", and the form only has to say one of them.
 *
 * The five numbers are `number | null` where the column stores `-1`. The column needs a sentinel
 * because zero is a real answer for retries, for patience and for tokens; a form does not, and an
 * empty box is what "leave it to settings" looks like. {@link toValues} is where the two meet.
 */
interface Draft {
  name: string;
  description: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  replaceSystemPrompt: boolean;
  reasoningReplay: AgentsReasoningReplayEnum;
  maxTokens: number | null;
  temperature: number | null;
  maxToolIterations: number | null;
  toolDiscovery: AgentsToolDiscoveryEnum;
  toolSelectModel: string;
  toolExecution: AgentsToolExecutionEnum;
  serverInstructions: AgentsServerInstructionsEnum;
  compactionModel: string;
  requestTimeoutSeconds: number | null;
  maxRetries: number | null;
  mcpServerIds: string[];
}

/** `-1` is the column's word for inherit; an empty box is the form's. */
const inherited = (value: number | null) => value ?? -1;
const shown = (value: number) => (value < 0 ? null : value);

const toDraft = (agent?: AgentFieldsFragment): Draft => ({
  name: agent?.name ?? "",
  description: agent?.description ?? "",
  baseUrl: agent?.baseUrl ?? "",
  // Write-only, and never sent back: blank means "keep whatever is stored".
  apiKey: "",
  model: agent?.model ?? "",
  systemPrompt: agent?.systemPrompt ?? "",
  replaceSystemPrompt: agent?.replaceSystemPrompt ?? false,
  reasoningReplay: agent?.reasoningReplay ?? AgentsReasoningReplayEnum.Inherit,
  maxTokens: shown(agent?.maxTokens ?? -1),
  temperature: shown(agent?.temperature ?? -1),
  maxToolIterations: shown(agent?.maxToolIterations ?? -1),
  toolDiscovery: agent?.toolDiscovery ?? AgentsToolDiscoveryEnum.Inherit,
  toolSelectModel: agent?.toolSelectModel ?? "",
  toolExecution: agent?.toolExecution ?? AgentsToolExecutionEnum.Inherit,
  serverInstructions: agent?.serverInstructions ?? AgentsServerInstructionsEnum.Inherit,
  compactionModel: agent?.compactionModel ?? "",
  requestTimeoutSeconds: shown(agent?.requestTimeoutSeconds ?? -1),
  maxRetries: shown(agent?.maxRetries ?? -1),
  // The JSON scalar carries no shape, so this is where it is said what the column holds.
  mcpServerIds: stringList(agent?.mcpServerIds),
});

/** The draft as the row wants it — sentinels back in, and the key left behind. */
function toValues(draft: Draft) {
  const { apiKey: _apiKey, ...rest } = draft;
  return {
    ...rest,
    name: draft.name.trim(),
    description: draft.description.trim(),
    baseUrl: draft.baseUrl.trim(),
    maxTokens: inherited(draft.maxTokens),
    temperature: inherited(draft.temperature),
    maxToolIterations: inherited(draft.maxToolIterations),
    requestTimeoutSeconds: inherited(draft.requestTimeoutSeconds),
    maxRetries: inherited(draft.maxRetries),
    // An empty list is stored as null, which is the column's own word for "every server":
    // a profile nobody has narrowed and one narrowed to nothing would otherwise differ.
    mcpServerIds: draft.mcpServerIds.length ? draft.mcpServerIds : null,
  };
}

export function AgentDialog({
  agent,
  servers,
  onClose,
  onSaved,
}: {
  agent?: AgentFieldsFragment;
  servers: Server[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  // Kept across attempts: a save is two requests, and when the key's fails the profile has
  // still been created. Without this a second press of Save created it again.
  const saved = useRef(agent?.id);

  const save = useMutation({
    mutationFn: async (draft: Draft) => {
      const values = toValues(draft);
      if (saved.current) {
        await request(UpdateAgentDocument, { id: saved.current, set: values });
      } else {
        saved.current = (await request(CreateAgentDocument, { values })).createAgent.id;
      }
      const id = saved.current;

      // The key travels on its own mutation because it is write-only, exactly as the server's
      // own key does — it is excluded from the Agent type and can never be read back.
      if (draft.apiKey) {
        await request(SetAgentApiKeyDocument, { agentId: id, apiKey: draft.apiKey });
      }
    },
    onSuccess: () => {
      toast(agent ? "Profile saved" : "Profile created", "positive");
      onSaved();
      onClose();
    },
  });

  const form = useAppForm({
    defaultValues: toDraft(agent),
    onSubmit: ({ value }) => save.mutateAsync(value),
  });
  // Asked of the saved profile's endpoint, as the model list is: a new one is not known until it
  // has been saved once. An agent loads, picks and compacts its tools on the router, so the
  // settings for a loop the step does not run are left out of the form for one.
  const agentModels = useAgentModels(agent?.id, Boolean(agent));
  const isAgent = useStore(form.store, (state) => agentModels.has(state.values.model));

  return (
    <DialogLayout
      open
      onOpenChange={(open) => !open && onClose()}
      hasUnsavedChanges={() => !form.state.isDefaultValue}
      size="lg"
      title={agent ? "Edit profile" : "New agent profile"}
      description="Everything left blank comes from Settings, so a profile only has to say what it changes."
      contentSlot={
        <form
          id="agent-profile"
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            form.handleSubmit();
          }}
        >
          <FieldRow
            contentSlot={
              <>
                <InputField
                  form={form}
                  name="name"
                  label="Name"
                  description={doc("name")}
                  required
                  placeholder="Local Qwen"
                  validators={required("A profile needs a name.")}
                />
                <InputField
                  form={form}
                  name="description"
                  label="Description"
                  placeholder="Cheap and offline"
                />
              </>
            }
          />

          <InputField
            form={form}
            name="baseUrl"
            label="Base URL"
            description={doc("baseUrl")}
            placeholder="(from settings)"
          />

          <PasswordField
            form={form}
            name="apiKey"
            label="API key"
            description="Only needed for an endpoint of this profile's own. One that names an endpoint never borrows the server's key."
            placeholder={agent ? "unchanged — leave blank to keep the stored key" : "sk-…"}
          />

          <ModelSelectField
            form={form}
            name="model"
            label="Model"
            description={
              isAgent
                ? "An ai-router agent: it runs its own loop, with its own tools and compaction, so the settings for those are left out below."
                : "Opening the list asks this profile's endpoint for its models, so save a new base URL first."
            }
            defaultLabel="Default from Settings"
            agentId={agent?.id}
          />

          <TextareaField
            form={form}
            name="systemPrompt"
            label="System prompt"
            description={doc("systemPrompt")}
            rows={3}
            placeholder="(adds nothing)"
          />
          <SwitchField
            form={form}
            name="replaceSystemPrompt"
            label="Replace the prompts below"
            description={doc("replaceSystemPrompt")}
            className="rounded-md border p-3"
          />

          <RadioGroupField
            form={form}
            name="reasoningReplay"
            label="Send thinking back to the model"
            description={doc("reasoningReplay")}
            options={[
              { value: AgentsReasoningReplayEnum.Inherit, label: "From settings" },
              {
                value: AgentsReasoningReplayEnum.All,
                label: "All turns",
                description: "Every reply keeps its reasoning.",
              },
              {
                value: AgentsReasoningReplayEnum.ToolLoop,
                label: "Only during tool calls",
                description: "The final answer goes back without it.",
              },
              {
                value: AgentsReasoningReplayEnum.None,
                label: "Never",
                description: "No reply carries its reasoning back.",
              },
            ]}
          />

          <FieldRow
            perRow={3}
            contentSlot={
              <>
                <NumberField
                  form={form}
                  name="maxTokens"
                  label="Max tokens"
                  placeholder="From settings"
                />
                <NumberField
                  form={form}
                  name="temperature"
                  label="Temperature"
                  step="0.1"
                  placeholder="From settings"
                />
                <NumberField
                  form={form}
                  name="maxToolIterations"
                  label="Max tool steps"
                  placeholder="From settings"
                />
                <NumberField
                  form={form}
                  name="requestTimeoutSeconds"
                  label="Silence before giving up (s)"
                  placeholder="From settings"
                />
                <NumberField
                  form={form}
                  name="maxRetries"
                  label="Retries"
                  placeholder="From settings"
                />
              </>
            }
          />

          {isAgent ? null : (
            <>
              <RadioGroupField
                form={form}
                name="toolDiscovery"
                label="Tool discovery"
                description={doc("toolDiscovery")}
                options={[
                  { value: AgentsToolDiscoveryEnum.Inherit, label: "From settings" },
                  {
                    value: AgentsToolDiscoveryEnum.Eager,
                    label: "Eager",
                    description: "Send every definition every time.",
                  },
                  {
                    value: AgentsToolDiscoveryEnum.Ondemand,
                    label: "On demand",
                    description: "Load definitions as the run asks for them.",
                  },
                ]}
              />

              <ModelSelectField
                form={form}
                name="toolSelectModel"
                label="Tool-picking model"
                description={doc("toolSelectModel")}
                defaultLabel="From settings"
                agentId={agent?.id}
              />
            </>
          )}

          <RadioGroupField
            form={form}
            name="toolExecution"
            label="Tool calls in one reply"
            description={doc("toolExecution")}
            options={[
              { value: AgentsToolExecutionEnum.Inherit, label: "From settings" },
              {
                value: AgentsToolExecutionEnum.Auto,
                label: "Reads together",
                description: "Trusted read-only tools at once, everything else in order.",
              },
              {
                value: AgentsToolExecutionEnum.Sequential,
                label: "One at a time",
                description: "Each call waits for the one before it.",
              },
              {
                value: AgentsToolExecutionEnum.Parallel,
                label: "All at once",
                description: "For tools that only read.",
              },
            ]}
          />

          <RadioGroupField
            form={form}
            name="serverInstructions"
            label="Servers' instructions"
            description={doc("serverInstructions")}
            options={[
              { value: AgentsServerInstructionsEnum.Inherit, label: "From settings" },
              {
                value: AgentsServerInstructionsEnum.On,
                label: "Given to the model",
                description: "Each server's own guidance goes in the system prompt.",
              },
              {
                value: AgentsServerInstructionsEnum.Off,
                label: "Left out",
                description: "Saves the prompt tokens on a small window.",
              },
            ]}
          />

          {isAgent ? null : (
            <ModelSelectField
              form={form}
              name="compactionModel"
              label="Compaction model"
              description={doc("compactionModel")}
              defaultLabel="From settings"
              agentId={agent?.id}
            />
          )}

          {servers.length === 0 ? null : (
            <form.Subscribe selector={(state) => state.values.mcpServerIds.length}>
              {(picked) => (
                <ComboboxField
                  multiple
                  form={form}
                  name="mcpServerIds"
                  label="MCP servers"
                  description={
                    picked === 0
                      ? isAgent
                        ? "None picked — the agent reaches none of these. Its own servers are on the router; a server picked here is handed to it as one of this server's tools."
                        : "None picked — a task on this profile reaches every enabled server."
                      : `${picked} of ${servers.length} — a task on this profile reaches no others.`
                  }
                  placeholder={isAgent ? "None" : "Every enabled server"}
                  searchLabel="Search servers"
                  popoverLabel="MCP servers"
                  // Enabled first, then the rest under a heading. A server that is off is still
                  // worth scoping a profile to — it comes back when it is enabled — so the row
                  // stays selectable and the heading says why it is quiet, once, instead of the
                  // same sentence repeating down the list or "(disabled)" sitting in the middle
                  // of every one of their names.
                  options={[...servers]
                    .sort((a, b) => Number(b.enabled) - Number(a.enabled))
                    .map((server) => ({
                      value: server.id,
                      label: server.label || server.slug,
                      keywords: [server.slug],
                      // The slug, where a label is hiding it: it is what the server's tools are
                      // named after — `slug__tool-name` — so it is the half of the row that says
                      // what a task on this profile will actually see.
                      meta: server.label ? server.slug : undefined,
                      group: server.enabled ? undefined : "Off — no tools until enabled",
                    }))}
                />
              )}
            </form.Subscribe>
          )}
        </form>
      }
      // A function, so Cancel closes through the dialog's own door: `hasUnsavedChanges` guards
      // Escape, the overlay and the X, and a Cancel wired straight to `onClose` was the fourth
      // way out — the one people actually click — going around the ask.
      footerActionsSlot={(close) => (
        <>
          <Button variant="outline" onClick={close} content="Cancel" />
          <form.AppForm>
            {/* Nothing typed is nothing to save — and on a new one it is also the empty row the
                server would refuse. */}
            <form.SubmitButton form="agent-profile" requireChanges />
          </form.AppForm>
        </>
      )}
    />
  );
}
