import { Hono, type MiddlewareHandler } from "hono";
import type { Env, AuthUser } from "../../types.js";
import type { AuditRequestContext } from "../audit/types.js";
import { recordAudit } from "../audit/service.js";
import { requirePermission } from "../tenant/permissions.js";
import { resolveProject } from "../tenant/resolve-project.js";
import { requireScopes } from "../tenant/scope-guard.js";
import {
  ProvisionError,
  TEAM_DOMAIN,
  acquireAccessLease,
  addGoogleLogin,
  parseGoogleClient,
  deleteCreated,
  settleSeatReleases,
  teamLoginMethods,
  teamSeats,
  memberEmails,
  projectHostnames,
  releaseAccessLease,
  parseManagedInput,
  provisionManagedAccess,
  readManaged,
  removeManagedApps,
  type ManagedAccess,
} from "./access-managed.js";
import { driftOf } from "./access-sync.js";
import { checkMailDomains } from "./mail-domains.js";

/**
 * Cloudflare Access protection for a project.
 *
 * The customer puts their custom domain behind an Access application in their
 * own Cloudflare account and gives Creek the team domain and the application's
 * AUD tag. The dispatch worker (packages/dispatch-worker/src/access.ts) then
 * serves the project only on its custom domains, and there only to requests
 * carrying a token from that team for that application (Creek's own
 * hostnames serve the bypass paths alone). The validation here mirrors the
 * worker's, which re-checks every value and refuses anything malformed.
 *
 * Two ways to set it up:
 *   PUT /:projectId/access          the customer made the application and
 *                                   hands Creek its team domain and AUD;
 *   PUT /:projectId/access/managed  Creek makes and keeps the applications in
 *                                   the team's connected Cloudflare account
 *                                   (access-managed.ts).
 */

type AccessEnv = {
  Bindings: Env;
  Variables: {
    user: AuthUser;
    teamId: string;
    teamSlug: string;
    memberRole?: string;
    auditCtx: AuditRequestContext;
  };
};

export const projectAccess = new Hono<AccessEnv>();

const AUD = /^[0-9a-f]{64}$/;
export const MAX_BYPASS_PATHS = 20;
const CERTS_TIMEOUT_MS = 5 * 1000;

/** `https://Acme.cloudflareaccess.com/` and `acme` both mean acme.cloudflareaccess.com. */
export function normalizeTeamDomain(value: string): string {
  let v = value.trim().toLowerCase();
  v = v.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (v && !v.includes(".")) v = `${v}.cloudflareaccess.com`;
  return v;
}

const ENCODED_PATH_SPECIAL_RE = /%(?:25)*(?:2e|2f|5c|00)/i;
const DOT_SEGMENT_RE = /(?:^|\/)\.\.?(?:\/|$)/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Same rule as the dispatch worker's isBypassPath. */
export function isBypassPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!value.startsWith("/") || value.length > 256) return false;
  if (
    /[?#\s\\]/.test(value) ||
    value.includes("//") ||
    CONTROL_CHAR_RE.test(value) ||
    ENCODED_PATH_SPECIAL_RE.test(value)
  ) {
    return false;
  }
  const body = value.endsWith("/*") ? value.slice(0, -2) : value;
  if (body === "" || body === "/") return false;
  return !body.includes("*") && !DOT_SEGMENT_RE.test(body);
}

type Parsed =
  | { ok: true; teamDomain: string; aud: string; bypassPaths: string[] }
  | { ok: false; message: string };

export function parseAccessBody(body: unknown): Parsed {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      message: "Expected a JSON object with teamDomain and aud",
    };
  }
  const { teamDomain, aud, bypassPaths } = body as Record<string, unknown>;
  if (typeof teamDomain !== "string" || !TEAM_DOMAIN.test(normalizeTeamDomain(teamDomain))) {
    return {
      ok: false,
      message: "teamDomain must be your Zero Trust team domain, <team>.cloudflareaccess.com",
    };
  }
  if (typeof aud !== "string" || !AUD.test(aud.trim().toLowerCase())) {
    return {
      ok: false,
      message:
        "aud must be the Access application's Application Audience (AUD) tag: 64 hex characters",
    };
  }
  const paths = parseBypassPaths(bypassPaths);
  if (typeof paths === "string") return { ok: false, message: paths };
  return {
    ok: true,
    teamDomain: normalizeTeamDomain(teamDomain),
    aud: aud.trim().toLowerCase(),
    bypassPaths: paths,
  };
}

