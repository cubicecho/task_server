import type { HookNote, RunMetrics } from "@cubicecho/agent-core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import {
  DeleteRunDocument,
  RunDetailDocument,
  type RunDetailQuery,
  RunFilterTasksDocument,
  RunsDocument,
  type RunsQuery,
  RunsStatusEnum,
} from "@/__generated__/graphql/graphql";
import { CardLayout } from "@/components/card-layout";
import { Collapsible } from "@/components/collapsible";
import { CollapsibleRow } from "@/components/collapsible-row";
import { Combobox } from "@/components/combobox";
import { ConfirmButton } from "@/components/confirm-button";
import { EmptyState } from "@/components/empty-state";
import { FilterBar } from "@/components/filter-bar";
import { List } from "@/components/list";
import { LoadState } from "@/components/load-state";
import { PageLayout } from "@/components/page-layout";
import { RunDialog } from "@/components/run-dialog";
import { RunOutputs } from "@/components/run-outputs";
import { RunStream } from "@/components/run-stream";
import { StatTile } from "@/components/stat-tile";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code";
import { CopyButton } from "@/components/ui/copy-button";
import { Play, RefreshCw, RotateCcwClock, Square, Trash2 } from "@/components/ui/icons";
import { LoadMoreButton } from "@/components/ui/load-more-button";
import { SearchInput } from "@/components/ui/search-input";
import { StatusBadge } from "@/components/ui/status-badge";
import { useToast } from "@/components/ui/toast";
import { formatDateTime, formatDuration } from "@/lib/format";
import { request } from "@/lib/gql";
import {
  ANY,
  buildWhere,
  type Filters,
  isFiltered,
  NO_FILTERS,
  pickWindow,
  WINDOWS,
} from "@/lib/run-filters";
import { RUN_STATUSES } from "@/lib/run-status";
import { useRefreshRuns, useRunTask, useStopTask } from "@/lib/use-task-run";
import { cn } from "@/lib/utils";
import { describeElicitation, type ElicitationNote } from "../../shared/elicitations.ts";
import type { ResourceRead } from "../../shared/resource-placeholder.ts";
import { dayOf } from "../../shared/run-date.ts";
import { isFailure, type ServerLogNote } from "../../shared/server-logs.ts";

type Run = RunsQuery["runs"][number];

/** How long typing in the search box has to pause before the runs are asked for again. */
const SEARCH_DEBOUNCE_MS = 300;
type RunStep = RunDetailQuery["runs"][number]["steps"][number];

/** Under this many seconds a run's time keeps its tenths: most runs take a few seconds. */
const SECONDS_WITH_TENTHS = 60;

/**
 * How long a run took: `3.4s` and `0.4s` under a minute, then cubeui's `5m`, `3h 12m`.
 *
 * cubeui's `formatDuration` floors to whole seconds, which writes a sub-second run as `0s`; the
 * tenths stay here until it can keep them (follow-up: cubeui `formatDuration` sub-second
 * precision).
 */
const duration = (from: string, to?: string | null) => {
  if (!to) {
    return "running…";
  }
  const seconds = (new Date(to).getTime() - new Date(from).getTime()) / 1000;
  return seconds < SECONDS_WITH_TENTHS ? `${seconds.toFixed(1)}s` : formatDuration(seconds);
};

/**
 * What started the run, in as few words as it takes.
 *
 * Nothing at all when there is no trigger: `triggerId` is cleared when a trigger is deleted, so
 * a null there is either a hand-started run or one whose reason has been thrown away, and the
 * page has no way to tell which. Saying "manual" would be a guess presented as a fact.
 */
function Provenance({ trigger }: { trigger: Run["trigger"] }) {
  if (!trigger) {
    return null;
  }
  const label = trigger.kind === "cron" ? trigger.cron : `/webhooks/${trigger.event}`;
  return <span className="shrink-0 font-mono text-foreground/60 text-xs">{label}</span>;
}

