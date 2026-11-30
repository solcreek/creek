// Project settings: cron schedules and the queue.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "@solcreek/ui/components/button";
import { Input } from "@solcreek/ui/components/input";
import { Card, CardPanel } from "@solcreek/ui/components/card";
import { PageSection } from "@/components/page";
import { queryKeys } from "@/lib/query-keys";

export function TriggersSection({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const { data: project } = useQuery({
    queryKey: queryKeys.project.detail(projectId),
    queryFn: () => api<{ triggers: string | null }>(`/projects/${projectId}`),
  });

  let triggers: { cron: string[]; queue: boolean } = { cron: [], queue: false };
  try {
    if (project?.triggers && typeof project.triggers === "string") {
      triggers = JSON.parse(project.triggers);
    }
  } catch {}

  const [editing, setEditing] = useState(false);
  const [draftCron, setDraftCron] = useState<string[]>([]);
  const [draftQueue, setDraftQueue] = useState(false);
  const [newSchedule, setNewSchedule] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Which saved trigger changes wait for the next deployment.
  const [requiresRedeploy, setRequiresRedeploy] = useState<{ cron: boolean; queue: boolean }>({
    cron: false,
    queue: false,
  });

  const startEdit = () => {
    setDraftCron([...triggers.cron]);
    setDraftQueue(triggers.queue);
    setEditing(true);
    setError(null);
  };

  const updateMutation = useMutation({
    mutationFn: (patch: { cron: string[]; queue: boolean }) =>
      api<{
        ok: boolean;
        cron: string[];
        queue: boolean;
        cronRequiresRedeploy?: boolean;
        queueRequiresRedeploy: boolean;
      }>(`/projects/${projectId}/triggers`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.project.detail(projectId) });
      setEditing(false);
      setNewSchedule("");
      setError(null);
      setRequiresRedeploy({
        cron: Boolean(data.cronRequiresRedeploy),
        queue: data.queueRequiresRedeploy,
      });
    },
    onError: (err: Error) => {
      setError(err.message);
    },
  });

  return (
    <PageSection title="Triggers">
      {/* Persistent warning when a saved change waits for a redeploy */}
      {(requiresRedeploy.cron || requiresRedeploy.queue) && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
          <span className="text-warning-foreground">⚠</span>
          <div className="flex-1">
            <p className="font-medium text-warning-foreground">Redeploy required</p>
            {requiresRedeploy.cron && (
              <p className="mt-1 text-xs text-warning-foreground/80">
                Cron schedules run only on a deployment built with them: the current production
                deployment cannot receive them.
              </p>
            )}
            {requiresRedeploy.queue && (
              <p className="mt-1 text-xs text-warning-foreground/80">
                Queue binding changes only take effect after the next deployment.
              </p>
            )}
            <p className="mt-1 text-xs text-warning-foreground/80">
              Run <code className="rounded bg-warning/20 px-1">creek deploy</code> from your project
              directory.
            </p>
          </div>
          <button
            onClick={() => setRequiresRedeploy({ cron: false, queue: false })}
            className="text-xs text-warning-foreground/60 hover:text-warning-foreground"
          >
            ×
          </button>
        </div>
      )}

      <Card>
        <CardPanel className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium">Cron Schedules</p>
            {!editing && (
              <Button variant="ghost" size="sm" onClick={startEdit}>
                Edit
              </Button>
            )}
          </div>

          {editing ? (
            <div className="space-y-2">
              {draftCron.map((schedule, i) => (
                <div key={i} className="flex items-center gap-2">
                  <Input
                    value={schedule}
                    onChange={(e) => {
                      const next = [...draftCron];
                      next[i] = e.target.value;
                      setDraftCron(next);
                    }}
                    className="font-mono text-xs"
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setDraftCron(draftCron.filter((_, j) => j !== i))}
                  >
                    ×
                  </Button>
                </div>
              ))}
              <div className="flex items-center gap-2">
                <Input
                  value={newSchedule}
                  onChange={(e) => setNewSchedule(e.target.value)}
                  placeholder="0 */6 * * *"
                  className="font-mono text-xs"
                />
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (newSchedule.trim()) {
                      setDraftCron([...draftCron, newSchedule.trim()]);
                      setNewSchedule("");
                    }
                  }}
                >
                  Add
                </Button>
              </div>
            </div>
          ) : triggers.cron.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No cron schedules. Add{" "}
              <code className="rounded bg-code-bg px-1">[triggers].cron</code> to creek.toml or
              click Edit.
            </p>
          ) : (
            <div className="space-y-1">
              {triggers.cron.map((schedule, i) => (
                <div key={i} className="rounded bg-code-bg px-2 py-1 font-mono text-xs">
                  {schedule}
                </div>
              ))}
            </div>
          )}

          {/* Queue section — toggle when editing */}
          <div className="flex items-center justify-between border-t border-border pt-3">
            <p className="text-sm font-medium">Queue</p>
            {editing ? (
              <button
                onClick={() => setDraftQueue(!draftQueue)}
                className={`relative h-5 w-9 rounded-full transition-colors ${
                  draftQueue ? "bg-success" : "bg-muted-foreground/30"
                }`}
                type="button"
              >
                <span
                  className={`absolute top-0.5 size-4 rounded-full bg-white transition-transform ${
                    draftQueue ? "translate-x-4" : "translate-x-0.5"
                  }`}
                />
              </button>
            ) : (
              <span className="flex items-center gap-2 text-sm">
                <span
                  className={`size-2 rounded-full ${
                    triggers.queue ? "bg-success" : "bg-muted-foreground/30"
                  }`}
                />
                {triggers.queue ? "Enabled" : "Disabled"}
              </span>
            )}
          </div>

          {editing && (
            <>
              {error && (
                <div className="rounded bg-destructive/10 px-2 py-1 text-xs text-destructive-foreground">
                  {error}
                </div>
              )}

              {/* Show redeploy warning inline when queue value changes */}
              {draftQueue !== triggers.queue && (
                <div className="flex items-start gap-2 rounded border border-warning/40 bg-warning/10 px-2 py-1.5 text-xs text-warning-foreground/90">
                  <span>⚠</span>
                  <span>Queue toggle requires redeploy. Cron changes apply immediately.</span>
                </div>
              )}

              <div className="flex items-center gap-2 pt-2">
                <Button
                  size="sm"
                  onClick={() => updateMutation.mutate({ cron: draftCron, queue: draftQueue })}
                  disabled={updateMutation.isPending}
                >
                  {updateMutation.isPending ? "Saving..." : "Save"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setEditing(false);
                    setError(null);
                  }}
                >
                  Cancel
                </Button>
              </div>
              <p className="pt-1 text-xs text-muted-foreground">
                Cron changes apply immediately. Next{" "}
                <code className="rounded bg-code-bg px-1">creek deploy</code> will overwrite with
                values from creek.toml.
              </p>
            </>
          )}
        </CardPanel>
      </Card>
    </PageSection>
  );
}
