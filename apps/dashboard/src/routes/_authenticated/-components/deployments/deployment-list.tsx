// The project page on hosted Creek: its deployments, newest first.
import { useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Menu, MenuPopup, MenuItem, MenuTrigger } from "@solcreek/ui/components/menu";
import { Button } from "@solcreek/ui/components/button";
import { Badge } from "@solcreek/ui/components/badge";
import {
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@solcreek/ui/components/empty";
import {
  MoreHorizontal,
  ArrowUpCircle,
  Rocket,
  Loader2,
  ExternalLink,
  ScrollText,
} from "lucide-react";
import { BuildLogPanel } from "../BuildLogPanel";
import { EmptyFrame, LoadingRows } from "@/components/states";
import { queryKeys } from "@/lib/query-keys";
import { deploymentStatusText, formatDateTime, formatTimeAgo, formatTrigger } from "@/lib/format";
import { statusDot } from "@/lib/status";
import { PageSection } from "@/components/page";
import { useNow } from "@/lib/use-now";
import { Route } from "../../projects.$projectId.index";

interface Deployment {
  id: string;
  version: number;
  status: string;
  branch: string | null;
  commitSha: string | null;
  commitMessage: string | null;
  triggerType: string;
  failedStep: string | null;
  errorMessage: string | null;
  createdAt: number;
  productionDeploymentId?: string;
  url: string | null;
}

/** When, how, and (when it says something) what state: "5m ago · CLI · ready". */
function DeploymentMeta({
  deployment: d,
  isProduction,
}: {
  deployment: Deployment;
  isProduction: boolean;
}) {
  const now = useNow();
  const status = deploymentStatusText({
    status: d.status,
    triggerType: d.triggerType,
    isProduction,
  });
  return (
    <p className="mt-0.5 text-xs text-muted-foreground">
      <time dateTime={new Date(d.createdAt).toISOString()} title={formatDateTime(d.createdAt)}>
        {/* Advances on its own: the list stops polling once nothing is in flight. */}
        {formatTimeAgo(d.createdAt, now)}
      </time>
      {" · "}
      {formatTrigger(d.triggerType)}
      {status && (
        <>
          {" · "}
          {status}
          {d.failedStep && ` at ${d.failedStep}`}
        </>
      )}
    </p>
  );
}

// Statuses that indicate a deployment is still in flight and should trigger
// polling so the dashboard reflects progress without a manual refresh.
const IN_FLIGHT_STATUSES = new Set(["queued", "uploading", "provisioning", "deploying"]);

export function DeploymentsTab() {
  const { projectId } = Route.useParams();
  const queryClient = useQueryClient();
  const [openLogs, setOpenLogs] = useState<Set<string>>(new Set());
  const toggleLog = (id: string) =>
    setOpenLogs((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // After clicking "Deploy latest" we have to poll for a brief window even
  // when the list looks idle — handlePush runs in waitUntil, so the new
  // deployment row may not be visible to the first refetch after the
  // mutation 200s. This flag forces the refetchInterval for a short window.
  const [forcePoll, setForcePoll] = useState(false);
  const forcePollTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (forcePollTimeout.current) clearTimeout(forcePollTimeout.current);
    },
    [],
  );

  const { data: deployments, isLoading } = useQuery({
    queryKey: queryKeys.deployments(projectId),
    queryFn: () => api<Deployment[]>(`/projects/${projectId}/deployments`),
    // Poll every 2s while any deployment is in flight OR while we're in the
    // post-deploy grace window. Stop otherwise so idle tabs don't burn CPU.
    refetchInterval: (query) => {
      const data = query.state.data as Deployment[] | undefined;
      const hasInFlight = data?.some((d) => IN_FLIGHT_STATUSES.has(d.status));
      return hasInFlight || forcePoll ? 2000 : false;
    },
  });

  const { data: project } = useQuery({
    queryKey: queryKeys.project.detail(projectId),
    queryFn: () =>
      api<{ productionDeploymentId: string | null; githubRepo: string | null }>(
        `/projects/${projectId}`,
      ),
  });

  const promote = useMutation({
    mutationFn: (deploymentId: string) =>
      api(`/projects/${projectId}/deployments/${deploymentId}/promote`, {
        method: "POST",
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.deployments(projectId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.project.detail(projectId) });
    },
  });

  const deployLatest = useMutation({
    mutationFn: () =>
      api("/github/deploy-latest", {
        method: "POST",
        body: JSON.stringify({ projectId }),
      }),
    onSuccess: () => {
      // Force polling for 15s so we catch the new deployment row as soon as
      // handlePush inserts it (it runs in waitUntil and may land after this
      // response). Once the row shows up with an in-flight status, normal
      // polling takes over.
      if (forcePollTimeout.current) clearTimeout(forcePollTimeout.current);
      setForcePoll(true);
      forcePollTimeout.current = setTimeout(() => setForcePoll(false), 15_000);
      queryClient.invalidateQueries({ queryKey: queryKeys.deployments(projectId) });
    },
  });

  const hasGithub = !!project?.githubRepo;
  const deployError = (deployLatest.error as Error | null)?.message;

  const deployButton = (
    <Button
      size="sm"
      onClick={() => deployLatest.mutate()}
      disabled={!hasGithub || deployLatest.isPending}
      title={hasGithub ? undefined : "Connect a GitHub repository in Settings to enable deploys"}
    >
      {deployLatest.isPending ? (
        <>
          <Loader2 className="mr-2 size-4 animate-spin" />
          Triggering...
        </>
      ) : (
        <>
          <Rocket className="mr-2 size-4" />
          Deploy latest
        </>
      )}
    </Button>
  );

  if (isLoading) {
    return <LoadingRows />;
  }

  if (!deployments?.length) {
    return (
      <PageSection title="Deployments" actions={deployButton} className="space-y-4">
        {deployError && <p className="text-sm text-destructive">Deploy failed: {deployError}</p>}
        <EmptyFrame>
          <EmptyHeader>
            <EmptyTitle role="heading" aria-level={3}>
              No deployments yet
            </EmptyTitle>
            <EmptyDescription>
              {hasGithub
                ? "Click Deploy latest above to build the current HEAD of your production branch."
                : "Connect a GitHub repository in Settings or run from the CLI:"}
            </EmptyDescription>
          </EmptyHeader>
          {!hasGithub && (
            <EmptyContent>
              <div className="w-full max-w-xs rounded-md bg-code-bg px-3 py-2 text-left font-mono text-xs">
                <span className="text-muted-foreground">$</span> npx creek deploy
              </div>
            </EmptyContent>
          )}
        </EmptyFrame>
      </PageSection>
    );
  }

  const productionId = project?.productionDeploymentId;

  return (
    <PageSection title="Deployments" actions={deployButton}>
      <div className="space-y-2">
        {deployError && <p className="text-sm text-destructive">Deploy failed: {deployError}</p>}
        {deployments.map((d) => {
          const isProduction = d.id === productionId;
          const canPromote = d.status === "active" && !isProduction;

          return (
            <div
              key={d.id}
              className={`rounded-lg border p-3 ${
                d.status === "failed" ? "border-destructive/30 bg-destructive/5" : "border-border"
              }`}
            >
              {/* Stacks on narrow screens: the URL and actions go on a second
                line, indented to line up with the text after the status dot. */}
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 items-center gap-3">
                  <span className={`size-2.5 shrink-0 rounded-full ${statusDot(d.status)}`} />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">
                      v{d.version}
                      {d.branch && <span className="ml-2 text-muted-foreground">{d.branch}</span>}
                      {d.commitSha &&
                        (project?.githubRepo ? (
                          <a
                            href={`https://github.com/${project.githubRepo}/commit/${d.commitSha}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="ml-2 font-mono text-xs text-muted-foreground hover:text-foreground hover:underline"
                          >
                            {d.commitSha.slice(0, 7)}
                          </a>
                        ) : (
                          <span className="ml-2 font-mono text-xs text-muted-foreground">
                            {d.commitSha.slice(0, 7)}
                          </span>
                        ))}
                      {isProduction && (
                        <Badge variant="success" className="ml-2">
                          Production
                        </Badge>
                      )}
                    </p>
                    {d.commitMessage && (
                      <p
                        className="mt-0.5 truncate text-xs text-foreground/80 sm:max-w-md"
                        title={d.commitMessage}
                      >
                        {d.commitMessage.split("\n")[0]}
                      </p>
                    )}
                    <DeploymentMeta deployment={d} isProduction={isProduction} />
                  </div>
                </div>

                <div className="flex min-w-0 items-center gap-2 pl-5.5 sm:pl-0">
                  {d.url && (
                    <a
                      href={d.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-w-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                      title={d.url}
                    >
                      {/* show the hostname compactly, trimmed */}
                      <span className="min-w-0 truncate font-mono sm:max-w-[240px]">
                        {d.url.replace(/^https?:\/\//, "")}
                      </span>
                      <ExternalLink className="size-3" />
                    </a>
                  )}
                  <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
                    {d.id.slice(0, 8)}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => toggleLog(d.id)}
                    title={openLogs.has(d.id) ? "Hide build log" : "Show build log"}
                  >
                    <ScrollText className="size-4" />
                  </Button>
                  {canPromote && (
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button variant="ghost" size="icon-xs">
                            <MoreHorizontal className="size-4" />
                          </Button>
                        }
                      />
                      <MenuPopup align="end">
                        <MenuItem onClick={() => promote.mutate(d.id)} disabled={promote.isPending}>
                          <ArrowUpCircle className="mr-2 size-4" />
                          {promote.isPending ? "Promoting..." : "Promote to Production"}
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  )}
                </div>
              </div>

              {/* Failed state: inline error details so the user can see what
                actually broke without having to dig through wrangler tail.
                failedStep indicates the pipeline phase (building / uploading /
                provisioning / deploying), errorMessage carries the upstream
                error text. We keep the same border-styling + red background
                so it's visually distinct from successful rows above. */}
              {d.status === "failed" && (d.errorMessage || d.failedStep) && (
                <div className="mt-3 space-y-1 rounded border border-destructive/20 bg-background/40 p-2.5">
                  {d.failedStep && (
                    <p className="text-xs font-medium text-destructive">
                      Failed at <span className="font-mono">{d.failedStep}</span>
                    </p>
                  )}
                  {d.errorMessage && (
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-foreground/80">
                      {d.errorMessage}
                    </pre>
                  )}
                </div>
              )}

              {(openLogs.has(d.id) || d.status === "failed") && (
                <BuildLogPanel projectId={projectId} deploymentId={d.id} />
              )}
            </div>
          );
        })}
      </div>
    </PageSection>
  );
}