/** Tool names as chips, red where the call failed. */
function ToolChips({ calls }: { calls: unknown }) {
  const tools = (calls ?? []) as { name: string; ok: boolean }[];
  if (tools.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap gap-1">
      {tools.map((tool, index) => (
        <Badge
          // biome-ignore lint/suspicious/noArrayIndexKey: a finished run's tool list never changes, and the same tool may appear in it twice
          key={`${tool.name}-${index}`}
          variant={tool.ok ? "outline" : "destructive"}
          className="font-mono font-normal"
        >
          {tool.name}
        </Badge>
      ))}
    </div>
  );
}

/**
 * What the MCP servers' hooks did: the context each put in front of the prompt, and each one
 * that failed. Collapsed, because context is an input — and one that failed is red in the summary
 * so it is not missed for being folded away.
 */
function HookNotes({ notes }: { notes: unknown }) {
  const list = (notes ?? []) as HookNote[];
  if (list.length === 0) {
    return null;
  }
  const failed = list.filter((note) => note.error).length;
  return (
    <Collapsible
      title={`${list.length} hook note(s)${failed ? `, ${failed} failed` : ""}`}
      titleClassName={cn("text-xs", failed && "text-negative")}
      contentSlot={
        <List
          label="Hook notes"
          divided={false}
          contentSlot={list.map((note, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: notes are only ever appended, and one hook may leave two
            <div key={`${note.hookId}-${index}`} className="flex flex-col gap-0.5 text-xs">
              <span className="font-mono text-foreground/60">
                {note.source}/{note.hookId} · {note.event}
                {note.tokens ? ` · ${note.tokens} tokens` : ""}
              </span>
              {note.error ? (
                <Alert variant="destructive" description={note.error} />
              ) : (
                <CodeBlock content={note.text ?? ""} wrap maxHeight="md" />
              )}
            </div>
          ))}
        />
      }
    />
  );
}

/**
 * The MCP resources a step's prompt named, as they were read for it: when, how much, and whether
 * the cap cut it. Collapsed for `HookNotes`' reason; the text is not kept, so there is none here.
 * A failed read is also the step's error, so it is said there in full.
 */
function ResourceReads({ reads }: { reads: unknown }) {
  const list = (reads ?? []) as ResourceRead[];
  if (list.length === 0) {
    return null;
  }
  const failed = list.filter((read) => read.error).length;
  return (
    <Collapsible
      title={`${list.length} resource(s) read${failed ? `, ${failed} failed` : ""}`}
      titleClassName={cn("text-xs", failed && "text-negative")}
      contentSlot={
        <List
          label="Resources read"
          divided={false}
          contentSlot={list.map((read) => (
            <span
              key={`${read.server}:${read.uri}`}
              className={cn(
                "font-mono text-xs",
                read.error ? "text-negative" : "text-foreground/60",
              )}
            >
              {read.server}:{read.uri} · {formatDateTime(read.readAt)}
              {read.error
                ? " · failed"
                : ` · ${read.chars} chars${read.truncated ? " · cut to fit" : ""}`}
            </span>
          ))}
        />
      }
    />
  );
}

/**
 * What the step's MCP servers complained of during its tool calls: the warnings and worse the
 * live stream showed, kept because the stream is gone a minute after the run. Beside the hook
 * notes, and collapsed for their reason — with an error red in the summary so it is not missed.
 */
function ServerLogs({ logs }: { logs: unknown }) {
  const list = (logs ?? []) as ServerLogNote[];
  if (list.length === 0) {
    return null;
  }
  const errors = list.filter((entry) => isFailure(entry.level)).length;
  const total = list.reduce((sum, entry) => sum + (entry.dropped ?? 1), 0);
  return (
    <Collapsible
      title={`${total} server warning(s)${errors ? ", errors among them" : ""}`}
      titleClassName={cn("text-xs", errors ? "text-negative" : "text-warning")}
      contentSlot={
        <List
          label="Server logs"
          divided={false}
          contentSlot={list.map((entry, index) => (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: entries are only ever appended, and a server may say one thing twice
              key={index}
              className={cn(
                "font-mono text-xs whitespace-pre-wrap break-all",
                isFailure(entry.level) ? "text-negative" : "text-warning",
              )}
            >
              {entry.tool ? `${entry.tool} · ` : ""}
              {entry.level} · {entry.text}
            </span>
          ))}
        />
      }
    />
  );
}

