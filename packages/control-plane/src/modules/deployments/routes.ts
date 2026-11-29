import { Hono } from "hono";
import type { Env, AuthUser } from "../../types.js";
import type { AuditRequestContext } from "../audit/types.js";
import { mainModuleProblem } from "@solcreek/deploy-core";
import { unsupportedCrons } from "@solcreek/deploy-core/cron";
import { shortDeployId } from "./deploy.js";
import { ensureConsumerAfterPointerMove } from "./queue-consumer.js";
import {
  runDeployJob,
  serverFileKey,
  isValidServerFileName,
  deleteStagedBundle,
} from "./deploy-job.js";
import {
  ABANDONED_BUILD_MESSAGE,
  ABANDONED_REFUSAL,
  ABANDONED_UPLOAD_MESSAGE,
  isAbandonedDeployment,
} from "./sweep-queued.js";
import { requirePermission } from "../tenant/permissions.js";
import { resolveProject } from "../tenant/resolve-project.js";
import { recordAudit } from "../audit/service.js";
import { classifyDeployFailure } from "../build-logs/classify.js";
import { isMissingPrimaryColumn } from "../domains/primary.js";
import {
  assertScope,
  deployScopeFor,
  requireAnyScope,
  requireScopes,
} from "../tenant/scope-guard.js";

async function getActiveCustomDomains(
  db: Env["DB"],
  projectId: string,
): Promise<{ primaryDomain: string | null; customDomains: string[] }> {
  try {
    const res = await db
      .prepare(
        `SELECT hostname, isPrimary FROM custom_domain
         WHERE projectId = ? AND status = 'active'
         ORDER BY isPrimary DESC, createdAt ASC, id ASC`,
      )
      .bind(projectId)
      .all<{ hostname: string; isPrimary: number }>();
    const rows = res.results ?? [];
    const primaryDomain = rows.find((r) => Boolean(r.isPrimary))?.hostname ?? null;
    return { primaryDomain, customDomains: rows.map((r) => r.hostname) };
  } catch (err) {
    if (!isMissingPrimaryColumn(err)) throw err;
    const res = await db
      .prepare(
        `SELECT hostname FROM custom_domain
         WHERE projectId = ? AND status = 'active'
         ORDER BY createdAt ASC, id ASC`,
      )
      .bind(projectId)
      .all<{ hostname: string }>();
    return { primaryDomain: null, customDomains: (res.results ?? []).map((r) => r.hostname) };
  }
}

type DeployEnv = {
  Bindings: Env;
  Variables: {
    user: AuthUser;
    teamId: string;
    teamSlug: string;
    memberRole?: string;
    auditCtx: AuditRequestContext;
  };
};

const deployments = new Hono<DeployEnv>();

