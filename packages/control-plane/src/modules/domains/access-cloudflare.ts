/**
 * The Cloudflare Access API calls Creek makes in a team's own account, with
 * the token from its "Connect Cloudflare" grant.
 *
 * Verified against the API 2026-11-28:
 *   - an application created with inline `policies` owns them ("reusable":
 *     false); an update that sends `policies` replaces them, and they go
 *     away with the application. So Creek never creates reusable policies;
 *   - an update keeps the application's AUD;
 *   - a path bypass is a second self_hosted application on `host/path`
 *     destinations; Access applies the more specific one;
 *   - creating the Zero Trust organization without auth_domain gets a
 *     generated <name>.cloudflareaccess.com, and no plan subscription is
 *     needed for Access logins.
 * Creating the organization or an identity provider needs the
 * access-acct.write scope; applications need access.write.
 *
 * Verified 2026-11-29: an update that leaves out `allowed_idps` and
 * `auto_redirect_to_identity` resets them to [] (every login method of the
 * account) and false, so Creek always sends both; an id that is not one of
 * the account's login methods is refused (400, code 12130).
 */

import { CLOUDFLARE_API_ORIGIN } from "../cloudflare-connection/oauth.js";

const TIMEOUT_MS = 15 * 1000;

export class CloudflareApiError extends Error {
  constructor(
    readonly status: number,
    readonly errors: { code?: number; message?: string }[],
    what: string,
  ) {
    const detail = errors
      .map((e) => e.message)
      .filter(Boolean)
      .join("; ");
    super(`Cloudflare ${what} failed (${status})${detail ? `: ${detail}` : ""}`);
    this.name = "CloudflareApiError";
  }
}

