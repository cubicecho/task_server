import { CardLayout } from "@/components/card-layout";
import { Collapsible } from "@/components/collapsible";
import { Combobox } from "@/components/combobox";
import { FieldRow } from "@/components/field-row";
import { FormField } from "@/components/form-field";
import { ModelSelect } from "@/components/model-select";
import { McpPromptButton, withPrompt } from "@/components/prompt-picker";
import { McpResourceButton } from "@/components/resource-picker";
import { Section } from "@/components/section";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ChevronDown, ChevronUp, GitBranch, Plus, Trash2, X } from "@/components/ui/icons";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { describeFor } from "@/lib/docs";
import {
  CONTEXTS,
  DEFAULT_BRANCH,
  type DraftBranch,
  type DraftStep,
  emptyStep,
  MAX_DEPTH,
  type StepContext,
  sameCase,
} from "@/lib/flow";
import { cn } from "@/lib/utils";

const doc = describeFor("Step");

const CONTEXT_LABELS: Record<StepContext, string> = {
  all: "Everything so far",
  previous: "Only the step before",
  none: "Nothing — just this prompt",
};

/**
 * A sequence of steps, and the sequences nested inside its decisions.
 *
 * The whole flow is one tree held by the page; every control here hands a new tree upward
 * rather than mutating in place.
 */
export function StepList({
  steps,
  onChange,
  depth = 0,
}: {
  steps: DraftStep[];
  onChange: (steps: DraftStep[]) => void;
  depth?: number;
}) {
  const replace = (index: number, step: DraftStep) =>
    onChange(steps.map((current, at) => (at === index ? step : current)));

  const move = (index: number, by: number) => {
    const to = index + by;
    if (to < 0 || to >= steps.length) {
      return;
    }
    const next = [...steps];
    [next[index], next[to]] = [next[to], next[index]];
    onChange(next);
  };

  return (
    <div className="flex flex-col gap-3">
      {steps.map((step, index) => (
        <StepCard
          key={step.key}
          step={step}
          depth={depth}
          first={index === 0}
          last={index === steps.length - 1}
          onChange={(next) => replace(index, next)}
          onRemove={() => onChange(steps.filter((_, at) => at !== index))}
          onMove={(by) => move(index, by)}
        />
      ))}

      <div className="flex gap-2">
        <Button
          variant="info-outline"
          size="sm"
          onClick={() => onChange([...steps, emptyStep("agent")])}
          iconSlot={<Plus />}
          content="Add step"
        />
        <Button
          variant="info-outline"
          size="sm"
          // A decision's arms sit one level deeper, and the server refuses past MAX_DEPTH.
          disabled={depth >= MAX_DEPTH}
          hint={depth >= MAX_DEPTH ? `Steps cannot nest more than ${MAX_DEPTH} deep.` : undefined}
          onClick={() => onChange([...steps, emptyStep("decision")])}
          iconSlot={<GitBranch />}
          content="Add decision"
        />
      </div>
    </div>
  );
}

