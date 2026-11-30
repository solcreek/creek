import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, ApiError } from "@/lib/api";
import { Button } from "@solcreek/ui/components/button";
import { Card, CardPanel } from "@solcreek/ui/components/card";
import {
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@solcreek/ui/components/empty";
import { ChartNoAxesColumn } from "lucide-react";
import { ConnectionError } from "@/components/connection-error";
import { EmptyFrame, LoadingState } from "@/components/states";
import { PageSection } from "@/components/page";
import { queryKeys } from "@/lib/query-keys";
import { formatCount } from "@/lib/format";

export const Route = createFileRoute("/_authenticated/projects/$projectId/analytics")({
  component: AnalyticsTab,
});

type Period = "1h" | "6h" | "24h" | "7d" | "30d";

interface PerformanceTotals {
  requests: number;
  errors: number;
  subrequests: number;
  cpuTimeP50: number;
  cpuTimeP99: number;
}

interface PerformanceResponse {
  scriptName: string;
  period: Period;
  totals: PerformanceTotals;
  series: unknown[];
}

interface TrafficResponse {
  period: Period;
  totals: {
    reqs: number; // zone-level (includes edge-cached) with AE fallback
    cachedReqs: number; // subset served from CF edge cache
    invocations: number; // worker runs (AE)
    errs: number;
  };
  series: { t: number; reqs: number; errs: number }[];
  httpSeries: { t: number; reqs: number; cachedReqs: number }[] | null;
  breakdowns: {
    method: { label: string; reqs: number; errs: number }[];
    scriptType: { label: string; reqs: number; errs: number }[];
    statusBucket: { label: string; reqs: number; errs: number }[];
  };
}

/**
 * This server has no Cloudflare account to read analytics from: not a
 * failure to retry, a feature that is off (control-plane metrics/routes.ts).
 */
function isUnavailable(error: unknown): boolean {
  return error instanceof ApiError && error.code === "metrics_unavailable";
}

function AnalyticsTab() {
  const { projectId } = Route.useParams();
  const [period, setPeriod] = useState<Period>("24h");

  // Traffic = AE (our tail-worker dataset — covers prod + branch + preview,
  // richer breakdowns). Primary source for requests / errors / time series.
  const traffic = useQuery({
    queryKey: queryKeys.traffic(projectId, period),
    queryFn: () => api<TrafficResponse>(`/projects/${projectId}/metrics?period=${period}`),
    refetchInterval: (query) => (isUnavailable(query.state.error) ? false : 60_000),
    // Off is not a failure: asking again answers the same.
    retry: (failures, error) => !isUnavailable(error) && failures < 1,
  });
  const unavailable = isUnavailable(traffic.error);

  // Performance = CF GraphQL (production scriptName only — but gives
  // CPU p50/p99 quantiles and subrequest counts that AE doesn't track).
  const performance = useQuery({
    queryKey: queryKeys.performance(projectId, period),
    queryFn: () => api<PerformanceResponse>(`/projects/${projectId}/analytics?period=${period}`),
    refetchInterval: 60_000,
    // Same Cloudflare account as traffic, and shown only beside traffic: ask
    // once traffic has answered, so a server without the account (or a
    // traffic failure) sends no request here at all.
    enabled: traffic.isSuccess,
  });

  // Cron invocation log (only if project has cron triggers)
  const { data: project } = useQuery({
    queryKey: queryKeys.project.detail(projectId),
    queryFn: () => api<{ triggers: string | null }>(`/projects/${projectId}`),
  });

  let hasCron = false;
  try {
    if (project?.triggers && typeof project.triggers === "string") {
      const parsed = JSON.parse(project.triggers) as { cron: string[] };
      hasCron = Array.isArray(parsed.cron) && parsed.cron.length > 0;
    }
  } catch {}

  return (
    <div className="space-y-8">
      {unavailable ? (
        <EmptyFrame>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ChartNoAxesColumn />
            </EmptyMedia>
            <EmptyTitle role="heading" aria-level={3}>
              Traffic analytics are not set up
            </EmptyTitle>
            <EmptyDescription>
              Requests, errors and CPU time come from Cloudflare Analytics, and this Creek server
              has no Cloudflare account configured.
            </EmptyDescription>
          </EmptyHeader>
        </EmptyFrame>
      ) : (
        <div className="space-y-6">
          <div className="flex gap-1">
            {(["1h", "6h", "24h", "7d", "30d"] as const).map((p) => (
              <Button
                key={p}
                variant={period === p ? "default" : "ghost"}
                size="sm"
                onClick={() => setPeriod(p)}
              >
                {p}
              </Button>
            ))}
          </div>

          {traffic.isLoading ? (
            <LoadingState />
          ) : traffic.error ? (
            // Every number below comes from traffic: show why it is missing
            // rather than a row of zeros that reads as "no traffic".
            <ConnectionError error={traffic.error} onRetry={() => traffic.refetch()} />
          ) : (
            <TrafficPanels traffic={traffic.data} perfTotals={performance.data?.totals} />
          )}
        </div>
      )}

      {/* Cron runs are Creek's own records (D1), not Cloudflare's: they show
          whether or not traffic analytics are available. */}
      {hasCron && (
        <PageSection title="Cron runs (24h)">
          <CronLogsPanel projectId={projectId} />
        </PageSection>
      )}
    </div>
  );
}

function TrafficPanels({
  traffic,
  perfTotals,
}: {
  traffic: TrafficResponse | undefined;
  perfTotals: PerformanceTotals | undefined;
}) {
  const reqs = traffic?.totals.reqs ?? 0;
  const cachedReqs = traffic?.totals.cachedReqs ?? 0;
  const invocations = traffic?.totals.invocations ?? 0;
  const errs = traffic?.totals.errs ?? 0;
  // Error rate is computed over invocations (errors only fire when the
  // worker runs); quoting it against total reqs would dilute it with
  // edge-cache hits that physically can't error.
  const errorRate = invocations > 0 ? (errs / invocations) * 100 : 0;
  const cacheHitRate = reqs > 0 ? (cachedReqs / reqs) * 100 : 0;

  return (
    <>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
        <StatCard label="Requests" value={formatCount(reqs)} />
        <StatCard
          label="Cache hit"
          value={reqs > 0 ? `${cacheHitRate.toFixed(0)}%` : "—"}
          hint={cachedReqs > 0 ? formatCount(cachedReqs) : undefined}
        />
        <StatCard label="Invocations" value={formatCount(invocations)} hint="worker runs" />
        <StatCard
          label="Error rate"
          value={`${errorRate.toFixed(2)}%`}
          variant={errorRate >= 1 ? "error" : "default"}
          hint={errs > 0 ? `${formatCount(errs)} errs` : undefined}
        />
        <StatCard
          label="CPU p50"
          value={perfTotals ? `${perfTotals.cpuTimeP50.toFixed(1)}ms` : "—"}
          hint="production"
        />
        <StatCard
          label="CPU p99"
          value={perfTotals ? `${perfTotals.cpuTimeP99.toFixed(1)}ms` : "—"}
          hint="production"
        />
      </div>

      {traffic?.httpSeries && traffic.httpSeries.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-sm font-medium text-muted-foreground">Requests over time</h3>
          <HttpRequestsChart series={traffic.httpSeries} />
        </div>
      ) : traffic && traffic.series.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-sm font-medium text-muted-foreground">
            Worker invocations over time
          </h3>
          <RequestsChart series={traffic.series} />
        </div>
      ) : (
        <EmptyFrame>
          <EmptyHeader>
            <EmptyDescription>No traffic in this period.</EmptyDescription>
          </EmptyHeader>
        </EmptyFrame>
      )}

      {traffic && traffic.totals.reqs > 0 && (
        <div className="grid gap-6 lg:grid-cols-3">
          <BreakdownList title="By method" rows={traffic.breakdowns.method} />
          <BreakdownList title="By deployment type" rows={traffic.breakdowns.scriptType} />
          <BreakdownList title="By status" rows={traffic.breakdowns.statusBucket} />
        </div>
      )}

      {perfTotals && perfTotals.subrequests > 0 && (
        <p className="text-xs text-muted-foreground">
          {formatCount(perfTotals.subrequests)} subrequests (production only)
        </p>
      )}
    </>
  );
}

