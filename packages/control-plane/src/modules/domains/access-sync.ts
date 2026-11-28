/**
 * Keeping Creek-managed Access in step with the project.
 *
 * The main Access application lists the project's custom domains and, with
 * teamMembers, the team's member emails, both as of the last sync. When either
 * changes, Cloudflare keeps enforcing the old lists: a new domain is refused
 * to everyone (the dispatch worker wants a token Access will not issue for it),
 * and a member who left can still sign in. So Creek syncs again:
 *   - right after a custom domain is added or removed (domains/routes.ts),
 *   - right after a member joins or is removed (Better Auth hooks, auth.ts),
 *   - and on every cron tick, for whatever those missed: a member leaving on
 *     their own (Better Auth runs no hook for it), a changed account email,
 *     a deleted user, a sync that failed or found the project busy.
 */

import type { Env, AuthUser } from "../../types.js";
import { recordAudit } from "../audit/service.js";
import type { AuditRequestContext } from "../audit/types.js";
import {
  ProvisionError,
  TEAM_DOMAIN,
  acquireAccessLease,
  deleteCreated,
  memberEmails,
  projectHostnames,
  provisionManagedAccess,
  readManaged,
  releaseAccessLease,
  type ManagedAccess,
} from "./access-managed.js";

/** Same members or domains, in any order, repeats ignored. */
export function sameSet(a: string[], b: string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((v) => sb.has(v));
}

/**
 * Whether Cloudflare still has what the project has now. A list Creek did not
 * record (rows saved before it did) is unknown, not a difference.
 */
export function driftOf(
  managed: ManagedAccess,
  hostnames: string[],
  members: string[],
): { hostnames: boolean; members: boolean } {
  return {
    hostnames: managed.appliedHostnames !== null && !sameSet(managed.appliedHostnames, hostnames),
    members:
      managed.teamMembers &&
      managed.appliedMemberEmails !== null &&
      !sameSet(managed.appliedMemberEmails, members),
  };
}

export type SyncOutcome =
  | { status: "not_managed" | "in_sync" | "busy" | "conflict" }
  | { status: "synced"; hostnames: string[] }
  | { status: "failed"; code: string; message: string };

/** Who the audit log names for a change Creek made by itself. */
const SYSTEM_ACTOR: AuthUser = {
  id: "system",
  email: "system@creek.dev",
  name: "Creek",
  role: null,
  activeOrganizationId: null,
};

const NO_REQUEST: AuditRequestContext = {
  ip: "",
  ipHash: "",
  country: null,
  userAgent: null,
  cfRay: null,
};

interface SyncRow {
  slug: string;
  organizationId: string;
  teamSlug: string;
  accessBypassPaths: string | null;
  accessManaged: string | null;
}

/**
 * Bring one project's managed Access applications up to date, if they drifted.
 * Never throws: the cron and the background callers only log the outcome. A
 * project whose Access settings are being changed right now is left alone
 * (`busy`); that change syncs it, or the next cron tick does.
 */
export async function syncManagedAccess(env: Env, projectId: string): Promise<SyncOutcome> {
  let until: number | null;
  try {
    // Most calls find nothing to do: look before taking the lease (a write).
    const state = await readState(env, projectId);
    if (!state) return { status: "not_managed" };
    if (!state.stale) return { status: "in_sync" };
    until = await acquireAccessLease(env.DB, projectId);
  } catch (err) {
    return { status: "failed", code: "lease", message: String(err) };
  }
  if (until === null) return { status: "busy" };
  try {
    return await syncHoldingLease(env, projectId);
  } catch (err) {
    console.error(`[access-sync] ${projectId}:`, err);
    return { status: "failed", code: "error", message: String(err) };
  } finally {
    await releaseAccessLease(env.DB, projectId, until);
  }
}

/** The project's managed setup and whether it needs a sync; null when not managed. */
async function readState(env: Env, projectId: string) {
  const row = await env.DB.prepare(
    `SELECT p.slug, p.organizationId, o.slug AS teamSlug, p.accessBypassPaths, p.accessManaged
     FROM project p JOIN organization o ON o.id = p.organizationId WHERE p.id = ?`,
  )
    .bind(projectId)
    .first<SyncRow>();
  const managed = readManaged(row?.accessManaged);
  if (!row || !managed) return null;

  const hostnames = await projectHostnames(env, projectId);
  const members = managed.teamMembers ? await memberEmails(env, row.organizationId) : [];
  const drift = driftOf(managed, hostnames, members);
  // Rows saved before Creek recorded what it applied are synced once, to record it.
  const unknown =
    managed.appliedHostnames === null ||
    (managed.teamMembers && managed.appliedMemberEmails === null);
  // With no custom domain left there is nothing to put Access on: the old
  // applications stay (they guard domains Creek no longer serves) and the
  // dispatch worker keeps refusing the project's other hostnames without a
  // token. Retrying every tick would only fail the same way.
  const stale = hostnames.length > 0 && (drift.hostnames || drift.members || unknown);
  return { row, managed, stale };
}

