import { describe, test, expect, vi, afterEach } from "vitest";
import worker, {
  IP_BLOCK_TTL_SECONDS,
  OUTBOUND_BLOCK_THRESHOLD,
  recordOutboundViolation,
  type Env,
} from "./index.js";

interface ExecutedRun {
  sql: string;
  args: unknown[];
}

function createMockD1(opts: { throwOnPrepare?: boolean; throwOnRun?: boolean } = {}) {
  const runs: ExecutedRun[] = [];
  return {
    runs,
    db: {
      prepare(sql: string) {
        if (opts.throwOnPrepare) {
          throw new Error("D1 prepare failed");
        }
        let boundArgs: unknown[] = [];
        return {
          bind(...args: unknown[]) {
            boundArgs = args;
            return this;
          },
          async run() {
            if (opts.throwOnRun) {
              throw new Error("D1 run failed");
            }
            runs.push({ sql, args: boundArgs });
            return { success: true };
          },
        };
      },
    } as unknown as D1Database,
  };
}

function createMockKV(opts: { throwOnGet?: boolean; throwOnPut?: boolean } = {}) {
  const store = new Map<string, string>();
  const puts: Array<{ key: string; value: string; options?: KVNamespacePutOptions }> = [];
  return {
    store,
    puts,
    kv: {
      async get(key: string) {
        if (opts.throwOnGet) {
          throw new Error("KV get failed");
        }
        return store.get(key) ?? null;
      },
      async put(key: string, value: string, options?: KVNamespacePutOptions) {
        if (opts.throwOnPut) {
          throw new Error("KV put failed");
        }
        store.set(key, value);
        puts.push({ key, value, options });
      },
    } as unknown as KVNamespace,
  };
}