function StatCard({
  label,
  value,
  variant = "default",
  hint,
}: {
  label: string;
  value: string;
  variant?: "default" | "error";
  hint?: string;
}) {
  return (
    <Card>
      <CardPanel className="p-4">
        <p className="text-xs text-muted-foreground">
          {label}
          {hint && (
            <span className="ml-1 text-[10px] uppercase tracking-wide opacity-70">{hint}</span>
          )}
        </p>
        <p
          className={`mt-1 text-2xl font-semibold ${variant === "error" ? "text-destructive-foreground" : ""}`}
        >
          {value}
        </p>
      </CardPanel>
    </Card>
  );
}

function HttpRequestsChart({
  series,
}: {
  series: { t: number; reqs: number; cachedReqs: number }[];
}) {
  const entries = [...series].sort((a, b) => a.t - b.t);
  const maxReqs = Math.max(...entries.map((s) => s.reqs), 1);

  return (
    <div className="flex items-end gap-px overflow-x-auto" style={{ height: 120 }}>
      {entries.map((s) => {
        const totalH = Math.max((s.reqs / maxReqs) * 100, 2);
        const cachedH = s.reqs > 0 ? (s.cachedReqs / maxReqs) * 100 : 0;
        const originH = Math.max(totalH - cachedH, 0);
        const label = new Date(s.t).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        });

        return (
          <div
            key={s.t}
            className="group relative flex flex-1 flex-col items-center justify-end"
            style={{ minWidth: 4, height: "100%" }}
            title={`${label}: ${formatCount(s.reqs)} total (${formatCount(s.cachedReqs)} cached)`}
          >
            <div
              className="w-full rounded-t bg-info"
              style={{ height: `${originH}%`, minHeight: 1 }}
            />
            {cachedH > 0 && (
              <div className="w-full bg-info/30" style={{ height: `${cachedH}%`, minHeight: 1 }} />
            )}
          </div>
        );
      })}
    </div>
  );
}

