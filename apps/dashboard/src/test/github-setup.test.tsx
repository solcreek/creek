import { describe, test, expect } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { renderDashboardApp } from "./render.js";
import { server } from "./mocks/server.js";

const API_URL = "http://localhost:8787";

describe("GitHub setup confirmation", () => {
  test("waits for explicit confirmation before calling /claim with state", async () => {
    const claimPayloads: Array<Record<string, unknown>> = [];
    let isClaimed = false;

    server.use(
      http.get(`${API_URL}/github/installations`, () => {
        return HttpResponse.json(isClaimed ? [{ id: 42, accountLogin: "acme" }] : []);
      }),
      http.post(`${API_URL}/github/installations/42/claim`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        claimPayloads.push(body);
        isClaimed = true;
        return HttpResponse.json({ ok: true });
      }),
      http.get(`${API_URL}/github/installations/42/repos`, () => {
        return HttpResponse.json([
          {
            name: "demo-app",
            full_name: "acme/demo-app",
            private: true,
            default_branch: "main",
            language: "TypeScript",
            pushed_at: new Date().toISOString(),
            scan: null,
          },
        ]);
      }),
    );

    renderDashboardApp("/github/setup?installation_id=42&state=tok123");

    const confirmBtn = await screen.findByRole("button", { name: "Confirm & Connect" });
    expect(claimPayloads).toHaveLength(0);

    await userEvent.click(confirmBtn);

    await waitFor(() => {
      expect(claimPayloads).toEqual([{ state: "tok123" }]);
    });

    expect(await screen.findByText("demo-app")).toBeInTheDocument();
  });

  test("requires setup state token before permitting claim", async () => {
    let claimCalls = 0;

    server.use(
      http.get(`${API_URL}/github/installations`, () => {
        return HttpResponse.json([]);
      }),
      http.post(`${API_URL}/github/installations/42/claim`, () => {
        claimCalls++;
        return HttpResponse.json({ ok: true });
      }),
    );

    renderDashboardApp("/github/setup?installation_id=42");

    expect(await screen.findByText("Confirmation Token Required")).toBeInTheDocument();
    expect(claimCalls).toBe(0);
    expect(screen.queryByRole("button", { name: "Confirm & Connect" })).toBeNull();
  });

  test("offers GitHub account link when /claim reports github_account_required", async () => {
    server.use(
      http.get(`${API_URL}/github/installations`, () => {
        return HttpResponse.json([]);
      }),
      http.post(`${API_URL}/github/installations/42/claim`, () => {
        return HttpResponse.json(
          {
            error: "github_account_required",
            message: "Link your GitHub account to complete installation setup",
          },
          { status: 403 },
        );
      }),
    );

    renderDashboardApp("/github/setup?installation_id=42&state=tok123");

    await userEvent.click(await screen.findByRole("button", { name: "Confirm & Connect" }));

    expect(await screen.findByRole("button", { name: "Link GitHub Account" })).toBeInTheDocument();
  });

  test("navigates to returnTo path after confirming installation setup", async () => {
    server.use(
      http.get(`${API_URL}/github/installations`, () => {
        return HttpResponse.json([]);
      }),
      http.post(`${API_URL}/github/installations/42/claim`, () => {
        return HttpResponse.json({ ok: true, returnTo: "/projects/my-app/settings" });
      }),
    );

    const { router } = renderDashboardApp("/github/setup?installation_id=42&state=tok123");

    await userEvent.click(await screen.findByRole("button", { name: "Confirm & Connect" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/projects/my-app/settings");
    });
  });

  test("shows link error feedback when returned in setup search params", async () => {
    server.use(
      http.get(`${API_URL}/github/installations`, () => {
        return HttpResponse.json([]);
      }),
    );

    renderDashboardApp("/github/setup?installation_id=42&state=tok123&error=email_doesn%27t_match");

    expect(
      await screen.findByText(
        "Your GitHub primary email must match your Creek account email to link.",
      ),
    ).toBeInTheDocument();
  });
});
