import { describe, test, expect, vi, afterEach, afterAll, beforeAll } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { Hono } from "hono";
import { webDeploy } from "./routes.js";
import { buildAndDeploy, updateStatus, hashIp, type WebDeployEnv } from "./build-and-deploy.js";
import { createLocalTestEnv, type LocalTestEnv } from "../../local/test-env.js";

// The repo-deploy path calls fetchCommitSha -> a REAL fetch to
// api.github.com, which made these tests flaky (network / GitHub rate
// limits, and interference with MSW's process-wide fetch interception in
// other suites). Intercept it deterministically; `onUnhandledRequest:
// "error"` ensures no test silently reaches the real network again.
const server = setupServer(
  http.get("https://api.github.com/repos/:owner/:repo/git/refs/heads/:branch", () =>
    HttpResponse.json({ object: { sha: "0123456789abcdef0123" } }),
  ),
);
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());

// --- Test Helpers ---

function createMockQueue() {
  const messages: any[] = [];
  return {
    send: vi.fn(async (message: any) => {
      messages.push(message);
    }),
    _messages: messages,
  } as unknown as Queue & { _messages: any[] };
}

const _testEnvs: LocalTestEnv[] = [];

function createEnv(overrides?: Partial<WebDeployEnv>): WebDeployEnv {
  const te = createLocalTestEnv({ applyMigrations: false });
  _testEnvs.push(te);
  return {
    BUILD_STATUS: te.env.BUILD_STATUS,
    WEB_BUILDS: createMockQueue(),
    ...overrides,
  };
}

afterEach(() => {
  server.resetHandlers();
  for (const te of _testEnvs) te.cleanup();
  _testEnvs.length = 0;
});

async function getKVStatus(env: WebDeployEnv, buildId: string) {
  const raw = await env.BUILD_STATUS.get(`build:${buildId}`);
  return raw ? JSON.parse(raw) : null;
}

// --- Route-level test app ---

function createApp(envOverrides?: Partial<WebDeployEnv>) {
  const env = createEnv(envOverrides);
  const app = new Hono<{ Bindings: WebDeployEnv }>();

  app.route("/web-deploy", webDeploy as any);

  async function req(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) {
    const init: RequestInit = {
      method,
      headers: { "Content-Type": "application/json", ...headers },
    };
    if (body) init.body = JSON.stringify(body);
    return app.request(path, init, env as any);
  }

  return { app, env, req };
}

// ============================================================================
// A. POST /web-deploy & GET /web-deploy/preflight — Sandbox disabled
// ============================================================================

describe("POST /web-deploy — sandbox disabled", () => {
  test("template deploy → 403 sandbox_disabled without touching queue or KV", async () => {
    const { req, env } = createApp();
    const res = await req("POST", "/web-deploy", { type: "template", template: "landing" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: "sandbox_disabled",
      loginUrl: "https://app.creek.dev/login",
    });
    expect((env.WEB_BUILDS as any).send).not.toHaveBeenCalled();
  });

  test("repo deploy → 403 sandbox_disabled without touching queue or KV", async () => {
    const { req, env } = createApp();
    const res = await req(
      "POST",
      "/web-deploy",
      { type: "repo", repo: "https://github.com/user/repo" },
      { Origin: "https://creek.dev" },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: "sandbox_disabled",
      loginUrl: "https://app.creek.dev/login",
    });
    expect((env.WEB_BUILDS as any).send).not.toHaveBeenCalled();
  });

  test("GET /web-deploy/preflight → 403 sandbox_disabled", async () => {
    const { req } = createApp();
    const res = await req("GET", "/web-deploy/preflight?repo=https://github.com/user/repo");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      cached: false,
      error: "sandbox_disabled",
      loginUrl: "https://app.creek.dev/login",
    });
  });
});

// ============================================================================
// D. GET /web-deploy/:buildId — Status polling
// ============================================================================

