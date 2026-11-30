import { describe, expect, test } from "vitest";
import { screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { renderDashboardApp } from "./render.js";
import { server } from "./mocks/server.js";

const API_URL = "http://localhost:8787";
const now = Date.now();

const row = (id: string, version: number, minutesAgo: number) => ({
  id,
  version,
  status: "active",
  branch: null,
  commitSha: null,
  commitMessage: null,
  triggerType: "cli",
  failedStep: null,
  errorMessage: null,
  createdAt: now - minutesAgo * 60_000,
  url: `https://site-${id}.example.test`,
});

describe("deployment rows", () => {
  test("say when and how; production by its badge, the rest as ready", async () => {
    server.use(
      http.get(`${API_URL}/projects/site`, () =>
        HttpResponse.json({
          id: "p1",
          slug: "site",
          productionDeploymentId: "dep-2",
          githubRepo: null,
        }),
      ),
      http.get(`${API_URL}/projects/site/deployments`, () =>
        // Half a minute past each mark: the page's clock is rounded down to a
        // 15 s tick (lib/use-now.ts), which must not cross a minute here.
        HttpResponse.json([row("dep-2", 2, 5.5), row("dep-1", 1, 180.5)]),
      ),
    );
    renderDashboardApp("/projects/site");

    const prod = await screen.findByText(
      (_, el) => el?.tagName === "P" && el.textContent === "5m ago · CLI",
    );
    expect(prod.querySelector("time")).toHaveAttribute("datetime");
    expect(
      await screen.findByText(
        (_, el) => el?.tagName === "P" && el.textContent === "3h ago · CLI · ready",
      ),
    ).toBeInTheDocument();
    // "active" alone no longer shows: it did not tell production from the rest.
    expect(screen.queryByText(/· active$/)).toBeNull();
  });
});
