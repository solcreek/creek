import { Hono, type Context } from "hono";
import type { D1Database } from "@cloudflare/workers-types";
import type { Env, AuthUser } from "../../types.js";
import type { AuditRequestContext } from "../audit/types.js";
import { recordAudit } from "../audit/service.js";
import { projectCleanupStatement } from "../resources/service.js";
import { requirePermission } from "../tenant/permissions.js";
import { resolveProject } from "../tenant/resolve-project.js";
import { requireScopes } from "../tenant/scope-guard.js";
import { isMissingPrimaryColumn } from "../domains/primary.js";
import {
  acquireAccessLease,
  managedAccessOf,
  releaseAccessLease,
  removeManagedApps,
} from "../domains/access-managed.js";

type ProjectEnv = {
  Bindings: Env;
  Variables: {
    user: AuthUser;
    teamId: string;
    teamSlug: string;
    memberRole?: string;
    auditCtx: AuditRequestContext;
  };
};

const projects = new Hono<ProjectEnv>();

projects.get("/", requireScopes("project:read"), async (c) => {
  const teamId = c.get("teamId");
  const teamSlug = c.get("teamSlug");
  // One query for the whole list: each project with what production serves
  // and its newest deployment, so a list row needs no request of its own.
  const list = (primaryDomain: string) =>
    c.env.DB.prepare(
      `SELECT p.*,
         (SELECT d.status FROM deployment d WHERE d.id = p.productionDeploymentId)
           AS _productionStatus,
         ${primaryDomain} AS _primaryDomain,
         (SELECT json_object('id', d.id, 'status', d.status,
                             'triggerType', d.triggerType, 'createdAt', d.createdAt)
           FROM deployment d WHERE d.projectId = p.id
           ORDER BY d.version DESC LIMIT 1) AS _lastDeployment
       FROM project p WHERE p.organizationId = ? ORDER BY p.updatedAt DESC`,
    )
      .bind(teamId)
      .all<
        Record<string, unknown> & {
          slug: string;
          _productionStatus: string | null;
          _primaryDomain: string | null;
          _lastDeployment: string | null;
        }
      >();
  let rows;
  try {
    rows = await list(
      `(SELECT cd.hostname FROM custom_domain cd
         WHERE cd.projectId = p.id AND cd.status = 'active' AND cd.isPrimary = 1
         LIMIT 1)`,
    );
  } catch (err) {
    // Before migration 0014 there is no primary domain: the list still
    // answers, with the default hostname (domains/primary.ts).
    if (!isMissingPrimaryColumn(err)) throw err;
    rows = await list("NULL");
  }

  return c.json(
    (rows.results ?? []).map(({ _productionStatus, _primaryDomain, _lastDeployment, ...p }) => ({
      ...p,
      // The same address the deployments list gives production: the primary
      // custom domain when one is active, else {slug}-{team}.{domain}.
      productionUrl:
        _productionStatus === "active"
          ? `https://${_primaryDomain ?? `${p.slug}-${teamSlug}.${c.env.CREEK_DOMAIN}`}`
          : null,
      lastDeployment: _lastDeployment
        ? (JSON.parse(_lastDeployment) as {
            id: string;
            status: string;
            triggerType: string;
            createdAt: number;
          })
        : null,
    })),
  );
});