function StepCard({
  step,
  depth,
  first,
  last,
  onChange,
  onRemove,
  onMove,
}: {
  step: DraftStep;
  depth: number;
  first: boolean;
  last: boolean;
  onChange: (step: DraftStep) => void;
  onRemove: () => void;
  onMove: (by: number) => void;
}) {
  const patch = (values: Partial<DraftStep>) => onChange({ ...step, ...values });
  const decision = step.kind === "decision";

  // Every declared case gets an arm, and `default` is always on offer — the runner falls back
  // to it when the model answers with something that is not a case at all. One arm per *distinct*
  // case, compared the way the server compares them: two inputs spelling the same case are one
  // branch there, so two editors for it here let whichever was written second discard the
  // other's steps.
  const arms: DraftBranch[] = [...step.cases, DEFAULT_BRANCH]
    .filter((label, at, all) => all.findIndex((other) => sameCase(other, label)) === at)
    .map((label) => ({
      case: label,
      steps: step.branches.find((branch) => sameCase(branch.case, label))?.steps ?? [],
    }));

  /** Whether an earlier case already spells this one — the state the server refuses. */
  const duplicate = (index: number) => {
    const label = step.cases[index];
    return (
      Boolean(label.trim()) && step.cases.some((other, at) => at < index && sameCase(other, label))
    );
  };

  const setArm = (label: string, steps: DraftStep[]) =>
    patch({
      branches: [
        ...step.branches.filter((branch) => !sameCase(branch.case, label)),
        { case: label, steps },
      ],
    });

  const setCase = (index: number, label: string) => {
    const was = step.cases[index];
    const cases = step.cases.map((current, at) => (at === index ? label : current));
    // The arm belongs to the case, not to its spelling: renaming carries its steps along —
    // unless another case is still spelled the old way, in which case the arm is still theirs.
    const stillClaimed = cases.some((other, at) => at !== index && sameCase(other, was));
    patch({
      cases,
      branches: stillClaimed
        ? step.branches
        : step.branches.map((branch) =>
            sameCase(branch.case, was) ? { ...branch, case: label } : branch,
          ),
    });
  };

  const dropCase = (index: number) => {
    const label = step.cases[index];
    const cases = step.cases.filter((_, at) => at !== index);
    patch({
      cases,
      // Only orphan the arm when nothing left claims it: removing one of two inputs spelling the
      // same case used to take the steps under it with them.
      branches: cases.some((other) => sameCase(other, label))
        ? step.branches
        : step.branches.filter((branch) => !sameCase(branch.case, label)),
    });
  };

  return (
    <CardLayout
      title={step.name || (decision ? "Unnamed decision" : "Unnamed step")}
      iconSlot={decision ? <GitBranch /> : undefined}
      actionSlot={
        <div className="flex items-center gap-2">
          <Badge variant="outline">{decision ? "decision" : "step"}</Badge>
          <Switch
            checked={step.enabled}
            onCheckedChange={(enabled) => patch({ enabled })}
            aria-label="Enabled"
            title={step.enabled ? "Runs" : "Skipped"}
          />
          <Button
            aria-label="Move up"
            variant="outline"
            size="icon"
            disabled={first}
            onClick={() => onMove(-1)}
            iconSlot={<ChevronUp />}
          />
          <Button
            aria-label="Move down"
            variant="outline"
            size="icon"
            disabled={last}
            onClick={() => onMove(1)}
            iconSlot={<ChevronDown />}
          />
          <Button
            aria-label={decision ? "Remove this decision" : "Remove this step"}
            variant="destructive-outline"
            size="icon"
            onClick={onRemove}
            iconSlot={<Trash2 />}
          />
        </div>
      }
      contentClassName="flex flex-col gap-3"
      contentSlot={
        <>
          <FormField
            label="Name"
            controlSlot={
              <Input
                value={step.name}
                onChange={(event) => patch({ name: event.target.value })}
                placeholder={decision ? "Name this decision" : "Name this step"}
              />
            }
          />
          <FormField
            label={decision ? "What is being decided" : "Prompt"}
            controlSlot={
              <Textarea
                value={step.prompt}
                onChange={(event) => patch({ prompt: event.target.value })}
                rows={3}
                placeholder={
                  decision
                    ? "Do any of these report an application error?"
                    : "Write what came back to ~/notes/errors.md — {{previous}}"
                }
              />
            }
          />

          {/* `empty:hidden` because each picker draws nothing where no MCP server offers what
            it picks, and an empty row would still take the column's gap on every step of every
            flow. */}
          <div className="flex gap-2 self-end empty:hidden">
            <McpResourceButton
              onInsert={(placeholder) => patch({ prompt: withPrompt(step.prompt, placeholder) })}
            />
            <McpPromptButton
              onInsert={(text) => patch({ prompt: withPrompt(step.prompt, text) })}
            />
          </div>

          {decision ? (
            <Section
              title="Cases"
              actionSlot={
                <Button
                  variant="info-outline"
                  size="sm"
                  onClick={() => patch({ cases: [...step.cases, ""] })}
                  iconSlot={<Plus />}
                  content="Add case"
                />
              }
              contentSlot={
                <>
                  <div className="flex flex-wrap gap-2">
                    {step.cases.map((label, index) => (
                      // Cases are reordered by nothing and renamed in place, so the index is stable.
                      // biome-ignore lint/suspicious/noArrayIndexKey: no id, and the list is positional
                      <div key={index} className="flex items-center gap-1">
                        <Input
                          className={cn(
                            "h-8 w-40 font-mono",
                            duplicate(index) && "border-negative",
                          )}
                          value={label}
                          onChange={(event) => setCase(index, event.target.value)}
                          placeholder="error"
                          aria-label={`Case ${index + 1}`}
                          aria-invalid={duplicate(index)}
                        />
                        <Button
                          aria-label="Remove this case"
                          variant="destructive-outline"
                          size="icon"
                          onClick={() => dropCase(index)}
                          iconSlot={<X />}
                        />
                      </div>
                    ))}
                  </div>
                  {/* Said here rather than at save time: the server refuses the whole flow over it,
                    and by then it is a message about a step you have scrolled away from. */}
                  {step.cases.some((_, index) => duplicate(index)) ? (
                    <p className="text-negative text-xs">
                      Two cases spelling the same thing are one case. Rename or remove one.
                    </p>
                  ) : null}
                </>
              }
            />
          ) : null}

          <Collapsible
            title="Model, system prompt, context"
            contentSlot={
              <div className="flex flex-col gap-3">
                <FieldRow
                  perRow={3}
                  contentSlot={
                    <>
                      <FormField
                        label="Model"
                        // The function form: `ModelSelect` puts the id on whichever of its two controls
                        // is on screen.
                        controlSlot={(wired) => (
                          <ModelSelect
                            {...wired}
                            value={step.model}
                            onValueChange={(model) => patch({ model })}
                            defaultLabel="Same as the task"
                          />
                        )}
                      />
                      <FormField
                        label="System prompt"
                        description={doc("systemPrompt")}
                        controlSlot={
                          <Input
                            value={step.systemPrompt}
                            onChange={(event) => patch({ systemPrompt: event.target.value })}
                            placeholder="(adds nothing)"
                          />
                        }
                      />
                      <FormField
                        label="Sees"
                        // Still the function form: the control spreads what it is handed onto the
                        // trigger, and the trigger is the only element a Radix select renders.
                        controlSlot={(wired) => (
                          <Combobox
                            {...wired}
                            value={step.context}
                            onValueChange={(context) => patch({ context: context as StepContext })}
                            options={CONTEXTS.map((context) => ({
                              value: context,
                              label: CONTEXT_LABELS[context],
                            }))}
                          />
                        )}
                      />
                    </>
                  }
                />
                <FormField
                  label="Replace the prompts below"
                  description={doc("replaceSystemPrompt")}
                  orientation="horizontal"
                  className="rounded-md border p-3"
                  controlSlot={
                    <Switch
                      checked={step.replaceSystemPrompt}
                      onCheckedChange={(replaceSystemPrompt) => patch({ replaceSystemPrompt })}
                    />
                  }
                />
              </div>
            }
          />

          {decision
            ? arms.map((arm, index) => (
                // Keyed by position: two cases can briefly share a name while one is being typed.
                // biome-ignore lint/suspicious/noArrayIndexKey: the arms follow `cases` positionally
                <div key={index} className="border-l-2 pl-3">
                  <p className="mb-2 font-mono text-xs text-foreground/60">
                    {arm.case === DEFAULT_BRANCH
                      ? "default — anything else"
                      : arm.case || "(unnamed)"}
                  </p>
                  <StepList
                    steps={arm.steps}
                    depth={depth + 1}
                    onChange={(steps) => setArm(arm.case, steps)}
                  />
                </div>
              ))
            : null}
        </>
      }
    />
  );
}
