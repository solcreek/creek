import { Hono, type Context } from "hono";
import type { Env } from "./types.js";
import { secretEqual } from "./secret-equal.js";
import {
  deployWithAssets,
  shortDeployId,
  execD1Query,
  mainModuleProblem,
} from "@solcreek/deploy-core";
import {
  migrationDatabase,
  provisionSandboxResources,
  validateSandboxBindings,
} from "./provision.js";
import { scanBundle } from "./scan.js";
import { verifyAgentToken } from "./agent-challenge.js";

type SandboxEnv = { Bindings: Env };

const routes = new Hono<SandboxEnv>();

// ---------------------------------------------------------------------------
// Tiered rate limits
// ---------------------------------------------------------------------------
// Tier 1: Verified agent (passed agent challenge) → 15/hr
// Tier 2: Human CLI (TTY detected, source = "cli") → 5/hr
// Tier 3: Unverified (no token, no TTY signal)     → 5/hr
// Demo deploys are exempt from rate limits. Whether a deploy is a demo is
// the server's decision, never the body's: only a trusted internal caller
// (valid X-Internal-Secret) can ask for it, with X-Creek-Demo: 1 — the MCP
// server's deploy_demo, whose page is fixed. The row is stored with the
// server-set source DEMO_SOURCE, and the per-IP count skips only those rows.
// ---------------------------------------------------------------------------

export const DEMO_SOURCE = "mcp-demo";
export const MAX_ACTIVE_SANDBOXES_PER_IP = 3;
/**
 * `source` values a body may not carry. DEMO_SOURCE is refused (400): only
 * the server writes it. "cli-demo" was once a body label that exempted a
 * deploy, documented in the public API docs; it is now stored as a plain
 * "cli" deploy, so old clients keep working but are counted.
 */
const LEGACY_DEMO_SOURCE = "cli-demo";

type RateTier = "verified_agent" | "human_cli" | "unverified";

const RATE_LIMITS: Record<RateTier, number> = {
  verified_agent: 15,
  human_cli: 5,
  unverified: 5,
};

async function resolveRateTier(
  c: { req: { header: (name: string) => string | undefined } },
  env: Env,
  ipHash: string,
): Promise<RateTier> {
  // Check for agent token (Bearer crk_agent_...)
  const authHeader = c.req.header("authorization");
  if (authHeader?.startsWith("Bearer crk_agent_")) {
    const token = authHeader.slice("Bearer ".length);
    const payload = await verifyAgentToken(token, env.INTERNAL_SECRET, ipHash);
    if (payload) return "verified_agent";
    // Invalid/expired token falls through to lower tiers
  }

  // Check for TTY signal (CLI sends this header when running interactively)
  const ttyHeader = c.req.header("x-creek-tty");
  if (ttyHeader === "1" || ttyHeader === "true") return "human_cli";

  return "unverified";
}

// --- Deploy a sandbox ---

