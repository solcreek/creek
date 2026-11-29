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
  settleSeatReleases,
  memberEmails,
  normalizeMemberEmails,
  projectHostnames,
  provisionManagedAccess,
  readManaged,
  releaseAccessLease,
  type ManagedAccess,
  type SeatRelease,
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
  | { status: "synced"; hostnames: string[]; seatRelease: SeatRelease }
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
  return {
    row,
    managed,
    stale: isStale(managed, hostnames, members),
    policy: needsPolicySync(managed, hostnames, members),
  };
}

/** Whether a managed project needs a sync, given its domains and members now. */
function isStale(managed: ManagedAccess, hostnames: string[], members: string[]): boolean {
  return needsPolicySync(managed, hostnames, members) || managed.pendingSeatReleases.length > 0;
}

/** Whether Cloudflare's applications must be rewritten (not just seats given back). */
function needsPolicySync(managed: ManagedAccess, hostnames: string[], members: string[]): boolean {
  // With no custom domain left there is nothing to put Access on: the old
  // applications stay (they guard domains Creek no longer serves) and the
  // dispatch worker keeps refusing the project's other hostnames without a
  // token. Retrying every tick would only fail the same way.
  if (!hostnames.length) return false;
  const drift = driftOf(managed, hostnames, members);
  // Rows saved before Creek recorded what it applied are synced once, to record it.
  const unknown =
    managed.appliedHostnames === null ||
    (managed.teamMembers && managed.appliedMemberEmails === null);
  return drift.hostnames || drift.members || unknown;
}

async function syncHoldingLease(env: Env, projectId: string): Promise<SyncOutcome> {
  // Again under the lease: a change may have synced it since the first look.
  const state = await readState(env, projectId);
  if (!state) return { status: "not_managed" };
  if (!state.stale) return { status: "in_sync" };
  const { row, managed } = state;

  // The applications are current; only seats an earlier change owes are left.
  if (!state.policy) {
    const seatRelease = await settleSeatReleases(
      env,
      projectId,
      row.organizationId,
      managed,
      row.accessManaged!,
    );
    if (!seatRelease.freed.length && !seatRelease.skipped) {
      // Cloudflare refused, or was unreachable: still owed, nothing to
      // audit, and the next tick retries.
      if (seatRelease.failed.length) {
        return {
          status: "failed",
          code: "seat_release_failed",
          message: `Could not free ${seatRelease.failed.length} Zero Trust seat(s) yet`,
        };
      }
      // Every seat was already free (an earlier attempt cut off after
      // Cloudflare freed it, or freed in the dashboard): nothing is owed any
      // more, and nothing changed in Cloudflare to audit.
      return { status: "synced", hostnames: managed.appliedHostnames ?? [], seatRelease };
    }
    await auditSync(env, row.organizationId, projectId, {
      managed: true,
      accountId: managed.accountId,
      seatRelease,
    });
    return { status: "synced", hostnames: managed.appliedHostnames ?? [], seatRelease };
  }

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
        // Keep what is saved, dropping any the account no longer has.
        loginMethods: null,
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
  const savedJson = JSON.stringify(result.managed);
  const saved = await env.DB.prepare(
    `UPDATE project SET accessTeamDomain = ?, accessAud = ?, accessManaged = ?, updatedAt = ?
     WHERE id = ? AND accessManaged IS ?`,
  )
    .bind(result.teamDomain, result.aud, savedJson, Date.now(), projectId, row.accessManaged)
    .run()
    .catch(async (err) => {
      await deleteCreated(result.token, result.managed.accountId, result.created);
      throw err;
    });
  if (!saved.meta.changes) {
    await deleteCreated(result.token, result.managed.accountId, result.created);
    return { status: "conflict" };
  }

  // The new list is live (and the dispatch worker refuses whoever it dropped),
  // and their seats are saved as owed: give those back now. If this is cut
  // short, the next sync finishes it.
  const seatRelease = await settleSeatReleases(
    env,
    projectId,
    row.organizationId,
    result.managed,
    savedJson,
    { token: result.token, scopes: result.scopes },
  );

  await auditSync(env, row.organizationId, projectId, {
    managed: true,
    accountId: result.managed.accountId,
    hostnames: result.hostnames,
    memberEmails: result.managed.appliedMemberEmails,
    previousHostnames: managed.appliedHostnames,
    previousMemberEmails: managed.appliedMemberEmails,
    seatRelease,
  });
  return { status: "synced", hostnames: result.hostnames, seatRelease };
}

function auditSync(
  env: Env,
  teamId: string,
  projectId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  return recordAudit(
    env.DB,
    SYSTEM_ACTOR,
    teamId,
    { action: "domain.access_sync", resourceType: "project", resourceId: projectId, metadata },
    NO_REQUEST,
  );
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

/** Managed projects that need a sync, found with three queries however many there are. */
async function staleProjects(env: Env): Promise<string[]> {
  const managedOnly = "SELECT id FROM project WHERE accessManaged IS NOT NULL";
  type Row = Record<string, string>;
  const [projects, domains, members] = await Promise.all([
    env.DB.prepare(
      "SELECT id, organizationId, accessManaged FROM project WHERE accessManaged IS NOT NULL",
    ).all<Row>(),
    env.DB.prepare(
      `SELECT projectId, hostname FROM custom_domain WHERE projectId IN (${managedOnly})`,
    ).all<Row>(),
    env.DB.prepare(
      `SELECT m.organizationId AS organizationId, u.email AS email
       FROM member m JOIN user u ON u.id = m.userId
       WHERE m.organizationId IN (
         SELECT organizationId FROM project WHERE accessManaged IS NOT NULL)`,
    ).all<Row>(),
  ]);
  const group = (rows: Record<string, string>[], key: string, value: string) => {
    const map = new Map<string, string[]>();
    for (const r of rows) map.set(r[key]!, [...(map.get(r[key]!) ?? []), r[value]!]);
    return map;
  };
  const hostnamesOf = group(domains!.results, "projectId", "hostname");
  const emailsOf = group(members!.results, "organizationId", "email");

  const stale: string[] = [];
  for (const p of projects!.results) {
    const managed = readManaged(p.accessManaged);
    if (!managed) continue;
    const members = managed.teamMembers
      ? normalizeMemberEmails(emailsOf.get(p.organizationId!) ?? [])
      : [];
    if (isStale(managed, hostnamesOf.get(p.id!) ?? [], members)) stale.push(p.id!);
  }
  return stale;
}

/**
 * Cron: sync managed projects that drifted. Finding them costs a fixed three
 * D1 queries; only those are synced, at most SWEEP_LIMIT a tick, in random
 * order so a few that keep failing cannot hold the rest back.
 */
export async function sweepManagedAccess(env: Env): Promise<number> {
  let stale: string[];
  try {
    stale = await staleProjects(env);
  } catch (err) {
    if (/no such column/i.test(String(err))) return 0;
    throw err;
  }
  for (let i = stale.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [stale[i], stale[j]] = [stale[j]!, stale[i]!];
  }
  let synced = 0;
  for (const id of stale.slice(0, SWEEP_LIMIT)) {
    if ((await syncManagedAccess(env, id)).status === "synced") synced++;
  }
  return synced;
}
