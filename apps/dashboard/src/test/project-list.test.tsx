import { describe, expect, test } from "vitest";
import { screen, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { renderDashboardApp } from "./render.js";
import { server } from "./mocks/server.js";

const API_URL = "http://localhost:8787";
const now = Date.now();

const project = (slug: string, extra: Record<string, unknown>) => ({
  id: `p-${slug}`,
  slug,
  framework: "vite",
  productionDeploymentId: null,
  productionUrl: null,
  lastDeployment: null,
  ...extra,
});

describe("project list", () => {
  test("a row links its live site and says when it last deployed, how and how it went", async () => {
    server.use(
      http.get(`${API_URL}/projects`, () =>
        HttpResponse.json([
          project("live", {
            productionDeploymentId: "d1",
            productionUrl: "https://live-team.bycreek.com",
            // Half a minute past the mark: the page's clock rounds down to 15 s.
            lastDeployment: {
              id: "d1",
              status: "active",
              triggerType: "github",
              createdAt: now - 5.5 * 60_000,
            },
          }),
          project("broken", {
            lastDeployment: {
              id: "d2",
              status: "failed",
              triggerType: "cli",
              createdAt: now - 180.5 * 60_000,
            },
          }),
          project("fresh", {}),
        ]),
      ),
    );
    renderDashboardApp("/projects");

    const site = await screen.findByRole("link", { name: /live-team\.bycreek\.com/ });
    expect(site).toHaveAttribute("href", "https://live-team.bycreek.com");
    expect(site).toHaveAttribute("target", "_blank");
    // The row's own link still opens the project.
    expect(screen.getByRole("link", { name: "live" })).toHaveAttribute("href", "/projects/live");

    const row = (name: string) => screen.getByRole("link", { name }).closest("div.relative")!;
    expect(within(row("live") as HTMLElement).getByText("5m ago")).toBeInTheDocument();
    expect(row("live").textContent).toContain("GitHub push");
    expect(row("live").textContent).not.toContain("active");

    expect(row("broken").textContent).toContain("3h ago · CLI · failed");
    expect(
      within(row("broken") as HTMLElement).queryByRole("link", { name: /bycreek/ }),
    ).toBeNull();

    expect(row("fresh").textContent).toContain("Not deployed");
  });
});
