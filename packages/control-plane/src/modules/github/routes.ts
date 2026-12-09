/**
 * Authenticated GitHub routes — called by the dashboard.
 * Protected by tenantMiddleware (user must be logged in).
 */

import { Hono } from "hono";
import type { D1Database } from "@cloudflare/workers-types";
import type { Env } from "../../types.js";
import type { TenantContext } from "../tenant/types.js";
import {
  exchangeInstallationToken,
  exchangeUserOAuthCode,
  getAppInstallation,
  getAuthenticatedGitHubUserId,
  getLatestCommit,
  getRepoInfo,
  getRepoInstallationId,
  isGitHubOrgAdmin,
  listInstallationRepos,
  userHasInstallationAccess,
} from "./api.js";
import { handlePush } from "./handlers.js";
import { scanRepo } from "./scan.js";
import { resolveProject } from "../tenant/resolve-project.js";
import { requirePermission } from "../tenant/permissions.js";
import { requireScopes } from "../tenant/scope-guard.js";

type GitHubEnv = {
  Bindings: Env;
  Variables: TenantContext;
};

const github = new Hono<GitHubEnv>();

const GITHUB_APP_SLUG = "creek-deploy";
const INSTALL_STATE_IDENTIFIER = "github-install-state";
const INSTALL_SENDER_IDENTIFIER = "github-install-sender";
const INSTALL_STATE_TTL_MS = 15 * 60 * 1000;

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function randomStateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

function safeReturnTo(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 512) return null;
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return null;
  if (/[\u0000-\u001f]/.test(value)) return null;
  return value;
}

async function matchesRecordedSender(
  db: D1Database,
  installationId: number,
  githubUserId: string,
): Promise<boolean> {
  const senderRow = await db
    .prepare("SELECT value, expiresAt FROM verification WHERE id = ? AND identifier = ?")
    .bind(`github-install-sender:${installationId}`, INSTALL_SENDER_IDENTIFIER)
    .first<{ value: string; expiresAt: number }>();

  if (!senderRow || senderRow.expiresAt < Date.now()) return false;

  try {
    const parsed = JSON.parse(senderRow.value) as { senderId?: unknown };
    return typeof parsed.senderId === "string" && parsed.senderId === githubUserId;
  } catch {
    return false;
  }
}

type OwnershipCheckResult =
  | { ok: true }
  | { ok: false; reason: "github_account_required" | "forbidden" };

/**
 * Confirm the caller controls the GitHub installation being claimed.
 * Prefers a short-lived GitHub App OAuth code when client credentials are
 * configured, otherwise matches the caller's linked GitHub account against the
 * installation's owner (User) or recorded installer (Organization).
 */
async function verifyInstallationOwnership(
  env: Env,
  userId: string,
  installationId: number,
  code?: string,
): Promise<OwnershipCheckResult> {
  if (code && env.GITHUB_APP_CLIENT_ID && env.GITHUB_APP_CLIENT_SECRET) {
    const token = await exchangeUserOAuthCode(
      env.GITHUB_APP_CLIENT_ID,
      env.GITHUB_APP_CLIENT_SECRET,
      code,
    );
    if (token) {
      const matched = await userHasInstallationAccess(token, installationId);
      if (!matched) return { ok: false, reason: "forbidden" };

      const ghUserId = await getAuthenticatedGitHubUserId(token);

      if (matched.account.type === "User") {
        return ghUserId !== null && String(matched.account.id) === ghUserId
          ? { ok: true }
          : { ok: false, reason: "forbidden" };
      }

      if (matched.account.type === "Organization") {
        if (ghUserId && (await matchesRecordedSender(env.DB, installationId, ghUserId))) {
          return { ok: true };
        }
        if (await isGitHubOrgAdmin(token, matched.account.login)) {
          return { ok: true };
        }
        return { ok: false, reason: "forbidden" };
      }

      return { ok: false, reason: "forbidden" };
    }
  }

  const ghAccount = await env.DB.prepare(
    "SELECT accountId FROM account WHERE userId = ? AND providerId = 'github'",
  )
    .bind(userId)
    .first<{ accountId: string }>();

  if (!ghAccount?.accountId) {
    return { ok: false, reason: "github_account_required" };
  }

  const ghInst = await getAppInstallation(env, installationId);
  if (!ghInst) return { ok: false, reason: "forbidden" };

  if (ghInst.account.type === "User") {
    return String(ghInst.account.id) === ghAccount.accountId
      ? { ok: true }
      : { ok: false, reason: "forbidden" };
  }

  if (ghInst.account.type === "Organization") {
    return (await matchesRecordedSender(env.DB, installationId, ghAccount.accountId))
      ? { ok: true }
      : { ok: false, reason: "forbidden" };
  }

  return { ok: false, reason: "forbidden" };
}

