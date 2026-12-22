import { describe, test, expect } from "vitest";
import { randomBytes } from "node:crypto";

describe("auth-server state generation", () => {
  test("randomBytes generates unique 32-char hex strings", () => {
    const a = randomBytes(16).toString("hex");
    const b = randomBytes(16).toString("hex");

    expect(a).toHaveLength(32);
    expect(b).toHaveLength(32);
    expect(a).not.toBe(b);
  });
});

// Full auth-server tests require loopback TCP. Some sandboxed
// environments (certain CI runners, Claude Code's tool sandbox)
// block even localhost binds — gate on TEST_NETWORK so default
// `pnpm test` stays green, and real dev/CI runs the tests.
describe.skipIf(!process.env.TEST_NETWORK)("auth-server loopback", () => {
  test("starts, receives callback, validates state", async () => {
    const { startAuthServer } = await import("./auth-server.js");
    const { port, state, waitForCallback, close } = await startAuthServer();

    try {
      expect(port).toBeGreaterThan(0);

      const res = await fetch(`http://localhost:${port}/callback?key=creek_test&state=${state}`);
      expect(res.status).toBe(200);

      const key = await waitForCallback();
      expect(key).toBe("creek_test");
    } finally {
      close();
    }
  });

  test("confirms readiness for the dashboard and acknowledges a POST only for its own request", async () => {
    const { startAuthServer } = await import("./auth-server.js");
    const { port, state, expiresAt, waitForCallback, close } = await startAuthServer();
    const url = `http://localhost:${port}`;
    const headers = { Origin: "https://app.creek.dev" };
    try {
      expect(expiresAt).toBeGreaterThan(Date.now());
      expect(
        (
          await fetch(url + "/ready?state=" + state, {
            headers: { Origin: "https://other.example" },
          })
        ).status,
      ).toBe(403);
      for (const path of ["/ready", "/ready?state=wrong", "/connect", "/connect?state=wrong"]) {
        const result = await fetch(url + path, { headers });
        expect(result.status).toBe(403);
        expect(await result.text()).not.toContain(state);
      }
      const ready = await fetch(url + "/ready?state=" + state, { headers });
      expect(ready.status).toBe(204);
      expect(ready.headers.get("access-control-allow-origin")).toBe(headers.Origin);
      expect(await ready.text()).toBe("");
      const opts = { method: "POST", headers, body: new URLSearchParams({ key: "local+fixture" }) };
      expect((await fetch(url + "/callback?state=wrong", opts)).status).toBe(403);
      const result = await fetch(url + "/callback?state=" + state, opts);
      expect(result.status).toBe(204);
      expect(await waitForCallback()).toBe("local+fixture");
    } finally {
      close();
    }
  });

  test("serves the local tab only with state and accepts its same-origin delivery", async () => {
    const { startAuthServer } = await import("./auth-server.js");
    const { port, state, waitForCallback, close } = await startAuthServer();
    const url = `http://localhost:${port}`;
    try {
      const tab = await fetch(url + "/connect?state=" + state);
      expect(tab.status).toBe(200);
      expect(tab.headers.get("referrer-policy")).toBe("no-referrer");
      expect(await tab.text()).toContain("https://app.creek.dev");
      const result = await fetch(url + "/callback?state=" + state, {
        method: "POST",
        headers: { Origin: url },
        body: new URLSearchParams({ key: "fixture" }),
      });
      expect(result.status).toBe(204);
      expect(await waitForCallback()).toBe("fixture");
    } finally {
      close();
    }
  });

  test("rejects callback with mismatched state", async () => {
    const { startAuthServer } = await import("./auth-server.js");
    const { port, waitForCallback, close } = await startAuthServer();

    // Observe the rejection to prevent unhandled-rejection warning —
    // state mismatch rejects the waitForCallback promise.
    const observed = waitForCallback().catch((err) => err);

    try {
      const res = await fetch(`http://localhost:${port}/callback?key=creek_test&state=wrong`);
      expect(res.status).toBe(400);

      const err = await observed;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/state mismatch/i);
    } finally {
      close();
    }
  });
});
