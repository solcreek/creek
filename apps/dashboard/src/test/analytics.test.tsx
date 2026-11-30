import { describe, expect, test } from "vitest";
import { screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { renderDashboardApp } from "./render.js";
import { server } from "./mocks/server.js";

const API_URL = "http://localhost:8787";

const withCron = () =>
  http.get(`${API_URL}/projects/site`, () =>
    HttpResponse.json({
      id: "p1",
      slug: "site",
      productionDeploymentId: null,
      githubRepo: null,
      triggers: JSON.stringify({ cron: ["*/5 * * * *"], queue: false }),
    }),
  );

const cronRun = {
  datetime: new Date(Date.UTC(2026, 10, 29, 12)).toISOString(),
  cron: "*/5 * * * *",
  status: "success",
  error: null,
  requests: 1,
  errors: 0,
  durationMs: 12,
};

describe("analytics", () => {
  test("a server without Cloudflare says analytics are not set up, and still shows cron runs", async () => {
    let metricsCalls = 0;
    let performanceCalls = 0;
    server.use(
      withCron(),
      http.get(`${API_URL}/projects/site/metrics`, () => {
        metricsCalls++;
        return HttpResponse.json(
          { error: "metrics_unavailable", message: "AE credentials missing" },
          { status: 503 },
        );
      }),
      http.get(`${API_URL}/projects/site/analytics`, () => {
        performanceCalls++;
        return HttpResponse.json({ error: "internal" }, { status: 500 });
      }),
      http.get(`${API_URL}/projects/site/cron-logs`, () =>
        HttpResponse.json({ invocations: [cronRun] }),
      ),
    );
    renderDashboardApp("/projects/site/analytics", { cache: "app" });

    expect(
      await screen.findByRole("heading", { name: "Traffic analytics are not set up" }),
    ).toBeInTheDocument();
    // Not an error: no raw message, no Retry, no period picker for numbers that cannot come.
    expect(screen.queryByText("AE credentials missing")).toBeNull();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "24h" })).toBeNull();
    // Cron runs are Creek's own records: they show regardless.
    expect(await screen.findByText("*/5 * * * *")).toBeInTheDocument();
    expect(screen.getByText("ok")).toBeInTheDocument();
    // Off is not retried, even with the app's retry: 1.
    expect(metricsCalls).toBe(1);
    expect(performanceCalls).toBe(0);
  });

  test("with traffic, CPU time follows from the performance request", async () => {
    server.use(
      withCron(),
      http.get(`${API_URL}/projects/site/metrics`, () =>
        HttpResponse.json({
          period: "24h",
          totals: { reqs: 10, cachedReqs: 0, invocations: 10, errs: 0 },
          series: [],
          httpSeries: null,
          breakdowns: { method: [], scriptType: [], statusBucket: [] },
        }),
      ),
      http.get(`${API_URL}/projects/site/analytics`, () =>
        HttpResponse.json({
          scriptName: "site-team",
          period: "24h",
          totals: { requests: 10, errors: 0, subrequests: 0, cpuTimeP50: 1.25, cpuTimeP99: 7.5 },
          series: [],
        }),
      ),
      http.get(`${API_URL}/projects/site/cron-logs`, () => HttpResponse.json({ invocations: [] })),
    );
    renderDashboardApp("/projects/site/analytics");

    expect(await screen.findByText("7.5ms")).toBeInTheDocument();
    expect(screen.getByText("1.3ms")).toBeInTheDocument();
  });

  test("any other failure is still an error with a retry", async () => {
    server.use(
      withCron(),
      http.get(`${API_URL}/projects/site/metrics`, () =>
        HttpResponse.json({ error: "internal", message: "upstream timed out" }, { status: 502 }),
      ),
      http.get(`${API_URL}/projects/site/analytics`, () => HttpResponse.json({}, { status: 502 })),
      http.get(`${API_URL}/projects/site/cron-logs`, () =>
        HttpResponse.json({ invocations: [cronRun] }),
      ),
    );
    renderDashboardApp("/projects/site/analytics");

    // A real failure is retried once (after about a second) before it shows.
    expect(
      await screen.findByText("upstream timed out", undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
    // A traffic failure no longer hides the cron panel either.
    expect(await screen.findByText("*/5 * * * *")).toBeInTheDocument();
  });
});
