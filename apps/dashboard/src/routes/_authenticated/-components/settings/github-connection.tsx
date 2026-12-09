// Project settings: the GitHub repository a project deploys from.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "@solcreek/ui/components/button";
import { Badge } from "@solcreek/ui/components/badge";
import { Card, CardPanel } from "@solcreek/ui/components/card";
import { ExternalLink } from "lucide-react";
import { PageSection } from "@/components/page";
import { LoadingState } from "@/components/states";
import { queryKeys } from "@/lib/query-keys";
import { NativeSelect } from "@/components/native-select";

function GithubIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className}>
      <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z" />
    </svg>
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

export function GitHubConnectionSection({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: queryKeys.project.githubConnection(projectId),
    queryFn: () =>
      api<{ connection: GitHubConnection | null }>(`/github/connections/by-project/${projectId}`),
  });

  const disconnect = useMutation({
    mutationFn: (connectionId: string) =>
      api(`/github/connections/${connectionId}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.project.githubConnection(projectId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.project.detail(projectId) });
    },
  });

  return (
    <PageSection title="GitHub Connection">
      <Card>
        <CardPanel>
          {isLoading ? (
            <LoadingState />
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
    </PageSection>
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
    queryKey: queryKeys.github.installations(),
    queryFn: () => api<InstallationRow[]>("/github/installations"),
    enabled: expanded,
  });

  // Auto-select the only installation so users with one don't need an extra click
  if (expanded && installations && installations.length === 1 && selectedInstallId === null) {
    setSelectedInstallId(installations[0].id);
  }

  const { data: repoRows } = useQuery({
    queryKey: queryKeys.github.installationRepos(selectedInstallId),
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
      queryClient.invalidateQueries({ queryKey: queryKeys.project.githubConnection(projectId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.project.detail(projectId) });
    },
    onError: (err: Error) => {
      setConnectError(err.message);
    },
  });

  const startGitHubInstall = useMutation({
    mutationFn: () =>
      api<{ state: string; installUrl: string }>("/github/installations/state", {
        method: "POST",
        body: JSON.stringify({ returnTo: window.location.pathname }),
      }),
    onSuccess: ({ installUrl }) => {
      window.location.assign(installUrl);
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
        <Button
          size="sm"
          variant="outline"
          disabled={startGitHubInstall.isPending}
          onClick={() => startGitHubInstall.mutate()}
        >
          <GithubIcon className="mr-1.5 size-4" />
          {startGitHubInstall.isPending ? "Redirecting…" : "Install Creek Deploy on GitHub"}
        </Button>
        {startGitHubInstall.isError && (
          <p className="text-xs text-destructive">
            {(startGitHubInstall.error as Error)?.message || "Failed to start GitHub setup"}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {installations.length > 1 && (
        <div className="space-y-1">
          <label htmlFor="github-installation" className="text-xs text-muted-foreground">
            Installation
          </label>
          <NativeSelect
            id="github-installation"
            className="w-full"
            value={selectedInstallId ?? ""}
            onChange={(e) => setSelectedInstallId(Number(e.target.value))}
          >
            <option value="">Select…</option>
            {installations.map((inst) => (
              <option key={inst.id} value={inst.id}>
                {inst.accountLogin}
              </option>
            ))}
          </NativeSelect>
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