// Create a new deployment
deployments.post(
  "/:projectId/deployments",
  requireAnyScope("deploy:preview", "deploy:production"),
  requirePermission("deploy:create"),
  async (c) => {
    const teamId = c.get("teamId");
    const projectId = c.req.param("projectId");

    const project = await resolveProject(c.env.DB, projectId!, teamId);

    if (!project) {
      return c.json({ error: "not_found", message: "Project not found" }, 404);
    }

    const body = await c.req
      .json<{
        branch?: string;
        commitSha?: string;
        commitMessage?: string;
        triggerType?: string;
      }>()
      .catch(
        (): {
          branch?: string;
          commitSha?: string;
          commitMessage?: string;
          triggerType?: string;
        } => ({}),
      );

    // A deployment on the production branch (or with no branch) can go live
    // straight from the build cache below, so a key needs the production scope
    // before the record exists.
    const scopeDenied = assertScope(c, deployScopeFor(body.branch, project.productionBranch));
    if (scopeDenied) return scopeDenied;

    const lastDeployment = await c.env.DB.prepare(
      "SELECT MAX(version) as max_version FROM deployment WHERE projectId = ?",
    )
      .bind(project.id)
      .first<{ max_version: number | null }>();

    const version = (lastDeployment?.max_version ?? 0) + 1;
    const id = crypto.randomUUID();

    const now = Date.now();
    await c.env.DB.prepare(
      `INSERT INTO deployment (id, projectId, version, status, branch, commitSha, commitMessage, triggerType, createdAt, updatedAt)
     VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        project.id,
        version,
        body.branch ?? null,
        body.commitSha ?? null,
        body.commitMessage ?? null,
        body.triggerType ?? "cli",
        now,
        now,
      )
      .run();

    const deployment = await c.env.DB.prepare("SELECT * FROM deployment WHERE id = ?")
      .bind(id)
      .first();

    await recordAudit(
      c.env.DB,
      c.get("user"),
      c.get("teamId"),
      {
        action: "deployment.create",
        resourceType: "deployment",
        resourceId: id,
        metadata: { projectId: project.id, version },
      },
      c.get("auditCtx"),
    );

    // --- Build cache check (⚡ Turbo deploy) ---
    // If the CLI sent a commitSha, check if the remote-builder's
    // KV cache has a pre-built bundle for this exact commit. If so,
    // kick off a deploy from cache asynchronously — the CLI sees
    // cacheHit=true and skips its local build + upload entirely.
    let cacheHit = false;
    if (body.commitSha && c.env.BUILD_STATUS) {
      try {
        // Try multiple cache key patterns (with and without branch)
        const repoUrl = await getProjectRepoUrl(c.env.DB, project.id);
        if (repoUrl) {
          // No branch means the production branch — as for the scope check
          // above and the deploy itself — so look up that branch's build.
          const branch = body.branch || project.productionBranch;
          const cacheKey = `bundlecache:${repoUrl}:${branch}:${body.commitSha}`;
          const cached = await c.env.BUILD_STATUS.get(cacheKey);
          if (cached) {
            cacheHit = true;
            console.log(`[turbo-deploy] HIT ${cacheKey.slice(0, 80)} for deployment ${id}`);
            // Deploy from cache asynchronously — same path as PUT /bundle
            // but using the cached bundle instead of CLI upload
            c.executionCtx.waitUntil(
              deployFromBundleCache(
                c.env,
                project,
                {
                  id,
                  teamId,
                  teamSlug: c.get("teamSlug"),
                  branch: body.branch,
                  commitSha: body.commitSha,
                },
                cached,
              ),
            );
          } else {
            console.log(`[turbo-deploy] MISS ${cacheKey.slice(0, 80)}`);
          }
        }
      } catch (err) {
        console.error("[turbo-deploy] cache check error:", err);
        // Fall through — CLI will build + upload normally
      }
    }

    return c.json({ deployment, cacheHit }, 201);
  },
);

// Upload deployment bundle (async — returns 202, deploy runs via waitUntil)
deployments.put(
  "/:projectId/deployments/:deploymentId/bundle",
  requireAnyScope("deploy:preview", "deploy:production"),
  requirePermission("deploy:create"),
  async (c) => {
    // Non-null: the auth middleware always sets team{Id,Slug} and these are
    // required path params. requirePermission()'s generic widens c.get/param to
    // `| undefined`, so assert what we pass on to strictly-typed callees.
    const teamId = c.get("teamId")!;
    const teamSlug = c.get("teamSlug")!;
    const projectId = c.req.param("projectId");
    const deploymentId = c.req.param("deploymentId")!;

    const project = await resolveProject(c.env.DB, projectId!, teamId);

    if (!project) {
      return c.json({ error: "not_found", message: "Project not found" }, 404);
    }

    const deployment = await c.env.DB.prepare(
      "SELECT id, status, branch, errorMessage FROM deployment WHERE id = ? AND projectId = ?",
    )
      .bind(deploymentId, project.id)
      .first<{ id: string; status: string; branch: string | null; errorMessage: string | null }>();

    if (!deployment) {
      return c.json({ error: "not_found", message: "Deployment not found" }, 404);
    }

    const scopeDenied = assertScope(c, deployScopeFor(deployment.branch, project.productionBranch));
    if (scopeDenied) return scopeDenied;

    if (isAbandonedDeployment(deployment)) {
      return c.json({ error: "abandoned", message: ABANDONED_REFUSAL }, 409);
    }

    // Idempotency guards
    const IN_PROGRESS = new Set(["uploading", "provisioning", "deploying"]);
    if (IN_PROGRESS.has(deployment.status)) {
      return c.json({ error: "conflict", message: "Deployment is already in progress" }, 409);
    }
    if (deployment.status === "active") {
      return c.json(
        {
          error: "invalid_state",
          message: "Deployment already completed. Create a new deployment to redeploy.",
        },
        400,
      );
    }
    if (deployment.status !== "queued" && deployment.status !== "failed") {
      return c.json(
        { error: "invalid_state", message: `Cannot upload bundle in '${deployment.status}' state` },
        400,
      );
    }

    // Whether this request moved the deployment to uploading. Until it has,
    // the row may belong to a concurrent upload or to the queued sweep, and a
    // failure here must not overwrite that.
    let claimedByThisRequest = false;
    try {
      // --- Bundle guardrails ---
      const bundleBody = await c.req.text();

      // creek's own cap (NOT Cloudflare's limit — CF caps the deployed worker on
      // its GZIPPED script size, which a large-but-compressible worker stays well
      // under). Raised 50→100MB so an unminified adapter worker (minify is off by
      // default since it broke Prisma-D1) can deploy without a fragile manual
      // esbuild pass. Caveat: the body is held + JSON.parsed in this 128MB Worker
      // (and again in the deploy job), so a bundle approaching this may OOM before
      // it hits the cap — the real fix for the largest bundles is streaming the
      // upload to R2 instead of buffering it here.
      const MAX_BUNDLE_SIZE = 100 * 1024 * 1024; // 100MB
      if (bundleBody.length > MAX_BUNDLE_SIZE) {
        return c.json(
          {
            error: "validation",
            message: `Bundle too large (${Math.round(bundleBody.length / 1024 / 1024)}MB). Max is 100MB.`,
          },
          400,
        );
      }

      let parsedBundle: {
        manifest?: {
          assets?: unknown[];
          hasWorker?: boolean;
          entrypoint?: unknown;
          mainModule?: unknown;
          renderMode?: string;
        };
        assets?: Record<string, unknown>;
        serverFiles?: Record<string, unknown>;
        serverFileNames?: unknown;
      };
      try {
        parsedBundle = JSON.parse(bundleBody);
      } catch {
        return c.json({ error: "validation", message: "Invalid JSON in bundle body" }, 400);
      }

      if (!parsedBundle.manifest || !Array.isArray(parsedBundle.manifest.assets)) {
        return c.json(
          { error: "validation", message: "Bundle must include manifest with assets array" },
          400,
        );
      }

      // SSR/Worker bundles may have zero client assets (all rendering is server-side)
      const hasWorker = parsedBundle.manifest?.hasWorker === true;
      const hasServerFiles =
        parsedBundle.serverFiles && Object.keys(parsedBundle.serverFiles).length > 0;
      if (!hasWorker && (!parsedBundle.assets || Object.keys(parsedBundle.assets).length === 0)) {
        return c.json(
          { error: "validation", message: "Bundle must include at least one asset" },
          400,
        );
      }

      // A declared main module must be one of the server files the deploy will
      // use. Same precedence as resolveServerFiles: a non-empty serverFileNames
      // (files staged separately) wins over inline serverFiles. Reject it here
      // rather than deploy another module as the entry.
      const declaredMain = parsedBundle.manifest.mainModule;
      if (declaredMain !== undefined && declaredMain !== null) {
        const staged = Array.isArray(parsedBundle.serverFileNames)
          ? parsedBundle.serverFileNames.filter((n): n is string => typeof n === "string")
          : [];
        const names = staged.length > 0 ? staged : Object.keys(parsedBundle.serverFiles ?? {});
        const problem = mainModuleProblem(names, declaredMain as string);
        if (problem) return c.json({ error: "validation", message: problem }, 400);
      }

      const MAX_ASSET_COUNT = 10_000;
      const assetCount = Object.keys(parsedBundle.assets ?? {}).length;
      if (assetCount > MAX_ASSET_COUNT) {
        return c.json(
          {
            error: "validation",
            message: `Too many assets (${assetCount}). Max is ${MAX_ASSET_COUNT}.`,
          },
          400,
        );
      }

      // The deploy job hands `bindings` to ensureProjectBindings as is, so a
      // malformed entry would be provisioned and bound under whatever its
      // fields coerce to. Refuse it here, for every caller: the check below
      // must see exactly what the job will bind.
      const declared = parsedBundle as { bindings?: unknown; queue?: unknown };
      if (
        declared.bindings !== undefined &&
        (!Array.isArray(declared.bindings) ||
          !declared.bindings.every(
            (b) =>
              typeof b === "object" &&
              b !== null &&
              typeof (b as { bindingName?: unknown }).bindingName === "string" &&
              typeof (b as { type?: unknown }).type === "string",
          ))
      ) {
        return c.json(
          {
            error: "validation",
            message: "bindings must be an array of { type: string, bindingName: string }",
          },
          400,
        );
      }
      const requirements = (declared.bindings ?? []) as { bindingName: string; type: string }[];
      // The job binds each key of `vars`: refuse a shape whose keys it would
      // read differently (an array's indexes, a string's characters).
      const vars = (parsedBundle as { vars?: unknown }).vars;
      if (
        vars !== undefined &&
        (vars === null || typeof vars !== "object" || Array.isArray(vars))
      ) {
        return c.json(
          { error: "validation", message: "vars must be an object of { NAME: value }" },
          400,
        );
      }

      // What the deploy job will bind, decided now with the job's own rules
      // (planBindings), so a bundle the job would refuse fails here, before
      // the bundle is staged and a deployment runs.
      const { planDeployBindings } = await import("../resources/service.js");
      const { loadDeployEnvVars } = await import("../env/deploy-vars.js");
      const { deployTargetFor } = await import("../env/targets.js");
      const plan = await planDeployBindings(
        c.env,
        project.id,
        requirements,
        Boolean(declared.queue),
        {
          envKeys: (
            await loadDeployEnvVars(
              c.env.DB,
              project.id,
              deployTargetFor(deployment.branch, project.productionBranch),
            )
          ).map((r) => r.key),
          varKeys: Object.keys(vars ?? {}),
          renderMode: parsedBundle.manifest.renderMode,
        },
      );
      if (plan.conflicts.length > 0) {
        return c.json(
          {
            error: "binding_conflict",
            message: plan.conflicts.join(" "),
            conflicts: plan.conflicts,
          },
          409,
        );
      }

      let mayAddBindings = true;
      // A deploy binds every resource its bundle declares, creating the ones
      // the project lacks, and those bindings are the project's: production
      // picks them up on its next deploy. So a preview deploy by a scoped key
      // may only use what is already bound, unless the key may manage
      // resources. Production deploys provision as before. Checked before
      // the bundle is staged, so nothing runs.
      if (deployScopeFor(deployment.branch, project.productionBranch) === "deploy:preview") {
        const cannotManageResources = assertScope(c, "resource:write");
        if (cannotManageResources) {
          mayAddBindings = false;
          const added = plan.added;
          if (added.length > 0) {
            const refusal = (await cannotManageResources.json()) as Record<string, unknown>;
            return c.json(
              {
                ...refusal,
                message: `A preview deploy cannot add ${added.join(", ")} to the project without resource:write. Deploy to production first, or attach the resources with a key that may manage them.`,
                newBindings: added,
              },
              403,
            );
          }
        }
      }

      // Claim the deployment before staging anything: move it to uploading
      // only if it is still queued or failed, and not abandoned. The status
      // read above can be stale — a concurrent upload may have started it, or
      // the queued sweep may have abandoned it and be deleting its staging —
      // and staging over either would corrupt a running deploy or restart one
      // whose files are gone.
      const claimed = await c.env.DB.prepare(
        `UPDATE deployment SET status = 'uploading', failedStep = NULL, errorMessage = NULL, updatedAt = ?
         WHERE id = ? AND status IN ('queued', 'failed') AND COALESCE(errorMessage, '') NOT IN (?, ?)`,
      )
        .bind(Date.now(), deploymentId, ABANDONED_UPLOAD_MESSAGE, ABANDONED_BUILD_MESSAGE)
        .run();
      claimedByThisRequest = claimed.meta.changes > 0;
      if (!claimedByThisRequest) {
        const current = await c.env.DB.prepare(
          "SELECT status, errorMessage FROM deployment WHERE id = ?",
        )
          .bind(deploymentId)
          .first<{ status: string; errorMessage: string | null }>();
        if (current && isAbandonedDeployment(current)) {
          return c.json({ error: "abandoned", message: ABANDONED_REFUSAL }, 409);
        }
        return c.json({ error: "conflict", message: "Deployment is already in progress" }, 409);
      }

      // Stage bundle to R2
      const bundleKey = `bundles/${deploymentId}.json`;
      await c.env.ASSETS.put(bundleKey, bundleBody);

      // Get team plan
      const team = await c.env.DB.prepare("SELECT plan FROM organization WHERE id = ?")
        .bind(teamId)
        .first<{ plan: string }>();

      await recordAudit(
        c.env.DB,
        c.get("user"),
        c.get("teamId"),
        {
          action: "deployment.deploy",
          resourceType: "deployment",
          resourceId: deploymentId,
          metadata: { projectId: project.id, projectSlug: project.slug },
        },
        c.get("auditCtx"),
      );

      const jobInput = {
        deploymentId,
        projectId: project.id,
        projectSlug: project.slug,
        teamId,
        teamSlug,
        plan: team?.plan ?? "free",
        branch: deployment.branch,
        productionBranch: project.productionBranch,
        framework: project.framework,
        mayAddBindings,
      };

      if (c.env.DEPLOY_JOBS) {
        // Run the deploy job on the queue consumer, NOT in waitUntil: workerd
        // cancels waitUntil work ~30s after the 202 below, which silently
        // killed activation of large workers (the "activation timeout" class of
        // failures — see consumeDeployJobBatch). The queue invocation has a
        // minutes-scale budget and redelivers if it dies.
        try {
          await c.env.DEPLOY_JOBS.send(jobInput);
        } catch (err) {
          // The job will never run, so nothing will clean the staged bundle +
          // server files — reclaim them here (best-effort), then let the outer
          // catch mark the deployment failed. Scoped to the send() only: after
          // a SUCCESSFUL enqueue the staging belongs to the queued job and must
          // not be deleted from under it.
          await deleteStagedBundle(c.env, deploymentId);
          throw err;
        }
      } else {
        // Local/test fallback (no queue binding): small bundles finish well
        // inside the waitUntil window.
        c.executionCtx.waitUntil(runDeployJob(c.env, jobInput));
      }

      // Return 202 immediately — CLI polls GET /deployments/:id for progress
      const updatedDeployment = await c.env.DB.prepare("SELECT * FROM deployment WHERE id = ?")
        .bind(deploymentId)
        .first();

      return c.json({ deployment: updatedDeployment }, 202);
    } catch (err) {
      // Record the failure on a row this request claimed. Before the claim
      // (a body that failed to read, a failed check), record it only on a row
      // still waiting for its bundle: never over a deploy a concurrent upload
      // started, nor over the sweep's abandonment, which a later upload would
      // then no longer see.
      const message = err instanceof Error ? err.message : "Unknown error";
      if (claimedByThisRequest) {
        await c.env.DB.prepare(
          `UPDATE deployment SET status = 'failed', failedStep = 'uploading', errorMessage = ?, updatedAt = ? WHERE id = ?`,
        )
          .bind(message, Date.now(), deploymentId)
          .run();
      } else {
        await c.env.DB.prepare(
          `UPDATE deployment SET status = 'failed', failedStep = 'uploading', errorMessage = ?, updatedAt = ?
           WHERE id = ? AND status IN ('queued', 'failed') AND COALESCE(errorMessage, '') NOT IN (?, ?)`,
        )
          .bind(
            message,
            Date.now(),
            deploymentId,
            ABANDONED_UPLOAD_MESSAGE,
            ABANDONED_BUILD_MESSAGE,
          )
          .run();
      }

      return c.json(
        { error: "deploy_failed", message: err instanceof Error ? err.message : "Unknown error" },
        500,
      );
    }
  },
);

// Upload a single server file (worker.js + the compiler wasm) as a separate
// BINARY object, keeping the memory-heavy files out of the bundle JSON. The
// deploy job then reads them as ArrayBuffers instead of base64-decoding a 40MB
// blob in a 128MB Worker (the intermittent-OOM cause). The CLI calls this once
// per server file BEFORE PUT /bundle, then lists the names in the bundle's
// `serverFileNames`. Each file is at most tens of MB, so buffering one here is
// safe (unlike the whole bundle).
deployments.put(
  "/:projectId/deployments/:deploymentId/serverfile",
  requireAnyScope("deploy:preview", "deploy:production"),
  requirePermission("deploy:create"),
  async (c) => {
    // requirePermission()'s generic widens c.get/param to `| undefined`; the auth
    // middleware sets teamId and deploymentId is a required path param.
    const teamId = c.get("teamId")!;
    const projectId = c.req.param("projectId");
    const deploymentId = c.req.param("deploymentId")!;
    const name = c.req.query("name");
    // The name becomes part of an R2 key — validate with the same rule the deploy
    // job applies to serverFileNames (shared helper).
    if (!name || !isValidServerFileName(name)) {
      return c.json({ error: "validation", message: "Missing or invalid ?name query param" }, 400);
    }

    const project = await resolveProject(c.env.DB, projectId!, teamId);
    if (!project) {
      return c.json({ error: "not_found", message: "Project not found" }, 404);
    }

    const deployment = await c.env.DB.prepare(
      "SELECT id, status, branch, errorMessage FROM deployment WHERE id = ? AND projectId = ?",
    )
      .bind(deploymentId, project.id)
      .first<{ id: string; status: string; branch: string | null; errorMessage: string | null }>();
    if (!deployment) {
      return c.json({ error: "not_found", message: "Deployment not found" }, 404);
    }
    // A server file becomes part of what the bundle upload activates, so a
    // preview-only key must not stage one into a production deployment.
    const scopeDenied = assertScope(c, deployScopeFor(deployment.branch, project.productionBranch));
    if (scopeDenied) return scopeDenied;
    if (isAbandonedDeployment(deployment)) {
      return c.json({ error: "abandoned", message: ABANDONED_REFUSAL }, 409);
    }
    // Only before the deploy runs — same window as the bundle upload.
    if (deployment.status !== "queued" && deployment.status !== "failed") {
      return c.json(
        {
          error: "invalid_state",
          message: `Cannot upload a server file in '${deployment.status}' state`,
        },
        400,
      );
    }

    // Cap the size in this 128MB Worker so an oversized upload can't OOM/DoS it.
    // A worker.js + wasm is tens of MB; 60MB is generous while leaving headroom
    // for the buffered copy (~2x) to stay under the cap. Buffering with
    // c.req.arrayBuffer() first would defeat the check — a missing/lying
    // Content-Length would already be fully in memory before any byteLength test.
    // Instead count bytes WHILE reading and abort the moment we exceed the cap, so
    // an unbounded body never fully materializes. The cheap Content-Length check
    // rejects an honest-but-oversized upload before we read anything.
    const MAX_SERVER_FILE_SIZE = 60 * 1024 * 1024;
    const tooLarge = () =>
      c.json(
        {
          error: "validation",
          message: `Server file too large. Max ${MAX_SERVER_FILE_SIZE / 1024 / 1024}MB.`,
        },
        400,
      );
    const declared = Number(c.req.header("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_SERVER_FILE_SIZE) {
      return tooLarge();
    }
    const rawBody = c.req.raw.body;
    if (!rawBody) {
      return c.json({ error: "validation", message: "Empty body" }, 400);
    }
    let total = 0;
    const capMarker = new Error("__server_file_too_large__");
    const capped = rawBody.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          total += chunk.byteLength;
          if (total > MAX_SERVER_FILE_SIZE) {
            controller.error(capMarker);
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    );
    let body: ArrayBuffer;
    try {
      body = await new Response(capped).arrayBuffer();
    } catch (err) {
      if (err === capMarker) return tooLarge();
      throw err;
    }
    await c.env.ASSETS.put(serverFileKey(deploymentId, name), body);
    return c.json({ ok: true }, 200);
  },
);

// Get deployment status
deployments.get(
  "/:projectId/deployments/:deploymentId",
  requireScopes("project:read"),
  async (c) => {
    const teamId = c.get("teamId");
    const teamSlug = c.get("teamSlug");
    const projectId = c.req.param("projectId");
    const deploymentId = c.req.param("deploymentId");

    const project = await resolveProject(c.env.DB, projectId!, teamId);

    if (!project) {
      return c.json({ error: "not_found", message: "Project not found" }, 404);
    }

    const deployment = await c.env.DB.prepare(
      "SELECT * FROM deployment WHERE id = ? AND projectId = ?",
    )
      .bind(deploymentId, project.id)
      .first();

    if (!deployment) {
      return c.json({ error: "not_found", message: "Deployment not found" }, 404);
    }

    const domain = c.env.CREEK_DOMAIN;
    const shortId = shortDeployId(deploymentId);
    const isProduction = project.productionDeploymentId === deploymentId;
    const defaultUrl = isProduction ? `https://${project.slug}-${teamSlug}.${domain}` : null;
    const { primaryDomain, customDomains } = isProduction
      ? await getActiveCustomDomains(c.env.DB, project.id)
      : { primaryDomain: null, customDomains: [] as string[] };
    const url = isProduction ? (primaryDomain ? `https://${primaryDomain}` : defaultUrl) : null;

    // On failure, attach a stable machine-readable reason code + actionable hint
    // so a polling client (and an AI agent) can decide retry-vs-give-up without
    // scraping the free-text message. The deploying/activation stages upload no
    // build log, so for those failures this status response is the only place the
    // reason surfaces during a poll. Derived from the recorded (failedStep,
    // errorMessage) — the same classifier the logs route uses.
    const dep = deployment as {
      status?: string;
      failedStep?: string | null;
      errorMessage?: string | null;
    };
    const reason =
      dep.status === "failed"
        ? classifyDeployFailure(dep.failedStep ?? null, dep.errorMessage ?? null)
        : null;

    return c.json({
      deployment,
      url,
      ...(primaryDomain && defaultUrl ? { defaultUrl, primaryDomain } : {}),
      ...(customDomains.length > 0 ? { customDomains } : {}),
      previewUrl: `https://${project.slug}-${shortId}-${teamSlug}.${domain}`,
      ...(reason ? { errorCode: reason.code, errorHint: reason.hint } : {}),
    });
  },
);

// List deployments for a project
deployments.get("/:projectId/deployments", requireScopes("project:read"), async (c) => {
  const teamId = c.get("teamId");
  const teamSlug = c.get("teamSlug");
  const projectId = c.req.param("projectId");

  const project = await resolveProject(c.env.DB, projectId!, teamId);

  if (!project) {
    return c.json({ error: "not_found", message: "Project not found" }, 404);
  }

  const rows = await c.env.DB.prepare(
    "SELECT * FROM deployment WHERE projectId = ? ORDER BY version DESC LIMIT 20",
  )
    .bind(project.id)
    .all<{ id: string; status: string }>();

  // Attach the live URL to each active deployment. Production deployments use
  // the primary custom domain when active (falling back to `{slug}-{team}.{domain}`
  // when none is active, keeping defaultUrl alongside the custom domain);
  // non-production active deployments use `{slug}-{shortId}-{team}` so each
  // historical deployment stays reachable as an immutable preview.
  const domain = c.env.CREEK_DOMAIN;
  const list = rows.results ?? [];
  const hasActiveProd = list.some(
    (row) => row.status === "active" && row.id === project.productionDeploymentId,
  );
  const { primaryDomain, customDomains } = hasActiveProd
    ? await getActiveCustomDomains(c.env.DB, project.id)
    : { primaryDomain: null, customDomains: [] as string[] };
  const enriched = list.map((row) => {
    if (row.status !== "active") return { ...row, url: null };
    const isProduction = row.id === project.productionDeploymentId;
    if (!isProduction) {
      return {
        ...row,
        url: `https://${project.slug}-${row.id.slice(0, 8)}-${teamSlug}.${domain}`,
      };
    }
    const defaultUrl = `https://${project.slug}-${teamSlug}.${domain}`;
    const url = primaryDomain ? `https://${primaryDomain}` : defaultUrl;
    return {
      ...row,
      url,
      ...(primaryDomain ? { defaultUrl, primaryDomain } : {}),
      ...(customDomains.length > 0 ? { customDomains } : {}),
    };
  });

  return c.json(enriched);
});

// Production serves the code of the deployment productionDeploymentId names
// (the dispatch worker routes to its immutable script). A rollback row is a
// record of the rollback, with no code of its own: pointing production at one
// would serve nothing.
const ROLLBACK_ROW_MESSAGE =
  "A rollback record has no code of its own. Roll back to the deployment it points at instead.";

// Promote a deployment to production
deployments.post(
  "/:projectId/deployments/:deploymentId/promote",
  requireScopes("deploy:production"),
  requirePermission("deploy:create"),
  async (c) => {
    const teamId = c.get("teamId");
    const projectId = c.req.param("projectId");
    const deploymentId = c.req.param("deploymentId");

    const project = await resolveProject(c.env.DB, projectId!, teamId);

    if (!project) {
      return c.json({ error: "not_found", message: "Project not found" }, 404);
    }

    const deployment = await c.env.DB.prepare(
      "SELECT id, status, triggerType FROM deployment WHERE id = ? AND projectId = ?",
    )
      .bind(deploymentId, project.id)
      .first<{ id: string; status: string; triggerType: string }>();

    if (!deployment) {
      return c.json({ error: "not_found", message: "Deployment not found" }, 404);
    }

    if (deployment.triggerType === "rollback") {
      return c.json({ error: "invalid_target", message: ROLLBACK_ROW_MESSAGE }, 400);
    }

    if (deployment.status !== "active") {
      return c.json(
        {
          error: "invalid_state",
          message: `Cannot promote deployment in '${deployment.status}' state. Only 'active' deployments can be promoted.`,
        },
        400,
      );
    }

    await c.env.DB.prepare(
      "UPDATE project SET productionDeploymentId = ?, updatedAt = ? WHERE id = ?",
    )
      .bind(deploymentId, Date.now(), project.id)
      .run();

    await ensureConsumerAfterPointerMove(c.env, project.id, deploymentId!);

    await recordAudit(
      c.env.DB,
      c.get("user"),
      c.get("teamId"),
      {
        action: "deployment.promote",
        resourceType: "deployment",
        resourceId: deploymentId,
        metadata: { projectId: project.id },
      },
      c.get("auditCtx"),
    );

    return c.json({ ok: true, productionDeploymentId: deploymentId });
  },
);

// Implicit previous-production: skip synthetic triggerType=rollback rows.
// POST /rollback and GET /rollback must use this same unbounded query —
// the deployments list is LIMIT 20 and cannot stand in for it.
const IMPLICIT_PREVIOUS_SQL = `SELECT id, status FROM deployment WHERE projectId = ? AND status = 'active'
       AND id != ? AND triggerType != 'rollback' ORDER BY version DESC LIMIT 1`;

// Preview the rollback target without mutating. Same implicit contract as POST.
deployments.get("/:projectId/rollback", requireScopes("project:read"), async (c) => {
  const teamId = c.get("teamId");
  const projectId = c.req.param("projectId");
  const requestedId = c.req.query("deploymentId") || undefined;

  const project = await resolveProject(c.env.DB, projectId!, teamId);
  if (!project) {
    return c.json({ error: "not_found", message: "Project not found" }, 404);
  }

  const currentDeploymentId = project.productionDeploymentId ?? null;
  if (requestedId) {
    const target = await c.env.DB.prepare(
      "SELECT id, status FROM deployment WHERE id = ? AND projectId = ?",
    )
      .bind(requestedId, project.id)
      .first<{ id: string; status: string }>();
    return c.json({
      currentDeploymentId,
      targetDeploymentId: target?.id ?? null,
      targetStatus: target?.status ?? null,
    });
  }

  if (!currentDeploymentId) {
    return c.json({
      currentDeploymentId: null,
      targetDeploymentId: null,
      targetStatus: null,
    });
  }

  const prev = await c.env.DB.prepare(IMPLICIT_PREVIOUS_SQL)
    .bind(project.id, currentDeploymentId)
    .first<{ id: string; status: string }>();

  return c.json({
    currentDeploymentId,
    targetDeploymentId: prev?.id ?? null,
    targetStatus: prev?.status ?? null,
  });
});

// Rollback production to a previous deployment
deployments.post(
  "/:projectId/rollback",
  requireScopes("deploy:production"),
  requirePermission("deploy:create"),
  async (c) => {
    const teamId = c.get("teamId");
    const teamSlug = c.get("teamSlug");
    const projectId = c.req.param("projectId");
    const body = await c.req
      .json<{ deploymentId?: string; message?: string }>()
      .catch(() => ({}) as { deploymentId?: string; message?: string });

    const project = await resolveProject(c.env.DB, projectId!, teamId);

    if (!project) {
      return c.json({ error: "not_found", message: "Project not found" }, 404);
    }

    if (!project.productionDeploymentId) {
      return c.json(
        { error: "no_production", message: "No production deployment to rollback from" },
        400,
      );
    }

    // Find target deployment
    let targetId = body.deploymentId;
    if (!targetId) {
      // No ID specified → previous active *real* production deploy.
      // Rollback inserts a new active row with triggerType=rollback and the
      // highest version; including those here makes the second implicit
      // rollback land on the synthetic row instead of the prior CLI/GitHub
      // deploy (agents following `creek rollback --json` hit this).
      const prev = await c.env.DB.prepare(IMPLICIT_PREVIOUS_SQL)
        .bind(project.id, project.productionDeploymentId)
        .first<{ id: string }>();

      if (!prev) {
        return c.json(
          { error: "no_previous", message: "No previous deployment to rollback to" },
          400,
        );
      }
      targetId = prev.id;
    }

    // Validate target
    const target = await c.env.DB.prepare(
      "SELECT id, version, triggerType FROM deployment WHERE id = ? AND projectId = ? AND status = 'active'",
    )
      .bind(targetId, project.id)
      .first<{ id: string; version: number; triggerType: string }>();

    if (!target) {
      return c.json(
        { error: "invalid_target", message: "Target deployment not found or not active" },
        400,
      );
    }

    if (target.triggerType === "rollback") {
      return c.json({ error: "invalid_target", message: ROLLBACK_ROW_MESSAGE }, 400);
    }

    if (targetId === project.productionDeploymentId) {
      return c.json(
        { error: "already_production", message: "Already the production deployment" },
        400,
      );
    }

    // Create rollback deployment record + switch production pointer
    const rollbackId = crypto.randomUUID();
    const lastDeploy = await c.env.DB.prepare(
      "SELECT MAX(version) as v FROM deployment WHERE projectId = ?",
    )
      .bind(project.id)
      .first<{ v: number | null }>();
    const version = (lastDeploy?.v ?? 0) + 1;
    const now = Date.now();

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO deployment (id, projectId, version, status, triggerType, commitMessage, createdAt, updatedAt)
       VALUES (?, ?, ?, 'active', 'rollback', ?, ?, ?)`,
      ).bind(rollbackId, project.id, version, body.message ?? null, now, now),
      c.env.DB.prepare(
        "UPDATE project SET productionDeploymentId = ?, updatedAt = ? WHERE id = ?",
      ).bind(targetId, now, project.id),
    ]);

    await ensureConsumerAfterPointerMove(c.env, project.id, targetId);

    await recordAudit(
      c.env.DB,
      c.get("user"),
      teamId,
      {
        action: "deployment.rollback",
        resourceType: "deployment",
        resourceId: rollbackId,
        metadata: {
          projectId: project.id,
          targetDeploymentId: targetId,
          previousDeploymentId: project.productionDeploymentId,
          message: body.message,
        },
      },
      c.get("auditCtx"),
    );

    const domain = c.env.CREEK_DOMAIN;
    return c.json({
      ok: true,
      deploymentId: rollbackId,
      rolledBackTo: targetId,
      previousDeploymentId: project.productionDeploymentId,
      url: `https://${project.slug}-${teamSlug}.${domain}`,
    });
  },
);

