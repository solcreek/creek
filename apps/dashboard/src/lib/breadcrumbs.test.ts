import { describe, expect, test } from "vitest";
import { crumbsFor } from "./breadcrumbs";

describe("crumbsFor", () => {
  test.each([
    ["/projects", [{ label: "Projects" }]],
    ["/projects/", [{ label: "Projects" }]],
    ["/projects/site", [{ label: "Projects", to: "/projects" }, { projectSwitcher: true }]],
    ["/projects/site/logs", [{ label: "Projects", to: "/projects" }, { projectSwitcher: true }]],
    ["/new", [{ label: "Projects", to: "/projects" }, { label: "New Project" }]],
    ["/new/configure", [{ label: "Projects", to: "/projects" }, { label: "New Project" }]],
    ["/github/setup", [{ label: "Projects", to: "/projects" }, { label: "Import Repository" }]],
    ["/resources/database", [{ label: "Resources" }, { label: "Database" }]],
    ["/resources/ai", [{ label: "Resources" }, { label: "AI" }]],
    [
      "/resources/res-1",
      [{ label: "Resources", to: "/resources/database" }, { label: "Resource" }],
    ],
    ["/settings", [{ label: "Settings" }]],
    ["/api-keys", [{ label: "API Keys" }]],
  ])("%s", (path, crumbs) => {
    expect(crumbsFor(path, "hosted")).toEqual(crumbs);
  });

  test("the project switcher shows only on a project's pages", () => {
    for (const path of ["/projects", "/settings", "/resources/database", "/api-keys", "/new"])
      expect(
        crumbsFor(path, "hosted").some((c) => "projectSwitcher" in c),
        path,
      ).toBe(false);
  });

  test("creekd calls projects apps", () => {
    expect(crumbsFor("/projects/site", "creekd")[0]).toEqual({ label: "Apps", to: "/projects" });
  });
});
