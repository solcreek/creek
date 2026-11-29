import { describe, expect, test } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { queryKeys } from "../lib/query-keys.js";
import { renderDashboardApp } from "./render.js";
import { server } from "./mocks/server.js";

const API_URL = "http://localhost:8787";

describe("query keys", () => {
  test("invalidating the projects prefix reaches every list of projects", async () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.projects.list(), []);
    client.setQueryData(queryKeys.projects.apps(), []);
    await client.invalidateQueries({ queryKey: queryKeys.projects.all });
    for (const key of [queryKeys.projects.list(), queryKeys.projects.apps()])
      expect(client.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true);
  });

  test("deleting a project takes it off the projects page, with the app's caching", async () => {
    // The page listed projects under ["apps"] while every create and delete
    // invalidated ["projects"]: within main.tsx's 5 s staleTime, the page went
    // on showing a project that no longer existed.
    let projects = [
      { id: "p1", slug: "doomed", framework: null, productionDeploymentId: null },
      { id: "p2", slug: "kept", framework: null, productionDeploymentId: null },
    ];
    server.use(
      http.get(`${API_URL}/projects`, () => HttpResponse.json(projects)),
      http.get(`${API_URL}/projects/doomed`, () =>
        HttpResponse.json({
          id: "p1",
          slug: "doomed",
          productionBranch: "main",
          triggers: null,
          productionDeploymentId: null,
          githubRepo: null,
        }),
      ),
      http.delete(`${API_URL}/projects/doomed`, () => {
        projects = projects.filter((p) => p.slug !== "doomed");
        return HttpResponse.json({ ok: true });
      }),
    );
    const { router } = renderDashboardApp("/projects", { cache: "app" });
    expect(await screen.findByText("doomed")).toBeInTheDocument();

    await router.navigate({ to: "/projects/$projectId/settings", params: { projectId: "doomed" } });
    await userEvent.type(await screen.findByPlaceholderText("doomed"), "doomed");
    await userEvent.click(screen.getByRole("button", { name: "Delete Project" }));

    await waitFor(() => expect(router.state.location.pathname).toBe("/projects"));
    expect(await screen.findByText("kept")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("doomed")).toBeNull());
  });
});
