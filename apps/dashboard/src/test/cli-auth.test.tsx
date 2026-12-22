import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ComponentType } from "react";
import { http, HttpResponse } from "msw";
import { server } from "./mocks/server";
import { renderDashboardApp } from "./render";
import { Route } from "@/routes/cli-auth";
import { openCliTab } from "@/lib/cli-connection";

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
    http.get(
      local + "/ready",
      ({ request }) =>
        new HttpResponse(null, {
          status: new URL(request.url).searchParams.get("state") === state ? 204 : 403,
        }),
    ),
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

it.each(["user-2", undefined])(
  "withholds and revokes a key for an unapproved owner (%s)",
  async (referenceId) => {
    setup(4567);
    const delivered = vi.fn();
    const revoked = vi.fn();
    server.use(
      http.post(api + "/create", () =>
        HttpResponse.json({ id: "switched", key: "fixture", referenceId }),
      ),
      http.post(local + "/callback", () => {
        delivered();
        return new HttpResponse(null, { status: 204 });
      }),
      http.post(api + "/delete", async ({ request }) => {
        revoked(await request.json());
        return HttpResponse.json({ success: true });
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Connect Creek CLI" }));
    expect(await screen.findByText(/does not match the approved account/)).toHaveTextContent(
      "unused key was revoked",
    );
    expect(revoked).toHaveBeenCalledExactlyOnceWith({ keyId: "switched" });
    expect(delivered).not.toHaveBeenCalled();
  },
);

it("requires an explicit tab handoff and stops if the popup was blocked", async () => {
  const create = setup(4567);
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  server.use(http.get(local + "/ready", () => HttpResponse.error()));
  fireEvent.click(await screen.findByRole("button", { name: "Connect Creek CLI" }));
  const fallback = await screen.findByRole("button", { name: "Open local CLI tab" });
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(fallback);
  expect(await screen.findByText(/Check the terminal/)).toBeInTheDocument();
  expect(open).toHaveBeenCalledWith(local + "/connect?state=" + state, "_blank");
  expect(create).not.toHaveBeenCalled();
});

it("waits for the matching CLI tab and delivery receipt", async () => {
  const tab = { close: vi.fn() } as unknown as Window;
  vi.spyOn(window, "open").mockReturnValue(tab);
  const pending = openCliTab(local, state);
  const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: vi.fn() };
  const send = (origin: string, source: Window, data: string, channel: typeof port) => {
    window.dispatchEvent(
      Object.assign(new Event("message"), { origin, source, data, ports: [channel] }),
    );
  };
  const other = { ...port, postMessage: vi.fn() };
  send("https://other.example", tab, state, other);
  send(local, window, state, other);
  send(local, tab, "different", other);
  send(local, tab, state, port);
  const connection = await pending;
  const receipt = connection.send("fixture");
  expect(other.postMessage).not.toHaveBeenCalled();
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith("fixture");
  port.onmessage({ data: true });
  await receipt;
  connection.close();
  expect(port.close).toHaveBeenCalledOnce();
  expect(tab.close).toHaveBeenCalledOnce();
});

it("requires explicit older CLI consent before issuing a key without expiresAt", async () => {
  const create = setup(4567, null);
  const ready = vi.fn();
  server.use(
    http.get(local + "/ready", () => {
      ready();
      return new HttpResponse(null, { status: 404 });
    }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Connect Creek CLI" }));
  const confirm = await screen.findByRole("button", { name: "Continue with older CLI" });
  expect(screen.getByText(/cannot verify/i)).toHaveTextContent(/key in the URL/i);
  expect(ready).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  expect(await screen.findByText(/Failed to create API key/)).toBeInTheDocument();
  expect(create).toHaveBeenCalledOnce();
  expect(ready).not.toHaveBeenCalled();
});

it("resets the older CLI confirmation when the login request changes", async () => {
  const search = vi.spyOn(Route, "useSearch");
  search.mockReturnValue({ port: 4567, state, expiresAt: undefined });
  const page = render(<Page />);
  fireEvent.click(await screen.findByRole("button", { name: "Connect Creek CLI" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("localhost:4567");
  search.mockReturnValue({ port: 6789, state, expiresAt: undefined });
  page.rerender(<Page />);
  expect(await screen.findByRole("button", { name: "Connect Creek CLI" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Continue with older CLI" })).not.toBeInTheDocument();
});

it.each(["received", "lost response", "unexpected status"])(
  "handles the CLI callback (%s)",
  async (outcome) => {
    setup(4567);
    const delivered = vi.fn();
    const revoked = vi.fn();
    server.use(
      http.post(api + "/create", () =>
        HttpResponse.json({ id: "new-key", key: "fixture+key", referenceId: "user-1" }),
      ),
      http.post(local + "/callback", async ({ request }) => {
        const url = new URL(request.url);
        delivered(
          url.searchParams.get("state"),
          url.searchParams.has("key"),
          new URLSearchParams(await request.text()).get("key"),
        );
        return outcome === "lost response"
          ? HttpResponse.error()
          : new HttpResponse(null, { status: outcome === "received" ? 204 : 500 });
      }),
      http.post(api + "/delete", async ({ request }) => {
        revoked(await request.json());
        return HttpResponse.json({ success: true });
      }),
    );
    const button = await screen.findByRole("button", { name: "Connect Creek CLI" });
    fireEvent.click(button);
    fireEvent.click(button);
    if (outcome === "received") {
      expect(await screen.findByText(/Check your terminal/)).toBeInTheDocument();
    } else {
      expect(await screen.findByText(/could not confirm delivery/i)).toHaveTextContent(
        /creek whoami --json/,
      );
      expect(screen.getByRole("link", { name: "Review API Keys" })).toHaveAttribute(
        "href",
        "/api-keys",
      );
      expect(screen.getByText(/^CLI \(.*Z\)$/)).toBeInTheDocument();
      expect(screen.queryByText(/fixture\+key/)).not.toBeInTheDocument();
    }
    expect(delivered).toHaveBeenCalledExactlyOnceWith(state, false, "fixture+key");
    expect(revoked).not.toHaveBeenCalled();
  },
);

it("leaves the key intact if the local tab cannot confirm receipt", async () => {
  setup(4567);
  const tab = { close: vi.fn() } as unknown as Window;
  vi.spyOn(window, "open").mockReturnValue(tab);
  const revoked = vi.fn();
  server.use(
    http.get(local + "/ready", () => HttpResponse.error()),
    http.post(api + "/create", () =>
      HttpResponse.json({ id: "tab-key", key: "fixture", referenceId: "user-1" }),
    ),
    http.post(api + "/delete", () => {
      revoked();
      return HttpResponse.json({ success: true });
    }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Connect Creek CLI" }));
  fireEvent.click(await screen.findByRole("button", { name: "Open local CLI tab" }));
  const port = {
    postMessage: vi.fn(() => port.onmessage({ data: false })),
    close: vi.fn(),
    onmessage: vi.fn(),
  };
  window.dispatchEvent(
    Object.assign(new Event("message"), { origin: local, source: tab, data: state, ports: [port] }),
  );
  expect(await screen.findByText(/could not confirm delivery/i)).toBeInTheDocument();
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith("fixture");
  expect(revoked).not.toHaveBeenCalled();
  expect(tab.close).toHaveBeenCalledOnce();
});

it("reports unconfirmed cleanup for a rejected key before delivery", async () => {
  setup(4567);
  const revoked = vi.fn();
  server.use(
    http.post(api + "/create", () =>
      HttpResponse.json({ id: "other", key: "fixture", referenceId: "other-user" }),
    ),
    http.post(api + "/delete", async ({ request }) => {
      revoked(await request.json());
      return HttpResponse.json({}, { status: 500 });
    }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Connect Creek CLI" }));
  expect(await screen.findByText(/does not match the approved account/)).toHaveTextContent(
    /revoke any unused CLI key/,
  );
  expect(revoked).toHaveBeenCalledExactlyOnceWith({ keyId: "other" });
});