function createEnv(overrides: Partial<Env> = {}) {
  const d1 = createMockD1();
  const kv = createMockKV();
  const env: Env = {
    DB: d1.db,
    KV: kv.kv,
    sandboxId: "sb123456",
    ipHash: "iphash_abc",
    ...overrides,
  };
  return { env, d1, kv };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sandbox-outbound worker", () => {
  test.each([
    ["http://api.example.com/data", "api.example.com", "GET"],
    ["https://evil.attacker.test:8443/exfil?k=1", "evil.attacker.test", "POST"],
  ])(
    "blocks outbound %s with 403 sandbox_egress_blocked, Cache-Control: no-store, and targetHost",
    async (url, expectedHost, method) => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { env } = createEnv();

      const res = await worker.fetch(new Request(url, { method }), env);
      expect(res.status).toBe(403);
      expect(res.headers.get("Cache-Control")).toBe("no-store");

      const body = (await res.json()) as {
        error: string;
        message: string;
        targetHost: string;
      };
      expect(body.error).toBe("sandbox_egress_blocked");
      expect(body.message).toContain("creek login");
      expect(body.targetHost).toBe(expectedHost);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    },
  );

  test("emits structured JSON warning log with expected fields", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { env } = createEnv({ sandboxId: "sb999", ipHash: "hash999" });

    await worker.fetch(new Request("https://webhook.site/abc", { method: "PUT" }), env);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(warnSpy.mock.calls[0][0] as string) as Record<string, unknown>;
    expect(logged).toEqual({
      event: "sandbox_outbound_blocked",
      sandboxId: "sb999",
      ipHash: "hash999",
      method: "PUT",
      targetHost: "webhook.site",
    });
  });

  test("increments violation counter 1..4 without D1 block or blocked_ip write", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { env, d1, kv } = createEnv();

    for (let i = 1; i < OUTBOUND_BLOCK_THRESHOLD; i++) {
      const res = await worker.fetch(new Request("https://example.org/"), env);
      expect(res.status).toBe(403);
      expect(kv.store.get("ob:sb123456")).toBe(String(i));
      expect(kv.puts[i - 1]).toEqual({
        key: "ob:sb123456",
        value: String(i),
        options: { expirationTtl: 3600 },
      });
      expect(d1.runs).toHaveLength(0);
      expect(kv.store.has("blocked_ip:iphash_abc")).toBe(false);
    }
  });

  test("5th violation blocks sandbox in D1, logs abuse report, and blocks ipHash in KV with 24h TTL", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { env, d1, kv } = createEnv();
    kv.store.set("ob:sb123456", String(OUTBOUND_BLOCK_THRESHOLD - 1));

    const res = await worker.fetch(new Request("https://c2.bad.example/ping"), env);
    expect(res.status).toBe(403);

    expect(kv.store.get("ob:sb123456")).toBe(String(OUTBOUND_BLOCK_THRESHOLD));

    expect(d1.runs).toHaveLength(2);
    expect(d1.runs[0].sql).toBe(
      "UPDATE deployments SET status = 'blocked' WHERE id = ? AND status = 'active'",
    );
    expect(d1.runs[0].args).toEqual(["sb123456"]);

    expect(d1.runs[1].sql).toBe(
      "INSERT INTO sandbox_abuse_report (id, sandboxId, reason, ipHash, createdAt) VALUES (?, ?, ?, ?, ?)",
    );
    expect(d1.runs[1].args[0]).toEqual(expect.any(String));
    expect((d1.runs[1].args[0] as string).length).toBe(8);
    expect(d1.runs[1].args[1]).toBe("sb123456");
    expect(d1.runs[1].args[2]).toBe("outbound_egress_blocked:c2.bad.example");
    expect(d1.runs[1].args[3]).toBe("iphash_abc");
    expect(d1.runs[1].args[4]).toEqual(expect.any(Number));

    const ipPut = kv.puts.find((p) => p.key === "blocked_ip:iphash_abc");
    expect(ipPut).toBeDefined();
    expect(ipPut?.options).toEqual({ expirationTtl: IP_BLOCK_TTL_SECONDS });
    expect(IP_BLOCK_TTL_SECONDS).toBe(86_400);
    const ipPayload = JSON.parse(ipPut!.value) as {
      reason: string;
      sandboxId: string;
      targetHost: string;
      blockedAt: number;
    };
    expect(ipPayload.reason).toBe("outbound_egress_blocked");
    expect(ipPayload.sandboxId).toBe("sb123456");
    expect(ipPayload.targetHost).toBe("c2.bad.example");
    expect(typeof ipPayload.blockedAt).toBe("number");
  });

  test("empty or missing ipHash blocks sandbox in D1 without writing blocked_ip:", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { env, d1, kv } = createEnv({ ipHash: undefined });
    kv.store.set("ob:sb123456", String(OUTBOUND_BLOCK_THRESHOLD - 1));

    const res = await worker.fetch(new Request("https://bad.example/"), env);
    expect(res.status).toBe(403);

    expect(d1.runs).toHaveLength(2);
    expect(d1.runs[0].args).toEqual(["sb123456"]);
    expect(d1.runs[1].args[3]).toBeNull();
    expect(kv.puts.some((p) => p.key.startsWith("blocked_ip:"))).toBe(false);

    // Also test explicit empty string ipHash
    const emptyRes = await worker.fetch(new Request("https://bad.example/"), {
      ...env,
      ipHash: "",
    });
    expect(emptyRes.status).toBe(403);
    expect(kv.puts.some((p) => p.key.startsWith("blocked_ip:"))).toBe(false);
  });

  test("empty or missing sandboxId skips KV/D1 writes and still returns 403", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { env, d1, kv } = createEnv({ sandboxId: undefined });

    const res = await worker.fetch(new Request("https://example.com/"), env);
    expect(res.status).toBe(403);
    expect(kv.puts).toHaveLength(0);
    expect(d1.runs).toHaveLength(0);
  });

  test("falls back to targetHost 'invalid-url' for malformed request URL", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { env } = createEnv();

    const fakeRequest = { url: "not a valid url", method: "GET" } as unknown as Request;
    const res = await worker.fetch(fakeRequest, env);
    expect(res.status).toBe(403);

    const body = (await res.json()) as { targetHost: string };
    expect(body.targetHost).toBe("invalid-url");

    const logged = JSON.parse(warnSpy.mock.calls[0][0] as string) as { targetHost: string };
    expect(logged.targetHost).toBe("invalid-url");
  });

  test("survives KV and D1 failures and still returns 403", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const brokenKv = createMockKV({ throwOnGet: true });
    const { env: envKvFail } = createEnv({ KV: brokenKv.kv });

    const res1 = await worker.fetch(new Request("https://example.com/"), envKvFail);
    expect(res1.status).toBe(403);

    const kv = createMockKV();
    kv.store.set("ob:sb123456", String(OUTBOUND_BLOCK_THRESHOLD - 1));
    const brokenD1 = createMockD1({ throwOnRun: true });
    const { env: envD1Fail } = createEnv({ KV: kv.kv, DB: brokenD1.db });

    const res2 = await worker.fetch(new Request("https://example.com/"), envD1Fail);
    expect(res2.status).toBe(403);
  });

  test("passes violation accounting promise to ctx.waitUntil when ctx is provided", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { env, kv } = createEnv();
    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        waitUntilPromises.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const res = await worker.fetch(new Request("https://example.com/"), env, ctx);
    expect(res.status).toBe(403);
    expect(waitUntilPromises).toHaveLength(1);

    await Promise.all(waitUntilPromises);
    expect(kv.store.get("ob:sb123456")).toBe("1");
  });

  test("recordOutboundViolation handles non-numeric existing KV counter cleanly", async () => {
    const { env, kv } = createEnv();
    kv.store.set("ob:sb123456", "corrupt");

    await recordOutboundViolation(env, "sb123456", "iphash_abc", "example.com");
    expect(kv.store.get("ob:sb123456")).toBe("1");
  });
});
