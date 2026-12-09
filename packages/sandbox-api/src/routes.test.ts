import { describe, expect, it } from "vitest";
import { MAX_ACTIVE_SANDBOXES_PER_IP, routes } from "./routes";

// The declared main module is checked right after the body parses, before
// rate limiting or any binding is touched — so these requests need no env.
async function post(body: unknown) {
  const res = await routes.request(
    "/deploy",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    {},
  );
  return { status: res.status, json: (await res.json()) as { error: string; message: string } };
}

const workerBundle = (mainModule: unknown) => ({
  manifest: {
    assets: [],
    hasWorker: true,
    entrypoint: null,
    renderMode: "worker",
    mainModule,
  },
  assets: {},
  serverFiles: { "worker.js": btoa("export default {}") },
  source: "cli",
});

describe("POST /deploy — manifest.mainModule", () => {
  it("rejects a declared main module that is not among the server files", async () => {
    const res = await post(workerBundle("index.js"));
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("validation");
    expect(res.json.message).toContain('"index.js" is not one of the uploaded server files');
  });

  it("rejects an empty or non-string declaration", async () => {
    expect((await post(workerBundle(""))).status).toBe(400);
    expect((await post(workerBundle(7))).json.message).toContain("non-empty string");
  });
});

// --- DELETE /:id — only the creator may delete ---

async function ipHashOf(ip: string, salt = "test-salt"): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip + salt));
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

/** Just enough D1 / R2 for the delete route: one sandbox row. */
function deleteEnv(row: { id: string; ipHash: string; status: string }) {
  const updates: unknown[][] = [];
  return {
    updates,
    env: {
      INTERNAL_SECRET: "internal",
      IP_HASH_SALT: "test-salt",
      DB: {
        prepare: (sql: string) => ({
          bind: (...args: unknown[]) => ({
            first: async () => (args[0] === row.id ? row : null),
            run: async () => {
              if (sql.startsWith("UPDATE")) updates.push(args);
              return { meta: { changes: 1 } };
            },
          }),
        }),
      },
      ASSETS: { delete: async () => undefined },
    },
  };
}

describe("DELETE /:id — creator check", () => {
  it("accepts the creator's IP forwarded by a trusted internal service (the MCP server)", async () => {
    // POST /deploy through the MCP server hashed the forwarded client IP;
    // the MCP worker itself connects from a Cloudflare address.
    const { env, updates } = deleteEnv({
      id: "sb1",
      ipHash: await ipHashOf("203.0.113.7"),
      status: "active",
    });
    const res = await routes.request(
      "/sb1",
      {
        method: "DELETE",
        headers: {
          "cf-connecting-ip": "2a06:98c0:3600::103",
          "x-forwarded-for": "203.0.113.7",
          "x-internal-secret": "internal",
        },
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(updates).toHaveLength(1);
  });

  it("ignores X-Forwarded-For without the internal secret", async () => {
    const { env, updates } = deleteEnv({
      id: "sb1",
      ipHash: await ipHashOf("203.0.113.7"),
      status: "active",
    });
    const res = await routes.request(
      "/sb1",
      {
        method: "DELETE",
        headers: { "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "203.0.113.7" },
      },
      env,
    );
    expect(res.status).toBe(403);
    expect(updates).toHaveLength(0);
  });

  it("still accepts a direct caller by its connecting IP", async () => {
    const { env } = deleteEnv({
      id: "sb1",
      ipHash: await ipHashOf("198.51.100.1"),
      status: "active",
    });
    const res = await routes.request(
      "/sb1",
      { method: "DELETE", headers: { "cf-connecting-ip": "198.51.100.1" } },
      env,
    );
    expect(res.status).toBe(200);
  });
});

// --- POST /deploy — per-IP rate limit for the MCP server's clients ---

/**
 * A DB whose rate-limit count says the window is full. Any other query
 * throws, so a request that is not limited stops right after the check
 * (as a 500), which is all these tests need.
 */
function fullWindowEnv() {
  const counted: unknown[][] = [];
  return {
    counted,
    env: {
      INTERNAL_SECRET: "internal",
      IP_HASH_SALT: "test-salt",
      DB: {
        prepare: (sql: string) => ({
          bind: (...args: unknown[]) => ({
            first: async () => {
              if (!sql.includes("COUNT(*)")) throw new Error("past the rate limit");
              counted.push(args);
              return { count: 100, oldest: Date.now() };
            },
            run: async () => {
              throw new Error("past the rate limit");
            },
          }),
        }),
      },
    },
  };
}

async function deployAs(headers: Record<string, string>, source = "mcp") {
  const { env, counted } = fullWindowEnv();
  const res = await routes.request(
    "/deploy",
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ assets: { "index.html": btoa("<h1>hi</h1>") }, source }),
    },
    env,
  );
  return { status: res.status, counted };
}

