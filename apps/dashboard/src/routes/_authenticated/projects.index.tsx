import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { listApps, stopApp, restartApp, type AppView } from "@/lib/adapter";
import { useApiMode, useFeatures } from "@/lib/api-context";
import { NewProjectDialog } from "@/components/new-project-dialog";
import { Folder, RotateCw, Square, Loader2 } from "lucide-react";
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

const STATUS_COLORS: Record<string, string> = {
  running: "bg-success",
  starting: "bg-warning",
  crash_loop: "bg-destructive",
  stopping: "bg-warning",
  stopped: "bg-gray-500",
  active: "bg-success",
  inactive: "bg-gray-500",
};

function fmtUptime(ms: number): string {
  if (ms < 1000) return "—";
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h " + (m % 60) + "m";
  return Math.floor(h / 24) + "d " + (h % 24) + "h";
}

function AppRow({
  app,
  mode,
  onRestart,
  onStop,
  isRestarting,
  isStopping,
}: {
  app: AppView;
  mode: string;
  onRestart: (id: string) => void;
  onStop: (id: string) => void;
  isRestarting: boolean;
  isStopping: boolean;
}) {
  const status = String(app.status);

  return (
    <div className="flex items-center justify-between rounded-lg border border-border p-4 transition-colors hover:bg-card">
      <Link
        to="/projects/$projectId"
        params={{ projectId: app.id }}
        className="flex min-w-0 flex-1 items-center gap-3"
      >
        <span
          className={`size-2.5 shrink-0 rounded-full ${STATUS_COLORS[status] ?? "bg-gray-400"}`}
        />
        <div className="min-w-0">
          <p className="font-medium">{app.id}</p>
          <p className="text-sm text-muted-foreground">
            {app.runtime ?? "—"}
            {mode === "creekd" && app.uptime_ms > 0 && (
              <span className="ml-2">{fmtUptime(app.uptime_ms)}</span>
            )}
            {mode === "creekd" && app.restart_count > 0 && (
              <span className="ml-2 text-warning-foreground">{app.restart_count} restarts</span>
            )}
          </p>
        </div>
      </Link>

      {mode === "creekd" && (
        <div className="flex items-center gap-1">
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

      {mode === "hosted" && (
        <div className="text-right text-sm text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <span className={`size-2 rounded-full ${STATUS_COLORS[status] ?? "bg-gray-400"}`} />
            {status === "running" ? "Live" : "Not deployed"}
          </span>
        </div>
      )}
    </div>
  );
}
