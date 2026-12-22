import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ComponentType } from "react";
import { http, HttpResponse } from "msw";
import { server } from "./mocks/server";
import { renderDashboardApp } from "./render";
import { Route } from "@/routes/cli-auth";

const Page = Route.options.component as ComponentType;
afterEach(() => vi.restoreAllMocks());

it("keeps the CLI handoff visible while switching to signup", async () => {
  renderDashboardApp("/login?redirect=%2Fcli-auth%3Fport%3D4567%26state%3Dexample");
  expect(await screen.findByRole("heading", { name: "Connect Creek CLI" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Sign up" }));
  expect(screen.getByRole("button", { name: "Create account" })).toBeInTheDocument();
  expect(screen.getByText(/Keep your password and keys out of chat/)).toBeInTheDocument();
});

const state = "a".repeat(32);
const local = "http://localhost:4567";
const api = "http://localhost:8787/api/auth/api-key";
function setup(port: number, expiresAt: number | null = Date.now() + 120_000) {
  vi.spyOn(Route, "useSearch").mockReturnValue({ port, state, expiresAt: expiresAt ?? undefined });
  const create = vi.fn();
  server.use(
    http.get(local + "/ready", () => HttpResponse.text(state)),
    http.post(api + "/create", () => {
      create();
      return HttpResponse.json({ error: "failed" }, { status: 400 });
    }),
  );
  render(<Page />);
  return create;
}

it("shows the current account and waits for consent before issuing a CLI key", async () => {
  const create = setup(4567);
  expect(await screen.findByText("test@creek.dev")).toBeInTheDocument();
  expect(create).not.toHaveBeenCalled();
  expect(screen.getByText(/deploy to production and delete projects/)).toHaveTextContent(
    /platform admin access/,
  );
  fireEvent.click(screen.getByRole("button", { name: "Connect Creek CLI" }));
  expect(await screen.findByText(/Failed to create API key/)).toBeInTheDocument();
  expect(create).toHaveBeenCalledOnce();
});
it("does not offer access without a valid CLI request", async () => {
  const create = setup(0);
  expect(await screen.findByText(/Missing port/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Connect Creek CLI" })).not.toBeInTheDocument();
  expect(create).not.toHaveBeenCalled();
});

it("does not create a key for an expired request", async () => {
  const create = setup(4567, Date.now() - 1);
  expect(await screen.findByText(/CLI request expired/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Connect Creek CLI" })).not.toBeInTheDocument();
  expect(create).not.toHaveBeenCalled();
});

it.each(["offline", "different request"])("refuses an inactive listener (%s)", async (reason) => {
  const create = setup(4567);
  server.use(
    http.get(local + "/ready", () =>
      reason === "offline" ? HttpResponse.error() : HttpResponse.text("other"),
    ),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Connect Creek CLI" }));
  expect(await screen.findByText(/Cannot reach|Could not confirm/)).toBeInTheDocument();
  expect(create).not.toHaveBeenCalled();
});

it("cleans up if an older GET-only CLI closes while the key is being created", async () => {
  setup(4567, null);
  const revoked = vi.fn();
  server.use(
    http.get(local + "/ready", () => new HttpResponse(null, { status: 404 })),
    http.post(api + "/create", () => HttpResponse.json({ id: "legacy", key: "fixture" })),
    http.get(local + "/callback", () => HttpResponse.error()),
    http.post(api + "/delete", async ({ request }) => {
      revoked(await request.json());
      return HttpResponse.json({ success: true });
    }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Connect Creek CLI" }));
  expect(await screen.findByText(/unused key was revoked/)).toBeInTheDocument();
  expect(revoked).toHaveBeenCalledExactlyOnceWith({ keyId: "legacy" });
});

it.each(["received", "failed", "unconfirmed"])("handles the CLI callback (%s)", async (outcome) => {
  setup(4567);
  const delivered = vi.fn();
  const revoked = vi.fn();
  server.use(
    http.post(api + "/create", () => HttpResponse.json({ id: "new-key", key: "fixture+key" })),
    http.post(local + "/callback", async ({ request }) => {
      const url = new URL(request.url);
      delivered(
        url.searchParams.get("state"),
        url.searchParams.has("key"),
        new URLSearchParams(await request.text()).get("key"),
      );
      return outcome === "received"
        ? new HttpResponse(null, { status: 204 })
        : HttpResponse.error();
    }),
    http.post(api + "/delete", async ({ request }) => {
      revoked(await request.json());
      return outcome === "unconfirmed"
        ? HttpResponse.json({}, { status: 500 })
        : HttpResponse.json({ success: true });
    }),
  );
  const button = await screen.findByRole("button", { name: "Connect Creek CLI" });
  fireEvent.click(button);
  fireEvent.click(button);
  const expected =
    outcome === "received"
      ? /Check your terminal/
      : outcome === "failed"
        ? /unused key was revoked/
        : /revoke any unused CLI key/;
  expect(await screen.findByText(expected)).toBeInTheDocument();
  expect(delivered).toHaveBeenCalledExactlyOnceWith(state, false, "fixture+key");
  if (outcome === "received") expect(revoked).not.toHaveBeenCalled();
  else expect(revoked).toHaveBeenCalledExactlyOnceWith({ keyId: "new-key" });
});
