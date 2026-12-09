import { describe, test, expect, vi } from "vitest";
import app from "./index.js";

function createMockKV(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const get = vi.fn(async (key: string) => store.get(key) ?? null);
  const put = vi.fn(async (key: string, value: string) => {
    store.set(key, value);
  });
  return {
    get,
    put,
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    list: vi.fn(async () => ({ keys: [], list_complete: true, cacheStatus: null })),
  } as unknown as KVNamespace & {
    get: ReturnType<typeof vi.fn>;
    put: ReturnType<typeof vi.fn>;
  };
}

function createMockEnv(initialKv?: Record<string, string>) {
  const BUILD_STATUS = createMockKV(initialKv);
  const REMOTE_BUILDER = {
    fetch: vi.fn(),
  } as unknown as Fetcher & { fetch: ReturnType<typeof vi.fn> };

  return {
    BUILD_STATUS,
    REMOTE_BUILDER,
    SANDBOX_API_URL: "https://sandbox.example.com",
    INTERNAL_SECRET: "test-secret",
    ALLOWED_ORIGINS: "https://creek.dev",
  };
}

describe("creek-deploy-api", () => {
  test("GET / returns health status", async () => {
    const env = createMockEnv();
    const res = await app.request("/", { method: "GET" }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", service: "creek-deploy-api" });
  });

  test("POST /deploy with template body returns 403 sandbox_disabled without touching KV or REMOTE_BUILDER", async () => {
    const env = createMockEnv();
    const res = await app.request(
      "/deploy",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "template", template: "landing" }),
      },
      env,
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: "sandbox_disabled",
      loginUrl: "https://app.creek.dev/login",
    });
    expect(env.BUILD_STATUS.get).not.toHaveBeenCalled();
    expect(env.BUILD_STATUS.put).not.toHaveBeenCalled();
    expect(env.REMOTE_BUILDER.fetch).not.toHaveBeenCalled();
  });

  test("POST /deploy with repo body returns 403 sandbox_disabled without touching KV or REMOTE_BUILDER", async () => {
    const env = createMockEnv();
    const res = await app.request(
      "/deploy",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "repo", repo: "https://github.com/user/repo" }),
      },
      env,
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: "sandbox_disabled",
      loginUrl: "https://app.creek.dev/login",
    });
    expect(env.BUILD_STATUS.get).not.toHaveBeenCalled();
    expect(env.BUILD_STATUS.put).not.toHaveBeenCalled();
    expect(env.REMOTE_BUILDER.fetch).not.toHaveBeenCalled();
  });

  test("GET /deploy/:buildId/status returns 404 when missing", async () => {
    const env = createMockEnv();
    const res = await app.request("/deploy/missing-id/status", { method: "GET" }, env);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Build not found" });
    expect(env.BUILD_STATUS.get).toHaveBeenCalledWith("build:missing-id");
  });

  test("GET /deploy/:buildId/status returns 200 with stored status when present in KV", async () => {
    const payload = {
      buildId: "build-123",
      status: "active",
      previewUrl: "https://preview.creeksandbox.com",
    };
    const env = createMockEnv({ "build:build-123": JSON.stringify(payload) });
    const res = await app.request("/deploy/build-123/status", { method: "GET" }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(payload);
    expect(env.BUILD_STATUS.get).toHaveBeenCalledWith("build:build-123");
  });
});
