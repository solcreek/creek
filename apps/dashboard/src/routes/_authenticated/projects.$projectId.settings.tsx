import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "@solcreek/ui/components/button";
import { Badge } from "@solcreek/ui/components/badge";
import { Input } from "@solcreek/ui/components/input";
import { Card, CardPanel } from "@solcreek/ui/components/card";
import { ExternalLink } from "lucide-react";
import { BindingsPanel } from "./-components/BindingsPanel";
import { ProtectionPanel } from "./-components/ProtectionPanel";
import { useFeatures } from "@/lib/api-context";
import { useCurrentTeam } from "@/lib/auth";

function GithubIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className}>
      <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z" />
    </svg>
  );
}

export const Route = createFileRoute("/_authenticated/projects/$projectId/settings")({
  component: ProjectSettingsTab,
});

function ProjectSettingsTab() {
  const { projectId } = Route.useParams();
  const features = useFeatures();
  const { team } = useCurrentTeam();

  return (
    <div className="space-y-10">
      <div className="max-w-lg space-y-8">
        <GeneralSettings projectId={projectId} />
        <GitHubConnectionSection projectId={projectId} />
        <TriggersSection projectId={projectId} />
        {/* Cloudflare Access goes through the team's Cloudflare connection: hosted Creek only.
            Keyed by team and project, so switching either starts from clean state. */}
        {features.teams && team && (
          <ProtectionPanel key={`${team.id}:${projectId}`} team={team} projectId={projectId} />
        )}
      </div>
      <div className="max-w-3xl">
        <BindingsPanel projectId={projectId} />
      </div>
      <div className="max-w-lg">
        <DangerZone projectId={projectId} />
      </div>
    </div>
  );
}

interface GitHubConnection {
  id: string;
  installationId: number;
  repoOwner: string;
  repoName: string;
  productionBranch: string;
  autoDeployEnabled: number; // SQLite boolean
  previewEnabled: number;
  createdAt: number;
}