async function call<T>(
  token: string,
  method: string,
  path: string,
  what: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(new URL(`/client/v4${path}`, CLOUDFLARE_API_ORIGIN), {
    method,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as {
    success?: boolean;
    result?: T;
    errors?: { code?: number; message?: string }[];
  } | null;
  if (!res.ok || !json?.success) {
    throw new CloudflareApiError(res.status, json?.errors ?? [], what);
  }
  return json.result as T;
}

const accountPath = (accountId: string) => `/accounts/${encodeURIComponent(accountId)}`;

// --- Zero Trust organization and login methods ---

/** The account's Zero Trust team domain, or null when Zero Trust was never set up. */
export async function getTeamDomain(token: string, accountId: string): Promise<string | null> {
  try {
    const org = await call<{ auth_domain?: unknown } | null>(
      token,
      "GET",
      `${accountPath(accountId)}/access/organizations`,
      "reading the Zero Trust organization",
    );
    return typeof org?.auth_domain === "string" && org.auth_domain ? org.auth_domain : null;
  } catch (err) {
    if (err instanceof CloudflareApiError && (err.status === 404 || isAccessNotEnabled(err))) {
      return null;
    }
    throw err;
  }
}

/**
 * Cloudflare's answer on an account that never set up Zero Trust: 403 with
 * code 9999 and "access.api.error.not_enabled" (verified 2026-11-29 on a
 * fresh account), not a 404. It is not a missing permission: creating the
 * organization works from there.
 */
export function isAccessNotEnabled(err: CloudflareApiError): boolean {
  return (
    err.status === 403 &&
    err.errors.some((e) => /access\.api\.error\.not_enabled/.test(e.message ?? ""))
  );
}

/** Set up Zero Trust with a generated team domain; returns it. */
export async function createOrganization(
  token: string,
  accountId: string,
  name: string,
): Promise<string> {
  const org = await call<{ auth_domain?: unknown }>(
    token,
    "POST",
    `${accountPath(accountId)}/access/organizations`,
    "setting up Zero Trust",
    { name },
  );
  if (typeof org?.auth_domain !== "string" || !org.auth_domain) {
    throw new CloudflareApiError(
      200,
      [{ message: "no auth_domain returned" }],
      "setting up Zero Trust",
    );
  }
  return org.auth_domain;
}

/** A login method (identity provider) of the account's Zero Trust organization. */
export interface LoginMethod {
  id: string;
  name: string;
  /** Cloudflare's type: onetimepin, google, google-apps, azureAD, okta, github, saml, oidc… */
  type: string;
}

export async function listIdentityProviders(
  token: string,
  accountId: string,
): Promise<LoginMethod[]> {
  const idps = await call<unknown[]>(
    token,
    "GET",
    `${accountPath(accountId)}/access/identity_providers`,
    "listing login methods",
  );
  if (!Array.isArray(idps)) return [];
  return idps.flatMap((i) => {
    const { id, name, type } = (i ?? {}) as Record<string, unknown>;
    return typeof id === "string"
      ? [
          {
            id,
            name: typeof name === "string" ? name : id,
            type: typeof type === "string" ? type : "",
          },
        ]
      : [];
  });
}

/** One-time PIN: a code by email. Works for any address, with nothing to configure. */
export async function createOneTimePin(token: string, accountId: string): Promise<void> {
  await call(
    token,
    "POST",
    `${accountPath(accountId)}/access/identity_providers`,
    "adding the One-time PIN login method",
    { name: "One-time PIN", type: "onetimepin", config: {} },
  );
}

/**
 * Google: sign in with a Google account, through the customer's own Google
 * OAuth client (Cloudflare offers no shared one). Its redirect URI must be
 * https://<team domain>/cdn-cgi/access/callback. Cloudflare does not check
 * the client when it is added: a wrong one fails at the first sign-in.
 * Verified 2026-11-30: a `google` login method made this way, offered alone,
 * sends people straight to Google, and they get in.
 */
export async function createGoogleLogin(
  token: string,
  accountId: string,
  client: { clientId: string; clientSecret: string },
): Promise<LoginMethod> {
  const idp = await call<{ id?: unknown; name?: unknown }>(
    token,
    "POST",
    `${accountPath(accountId)}/access/identity_providers`,
    "adding Google sign-in",
    {
      name: "Google",
      type: "google",
      config: { client_id: client.clientId, client_secret: client.clientSecret },
    },
  );
  if (typeof idp?.id !== "string") {
    throw new CloudflareApiError(200, [{ message: "no id returned" }], "adding Google sign-in");
  }
  return { id: idp.id, name: typeof idp.name === "string" ? idp.name : "Google", type: "google" };
}

// --- Applications ---

export type AccessRule = { email: { email: string } } | { email_domain: { domain: string } };

export interface AppSpec {
  name: string;
  /** host or host/path; at least one. */
  destinations: string[];
  /** "deny" turns everyone away: an allow-list that has nobody left on it. */
  decision: "allow" | "bypass" | "deny";
  /** For "allow": who gets in. "bypass" and "deny" apply to everyone. */
  include: AccessRule[];
  /**
   * Login methods (identity provider ids) the sign-in page offers; empty or
   * absent for every one in the account. With exactly one, people go
   * straight to it instead of a choice.
   */
  loginMethods?: string[];
}

const POLICY_NAME: Record<AppSpec["decision"], string> = {
  allow: "Creek: allowed people",
  bypass: "Creek: public paths",
  deny: "Creek: nobody is allowed in",
};

function appBody(spec: AppSpec) {
  return {
    type: "self_hosted",
    name: spec.name,
    domain: spec.destinations[0],
    destinations: spec.destinations.map((uri) => ({ type: "public", uri })),
    session_duration: "24h",
    app_launcher_visible: false,
    // Always sent: an update without them resets both (see the header).
    allowed_idps: spec.loginMethods ?? [],
    auto_redirect_to_identity: spec.loginMethods?.length === 1,
    policies: [
      {
        name: POLICY_NAME[spec.decision],
        decision: spec.decision,
        include: spec.decision === "allow" ? spec.include : [{ everyone: {} }],
      },
    ],
  };
}

export interface AccessApp {
  id: string;
  aud: string;
}

function toApp(result: { id?: unknown; aud?: unknown }, what: string): AccessApp {
  if (typeof result?.id !== "string" || typeof result.aud !== "string") {
    throw new CloudflareApiError(200, [{ message: "no id or aud returned" }], what);
  }
  return { id: result.id, aud: result.aud };
}

export async function createApp(
  token: string,
  accountId: string,
  spec: AppSpec,
): Promise<AccessApp> {
  const what = "creating the Access application";
  return toApp(
    await call(token, "POST", `${accountPath(accountId)}/access/apps`, what, appBody(spec)),
    what,
  );
}

/** Replace an application's settings and policies. Null when it no longer exists. */
export async function updateApp(
  token: string,
  accountId: string,
  appId: string,
  spec: AppSpec,
): Promise<AccessApp | null> {
  const what = "updating the Access application";
  try {
    return toApp(
      await call(
        token,
        "PUT",
        `${accountPath(accountId)}/access/apps/${encodeURIComponent(appId)}`,
        what,
        appBody(spec),
      ),
      what,
    );
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) return null;
    throw err;
  }
}

/** Delete an application (and the policies it owns). One already gone counts as deleted. */
export async function deleteApp(token: string, accountId: string, appId: string): Promise<void> {
  try {
    await call(
      token,
      "DELETE",
      `${accountPath(accountId)}/access/apps/${encodeURIComponent(appId)}`,
      "deleting the Access application",
    );
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) return;
    throw err;
  }
}