/**
 * GET /projects/:id/cron-logs
 * The project's cron runs in the last 24 hours, newest first (at most 50).
 *
 * dispatch-worker fires cron and records each run in `cron_run` (migration
 * 0019). Cloudflare analytics cannot stand in: a run reaches the deployment as
 * a dispatch fetch, one more request among its visitors'. Before migration
 * 0019 there is nothing to read, and the list is empty.
 */
deployments.get("/:projectId/cron-logs", requireScopes("logs:read"), async (c) => {
  const teamId = c.get("teamId");
  const projectId = c.req.param("projectId");

  const project = await resolveProject(c.env.DB, projectId!, teamId);

  if (!project) {
    return c.json({ error: "not_found", message: "Project not found" }, 404);
  }

  const since = Date.now() - 24 * 60 * 60 * 1000;
  let rows: Array<{
    deploymentId: string;
    cron: string;
    scheduledTime: number;
    status: number | null;
    error: string | null;
    durationMs: number;
  }>;
  try {
    rows = (
      await c.env.DB.prepare(
        `SELECT deploymentId, cron, scheduledTime, status, error, durationMs
           FROM cron_run
          WHERE projectId = ? AND scheduledTime > ?
          ORDER BY scheduledTime DESC
          LIMIT 50`,
      )
        .bind(project.id, since)
        .all<(typeof rows)[number]>()
    ).results;
  } catch (err) {
    console.error(
      `[cron-logs] could not read cron_run: ${err instanceof Error ? err.message : String(err)}`,
    );
    rows = [];
  }

  return c.json({
    period: "24h",
    invocations: rows.map((row) => {
      const ok = row.status === 204;
      return {
        datetime: new Date(row.scheduledTime).toISOString(),
        cron: row.cron,
        deploymentId: row.deploymentId,
        status: ok ? "success" : row.status === 501 ? "no_handler" : "error",
        httpStatus: row.status,
        error: row.error,
        requests: 1,
        errors: ok ? 0 : 1,
        durationMs: row.durationMs,
      };
    }),
  });
});