function GitHubConnectionSection({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ["project", projectId, "github-connection"],
    queryFn: () =>
      api<{ connection: GitHubConnection | null }>(`/github/connections/by-project/${projectId}`),
  });

  const disconnect = useMutation({
    mutationFn: (connectionId: string) =>
      api(`/github/connections/${connectionId}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["project", projectId, "github-connection"] });
      queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    },
  });

  return (
    <section>
      <h2 className="mb-4 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
        GitHub Connection
      </h2>
      <Card>
        <CardPanel>
          {isLoading ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : data?.connection ? (
            <ConnectionDetails
              connection={data.connection}
              onDisconnect={() => disconnect.mutate(data.connection!.id)}
              disconnectPending={disconnect.isPending}
              disconnectError={(disconnect.error as Error | null)?.message}
            />
          ) : (
            <ConnectPicker projectId={projectId} />
          )}
        </CardPanel>
      </Card>
    </section>
  );
}

interface InstallationRow {
  id: number;
  accountLogin: string;
}

interface InstallationRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  default_branch: string;
}

function ConnectPicker({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [selectedInstallId, setSelectedInstallId] = useState<number | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);

  const { data: installations } = useQuery({
    queryKey: ["github-installations"],
    queryFn: () => api<InstallationRow[]>("/github/installations"),
    enabled: expanded,
  });

  // Auto-select the only installation so users with one don't need an extra click
  if (expanded && installations && installations.length === 1 && selectedInstallId === null) {
    setSelectedInstallId(installations[0].id);
  }

  const { data: repoRows } = useQuery({
    queryKey: ["github-installation-repos", selectedInstallId],
    queryFn: () => api<InstallationRepo[]>(`/github/installations/${selectedInstallId}/repos`),
    enabled: selectedInstallId !== null,
  });

  const connect = useMutation({
    mutationFn: (repo: InstallationRepo) =>
      api("/github/connect", {
        method: "POST",
        body: JSON.stringify({
          projectId,
          installationId: selectedInstallId,
          repoOwner: repo.full_name.split("/")[0],
          repoName: repo.name,
          productionBranch: repo.default_branch,
        }),
      }),
    onSuccess: () => {
      setConnectError(null);
      queryClient.invalidateQueries({ queryKey: ["project", projectId, "github-connection"] });
      queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    },
    onError: (err: Error) => {
      setConnectError(err.message);
    },
  });

  if (!expanded) {
    return (
      <div className="space-y-3">
        <EmptyConnection />
        <Button size="sm" variant="outline" onClick={() => setExpanded(true)}>
          Connect a GitHub repository
        </Button>
      </div>
    );
  }

  if (!installations) {
    return <p className="text-sm text-muted-foreground">Loading installations…</p>;
  }

  if (installations.length === 0) {
    return (
      <div className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          No GitHub App installations claimed by this team yet.
        </p>
        <a
          href="https://github.com/apps/creek-deploy/installations/new"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-xs hover:bg-accent"
        >
          <GithubIcon className="size-4" />
          Install Creek Deploy on GitHub
          <ExternalLink className="size-3" />
        </a>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {installations.length > 1 && (
        <div className="space-y-1">
          <label className="text-xs text-muted-foreground">Installation</label>
          <select
            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            value={selectedInstallId ?? ""}
            onChange={(e) => setSelectedInstallId(Number(e.target.value))}
          >
            <option value="">Select…</option>
            {installations.map((inst) => (
              <option key={inst.id} value={inst.id}>
                {inst.accountLogin}
              </option>
            ))}
          </select>
        </div>
      )}

      {selectedInstallId !== null && (
        <div className="space-y-1">
          <label className="text-xs text-muted-foreground">Repository</label>
          {repoRows ? (
            <div className="max-h-64 overflow-auto rounded-md border">
              {repoRows.length === 0 ? (
                <p className="p-3 text-xs text-muted-foreground">
                  This installation has no repositories selected.
                </p>
              ) : (
                repoRows.map((repo) => (
                  <button
                    key={repo.id}
                    type="button"
                    disabled={connect.isPending}
                    onClick={() => connect.mutate(repo)}
                    className="flex w-full items-center justify-between border-b border-border px-3 py-2 text-left text-sm last:border-b-0 hover:bg-accent disabled:opacity-50"
                  >
                    <span className="font-mono text-xs">{repo.full_name}</span>
                    <span className="text-xs text-muted-foreground">{repo.default_branch}</span>
                  </button>
                ))
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">Loading repositories…</p>
          )}
        </div>
      )}

      {connectError && <p className="text-xs text-destructive">{connectError}</p>}

      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          setExpanded(false);
          setSelectedInstallId(null);
          setConnectError(null);
        }}
      >
        Cancel
      </Button>
    </div>
  );
}

function ConnectionDetails({
  connection,
  onDisconnect,
  disconnectPending,
  disconnectError,
}: {
  connection: GitHubConnection;
  onDisconnect: () => void;
  disconnectPending: boolean;
  disconnectError?: string;
}) {
  const repoFull = `${connection.repoOwner}/${connection.repoName}`;
  const repoUrl = `https://github.com/${repoFull}`;
  const [confirming, setConfirming] = useState(false);

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <GithubIcon className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <a
            href={repoUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-mono text-sm font-medium hover:underline"
          >
            {repoFull}
            <ExternalLink className="size-3" />
          </a>
          <p className="mt-1 text-xs text-muted-foreground">
            Production branch: <span className="font-mono">{connection.productionBranch}</span>
          </p>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <Pill enabled={!!connection.autoDeployEnabled} label="Auto-deploy on push" />
        <Pill enabled={!!connection.previewEnabled} label="Preview on pull requests" />
      </div>

      {/* Two-step disconnect — click once to reveal confirm, click again to
          actually run the DELETE. Cheap guard against fat-fingered clicks. */}
      <div className="border-t border-border pt-3">
        {confirming ? (
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground">
              Disconnect <span className="font-mono">{repoFull}</span>? Pushes to this repo will
              stop triggering deploys. This does not uninstall the Creek Deploy GitHub App.
            </p>
            <div className="flex gap-2">
              <Button
                variant="destructive"
                size="sm"
                onClick={onDisconnect}
                disabled={disconnectPending}
              >
                {disconnectPending ? "Disconnecting…" : "Yes, disconnect"}
              </Button>
              <Button variant="outline" size="sm" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
            Disconnect repository
          </Button>
        )}
        {disconnectError && <p className="mt-2 text-xs text-destructive">{disconnectError}</p>}
      </div>
    </div>
  );
}

function Pill({ enabled, label }: { enabled: boolean; label: string }) {
  return (
    <Badge
      variant={enabled ? "success" : "outline"}
      className={enabled ? undefined : "text-muted-foreground"}
    >
      <span className={`size-1.5 rounded-full ${enabled ? "bg-success" : "bg-muted-foreground"}`} />
      {label}
    </Badge>
  );
}

function EmptyConnection() {
  return (
    <div className="text-sm text-muted-foreground">
      <p>This project isn't connected to a GitHub repository.</p>
      <p className="mt-1 text-xs">
        Connect one to enable auto-deploy on push and preview deployments on pull requests.
      </p>
    </div>
  );
}

function TriggersSection({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const { data: project } = useQuery({
    queryKey: ["project", projectId],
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
      queryClient.invalidateQueries({ queryKey: ["project", projectId] });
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
    <section>
      <h2 className="mb-4 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
        Triggers
      </h2>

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
    </section>
  );
}

function GeneralSettings({ projectId }: { projectId: string }) {
  const { data: project } = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ slug: string; productionBranch: string }>(`/projects/${projectId}`),
  });

  const [branch, setBranch] = useState(project?.productionBranch ?? "main");

  return (
    <section>
      <h2 className="mb-4 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
        General
      </h2>
      <Card>
        <CardPanel className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">Project Name</label>
            <Input value={project?.slug ?? projectId} disabled className="opacity-60" />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">Production Branch</label>
            <Input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" />
          </div>
        </CardPanel>
      </Card>
    </section>
  );
}

function DangerZone({ projectId }: { projectId: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [confirmSlug, setConfirmSlug] = useState("");

  const deleteProject = useMutation({
    mutationFn: () => api(`/projects/${projectId}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["projects"] });
      navigate({ to: "/projects" });
    },
  });

  return (
    <section>
      <h2 className="mb-4 text-sm font-semibold uppercase tracking-wider text-destructive">
        Danger Zone
      </h2>
      <Card className="border-destructive/30">
        <CardPanel className="space-y-4">
          <div>
            <p className="text-sm font-medium">Delete Project</p>
            <p className="mt-1 text-xs text-muted-foreground">
              This will permanently delete the project, all deployments, environment variables, and
              custom domains. This action cannot be undone.
            </p>
          </div>
          <div className="space-y-2">
            <Input
              value={confirmSlug}
              onChange={(e) => setConfirmSlug(e.target.value)}
              placeholder={projectId}
            />
          </div>
          <Button
            variant="destructive"
            size="sm"
            disabled={confirmSlug !== projectId || deleteProject.isPending}
            onClick={() => deleteProject.mutate()}
          >
            {deleteProject.isPending ? "Deleting..." : "Delete Project"}
          </Button>
        </CardPanel>
      </Card>
    </section>
  );
}
