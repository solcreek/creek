/**
 * Web Deploy — public routes (no auth required).
 *
 * POST /web-deploy          → trigger build + deploy to sandbox
 * GET  /web-deploy/:id      → poll build status
 *
 * These routes are called from creek.dev/new (browser) and are
 * rate-limited by IP. No login required — uses sandbox infrastructure.
 *
 * Exception: GET /web-deploy/list lists every visitor's deploy, so it
 * requires a platform admin.
 */

import { Hono } from "hono";
import type { Env } from "../../types.js";
import { isAllowedOrigin } from "../tenant/origin-guard.js";
import { requirePlatformAdmin } from "../tenant/platform-admin.js";
import { buildAndDeploy, updateStatus, hashIp, type DeployRequest } from "./build-and-deploy.js";
import { publicRoute } from "../tenant/scope-guard.js";
import { TURNSTILE_HEADER, extractClientIp, verifyTurnstileToken } from "../turnstile/verify.js";

type AppEnv = { Bindings: Env };

export const webDeploy = new Hono<AppEnv>();

// POST /web-deploy — trigger build
webDeploy.post("/", publicRoute, async (c) => {
  // CSRF: only allow creek.dev origins (shared allowlist with originGuard)
  const origin = c.req.header("origin");
  if (origin && !isAllowedOrigin(origin)) {
    return c.json({ error: "forbidden" }, 403);
  }

  let body: DeployRequest;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }

  // Validate
  if (body.type === "repo") {
    return c.json(
      {
        error: "repo_deploy_requires_auth",
        message:
          "Deploying custom Git repositories requires a Creek account. Sign in at https://app.creek.dev/login or run `creek login`.",
        loginUrl: "https://app.creek.dev/login",
      },
      403,
    );
  }

  if (body.type !== "template") {
    return c.json({ error: "type must be 'template' or 'repo'" }, 400);
  }

  if (!body.template || !/^[a-zA-Z0-9_-]+$/.test(body.template)) {
    return c.json({ error: "Invalid template name" }, 400);
  }

  // Turnstile bot verification before KV rate-limit writes
  const turnstileResult = await verifyTurnstileToken({
    secret: c.env.TURNSTILE_WWW_SECRET,
    hostnames: c.env.TURNSTILE_WWW_HOSTNAMES,
    token: c.req.header(TURNSTILE_HEADER) ?? body["cf-turnstile-response"],
    expectedAction: "web-deploy",
    remoteIp: extractClientIp(c.req.raw.headers),
    failClosedWhenUnconfigured: Boolean(c.env.BETTER_AUTH_URL?.startsWith("https://")),
  });
  if (!turnstileResult.ok) {
    return c.json(
      { error: "turnstile_failed", message: "Verification failed. Please try again." },
      403,
    );
  }

  const ip = c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "unknown";

  // Rate limit: 3/hr per IP for anonymous template previews
  const rateLimitKey = `rate:${hashIp(ip)}`;
  const currentCount = parseInt((await c.env.BUILD_STATUS.get(rateLimitKey)) || "0");
  if (currentCount >= 3) {
    return c.json(
      {
        error: "rate_limited",
        message:
          "You've used all 3 free template previews this hour. Sign in at https://app.creek.dev/login or wait.",
        retryAfter: 3600,
      },
      429,
    );
  }
  await c.env.BUILD_STATUS.put(rateLimitKey, String(currentCount + 1), { expirationTtl: 3600 });

  // Generate build ID
  const buildId = crypto.randomUUID().slice(0, 12);

  // Store initial status + enqueue build
  await updateStatus(c.env, buildId, {
    status: "building",
    type: body.type,
    createdAt: new Date().toISOString(),
  });

  await buildAndDeploy(buildId, body, c.env);

  return c.json({ buildId, statusUrl: `/web-deploy/${buildId}` }, 202);
});

// GET /web-deploy/list — aggregated deployments (KV in-flight + sandbox-db history).
// Platform admin only: the result holds every visitor's preview URL.
webDeploy.get("/list", requirePlatformAdmin, async (c) => {
  // 1. KV: in-flight builds
  const keys = await c.env.BUILD_STATUS.list({ prefix: "build:" });
  const kvBuilds = await Promise.all(
    keys.keys.map(async (key) => {
      const data = await c.env.BUILD_STATUS.get(key.name);
      if (!data) return null;
      const parsed = JSON.parse(data);
      return { ...parsed, source: "kv", environment: "sandbox", trigger: "web" };
    }),
  );

  // 2. Sandbox-db: recent deployments (via sandbox-api internal endpoint)
  let sandboxDeploys: any[] = [];
  try {
    const res = await fetch(`${c.env.SANDBOX_API_URL}/api/deployments/recent`, {
      headers: { "X-Internal-Secret": c.env.INTERNAL_SECRET },
    });
    if (res.ok) {
      sandboxDeploys = ((await res.json()) as any[]).map((d) => ({ ...d, source: "db" }));
    }
  } catch {
    // sandbox-api unreachable — return KV data only
  }

  // 3. Merge + deduplicate (KV buildId may match sandbox deploymentId)
  const seen = new Set<string>();
  const merged: any[] = [];
  for (const item of [...kvBuilds.filter(Boolean), ...sandboxDeploys]) {
    const id = item.buildId || item.deploymentId;
    if (id && !seen.has(id)) {
      seen.add(id);
      merged.push(item);
    }
  }

  // 4. Sort by time descending
  merged.sort((a, b) =>
    (b.createdAt || b.updatedAt || "").localeCompare(a.createdAt || a.updatedAt || ""),
  );

  return c.json(merged);
});

// GET /web-deploy/preflight — custom repo deploys require sign-in.
// Must be defined BEFORE /:buildId so Hono routes it correctly.
webDeploy.get("/preflight", publicRoute, async (c) => {
  return c.json(
    {
      cached: false,
      error: "repo_deploy_requires_auth",
      message: "Custom repository deploys require sign-in.",
      loginUrl: "https://app.creek.dev/login",
    },
    403,
  );
});

// GET /web-deploy/:buildId — poll status
webDeploy.get("/:buildId", publicRoute, async (c) => {
  const buildId = c.req.param("buildId");
  const data = await c.env.BUILD_STATUS.get(`build:${buildId}`);
  if (!data) return c.json({ error: "Build not found" }, 404);
  return c.json(JSON.parse(data));
});