/** How many recent production deployments' scripts analytics reads. */
const ANALYTICS_DEPLOYMENTS = 20;

/**
 * The Workers scripts that served the project's production.
 *
 * Production HTTP traffic runs on the immutable script of the production
 * deployment (the dispatch worker routes by productionDeploymentId), so it is
 * spread over every deployment that was production in the period. That set
 * isn't recorded; it is approximated by the current one plus the most recent
 * production-branch deployments. The mutable `{project}-{team}` script is
 * kept for periods that reach back before routing followed the pointer (#172),
 * when it served production; it gets no traffic since. Those scripts also
 * answer their preview URLs, so preview requests count here too.
 *
 * Cron runs and queue deliveries reach the production script as dispatch
 * fetches (#174, #179), so each counts as one request here as well.
 *
 * `scriptName_in` on workersInvocationsAdaptive: verified 2026-11-29 against
 * production (lorehouse-website, 24h: the list's total equals the sum of the
 * scripts queried one by one).
 */
async function productionScriptNames(
  db: D1Database,
  project: {
    id: string;
    slug: string;
    productionDeploymentId: string | null;
    productionBranch: string;
  },
  teamSlug: string,
): Promise<string[]> {
  const rows = await db
    .prepare(
      `SELECT id FROM deployment
       WHERE projectId = ? AND status = 'active' AND triggerType != 'rollback'
         AND (branch IS NULL OR branch = ?)
       ORDER BY createdAt DESC LIMIT ?`,
    )
    .bind(project.id, project.productionBranch, ANALYTICS_DEPLOYMENTS)
    .all<{ id: string }>();
  const ids = new Set(rows.results.map((r) => r.id));
  if (project.productionDeploymentId) ids.add(project.productionDeploymentId);
  return [
    `${project.slug}-${teamSlug}`,
    ...[...ids].map((id) => `${project.slug}-${shortDeployId(id)}-${teamSlug}`),
  ];
}

