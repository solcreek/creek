// The project page on creekd: the app's process, resource use and conditions.
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { getApp, getAppStats, restartApp, stopApp, type Condition } from "@/lib/adapter";
import { useStatsRingBuffer } from "@/lib/use-stats-history";
import { Sparkline } from "@/components/sparkline";
import { Button } from "@solcreek/ui/components/button";
import { Loader2, RotateCw, Square } from "lucide-react";
import { ConnectionError } from "@/components/connection-error";
import { LoadingState } from "@/components/states";
import { queryKeys } from "@/lib/query-keys";
import { formatBytes, formatTimeAgo, formatUptime } from "@/lib/format";
import { statusBadge } from "@/lib/status";
import { Route } from "../../projects.$projectId.index";

export function AppOverviewTab() {
  const { projectId } = Route.useParams();
  const queryClient = useQueryClient();

  const {
    data: app,
    error,
    refetch,
    isLoading: appLoading,
  } = useQuery({
    queryKey: queryKeys.app(projectId),
    queryFn: () => getApp(projectId),
    refetchInterval: 2000,
    retry: 1,
    retryDelay: 1000,
  });

  const { data: stats } = useQuery({
    queryKey: queryKeys.appStats(projectId),
    queryFn: () => getAppStats(projectId),
    refetchInterval: 2000,
    retry: 1,
  });

  const baseUrl = import.meta.env.VITE_API_URL || window.location.origin;
  const creekdToken = import.meta.env.VITE_CREEKD_TOKEN || "";
  const statsHistory = useStatsRingBuffer(projectId, baseUrl, 2000, creekdToken || undefined);

  const restart = useMutation({
    mutationFn: () => restartApp(projectId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.app(projectId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.appStats(projectId) });
    },
  });

  const stop = useMutation({
    mutationFn: () => stopApp(projectId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.app(projectId) });
    },
  });

  if (!appLoading && error && !app)
    return <ConnectionError error={error} onRetry={() => refetch()} />;
  if (!app) return <LoadingState />;

  const status = String(app.status);

  return (
    <div className="space-y-6">
      {/* Status + Actions */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <span className={`rounded border px-2 py-0.5 text-xs font-medium ${statusBadge(status)}`}>
            {status.replace("_", " ")}
          </span>
          <span className="text-sm text-muted-foreground">
            pid {app.pid} &middot; port {app.port}
          </span>
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => restart.mutate()}
            disabled={restart.isPending || status !== "running"}
          >
            {restart.isPending ? (
              <Loader2 className="mr-2 size-4 animate-spin" />
            ) : (
              <RotateCw className="mr-2 size-4" />
            )}
            Restart
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => stop.mutate()}
            disabled={stop.isPending || status === "stopped"}
          >
            {stop.isPending ? (
              <Loader2 className="mr-2 size-4 animate-spin" />
            ) : (
              <Square className="mr-2 size-4" />
            )}
            Stop
          </Button>
        </div>
      </div>

      {/* Conditions */}
      {app.conditions.length > 0 && <ConditionsPanel conditions={app.conditions} />}

      {/* Info grid */}
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <StatCard label="Uptime" value={formatUptime(app.uptime_ms)} />
        <StatCard
          label="Restarts"
          value={String(app.restart_count)}
          alert={app.restart_count > 0}
        />
        <StatCard
          label="Health failures"
          value={String(app.health_failures)}
          alert={app.health_failures > 0}
        />
        <StatCard label="Runtime" value={app.runtime ?? "—"} />
      </div>

      {/* cgroup stats */}
      {stats?.cgroup_enabled && (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <StatCard
            label="Memory"
            value={
              stats.memory_current_bytes != null ? formatBytes(stats.memory_current_bytes) : "—"
            }
            sub={
              stats.memory_max_bytes != null && stats.memory_max_bytes > 0
                ? `/ ${formatBytes(stats.memory_max_bytes)}`
                : undefined
            }
          />
          <StatCard
            label="PIDs"
            value={stats.pids_current != null ? String(stats.pids_current) : "—"}
          />
          <StatCard
            label="OOM kills"
            value={stats.oom_kills != null ? String(stats.oom_kills) : "0"}
            alert={(stats.oom_kills ?? 0) > 0}
          />
          <StatCard
            label="CPU time"
            value={
              stats.cpu_usage_usec != null
                ? (stats.cpu_usage_usec / 1_000_000).toFixed(1) + "s"
                : "—"
            }
          />
        </div>
      )}

      {/* Live charts */}
      {statsHistory.length > 1 && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="rounded-lg border border-border p-3">
            <div className="mb-1 flex items-center justify-between">
              <p className="text-xs text-muted-foreground">Memory</p>
              <p className="text-xs font-mono text-muted-foreground">
                {formatBytes(statsHistory[statsHistory.length - 1].memoryBytes)}
                {statsHistory[statsHistory.length - 1].memoryMaxBytes > 0 && (
                  <span>
                    {" "}
                    / {formatBytes(statsHistory[statsHistory.length - 1].memoryMaxBytes)}
                  </span>
                )}
              </p>
            </div>
            <Sparkline
              data={statsHistory.map((s) => s.memoryBytes)}
              max={statsHistory[0].memoryMaxBytes > 0 ? statsHistory[0].memoryMaxBytes : undefined}
              width={400}
              height={64}
              color="#3b82f6"
            />
          </div>
          <div className="rounded-lg border border-border p-3">
            <div className="mb-1 flex items-center justify-between">
              <p className="text-xs text-muted-foreground">CPU %</p>
              <p className="text-xs font-mono text-muted-foreground">
                {statsHistory[statsHistory.length - 1].cpuPercent.toFixed(1)}%
              </p>
            </div>
            <Sparkline
              data={statsHistory.map((s) => s.cpuPercent)}
              max={100}
              width={400}
              height={64}
              color="#22c55e"
            />
          </div>
        </div>
      )}

      {/* Command */}
      <div>
        <h3 className="mb-2 text-sm font-medium text-muted-foreground">Command</h3>
        <div className="rounded-md bg-code-bg px-3 py-2 font-mono text-xs">
          {app.command}
          {app.args && app.args.length > 0 ? " " + app.args.join(" ") : ""}
        </div>
      </div>
    </div>
  );
}

