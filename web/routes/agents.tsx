import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  type AgentFieldsFragment,
  AgentsDocument,
  DeleteAgentDocument,
} from "@/__generated__/graphql/graphql";
import { AgentDialog } from "@/components/agent-dialog";
import { CardLayout } from "@/components/card-layout";
import { ConfirmButton } from "@/components/confirm-button";
import { EmptyState } from "@/components/empty-state";
import { List } from "@/components/list";
import { LoadState } from "@/components/load-state";
import { PageLayout } from "@/components/page-layout";
import { SettingsTabList, SettingsTabsRoot } from "@/components/settings-tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Bot, Pencil, Plus, Trash2 } from "@/components/ui/icons";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemTitle,
} from "@/components/ui/item";
import { overrides } from "@/lib/agent-overrides";
import { request } from "@/lib/gql";
import { stringList } from "@/lib/json";

export function AgentsRoute() {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<AgentFieldsFragment | null>(null);
  const [creating, setCreating] = useState(false);

  const agents = useQuery({ queryKey: ["agents"], queryFn: () => request(AgentsDocument) });
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["agents"] });
    // A deleted profile unsets `agentId` on every task that named it, and both task views show
    // which profile a task runs on.
    queryClient.invalidateQueries({ queryKey: ["tasks"] });
    // A profile's model list is its endpoint's, and a save may have just moved the endpoint.
    queryClient.invalidateQueries({ queryKey: ["models"] });
  };

  const remove = useMutation({
    mutationFn: (id: string) => request(DeleteAgentDocument, { id }),
    onSuccess: refresh,
  });

  const servers = agents.data?.mcpServers ?? [];
  const rows = agents.data?.agents ?? [];

  return (
    <SettingsTabsRoot
      current="agents"
      contentSlot={
        <PageLayout
          title="Settings"
          width="prose"
          description="Agent profiles: a named set of overrides for Settings, that a task can be pointed at."
          headerContentSlot={<SettingsTabList />}
          actionSlot={
            <Button
              variant="positive"
              onClick={() => setCreating(true)}
              iconSlot={<Plus />}
              content="New profile"
            />
          }
          contentSlot={
            <>
              <LoadState
                query={agents}
                what="your agent profiles"
                count={rows.length}
                emptySlot={
                  <EmptyState
                    iconSlot={<Bot />}
                    title="No profiles"
                    description="Every task runs on Settings, which is all a server with one model needs."
                  />
                }
              />

              {rows.length > 0 ? (
                <CardLayout
                  level={2}
                  title="All profiles"
                  contentSlot={
                    <List
                      label="Agent profiles"
                      contentSlot={rows.map((agent) => {
                        const scoped = stringList(agent.mcpServerIds);
                        const said = overrides(agent);
                        return (
                          <Item key={agent.id} size="sm">
                            <ItemContent>
                              <ItemTitle>
                                <span className="truncate">{agent.name}</span>
                                <Badge variant="outline">
                                  {agent.tasks.length === 1
                                    ? "1 task"
                                    : `${agent.tasks.length} tasks`}
                                </Badge>
                                <Badge variant="outline">
                                  {scoped.length
                                    ? `${scoped.length} of ${servers.length} servers`
                                    : "all servers"}
                                </Badge>
                              </ItemTitle>
                              {agent.description ? (
                                <ItemDescription className="truncate">
                                  {agent.description}
                                </ItemDescription>
                              ) : null}
                            </ItemContent>
                            <ItemActions className="gap-1">
                              <Button
                                aria-label="Edit"
                                variant="outline"
                                size="icon"
                                onClick={() => setEditing(agent)}
                                iconSlot={<Pencil />}
                              />
                              <ConfirmButton
                                aria-label="Delete"
                                variant="destructive-outline"
                                size="icon"
                                title={`Delete ${agent.name}?`}
                                description={
                                  agent.tasks.length
                                    ? `The ${agent.tasks.length === 1 ? "task" : `${agent.tasks.length} tasks`} on it fall back to Settings — a different endpoint, key and model.`
                                    : "Nothing runs on it, so nothing changes but the list."
                                }
                                onConfirm={() => remove.mutate(agent.id)}
                                iconSlot={<Trash2 />}
                              />
                            </ItemActions>

                            <ItemFooter className="flex-wrap justify-start gap-1">
                              {said.length === 0 ? (
                                <span className="text-foreground/60 text-xs">
                                  Overrides nothing — a task on it runs exactly as one on Settings.
                                </span>
                              ) : (
                                said.map((one) => (
                                  <Badge
                                    key={one}
                                    variant="outline"
                                    className="font-mono font-normal"
                                  >
                                    {one}
                                  </Badge>
                                ))
                              )}
                            </ItemFooter>
                          </Item>
                        );
                      })}
                    />
                  }
                />
              ) : null}

              {creating ? (
                <AgentDialog
                  servers={servers}
                  onClose={() => setCreating(false)}
                  onSaved={refresh}
                />
              ) : null}
              {editing && !creating ? (
                <AgentDialog
                  agent={editing}
                  servers={servers}
                  onClose={() => setEditing(null)}
                  onSaved={refresh}
                />
              ) : null}
            </>
          }
        />
      }
    />
  );
}