/**
 * GET /projects/:id/analytics?period=24h|7d|30d
 * Per-tenant analytics: requests, errors, latency time-series.
 */
deployments.get("/:projectId/analytics", requireScopes("logs:read"), async (c) => {
  const teamId = c.get("teamId");
  const teamSlug = c.get("teamSlug");
  const projectId = c.req.param("projectId");
  const period = c.req.query("period") ?? "24h";

  const project = await resolveProject(c.env.DB, projectId!, teamId);

  if (!project) {
    return c.json({ error: "not_found", message: "Project not found" }, 404);
  }

  const scriptName = `${project.slug}-${teamSlug}`;
  let scriptNames = await productionScriptNames(c.env.DB, project, teamSlug);

  // Period → hours + grouping
  const periodHours =
    period === "30d" ? 720 : period === "7d" ? 168 : period === "6h" ? 6 : period === "1h" ? 1 : 24;
  const since = new Date(Date.now() - periodHours * 60 * 60 * 1000).toISOString();

  // Bucket width: ≤1h → 5 min, ≤24h → 15 min, else 1 hour
  const timeDimension =
    periodHours <= 1
      ? "datetimeFiveMinutes"
      : periodHours <= 24
        ? "datetimeFifteenMinutes"
        : "datetimeHour";

  const buildQuery = (scriptFilter: string) => `
    query {
      viewer {
        accounts(filter: { accountTag: "${c.env.CLOUDFLARE_ACCOUNT_ID}" }) {
          series: workersInvocationsAdaptive(
            filter: {
              ${scriptFilter}
              datetime_gt: "${since}"
            }
            limit: 1000
            orderBy: [${timeDimension}_ASC]
          ) {
            dimensions {
              ${timeDimension}
              status
            }
            sum {
              requests
              errors
              subrequests
            }
            quantiles {
              cpuTimeP50
              cpuTimeP99
            }
          }
          totals: workersInvocationsAdaptive(
            filter: {
              ${scriptFilter}
              datetime_gt: "${since}"
            }
            limit: 1
          ) {
            sum {
              requests
              errors
              subrequests
            }
            quantiles {
              cpuTimeP50
              cpuTimeP99
            }
          }
        }
      }
    }
  `;

  const run = async (scriptFilter: string) => {
    const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${c.env.CLOUDFLARE_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query: buildQuery(scriptFilter) }),
    });
    return (await res.json()) as any;
  };

  try {
    let data = await run(`scriptName_in: ${JSON.stringify(scriptNames)}`);
    // Cloudflare documents `_in` for scalar fields but says operator support
    // varies by dataset (it works here; see productionScriptNames). If it
    // refuses the list, fall back to one script: the current production
    // deployment's, which serves production now. A project with no production
    // deployment falls back to the mutable script.
    if (Array.isArray(data?.errors) && data.errors.length > 0) {
      const fallback = project.productionDeploymentId
        ? `${project.slug}-${shortDeployId(project.productionDeploymentId)}-${teamSlug}`
        : scriptName;
      scriptNames = [fallback];
      data = await run(`scriptName: ${JSON.stringify(fallback)}`);
    }
    const account = data?.data?.viewer?.accounts?.[0];
    const series = account?.series ?? [];
    const totals = account?.totals?.[0] ?? null;

    return c.json({
      scriptName,
      scriptNames,
      period,
      totals: totals
        ? {
            requests: totals.sum.requests,
            errors: totals.sum.errors,
            subrequests: totals.sum.subrequests,
            cpuTimeP50: totals.quantiles.cpuTimeP50,
            cpuTimeP99: totals.quantiles.cpuTimeP99,
          }
        : { requests: 0, errors: 0, subrequests: 0, cpuTimeP50: 0, cpuTimeP99: 0 },
      series: series.map((s: any) => ({
        timestamp: s.dimensions[timeDimension],
        status: s.dimensions.status,
        requests: s.sum.requests,
        errors: s.sum.errors,
        cpuTimeP50: s.quantiles.cpuTimeP50,
        cpuTimeP99: s.quantiles.cpuTimeP99,
      })),
    });
  } catch {
    return c.json({
      scriptName,
      scriptNames,
      period,
      totals: { requests: 0, errors: 0, subrequests: 0, cpuTimeP50: 0, cpuTimeP99: 0 },
      series: [],
    });
  }
});