const MCP_HEADERS = {
  "cf-connecting-ip": "2a06:98c0:3600::103",
  "x-forwarded-for": "203.0.113.7",
  "x-internal-secret": "internal",
  "x-creek-rate-limit": "client-ip",
};

describe("POST /deploy — rate limit for forwarded clients", () => {
  it("limits the MCP server's deploys per forwarded client IP", async () => {
    const { status, counted } = await deployAs(MCP_HEADERS);
    expect(status).toBe(429);
    expect(counted[0][0]).toBe(await ipHashOf("203.0.113.7"));
  });

  it("keeps other trusted internal callers (remote-builder) exempt", async () => {
    const { status, counted } = await deployAs({
      "x-internal-secret": "internal",
      "x-forwarded-for": "198.51.100.9",
    });
    expect(status).not.toBe(429);
    expect(counted).toHaveLength(0);
  });

  it("keeps the MCP demo deploy (X-Creek-Demo from a trusted caller) exempt", async () => {
    const { status, counted } = await deployAs({ ...MCP_HEADERS, "x-creek-demo": "1" });
    expect(status).not.toBe(429);
    expect(counted).toHaveLength(0);
  });

  it("ignores the opt-in without the internal secret: the connecting IP is limited", async () => {
    const { status, counted } = await deployAs({
      "cf-connecting-ip": "198.51.100.1",
      "x-forwarded-for": "203.0.113.7",
      "x-creek-rate-limit": "client-ip",
    });
    expect(status).toBe(429);
    expect(counted[0][0]).toBe(await ipHashOf("198.51.100.1"));
  });

  it("ignores X-Creek-Demo from a direct caller", async () => {
    const { status } = await deployAs({ "cf-connecting-ip": "198.51.100.1", "x-creek-demo": "1" });
    expect(status).toBe(429);
  });
});

// --- Demo status is the server's decision, never the body's ---

/**
 * A deployments table in memory. The rate-limit count is evaluated from its
 * SQL: rows of this ipHash in the window, minus the `source != ...` exclusion
 * (a literal or a bound value). INSERTs are recorded; anything else throws,
 * so a request ends right after its insert.
 */
function tableEnv(
  rows: Array<{
    ipHash: string;
    source: string;
    createdAt: number;
    status?: string;
    expiresAt?: number;
  }>,
  opts?: { kv?: Record<string, string> },
) {
  const inserted: unknown[][] = [];
  return {
    inserted,
    env: {
      INTERNAL_SECRET: "internal",
      IP_HASH_SALT: "test-salt",
      SANDBOX_DOMAIN: "creeksandbox.test",
      ...(opts?.kv ? { KV: { get: async (k: string) => opts.kv![k] ?? null } } : {}),
      DB: {
        prepare: (sql: string) => ({
          bind: (...args: unknown[]) => ({
            first: async () => {
              if (!sql.includes("COUNT(*)")) throw new Error("unexpected query");
              const literal = /source != '([^']+)'/.exec(sql)?.[1];
              const excluded = literal ?? (sql.includes("source != ?") ? args[1] : undefined);
              const threshold = args[args.length - 1] as number;
              if (sql.includes("expiresAt > ?")) {
                const activeStatuses = new Set(["queued", "deploying", "active"]);
                const active = rows.filter(
                  (r) =>
                    r.ipHash === args[0] &&
                    r.source !== excluded &&
                    activeStatuses.has(r.status ?? "expired") &&
                    (r.expiresAt ?? 0) > threshold,
                );
                return { count: active.length };
              }
              const matching = rows.filter(
                (r) => r.ipHash === args[0] && r.source !== excluded && r.createdAt > threshold,
              );
              return {
                count: matching.length,
                oldest: matching.length ? Math.min(...matching.map((r) => r.createdAt)) : null,
              };
            },
            run: async () => {
              if (sql.startsWith("INSERT INTO deployments")) {
                inserted.push(args);
                throw new Error("stop after the insert");
              }
              throw new Error("unexpected query");
            },
          }),
        }),
      },
    },
  };
}