/** The bypass path list, de-duplicated, or the reason it is refused. */
export function parseBypassPaths(value: unknown): string[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_BYPASS_PATHS) {
    return `bypassPaths must be a list of at most ${MAX_BYPASS_PATHS} paths`;
  }
  const bad = value.find((p) => !isBypassPath(p));
  if (bad !== undefined) {
    return `Invalid bypass path ${JSON.stringify(bad)}: use an absolute path prefix such as /health or /api/webhooks/*; / alone would bypass the whole site`;
  }
  return [...new Set(value as string[])];
}

/**
 * Whether the team publishes signing keys. A typo'd team domain would lock the
 * project to tokens nobody can produce, so it is refused up front. (A wrong AUD
 * can't be checked from here: the application belongs to the customer's
 * account. It shows as 403s on the custom domain until corrected.)
 */
async function teamHasKeys(teamDomain: string): Promise<boolean> {
  try {
    const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
      signal: AbortSignal.timeout(CERTS_TIMEOUT_MS),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { keys?: unknown };
    return Array.isArray(body.keys) && body.keys.length > 0;
  } catch {
    return false;
  }
}

function isMissingAccessColumn(err: unknown): boolean {
  return /no such column.*access/i.test(err instanceof Error ? err.message : String(err));
}

function migrationPending(c: { json: (b: unknown, s: 503) => Response }) {
  return c.json(
    {
      error: "not_available",
      message: "Access protection isn't available yet: the database migration is pending",
    },
    503,
  );
}

function concurrentChange(c: { json: (b: unknown, s: 409) => Response }) {
  return c.json(
    {
      error: "conflict",
      message: "The project's Access settings changed while saving: reload and try again",
    },
    409,
  );
}

/**
 * Every change to a project's Access settings holds the project's lease, so
 * two changes never interleave their Cloudflare calls and D1 writes (which
 * could leave Cloudflare enforcing one allow-list while Creek shows another).
 * A second change meanwhile gets 409 busy.
 */
const accessLease: MiddlewareHandler<AccessEnv> = async (c, next) => {
  const project = await resolveProject(c.env.DB, c.req.param("projectId")!, c.get("teamId"));
  if (!project) return c.json({ error: "not_found", message: "Project not found" }, 404);
  let until: number | null;
  try {
    until = await acquireAccessLease(c.env.DB, project.id);
  } catch (err) {
    if (isMissingAccessColumn(err)) return migrationPending(c);
    throw err;
  }
  if (until === null) {
    return c.json(
      {
        error: "busy",
        message:
          "Another change to this project's Access settings is in progress: try again in a moment",
      },
      409,
    );
  }
  try {
    await next();
  } finally {
    await releaseAccessLease(c.env.DB, project.id, until);
  }
};

interface AccessRow {
  accessTeamDomain: string | null;
  accessAud: string | null;
  accessBypassPaths: string | null;
  accessManaged: string | null;
}

function readRow(db: Env["DB"], projectId: string) {
  return db
    .prepare(
      "SELECT accessTeamDomain, accessAud, accessBypassPaths, accessManaged FROM project WHERE id = ?",
    )
    .bind(projectId)
    .first<AccessRow>();
}

/** What GET shows about a managed setup: the account, and who gets in. */
function managedView(m: ManagedAccess) {
  return {
    accountId: m.accountId,
    emails: m.emails,
    emailDomains: m.emailDomains,
    teamMembers: m.teamMembers,
    loginMethods: m.loginMethods,
  };
}

/** The saved bypass paths; unreadable is none, as the worker treats it. */
function savedBypassPaths(row: AccessRow | null): string[] {
  try {
    const parsed: unknown = JSON.parse(row?.accessBypassPaths ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isBypassPath) : [];
  } catch {
    return [];
  }
}

function toStatus(row: AccessRow | null) {
  if (!row?.accessTeamDomain && !row?.accessAud) {
    return { protected: false as const };
  }
  const managed = readManaged(row.accessManaged);
  return {
    protected: true as const,
    teamDomain: row.accessTeamDomain,
    aud: row.accessAud,
    bypassPaths: savedBypassPaths(row),
    managed: managed ? managedView(managed) : null,
  };
}

const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1);

/**
 * The status, plus what a person deciding about it needs: the project's
 * custom domains now; for a Creek-managed setup, who the team-member rule
 * covers now, whether Cloudflare still has the domains and members it was
 * last synced with, and which listed email domains cannot receive the
 * one-time PIN.
 */