/**
 * Whether dispatch-worker can fire cron at this deployment (migration 0018).
 * No deployment, or a database without the column, means it cannot.
 */
async function hasScheduledEntry(db: D1Database, deploymentId: string | null): Promise<boolean> {
  if (!deploymentId) return false;
  try {
    const row = await db
      .prepare("SELECT scheduledEntry FROM deployment WHERE id = ?")
      .bind(deploymentId)
      .first<{ scheduledEntry: number }>();
    return (row?.scheduledEntry ?? 0) >= 1;
  } catch {
    return false;
  }
}

/**
 * PATCH /projects/:id/triggers
 *
 * Update project triggers (cron schedules, queue toggle).
 *
 * - cron: stored in project.triggers, which dispatch-worker reads every minute
 *   to fire due schedules at the production deployment (dispatch-worker
 *   cron.ts), so a change applies from the next minute. That deployment must
 *   carry the scheduled entry, which a deploy adds when its bundle declares
 *   cron: `cronRequiresRedeploy` says when it does not yet.
 * - queue: stored in project.triggers, but the actual binding lives in the
 *   worker bundle metadata. Toggling queue here only updates the recorded
 *   intent — the change takes effect on next `creek deploy`.
 *
 * Both fields are optional; you can update either or both.
 */
deployments.patch(
  "/:projectId/triggers",
  requireScopes("deploy:production"),
  requirePermission("deploy:create"),
  async (c) => {
    const teamId = c.get("teamId");
    const projectId = c.req.param("projectId");

    // Not resolveProject(): this is the one route that reads `triggers`, and that
    // column is not in the checked-in migrations, so keep the dependency local.
    const project = await c.env.DB.prepare(
      "SELECT id, slug, triggers, productionDeploymentId FROM project WHERE (id = ? OR slug = ?) AND organizationId = ?",
    )
      .bind(projectId, projectId, teamId)
      .first<{
        id: string;
        slug: string;
        triggers: string | null;
        productionDeploymentId: string | null;
      }>();

    if (!project) {
      return c.json({ error: "not_found", message: "Project not found" }, 404);
    }

    const body = await c.req
      .json<{ cron?: unknown; queue?: unknown }>()
      .catch(() => ({}) as { cron?: unknown; queue?: unknown });
    const cronInput = (body as { cron?: unknown }).cron;
    const queueInput = (body as { queue?: unknown }).queue;

    const updateCron = cronInput !== undefined;
    const updateQueue = queueInput !== undefined;

    if (!updateCron && !updateQueue) {
      return c.json({ error: "validation", message: "Provide at least one of: cron, queue" }, 400);
    }

    if (
      updateCron &&
      (!Array.isArray(cronInput) || !cronInput.every((s) => typeof s === "string"))
    ) {
      return c.json({ error: "validation", message: "Field 'cron' must be a string array" }, 400);
    }

    if (updateCron) {
      const unsupported = unsupportedCrons(cronInput as string[]);
      if (unsupported.length > 0) {
        return c.json(
          {
            error: "validation",
            message: `Unsupported cron schedule(s): ${unsupported.join(", ")}. Use five standard fields (minute hour day month weekday, Sunday = 0), without L, W, # or ?`,
          },
          400,
        );
      }
    }

    if (updateQueue && typeof queueInput !== "boolean") {
      return c.json({ error: "validation", message: "Field 'queue' must be a boolean" }, 400);
    }

    // Read existing triggers (preserve fields not being updated)
    let existing: { cron: string[]; queue: boolean } = { cron: [], queue: false };
    try {
      if (project.triggers) existing = JSON.parse(project.triggers);
    } catch {}

    const newCron = updateCron ? (cronInput as string[]) : existing.cron;
    const newQueue = updateQueue ? (queueInput as boolean) : existing.queue;

    // Persist to DB: dispatch-worker reads it every minute.
    const newTriggers = JSON.stringify({ cron: newCron, queue: newQueue });
    await c.env.DB.prepare("UPDATE project SET triggers = ?, updatedAt = ? WHERE id = ?")
      .bind(newTriggers, Date.now(), project.id)
      .run();

    // Audit log
    if (updateCron) {
      await recordAudit(
        c.env.DB,
        c.get("user"),
        c.get("teamId"),
        {
          action: "trigger.cron.update",
          resourceType: "trigger",
          resourceId: project.id,
          metadata: { projectSlug: project.slug, cron: newCron },
        },
        c.get("auditCtx"),
      );
    }
    if (updateQueue && existing.queue !== newQueue) {
      await recordAudit(
        c.env.DB,
        c.get("user"),
        c.get("teamId"),
        {
          action: "trigger.queue.update",
          resourceType: "trigger",
          resourceId: project.id,
          metadata: { projectSlug: project.slug, queue: newQueue },
        },
        c.get("auditCtx"),
      );
    }

    return c.json({
      ok: true,
      cron: newCron,
      queue: newQueue,
      cronRequiresRedeploy:
        newCron.length > 0 && !(await hasScheduledEntry(c.env.DB, project.productionDeploymentId)),
      queueRequiresRedeploy: updateQueue && existing.queue !== newQueue,
    });
  },
);