async function deployWith(
  env: unknown,
  headers: Record<string, string>,
  body: Record<string, unknown> = {},
) {
  const res = await routes.request(
    "/deploy",
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ assets: { "index.html": btoa("<h1>hi</h1>") }, ...body }),
    },
    env as never,
  );
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

describe("POST /deploy — demo status comes from the server, not the body", () => {
  it("refuses the reserved source mcp-demo in a body, even from a trusted caller", async () => {
    for (const headers of [{ "cf-connecting-ip": "198.51.100.1" }, MCP_HEADERS]) {
      const { env, inserted } = tableEnv([]);
      const res = await deployWith(env, headers, { source: "mcp-demo" });
      expect(res.status).toBe(400);
      expect(res.json.message).toContain("reserved");
      expect(inserted).toHaveLength(0);
    }
  });

  it("counts a direct caller that labels its deploy cli-demo", async () => {
    const ip = "198.51.100.1";
    const now = Date.now();
    const full = Array.from({ length: 5 }, (_, i) => ({
      ipHash: "",
      source: "cli",
      createdAt: now - 1000 - i,
    }));
    for (const r of full) r.ipHash = await ipHashOf(ip);
    const { env } = tableEnv(full);
    const res = await deployWith(env, { "cf-connecting-ip": ip }, { source: "cli-demo" });
    expect(res.status).toBe(429);
  });

  it("stores a cli-demo label as a plain cli deploy, so it counts later", async () => {
    const { env, inserted } = tableEnv([]);
    await deployWith(env, { "cf-connecting-ip": "198.51.100.1" }, { source: "cli-demo" });
    expect(inserted[0]).toContain("cli");
    expect(inserted[0]).not.toContain("cli-demo");
  });

  it("deploy_demo rows do not consume the client's quota", async () => {
    const hash = await ipHashOf("203.0.113.7");
    const now = Date.now();
    // The trusted demo deploy is stored under the server-set demo source…
    const first = tableEnv([]);
    await deployWith(first.env, { ...MCP_HEADERS, "x-creek-demo": "1" }, { source: "mcp" });
    const stored = first.inserted[0];
    expect(stored).toContain(hash);
    const demoSource = stored[4] as string;
    expect(demoSource).not.toBe("mcp");

    // …so a full hour of demos leaves an ordinary deploy under the limit.
    const demos = Array.from({ length: 20 }, (_, i) => ({
      ipHash: hash,
      source: demoSource,
      createdAt: now - 1000 - i,
    }));
    const second = tableEnv(demos);
    const res = await deployWith(second.env, MCP_HEADERS, { source: "mcp" });
    expect(res.status).not.toBe(429);
    expect(second.inserted).toHaveLength(1);
  });
});

// --- Security hardening: bindings, sockets scan, IP block, active limit, tightened tiers ---

async function createAgentTokenForTest(secret: string, ipHash: string): Promise<string> {
  const now = Date.now();
  const payload = JSON.stringify({ ipHash, iat: now, exp: now + 3600_000 });
  const payloadB64 = btoa(payload).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `crk_agent_${payloadB64}.${sigB64}`;
}