/**
 * What the step's MCP servers stopped to ask for, each declined because nobody was there to
 * answer. Open rather than collapsed, unlike the notes beside it: this is the one of them that
 * asks the operator to do something — give the task the values the fields name.
 */
function Elicitations({ asked }: { asked: unknown }) {
  const list = (asked ?? []) as ElicitationNote[];
  if (list.length === 0) {
    return null;
  }
  return (
    <Alert
      variant="warning"
      title={`A server asked for input ${list.length === 1 ? "once" : `${list.length} times`}`}
      description={
        <ul className="flex flex-col gap-1">
          {list.map((note, index) => (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: notes are only ever appended, and a server may ask one thing twice
              key={index}
              className="text-xs"
            >
              <span className="font-mono">{note.tool}</span> · {describeElicitation(note)}
            </li>
          ))}
        </ul>
      }
    />
  );
}

/**
 * What the run actually did, step by step.
 *
 * Indented by `depth`, so an arm of a decision reads as being inside it — and the arm each
 * decision took is spelled out, which is the thing you open a branching run to find out.
 */
function RunSteps({ steps }: { steps: readonly RunStep[] }) {
  const toast = useToast();
  return (
    <ol className="flex flex-col gap-3">
      {steps.map((step) => (
        <li
          key={step.id}
          className="flex flex-col gap-1 border-l-2 pl-3"
          style={{ marginLeft: `${step.depth}rem` }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={step.status} statuses={RUN_STATUSES} />
            <span className="font-medium text-sm">{step.name}</span>
            {step.kind === "decision" ? (
              <span className="font-mono text-foreground/60 text-xs">
                → {step.branch || "(undecided)"}
              </span>
            ) : null}
            {step.totalTokens ? (
              <span className="text-foreground/60 text-xs">{step.totalTokens} tokens</span>
            ) : null}
            {/* What the agent did inside the step is the router's record, and this is its key. */}
            {step.remoteRunId ? (
              <span className="flex items-center gap-1 font-mono text-foreground/60 text-xs">
                ai-router run {step.remoteRunId}
                <CopyButton
                  value={step.remoteRunId}
                  label="Copy the ai-router run id"
                  size="icon-xs"
                  onError={() => toast("Could not copy. Select the id and copy it by hand.")}
                />
              </span>
            ) : null}
          </div>
          <ToolChips calls={step.toolCalls} />
          <ResourceReads reads={step.resources} />
          <HookNotes notes={step.hooks} />
          <ServerLogs logs={step.serverLogs} />
          <Elicitations asked={step.elicitations} />
          {step.error ? <Alert variant="destructive" description={step.error} /> : null}
          {!step.error && step.output ? <CodeBlock content={step.output} wrap /> : null}
        </li>
      ))}
    </ol>
  );
}

const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;

/**
 * Where a finished run's effort went, from the summary stored with it. Collapsed, and a handful
 * of figures rather than the whole object: the rest is there for whoever reads the row's JSON.
 * A figure the endpoint never reported is a dash, not a zero nobody measured.
 */
function Metrics({ metrics }: { metrics: unknown }) {
  if (!metrics) {
    return null;
  }
  const m = metrics as RunMetrics;
  const failed = Object.entries(m.toolErrors ?? {});
  const errors = failed.reduce((sum, [, count]) => sum + count, 0);
  return (
    <Collapsible
      title={`Metrics · ${m.turns} turn(s), ${m.toolCalls} tool call(s)`}
      titleClassName={cn("text-xs", errors && "text-negative")}
      contentSlot={
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-6">
            <StatTile label="Turns" value={m.turns} hint={`${m.requests} request(s)`} />
            <StatTile
              label="Tool calls"
              value={m.toolCalls}
              valueClassName={errors ? "text-negative" : undefined}
              hint={errors ? `${errors} failed` : `${m.loadCalls} load_tools`}
            />
            <StatTile
              label="Cache hits"
              value={m.cacheHitRatio === undefined ? "—" : percent(m.cacheHitRatio)}
              hint={`${m.cacheBreaks} break(s)`}
            />
            <StatTile
              label="Window peak"
              value={m.largestPromptShare === undefined ? "—" : percent(m.largestPromptShare)}
              hint={m.largestPrompt ? `${m.largestPrompt} tokens` : undefined}
            />
            <StatTile
              label="First token"
              value={m.firstTokenMs === undefined ? "—" : seconds(m.firstTokenMs)}
              hint={m.slowestTurnMs ? `slowest turn ${seconds(m.slowestTurnMs)}` : undefined}
            />
            {/* What the tools' servers logged at warning or worse, summed from every event, so
                it counts what a step's cap did not keep. A run stored before the counts existed
                has neither field, and reads as zero. */}
            <StatTile
              label="Server warnings"
              value={(m.serverWarnings ?? 0) + (m.serverErrors ?? 0)}
              valueClassName={
                m.serverErrors ? "text-negative" : m.serverWarnings ? "text-warning" : undefined
              }
              hint={m.serverErrors ? `${m.serverErrors} error(s)` : undefined}
            />
          </div>
          {failed.length ? (
            <div className="flex flex-wrap gap-1">
              {failed.map(([name, count]) => (
                <Badge key={name} variant="destructive" className="font-mono font-normal">
                  {name} ×{count}
                </Badge>
              ))}
            </div>
          ) : null}
        </div>
      }
    />
  );
}

/**
 * The webhook body the run was given, which is half of why it did what it did.
 *
 * Collapsed by default — most of the page is output, and a payload is an input someone goes
 * looking for rather than reads in passing.
 */
function Payload({ payload }: { payload: unknown }) {
  if (payload === null || payload === undefined) {
    return null;
  }
  return (
    <Collapsible
      title="Event payload"
      contentSlot={<CodeBlock content={JSON.stringify(payload, null, 2)} maxHeight="lg" />}
    />
  );
}

/**
 * Everything the collapsed card left out, fetched only once the card is opened.
 *
 * These fields are not in the list query on purpose: the steps, tool calls and webhook payload
 * of a hundred runs crossed the wire every five seconds so that one of them could be read.
 *
 * `withResult` is false while the run is still going — `RunStream` is showing it live — and for
 * a `skipped` or `queued` row, neither of which has produced anything: one never will, the other
 * has not yet. The payload is worth showing in all three cases, which is why it is not behind
 * the same flag — it is the body the run will be given when its turn comes.
 */
function RunDetail({
  run,
  withResult,
  onReplay,
}: {
  run: Run;
  withResult: boolean;
  onReplay: (payload: unknown) => void;
}) {
  const detail = useQuery({
    // Keyed on the status as well as the id, so a run that finishes while it is open refetches
    // instead of showing the steps as they stood when it was still running.
    queryKey: ["run", run.id, run.status],
    queryFn: () => request(RunDetailDocument, { id: run.id }),
  });
  const found = detail.data?.runs[0];

  if (!found) {
    return <LoadState query={detail} what="this run" count={0} rows={1} />;
  }

  const payload = found.payload;
  const result = found.steps.length ? (
    <>
      <RunSteps steps={found.steps} />
      {/* The run failed before or between steps — nothing above says why. */}
      {run.error ? <Alert variant="destructive" description={run.error} /> : null}
    </>
  ) : (
    <>
      <ToolChips calls={found.toolCalls} />
      {run.error ? (
        <Alert variant="destructive" description={run.error} />
      ) : (
        <CodeBlock content={run.output || NO_OUTPUT} wrap />
      )}
    </>
  );

  return (
    <>
      <Payload payload={payload} />
      {payload === null || payload === undefined ? null : (
        <div>
          {/* The body is the half of a failed delivery that could not be got at: the sender is
              not going to send it again, and it has been sitting on the row all along. */}
          <Button
            variant="outline"
            size="sm"
            onClick={() => onReplay(payload)}
            iconSlot={<Play />}
            content="Run again with this body"
          />
        </div>
      )}
      <HookNotes notes={found.hooks} />
      {withResult ? <Metrics metrics={found.metrics} /> : null}
      {withResult ? <RunOutputs detail={found} /> : null}
      {withResult ? result : null}
    </>
  );
}

const PAGE = 50;

/** What stands in for a run that ended with nothing to show. */
const NO_OUTPUT = "(no output)";

/**
 * The bar above the list: what to look for, and how far to look.
 *
 * Every control goes through one `onChange`, because each of them also has to put the list back
 * on its first page — a `limit` grown by Load more is about the rows that were on screen, and
 * means nothing once the question changes. The search box tells `onSearch` its text once typing
 * pauses: without the wait every keystroke is a query, and the query it is a keystroke of scans
 * the output column of every run ever kept.
 */
function RunFilterBar({
  filters,
  onChange,
  onSearch,
  onClear,
  tasks,
}: {
  filters: Filters;
  onChange: (patch: Partial<Filters>) => void;
  onSearch: (search: string) => void;
  onClear: () => void;
  tasks: { id: string; name: string }[];
}) {
  return (
    <FilterBar
      isFiltered={isFiltered(filters)}
      onClear={onClear}
      contentSlot={
        <>
          <SearchInput
            value={filters.search}
            onChangeText={(search) => onChange({ search })}
            onSettledText={onSearch}
            debounce={SEARCH_DEBOUNCE_MS}
            label="Search runs"
            placeholder="Search output, errors and task names…"
            wrapperClassName="min-w-56 flex-1"
          />

          {/* Shown only when a link asked for one run: no control above sets it, so this is where
              it says so, and how it is taken off. */}
          {filters.runId ? (
            <Badge
              variant="outline"
              onRemove={() => onChange({ runId: null })}
              removeLabel="Show every run"
            >
              One run
            </Badge>
          ) : null}

          {/* A rule under the first row of each of these: "any" is how the filter is turned off,
              not one of the things it filters to, and without it the two read as peers. */}
          <Combobox
            aria-label="Status"
            className="w-36"
            value={filters.status}
            onValueChange={(status) => onChange({ status })}
            options={[
              { value: ANY, label: "Any status" },
              { separator: true },
              ...Object.values(RunsStatusEnum).map((status) => ({ value: status, label: status })),
            ]}
          />

          <Combobox
            aria-label="Task"
            className="w-44"
            value={filters.taskId}
            onValueChange={(taskId) => onChange({ taskId })}
            options={[
              { value: ANY, label: "Any task" },
              { separator: true },
              ...tasks.map((task) => ({ value: task.id, label: task.name })),
            ]}
          />

          <Combobox
            aria-label="Time window"
            className="w-40"
            value={filters.window}
            onValueChange={(value) => onChange(pickWindow(value))}
            options={[
              // Same rule, and `WINDOWS` already leads with "Any time", so it is sliced rather
              // than written out twice.
              { value: WINDOWS[0].value, label: WINDOWS[0].label },
              { separator: true },
              ...WINDOWS.slice(1).map((option) => ({ value: option.value, label: option.label })),
            ]}
          />
        </>
      }
    />
  );
}

export function RunsRoute() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // A link to one run — from a task's Produced list — arrives as `?run=`, opened and alone.
  const { run: linked } = useSearch({ from: "/runs" });
  const [open, setOpen] = useState<string | null>(linked ?? null);
  const [filters, setFilters] = useState<Filters>({ ...NO_FILTERS, runId: linked ?? null });
  // The run whose body is being replayed, and the body as it stood when the dialog opened.
  const [replay, setReplay] = useState<{ run: Run; payload: unknown } | null>(null);
  const [limit, setLimit] = useState(PAGE);

  // The typed-in term, a beat behind what is on screen: the search box settles it.
  const [search, setSearch] = useState("");

  const where = useMemo(() => buildWhere(filters, search), [filters, search]);
  const filtered = where !== undefined;

  // Names for the task dropdown. Rarely changes, and this page is not where tasks are edited.
  const tasks = useQuery({
    queryKey: ["run-filter-tasks"],
    queryFn: () => request(RunFilterTasksDocument),
    staleTime: 60_000,
  });

  const runs = useQuery({
    queryKey: ["runs", where, limit],
    queryFn: () => request(RunsDocument, { where, limit }),
    // A run started elsewhere — by cron, or by an agent over MCP — should show up without a
    // reload, and the newest page unfiltered is cheap enough to poll for it. Neither half of
    // that holds once you are digging: a poll behind a search re-scans every run that was ever
    // kept, and rows arriving at the top of a list you have paged through move what you are
    // reading. Refresh is the way back to live.
    refetchInterval: filtered || limit > PAGE ? false : 5000,
  });

  const rows = runs.data?.runs ?? [];
  // A short page is the end of the list. A full one may or may not be, and offering to look is
  // cheaper than counting the table to find out.
  const more = rows.length >= limit;

  // A second link followed while the page is already showing one.
  useEffect(() => {
    if (linked) {
      setFilters({ ...NO_FILTERS, runId: linked });
      setSearch(NO_FILTERS.search);
      setOpen(linked);
      setLimit(PAGE);
    }
  }, [linked]);

  const update = (patch: Partial<Filters>) => {
    setFilters((current) => ({ ...current, ...patch }));
    setLimit(PAGE);
    // Once the one run is let go of, the address stops naming it, so a reload does not bring
    // the filter back.
    if (linked && patch.runId === null) {
      navigate({ to: "/runs", search: {}, replace: true });
    }
  };

  /** Puts every filter back, the settled search with them: the box only settles what is typed. */
  const clearFilters = () => {
    update(NO_FILTERS);
    setSearch(NO_FILTERS.search);
  };

  const refresh = useRefreshRuns();
  const remove = useMutation({
    mutationFn: (id: string) => request(DeleteRunDocument, { id }),
    // Not this list alone: the tasks page and the status page each show a task's last run.
    onSuccess: refresh,
  });

  const start = useRunTask();
  const stop = useStopTask();

  return (
    <PageLayout
      title="Runs"
      description="Every execution, newest first."
      actionSlot={
        <Button
          variant="outline"
          onClick={() => queryClient.invalidateQueries({ queryKey: ["runs"] })}
          iconSlot={<RefreshCw />}
          content="Refresh"
        />
      }
      headerContentSlot={
        <RunFilterBar
          filters={filters}
          onChange={update}
          onSearch={setSearch}
          onClear={clearFilters}
          tasks={tasks.data?.tasks ?? []}
        />
      }
      contentSlot={
        <>
          <LoadState
            query={runs}
            what="the run history"
            count={rows.length}
            emptySlot={
              <EmptyState
                iconSlot={<RotateCcwClock />}
                title={filtered ? "No matches" : "Nothing has run yet"}
                description={
                  filtered
                    ? "No runs match these filters."
                    : "A run appears here the moment a task starts — by schedule, by webhook, or by hand."
                }
              />
            }
          />

          {rows.length > 0 ? (
            <CardLayout
              level={2}
              title={filtered ? "Matching runs" : "All runs"}
              contentSlot={
                <List
                  label="Runs"
                  contentSlot={rows.map((run) => {
                    const running = run.status === "running";
                    // A trigger that fired at a busy task: a real delivery, and nothing behind it to
                    // open.
                    const skipped = run.status === "skipped";
                    // A firing waiting for a slot. Nothing has happened yet, and deleting the row is how
                    // you call it off.
                    const queued = run.status === "queued";
                    return (
                      <CollapsibleRow
                        key={run.id}
                        open={open === run.id}
                        onOpenChange={(next) => setOpen(next ? run.id : null)}
                        badgesSlot={<StatusBadge status={run.status} statuses={RUN_STATUSES} />}
                        title={run.task.name}
                        meta={
                          <>
                            <span className="shrink-0 font-normal text-foreground/60 text-xs">
                              {formatDateTime(run.startedAt)}
                              {skipped || queued
                                ? ""
                                : ` · ${duration(run.startedAt, run.finishedAt)}`}
                              {run.runDate && run.runDate !== dayOf(new Date(run.startedAt))
                                ? ` · for ${run.runDate}`
                                : ""}
                              {run.totalTokens ? ` · ${run.totalTokens} tokens` : ""}
                              {/* Only worth saying when the row stands for more than the one firing. */}
                              {run.attempts > 1 ? ` · ${run.attempts}×` : ""}
                              {run.artifactsAggregate.count
                                ? ` · ${run.artifactsAggregate.count} output${run.artifactsAggregate.count > 1 ? "s" : ""}`
                                : ""}
                            </span>
                            <Provenance trigger={run.trigger} />
                          </>
                        }
                        description={run.error || run.output || NO_OUTPUT}
                        actionSlot={
                          <>
                            {running ? (
                              <Button
                                aria-label="Stop this run"
                                variant="outline"
                                size="icon"
                                // Only this row's button: `isPending` alone disabled every other running
                                // run's Stop while one of them was being stopped.
                                disabled={stop.isPending && stop.variables === run.taskId}
                                onClick={() => stop.mutate(run.taskId)}
                                iconSlot={<Square />}
                              />
                            ) : null}
                            <ConfirmButton
                              aria-label="Delete"
                              variant="destructive-outline"
                              size="icon"
                              hint={running ? "Stop the run before deleting" : undefined}
                              disabled={running}
                              title="Delete this run?"
                              description={
                                queued
                                  ? "The firing is called off — it never starts, and nothing is retried in its place."
                                  : "Its output, its steps and the webhook body it was given go with it."
                              }
                              onConfirm={() => remove.mutate(run.id)}
                              iconSlot={<Trash2 />}
                            />
                          </>
                        }
                        contentSlot={
                          <>
                            {/* A run in flight has no stored output yet — this is the run itself, live. */}
                            {running ? <RunStream runId={run.id} /> : null}
                            {skipped ? (
                              <p className="text-foreground/60 text-sm">
                                {run.attempts > 1
                                  ? `The trigger fired ${run.attempts} times while this task was already running, so nothing was started.`
                                  : "The trigger fired while this task was already running, so nothing was started."}{" "}
                                {/* Not "the run above": the list is newest first, so the run it collided
                                  with — which started before it — is below. Naming neither is safer. */}
                                It collided with the run that was already under way.
                              </p>
                            ) : null}
                            {queued ? (
                              <p className="text-foreground/60 text-sm">
                                {run.attempts > 1
                                  ? `The trigger fired ${run.attempts} times while the server was at its limit, and this row stands for all of them.`
                                  : "The trigger fired while the server was at its limit."}{" "}
                                It starts on its own when a slot comes back, in this same row — or
                                delete it to call it off. {run.error}
                              </p>
                            ) : null}
                            <RunDetail
                              run={run}
                              withResult={!running && !skipped && !queued}
                              onReplay={(payload) => setReplay({ run, payload })}
                            />
                          </>
                        }
                      />
                    );
                  })}
                />
              }
            />
          ) : null}

          <LoadMoreButton
            hasMore={more}
            onLoadMore={() => setLimit(limit + PAGE)}
            loading={runs.isFetching}
            label={`Load ${PAGE} more`}
          />

          {replay ? (
            <RunDialog
              taskId={replay.run.taskId}
              taskName={replay.run.task.name}
              body={replay.payload}
              runDate={replay.run.runDate ?? undefined}
              onClose={() => setReplay(null)}
              onRun={(payload, runDate) =>
                start.mutate({ taskId: replay.run.taskId, payload, runDate })
              }
            />
          ) : null}
        </>
      }
    />
  );
}