/**
 * POST /projects/:id/queue/send
 * Send a message to the project's auto-provisioned queue.
 */
deployments.post(
  "/:projectId/queue/send",
  requireScopes("queue:send"),
  requirePermission("deploy:create"),
  async (c) => {
    const teamId = c.get("teamId");
    const projectId = c.req.param("projectId");

    const project = await resolveProject(c.env.DB, projectId!, teamId);

    if (!project) {
      return c.json({ error: "not_found", message: "Project not found" }, 404);
    }

    // Look up the project's queue via resource bindings
    const { getProjectQueueId } = await import("../resources/service.js");
    const queueId = await getProjectQueueId(c.env, project.id);

    if (!queueId) {
      return c.json(
        {
          error: "queue_not_provisioned",
          message:
            "This project does not have a queue. Add `queue = true` under [triggers] in creek.toml and redeploy.",
        },
        400,
      );
    }

    const body = await c.req
      .json<{ message?: unknown }>()
      .catch(() => ({}) as { message?: unknown });
    const messageBody = (body as { message?: unknown }).message;
    if (messageBody === undefined) {
      return c.json({ error: "validation", message: "Missing 'message' field" }, 400);
    }

    try {
      const { sendQueueMessage } = await import("../resources/cloudflare.js");
      await sendQueueMessage(c.env, queueId, messageBody);
      return c.json({ ok: true, queueId });
    } catch (err) {
      return c.json(
        {
          error: "send_failed",
          message: err instanceof Error ? err.message : String(err),
        },
        500,
      );
    }
  },
);

