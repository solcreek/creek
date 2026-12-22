import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loginCommand } from "./login.js";
import { whoamiCommand } from "./whoami.js";
import { startAuthServer } from "../utils/auth-server.js";
import { execFileSync } from "node:child_process";
import { CreekClient } from "@solcreek/sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCliConfig, writeCliConfig } from "../utils/config.js";

vi.mock("../utils/auth-server.js", () => ({ startAuthServer: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: vi.fn(),
}));

class ExitSignal extends Error {
  constructor(public code: number) {
    super(`exit:${code}`);
  }
}

describe("creek login (non-TTY)", () => {
  let stdout: string;
  let home: string;
  beforeEach(() => {
    stdout = "";
    home = mkdtempSync(join(tmpdir(), "creek-login-test-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("CREEK_API_URL", undefined);
    vi.stubEnv("CREEK_TOKEN", undefined);
    vi.clearAllMocks();
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitSignal(code ?? 0);
    }) as never);
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      stdout += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("requires explicit opt-in before starting any browser flow", async () => {
    try {
      await (loginCommand.run as (ctx: { args: Record<string, unknown> }) => Promise<unknown>)({
        args: { json: true },
      });
      throw new Error("expected process.exit");
    } catch (err) {
      if (!(err instanceof ExitSignal)) throw err;
      expect(err.code).toBe(1);
    }
    const payload = JSON.parse(stdout.slice(stdout.indexOf("{")));
    expect(payload).toMatchObject({
      ok: false,
      error: "interactive_login_unsupported",
    });
    expect(payload.login.command).toBe("creek login --browser --json");
    expect(payload.breadcrumbs[0]).toEqual(payload.login);
    expect(startAuthServer).not.toHaveBeenCalled();
  });

  it("refuses --headless without --token", async () => {
    try {
      await (loginCommand.run as (ctx: { args: Record<string, unknown> }) => Promise<unknown>)({
        args: { json: true, headless: true },
      });
      throw new Error("expected process.exit");
    } catch (err) {
      if (!(err instanceof ExitSignal)) throw err;
      expect(err.code).toBe(1);
    }
    const payload = JSON.parse(stdout.slice(stdout.indexOf("{")));
    expect(payload.error).toBe("interactive_login_unsupported");
  });

  async function run(
    command: typeof loginCommand | typeof whoamiCommand,
    args: Record<string, unknown>,
    code: number,
  ) {
    stdout = "";
    await expect(command.run!({ args: { ...args, json: true } } as never)).rejects.toMatchObject({
      code,
    });
    return JSON.parse(stdout);
  }
  const setup = () => {
    const server = {
      port: 4123,
      state: "local-state",
      close: vi.fn(),
      waitForCallback: vi.fn<() => Promise<string>>(),
    };
    vi.mocked(startAuthServer).mockResolvedValueOnce(server);
    return server;
  };

  it("offers sign-up, waits for approval, verifies and saves without printing callback data", async () => {
    const missing = await run(whoamiCommand, {}, 1);
    expect(missing.login).toMatchObject({
      requiresLocalBrowser: true,
      command: "creek login --browser --json",
      check: "creek whoami --json",
    });
    const server = setup();
    const key = "crk_sk_live_LocalSignupExampleFixture";
    server.waitForCallback.mockResolvedValue(key);
    vi.spyOn(CreekClient.prototype, "getSession").mockResolvedValue({
      user: { name: "User", email: "a@example.test" },
    } as never);
    const result = await run(loginCommand, { browser: true }, 0);
    expect(result).toMatchObject({ ok: true, saved: true, tokenSource: "config" });
    expect(execFileSync).toHaveBeenCalledOnce();
    expect(readCliConfig()).toMatchObject({ token: key, tokenApiUrl: "https://api.creek.dev" });
    expect(stdout).not.toContain(key);
    expect(stdout).not.toContain(server.state);
    expect(stdout).not.toContain("deploy");
  });

  it.each([{ headless: true }, { token: "test" }])("rejects conflicting modes %j", async (args) => {
    expect((await run(loginCommand, { ...args, browser: true }, 1)).error).toBe(
      "browser_login_unavailable",
    );
    expect(startAuthServer).not.toHaveBeenCalled();
  });
  it("never offers or starts a browser login that cannot become active", async () => {
    vi.stubEnv("CREEK_TOKEN", "");
    expect((await run(whoamiCommand, {}, 1)).login).toBeUndefined();
    expect((await run(loginCommand, { browser: true }, 1)).error).toBe("browser_login_unavailable");
    expect(startAuthServer).not.toHaveBeenCalled();
  });
  it("does not replace a sign-in saved during verification", async () => {
    const server = setup();
    server.waitForCallback.mockResolvedValue("crk_sk_live_LocalSignupExampleFixture");
    vi.spyOn(CreekClient.prototype, "getSession").mockImplementation(async () => {
      writeCliConfig({ token: "concurrent-login" });
      return { user: { name: "User", email: "a@example.test" } } as never;
    });
    expect((await run(loginCommand, { browser: true }, 1)).error).toBe("browser_login_unavailable");
    expect(readCliConfig().token).toBe("concurrent-login");
    expect(stdout).not.toContain("concurrent-login");
  });
  it.each(["browser_open_failed", "login_timeout", "browser_login_failed"])(
    "closes the listener on %s",
    async (error) => {
      const server = setup();
      if (error === "browser_open_failed")
        vi.mocked(execFileSync).mockImplementationOnce(() => {
          throw new Error("no display");
        });
      else
        server.waitForCallback.mockRejectedValue(
          new Error(error === "login_timeout" ? "Login timed out after 2 minutes" : "Failed"),
        );
      expect((await run(loginCommand, { browser: true }, 1)).error).toBe(error);
      expect(server.close).toHaveBeenCalledOnce();
      expect(readCliConfig().token).toBeUndefined();
    },
  );
});
