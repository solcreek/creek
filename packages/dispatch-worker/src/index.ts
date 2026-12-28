import {
  type ParsedHostname,
  type TeamInfo,
  getLimitsForPlan,
  limitExceededBody,
  parseHostnameWithTeams,
  productionScriptName,
} from "./parse.js";
import { runCronTick } from "./cron.js";
import { deliverQueueBatch } from "./queue.js";
import { inferContentType } from "@solcreek/deploy-core/content-type";
import { isLocalConfigRequest } from "@solcreek/deploy-core/local-config";
import {
  ACCESS_JWT_HEADER,
  ACCESS_STRIPPED_HEADERS,
  type AccessConfig,
  accessDenied,
  accessUnavailable,
  allowedBy,
  createMembershipLookup,
  createKeyLookup,
  isBypassed,
  parseAccessConfig,
  verifyAccessJwt,
} from "./access.js";

interface Env {
  DISPATCHER: {
    get(
      name: string,
      // `props` reach the user script as ctx.props. Visitor traffic passes
      // none; cron.ts passes the schedule that fired.
      args?: { props?: Record<string, unknown> },
      options?: { limits?: { cpuMs?: number; subRequests?: number } },
    ): { fetch(request: Request): Promise<Response> };
  };
  DB: D1Database;
  CREEK_DOMAIN: string;
}

// --- Team cache (slug + plan) ---

let teamsCache: TeamInfo[] = [];
let teamsCacheTime = 0;
const TEAM_CACHE_TTL = 5 * 60 * 1000;

/** Rate limit for the stale-team-list warning. See getTeams. */
let staleTeamsWarnedAt = 0;
const STALE_TEAMS_WARN_INTERVAL = 60 * 1000;