routes.post("/deploy", async (c) => {
  const env = c.env;
  const ttlMinutes = parseInt(env.SANDBOX_TTL_MINUTES || "60", 10);
  const now = Date.now();
  const expiresAt = now + ttlMinutes * 60 * 1000;

  const { ip, isTrustedInternal } = resolveClient(c);
  const ipHash = await hashIp(ip, env);

  // Parse bundle
  let body: {
    manifest?: {
      assets?: string[];
      hasWorker?: boolean;
      entrypoint?: string | null;
      mainModule?: string | null;
      renderMode?: "spa" | "ssr" | "static" | "worker";
      runWorkerFirst?: boolean | string[] | null;
    };
    assets: Record<string, string>;
    serverFiles?: Record<string, string>;
    framework?: string;
    templateId?: string;
    source?: string;
    cacheTeamId?: string;
    compatibilityDate?: string;
    compatibilityFlags?: string[];
    hint?: {
      adminPath?: string;
      adminLabel?: string;
      warnings?: string[];
    };
    /**
     * Binding requirements declared by the user's wrangler.jsonc /
     * creek.toml. Sandbox-api provisions an ephemeral D1/R2/KV for
     * each matching entry so CMS-class templates (EmDash, etc.) can
     * actually boot their `env.DB` / `env.MEDIA` bindings.
     */
    bindings?: Array<{ type: string; bindingName: string }>;
    // User migrations (collected by the CLI) applied to the ephemeral D1.
    migrations?: Array<{ name: string; statements: string[] }>;
  };
  try {
    // The CLI may gzip the (large, base64-asset-heavy) bundle to cut upload
    // size ~6x. Signalled via a custom header — NOT standard Content-Encoding —
    // so no edge/runtime auto-decompression interferes. Backward compatible:
    // a plain JSON body (no header) still parses normally.
    if ((c.req.header("x-creek-body-encoding") ?? "").includes("gzip") && c.req.raw.body) {
      const stream = c.req.raw.body.pipeThrough(new DecompressionStream("gzip"));
      body = JSON.parse(await new Response(stream).text());
    } else {
      body = await c.req.json();
    }
  } catch {
    return c.json({ error: "validation", message: "Invalid or missing JSON body" }, 400);
  }

  if (body.source === DEMO_SOURCE) {
    return c.json(
      {
        error: "validation",
        message: `source "${DEMO_SOURCE}" is reserved for the server and cannot be sent.`,
      },
      400,
    );
  }
  if (body.source === LEGACY_DEMO_SOURCE) body.source = "cli";

  // Pure-worker deploys (Hono app with inlined HTML, etc.) legitimately
  // ship zero static assets. Require EITHER assets OR serverFiles so the
  // sandbox has something to serve.
  const hasAssets = body.assets && Object.keys(body.assets).length > 0;
  const hasServerFiles = body.serverFiles && Object.keys(body.serverFiles).length > 0;
  if (!hasAssets && !hasServerFiles) {
    return c.json(
      { error: "validation", message: "Bundle must include assets or serverFiles" },
      400,
    );
  }
  if (!body.assets) body.assets = {};

  // Derive manifest defaults from assets if not provided
  const assetPaths = Object.keys(body.assets);
  const manifest = {
    assets: body.manifest?.assets ?? assetPaths,
    hasWorker: body.manifest?.hasWorker ?? false,
    entrypoint: body.manifest?.entrypoint ?? null,
    mainModule: body.manifest?.mainModule ?? null,
    renderMode: body.manifest?.renderMode ?? ("spa" as const),
    runWorkerFirst: body.manifest?.runWorkerFirst ?? null,
  };

  // A declared main module must be one of the uploaded server files.
  // Reject it here rather than deploy another module as the entry.
  const mainModuleError = mainModuleProblem(
    Object.keys(body.serverFiles ?? {}),
    manifest.mainModule,
  );
  if (mainModuleError) {
    return c.json({ error: "validation", message: mainModuleError }, 400);
  }

  // Validate declared bindings synchronously before rate limiting or staging.
  try {
    validateSandboxBindings(body.bindings ?? []);
  } catch (err) {
    return c.json(
      {
        error: "invalid_binding",
        message: err instanceof Error ? err.message : String(err),
      },
      400,
    );
  }

  // creek's own cap (not Cloudflare's — CF limits the gzipped worker script).
  // Raised 50→100MB to match the production path so an unminified worker can
  // deploy. The body is buffered + JSON.parsed in a 128MB Worker, so very large
  // bundles may OOM before the cap; streaming to R2 is the long-term fix.
  const bundleSize = JSON.stringify(body).length;
  if (bundleSize > 100 * 1024 * 1024) {
    return c.json({ error: "validation", message: "Bundle too large. Max 100MB." }, 400);
  }

  // Tiered rate limiting
  // - Demo deploys are exempt: only a trusted caller can mark one, with
  //   X-Creek-Demo: 1 (the MCP server's fixed demo page).
  // - Trusted internal calls (remote-builder via X-Internal-Secret) are
  //   exempt because rate limiting was already applied at the control-plane
  //   level with the real user IP. Without this exemption, ALL web deploys
  //   share a single rate limit bucket because remote-builder doesn't
  //   forward the original user IP → ipHash = hash("unknown").
  // - Except a trusted caller that forwards each end client's IP and asks to
  //   be limited by it (X-Creek-Rate-Limit: client-ip — the MCP server):
  //   ipHash is then the forwarded client's, limited like a direct caller.
  //   An explicit opt-in, since X-Forwarded-For alone may be set by the edge.
  const limitByForwardedClient =
    isTrustedInternal && c.req.header("x-creek-rate-limit") === "client-ip";
  const isDemo = isTrustedInternal && c.req.header("x-creek-demo") === "1";
  const isRateLimitExempt = isDemo || (isTrustedInternal && !limitByForwardedClient);
  const tier = await resolveRateTier(c, env, ipHash);
  const RATE_LIMIT = RATE_LIMITS[tier];
  const RATE_WINDOW = 3600_000; // 1 hour
  const windowStart = now - RATE_WINDOW;
  let remaining = RATE_LIMIT;
  let resetAt = now + RATE_WINDOW;

  if (!isRateLimitExempt) {
    if (env.KV) {
      const blocked = await env.KV.get(`blocked_ip:${ipHash}`);
      if (blocked) {
        return c.json(
          {
            error: "ip_blocked",
            message:
              "This IP has been temporarily blocked due to policy violations in an anonymous sandbox.",
          },
          403,
        );
      }
    }

    const rateInfo = await env.DB.prepare(
      "SELECT COUNT(*) as count, MIN(createdAt) as oldest FROM deployments WHERE ipHash = ? AND source != ? AND createdAt > ?",
    )
      .bind(ipHash, DEMO_SOURCE, windowStart)
      .first<{ count: number; oldest: number | null }>();

    const used = rateInfo?.count ?? 0;
    remaining = Math.max(0, RATE_LIMIT - used);
    resetAt = rateInfo?.oldest ? rateInfo.oldest + RATE_WINDOW : now + RATE_WINDOW;

    if (used >= RATE_LIMIT) {
      const retryMin = Math.max(1, Math.ceil((resetAt - now) / 60_000));
      const upgradeHint =
        tier === "unverified"
          ? "Verify as an agent for higher limits: POST /api/sandbox/agent-verify/start"
          : tier === "human_cli"
            ? "Create a free account for unlimited deploys: npx creek login"
            : "Rate limit reached even for verified agents. Please wait.";
      return c.json(
        {
          error: "rate_limited",
          message: `Sandbox deploy limit reached (${RATE_LIMIT}/hr for ${tier}). Resets in ~${retryMin} min.`,
          hint: upgradeHint,
          tier,
          retryAfter: Math.ceil((resetAt - now) / 1000),
          limit: RATE_LIMIT,
          remaining: 0,
          reset: Math.ceil(resetAt / 1000),
        },
        429,
        {
          "Retry-After": String(Math.ceil((resetAt - now) / 1000)),
          "X-RateLimit-Limit": String(RATE_LIMIT),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(Math.ceil(resetAt / 1000)),
          "X-RateLimit-Tier": tier,
        },
      );
    }

    const activeInfo = await env.DB.prepare(
      "SELECT COUNT(*) as count FROM deployments WHERE ipHash = ? AND source != ? AND status IN ('queued', 'deploying', 'active') AND expiresAt > ?",
    )
      .bind(ipHash, DEMO_SOURCE, now)
      .first<{ count: number }>();

    if ((activeInfo?.count ?? 0) >= MAX_ACTIVE_SANDBOXES_PER_IP) {
      return c.json(
        {
          error: "active_sandbox_limit",
          message: `Too many active sandboxes (max ${MAX_ACTIVE_SANDBOXES_PER_IP} per IP). Delete an existing sandbox or wait for one to expire.`,
        },
        429,
      );
    }
  }

  // Static content scan (agent-friendly, no CAPTCHA). A pure-worker deploy
  // ships zero static assets — pass hasWorker so the scan doesn't reject it
  // as empty (it has a worker / serverFiles to serve).
  const scanResult = scanBundle(body.assets, {
    hasWorker: manifest.hasWorker || hasServerFiles,
    serverFiles: body.serverFiles,
  });
  if (!scanResult.ok) {
    return c.json(
      { error: scanResult.reason, message: scanResult.detail ?? "Content policy violation" },
      400,
    );
  }

  // Generate sandbox ID and preview host
  const sandboxId = crypto.randomUUID().slice(0, 8);
  const previewHost = `${sandboxId}.${env.SANDBOX_DOMAIN}`;

  // Capture legal / audit metadata from request headers
  const country = c.req.header("cf-ipcountry") ?? null;
  const userAgent = c.req.header("user-agent") ?? null;
  const tosVersion = c.req.header("x-creek-tos-version") ?? null;
  const tosAcceptedAt = c.req.header("x-creek-tos-accepted-at") ?? null;

  // Content fingerprint for post-incident forensics
  const bundleJson = JSON.stringify(body);
  const contentHashBuf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(bundleJson),
  );
  const contentHash = [...new Uint8Array(contentHashBuf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);

  // Insert sandbox record
  const assetCount = assetPaths.length;
  await env.DB.prepare(
    `INSERT INTO deployments (id, templateId, framework, status, previewHost, source, renderMode, assetCount, ipHash, createdAt, expiresAt, country, userAgent, tosVersion, tosAcceptedAt, contentHash)
     VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      sandboxId,
      body.templateId ?? null,
      body.framework ?? null,
      previewHost,
      isDemo ? DEMO_SOURCE : (body.source ?? "cli"),
      manifest.renderMode,
      assetCount,
      ipHash,
      now,
      expiresAt,
      country,
      userAgent,
      tosVersion,
      tosAcceptedAt,
      contentHash,
    )
    .run();

  // Store raw IP in separate table (30-day retention for legal compliance)
  await env.DB.prepare("INSERT INTO sandbox_ip_log (sandboxId, rawIp, createdAt) VALUES (?, ?, ?)")
    .bind(sandboxId, ip, now)
    .run();

  // Stage bundle to R2
  const bundleKey = `bundles/${sandboxId}.json`;
  await env.ASSETS.put(bundleKey, bundleJson);

  // Deploy async via waitUntil
  c.executionCtx.waitUntil(runSandboxDeploy(env, sandboxId, previewHost, { ...body, manifest }));

  return c.json(
    {
      sandboxId,
      status: "queued",
      statusUrl: `${new URL(c.req.url).origin}/api/sandbox/${sandboxId}/status`,
      previewUrl: `https://${previewHost}`,
      expiresAt: new Date(expiresAt).toISOString(),
      tier,
    },
    202,
    {
      "X-RateLimit-Limit": String(RATE_LIMIT),
      "X-RateLimit-Remaining": String(remaining - 1), // this deploy counts
      "X-RateLimit-Reset": String(Math.ceil(resetAt / 1000)),
      "X-RateLimit-Tier": tier,
    },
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

// --- Async deploy job ---

async function runSandboxDeploy(
  env: Env,
  sandboxId: string,
  previewHost: string,
  bundle: {
    manifest: {
      assets: string[];
      hasWorker: boolean;
      entrypoint: string | null;
      mainModule?: string | null;
      renderMode: string;
      runWorkerFirst?: boolean | string[] | null;
    };
    assets: Record<string, string>;
    serverFiles?: Record<string, string>;
    framework?: string;
    // Optional cache-coherent team ID. When present, used as the hash
    // salt instead of the sandbox-specific ID. This lets CF Static Assets
    // dedup identical content across sandboxes built from the same
    // repo@commit — the second deploy uploads 0 bytes because all asset
    // hashes already exist in the dispatch namespace. The sandboxes are
    // still FULLY ISOLATED (own script name, own URL, own data) — only
    // the underlying asset storage is shared.
    cacheTeamId?: string;
    // Bundle-declared compat — required when the user's code uses newer
    // Node APIs (e.g. Astro+@astrojs/cloudflare pulls in node:fs paths
    // that CF only resolves on newer compat dates).
    compatibilityDate?: string;
    compatibilityFlags?: string[];
    bindings?: Array<{ type: string; bindingName: string }>;
    // User migrations (prisma/migrations, drizzle/, …) collected by the CLI,
    // applied to the provisioned ephemeral D1 so DB-backed routes work in the
    // preview without `creek db migrate`.
    migrations?: Array<{ name: string; statements: string[] }>;
  },
) {
  try {
    await env.DB.prepare(
      "UPDATE deployments SET status = 'deploying', activatedAt = ? WHERE id = ?",
    )
      .bind(Date.now(), sandboxId)
      .run();

    // Decode assets
    const clientAssets: Record<string, ArrayBuffer> = {};
    for (const [path, b64] of Object.entries(bundle.assets)) {
      const binary = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
      clientAssets[path] = binary.buffer;
    }

    const serverFiles: Record<string, ArrayBuffer> | undefined = bundle.serverFiles
      ? Object.fromEntries(
          Object.entries(bundle.serverFiles).map(([path, b64]) => [
            path,
            Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0)).buffer,
          ]),
        )
      : undefined;

    // "static" → "spa" (no fallback embedding needed for MPA; WfP serves
    // exact asset paths). "worker" and "ssr" both route serverFiles through
    // as the main module. Anything else defaults to "spa".
    const rm = bundle.manifest.renderMode;
    const renderMode: "spa" | "ssr" | "worker" =
      rm === "ssr" ? "ssr" : rm === "worker" ? "worker" : "spa";

    // Provision ephemeral CF resources for this sandbox — one D1/R2/KV
    // per binding declared in the bundle. Without this step, CMS-class
    // templates (EmDash, Payload, etc.) hit 1101 errors on every
    // request because `env.DB` is undefined. Provisioned resources are
    // recorded in `deployments.provisionedResources` so cleanup.ts
    // can delete them when the sandbox expires.
    const { bindings: deployBindings, provisioned } = await provisionSandboxResources(
      env,
      sandboxId,
      bundle.bindings ?? [],
    );

    if (Object.keys(provisioned).length > 0) {
      await env.DB.prepare("UPDATE deployments SET provisionedResources = ? WHERE id = ?")
        .bind(JSON.stringify(provisioned), sandboxId)
        .run();
    }

    // Apply the user's migrations to the freshly-provisioned D1 so DB-backed
    // routes (and Better Auth) work in the preview without `creek db migrate`.
    // Target DATABASE, else DB, else the first D1 (migrationDatabase).
    // Statements run in order; a failure aborts the deploy with a clear
    // message (caught below as failedStep "deploying").
    const target = migrationDatabase(provisioned);
    if (bundle.migrations?.length && target) {
      for (const migration of bundle.migrations) {
        for (const statement of migration.statements) {
          try {
            await execD1Query(env, target.id, statement);
          } catch (err) {
            throw new Error(
              `migration ${migration.name} failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }

    // Deploy to WfP sandbox namespace — single script (no branch/production variants)
    // When cacheTeamId is set (cache-hit deploy from remote-builder), use
    // it as the hash salt so CF's global asset dedup recognises identical
    // content from a prior sandbox. 0 bytes uploaded on cache hit → fast.
    const teamId = bundle.cacheTeamId ?? sandboxId;
    await deployWithAssets(
      env,
      sandboxId, // projectSlug = sandboxId (unique per sandbox — isolation)
      "sandbox", // teamSlug = "sandbox"
      sandboxId, // deploymentId = sandboxId
      {
        clientAssets,
        serverFiles,
        mainModule: bundle.manifest.mainModule ?? null,
        renderMode,
        runWorkerFirst: bundle.manifest.runWorkerFirst ?? null,
        teamId, // cache-coherent OR sandbox-unique salt
        teamSlug: "sandbox",
        projectSlug: sandboxId,
        plan: "sandbox",
        bindings: deployBindings,
        compatibilityDate: bundle.compatibilityDate,
        compatibilityFlags: bundle.compatibilityFlags,
        framework: bundle.framework,
      },
    );

    const deployDuration =
      Date.now() -
      (await env.DB.prepare("SELECT createdAt FROM deployments WHERE id = ?")
        .bind(sandboxId)
        .first<{ createdAt: number }>())!.createdAt;

    await env.DB.prepare(
      "UPDATE deployments SET status = 'active', deployDurationMs = ? WHERE id = ?",
    )
      .bind(deployDuration, sandboxId)
      .run();

    // Cleanup staged bundle
    await env.ASSETS.delete(`bundles/${sandboxId}.json`);
  } catch (err) {
    await env.DB.prepare(
      "UPDATE deployments SET status = 'failed', failedStep = 'deploying', errorMessage = ? WHERE id = ?",
    )
      .bind(err instanceof Error ? err.message : String(err), sandboxId)
      .run();
  }
}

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
