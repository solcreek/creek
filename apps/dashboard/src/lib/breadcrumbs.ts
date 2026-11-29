/**
 * What the header's breadcrumb says on each page: where the page sits, with
 * the earlier steps as links. On a project's pages the last step is the
 * project switcher, so moving to another project stays one click away; on
 * every other page the switcher has nothing to switch and is not shown.
 */

export type Crumb =
  | { label: string; to?: "/projects" | "/resources/database" }
  | { projectSwitcher: true };

export function crumbsFor(pathname: string, mode: "hosted" | "creekd"): Crumb[] {
  const path = pathname.replace(/\/+$/, "") || "/";
  const projects = mode === "creekd" ? "Apps" : "Projects";
  const [, first, second] = path.split("/");

  switch (first) {
    case "projects":
      return second
        ? [{ label: projects, to: "/projects" }, { projectSwitcher: true }]
        : [{ label: projects }];
    case "new":
      return [{ label: projects, to: "/projects" }, { label: "New Project" }];
    case "github":
      return [{ label: projects, to: "/projects" }, { label: "Import Repository" }];
    case "resources": {
      const kinds: Record<string, string> = {
        database: "Database",
        storage: "Storage",
        cache: "Cache",
        ai: "AI",
      };
      if (!second) return [{ label: "Resources" }];
      // A resource's own page: its name is the page's title; the header
      // places it under Resources.
      return kinds[second]
        ? [{ label: "Resources" }, { label: kinds[second] }]
        : [{ label: "Resources", to: "/resources/database" }, { label: "Resource" }];
    }
    case "settings":
      return [{ label: "Settings" }];
    case "api-keys":
      return [{ label: "API Keys" }];
    default:
      return [];
  }
}