function RequestsChart({ series }: { series: { t: number; reqs: number; errs: number }[] }) {
  const entries = [...series].sort((a, b) => a.t - b.t);
  const maxReqs = Math.max(...entries.map((s) => s.reqs), 1);

  return (
    <div className="flex items-end gap-px overflow-x-auto" style={{ height: 120 }}>
      {entries.map((s) => {
        const height = Math.max((s.reqs / maxReqs) * 100, 2);
        const errorHeight = s.errs > 0 ? Math.max((s.errs / maxReqs) * 100, 2) : 0;
        const label = new Date(s.t).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        });

        return (
          <div
            key={s.t}
            className="group relative flex flex-1 flex-col items-center justify-end"
            style={{ minWidth: 4, height: "100%" }}
            title={`${label}: ${formatCount(s.reqs)} req, ${formatCount(s.errs)} err`}
          >
            {errorHeight > 0 && (
              <div
                className="w-full rounded-t bg-destructive/80"
                style={{ height: `${errorHeight}%`, minHeight: 2 }}
              />
            )}
            <div
              className="w-full rounded-t bg-info"
              style={{ height: `${height - errorHeight}%`, minHeight: 1 }}
            />
          </div>
        );
      })}
    </div>
  );
}

function BreakdownList({
  title,
  rows,
}: {
  title: string;
  rows: { label: string; reqs: number; errs: number }[];
}) {
  const total = rows.reduce((acc, r) => acc + r.reqs, 0);

  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium text-muted-foreground">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">No data.</p>
      ) : (
        <div className="space-y-1">
          {rows.map((r) => {
            const pct = total > 0 ? (r.reqs / total) * 100 : 0;
            return (
              <div key={r.label || "n/a"} className="space-y-0.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-mono">{r.label || "n/a"}</span>
                  <span className="text-muted-foreground">
                    {formatCount(r.reqs)}
                    {r.errs > 0 && (
                      <span className="ml-2 text-destructive-foreground">
                        {formatCount(r.errs)} err
                      </span>
                    )}
                  </span>
                </div>
                <div className="h-1 overflow-hidden rounded bg-code-bg">
                  <div className="h-full bg-info" style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface CronInvocation {
  datetime: string;
  /** The schedule that fired. */
  cron: string;
  /** "success", "error", or "no_handler" (the deployment has no scheduled()). */
  status: string;
  /** Why the run failed, when it did. */
  error: string | null;
  requests: number;
  errors: number;
  durationMs: number;
}

function CronLogsPanel({ projectId }: { projectId: string }) {
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: queryKeys.cronLogs(projectId),
    queryFn: () => api<{ invocations: CronInvocation[] }>(`/projects/${projectId}/cron-logs`),
    refetchInterval: 60_000,
  });

  if (isLoading) {
    return <p className="text-xs text-muted-foreground">Loading invocations...</p>;
  }

  if (error) return <ConnectionError error={error} onRetry={() => refetch()} />;

  if (!data?.invocations?.length) {
    return (
      <EmptyFrame>
        <EmptyHeader>
          <EmptyDescription>No invocations in the last 24 hours.</EmptyDescription>
        </EmptyHeader>
      </EmptyFrame>
    );
  }

  return (
    <div className="max-h-64 space-y-1 overflow-y-auto">
      {data.invocations.map((inv, i) => (
        <div key={i} className="rounded bg-code-bg px-2 py-1.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">
              {new Date(inv.datetime).toLocaleString()}
              <span className="ml-2 font-mono">{inv.cron}</span>
            </span>
            <span className="flex items-center gap-3">
              {inv.status === "no_handler" ? (
                <span className="text-destructive-foreground">no scheduled() handler</span>
              ) : inv.errors > 0 ? (
                <span className="text-destructive-foreground">failed</span>
              ) : (
                <span className="text-success-foreground">ok</span>
              )}
              <span className="text-muted-foreground">{inv.durationMs.toFixed(0)}ms</span>
            </span>
          </div>
          {inv.errors > 0 && inv.status !== "no_handler" && inv.error ? (
            // A disclosure, so the whole error is reachable by keyboard and touch.
            <details className="mt-1 text-destructive-foreground">
              <summary className="cursor-pointer truncate font-mono">
                {inv.error.split("\n")[0]}
              </summary>
              <pre className="mt-1 whitespace-pre-wrap break-all font-mono">{inv.error}</pre>
            </details>
          ) : null}
        </div>
      ))}
    </div>
  );
}