async function syncHoldingLease(env: Env, projectId: string): Promise<SyncOutcome> {
  // Again under the lease: a change may have synced it since the first look.
  const state = await readState(env, projectId);
  if (!state) return { status: "not_managed" };
  if (!state.stale) return { status: "in_sync" };
  const { row, managed } = state;

  let bypassPaths: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.accessBypassPaths ?? "[]");
    if (Array.isArray(parsed)) bypassPaths = parsed.filter((p) => typeof p === "string");
  } catch {
    // Saved by the routes, which validate them; none is the safe reading.
  }

  let result;
  try {
    result = await provisionManagedAccess(env, {
      teamId: row.organizationId,
      teamSlug: row.teamSlug,
      project: { id: projectId, slug: row.slug },
      previous: managed,
      input: {
        accountId: managed.accountId,
        emails: managed.emails,
        emailDomains: managed.emailDomains,
        teamMembers: managed.teamMembers,
      },
      bypassPaths,
      allowNobody: true,
    });
  } catch (err) {
    if (err instanceof ProvisionError) {
      console.warn(`[access-sync] ${projectId}: ${err.code}: ${err.message}`);
      return { status: "failed", code: err.code, message: err.message };
    }
    throw err;
  }

  if (!TEAM_DOMAIN.test(result.teamDomain)) {
    await deleteCreated(result.token, result.managed.accountId, result.created);
    return {
      status: "failed",
      code: "cloudflare_unexpected",
      message: `Cloudflare reported the team domain ${JSON.stringify(result.teamDomain)}`,
    };
  }

  // As in PUT /access/managed: only over the row this sync started from.
  const saved = await env.DB.prepare(
    `UPDATE project SET accessTeamDomain = ?, accessAud = ?, accessManaged = ?, updatedAt = ?
     WHERE id = ? AND accessManaged IS ?`,
  )
    .bind(
      result.teamDomain,
      result.aud,
      JSON.stringify(result.managed),
      Date.now(),
      projectId,
      row.accessManaged,
    )
    .run()
    .catch(async (err) => {
      await deleteCreated(result.token, result.managed.accountId, result.created);
      throw err;
    });
  if (!saved.meta.changes) {
    await deleteCreated(result.token, result.managed.accountId, result.created);
    return { status: "conflict" };
  }

  await recordAudit(
    env.DB,
    SYSTEM_ACTOR,
    row.organizationId,
    {
      action: "domain.access_sync",
      resourceType: "project",
      resourceId: projectId,
      metadata: {
        managed: true,
        accountId: result.managed.accountId,
        hostnames: result.hostnames,
        memberEmails: result.managed.appliedMemberEmails,
        previousHostnames: managed.appliedHostnames,
        previousMemberEmails: managed.appliedMemberEmails,
      },
    },
    NO_REQUEST,
  );
  return { status: "synced", hostnames: result.hostnames };
}

/**
 * Let `work` finish after the response is sent. Without an execution context
 * (tests, scripts) it is awaited instead. The cron retries whatever this
 * loses to the waitUntil time limit.
 */
export async function afterResponse(
  c: { executionCtx: ExecutionContext },
  work: Promise<unknown>,
): Promise<void> {
  let ctx: ExecutionContext | null;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = null; // Hono throws when the request came without one.
  }
  if (ctx) ctx.waitUntil(work);
  else await work;
}

/** Sync every managed project of a team, after its members changed. */
export async function syncTeamManagedAccess(env: Env, teamId: string): Promise<void> {
  let ids: string[];
  try {
    const { results } = await env.DB.prepare(
      "SELECT id FROM project WHERE organizationId = ? AND accessManaged IS NOT NULL",
    )
      .bind(teamId)
      .all<{ id: string }>();
    ids = results.map((r) => r.id);
  } catch (err) {
    if (/no such column/i.test(String(err))) return;
    throw err;
  }
  for (const id of ids) {
    const outcome = await syncManagedAccess(env, id);
    if (outcome.status === "synced") console.log(`[access-sync] ${id}: synced`);
  }
}

/** How many projects one cron tick brings up to date at most. */
export const SWEEP_LIMIT = 20;

/**
 * Cron: sync managed projects that drifted. Checking is D1 only; Cloudflare is
 * called just for those that changed. Projects are taken in random order so a
 * few that keep failing cannot hold the rest back.
 */
export async function sweepManagedAccess(env: Env): Promise<number> {
  let rows: { id: string }[];
  try {
    ({ results: rows } = await env.DB.prepare(
      "SELECT id FROM project WHERE accessManaged IS NOT NULL ORDER BY RANDOM()",
    ).all<{ id: string }>());
  } catch (err) {
    if (/no such column/i.test(String(err))) return 0;
    throw err;
  }
  let attempted = 0;
  let synced = 0;
  for (const { id } of rows) {
    if (attempted >= SWEEP_LIMIT) break;
    const outcome = await syncManagedAccess(env, id);
    if (outcome.status === "synced" || outcome.status === "failed") attempted++;
    if (outcome.status === "synced") synced++;
  }
  return synced;
}