projectAccess.get(
  "/:projectId/access",
  requireScopes("domain:read"),
  requirePermission("project:read"),
  async (c) => {
    const project = await resolveProject(c.env.DB, c.req.param("projectId")!, c.get("teamId"));
    if (!project) return c.json({ error: "not_found", message: "Project not found" }, 404);
    let row: AccessRow | null;
    try {
      row = await readRow(c.env.DB, project.id);
    } catch (err) {
      if (isMissingAccessColumn(err)) return migrationPending(c);
      throw err;
    }
    const status = toStatus(row);
    const hostnames = await projectHostnames(c.env, project.id);
    const managed = status.protected ? readManaged(row?.accessManaged) : null;
    if (!status.protected || !managed) return c.json({ ...status, hostnames });

    const members = managed.teamMembers ? await memberEmails(c.env, c.get("teamId")) : [];
    // Creek syncs these by itself (access-sync.ts); until it has, Cloudflare
    // still enforces the lists it was last given.
    const outOfSync = driftOf(managed, hostnames, members);
    const [mail, seats, accountLoginMethods] = await Promise.all([
      checkMailDomains([...[...managed.emails, ...members].map(domainOf), ...managed.emailDomains]),
      // Account-wide: every Access application of the customer's account.
      teamSeats(c.env, c.get("teamId"), managed.accountId),
      teamLoginMethods(c.env, c.get("teamId"), managed.accountId),
    ]);
    return c.json({
      ...status,
      hostnames,
      managed: {
        ...managedView(managed),
        memberEmails: members,
        // Who Cloudflare lets in by the team-member rule until the next sync.
        appliedMemberEmails: managed.teamMembers ? managed.appliedMemberEmails : null,
        outOfSync,
      },
      noMailDomains: mail.noMail,
      noMxDomains: mail.noMx,
      seats,
      // Every login method of the account, to choose from; null when unreadable.
      accountLoginMethods,
    });
  },
);

projectAccess.put(
  "/:projectId/access",
  requireScopes("domain:write"),
  requirePermission("domain:manage"),
  accessLease,
  async (c) => {
    const body = await c.req.json<unknown>().catch(() => null);
    const parsed = parseAccessBody(body);
    if (!parsed.ok) return c.json({ error: "validation", message: parsed.message }, 400);

    const project = await resolveProject(c.env.DB, c.req.param("projectId")!, c.get("teamId"));
    if (!project) return c.json({ error: "not_found", message: "Project not found" }, 404);

    let current: AccessRow | null;
    try {
      current = await readRow(c.env.DB, project.id);
    } catch (err) {
      if (isMissingAccessColumn(err)) return migrationPending(c);
      throw err;
    }
    // Overwriting would leave Creek's applications behind, unreachable.
    if (readManaged(current?.accessManaged)) {
      return c.json(
        {
          error: "managed_by_creek",
          message:
            "Creek manages this project's Access applications: change them with PUT /projects/:id/access/managed, or remove protection first",
        },
        409,
      );
    }

    if (!(await teamHasKeys(parsed.teamDomain))) {
      return c.json(
        {
          error: "team_not_found",
          message: `${parsed.teamDomain} publishes no Access signing keys. Check the team domain under Zero Trust → Settings → Custom Pages.`,
        },
        400,
      );
    }

    // Only if no managed setup was saved since the check above.
    let saved;
    try {
      saved = await c.env.DB.prepare(
        `UPDATE project SET accessTeamDomain = ?, accessAud = ?, accessBypassPaths = ?,
           accessManaged = NULL, updatedAt = ?
         WHERE id = ? AND accessManaged IS ?`,
      )
        .bind(
          parsed.teamDomain,
          parsed.aud,
          JSON.stringify(parsed.bypassPaths),
          Date.now(),
          project.id,
          current?.accessManaged ?? null,
        )
        .run();
    } catch (err) {
      if (isMissingAccessColumn(err)) return migrationPending(c);
      throw err;
    }
    if (!saved.meta.changes) return concurrentChange(c);

    await recordAudit(
      c.env.DB,
      c.get("user"),
      c.get("teamId"),
      {
        action: "domain.access_update",
        resourceType: "project",
        resourceId: project.id,
        metadata: {
          teamDomain: parsed.teamDomain,
          aud: parsed.aud,
          bypassPaths: parsed.bypassPaths,
        },
      },
      c.get("auditCtx"),
    );

    return c.json({
      ok: true,
      protected: true,
      teamDomain: parsed.teamDomain,
      aud: parsed.aud,
      bypassPaths: parsed.bypassPaths,
    });
  },
);