// --- Turbo deploy helpers ---

async function getProjectRepoUrl(db: D1Database, projectId: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT githubRepo FROM project WHERE id = ?")
    .bind(projectId)
    .first<{ githubRepo: string | null }>();
  if (!row?.githubRepo) return null;
  // githubRepo is stored as "owner/repo" — normalize to full URL
  return row.githubRepo.startsWith("http")
    ? row.githubRepo
    : `https://github.com/${row.githubRepo}`;
}

/**
 * Deploy from the remote-builder's KV bundle cache. Runs inside
 * waitUntil — no timeout pressure. Mirrors the PUT /bundle handler's
 * deploy path but reads the bundle from cache instead of the request body.
 */
async function deployFromBundleCache(
  env: any,
  project: { id: string; slug: string; productionBranch: string },
  deployment: {
    id: string;
    teamId: string;
    teamSlug: string;
    branch?: string | null;
    commitSha?: string | null;
  },
  cachedBundleJson: string,
): Promise<void> {
  try {
    // Parse cached bundle (same format as sandbox-api POST /deploy body)
    const bundle = JSON.parse(cachedBundleJson) as {
      assets: Record<string, string>;
      serverFiles?: Record<string, string>;
      manifest: {
        assets: string[];
        hasWorker: boolean;
        entrypoint: string | null;
        mainModule?: string | null;
        renderMode: string;
        framework?: string;
      };
    };

    // Decode assets from base64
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

    // Preserve "worker" as well as "ssr" — deployWithAssets treats both as a
    // server deploy. Coercing "worker" to "spa" here would deploy a worker
    // bundle as a static SPA (a broken app). Anything else defaults to "spa".
    const rm = bundle.manifest.renderMode;
    const renderMode: "spa" | "ssr" | "worker" = rm === "ssr" || rm === "worker" ? rm : "spa";

    // Update status
    await env.DB.prepare("UPDATE deployment SET status = 'deploying', updatedAt = ? WHERE id = ?")
      .bind(Date.now(), deployment.id)
      .run();

    // Deploy via the configured target (same path as PUT /bundle)
    const { resolveDeployTarget } = await import("./target.js");
    await resolveDeployTarget(env).deploy(
      env,
      project.slug,
      deployment.teamSlug,
      deployment.id,
      {
        clientAssets,
        serverFiles,
        mainModule: bundle.manifest.mainModule ?? null,
        renderMode,
        teamId: deployment.teamId,
        teamSlug: deployment.teamSlug,
        projectSlug: project.slug,
        plan: "pro",
        bindings: [],
      },
      deployment.branch,
      // The project's own production branch: the same one the create route's
      // scope check used to decide this deployment is preview or production.
      project.productionBranch,
    );

    await env.DB.prepare("UPDATE deployment SET status = 'active', updatedAt = ? WHERE id = ?")
      .bind(Date.now(), deployment.id)
      .run();

    console.log(`[turbo-deploy] ⚡ deployed ${deployment.id} from cache`);
  } catch (err) {
    console.error("[turbo-deploy] deploy-from-cache failed:", err);
    await env.DB.prepare(
      "UPDATE deployment SET status = 'failed', failedStep = 'deploying', errorMessage = ?, updatedAt = ? WHERE id = ?",
    )
      .bind(err instanceof Error ? err.message : String(err), Date.now(), deployment.id)
      .run();
  }
}

export { deployments };