// --- List installations for current team ---

github.get(
  "/installations",
  requireScopes("github:read"),
  requirePermission("project:read"),
  async (c) => {
    const teamId = c.get("teamId");

    const rows = await c.env.DB.prepare(
      "SELECT * FROM github_installation WHERE organizationId = ? ORDER BY updatedAt DESC",
    )
      .bind(teamId)
      .all();

    return c.json(rows.results);
  },
);

// --- Issue a single-use state token before redirecting to GitHub App setup ---

github.post(
  "/installations/state",
  requireScopes("github:write"),
  requirePermission("project:create"),
  async (c) => {
    const user = c.get("user");
    const teamId = c.get("teamId");
    const body = (await c.req.json().catch(() => ({}))) as { returnTo?: unknown };
    const returnTo = safeReturnTo(body.returnTo);
    const state = randomStateToken();
    const now = Date.now();
    const expiresAt = now + INSTALL_STATE_TTL_MS;
    const value = JSON.stringify({ userId: user.id, teamId, returnTo });

    await c.env.DB.batch([
      c.env.DB.prepare(
        "DELETE FROM verification WHERE identifier IN (?, ?) AND expiresAt < ?",
      ).bind(INSTALL_STATE_IDENTIFIER, INSTALL_SENDER_IDENTIFIER, now),
      c.env.DB.prepare(
        `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(state, INSTALL_STATE_IDENTIFIER, value, expiresAt, now, now),
    ]);

    return c.json(
      {
        state,
        installUrl: `https://github.com/apps/${GITHUB_APP_SLUG}/installations/new?state=${encodeURIComponent(state)}`,
      },
      201,
    );
  },
);

// --- Claim an installation (associate with current team) ---

github.post(
  "/installations/:id/claim",
  requireScopes("github:write"),
  requirePermission("project:create"),
  async (c) => {
    const user = c.get("user");
    const teamId = c.get("teamId");
    const installationId = parsePositiveInt(c.req.param("id"));

    if (!installationId) {
      return c.json({ error: "validation", message: "Invalid installation ID" }, 400);
    }

    const body = (await c.req.json().catch(() => ({}))) as { state?: unknown; code?: unknown };
    const state = typeof body.state === "string" ? body.state : "";
    const code = typeof body.code === "string" && body.code.length > 0 ? body.code : undefined;

    if (!state) {
      return c.json({ error: "validation", message: "Setup state is required" }, 400);
    }

    const now = Date.now();
    const stateRow = await c.env.DB.prepare(
      "SELECT value, expiresAt FROM verification WHERE id = ? AND identifier = ?",
    )
      .bind(state, INSTALL_STATE_IDENTIFIER)
      .first<{ value: string; expiresAt: number }>();

    if (!stateRow) {
      return c.json({ error: "invalid_state", message: "Invalid or expired setup state" }, 403);
    }

    if (stateRow.expiresAt < now) {
      await c.env.DB.prepare("DELETE FROM verification WHERE id = ? AND identifier = ?")
        .bind(state, INSTALL_STATE_IDENTIFIER)
        .run();
      return c.json({ error: "invalid_state", message: "Invalid or expired setup state" }, 403);
    }

    let statePayload: { userId?: unknown; teamId?: unknown; returnTo?: unknown } | null = null;
    try {
      statePayload = JSON.parse(stateRow.value) as {
        userId?: unknown;
        teamId?: unknown;
        returnTo?: unknown;
      };
    } catch {
      statePayload = null;
    }

    if (!statePayload || statePayload.userId !== user.id || statePayload.teamId !== teamId) {
      return c.json({ error: "invalid_state", message: "Invalid or expired setup state" }, 403);
    }

    const returnTo = safeReturnTo(statePayload.returnTo);

    // Check installation exists
    const installation = await c.env.DB.prepare(
      "SELECT id, organizationId FROM github_installation WHERE id = ?",
    )
      .bind(installationId)
      .first<{ id: number; organizationId: string | null }>();

    if (!installation) {
      return c.json({ error: "not_found", message: "Installation not found" }, 404);
    }

    if (installation.organizationId === teamId) {
      const consumed = await c.env.DB.prepare(
        "DELETE FROM verification WHERE id = ? AND identifier = ? RETURNING id",
      )
        .bind(state, INSTALL_STATE_IDENTIFIER)
        .first<{ id: string }>();
      if (!consumed) {
        return c.json({ error: "invalid_state", message: "Invalid or expired setup state" }, 403);
      }
      return c.json({ ok: true, returnTo });
    }

    // If already claimed by another team, reject
    if (installation.organizationId && installation.organizationId !== teamId) {
      return c.json(
        { error: "conflict", message: "Installation already claimed by another team" },
        409,
      );
    }

    const ownership = await verifyInstallationOwnership(c.env, user.id, installationId, code);
    if (!ownership.ok) {
      if (ownership.reason === "github_account_required") {
        return c.json(
          {
            error: "github_account_required",
            message: "Link your GitHub account to complete installation setup",
          },
          403,
        );
      }
      return c.json(
        {
          error: "forbidden",
          message: "Unable to verify GitHub installation ownership for this account",
        },
        403,
      );
    }

    // Consume the single-use setup state atomically before updating the installation row
    const consumed = await c.env.DB.prepare(
      "DELETE FROM verification WHERE id = ? AND identifier = ? RETURNING id",
    )
      .bind(state, INSTALL_STATE_IDENTIFIER)
      .first<{ id: string }>();

    if (!consumed) {
      return c.json({ error: "invalid_state", message: "Invalid or expired setup state" }, 403);
    }

    // Claim atomically and clean up temporary sender hint
    await c.env.DB.batch([
      c.env.DB.prepare(
        "UPDATE github_installation SET organizationId = ?, updatedAt = ? WHERE id = ? AND (organizationId IS NULL OR organizationId = ?)",
      ).bind(teamId, now, installationId, teamId),
      c.env.DB.prepare("DELETE FROM verification WHERE id = ? AND identifier = ?").bind(
        `github-install-sender:${installationId}`,
        INSTALL_SENDER_IDENTIFIER,
      ),
    ]);

    const updated = await c.env.DB.prepare(
      "SELECT organizationId FROM github_installation WHERE id = ?",
    )
      .bind(installationId)
      .first<{ organizationId: string | null }>();

    if (updated?.organizationId !== teamId) {
      return c.json(
        { error: "conflict", message: "Installation already claimed by another team" },
        409,
      );
    }

    return c.json({ ok: true, returnTo });
  },
);

// --- List repos for an installation (with scan data) ---

github.get(
  "/installations/:id/repos",
  requireScopes("github:read"),
  requirePermission("project:read"),
  async (c) => {
    const teamId = c.get("teamId");
    const installationId = parsePositiveInt(c.req.param("id"));

    if (!installationId) {
      return c.json({ error: "validation", message: "Invalid installation ID" }, 400);
    }

    // Verify installation belongs to this team
    const installation = await c.env.DB.prepare(
      "SELECT id FROM github_installation WHERE id = ? AND organizationId = ?",
    )
      .bind(installationId, teamId)
      .first();

    if (!installation) {
      return c.json({ error: "not_found", message: "Installation not found for this team" }, 404);
    }

    // Get installation token + list repos from GitHub
    const token = await exchangeInstallationToken(c.env, installationId);
    const repos = await listInstallationRepos(token);

    // Get scan data
    const scans = await c.env.DB.prepare("SELECT * FROM repo_scan WHERE installationId = ?")
      .bind(installationId)
      .all<{
        repoOwner: string;
        repoName: string;
        framework: string | null;
        configType: string | null;
        bindings: string | null;
        envHints: string | null;
        deployable: number;
        scannedAt: number;
      }>();

    const scanMap = new Map(scans.results.map((s) => [`${s.repoOwner}/${s.repoName}`, s]));

    // Merge GitHub repo data with scan results
    const enriched = repos.map((repo) => {
      const scan = scanMap.get(repo.full_name);
      return {
        ...repo,
        scan: scan
          ? {
              framework: scan.framework,
              configType: scan.configType,
              bindings: scan.bindings ? JSON.parse(scan.bindings) : [],
              envHints: scan.envHints ? JSON.parse(scan.envHints) : [],
              deployable: !!scan.deployable,
              scannedAt: scan.scannedAt,
            }
          : null,
      };
    });

    return c.json(enriched);
  },
);

// --- Connect repo to project ---

github.post(
  "/connect",
  requireScopes("github:write", "deploy:production"),
  requirePermission("project:create", "deploy:create"),
  async (c) => {
    const teamId = c.get("teamId");
    const body = await c.req.json<{
      projectId: string;
      installationId: number;
      repoOwner: string;
      repoName: string;
      productionBranch?: string;
    }>();

    if (
      !body.projectId ||
      typeof body.installationId !== "number" ||
      !Number.isSafeInteger(body.installationId) ||
      body.installationId <= 0 ||
      !body.repoOwner ||
      !body.repoName
    ) {
      return c.json(
        {
          error: "validation",
          message: "projectId, installationId, repoOwner, repoName are required",
        },
        400,
      );
    }

    // Verify project belongs to this team
    const project = await c.env.DB.prepare(
      "SELECT id FROM project WHERE id = ? AND organizationId = ?",
    )
      .bind(body.projectId, teamId)
      .first();

    if (!project) {
      return c.json({ error: "not_found", message: "Project not found" }, 404);
    }

    // Verify installation belongs to this team
    const installation = await c.env.DB.prepare(
      "SELECT id FROM github_installation WHERE id = ? AND organizationId = ?",
    )
      .bind(body.installationId, teamId)
      .first();

    if (!installation) {
      return c.json({ error: "not_found", message: "Installation not found for this team" }, 404);
    }

    // Verify the repository is covered by this installation
    const repoInstallationId = await getRepoInstallationId(c.env, body.repoOwner, body.repoName);
    if (repoInstallationId !== body.installationId) {
      return c.json(
        { error: "not_found", message: "Repository is not accessible through this installation" },
        404,
      );
    }

    // Check for existing connection on this project
    const existing = await c.env.DB.prepare("SELECT id FROM github_connection WHERE projectId = ?")
      .bind(body.projectId)
      .first();

    if (existing) {
      return c.json(
        {
          error: "conflict",
          message: "Project already has a GitHub connection. Disconnect first.",
        },
        409,
      );
    }

    // Check repo not already connected to another project
    const repoConnected = await c.env.DB.prepare(
      "SELECT projectId FROM github_connection WHERE repoOwner = ? AND repoName = ?",
    )
      .bind(body.repoOwner, body.repoName)
      .first<{ projectId: string }>();

    if (repoConnected) {
      return c.json(
        { error: "conflict", message: `This repo is already connected to another project` },
        409,
      );
    }

    // Fetch GitHub's internal repo ID so we can survive a repo rename/transfer
    // (repoOwner/repoName become stale, repoId stays). If this fails we still
    // create the row — the ID can be backfilled later — but we warn in the log.
    let repoId: number | null = null;
    try {
      const token = await exchangeInstallationToken(c.env, body.installationId);
      const info = await getRepoInfo(token, body.repoOwner, body.repoName);
      repoId = info?.id ?? null;
    } catch (err) {
      console.warn(
        `[github/connect] failed to fetch repo info for ${body.repoOwner}/${body.repoName}:`,
        err,
      );
    }

    const id = crypto.randomUUID();
    const productionBranch = body.productionBranch ?? "main";
    // One batch (a single transaction): the connection and the project must
    // never disagree about the production branch, even for a moment — GitHub
    // deploys decide production from the connection, while API deploys and
    // API key scope checks read project.productionBranch.
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO github_connection (id, projectId, installationId, repoId, repoOwner, repoName, productionBranch, autoDeployEnabled, previewEnabled, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?)`,
      ).bind(
        id,
        body.projectId,
        body.installationId,
        repoId,
        body.repoOwner,
        body.repoName,
        productionBranch,
        Date.now(),
      ),
      c.env.DB.prepare(
        "UPDATE project SET githubRepo = ?, productionBranch = ?, updatedAt = ? WHERE id = ?",
      ).bind(`${body.repoOwner}/${body.repoName}`, productionBranch, Date.now(), body.projectId),
    ]);

    return c.json({ ok: true, connectionId: id, repoId }, 201);
  },
);

// --- Trigger initial deploy from latest commit on production branch ---

github.post(
  "/deploy-latest",
  requireScopes("deploy:production"),
  requirePermission("deploy:create"),
  async (c) => {
    const teamId = c.get("teamId");
    const body = await c.req.json<{ projectId: string }>();

    if (!body.projectId) {
      return c.json({ error: "validation", message: "projectId is required" }, 400);
    }

    // Accept either the project UUID or slug — the dashboard's project detail
    // route (/projects/$projectId) allows both forms in the URL, and the
    // existing GET /projects/:idOrSlug endpoint mirrors this. Resolve to the
    // canonical UUID before looking up the GitHub connection so either works.
    const project = await resolveProject(c.env.DB, body.projectId, teamId);

    if (!project) {
      return c.json({ error: "not_found", message: "Project not found" }, 404);
    }

    // Load connection + verify team ownership of both project and installation
    const connection = await c.env.DB.prepare(
      `SELECT gc.installationId, gc.repoOwner, gc.repoName, gc.productionBranch
       FROM github_connection gc
       JOIN project p ON gc.projectId = p.id
       JOIN github_installation gi ON gc.installationId = gi.id
       WHERE gc.projectId = ? AND p.organizationId = ? AND gi.organizationId = ?`,
    )
      .bind(project.id, teamId, teamId)
      .first<{
        installationId: number;
        repoOwner: string;
        repoName: string;
        productionBranch: string;
      }>();

    if (!connection) {
      return c.json({ error: "not_found", message: "Project has no GitHub connection" }, 404);
    }

    // Exchange token and fetch latest commit on production branch
    const token = await exchangeInstallationToken(c.env, connection.installationId);
    const commit = await getLatestCommit(
      token,
      connection.repoOwner,
      connection.repoName,
      connection.productionBranch,
    );
    if (!commit) {
      return c.json(
        {
          error: "not_found",
          message: `Branch '${connection.productionBranch}' not found on ${connection.repoOwner}/${connection.repoName}`,
        },
        404,
      );
    }

    // Synthesize a push payload and dispatch handlePush in background
    const payload = {
      ref: `refs/heads/${connection.productionBranch}`,
      after: commit.sha,
      head_commit: { message: commit.message },
      repository: {
        owner: { login: connection.repoOwner },
        name: connection.repoName,
        clone_url: `https://github.com/${connection.repoOwner}/${connection.repoName}.git`,
      },
      installation: { id: connection.installationId },
    };

    c.executionCtx.waitUntil(
      handlePush(c.env, payload).catch((err) => {
        console.error("[deploy-latest] handlePush failed:", err);
      }),
    );

    return c.json({ ok: true, commitSha: commit.sha, branch: connection.productionBranch });
  },
);