/**
 * Creek makes (or updates) the Access applications in the team's connected
 * Cloudflare account, then protects the project with them.
 *
 * Body: { accountId?, emails?, emailDomains?, teamMembers?, loginMethods?, bypassPaths? }.
 * loginMethods: identity provider ids to offer ([] for all; left out keeps
 * what is saved); with one, people go straight to it. bypassPaths: left out
 * keeps what is saved too.
 * accountId may be left out when the grant covers one account, or once set.
 * teamMembers adds the Creek team's members' emails as of this call.
 */
projectAccess.put(
  "/:projectId/access/managed",
  requireScopes("domain:write"),
  requirePermission("domain:manage"),
  accessLease,
  async (c) => {
    const body = await c.req.json<unknown>().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "validation", message: "Expected a JSON object" }, 400);
    }
    const parsed = parseManagedInput(body as Record<string, unknown>);
    if (!parsed.ok) return c.json({ error: "validation", message: parsed.message }, 400);
    const sentPaths = (body as Record<string, unknown>).bypassPaths;
    const givenPaths = sentPaths === undefined ? null : parseBypassPaths(sentPaths);
    if (typeof givenPaths === "string") {
      return c.json({ error: "validation", message: givenPaths }, 400);
    }

    const teamId = c.get("teamId");
    const project = await resolveProject(c.env.DB, c.req.param("projectId")!, teamId);
    if (!project) return c.json({ error: "not_found", message: "Project not found" }, 404);

    let current: AccessRow | null;
    try {
      current = await readRow(c.env.DB, project.id);
    } catch (err) {
      if (isMissingAccessColumn(err)) return migrationPending(c);
      throw err;
    }
    // Left out, like loginMethods, keeps what is saved.
    const bypassPaths = givenPaths ?? savedBypassPaths(current);

    let result;
    try {
      result = await provisionManagedAccess(c.env, {
        teamId,
        teamSlug: c.get("teamSlug"),
        project,
        previous: readManaged(current?.accessManaged),
        input: parsed.input,
        bypassPaths,
      });
    } catch (err) {
      if (err instanceof ProvisionError) {
        return c.json({ error: err.code, message: err.message, ...err.extra }, err.status);
      }
      throw err;
    }

    if (!TEAM_DOMAIN.test(result.teamDomain)) {
      await deleteCreated(result.token, result.managed.accountId, result.created);
      return c.json(
        {
          error: "cloudflare_unexpected",
          message: `Cloudflare reported the team domain ${JSON.stringify(result.teamDomain)}, which Creek cannot verify tokens from`,
        },
        502,
      );
    }

    const savedJson = JSON.stringify(result.managed);
    // Save only over the row this request started from. Another request that
    // saved meanwhile owns the project's applications now; the ones this
    // request created would be tracked by nothing, so they go.
    let saved;
    try {
      saved = await c.env.DB.prepare(
        `UPDATE project SET accessTeamDomain = ?, accessAud = ?, accessBypassPaths = ?,
           accessManaged = ?, updatedAt = ?
         WHERE id = ? AND accessManaged IS ?`,
      )
        .bind(
          result.teamDomain,
          result.aud,
          JSON.stringify(bypassPaths),
          savedJson,
          Date.now(),
          project.id,
          current?.accessManaged ?? null,
        )
        .run();
    } catch (err) {
      await deleteCreated(result.token, result.managed.accountId, result.created);
      throw err;
    }
    if (!saved.meta.changes) {
      await deleteCreated(result.token, result.managed.accountId, result.created);
      return concurrentChange(c);
    }

    // Whoever this change dropped is already refused by the dispatch worker
    // (it checks the list), and was saved with the change as owing a seat
    // (pendingSeatReleases): give those back now, or the next sync will.
    const seatRelease = await settleSeatReleases(
      c.env,
      project.id,
      teamId,
      result.managed,
      savedJson,
      { token: result.token, scopes: result.scopes },
    );

    await recordAudit(
      c.env.DB,
      c.get("user"),
      teamId,
      {
        action: "domain.access_update",
        resourceType: "project",
        resourceId: project.id,
        metadata: {
          managed: true,
          accountId: result.managed.accountId,
          teamDomain: result.teamDomain,
          aud: result.aud,
          hostnames: result.hostnames,
          emails: result.managed.emails,
          emailDomains: result.managed.emailDomains,
          teamMembers: result.managed.teamMembers,
          loginMethods: result.managed.loginMethods,
          bypassPaths,
          seatRelease,
        },
      },
      c.get("auditCtx"),
    );

    return c.json({
      ok: true,
      protected: true,
      teamDomain: result.teamDomain,
      aud: result.aud,
      bypassPaths,
      hostnames: result.hostnames,
      managed: managedView(result.managed),
      // Whose Zero Trust seats this change gave back.
      seatRelease,
    });
  },
);