// --- Seats ---
//
// Creek does not end Access sessions. Cloudflare's only calls are
// organizations/revoke_user (one person, every application of the account)
// and apps/:id/revoke_tokens (one application, everyone): both reach beyond
// one person on one project, and the dispatch worker already refuses a
// managed project's token whose email is off the list.

/** A Zero Trust user and the seats they hold (GET /access/users, verified 2026-11-29). */
export interface AccessUser {
  email: string;
  seatUid: string;
  accessSeat: boolean;
  gatewaySeat: boolean;
}

const USERS_PAGE = 100;
/**
 * Read at most this many pages. Users stay listed after their seat is freed,
 * so an old account can have far more users than seats; past this the list is
 * reported as unreadable rather than read without end.
 */
const USERS_MAX_PAGES = 50;

/**
 * Every Zero Trust user of the account: anyone who has ever signed in to one
 * of its Access applications, seat or not. Needs access-users.read.
 */
export async function listAccessUsers(token: string, accountId: string): Promise<AccessUser[]> {
  const users: AccessUser[] = [];
  for (let page = 1; page <= USERS_MAX_PAGES; page++) {
    const batch = await call<unknown[]>(
      token,
      "GET",
      `${accountPath(accountId)}/access/users?per_page=${USERS_PAGE}&page=${page}`,
      "listing Zero Trust users",
    );
    // Not a list: the answer is malformed, and what was read so far is not
    // known to be the whole list either.
    if (!Array.isArray(batch)) {
      throw new CloudflareApiError(
        200,
        [{ message: "the user list came back in an unexpected shape" }],
        "listing Zero Trust users",
      );
    }
    for (const u of batch as Record<string, unknown>[]) {
      if (typeof u?.email !== "string" || typeof u.seat_uid !== "string") continue;
      users.push({
        email: u.email.trim().toLowerCase(),
        seatUid: u.seat_uid,
        accessSeat: u.access_seat === true,
        gatewaySeat: u.gateway_seat === true,
      });
    }
    if (batch.length < USERS_PAGE) return users;
  }
  // Every page was full: there may be more. A partial list must not pass for
  // the whole one (it would undercount seats and miss some to free).
  throw new CloudflareApiError(
    200,
    [{ message: `more than ${USERS_PAGE * USERS_MAX_PAGES} users; read stopped` }],
    "listing Zero Trust users",
  );
}

/**
 * Give back the Access seats of these users (their Gateway seats are kept as
 * they are). It ends no session and blocks no one: someone still allowed in
 * takes a seat again on their next login. Needs access-seats.write.
 */
export async function freeAccessSeats(
  token: string,
  accountId: string,
  users: AccessUser[],
): Promise<void> {
  if (!users.length) return;
  await call(
    token,
    "PATCH",
    `${accountPath(accountId)}/access/seats`,
    "freeing Zero Trust seats",
    users.map((u) => ({ seat_uid: u.seatUid, access_seat: false, gateway_seat: u.gatewaySeat })),
  );
}
