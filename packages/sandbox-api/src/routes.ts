import { Hono, type Context } from "hono";
import type { Env } from "./types.js";
import { secretEqual } from "./secret-equal.js";

type SandboxEnv = { Bindings: Env };

const routes = new Hono<SandboxEnv>();

export const DEMO_SOURCE = "mcp-demo";

const SANDBOX_DISABLED_MESSAGE =
  "Anonymous sandbox deploys have been disabled. Sign in at https://app.creek.dev/login or run `creek login` to deploy.";
const LOGIN_URL = "https://app.creek.dev/login";

// --- Deploy a sandbox (disabled) ---

routes.post("/deploy", async (c) => {
  return c.json(
    {
      error: "sandbox_disabled",
      message: SANDBOX_DISABLED_MESSAGE,
      loginUrl: LOGIN_URL,
    },
    403,
  );
});

// --- Get sandbox status ---

routes.get("/:id/status", async (c) => {
  const sandboxId = c.req.param("id");

  const sandbox = await c.env.DB.prepare("SELECT * FROM deployments WHERE id = ?")
    .bind(sandboxId)
    .first<{
      id: string;
      templateId: string | null;
      framework: string | null;
      status: string;
      previewHost: string;
      source: string;
      renderMode: string | null;
      assetCount: number | null;
      failedStep: string | null;
      errorMessage: string | null;
      claimStatus: string;
      createdAt: number;
      expiresAt: number;
      activatedAt: number | null;
      deployDurationMs: number | null;
    }>();

  if (!sandbox) {
    return c.json({ error: "not_found", message: "Sandbox not found" }, 404);
  }

  const now = Date.now();
  const isExpired = sandbox.status === "active" && now > sandbox.expiresAt;

  return c.json({
    sandboxId: sandbox.id,
    status: isExpired ? "expired" : sandbox.status,
    templateId: sandbox.templateId,
    framework: sandbox.framework,
    source: sandbox.source,
    renderMode: sandbox.renderMode ?? "spa",
    assetCount: sandbox.assetCount ?? 0,
    previewUrl: `https://${sandbox.previewHost}`,
    deployDurationMs: sandbox.deployDurationMs,
    createdAt: new Date(sandbox.createdAt).toISOString(),
    expiresAt: new Date(sandbox.expiresAt).toISOString(),
    expiresInSeconds: Math.max(0, Math.floor((sandbox.expiresAt - now) / 1000)),
    claimable: sandbox.claimStatus === "unclaimed" && !isExpired,
    failedStep: sandbox.failedStep,
    errorMessage: sandbox.errorMessage,
  });
});

// --- Report abuse ---

routes.post("/:id/report", async (c) => {
  const sandboxId = c.req.param("id");
  const body = await c.req.json<{ reason?: string }>().catch(() => ({}));

  const sandbox = await c.env.DB.prepare("SELECT id, status FROM deployments WHERE id = ?")
    .bind(sandboxId)
    .first<{ id: string; status: string }>();

  if (!sandbox) {
    return c.json({ error: "not_found" }, 404);
  }

  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  const ipHash = await hashIp(ip, c.env);

  await c.env.DB.prepare(
    `INSERT INTO sandbox_abuse_report (id, sandboxId, reason, ipHash, createdAt)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID().slice(0, 8),
      sandboxId,
      (body as any).reason ?? "unspecified",
      ipHash,
      Date.now(),
    )
    .run();

  // Auto-ban: if a sandbox accumulates >= 2 reports, mark it as blocked
  if (sandbox.status === "active") {
    const reportCount = await c.env.DB.prepare(
      "SELECT COUNT(*) as count FROM sandbox_abuse_report WHERE sandboxId = ?",
    )
      .bind(sandboxId)
      .first<{ count: number }>();

    if (reportCount && reportCount.count >= 2) {
      await c.env.DB.prepare(
        "UPDATE deployments SET status = 'blocked' WHERE id = ? AND status = 'active'",
      )
        .bind(sandboxId)
        .run();
    }
  }

  return c.json({ ok: true, message: "Report received. Thank you." });
});

// --- Delete sandbox early ---

routes.delete("/:id", async (c) => {
  const sandboxId = c.req.param("id");
  // Same resolution as POST /deploy: a sandbox created through the MCP
  // server is hashed under the forwarded client IP, so its delete must be.
  const ipHash = await hashIp(resolveClient(c).ip, c.env);

  const sandbox = await c.env.DB.prepare("SELECT id, ipHash, status FROM deployments WHERE id = ?")
    .bind(sandboxId)
    .first<{ id: string; ipHash: string | null; status: string }>();

  if (!sandbox) {
    return c.json({ error: "not_found", message: "Sandbox not found" }, 404);
  }

  // Only the creator (same IP hash) can delete
  if (sandbox.ipHash !== ipHash) {
    return c.json({ error: "forbidden", message: "Only the sandbox creator can delete it" }, 403);
  }

  if (sandbox.status === "expired" || sandbox.status === "cleaned_up") {
    return c.json({ error: "already_expired", message: "Sandbox is already expired" }, 410);
  }

  // Mark as expired so cleanup cron will handle WfP script deletion
  await c.env.DB.prepare("UPDATE deployments SET status = 'expired', expiresAt = ? WHERE id = ?")
    .bind(Date.now(), sandboxId)
    .run();

  // Delete staged bundle if still in R2
  await c.env.ASSETS.delete(`bundles/${sandboxId}.json`);

  return c.json({ ok: true, message: "Sandbox deleted" });
});

// --- Claim sandbox ---

routes.post("/:id/claim", async (c) => {
  const sandboxId = c.req.param("id");
  const body = await c.req.json<{ projectId?: string }>().catch(() => ({}));

  const sandbox = await c.env.DB.prepare("SELECT id, claimStatus FROM deployments WHERE id = ?")
    .bind(sandboxId)
    .first<{ id: string; claimStatus: string }>();

  if (!sandbox) {
    return c.json({ error: "not_found" }, 404);
  }

  if (sandbox.claimStatus !== "unclaimed") {
    return c.json(
      { error: "already_claimed", message: "This sandbox has already been claimed." },
      400,
    );
  }

  await c.env.DB.prepare(
    "UPDATE deployments SET claimStatus = 'claimed', claimedProjectId = ? WHERE id = ?",
  )
    .bind((body as any).projectId ?? null, sandboxId)
    .run();

  return c.json({ ok: true });
});

// --- Helpers ---

/**
 * The end client's IP. X-Forwarded-For is trusted only from an internal
 * service (the MCP server) that proves itself with X-Internal-Secret;
 * otherwise the caller is whoever Cloudflare saw connect.
 */
function resolveClient(c: Context<SandboxEnv>): { ip: string; isTrustedInternal: boolean } {
  const internalSecret = c.req.header("x-internal-secret");
  const isTrustedInternal = secretEqual(internalSecret, c.env.INTERNAL_SECRET);
  const ip = isTrustedInternal
    ? (c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown")
    : (c.req.header("cf-connecting-ip") ?? "unknown");
  return { ip, isTrustedInternal };
}

async function hashIp(ip: string, env: Env): Promise<string> {
  const salt = env.IP_HASH_SALT || "creek-sandbox-salt";
  const data = new TextEncoder().encode(ip + salt);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

export { routes };
