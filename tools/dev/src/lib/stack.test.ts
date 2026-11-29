import assert from "node:assert/strict";
import { afterEach, describe, test } from "vitest";
import { cliEnv } from "./stack.ts";

const saved = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

describe("cliEnv", () => {
  test("drops every CREEK* variable the caller has, then sets the run's own", () => {
    Object.assign(process.env, {
      CREEK_TOKEN: "crk_real_key",
      CREEKD_URL: "https://remote.example",
      CREEKD_TOKEN: "remote-token",
      CREEKCTL_SERVER: "https://remote.example",
      CREEKCTL_TOKEN: "remote-token",
      CREEK_HOSTS_PATH: "/somewhere/hosts.json",
      KEEP_ME: "yes",
    });
    const env = cliEnv("/run/home", "http://localhost:1234", "crk_local_key");
    assert.deepEqual(
      Object.keys(env)
        .filter((k) => k.startsWith("CREEK"))
        .sort(),
      ["CREEK_API_URL", "CREEK_SANDBOX_API_URL", "CREEK_TOKEN"],
    );
    assert.equal(env.CREEK_TOKEN, "crk_local_key");
    assert.equal(env.CREEK_API_URL, "http://localhost:1234");
    assert.equal(env.HOME, "/run/home");
    assert.equal(env.KEEP_ME, "yes");
  });

  test("a run without an account gets an empty CREEK_TOKEN, never the caller's", () => {
    process.env.CREEK_TOKEN = "crk_real_key";
    assert.equal(cliEnv("/run/home", "http://localhost:1234", "").CREEK_TOKEN, "");
  });
});
