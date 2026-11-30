import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { listApps, stopApp, restartApp, type AppListItem } from "@/lib/adapter";
import { useApiMode, useFeatures } from "@/lib/api-context";
import { NewProjectDialog } from "@/components/new-project-dialog";
import { ExternalLink, Folder, RotateCw, Square, Loader2 } from "lucide-react";
import { Button } from "@solcreek/ui/components/button";
import {
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@solcreek/ui/components/empty";
import { ConnectionError } from "@/components/connection-error";
import { Page, PageHeader } from "@/components/page";
import { EmptyFrame, LoadingRows } from "@/components/states";
import { queryKeys } from "@/lib/query-keys";
import { formatDateTime, formatTimeAgo, formatTrigger, formatUptime } from "@/lib/format";
import { statusDot, statusText } from "@/lib/status";
import { useNow } from "@/lib/use-now";

export const Route = createFileRoute("/_authenticated/projects/")({
  component: ProjectsListPage,
});

function ProjectsListPage() {
  const mode = useApiMode();
  const features = useFeatures();
  const queryClient = useQueryClient();

  const {
    data: apps,
    isLoading,
    error,
    refetch,
    isError,
  } = useQuery({
    queryKey: queryKeys.projects.apps(),
    queryFn: listApps,
    refetchInterval: mode === "creekd" ? 5000 : false,
    retry: 1,
    retryDelay: 1000,
    refetchOnWindowFocus: false,
  });

  const restart = useMutation({
    mutationFn: (id: string) => restartApp(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.projects.apps() }),
  });

  const stop = useMutation({
    mutationFn: (id: string) => stopApp(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.projects.apps() }),
  });

  const title = mode === "creekd" ? "Apps" : "Projects";

  return (
    <Page>
      <PageHeader title={title} actions={features.deployments && <NewProjectDialog />} />

      {!isLoading && error && !apps ? (
        <ConnectionError error={error} onRetry={() => refetch()} />
      ) : isLoading && !apps ? (
        <LoadingRows />
      ) : !apps?.length ? (
        <EmptyState mode={mode} />
      ) : (
        <div className="space-y-2">
          {apps.map((app) => (
            <AppRow
              key={app.id}
              app={app}
              mode={mode}
              onRestart={(id) => restart.mutate(id)}
              onStop={(id) => stop.mutate(id)}
              isRestarting={restart.isPending}
              isStopping={stop.isPending}
            />
          ))}
        </div>
      )}
    </Page>
  );
}

function EmptyState({ mode }: { mode: string }) {
  return (
    <EmptyFrame>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Folder />
        </EmptyMedia>
        <EmptyTitle role="heading" aria-level={3}>
          {mode === "creekd" ? "No apps running" : "No projects yet"}
        </EmptyTitle>
        <EmptyDescription>
          {mode === "creekd"
            ? "Deploy an app to this server using the CLI:"
            : "Get started by creating a project here, or initialize one from the CLI:"}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <div className="w-full max-w-xs rounded-md bg-code-bg px-3 py-2 text-left font-mono text-xs">
          <span className="text-muted-foreground">$</span>{" "}
          {mode === "creekd" ? "creek deploy --server <url>" : "npx creek deploy"}
        </div>
      </EmptyContent>
    </EmptyFrame>
  );
}

function AppRow({
  app,
  mode,
  onRestart,
  onStop,
  isRestarting,
  isStopping,
}: {
  app: AppListItem;
  mode: string;
  onRestart: (id: string) => void;
  onStop: (id: string) => void;
  isRestarting: boolean;
  isStopping: boolean;
}) {
  const status = String(app.status);

  return (
    // The whole row opens the project (the name's link stretches over it);
    // the production URL sits above that and opens the site instead.
    <div className="relative flex items-center justify-between gap-4 rounded-lg border border-border p-4 transition-colors hover:bg-card">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span className={`size-2.5 shrink-0 rounded-full ${statusDot(status)}`} />
        <div className="min-w-0">
          <Link
            to="/projects/$projectId"
            params={{ projectId: app.id }}
            className="font-medium after:absolute after:inset-0 after:rounded-lg"
          >
            {app.id}
          </Link>
          <p className="flex min-w-0 items-center gap-1 text-sm text-muted-foreground">
            {app.runtime && <span className="shrink-0">{app.runtime}</span>}
            {app.runtime && app.url && <span aria-hidden>·</span>}
            {app.url && (
              // Long hostnames shorten from the end; the icon always shows.
              <a
                href={app.url}
                target="_blank"
                rel="noopener noreferrer"
                className="relative z-10 flex min-w-0 items-center gap-1 hover:text-foreground hover:underline"
              >
                <span className="truncate">{app.url.replace(/^https?:\/\//, "")}</span>
                <ExternalLink className="size-3 shrink-0" aria-hidden />
              </a>
            )}
            {!app.runtime && !app.url && "—"}
            {mode === "creekd" && app.uptime_ms > 0 && (
              <span className="ml-2">{formatUptime(app.uptime_ms)}</span>
            )}
            {mode === "creekd" && app.restart_count > 0 && (
              <span className="ml-2 text-warning-foreground">{app.restart_count} restarts</span>
            )}
          </p>
        </div>
      </div>

      {mode === "creekd" && (
        <div className="relative z-10 flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={(e) => {
              e.preventDefault();
              onRestart(app.id);
            }}
            disabled={isRestarting || status !== "running"}
            title="Restart"
          >
            {isRestarting ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <RotateCw className="size-4" />
            )}
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={(e) => {
              e.preventDefault();
              onStop(app.id);
            }}
            disabled={isStopping || status === "stopped"}
            title="Stop"
          >
            {isStopping ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Square className="size-4" />
            )}
          </Button>
        </div>
      )}

      {mode === "hosted" && <LastDeployment deployment={app.lastDeployment ?? null} />}
    </div>
  );
}

/** When the project last deployed, how, and its outcome unless that is plain success. */
function LastDeployment({ deployment: d }: { deployment: AppListItem["lastDeployment"] }) {
  const now = useNow();
  if (!d) return <p className="shrink-0 text-sm text-muted-foreground">Not deployed</p>;
  return (
    <p className="shrink-0 text-right text-sm text-muted-foreground">
      <time dateTime={new Date(d.createdAt).toISOString()} title={formatDateTime(d.createdAt)}>
        {formatTimeAgo(d.createdAt, now)}
      </time>
      <span className="hidden sm:inline"> · {formatTrigger(d.triggerType)}</span>
      {d.status !== "active" && (
        <>
          {" · "}
          <span className={statusText(d.status)}>{d.status}</span>
        </>
      )}
    </p>
  );
}
