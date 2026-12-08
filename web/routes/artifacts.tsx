import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { ArtifactsDocument, RunFilterTasksDocument } from "@/__generated__/graphql/graphql";
import { CardLayout } from "@/components/card-layout";
import { Combobox } from "@/components/combobox";
import { EmptyState } from "@/components/empty-state";
import { FilterBar } from "@/components/filter-bar";
import { LoadState } from "@/components/load-state";
import { PageLayout } from "@/components/page-layout";
import { ArtifactList } from "@/components/run-outputs";
import { Button } from "@/components/ui/button";
import { FileText, RefreshCw, RotateCcwClock } from "@/components/ui/icons";
import { LoadMoreButton } from "@/components/ui/load-more-button";
import {
  type ArtifactFilters,
  artifactWhere,
  isArtifactFiltered,
  NO_ARTIFACT_FILTERS,
} from "@/lib/artifact-filters";
import { formatDate, formatDateTime, joinStats } from "@/lib/format";
import { request } from "@/lib/gql";
import { ANY, pickWindow, WINDOWS } from "@/lib/run-filters";

const PAGE = 50;

/**
 * Everything the tasks have made, across every run: the documents their tools linked, one row
 * each, newest first — the task page's Produced list without the task, so "where did that report
 * end up" has an answer when you do not remember which task wrote it.
 *
 * `?task=<id>` arrives with that task picked, which is how Produced's "See all" lands here. No
 * poll: a document is linked when a run ends, not while you watch, and Refresh is right there.
 */
export function ArtifactsRoute() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { task: linked } = useSearch({ from: "/artifacts" });
  const [filters, setFilters] = useState<ArtifactFilters>({
    ...NO_ARTIFACT_FILTERS,
    taskId: linked ?? ANY,
  });
  const [limit, setLimit] = useState(PAGE);

  // A second link followed while the page is already showing one.
  useEffect(() => {
    if (linked) {
      setFilters({ ...NO_ARTIFACT_FILTERS, taskId: linked });
      setLimit(PAGE);
    }
  }, [linked]);

  const where = useMemo(() => artifactWhere(filters), [filters]);
  const filtered = where !== undefined;

  // The same names the runs page offers, under the same key, so the two share one fetch.
  const tasks = useQuery({
    queryKey: ["run-filter-tasks"],
    queryFn: () => request(RunFilterTasksDocument),
    staleTime: 60_000,
  });

  const artifacts = useQuery({
    queryKey: ["artifacts", where, limit],
    // One row more than is drawn, so "Load more" is offered only when there is more.
    queryFn: () => request(ArtifactsDocument, { where, limit: limit + 1 }),
    // Growing the page keeps the rows already drawn rather than blanking the list.
    placeholderData: (previous) => previous,
  });
  const rows = artifacts.data?.runArtifacts ?? [];

  const update = (patch: Partial<ArtifactFilters>) => {
    setFilters((current) => ({ ...current, ...patch }));
    setLimit(PAGE);
    // Once the linked task is let go of, the address stops naming it, so a reload does not
    // bring the filter back.
    if (linked && patch.taskId !== undefined && patch.taskId !== linked) {
      navigate({ to: "/artifacts", search: {}, replace: true });
    }
  };

  return (
    <PageLayout
      title="Artifacts"
      description="What the tasks' tools have made, one row per document, newest first."
      actionSlot={
        <Button
          variant="outline"
          onClick={() => queryClient.invalidateQueries({ queryKey: ["artifacts"] })}
          iconSlot={<RefreshCw />}
          content="Refresh"
        />
      }
      headerContentSlot={
        <FilterBar
          isFiltered={isArtifactFiltered(filters)}
          onClear={() => update(NO_ARTIFACT_FILTERS)}
          contentSlot={
            <>
              {/* A rule under the first row: "any" turns the filter off, it is not one of the
                  things it filters to. */}
              <Combobox
                aria-label="Task"
                className="w-44"
                value={filters.taskId}
                onValueChange={(taskId) => update({ taskId })}
                options={[
                  { value: ANY, label: "Any task" },
                  { separator: true },
                  ...(tasks.data?.tasks ?? []).map((task) => ({
                    value: task.id,
                    label: task.name,
                  })),
                ]}
              />
              <Combobox
                aria-label="Time window"
                className="w-40"
                value={filters.window}
                onValueChange={(value) => update(pickWindow(value))}
                options={[
                  { value: WINDOWS[0].value, label: WINDOWS[0].label },
                  { separator: true },
                  ...WINDOWS.slice(1).map((option) => ({
                    value: option.value,
                    label: option.label,
                  })),
                ]}
              />
            </>
          }
        />
      }
      contentSlot={
        <>
          <LoadState
            query={artifacts}
            what="the artifacts"
            count={rows.length}
            emptySlot={
              <EmptyState
                iconSlot={<FileText />}
                title={filtered ? "No matches" : "Nothing made yet"}
                description={
                  filtered
                    ? "No documents match these filters."
                    : "A document appears here when a run's tool answers with a link to it."
                }
              />
            }
          />

          {rows.length > 0 ? (
            <CardLayout
              level={2}
              title={filtered ? "Matching artifacts" : "All artifacts"}
              description="A document moved or deleted on its server keeps its old link here, and the list reaches back only as far as runs are kept."
              contentSlot={
                <div className="flex flex-col gap-2">
                  <ArtifactList
                    label="Artifacts"
                    artifacts={rows.slice(0, limit)}
                    meta={(artifact) =>
                      joinStats(
                        artifact.run.task.name,
                        artifact.serverSlug,
                        `linked ${formatDateTime(artifact.updatedAt)}`,
                        artifact.lastModified && `modified ${formatDate(artifact.lastModified)}`,
                      )
                    }
                    leadingActionSlot={(artifact, label) => (
                      <Button
                        aria-label={`The run that last linked ${label}`}
                        variant="outline"
                        size="icon"
                        hint="Open the run that last linked it"
                        linkSlot={<Link to="/runs" search={{ run: artifact.runId }} />}
                        iconSlot={<RotateCcwClock />}
                      />
                    )}
                  />
                  <LoadMoreButton
                    hasMore={rows.length > limit}
                    onLoadMore={() => setLimit(limit + PAGE)}
                    loading={artifacts.isFetching}
                    label={`Load ${PAGE} more`}
                  />
                </div>
              }
            />
          ) : null}
        </>
      }
    />
  );
}
