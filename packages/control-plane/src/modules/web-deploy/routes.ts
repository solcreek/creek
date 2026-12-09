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
import { requirePlatformAdmin } from "../tenant/platform-admin.js";
import { publicRoute } from "../tenant/scope-guard.js";

type AppEnv = { Bindings: Env };

export const webDeploy = new Hono<AppEnv>();

const LOGIN_URL = "https://app.creek.dev/login";

// POST /web-deploy — disabled (anonymous sandbox deploys turned off)
webDeploy.post("/", publicRoute, async (c) => {
  return c.json(
    {
      error: "sandbox_disabled",
      message:
        "Anonymous web deploys have been disabled. Sign in at https://app.creek.dev/login to deploy.",
      loginUrl: LOGIN_URL,
    },
    403,
  );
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

// GET /web-deploy/preflight — disabled along with anonymous web deploys.
// Must be defined BEFORE /:buildId so Hono routes it correctly.
webDeploy.get("/preflight", publicRoute, async (c) => {
  return c.json(
    {
      cached: false,
      error: "sandbox_disabled",
      message: "Anonymous web deploys have been disabled.",
      loginUrl: LOGIN_URL,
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