/**
 * Add Google sign-in to the Cloudflare account a Creek-managed project lives
 * in, from the customer's own Google OAuth client.
 *
 * Body: { clientId, clientSecret }. The client's redirect URI must be
 * https://<teamDomain>/cdn-cgi/access/callback. Returns { loginMethod }; it
 * is not offered on the sign-in page until a PUT /access/managed chooses it.
 * The secret is passed to Cloudflare, never stored or recorded by Creek.
 */
projectAccess.post(
  "/:projectId/access/login-methods/google",
  requireScopes("domain:write"),
  requirePermission("domain:manage"),
  async (c) => {
    const body = await c.req.json<unknown>().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "validation", message: "Expected a JSON object" }, 400);
    }
    const client = parseGoogleClient(body as Record<string, unknown>);
    if (!client.ok) return c.json({ error: "validation", message: client.message }, 400);

    const teamId = c.get("teamId");
    const project = await resolveProject(c.env.DB, c.req.param("projectId")!, teamId);
    if (!project) return c.json({ error: "not_found", message: "Project not found" }, 404);
    let row: AccessRow | null;
    try {
      row = await readRow(c.env.DB, project.id);
    } catch (err) {
      if (isMissingAccessColumn(err)) return migrationPending(c);
      throw err;
    }
    const managed = readManaged(row?.accessManaged);
    if (!managed) {
      return c.json(
        {
          error: "not_managed",
          message: "Let Creek manage this project's protection first",
        },
        409,
      );
    }

    let loginMethod;
    try {
      loginMethod = await addGoogleLogin(c.env, teamId, managed.accountId, client);
    } catch (err) {
      if (err instanceof ProvisionError) {
        return c.json({ error: err.code, message: err.message, ...err.extra }, err.status);
      }
      throw err;
    }

    await recordAudit(
      c.env.DB,
      c.get("user"),
      teamId,
      {
        action: "domain.access_login_method_add",
        resourceType: "project",
        resourceId: project.id,
        metadata: {
          accountId: managed.accountId,
          loginMethod,
          clientId: client.clientId,
        },
      },
      c.get("auditCtx"),
    );

    return c.json({ ok: true, loginMethod });
  },
);

projectAccess.delete(
  "/:projectId/access",
  requireScopes("domain:write"),
  requirePermission("domain:manage"),
  accessLease,
  async (c) => {
    const project = await resolveProject(c.env.DB, c.req.param("projectId")!, c.get("teamId"));
    if (!project) return c.json({ error: "not_found", message: "Project not found" }, 404);

    let current: AccessRow | null;
    try {
      current = await readRow(c.env.DB, project.id);
    } catch (err) {
      if (isMissingAccessColumn(err)) return migrationPending(c);
      throw err;
    }

    // Delete Creek's applications first. If that fails, protection still
    // comes off: the applications left behind keep the custom domain behind
    // Access (the safe side), and the answer names them for manual removal.
    const managed = readManaged(current?.accessManaged);
    const cleanup = managed ? await removeManagedApps(c.env, c.get("teamId"), managed) : null;

    await c.env.DB.prepare(
      `UPDATE project SET accessTeamDomain = NULL, accessAud = NULL, accessBypassPaths = NULL,
         accessManaged = NULL, updatedAt = ? WHERE id = ?`,
    )
      .bind(Date.now(), project.id)
      .run();

    await recordAudit(
      c.env.DB,
      c.get("user"),
      c.get("teamId"),
      {
        action: "domain.access_remove",
        resourceType: "project",
        resourceId: project.id,
        ...(managed
          ? {
              metadata: {
                managed: true,
                accountId: managed.accountId,
                cloudflareCleanup: cleanup?.ok ? "deleted" : "failed",
              },
            }
          : {}),
      },
      c.get("auditCtx"),
    );

    if (cleanup && !cleanup.ok) {
      return c.json({
        ok: true,
        protected: false,
        cloudflareCleanup: {
          ok: false,
          message: `Protection is off, but Creek could not delete its Access applications (${cleanup.message}). Delete them in Cloudflare Zero Trust → Access → Applications.`,
          accountId: managed!.accountId,
          appIds: cleanup.appIds,
        },
      });
    }
    return c.json({ ok: true, protected: false });
  },
);
