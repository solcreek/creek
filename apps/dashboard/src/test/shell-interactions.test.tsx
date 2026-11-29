import { describe, test, expect, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  CatchBoundary,
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { ApiProvider } from "@/lib/api-context";
import { RouteErrorFallback } from "@/components/route-error";
import { pageOfOneTeam } from "@/components/app-sidebar";
import { renderDashboardApp } from "./render.js";
import { server } from "./mocks/server.js";
import { resetAuthStores } from "./auth-stores.js";

const API_URL = "http://localhost:8787";

function mockBrokenResource() {
  server.use(
    http.get(`${API_URL}/resources/broken`, () =>
      HttpResponse.json({
        id: "broken",
        teamId: "org-1",
        kind: "database",
        name: "broken",
        cfResourceId: null,
        cfResourceType: null,
        status: "active",
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        // Triggers a render-time TypeError in BindingsSection so the
        // authenticated layout's CatchBoundary catches it with AppShell intact.
        bindings: null,
      }),
    ),
    http.get(`${API_URL}/resources/broken/metrics`, () => HttpResponse.json({})),
  );
}

describe("dashboard shell interactions", () => {
  test("opens TeamSwitcher dropdown without Base UI errors", async () => {
    const user = userEvent.setup();
    renderDashboardApp("/projects");

    const trigger = await screen.findByRole("button", { name: /Test Team/i });
    await user.click(trigger);

    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("Teams")).toBeInTheDocument();
    expect(within(menu).getByText("Second Team")).toBeInTheDocument();
    // No team can be created from the dashboard yet: no dead menu item for it.
    expect(within(menu).queryByText("Create team")).toBeNull();
  });

  test("switching teams on a project page goes to the new team's project list", async () => {
    let active = { id: "org-1", name: "Test Team", slug: "test-team" };
    const projectListTeams: (string | null)[] = [];
    server.use(
      http.get(`${API_URL}/api/auth/organization/get-full-organization`, () =>
        HttpResponse.json(active),
      ),
      http.post(`${API_URL}/api/auth/organization/set-active`, () => {
        active = { id: "org-2", name: "Second Team", slug: "second-team" };
        return HttpResponse.json(active);
      }),
      http.get(`${API_URL}/projects`, ({ request }) => {
        projectListTeams.push(request.headers.get("x-creek-team"));
        return HttpResponse.json([]);
      }),
    );
    await resetAuthStores();
    const user = userEvent.setup();
    renderDashboardApp("/projects/proj-1/settings");
    expect(await screen.findByRole("heading", { name: "proj-1" })).toBeInTheDocument();
    // The sidebar's project switcher has the list cached already.
    await waitFor(() => expect(projectListTeams.length).toBeGreaterThan(0));
    const before = projectListTeams.length;

    await user.click(await screen.findByRole("button", { name: /Test Team/i }));
    await user.click(within(await screen.findByRole("menu")).getByText("Second Team"));

    // Off the old team's project, onto the list, which is fetched again rather
    // than served from the old team's cache.
    expect(await screen.findByRole("heading", { name: "Projects" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "proj-1" })).toBeNull();
    await waitFor(() => expect(projectListTeams.length).toBeGreaterThan(before));
  });

  test("which pages name one team's own thing, and where a switch leaves them for", () => {
    expect(pageOfOneTeam("/projects/proj-1/settings")).toBe("/projects");
    expect(pageOfOneTeam("/projects")).toBeNull();
    expect(pageOfOneTeam("/resources/res-123")).toBe("/resources/database");
    expect(pageOfOneTeam("/resources/res-123/")).toBe("/resources/database");
    for (const list of ["database", "storage", "cache", "ai"]) {
      expect(pageOfOneTeam(`/resources/${list}`)).toBeNull();
    }
    expect(pageOfOneTeam("/settings")).toBeNull();
  });

  test("switching teams on a resource page goes to the resource lists", async () => {
    server.use(
      http.post(`${API_URL}/api/auth/organization/set-active`, () =>
        HttpResponse.json({ id: "org-2", name: "Second Team", slug: "second-team" }),
      ),
      http.get(`${API_URL}/resources/res-1`, () =>
        HttpResponse.json({
          id: "res-1",
          teamId: "org-1",
          kind: "database",
          name: "old-team-db",
          cfResourceId: null,
          cfResourceType: null,
          status: "active",
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
          bindings: [],
        }),
      ),
      http.get(`${API_URL}/resources/res-1/metrics`, () => HttpResponse.json({})),
    );
    const user = userEvent.setup();
    renderDashboardApp("/resources/res-1");
    expect(await screen.findByRole("heading", { name: "old-team-db" })).toBeInTheDocument();

    await user.click(await screen.findByRole("button", { name: /Test Team/i }));
    await user.click(within(await screen.findByRole("menu")).getByText("Second Team"));

    expect(await screen.findByRole("heading", { name: "Database", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "old-team-db" })).toBeNull();
  });

  test("a switch the server refuses leaves the page where it was", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      server.use(
        http.post(`${API_URL}/api/auth/organization/set-active`, () =>
          HttpResponse.json({ message: "not a member" }, { status: 403 }),
        ),
      );
      const user = userEvent.setup();
      renderDashboardApp("/projects/proj-1/settings");
      expect(await screen.findByRole("heading", { name: "proj-1" })).toBeInTheDocument();

      await user.click(await screen.findByRole("button", { name: /Test Team/i }));
      await user.click(within(await screen.findByRole("menu")).getByText("Second Team"));

      // Until the switch itself has handled the refusal, not just any error.
      await waitFor(() =>
        expect(errors).toHaveBeenCalledWith("[team] could not switch teams:", expect.anything()),
      );
      expect(screen.getByRole("heading", { name: "proj-1" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Projects" })).toBeNull();
    } finally {
      errors.mockRestore();
    }
  });

  test("switching teams on the project list fetches the list again for the new team", async () => {
    let active = { id: "org-1", name: "Test Team", slug: "test-team" };
    let listed = 0;
    server.use(
      http.get(`${API_URL}/api/auth/organization/get-full-organization`, () =>
        HttpResponse.json(active),
      ),
      http.post(`${API_URL}/api/auth/organization/set-active`, () => {
        active = { id: "org-2", name: "Second Team", slug: "second-team" };
        return HttpResponse.json(active);
      }),
      http.get(`${API_URL}/projects`, () => {
        listed++;
        return HttpResponse.json(
          active.id === "org-1"
            ? [{ id: "p1", slug: "old-team-app", organizationId: "org-1" }]
            : [],
        );
      }),
    );
    await resetAuthStores();
    const user = userEvent.setup();
    renderDashboardApp("/projects");
    expect((await screen.findAllByText("old-team-app")).length).toBeGreaterThan(0);
    const before = listed;

    // The list stays mounted: no navigation happens here.
    await user.click(await screen.findByRole("button", { name: /Test Team/i }));
    await user.click(within(await screen.findByRole("menu")).getByText("Second Team"));

    await waitFor(() => expect(listed).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByText("old-team-app")).toBeNull());
  });

  test("opens UserFooter dropdown and navigates via menu item", async () => {
    const user = userEvent.setup();
    renderDashboardApp("/projects");

    const trigger = await screen.findByRole("button", { name: /Test User/i });
    await user.click(trigger);

    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("test@creek.dev")).toBeInTheDocument();
    expect(within(menu).getByText("Settings")).toBeInTheDocument();
    expect(within(menu).getByText("API Keys")).toBeInTheDocument();
    expect(within(menu).getByText("Sign out")).toBeInTheDocument();

    await user.click(within(menu).getByRole("menuitem", { name: /API Keys/i }));
    expect(await screen.findByRole("heading", { name: "API Keys" })).toBeInTheDocument();
  });

  test("opens ProjectSwitcher dropdown and lists projects", async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_URL}/projects`, () =>
        HttpResponse.json([{ id: "p1", slug: "demo-app", framework: "vite-react" }]),
      ),
    );

    // The switcher is the header's last step on a project's pages only.
    renderDashboardApp("/projects/demo-app");

    const trigger = await screen.findByRole("button", { name: /demo-app/i });
    await user.click(trigger);

    const menu = await screen.findByRole("menu");
    expect(within(menu).getByPlaceholderText("Find Project...")).toBeInTheDocument();
    expect(within(menu).getByText("demo-app")).toBeInTheDocument();
    expect(within(menu).getByText("Create Project")).toBeInTheDocument();
  });

  test("opens NewProjectDialog from projects page", async () => {
    const user = userEvent.setup();
    renderDashboardApp("/projects");

    const trigger = await screen.findByRole("button", { name: /New Project/i });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Create Project", { selector: "h2" })).toBeInTheDocument();
    expect(within(dialog).getByPlaceholderText("my-app")).toBeInTheDocument();
  });

  test("opens deployment row DropdownMenu on project page", async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_URL}/projects/demo-app`, () =>
        HttpResponse.json({
          id: "p1",
          slug: "demo-app",
          productionDeploymentId: "d-prod",
          githubRepo: null,
        }),
      ),
      http.get(`${API_URL}/projects/demo-app/deployments`, () =>
        HttpResponse.json([
          {
            id: "d-2",
            version: 2,
            status: "active",
            branch: "main",
            commitSha: null,
            commitMessage: null,
            triggerType: "cli",
            failedStep: null,
            errorMessage: null,
            createdAt: 1700000000000,
            url: null,
          },
        ]),
      ),
    );

    renderDashboardApp("/projects/demo-app");

    const versionLabel = await screen.findByText("v2");
    const row = versionLabel.closest(".rounded-lg") as HTMLElement;
    const menuTrigger = within(row)
      .getAllByRole("button")
      .find((button) => button.getAttribute("aria-haspopup") === "menu");

    expect(menuTrigger).toBeDefined();
    await user.click(menuTrigger!);

    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("Promote to Production")).toBeInTheDocument();
  });

  test("navigates across sidebar routes without errors", async () => {
    const user = userEvent.setup();
    renderDashboardApp("/projects");

    await screen.findByRole("heading", { name: "Projects", level: 1 });
    const sidebar = document.querySelector('[data-sidebar="sidebar"]') as HTMLElement;
    expect(sidebar).toBeTruthy();

    const targets = [
      { link: "Database", heading: "Database" },
      { link: "Storage", heading: "Storage" },
      { link: "Cache", heading: "Cache" },
      { link: "AI", heading: "AI" },
      { link: "Settings", heading: "Settings" },
      { link: "API Keys", heading: "API Keys" },
      { link: "Projects", heading: "Projects" },
    ];

    for (const target of targets) {
      await user.click(within(sidebar).getByRole("link", { name: target.link }));
      expect(
        await screen.findByRole("heading", { name: target.heading, level: 1 }),
      ).toBeInTheDocument();
    }
  });

  test("error boundary catches runtime crashes and recovers on Try again", async () => {
    const user = userEvent.setup();
    let shouldThrow = true;

    function MaybeCrashPage() {
      if (shouldThrow) {
        throw new Error("Boom in page");
      }
      return <h1>Recovered Page</h1>;
    }

    const rootRoute = createRootRoute({
      component: () => (
        <CatchBoundary getResetKey={() => "test"} errorComponent={RouteErrorFallback}>
          <Outlet />
        </CatchBoundary>
      ),
    });

    const crashRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/crash",
      component: MaybeCrashPage,
    });

    const projectsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/projects",
      component: () => <h1>Projects</h1>,
    });

    const testRouter = createRouter({
      routeTree: rootRoute.addChildren([crashRoute, projectsRoute]),
      history: createMemoryHistory({ initialEntries: ["/crash"] }),
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(
        <ApiProvider>
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={testRouter} />
          </QueryClientProvider>
        </ApiProvider>,
      );

      expect(await screen.findByText("Something went wrong")).toBeInTheDocument();
      expect(screen.getByText("Boom in page")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Go to Projects/i })).toBeInTheDocument();

      shouldThrow = false;
      await user.click(screen.getByRole("button", { name: /Try again/i }));

      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "Recovered Page" })).toBeInTheDocument();
      });
    } finally {
      consoleSpy.mockRestore();
    }
  });

  test("authenticated layout preserves AppShell on child page crash and resets on sidebar navigation", async () => {
    const user = userEvent.setup();
    mockBrokenResource();

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      renderDashboardApp("/resources/broken");

      expect(await screen.findByText("Something went wrong")).toBeInTheDocument();

      const sidebar = document.querySelector('[data-sidebar="sidebar"]') as HTMLElement;
      expect(sidebar).toBeTruthy();
      // The header survives the crash: its breadcrumb places the page.
      const crumbs = screen.getByRole("navigation", { name: "breadcrumb" });
      expect(within(crumbs).getByRole("link", { name: "Resources" })).toBeInTheDocument();

      await user.click(within(sidebar).getByRole("link", { name: "Settings" }));

      expect(
        await screen.findByRole("heading", { name: "Settings", level: 1 }),
      ).toBeInTheDocument();
      expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  test("Go to Projects button recovers from authenticated child page error", async () => {
    const user = userEvent.setup();
    mockBrokenResource();

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      renderDashboardApp("/resources/broken");

      expect(await screen.findByText("Something went wrong")).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: /Go to Projects/i }));

      expect(
        await screen.findByRole("heading", { name: "Projects", level: 1 }),
      ).toBeInTheDocument();
      expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