// --- Disconnect ---

github.delete(
  "/connections/:id",
  requireScopes("github:write"),
  requirePermission("project:create"),
  async (c) => {
    const teamId = c.get("teamId");
    const connectionId = c.req.param("id");

    // Verify connection belongs to a project in this team
    const connection = await c.env.DB.prepare(
      `SELECT gc.id, gc.projectId FROM github_connection gc
     JOIN project p ON gc.projectId = p.id
     WHERE gc.id = ? AND p.organizationId = ?`,
    )
      .bind(connectionId, teamId)
      .first<{ id: string; projectId: string }>();

    if (!connection) {
      return c.json({ error: "not_found", message: "Connection not found" }, 404);
    }

    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM github_connection WHERE id = ?").bind(connectionId),
      c.env.DB.prepare("UPDATE project SET githubRepo = NULL, updatedAt = ? WHERE id = ?").bind(
        Date.now(),
        connection.projectId,
      ),
    ]);

    return c.json({ ok: true });
  },
);

// --- Get the connection for a single project (team-scoped) ---

github.get(
  "/connections/by-project/:projectId",
  requireScopes("github:read"),
  requirePermission("project:read"),
  async (c) => {
    const teamId = c.get("teamId");
    const projectIdOrSlug = c.req.param("projectId");

    // Accept either the UUID or the slug — the dashboard's project detail
    // route renders under both forms.
    const project = await resolveProject(c.env.DB, projectIdOrSlug, teamId);

    if (!project) {
      return c.json({ error: "not_found", message: "Project not found" }, 404);
    }

    const connection = await c.env.DB.prepare(
      `SELECT id, projectId, installationId, repoOwner, repoName,
            productionBranch, autoDeployEnabled, previewEnabled, createdAt
     FROM github_connection
     WHERE projectId = ?`,
    )
      .bind(project.id)
      .first();

    // Null (not an error) when the project has no connection — the UI uses
    // this to decide between showing the connection card and the picker.
    return c.json({ connection: connection ?? null });
  },
);

