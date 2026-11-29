import { describe, expect, test } from "vitest";
import { screen, within } from "@testing-library/react";
import { renderDashboardApp } from "./render.js";

const current = (nav: HTMLElement) =>
  within(nav)
    .getAllByRole("link")
    .filter((a) => a.getAttribute("aria-current") === "page")
    .map((a) => a.textContent);

describe("project tabs", () => {
  test("are a navigation of links, not an ARIA tablist", async () => {
    renderDashboardApp("/projects/site/logs");
    const nav = await screen.findByRole("navigation", { name: "site sections" });
    expect(within(nav).queryByRole("tab")).toBeNull();
    expect(within(nav).getByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      "/projects/site/settings",
    );
  });

  test.each([
    ["/projects/site", "Deployments"],
    ["/projects/site/logs", "Logs"],
    ["/projects/site/settings", "Settings"],
  ])("on %s exactly one tab is the current page: %s", async (path, label) => {
    renderDashboardApp(path);
    const nav = await screen.findByRole("navigation", { name: "site sections" });
    // The index tab is not current on the pages under it.
    expect(current(nav)).toEqual([label]);
  });
});
