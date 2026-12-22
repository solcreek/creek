import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import consola from "consola";
import * as output from "../utils/output.js";
import { loginCommand } from "./login.js";
import { whoamiCommand } from "./whoami.js";
import { startAuthServer } from "../utils/auth-server.js";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { CreekClient } from "@solcreek/sdk";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCliConfig, writeCliConfig } from "../utils/config.js";

vi.mock("../utils/auth-server.js", () => ({ startAuthServer: vi.fn() }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, rmdirSync: vi.fn(fs.rmdirSync) };
});
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn(),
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
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CREEK_API_URL", undefined);
    vi.stubEnv("CREEK_TOKEN", undefined);
    vi.clearAllMocks();
    vi.mocked(spawn).mockImplementation(
      () => Object.assign(new EventEmitter(), { unref: vi.fn() }) as never,
    );
    vi.spyOn(CreekClient.prototype, "revokeApiKeySelf").mockResolvedValue({
      revoked: true,
      id: "fresh",
    });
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
      expiresAt: Date.now() + 120000,
      state: "local-state",
      close: vi.fn(),
      waitForCallback: vi.fn(() => new Promise<string>(() => {})),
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
    expect(spawn).toHaveBeenCalledOnce();
    expect(CreekClient.prototype.revokeApiKeySelf).not.toHaveBeenCalled();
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
  it.each(['{"token":"private-fixture",', "null", "[]", '{"token":123}', '{"apiUrl":false}'])(
    "refuses a malformed config without disclosing or replacing it (%#)",
    async (contents) => {
      const path = join(home, ".creek", "config.json");
      mkdirSync(join(home, ".creek"));
      writeFileSync(path, contents);
      const account = await run(whoamiCommand, {}, 1);
      expect(account).toMatchObject({ error: "cli_config_unreadable", authenticated: false });
      expect(account.login).toBeUndefined();
      expect(stdout).not.toContain("private-fixture");
      for (const args of [{}, { browser: true }]) {
        const result = await run(loginCommand, args, 1);
        expect(result.error).toBe("cli_config_unreadable");
        expect(result.login).toBeUndefined();
        expect(stdout).not.toContain("private-fixture");
      }
      expect(startAuthServer).not.toHaveBeenCalled();
      expect(readFileSync(path, "utf8")).toBe(contents);
    },
  );

  it("distinguishes an unreadable file from a missing config even with an API override", async () => {
    mkdirSync(join(home, ".creek", "config.json"), { recursive: true });
    vi.stubEnv("CREEK_API_URL", "https://api.creek.dev");
    expect((await run(whoamiCommand, {}, 1)).error).toBe("cli_config_unreadable");
    expect((await run(loginCommand, { browser: true }, 1)).error).toBe("cli_config_unreadable");
    expect(startAuthServer).not.toHaveBeenCalled();
  });

  it("preserves a config that becomes malformed during verification and discards only the new key", async () => {
    const path = join(home, ".creek", "config.json");
    const original = '{"token":"private-fixture",';
    writeCliConfig({ apiUrl: "https://api.creek.dev" });
    setup().waitForCallback.mockResolvedValue("crk_sk_live_Fixture");
    vi.spyOn(CreekClient.prototype, "getSession").mockImplementation(async () => {
      writeFileSync(path, original);
      return { user: { name: "User", email: "a@example.test" } } as never;
    });
    expect((await run(loginCommand, { browser: true }, 1)).cleanup).toBe("revoked");
    expect(CreekClient.prototype.revokeApiKeySelf).toHaveBeenCalledOnce();
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(stdout).not.toContain("private-fixture");
  });

  it("pins the issuer for equivalent Cloud URLs while the opener stays attached", async () => {
    vi.stubEnv("CREEK_API_URL", "https://api.creek.dev:443/");
    expect((await run(whoamiCommand, {}, 1)).login.command).toBe("creek login --browser --json");
    const server = setup();
    server.waitForCallback.mockResolvedValue("crk_sk_live_Fixture");
    const session = vi.spyOn(CreekClient.prototype, "getSession").mockResolvedValue({
      user: { name: "User", email: "a@example.test" },
    } as never);
    await run(loginCommand, { browser: true }, 0);
    expect(vi.mocked(spawn).mock.calls[0][1]).toContain(
      `https://app.creek.dev/cli-auth?port=4123&state=local-state&expiresAt=${server.expiresAt}`,
    );
    expect(session.mock.contexts[0]).toMatchObject({ baseUrl: "https://api.creek.dev" });
    expect(readCliConfig().tokenApiUrl).toBe("https://api.creek.dev");
  });

  it("keeps the Cloud dashboard and revocation target pinned if the API changes during startup", async () => {
    const server = setup();
    server.waitForCallback.mockResolvedValue("crk_sk_live_Fixture");
    vi.mocked(startAuthServer)
      .mockReset()
      .mockImplementationOnce(async () => {
        writeCliConfig({ apiUrl: "https://other.example.test" });
        return server;
      });
    const verify = vi.spyOn(CreekClient.prototype, "getSession").mockResolvedValue(null);
    const result = await run(loginCommand, { browser: true }, 1);
    expect(result).toMatchObject({ error: "browser_login_unavailable", cleanup: "revoked" });
    expect(vi.mocked(spawn).mock.calls[0][1]).toContainEqual(
      expect.stringMatching(/^https:\/\/app\.creek\.dev\/cli-auth\?/),
    );
    expect(verify).not.toHaveBeenCalled();
    expect(vi.mocked(CreekClient.prototype.revokeApiKeySelf).mock.contexts[0]).toMatchObject({
      baseUrl: "https://api.creek.dev",
      token: "crk_sk_live_Fixture",
    });
    expect(readCliConfig()).toEqual({ apiUrl: "https://other.example.test" });
  });

  it("reports unconfirmed cleanup without disclosing callback data on a network failure", async () => {
    const server = setup();
    const key = "crk_sk_live_Fixture";
    server.waitForCallback.mockResolvedValue(key);
    vi.spyOn(CreekClient.prototype, "getSession").mockRejectedValue(new Error(key));
    vi.mocked(CreekClient.prototype.revokeApiKeySelf).mockRejectedValue(new Error(key));
    const result = await run(loginCommand, { browser: true }, 1);
    expect(result).toMatchObject({ error: "browser_login_failed", cleanup: "unconfirmed" });
    expect(result.message).toContain("https://app.creek.dev/api-keys");
    expect(stdout).not.toContain(key);
    expect(readCliConfig().token).toBeUndefined();
  });

  it("revokes a refused callback key without revoking user-supplied tokens", async () => {
    setup().waitForCallback.mockResolvedValue("crk_sk_live_Fixture");
    vi.spyOn(CreekClient.prototype, "getSession").mockResolvedValue(null);
    expect((await run(loginCommand, { browser: true }, 1)).cleanup).toBe("revoked");
    await run(loginCommand, { token: "crk_sk_live_Existing" }, 1);
    expect(CreekClient.prototype.revokeApiKeySelf).toHaveBeenCalledOnce();
  });

  it("preserves a dangling symlink even if it appears during a locked update", async () => {
    const path = join(home, ".creek", "config.json");
    expect(() =>
      writeCliConfig(() => {
        symlinkSync(join(home, "managed.json"), path);
        return { token: "fixture" };
      }),
    ).toThrow(/config.json/);
    expect((await run(loginCommand, { browser: true }, 1)).error).toBe("cli_config_unreadable");
    expect(startAuthServer).not.toHaveBeenCalled();
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
  });

  it("keeps a committed browser key when releasing the writer lock fails", async () => {
    const key = "crk_sk_live_LocalSignupExampleFixture";
    setup().waitForCallback.mockResolvedValue(key);
    vi.spyOn(CreekClient.prototype, "getSession").mockResolvedValue({
      user: { name: "User", email: "a@example.test" },
    } as never);
    vi.mocked(rmdirSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("cannot remove writer directory"), { code: "EACCES" });
    });

    const result = await run(loginCommand, { browser: true }, 0);
    expect(result).toMatchObject({ ok: true, saved: true, tokenSource: "config" });
    expect(CreekClient.prototype.revokeApiKeySelf).not.toHaveBeenCalled();
    expect(readCliConfig()).toMatchObject({ token: key, tokenApiUrl: "https://api.creek.dev" });
    expect(stdout).not.toContain(key);
    const lock = join(home, ".creek", "config-writer");
    expect(rmdirSync).toHaveBeenCalledWith(lock);
    expect(readdirSync(lock)).toEqual([]);
    expect(writeCliConfig({ token: "later" })).toBe(true);
    expect(readCliConfig().token).toBe("later");
  });

  it("serializes competing writers and preserves the committed config if the update fails", () => {
    writeCliConfig({ token: "initial" });
    expect(() =>
      writeCliConfig(() => {
        writeCliConfig({ token: "competing" });
        return { token: "unused" };
      }),
    ).toThrow(/EEXIST/);
    expect(readCliConfig()).toEqual({ token: "initial" });
    writeCliConfig({ token: "later" });
    expect(readCliConfig()).toEqual({ token: "later" });
  });

  it("reclaims only an abandoned writer and rechecks the current config", () => {
    writeCliConfig({ token: "committed" });
    const lock = join(home, ".creek", "config-writer");
    mkdirSync(lock);
    writeFileSync(join(lock, "writer-12345-abandoned"), "partial");
    const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      expect([pid, signal]).toEqual([12345, 0]);
      throw Object.assign(new Error("not alive"), { code: "ESRCH" });
    });
    writeCliConfig(() => ({ ...readCliConfig(), apiUrl: "https://test.example" }));
    expect(probe).toHaveBeenCalledOnce();
    expect(readCliConfig()).toEqual({ token: "committed", apiUrl: "https://test.example" });
    mkdirSync(lock);
    writeFileSync(join(lock, "writer-12345-unknown"), "");
    probe.mockImplementation(() => {
      throw Object.assign(new Error(), { code: "EPERM" });
    });
    expect(() => writeCliConfig({ token: "unwanted" })).toThrow(/locked/);
    expect(readCliConfig().token).toBe("committed");
  });

  it("uses independent deadlines when both verification and cleanup stall", async () => {
    setup().waitForCallback.mockResolvedValue("crk_sk_live_Fixture");
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => AbortSignal.abort(new Error("timed out")));
    const stall = async (signal?: AbortSignal): Promise<never> => {
      signal?.throwIfAborted();
      throw new Error("missing signal");
    };
    const verify = vi.spyOn(CreekClient.prototype, "getSession").mockImplementation(stall);
    const revoke = vi.mocked(CreekClient.prototype.revokeApiKeySelf).mockImplementation(stall);
    const result = await run(loginCommand, { browser: true }, 1);
    expect(result.cleanup).toBe("unconfirmed");
    expect(timeout.mock.calls).toEqual([[15000], [15000]]);
    expect(verify).toHaveBeenCalledWith(timeout.mock.results[0].value);
    expect(revoke).toHaveBeenCalledWith(timeout.mock.results[1].value);
    expect(readCliConfig().token).toBeUndefined();
  });

  it("does not replace a sign-in saved during verification", async () => {
    const server = setup();
    server.waitForCallback.mockResolvedValue("crk_sk_live_LocalSignupExampleFixture");
    vi.spyOn(CreekClient.prototype, "getSession").mockImplementation(async () => {
      writeCliConfig({ token: "concurrent-login" });
      return { user: { name: "User", email: "a@example.test" } } as never;
    });
    expect((await run(loginCommand, { browser: true }, 1)).error).toBe("browser_login_unavailable");
    expect(CreekClient.prototype.revokeApiKeySelf).toHaveBeenCalledOnce();
    expect(readCliConfig().token).toBe("concurrent-login");
    expect(stdout).not.toContain("concurrent-login");
  });
  it("reports listener diagnostics and the headless fallback in a terminal", async () => {
    vi.spyOn(output, "resolveJsonMode").mockReturnValue(false);
    const error = vi.spyOn(consola, "error").mockImplementation(() => {});
    const info = vi.spyOn(consola, "info").mockImplementation(() => {});
    vi.mocked(startAuthServer).mockRejectedValueOnce(new Error("Local listener unavailable"));
    await expect(loginCommand.run!({ args: { browser: true } } as never)).rejects.toMatchObject({
      code: 1,
    });
    expect(error).toHaveBeenCalledWith("Local listener unavailable");
    expect(info).toHaveBeenCalledWith(expect.stringContaining("creek login --headless"));
  });

  it("warns a terminal user when a callback timeout leaves cleanup uncertain", async () => {
    vi.spyOn(output, "resolveJsonMode").mockReturnValue(false);
    vi.spyOn(consola, "error").mockImplementation(() => {});
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    setup().waitForCallback.mockRejectedValue(new Error("Login timed out after 2 minutes"));
    await expect(loginCommand.run!({ args: { browser: true } } as never)).rejects.toMatchObject({
      code: 1,
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("https://app.creek.dev/api-keys"));
    expect(CreekClient.prototype.revokeApiKeySelf).not.toHaveBeenCalled();
  });

  it.each(["browser_open_failed", "login_timeout", "browser_login_failed"])(
    "closes the listener on %s",
    async (error) => {
      const server = setup();
      if (error === "browser_open_failed")
        vi.mocked(spawn).mockImplementationOnce(() => {
          const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
          queueMicrotask(() => child.emit("error", new Error("no display")));
          return child as never;
        });
      else
        server.waitForCallback.mockRejectedValue(
          new Error(error === "login_timeout" ? "Login timed out after 2 minutes" : "Failed"),
        );
      const result = await run(loginCommand, { browser: true }, 1);
      expect(result.error).toBe(error);
      if (error === "login_timeout") {
        expect(result.cleanup).toBe("unconfirmed");
        expect(result.message).toContain("https://app.creek.dev/api-keys");
      }
      expect(server.close).toHaveBeenCalledOnce();
      expect(readCliConfig().token).toBeUndefined();
    },
  );
});