describe("POST /deploy — security hardening", () => {
  it("rejects worker_loader binding with 400 invalid_binding", async () => {
    const res = await post({
      assets: { "index.html": btoa("<h1>hi</h1>") },
      bindings: [{ type: "worker_loader", bindingName: "LOADER" }],
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("invalid_binding");
    expect(res.json.message).toContain("worker_loader");
  });

  it("rejects >1 D1 binding with 400 invalid_binding", async () => {
    const res = await post({
      assets: { "index.html": btoa("<h1>hi</h1>") },
      bindings: [
        { type: "d1", bindingName: "DB" },
        { type: "d1", bindingName: "AUDIT" },
      ],
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("invalid_binding");
    expect(res.json.message).toContain("at most 1 D1");
  });

  it("rejects cloudflare:sockets in serverFiles with 400 content_policy", async () => {
    const { env, inserted } = tableEnv([]);
    const res = await deployWith(
      env,
      { "cf-connecting-ip": "198.51.100.1" },
      {
        manifest: {
          assets: [],
          hasWorker: true,
          entrypoint: null,
          renderMode: "worker",
          mainModule: "worker.js",
        },
        assets: {},
        serverFiles: {
          "worker.js": btoa(`import { connect } from "cloudflare:sockets"; export default {};`),
        },
      },
    );
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("content_policy");
    expect(res.json.message).toContain("cloudflare:sockets");
    expect(inserted).toHaveLength(0);
  });

  it("returns 403 ip_blocked when blocked_ip:<ipHash> is set in KV", async () => {
    const ip = "198.51.100.55";
    const hash = await ipHashOf(ip);
    const { env, inserted } = tableEnv([], {
      kv: { [`blocked_ip:${hash}`]: "1" },
    });
    const res = await deployWith(env, { "cf-connecting-ip": ip });
    expect(res.status).toBe(403);
    expect(res.json.error).toBe("ip_blocked");
    expect(inserted).toHaveLength(0);
  });

  it("returns 429 active_sandbox_limit when MAX_ACTIVE_SANDBOXES_PER_IP is reached", async () => {
    expect(MAX_ACTIVE_SANDBOXES_PER_IP).toBe(3);
    const ip = "198.51.100.77";
    const hash = await ipHashOf(ip);
    const now = Date.now();
    const activeRows = Array.from({ length: 3 }, (_, i) => ({
      ipHash: hash,
      source: "cli",
      createdAt: now - 10_000 - i,
      status: "active",
      expiresAt: now + 3600_000,
    }));
    const { env, inserted } = tableEnv(activeRows);
    const res = await deployWith(env, { "cf-connecting-ip": ip });
    expect(res.status).toBe(429);
    expect(res.json.error).toBe("active_sandbox_limit");
    expect(inserted).toHaveLength(0);
  });

  it("does not count expired sandboxes toward active_sandbox_limit", async () => {
    const ip = "198.51.100.78";
    const hash = await ipHashOf(ip);
    const now = Date.now();
    const expiredRows = Array.from({ length: 3 }, (_, i) => ({
      ipHash: hash,
      source: "cli",
      createdAt: now - 7200_000 - i,
      status: "expired",
      expiresAt: now - 1000,
    }));
    const { env, inserted } = tableEnv(expiredRows);
    await deployWith(env, { "cf-connecting-ip": ip });
    expect(inserted).toHaveLength(1);
  });

  it("enforces tightened unverified (5/hr) and human_cli (5/hr) limits", async () => {
    const ip = "198.51.100.88";
    const hash = await ipHashOf(ip);
    const now = Date.now();

    const fourRows = Array.from({ length: 4 }, (_, i) => ({
      ipHash: hash,
      source: "cli",
      createdAt: now - 1000 - i,
    }));
    const under = tableEnv(fourRows);
    await deployWith(under.env, { "cf-connecting-ip": ip });
    expect(under.inserted).toHaveLength(1);

    const fiveRows = Array.from({ length: 5 }, (_, i) => ({
      ipHash: hash,
      source: "cli",
      createdAt: now - 1000 - i,
    }));
    const atUnverified = tableEnv(fiveRows);
    const resUnverified = await deployWith(atUnverified.env, { "cf-connecting-ip": ip });
    expect(resUnverified.status).toBe(429);
    expect(resUnverified.json.limit).toBe(5);
    expect(resUnverified.json.tier).toBe("unverified");

    const atCli = tableEnv(fiveRows);
    const resCli = await deployWith(atCli.env, {
      "cf-connecting-ip": ip,
      "x-creek-tty": "1",
    });
    expect(resCli.status).toBe(429);
    expect(resCli.json.limit).toBe(5);
    expect(resCli.json.tier).toBe("human_cli");
  });

  it("enforces tightened verified_agent (15/hr) limit", async () => {
    const ip = "198.51.100.99";
    const hash = await ipHashOf(ip);
    const token = await createAgentTokenForTest("internal", hash);
    const now = Date.now();

    const fourteenRows = Array.from({ length: 14 }, (_, i) => ({
      ipHash: hash,
      source: "cli",
      createdAt: now - 1000 - i,
    }));
    const under = tableEnv(fourteenRows);
    await deployWith(under.env, {
      "cf-connecting-ip": ip,
      authorization: `Bearer ${token}`,
    });
    expect(under.inserted).toHaveLength(1);

    const fifteenRows = Array.from({ length: 15 }, (_, i) => ({
      ipHash: hash,
      source: "cli",
      createdAt: now - 1000 - i,
    }));
    const atLimit = tableEnv(fifteenRows);
    const res = await deployWith(atLimit.env, {
      "cf-connecting-ip": ip,
      authorization: `Bearer ${token}`,
    });
    expect(res.status).toBe(429);
    expect(res.json.limit).toBe(15);
    expect(res.json.tier).toBe("verified_agent");
  });
});