const CONDITION_ICON: Record<string, { true: string; false: string; unknown: string }> = {
  Ready: { true: "✅", false: "❌", unknown: "❓" },
  Progressing: { true: "🔄", false: "—", unknown: "❓" },
  Degraded: { true: "⚠️", false: "—", unknown: "❓" },
  BackupReady: { true: "💾", false: "—", unknown: "❓" },
};

const CONDITION_ROW_STYLE: Record<string, Record<string, string>> = {
  Ready: { True: "", False: "bg-destructive/5", Unknown: "bg-warning/5" },
  Degraded: { True: "bg-warning/5", False: "", Unknown: "" },
};

function ConditionsPanel({ conditions }: { conditions: Condition[] }) {
  const sorted = [...conditions].sort((a, b) => {
    const order = ["Ready", "Progressing", "Degraded", "BackupReady"];
    return order.indexOf(a.type) - order.indexOf(b.type);
  });

  return (
    <div className="rounded-lg border border-border">
      <div className="px-3 py-2 text-xs font-medium text-muted-foreground border-b border-border">
        Conditions
      </div>
      <div className="divide-y divide-border">
        {sorted.map((c) => {
          const icon =
            CONDITION_ICON[c.type]?.[c.status.toLowerCase() as "true" | "false" | "unknown"] ?? "—";
          const rowStyle = CONDITION_ROW_STYLE[c.type]?.[c.status] ?? "";
          const timeAgo = c.lastTransitionTime ? formatTimeAgo(c.lastTransitionTime) : "";

          return (
            <div key={c.type} className={`flex items-center gap-3 px-3 py-2 text-xs ${rowStyle}`}>
              <span className="w-5 text-center">{icon}</span>
              <span className="w-24 font-medium">{c.type}</span>
              <span
                className={`w-16 ${
                  c.status === "True" && c.type === "Degraded"
                    ? "text-warning-foreground"
                    : c.status === "True"
                      ? "text-success-foreground"
                      : c.status === "False" && c.type === "Ready"
                        ? "text-destructive-foreground"
                        : "text-muted-foreground"
                }`}
              >
                {c.status}
              </span>
              <span className="font-mono text-muted-foreground">{c.reason}</span>
              {c.message && (
                <span className="flex-1 truncate text-muted-foreground" title={c.message}>
                  {c.message}
                </span>
              )}
              {timeAgo && <span className="shrink-0 text-muted-foreground">{timeAgo}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function StatCard({
  label,
  value,
  sub,
  alert,
}: {
  label: string;
  value: string;
  sub?: string;
  alert?: boolean;
}) {
  return (
    <div className="rounded-lg border border-border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={`mt-1 text-lg font-semibold ${alert ? "text-warning-foreground" : ""}`}>
        {value}
        {sub && <span className="text-sm font-normal text-muted-foreground"> {sub}</span>}
      </p>
    </div>
  );
}