describe("GET /web-deploy/:buildId — polling", () => {
  test("unknown buildId → 404", async () => {
    const { req } = createApp();
    const res = await req("GET", "/web-deploy/nonexistent");
    expect(res.status).toBe(404);
  });

  test("known buildId → returns stored status", async () => {
    const { req, env } = createApp();
    await env.BUILD_STATUS.put(
      "build:test-123",
      JSON.stringify({ buildId: "test-123", status: "building" }),
    );
    const res = await req("GET", "/web-deploy/test-123");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ buildId: "test-123", status: "building" });
  });

  test("active status includes previewUrl", async () => {
    const { req, env } = createApp();
    await env.BUILD_STATUS.put(
      "build:test-456",
      JSON.stringify({
        buildId: "test-456",
        status: "active",
        previewUrl: "https://abc.creeksandbox.com",
        expiresAt: "2026-04-06T22:00:00Z",
      }),
    );
    const res = await req("GET", "/web-deploy/test-456");
    const json = (await res.json()) as { status: string; previewUrl: string };
    expect(json.status).toBe("active");
    expect(json.previewUrl).toBe("https://abc.creeksandbox.com");
  });
});

// ============================================================================
// E. buildAndDeploy — Enqueues to Queue
// ============================================================================

describe("buildAndDeploy — queue dispatch", () => {
  test("template → enqueues with buildId, repoUrl, path", async () => {
    const queue = createMockQueue();
    const env = createEnv({ WEB_BUILDS: queue });

    await buildAndDeploy("b-1", { type: "template", template: "landing" }, env);

    expect(queue.send).toHaveBeenCalledOnce();
    const msg = queue._messages[0];
    expect(msg.buildId).toBe("b-1");
    expect(msg.repoUrl).toBe("https://github.com/solcreek/templates");
    expect(msg.path).toBe("landing");
  });

  test("template with data → includes templateData", async () => {
    const queue = createMockQueue();
    const env = createEnv({ WEB_BUILDS: queue });

    await buildAndDeploy(
      "b-2",
      { type: "template", template: "landing", data: { title: "Hello" } },
      env,
    );

    expect(queue._messages[0].templateData).toEqual({ title: "Hello" });
  });

  test("repo → normalizes short-form to full URL", async () => {
    const queue = createMockQueue();
    const env = createEnv({ WEB_BUILDS: queue });

    await buildAndDeploy("b-3", { type: "repo", repo: "user/repo" }, env);

    expect(queue._messages[0].repoUrl).toBe("https://github.com/user/repo");
  });

  test("repo with full URL → keeps as-is", async () => {
    const queue = createMockQueue();
    const env = createEnv({ WEB_BUILDS: queue });

    await buildAndDeploy("b-4", { type: "repo", repo: "https://gitlab.com/user/repo" }, env);

    expect(queue._messages[0].repoUrl).toBe("https://gitlab.com/user/repo");
  });

  test("repo with branch → includes branch", async () => {
    const queue = createMockQueue();
    const env = createEnv({ WEB_BUILDS: queue });

    await buildAndDeploy("b-5", { type: "repo", repo: "user/repo", branch: "develop" }, env);

    expect(queue._messages[0].branch).toBe("develop");
  });
});

// ============================================================================
// G. hashIp
// ============================================================================

describe("hashIp", () => {
  test("deterministic", () => {
    expect(hashIp("1.2.3.4")).toBe(hashIp("1.2.3.4"));
  });

  test("different IPs → different hashes", () => {
    expect(hashIp("1.2.3.4")).not.toBe(hashIp("5.6.7.8"));
  });

  test("returns alphanumeric", () => {
    expect(hashIp("192.168.1.1")).toMatch(/^[a-z0-9]+$/);
  });
});

// ============================================================================
// H. updateStatus
// ============================================================================

describe("updateStatus", () => {
  test("stores JSON with buildId and updatedAt", async () => {
    const testEnv = createLocalTestEnv({ applyMigrations: false });
    try {
      const kv = testEnv.env.BUILD_STATUS;
      await updateStatus({ BUILD_STATUS: kv }, "test-1", { status: "building" });

      const raw = await kv.get("build:test-1");
      expect(raw).not.toBeNull();
      const stored = JSON.parse(raw!);
      expect(stored.buildId).toBe("test-1");
      expect(stored.status).toBe("building");
      expect(stored.updatedAt).toBeTruthy();
    } finally {
      testEnv.cleanup();
    }
  });

  test("value persists (TTL > 0)", async () => {
    const testEnv = createLocalTestEnv({ applyMigrations: false });
    try {
      const kv = testEnv.env.BUILD_STATUS;
      await updateStatus({ BUILD_STATUS: kv }, "test-2", { status: "active" });
      const raw = await kv.get("build:test-2");
      expect(raw).not.toBeNull();
      expect(JSON.parse(raw!).status).toBe("active");
    } finally {
      testEnv.cleanup();
    }
  });
});