async function getTeams(db: D1Database): Promise<TeamInfo[]> {
  if (Date.now() - teamsCacheTime < TEAM_CACHE_TTL) return teamsCache;
  try {
    const rows = await db
      .prepare("SELECT slug, plan FROM organization ORDER BY length(slug) DESC")
      .all<TeamInfo>();
    teamsCache = rows.results;
    teamsCacheTime = Date.now();
    return teamsCache;
  } catch (e: unknown) {
    // A stale team list is enormously better than a 503: slugs change
    // rarely, and the alternative is refusing every request in this
    // isolate for as long as D1 is unreachable. Only propagate when we
    // have never successfully loaded one.
    //
    // `teamsCacheTime` is deliberately NOT advanced — the next request
    // retries rather than pinning the stale list for a full TTL.
    if (teamsCacheTime > 0) {
      // Throttled: because `teamsCacheTime` is not advanced, EVERY request
      // retries, so an unthrottled warning would emit once per request for
      // the whole outage — flooding Workers Logs exactly when an operator
      // is trying to read them, and billing for the privilege. One line a
      // minute per isolate is enough to establish "this is still
      // happening"; the retry cadence is deliberately left untouched.
      const now = Date.now();
      if (now - staleTeamsWarnedAt >= STALE_TEAMS_WARN_INTERVAL) {
        staleTeamsWarnedAt = now;
        console.warn(
          `[dispatch] team list refresh failed, serving stale: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
      return teamsCache;
    }
    throw e;
  }
}

// --- Route cache (hostname → script + plan) ---
//
// `resolveScriptName` ran on EVERY request with no cache, and creek-db is
// single-region (WNAM) with read replication disabled. Every request from
// every colo — static assets and 304s included — therefore paid a
// long-haul round trip before anything else could happen. Measured from
// Taipei: ~0.33s to a `cf-cache-status: HIT` asset, against ~0.15s for the
// same object from a US colo. That gap is the ocean.
//
// It was also the platform's largest failure surface: one mandatory
// cross-Pacific dependency per request, which is how a tenant came to see
// ~0.47% of invocations fail (see the Error 1101 report of 2026-07-30).
//
// What is safe to cache, and why:
//   - branch script names are deterministic (`{project}-git-{branch}-{team}`)
//     and a redeploy updates the WfP script IN PLACE, so a cached entry
//     stays correct across deploys.
//   - production names the immutable script of the deployment that
//     `productionDeploymentId` points at. A deploy, promote or rollback
//     moves the pointer, and a cached entry keeps serving the previous
//     deployment until it expires: production follows the pointer within
//     ROUTE_CACHE_TTL.
//   - previews (branch and deployment) first look up a project whose slug is
//     the whole preview-shaped name (ownProductionRoute). Where one exists,
//     the hostname is that project's default hostname and follows its
//     pointer like production; otherwise it names the preview script.
//
// The sharp edge is custom domains: if one is detached from tenant A and
// attached to tenant B, cached entries keep routing to A for up to the
// TTL. Keeping the window at a minute bounds that; a shorter TTL would
// trade away most of the benefit, since custom domains are the case that
// costs two round trips.
//
// Negative results are NOT cached — a project created seconds ago must
// not stay 404 for a minute.
//
// The canonical-host decision (redirect to the primary custom domain, or
// noindex) rides in the same entry, so it costs no lookup of its own and a
// change to it lands within the same minute.
const ROUTE_CACHE_TTL = 60 * 1000;
/**
 * A protected project's entry carries its Access allow-list, and the list is
 * what keeps out someone taken off it (their Cloudflare session lives on), so
 * it is reread sooner: removing a person lands within this window. Only
 * protected projects pay the extra D1 round trips.
 */
const PROTECTED_ROUTE_CACHE_TTL = 10 * 1000;
/** Bounds isolate memory; hostnames are attacker-suppliable. */
const ROUTE_CACHE_MAX = 2000;

interface RouteEntry {
  scriptName: string;
  plan: string;
  /**
   * Whether the hostname resolved as a tenant's own custom domain.
   *
   * Security-relevant, so it is cached rather than re-derived: it decides
   * whether `Set-Cookie` gets its `Domain=` narrowed. Shared
   * `*.bycreek.com` subdomains MUST be narrowed (otherwise one tenant can
   * scope a cookie to the parent and have it land on a sibling); a tenant
   * on its own domain must NOT be. It cannot be recomputed from the
   * hostname alone — "no team slug matched" is one of the ways a hostname
   * becomes custom, and that needs the team list.
   */
  isCustomDomain: boolean;
  /** Custom domain this default hostname redirects to; null when it serves. */
  redirectHost: string | null;
  /** Whether responses are marked `X-Robots-Tag: noindex`. */
  noindex: boolean;
  /** The project's Access settings; see ResolvedRoute. */
  access: AccessConfig | null;
  expires: number;
}

/** Where a hostname routes, as resolved from D1. */
interface ResolvedRoute {
  scriptName: string;
  redirectHost: string | null;
  noindex: boolean;
  /**
   * The project's Cloudflare Access settings, or null when it is not
   * protected. Cached with the route: turning protection on takes effect
   * within ROUTE_CACHE_TTL, any change to it after that (the allow-list, or
   * turning it off) within PROTECTED_ROUTE_CACHE_TTL.
   */
  access: AccessConfig | null;
}

const routeCache = new Map<string, RouteEntry>();

function getCachedRoute(hostname: string): RouteEntry | null {
  const hit = routeCache.get(hostname);
  if (!hit) return null;
  if (Date.now() >= hit.expires) {
    routeCache.delete(hostname);
    return null;
  }
  return hit;
}

function cacheRoute(
  hostname: string,
  route: ResolvedRoute,
  plan: string,
  isCustomDomain: boolean,
): void {
  if (routeCache.size >= ROUTE_CACHE_MAX) {
    // Map iterates in insertion order, so this drops the oldest entry.
    const oldest = routeCache.keys().next().value;
    if (oldest !== undefined) routeCache.delete(oldest);
  }
  routeCache.set(hostname, {
    ...route,
    plan,
    isCustomDomain,
    expires: Date.now() + (route.access ? PROTECTED_ROUTE_CACHE_TTL : ROUTE_CACHE_TTL),
  });
}

// --- Hostname parsing (delegates to pure function) ---

async function parseHostname(
  hostname: string,
  domain: string,
  db: D1Database,
): Promise<ParsedHostname> {
  const teams = await getTeams(db);
  return parseHostnameWithTeams(hostname, domain, teams);
}

// --- Route resolution ---

interface AccessColumns {
  accessTeamDomain?: string | null;
  accessAud?: string | null;
  accessBypassPaths?: string | null;
  accessManaged?: string | null;
  accessTeamId?: string | null;
}

interface ProductionRow extends AccessColumns {
  productionDeploymentId: string | null;
  redirectToPrimaryDomain?: number | null;
  primaryDomain?: string | null;
}

// The project's Access settings ride along on every routing query (no extra
// round trip). Before migration 0016 the columns don't exist; the same query
// runs again with NULLs in their place, so routing never depends on them.
// accessManaged (0017) falls back on its own, so a database without it keeps
// enforcing the token, only without the managed allow-list.
// accessTeamId (the project's team) is what the team-member rule is checked
// against, live, on each request (see enforceAccess).
const ACCESS_COLUMNS =
  "p.accessTeamDomain, p.accessAud, p.accessBypassPaths, p.accessManaged, p.organizationId AS accessTeamId";
const ACCESS_COLUMNS_BEFORE_0017 =
  "p.accessTeamDomain, p.accessAud, p.accessBypassPaths, NULL AS accessManaged, p.organizationId AS accessTeamId";
const NO_ACCESS_COLUMNS =
  "NULL AS accessTeamDomain, NULL AS accessAud, NULL AS accessBypassPaths, NULL AS accessManaged, NULL AS accessTeamId";

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isMissingColumn(e: unknown): boolean {
  return /no such column/i.test(errorText(e));
}

async function withAccessColumns<T>(run: (columns: string) => Promise<T>): Promise<T> {
  try {
    return await run(ACCESS_COLUMNS);
  } catch (e: unknown) {
    if (!(isMissingColumn(e) && /access/i.test(errorText(e)))) throw e;
    if (/accessManaged/i.test(errorText(e))) {
      try {
        return await run(ACCESS_COLUMNS_BEFORE_0017);
      } catch (e2: unknown) {
        if (!(isMissingColumn(e2) && /access/i.test(errorText(e2)))) throw e2;
      }
    }
    return run(NO_ACCESS_COLUMNS);
  }
}

const PRODUCTION_FROM = `FROM project p
           JOIN organization t ON p.organizationId = t.id
           WHERE p.slug = ? AND t.slug = ?`;

/**
 * The production project row, with its primary custom domain when that domain
 * is active. One statement, so the canonical-host decision adds no round trip.
 *
 * The Worker deploys on merge and migrations are applied by hand: before
 * migration 0014 the two columns don't exist, and routing must not depend on
 * them. A missing column falls back to the plain lookup (no redirect, no
 * noindex); any other failure propagates as a routing failure.
 */
async function queryProduction(
  db: D1Database,
  project: string,
  team: string,
): Promise<ProductionRow | null> {
  try {
    return await withAccessColumns((access) =>
      db
        .prepare(
          `SELECT p.productionDeploymentId, p.redirectToPrimaryDomain,
                  (SELECT cd.hostname FROM custom_domain cd
                   WHERE cd.projectId = p.id AND cd.isPrimary = 1 AND cd.status = 'active'
                   LIMIT 1) AS primaryDomain, ${access}
             ${PRODUCTION_FROM}`,
        )
        .bind(project, team)
        .first<ProductionRow>(),
    );
  } catch (e: unknown) {
    if (!isMissingColumn(e)) throw e;
    // Before 0014 there is no 0016 either: the plain lookup, unprotected.
    return db
      .prepare(`SELECT p.productionDeploymentId ${PRODUCTION_FROM}`)
      .bind(project, team)
      .first<ProductionRow>();
  }
}

/**
 * Access settings for a preview hostname `{name}-{team}`.
 *
 * The parse names an owner (`site` for `site-a1b2c3d4` or `site-git-feature`),
 * but the script dispatched, `{name}-{team}`, is also the production script of
 * any project whose slug is `{name}` itself: slugs may end in eight hex
 * characters or contain `-git-`. Reading only the parsed owner would let such a
 * protected project be reached through its own default hostname. So both are
 * read, in one query, and either one's protection applies; the project that
 * owns `{name}` as production comes first, since that is the script's
 * long-lived owner. Where both exist and only the parsed owner is protected,
 * the request still needs its token: a collision fails closed.
 */
async function previewAccess(
  db: D1Database,
  team: string,
  owner: string,
  name: string,
): Promise<AccessConfig | null> {
  const rows = await withAccessColumns((access) =>
    db
      .prepare(
        `SELECT p.slug AS slug, ${access} FROM project p
         JOIN organization t ON p.organizationId = t.id
         WHERE t.slug = ? AND p.slug IN (?, ?)`,
      )
      .bind(team, owner, name)
      .all<{ slug: string } & AccessColumns>(),
  );
  const configOf = (slug: string) => {
    const row = rows.results.find((r) => r.slug === slug);
    return row ? parseAccessConfig(row) : null;
  };
  return configOf(name) ?? configOf(owner);
}

/** The production route of project `project` in `team`, or null when it has none. */
async function productionRoute(
  db: D1Database,
  project: string,
  team: string,
): Promise<ResolvedRoute | null> {
  const row = await queryProduction(db, project, team);
  return row ? routeFromProductionRow(row, project, team) : null;
}

function routeFromProductionRow(
  row: ProductionRow,
  project: string,
  team: string,
): ResolvedRoute | null {
  if (!row.productionDeploymentId) return null;
  // A project with an active primary domain has two addresses for the same
  // content. Its default hostname either redirects there, or — when the
  // project turned the redirect off — serves but stays out of search
  // indexes. A project with no custom domain is untouched: the default
  // hostname is its only address.
  const primary = row.primaryDomain || null;
  const redirects = Boolean(primary && row.redirectToPrimaryDomain);
  return {
    scriptName: productionScriptName(project, team, row.productionDeploymentId),
    redirectHost: redirects ? primary : null,
    noindex: Boolean(primary) && !redirects,
    access: parseAccessConfig(row),
  };
}

/**
 * A preview-shaped hostname `{name}-{team}` that is a project's own default
 * hostname: slugs may end in eight hex characters (`site-a1b2c3d4`) or contain
 * `-git-`. Where a project has that exact slug, the hostname is its default
 * hostname and follows its own pointer like any other project's: its
 * production route, or null (404) while it has no production deployment, never
 * the preview reading, which would dispatch to its mutable `{slug}-{team}`
 * script. Access stays fail-closed for the collision: when the project itself
 * is unprotected, the protection of the project the parse named still applies
 * (see previewAccess).
 *
 * Returns undefined when no project has that slug: the hostname is a preview.
 */
async function ownProductionRoute(
  db: D1Database,
  team: string,
  owner: string,
  name: string,
): Promise<ResolvedRoute | null | undefined> {
  const row = await queryProduction(db, name, team);
  if (!row) return undefined;
  const route = routeFromProductionRow(row, name, team);
  if (!route) return null;
  return { ...route, access: route.access ?? (await previewAccess(db, team, owner, name)) };
}

async function resolveRoute(parsed: ParsedHostname, db: D1Database): Promise<ResolvedRoute | null> {
  switch (parsed.type) {
    case "production":
      return productionRoute(db, parsed.project!, parsed.team!);

    case "branch": {
      const own = await ownProductionRoute(
        db,
        parsed.team!,
        parsed.project!,
        `${parsed.project}-git-${parsed.branch}`,
      );
      if (own !== undefined) return own;
      const row = await db
        .prepare(
          `SELECT d.id FROM deployment d
           JOIN project p ON d.projectId = p.id
           JOIN organization t ON p.organizationId = t.id
           WHERE p.slug = ? AND t.slug = ? AND d.branch = ?
             AND d.status = 'active'
           ORDER BY d.createdAt DESC LIMIT 1`,
        )
        .bind(parsed.project, parsed.team, parsed.branch)
        .first<{ id: string }>();
      if (!row) return null;
      const name = `${parsed.project}-git-${parsed.branch}`;
      // Previews exist to be looked at, never to be found by a crawler.
      return {
        scriptName: `${name}-${parsed.team}`,
        redirectHost: null,
        noindex: true,
        access: await previewAccess(db, parsed.team!, parsed.project!, name),
      };
    }

    case "deployment": {
      const name = `${parsed.project}-${parsed.deployId}`;
      const own = await ownProductionRoute(db, parsed.team!, parsed.project!, name);
      if (own !== undefined) return own;
      return {
        scriptName: `${name}-${parsed.team}`,
        redirectHost: null,
        noindex: true,
        access: await previewAccess(db, parsed.team!, parsed.project!, name),
      };
    }

    case "custom": {
      const row = await withAccessColumns((access) =>
        db
          .prepare(
            `SELECT p.slug, t.slug as team_slug, p.productionDeploymentId, ${access}
             FROM custom_domain cd
             JOIN project p ON cd.projectId = p.id
             JOIN organization t ON p.organizationId = t.id
             WHERE cd.hostname = ? AND cd.status = 'active'`,
          )
          .bind(parsed.customHostname)
          .first<
            {
              slug: string;
              team_slug: string;
              productionDeploymentId: string | null;
            } & AccessColumns
          >(),
      );
      if (!row?.productionDeploymentId) return null;
      return {
        scriptName: productionScriptName(row.slug, row.team_slug, row.productionDeploymentId),
        redirectHost: null,
        noindex: false,
        access: parseAccessConfig(row),
      };
    }
  }
}

// --- Resolve team plan for custom domains ---

async function resolveTeamPlan(parsed: ParsedHostname, db: D1Database): Promise<string> {
  if (parsed.team) {
    const teams = await getTeams(db);
    const team = teams.find((t) => t.slug === parsed.team);
    return team?.plan ?? "free";
  }

  if (parsed.type === "custom") {
    const row = await db
      .prepare(
        `SELECT t.plan FROM custom_domain cd
         JOIN project p ON cd.projectId = p.id
         JOIN organization t ON p.organizationId = t.id
         WHERE cd.hostname = ? AND cd.status = 'active'`,
      )
      .bind(parsed.customHostname)
      .first<{ plan: string }>();
    return row?.plan ?? "free";
  }

  return "free";
}

// --- MIME type inference ---
// WfP Static Assets does not set Content-Type on responses; the table is
// shared with the sandbox dispatcher (@solcreek/deploy-core/content-type).

// --- Cross-tenant cookie isolation ---

/** True if a Set-Cookie value carries an explicit `Domain=` attribute. */
function cookieHasDomain(setCookie: string): boolean {
  return setCookie
    .split(";")
    .slice(1) // skip name=value
    .some((seg) => seg.trim().split("=", 1)[0].trim().toLowerCase() === "domain");
}

/**
 * Drop the `Domain=...` attribute from a Set-Cookie value, forcing the cookie
 * host-only. Without this, one shared-domain tenant (`a.bycreek.com`) could
 * set a parent-scoped cookie (`Domain=.bycreek.com`) that the browser then
 * sends to a sibling tenant (`b.bycreek.com`) — cross-tenant cookie injection
 * / session fixation. The cookie is preserved; only its scope is narrowed.
 * The Set-Cookie header is NEVER dropped (see the EmDash regression in
 * cache-passthrough.test.ts).
 *
 * Applied ONLY to shared `*.bycreek.com` subdomains. On a tenant's own custom
 * domain they own the whole registrable domain, so their `Domain=` attributes
 * are legitimate and pass through untouched.
 */
function stripCookieDomain(setCookie: string): string {
  return setCookie
    .split(";")
    .filter((seg, i) => i === 0 || seg.trim().split("=", 1)[0].trim().toLowerCase() !== "domain")
    .map((seg) => seg.trim())
    .join("; ");
}

// --- Routing-lookup failure ---

/**
 * Response for "we could not resolve where this request goes".
 *
 * Distinct from 404 (host resolved, no such deployment): this means the
 * routing tables themselves were unreachable, which is a platform-side,
 * retryable condition. Explicitly `no-store` so a transient blip never
 * gets cached against a tenant hostname.
 *
 * The body is deliberately generic — the underlying D1 error text is for
 * our traces, not for a visitor's browser.
 */
function routingUnavailable(): Response {
  return new Response("Service Unavailable", {
    status: 503,
    headers: {
      "Retry-After": "1",
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

// --- Canonical host ---

/**
 * How long a client may reuse the redirect to the primary domain. A 308 is
 * cacheable indefinitely by default, which would leave browsers redirecting
 * long after a project turned the redirect off or changed its primary domain.
 */
const CANONICAL_REDIRECT_MAX_AGE = 300;

/**
 * 308 to the same path and query on the project's primary custom domain. 308
 * (not 301) so a POST or PUT to the default hostname is replayed as-is rather
 * than turned into a GET.
 */
function redirectToCanonical(requestUrl: URL, host: string): Response {
  const target = new URL(requestUrl);
  target.protocol = "https:";
  target.host = host;
  // Assigning `host` without a port keeps the old one.
  target.port = "";
  return new Response(null, {
    status: 308,
    headers: {
      Location: target.toString(),
      "Cache-Control": `public, max-age=${CANONICAL_REDIRECT_MAX_AGE}`,
    },
  });
}

// --- Cloudflare Access ---

/** Team signing keys, cached per isolate. */
const accessKeys = createKeyLookup();

/** Team membership answers, cached per isolate for a few seconds. */
const membership = createMembershipLookup();

function memberQuery(db: D1Database) {
  return async (teamId: string, email: string): Promise<boolean> =>
    !!(await db
      .prepare(
        `SELECT 1 AS ok FROM member m JOIN user u ON u.id = m.userId
         WHERE m.organizationId = ? AND lower(trim(u.email)) = ? LIMIT 1`,
      )
      .bind(teamId, email)
      .first<{ ok: number }>());
}

/**
 * The response refusing this request, or null to let it through. Runs on
 * every hostname of a protected project.
 *
 * Only a custom domain takes a token. On one the Access application covers,
 * Cloudflare Access stands in front, so a session the customer revoked in
 * Cloudflare, or one their policy no longer allows, never gets this far. A
 * custom domain the customer left outside their application has only the
 * offline check, so a copied token works there until it expires; Creek
 * cannot tell the two apart for an application the customer made. A
 * Creek-managed one records the domains it covered at its last sync, and a
 * domain added since is refused until the sync lands (and the route cache
 * turns over). Creek's own hostnames (the default one, branch and
 * deployment previews) have no Access in front: a token
 * there could only be replayed, and checking it offline cannot see that it
 * was revoked. So they serve bypass paths and nothing else, whoever made
 * the Access application.
 *
 * For a Creek-managed project the token's email must also be on the
 * project's list. Someone on it by the team-member rule must still be a
 * member of the team now: leaving the team takes effect on the next request,
 * in every project of the team at once, not when each project's sync gives
 * Cloudflare the new list. No Access session needs ending for that.
 */
type AccessDecision = { ok: true; bypassed: boolean } | { ok: false; response: Response };

async function enforceAccess(
  request: Request,
  url: URL,
  access: AccessConfig,
  isCustomDomain: boolean,
  db: D1Database,
): Promise<AccessDecision> {
  if (isBypassed(url.pathname, access.bypassPaths)) return { ok: true, bypassed: true };
  if (!isCustomDomain) return { ok: false, response: accessDenied(false) };
  const covered = access.coveredHostnames;
  if (covered && !covered.includes(url.hostname.toLowerCase())) {
    return { ok: false, response: accessDenied(true) };
  }
  try {
    const result = await verifyAccessJwt(
      request.headers.get(ACCESS_JWT_HEADER),
      access,
      accessKeys,
    );
    if (result.ok) {
      if (!access.allowed) return { ok: true, bypassed: false }; // the customer's own application
      const by = allowedBy(access.allowed, result.email);
      if (by === "list") return { ok: true, bypassed: false };
      if (
        by === "member" &&
        access.teamId &&
        (await membership(access.teamId, result.email!, memberQuery(db)))
      ) {
        return { ok: true, bypassed: false };
      }
      // A valid token from someone the list no longer names (or never did),
      // or a member who has left the team: refused like no token at all.
    } else if (result.reason === "config") {
      console.error(`[dispatch] Access settings unusable for ${url.hostname}; refusing`);
    }
  } catch (e: unknown) {
    console.error(`[dispatch] Access check for ${url.hostname} unavailable: ${errorText(e)}`);
    return { ok: false, response: accessUnavailable() };
  }
  return { ok: false, response: accessDenied(isCustomDomain) };
}

// --- Main handler ---

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const hostname = url.hostname;

    if (isLocalConfigRequest(url.pathname)) return new Response("Not Found", { status: 404 });

    // NOTE: No dispatch-level edge cache.
    // WfP Static Assets has its own CDN cache layer.
    // Adding caches.default here would create a stale layer
    // that doesn't invalidate on redeploy.

    // Routing lookups: hostname → team/project → script name → plan limits.
    // Every one of them awaits D1, and D1 (creek-db) is single-region with
    // read replication disabled, so EVERY request from EVERY colo pays a
    // long-haul round trip here before anything else can happen.
    //
    // These used to run outside any try/catch. A single transient D1 failure
    // therefore escaped as an uncaught exception, which Cloudflare renders to
    // the visitor as a full-page Error 1101 — and because creek-tail drops
    // platform-script traces, the failing invocation left no entry in
    // `creek logs` at all. Reported 2026-07-30: a 1101 Ray ID that could not
    // be found anywhere in the logs, on a tenant seeing ~0.47% of invocations
    // fail with no deploy correlation.
    //
    // A routing lookup failure is retryable infrastructure trouble: answer
    // 503 + Retry-After, and log it so the trace carries the reason.
    // Cache lookup precedes parsing so a hit costs no D1 work at all —
    // not even the team-list read that `parseHostname` needs. During a D1
    // outage, already-seen hostnames keep serving.
    let route: ResolvedRoute | null;
    let plan: string;
    let isCustomDomain: boolean;

    const cached = getCachedRoute(hostname);
    if (cached) {
      route = cached;
      plan = cached.plan;
      isCustomDomain = cached.isCustomDomain;
    } else {
      try {
        const parsed = await parseHostname(hostname, env.CREEK_DOMAIN, env.DB);
        isCustomDomain = parsed.type === "custom";
        route = await resolveRoute(parsed, env.DB);
        // Only worth a third D1 round trip once we know we have somewhere to
        // dispatch to — an unknown host must stay a single-lookup 404.
        plan = route ? await resolveTeamPlan(parsed, env.DB) : "free";
      } catch (e: unknown) {
        console.error(
          `[dispatch] routing lookup failed for ${hostname}: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
        return routingUnavailable();
      }

      if (route) cacheRoute(hostname, route, plan, isCustomDomain);
    }

    if (!route) {
      return new Response("Not Found", { status: 404 });
    }
    const { scriptName, noindex } = route;

    // The default hostname of a project whose primary custom domain is active.
    // The hostname check is a loop guard: a primary domain can never be the
    // host that is redirecting to it.
    if (route.redirectHost && route.redirectHost !== hostname) {
      return redirectToCanonical(url, route.redirectHost);
    }

    // A protected project answers nothing without its Access token. This runs
    // after the canonical redirect, which reveals nothing and sends the visitor
    // to the domain Access guards.
    let accessBypassed = false;
    if (route.access) {
      const decision = await enforceAccess(request, url, route.access, isCustomDomain, env.DB);
      if (!decision.ok) return decision.response;
      accessBypassed = decision.bypassed;
    }

    // Resolve plan-based limits
    const limits = getLimitsForPlan(plan);

    try {
      // Forward Cloudflare geo data to user workers via headers
      const cf = (request as any).cf as Record<string, string> | undefined;
      const forwarded = new Request(request);
      if (!isCustomDomain || accessBypassed) {
        for (const header of ACCESS_STRIPPED_HEADERS) {
          forwarded.headers.delete(header);
        }
      }
      if (cf?.country) forwarded.headers.set("cf-ipcountry", cf.country);
      if (cf?.city) forwarded.headers.set("cf-ipcity", cf.city);
      if (cf?.colo) forwarded.headers.set("cf-ipcolo", cf.colo);

      const userWorker = env.DISPATCHER.get(scriptName, {}, { limits });
      let response = await userWorker.fetch(forwarded);

      // The only response mutations dispatch-worker is allowed to make (locked
      // by cache-passthrough.test.ts):
      //   1. infer Content-Type when WfP Static Assets omitted it
      //   2. narrow Set-Cookie Domain to host-only on shared *.bycreek.com
      //      subdomains, so one tenant cannot scope a cookie to the parent and
      //      have it land on a sibling tenant. Custom domains are exempt.
      //   3. mark previews, and a default hostname kept alongside a primary
      //      custom domain, `X-Robots-Tag: noindex` — unless the tenant set the
      //      header itself. A WebSocket upgrade is passed through untouched:
      //      rebuilding a 101 would drop the socket.
      const needsContentType = response.ok && !response.headers.get("Content-Type");

      const setCookies = response.headers.getSetCookie();
      const narrowCookies = !isCustomDomain && setCookies.some(cookieHasDomain);

      const needsNoindex =
        noindex && response.status !== 101 && !response.headers.has("X-Robots-Tag");

      if (needsContentType || narrowCookies || needsNoindex) {
        const headers = new Headers(response.headers);

        if (needsNoindex) headers.set("X-Robots-Tag", "noindex");

        if (needsContentType) {
          headers.set("Content-Type", inferContentType(url.pathname));
        }

        if (narrowCookies) {
          headers.delete("Set-Cookie");
          for (const cookie of setCookies) {
            headers.append(
              "Set-Cookie",
              cookieHasDomain(cookie) ? stripCookieDomain(cookie) : cookie,
            );
          }
        }

        response = new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      return response;
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);

      if (message.startsWith("Worker not found")) {
        return new Response(`Deployment '${scriptName}' not found`, {
          status: 404,
        });
      }

      const limitBody = limitExceededBody(message, plan, limits);
      if (limitBody) {
        return new Response(JSON.stringify(limitBody), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(`Error: ${message}`, { status: 500 });
    }
  },

  /** Every minute (wrangler.toml): fire the projects' cron schedules due now. */
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await runCronTick(env, controller.scheduledTime);
  },

  /** A batch of a project queue this worker consumes (queue.ts). */
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    await deliverQueueBatch(env, batch);
  },
};