projects.post(
  "/",
  requireScopes("project:write"),
  requirePermission("project:create"),
  async (c) => {
    const teamId = c.get("teamId");
    const body = await c.req.json<{
      slug: string;
      framework?: string;
      githubRepo?: string;
      // Opt-in: when true and the requested slug is taken inside the team,
      // the server auto-appends a numeric suffix (`-2`, `-3`, ...) until it
      // finds a free slug instead of returning 409. Used by the dashboard
      // GitHub import flow where the caller doesn't want to block on slug
      // collisions between repos of the same name across different orgs.
      autoResolveSlug?: boolean;
    }>();

    if (!body.slug || !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(body.slug)) {
      return c.json(
        {
          error: "validation",
          message: "Slug must be lowercase alphanumeric with hyphens, cannot start/end with hyphen",
        },
        400,
      );
    }

    if (body.slug.includes("-git-")) {
      return c.json(
        { error: "validation", message: "Slug cannot contain '-git-' (reserved for branch URLs)" },
        400,
      );
    }

    // Find a free slug. In strict mode (the default) we return 409 on any
    // collision. In auto-resolve mode we walk base, base-2, base-3... until
    // the team has no project with that slug.
    const resolvedSlug = await findFreeSlug(
      c.env.DB,
      teamId,
      body.slug,
      body.autoResolveSlug ?? false,
    );
    if (resolvedSlug === null) {
      return c.json({ error: "conflict", message: "Project slug already taken in this team" }, 409);
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    await c.env.DB.prepare(
      `INSERT INTO project (id, slug, organizationId, framework, githubRepo, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, resolvedSlug, teamId, body.framework ?? null, body.githubRepo ?? null, now, now)
      .run();

    const project = await c.env.DB.prepare("SELECT * FROM project WHERE id = ?").bind(id).first();

    await recordAudit(
      c.env.DB,
      c.get("user"),
      c.get("teamId"),
      {
        action: "project.create",
        resourceType: "project",
        resourceId: id,
        metadata: { slug: resolvedSlug, requestedSlug: body.slug },
      },
      c.get("auditCtx"),
    );

    return c.json({ project }, 201);
  },
);

/**
 * Resolve a project slug inside a team, optionally appending a numeric suffix
 * on collision. Returns:
 *   - the input slug if it's free
 *   - `${base}-N` (N = 2, 3, ...) if auto-resolve is on and base is taken
 *   - null if auto-resolve is off and base is taken
 *
 * Caps at 100 attempts so a pathologically crowded team doesn't loop forever.
 */
async function findFreeSlug(
  db: D1Database,
  teamId: string,
  baseSlug: string,
  autoResolve: boolean,
): Promise<string | null> {
  const existing = await db
    .prepare("SELECT id FROM project WHERE slug = ? AND organizationId = ?")
    .bind(baseSlug, teamId)
    .first();

  if (!existing) return baseSlug;
  if (!autoResolve) return null;

  for (let n = 2; n <= 100; n++) {
    const candidate = `${baseSlug}-${n}`;
    const row = await db
      .prepare("SELECT id FROM project WHERE slug = ? AND organizationId = ?")
      .bind(candidate, teamId)
      .first();
    if (!row) return candidate;
  }

  return null; // 100 consecutive collisions — give up
}

projects.get("/:idOrSlug", requireScopes("project:read"), async (c) => {
  const teamId = c.get("teamId");
  const param = c.req.param("idOrSlug");

  const project = await c.env.DB.prepare(
    "SELECT * FROM project WHERE (id = ? OR slug = ?) AND organizationId = ?",
  )
    .bind(param, param, teamId)
    .first();

  if (!project) {
    return c.json({ error: "not_found", message: "Project not found" }, 404);
  }

  return c.json(project);
});

projects.delete(
  "/:idOrSlug",
  requireScopes("project:delete"),
  requirePermission("project:delete"),
  async (c) => {
    const teamId = c.get("teamId");
    const param = c.req.param("idOrSlug");

    // Look up project first so we can schedule resource cleanup
    const project = await resolveProject(c.env.DB, param!, teamId);

    if (!project) {
      return c.json({ error: "not_found", message: "Project not found" }, 404);
    }

    // Creek-made Access applications live in the team's Cloudflare account and
    // only this row knows their ids: delete them first. If that fails, keep
    // the project; DELETE /projects/:id/access always takes protection off
    // and names whatever it could not delete.
    // Under the project's Access lease, so a change in flight cannot add an
    // application after the read below. (Before migration 0017 there is no
    // lease and nothing managed.)
    let lease: number | null | undefined;
    try {
      lease = await acquireAccessLease(c.env.DB, project.id);
    } catch (err) {
      if (!/no such column/i.test(String(err))) throw err;
    }
    if (lease === null) {
      return c.json(
        {
          error: "busy",
          message:
            "A change to this project's Access settings is in progress: try again in a moment",
        },
        409,
      );
    }
    try {
      return await deleteProject(c, project, teamId);
    } finally {
      if (lease) await releaseAccessLease(c.env.DB, project.id, lease);
    }
  },
);

async function deleteProject(
  c: Context<ProjectEnv>,
  project: { id: string },
  teamId: string,
): Promise<Response> {
  const managedAccess = await managedAccessOf(c.env.DB, project.id);
  if (managedAccess) {
    const cleanup = await removeManagedApps(c.env, teamId, managedAccess);
    if (!cleanup.ok) {
      return c.json(
        {
          error: "access_cleanup_failed",
          message: `Creek could not delete this project's Cloudflare Access applications (${cleanup.message}). Remove Access protection first, then delete the project.`,
          accountId: managedAccess.accountId,
          appIds: cleanup.appIds,
        },
        409,
      );
    }
  }

  // Delete the project's child rows before the project itself. D1 enforces the
  // foreign keys (deployment/env/domain/github/binding -> project, build_log ->
  // deployment) and none is ON DELETE CASCADE, so deleting the project directly
  // fails with "FOREIGN KEY constraint failed" for any project that was ever
  // deployed. Order matters (grandchild build_log first); a batch runs them in
  // one transaction so a mid-way failure can't orphan rows. Team-owned resources
  // (D1/R2/KV) are intentionally NOT deleted — only the binding rows.
  try {
    await c.env.DB.batch([
      // Queue the custom hostnames for Cloudflare cleanup in the same
      // transaction, so a failed delete queues nothing. It reads
      // custom_domain, so it runs before those rows are removed.
      projectCleanupStatement(c.env, project.id),
      c.env.DB.prepare(
        "DELETE FROM build_log WHERE deploymentId IN (SELECT id FROM deployment WHERE projectId = ?)",
      ).bind(project.id),
      c.env.DB.prepare("DELETE FROM deployment WHERE projectId = ?").bind(project.id),
      c.env.DB.prepare("DELETE FROM environment_variable WHERE projectId = ?").bind(project.id),
      c.env.DB.prepare("DELETE FROM custom_domain WHERE projectId = ?").bind(project.id),
      c.env.DB.prepare("DELETE FROM github_connection WHERE projectId = ?").bind(project.id),
      c.env.DB.prepare("DELETE FROM project_resource_binding WHERE projectId = ?").bind(project.id),
      c.env.DB.prepare("DELETE FROM project WHERE id = ?").bind(project.id),
    ]);
  } catch (err) {
    console.error(`[projects] delete failed for ${project.id}:`, err);
    return c.json(
      {
        error: "delete_failed",
        message: err instanceof Error ? err.message : "Failed to delete project",
      },
      500,
    );
  }

  await recordAudit(
    c.env.DB,
    c.get("user"),
    c.get("teamId"),
    {
      action: "project.delete",
      resourceType: "project",
      resourceId: project.id,
    },
    c.get("auditCtx"),
  );

  return c.json({ ok: true });
}

export { projects };
