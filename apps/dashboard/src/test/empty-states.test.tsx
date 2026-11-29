import { describe, test, expect } from "vitest";
import { screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { renderDashboardApp } from "./render.js";
import { server } from "./mocks/server.js";

const API_URL = "http://localhost:8787";

// coss's EmptyTitle renders a div. Where an empty state's title used to be an
// <h3>, it keeps that place in the heading outline, so a screen reader's
// heading navigation still reaches it.
describe("empty states keep their headings", () => {
  test("no projects", async () => {
    renderDashboardApp("/projects");

    expect(await screen.findByRole("heading", { level: 3, name: "No projects yet" })).toBeVisible();
  });

  test("no deployments", async () => {
    server.use(
      http.get(`${API_URL}/projects/my-site`, () =>
        HttpResponse.json({ id: "p1", slug: "my-site", productionDeploymentId: null }),
      ),
    );
    renderDashboardApp("/projects/my-site");

    expect(
      await screen.findByRole("heading", { level: 3, name: "No deployments yet" }),
    ).toBeVisible();
  });
});
