import { describe, expect, test } from "vitest";
import { screen, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { renderDashboardApp } from "./render.js";
import { server } from "./mocks/server.js";

const API_URL = "http://localhost:8787";

describe("header breadcrumb", () => {
  test("a page outside projects names itself and has no project switcher", async () => {
    renderDashboardApp("/settings");
    const crumbs = await screen.findByRole("navigation", { name: "breadcrumb" });
    expect(within(crumbs).getByText("Settings")).toHaveAttribute("aria-current", "page");
    expect(within(crumbs).queryByRole("button")).toBeNull();
  });

  test("a project's page leads back to Projects and ends in the switcher", async () => {
    server.use(
      http.get(`${API_URL}/projects`, () =>
        HttpResponse.json([{ id: "p1", slug: "site", framework: null }]),
      ),
    );
    renderDashboardApp("/projects/site/logs");
    const crumbs = await screen.findByRole("navigation", { name: "breadcrumb" });
    expect(within(crumbs).getByRole("link", { name: "Projects" })).toHaveAttribute(
      "href",
      "/projects",
    );
    const switcher = await within(crumbs).findByRole("button", { name: /site/ });
    // The selected project is the current step, not the Projects listing above it.
    expect(switcher).toHaveAttribute("aria-current", "page");
    expect(within(crumbs).getByRole("link", { name: "Projects" })).not.toHaveAttribute(
      "aria-current",
    );
  });
});