// --- List connections for team ---

github.get(
  "/connections",
  requireScopes("github:read"),
  requirePermission("project:read"),
  async (c) => {
    const teamId = c.get("teamId");

    const rows = await c.env.DB.prepare(
      `SELECT gc.*, p.slug as projectSlug FROM github_connection gc
     JOIN project p ON gc.projectId = p.id
     WHERE p.organizationId = ?
     ORDER BY gc.createdAt DESC`,
    )
      .bind(teamId)
      .all();

    return c.json(rows.results);
  },
);

// --- Trigger re-scan ---

github.post(
  "/scan/:owner/:repo",
  requireScopes("github:write"),
  requirePermission("project:create"),
  async (c) => {
    const teamId = c.get("teamId");
    const owner = c.req.param("owner");
    const repo = c.req.param("repo");

    // Find installation for this repo that belongs to this team
    const scan = await c.env.DB.prepare(
      `SELECT rs.installationId FROM repo_scan rs
     JOIN github_installation gi ON rs.installationId = gi.id
     WHERE rs.repoOwner = ? AND rs.repoName = ? AND gi.organizationId = ?`,
    )
      .bind(owner, repo, teamId)
      .first<{ installationId: number }>();

    if (!scan) {
      return c.json({ error: "not_found", message: "Repo not found or not accessible" }, 404);
    }

    const token = await exchangeInstallationToken(c.env, scan.installationId);
    const result = await scanRepo(token, owner, repo);

    // Update scan cache
    await c.env.DB.prepare(
      `INSERT INTO repo_scan (repoOwner, repoName, installationId, framework, configType, bindings, envHints, deployable, scannedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repoOwner, repoName) DO UPDATE SET
       framework = ?, configType = ?, bindings = ?, envHints = ?, deployable = ?, scannedAt = ?`,
    )
      .bind(
        owner,
        repo,
        scan.installationId,
        result.framework,
        result.configType,
        JSON.stringify(result.bindings),
        JSON.stringify(result.envHints),
        result.deployable ? 1 : 0,
        Date.now(),
        result.framework,
        result.configType,
        JSON.stringify(result.bindings),
        JSON.stringify(result.envHints),
        result.deployable ? 1 : 0,
        Date.now(),
      )
      .run();

    return c.json(result);
  },
);

export { github };
