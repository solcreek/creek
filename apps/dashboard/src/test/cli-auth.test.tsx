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

function setup(port: number) {
  vi.spyOn(Route, "useSearch").mockReturnValue({ port, state: "example" });
  const create = vi.fn();
  server.use(
    http.post("http://localhost:8787/api/auth/api-key/create", () => {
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
