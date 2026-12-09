/**
 * Cloudflare Access enforcement through the whole dispatch handler.
 *
 * A protected project is only reachable with a token its own Access issued,
 * which only arrives on the customer's domain. What this suite pins:
 *   - every address of a protected project refuses a request without a valid
 *     token: the default hostname, branch and deployment previews, and a
 *     custom domain not behind the Access application — and nothing is
 *     dispatched to the tenant's worker
 *   - Creek's own hostnames refuse even a valid token: no Access stands in
 *     front of them, so a token there is a replay that a revocation in
 *     Cloudflare cannot stop
 *   - a valid token on a custom domain is let through, and reaches the
 *     tenant's worker untouched
 *   - bypass paths are served without a token, on every hostname
 *   - the canonical redirect still happens first (it reveals nothing)
 *   - keys that can't be fetched → 503, never a pass
 *   - unprotected projects never fetch keys
 *   - before migration 0016, routing works and nothing is protected
 *   - the settings are cached with the route
 */

import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import type workerModule from "./index.js";
import { AUD, TEAM, type TestSigner, createSigner, validClaims } from "./access-test-helpers.js";

interface AccessCols {
  accessTeamDomain?: string | null;
  accessAud?: string | null;
  accessBypassPaths?: string | null;
  accessManaged?: string | null;
  accessTeamId?: string | null;
}

const PROTECTED: AccessCols = {
  accessTeamDomain: TEAM,
  accessAud: AUD,
  accessBypassPaths: '["/health"]',
};

interface MockOptions {
  /** Access columns of project "site" in team "acme". */
  access?: AccessCols;
  primaryDomain?: string | null;
  redirectToPrimaryDomain?: number;
  /** Simulates a database before migration 0016. */
  preAccessMigration?: boolean;
  /** Simulates a database with 0016 but before 0017 (no accessManaged). */
  preManagedMigration?: boolean;
  /** The project team's members now, by email; a team-member check reads them. */
  members?: string[];
  /** Make the membership query fail. */
  membersUnavailable?: boolean;
  /** More projects in team "acme", by slug, with their Access columns. */
  otherProjects?: Record<string, AccessCols>;
}

let d1Calls: string[];

function createMockD1(opts: MockOptions): D1Database {
  const access = opts.access ?? {};
  return {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const exec = {
        bind(...args: unknown[]) {
          bound = args;
          return exec;
        },
        async first<T>(): Promise<T | null> {
          if (sql.includes("FROM member m JOIN user u")) {
            d1Calls.push("member");
            if (opts.membersUnavailable) throw new Error("D1_ERROR: network");
            const [teamId, email] = bound as [string, string];
            return teamId === "org-acme" && (opts.members ?? []).includes(email)
              ? ({ ok: 1 } as T)
              : null;
          }
          const wantsAccess = sql.includes("p.accessTeamDomain");
          if (wantsAccess && opts.preAccessMigration) {
            throw new Error("D1_ERROR: no such column: p.accessTeamDomain: SQLITE_ERROR");
          }
          if (sql.includes("p.accessManaged") && opts.preManagedMigration) {
            throw new Error("D1_ERROR: no such column: p.accessManaged: SQLITE_ERROR");
          }
          const cols = wantsAccess
            ? sql.includes("p.accessManaged")
              ? access
              : { ...access, accessManaged: null }
            : {};
          if (sql.includes("p.productionDeploymentId") && !sql.includes("cd.hostname = ?")) {
            d1Calls.push("production");
            const [project, team] = bound as [string, string];
            if (project !== "site" || team !== "acme") return null;
            return {
              productionDeploymentId: "dep_1",
              redirectToPrimaryDomain: opts.redirectToPrimaryDomain ?? 0,
              primaryDomain: opts.primaryDomain ?? null,
              ...cols,
            } as T;
          }
          if (sql.includes("FROM deployment")) {
            d1Calls.push("branch");
            return { id: "dep_branch", ...cols } as T;
          }
          if (sql.includes("FROM custom_domain")) {
            const [hostname] = bound as [string];
            if (sql.includes("t.plan")) {
              d1Calls.push("customPlan");
              return { plan: "pro" } as T;
            }
            d1Calls.push("customScript");
            if (hostname !== "app.customer.com" && hostname !== "other.customer.com") return null;
            return {
              slug: "site",
              team_slug: "acme",
              productionDeploymentId: "dep_1",
              ...cols,
            } as T;
          }
          return null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          if (sql.includes("p.slug IN")) {
            const wantsAccess = sql.includes("p.accessTeamDomain");
            if (wantsAccess && opts.preAccessMigration) {
              throw new Error("D1_ERROR: no such column: p.accessTeamDomain: SQLITE_ERROR");
            }
            d1Calls.push("previewAccess");
            const [, ...slugs] = bound as string[];
            const projects: Record<string, AccessCols> = { site: access, ...opts.otherProjects };
            const results = slugs
              .filter((slug, i) => slugs.indexOf(slug) === i && slug in projects)
              .map((slug) => ({ slug, ...(wantsAccess ? projects[slug] : {}) }));
            return { results: results as unknown as T[] };
          }
          if (sql.includes("FROM organization")) {
            d1Calls.push("orgs");
            return { results: [{ slug: "acme", plan: "pro" }] as unknown as T[] };
          }
          return { results: [] };
        },
      };
      return exec;
    },
  } as unknown as D1Database;
}

let dispatched: { name: string; token: string | null }[];
let dispatchedHeaders: Headers[];
let certFetches: string[];
let certsStatus: number;
let signer: TestSigner;
let worker: typeof workerModule;

function makeEnv(opts: MockOptions) {
  return {
    DISPATCHER: {
      get(name: string) {
        return {
          fetch: async (req: Request) => {
            dispatched.push({ name, token: req.headers.get("cf-access-jwt-assertion") });
            dispatchedHeaders.push(new Headers(req.headers));
            return new Response("tenant content", { status: 200 });
          },
        };
      },
    },
    DB: createMockD1(opts),
    CREEK_DOMAIN: "bycreek.com",
  } as unknown as Parameters<typeof workerModule.fetch>[1];
}

function get(url: string, token?: string): Request {
  return new Request(url, token ? { headers: { "Cf-Access-Jwt-Assertion": token } } : {});
}

beforeAll(async () => {
  signer = await createSigner();
});

beforeEach(async () => {
  d1Calls = [];
  dispatched = [];
  dispatchedHeaders = [];
  certFetches = [];
  certsStatus = 200;
  vi.stubGlobal("fetch", async (url: string) => {
    certFetches.push(String(url));
    return new Response(JSON.stringify(signer.certs), { status: certsStatus });
  });
  // The key cache is created at import, with the global fetch: import after stubbing.
  vi.resetModules();
  worker = (await import("./index.js")).default;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("protected project", () => {
  test.each([
    ["the default hostname", "https://site-acme.bycreek.com/"],
    ["a branch preview", "https://site-git-feature-acme.bycreek.com/"],
    ["a deployment preview", "https://site-a1b2c3d4-acme.bycreek.com/"],
    ["its custom domain, without a token", "https://app.customer.com/"],
  ])("%s refuses a request with no token, and dispatches nothing", async (_name, url) => {
    const res = await worker.fetch(get(url), makeEnv({ access: PROTECTED }));
    expect(res.status).toBe(403);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(dispatched).toEqual([]);
  });

  test("a valid token on the custom domain is let through, and the tenant still sees it", async () => {
    const token = await signer.sign(validClaims());
    const res = await worker.fetch(
      get("https://app.customer.com/", token),
      makeEnv({ access: PROTECTED }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("tenant content");
    expect(dispatched).toEqual([{ name: "site-dep_1-acme", token }]);
  });

  test.each([
    ["the default hostname", "https://site-acme.bycreek.com/"],
    ["a branch preview", "https://site-git-feature-acme.bycreek.com/"],
    ["a deployment preview", "https://site-a1b2c3d4-acme.bycreek.com/"],
  ])("%s refuses even a valid token, without fetching keys", async (_name, url) => {
    // No Access in front: the token can only have been copied from the custom
    // domain, and a revocation in Cloudflare would not show in it.
    const token = await signer.sign(validClaims());
    const res = await worker.fetch(get(url, token), makeEnv({ access: PROTECTED }));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Open it on its own domain");
    expect(dispatched).toEqual([]);
    expect(certFetches).toEqual([]);
  });

  test.each([
    ["another team", { iss: "https://evil.cloudflareaccess.com" }],
    ["another application", { aud: ["b".repeat(64)] }],
    ["an expired session", { exp: Math.floor(Date.now() / 1000) - 3600 }],
  ])("a token from %s is refused", async (_name, patch) => {
    const token = await signer.sign({ ...validClaims(), ...patch });
    const res = await worker.fetch(
      get("https://app.customer.com/", token),
      makeEnv({ access: PROTECTED }),
    );
    expect(res.status).toBe(403);
    expect(dispatched).toEqual([]);
  });

  test("a forged token (another key) is refused", async () => {
    const forger = await createSigner();
    const token = await forger.sign(validClaims());
    const res = await worker.fetch(
      get("https://site-acme.bycreek.com/", token),
      makeEnv({ access: PROTECTED }),
    );
    expect(res.status).toBe(403);
  });

  test.each(["https://app.customer.com/health", "https://site-acme.bycreek.com/health/live"])(
    "a bypass path is served without a token: %s",
    async (url) => {
      const res = await worker.fetch(get(url), makeEnv({ access: PROTECTED }));
      expect(res.status).toBe(200);
      expect(certFetches).toEqual([]);
    },
  );

  test("a path that only resembles a bypass path is not", async () => {
    const res = await worker.fetch(
      get("https://app.customer.com/healthz"),
      makeEnv({ access: PROTECTED }),
    );
    expect(res.status).toBe(403);
  });

  test.each([
    "https://site-acme.bycreek.com/health/%2e%2e/admin",
    "https://site-acme.bycreek.com/health/%2E%2E/admin",
    "https://app.customer.com/health/%2e%2e/admin",
    "https://site-acme.bycreek.com/health/%2f../admin",
    "https://site-acme.bycreek.com/health/%252e%252e/admin",
  ])("a bypass path with encoded segments does not match prefix rules: %s", async (url) => {
    const res = await worker.fetch(get(url), makeEnv({ access: PROTECTED }));
    expect(res.status).toBe(403);
    expect(dispatched).toEqual([]);
  });

  test.each(["https://site-acme.bycreek.com/health/live", "https://app.customer.com/health/live"])(
    "incoming Access headers are removed on bypassed routes: %s",
    async (url) => {
      const req = new Request(url, {
        headers: {
          "Cf-Access-Jwt-Assertion": "incoming-jwt",
          "Cf-Access-Authenticated-User-Email": "caller@example.com",
          "Cf-Access-Client-Id": "incoming-id",
          "Cf-Access-Client-Secret": "incoming-cred",
          "X-Keep-Me": "yes",
        },
      });
      const res = await worker.fetch(req, makeEnv({ access: PROTECTED }));
      expect(res.status).toBe(200);
      expect(dispatchedHeaders).toHaveLength(1);
      const forwarded = dispatchedHeaders[0];
      expect(forwarded.get("cf-access-jwt-assertion")).toBeNull();
      expect(forwarded.get("cf-access-authenticated-user-email")).toBeNull();
      expect(forwarded.get("cf-access-client-id")).toBeNull();
      expect(forwarded.get("cf-access-client-secret")).toBeNull();
      expect(forwarded.get("x-keep-me")).toBe("yes");
    },
  );

  test("incoming Access headers are removed on default hostnames even when unprotected", async () => {
    const req = new Request("https://site-acme.bycreek.com/", {
      headers: {
        "Cf-Access-Jwt-Assertion": "incoming-jwt",
        "Cf-Access-Authenticated-User-Email": "caller@example.com",
        "Cf-Access-Client-Id": "incoming-id",
        "Cf-Access-Client-Secret": "incoming-cred",
      },
    });
    const res = await worker.fetch(req, makeEnv({}));
    expect(res.status).toBe(200);
    expect(dispatchedHeaders).toHaveLength(1);
    const forwarded = dispatchedHeaders[0];
    expect(forwarded.get("cf-access-jwt-assertion")).toBeNull();
    expect(forwarded.get("cf-access-authenticated-user-email")).toBeNull();
    expect(forwarded.get("cf-access-client-id")).toBeNull();
    expect(forwarded.get("cf-access-client-secret")).toBeNull();
  });

  test("verified custom-domain requests keep incoming Access headers", async () => {
    const token = await signer.sign(validClaims());
    const req = new Request("https://app.customer.com/", {
      headers: {
        "Cf-Access-Jwt-Assertion": token,
        "Cf-Access-Authenticated-User-Email": "visitor@example.com",
      },
    });
    const res = await worker.fetch(req, makeEnv({ access: PROTECTED }));
    expect(res.status).toBe(200);
    expect(dispatchedHeaders).toHaveLength(1);
    expect(dispatchedHeaders[0].get("cf-access-jwt-assertion")).toBe(token);
    expect(dispatchedHeaders[0].get("cf-access-authenticated-user-email")).toBe(
      "visitor@example.com",
    );
  });

  test("the default hostname still redirects to the primary domain first", async () => {
    const res = await worker.fetch(
      get("https://site-acme.bycreek.com/docs?x=1"),
      makeEnv({ access: PROTECTED, primaryDomain: "app.customer.com", redirectToPrimaryDomain: 1 }),
    );
    expect(res.status).toBe(308);
    expect(res.headers.get("Location")).toBe("https://app.customer.com/docs?x=1");
    expect(dispatched).toEqual([]);
  });

  test("keys that can't be fetched answer 503, never a pass", async () => {
    certsStatus = 502;
    const token = await signer.sign(validClaims());
    const res = await worker.fetch(
      get("https://app.customer.com/", token),
      makeEnv({ access: PROTECTED }),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(dispatched).toEqual([]);
  });

  test("half-written settings keep the project protected: everything is refused", async () => {
    const token = await signer.sign(validClaims());
    const res = await worker.fetch(
      get("https://app.customer.com/", token),
      makeEnv({ access: { accessTeamDomain: TEAM, accessAud: null } }),
    );
    expect(res.status).toBe(403);
    expect(certFetches).toEqual([]);
  });

  test.each([
    ["only a bypass list", { accessBypassPaths: '["/health"]' }],
    [
      "a bad team domain",
      { accessTeamDomain: "evil.example.com", accessAud: AUD, accessBypassPaths: '["/health"]' },
    ],
  ])("misconfigured (%s): even a bypass path is refused", async (_name, access) => {
    const res = await worker.fetch(
      get("https://site-acme.bycreek.com/health"),
      makeEnv({ access }),
    );
    expect(res.status).toBe(403);
    expect(dispatched).toEqual([]);
  });

  test("the settings are cached with the route: a second request costs no D1 work", async () => {
    const env = makeEnv({ access: PROTECTED });
    const token = await signer.sign(validClaims());
    await worker.fetch(get("https://app.customer.com/", token), env);
    const calls = d1Calls.length;
    expect((await worker.fetch(get("https://app.customer.com/"), env)).status).toBe(403);
    expect((await worker.fetch(get("https://app.customer.com/", token), env)).status).toBe(200);
    expect(d1Calls.length).toBe(calls);
    expect(certFetches).toHaveLength(1);
  });
});

describe("Creek-managed allow-list", () => {
  const MANAGED: AccessCols = {
    ...PROTECTED,
    accessManaged: JSON.stringify({
      accountId: "a".repeat(32),
      appId: "app",
      emails: ["guest@partner.io"],
      emailDomains: ["acme.com"],
      teamMembers: true,
      appliedMemberEmails: ["owner@team.dev"],
    }),
    accessTeamId: "org-acme",
  };
  const tokenFor = (email: string) => signer.sign({ ...validClaims(), email });

  test.each(["guest@partner.io", "owner@team.dev", "anyone@acme.com"])(
    "%s, on the list, is let through on the custom domain, and only there",
    async (email) => {
      const env = makeEnv({ access: MANAGED, members: ["owner@team.dev"] });
      const token = await tokenFor(email);
      expect((await worker.fetch(get("https://app.customer.com/", token), env)).status).toBe(200);
      expect(
        (await worker.fetch(get("https://site-a1b2c3d4-acme.bycreek.com/", token), env)).status,
      ).toBe(403);
    },
  );

  test("a member who has left the team is refused at once, before any sync", async () => {
    // The project's list still names them (no sync since they left), and
    // their token is valid: only the team as it is now says no.
    const res = await worker.fetch(
      get("https://app.customer.com/", await tokenFor("owner@team.dev")),
      makeEnv({ access: MANAGED, members: [] }),
    );
    expect(res.status).toBe(403);
    expect(dispatched).toEqual([]);
    expect(d1Calls).toContain("member");
  });

  test("someone listed by email is let in without asking about the team", async () => {
    const res = await worker.fetch(
      get("https://app.customer.com/", await tokenFor("guest@partner.io")),
      makeEnv({ access: MANAGED, members: [] }),
    );
    expect(res.status).toBe(200);
    expect(d1Calls).not.toContain("member");
  });

  test("a membership check that cannot be made answers 503, never a pass", async () => {
    const res = await worker.fetch(
      get("https://app.customer.com/", await tokenFor("owner@team.dev")),
      makeEnv({ access: MANAGED, membersUnavailable: true }),
    );
    expect(res.status).toBe(503);
    expect(dispatched).toEqual([]);
  });

  test("a valid token from someone taken off the list is refused", async () => {
    // Still signed, unexpired and for this application: sent after removal,
    // before Cloudflare has the new list.
    const res = await worker.fetch(
      get("https://app.customer.com/", await tokenFor("left@team.dev")),
      makeEnv({ access: MANAGED }),
    );
    expect(res.status).toBe(403);
    expect(dispatched).toEqual([]);
  });

  describe("custom domains the application covers", () => {
    const COVERING = (hostnames: string[] | null) => ({
      ...MANAGED,
      accessManaged: JSON.stringify({
        ...JSON.parse(MANAGED.accessManaged!),
        appliedHostnames: hostnames,
      }),
    });

    test("a domain added since the last sync refuses even a valid token, without fetching keys", async () => {
      // other.customer.com is the project's, but the application does not list
      // it yet: no Access in front, so the token may be one Cloudflare revoked.
      const res = await worker.fetch(
        get("https://other.customer.com/", await tokenFor("guest@partner.io")),
        makeEnv({ access: COVERING(["app.customer.com"]) }),
      );
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("not behind its Access application");
      expect(dispatched).toEqual([]);
      expect(certFetches).toEqual([]);
    });

    test("a covered domain lets the same token through", async () => {
      const res = await worker.fetch(
        get("https://app.customer.com/", await tokenFor("guest@partner.io")),
        makeEnv({ access: COVERING(["app.customer.com"]) }),
      );
      expect(res.status).toBe(200);
    });

    test("bypass paths stay public on an uncovered domain", async () => {
      const res = await worker.fetch(
        get("https://other.customer.com/health"),
        makeEnv({ access: COVERING(["app.customer.com"]) }),
      );
      expect(res.status).toBe(200);
    });

    test("an unusable member list does not lose the domain check", async () => {
      // Members never recorded: the allow-list is not used, but the recorded
      // domains still are.
      const { appliedMemberEmails: _, ...managed } = JSON.parse(MANAGED.accessManaged!);
      const res = await worker.fetch(
        get("https://other.customer.com/", await tokenFor("guest@partner.io")),
        makeEnv({
          access: {
            ...MANAGED,
            accessManaged: JSON.stringify({ ...managed, appliedHostnames: ["app.customer.com"] }),
          },
        }),
      );
      expect(res.status).toBe(403);
      expect(dispatched).toEqual([]);
    });

    test("a row that never recorded its domains is not checked by domain", async () => {
      const res = await worker.fetch(
        get("https://other.customer.com/", await tokenFor("guest@partner.io")),
        makeEnv({ access: COVERING(null) }),
      );
      expect(res.status).toBe(200);
    });
  });

  test("a token with no email (a service token) is refused", async () => {
    const { email: _, ...claims } = validClaims();
    const res = await worker.fetch(
      get("https://app.customer.com/", await signer.sign(claims)),
      makeEnv({ access: MANAGED }),
    );
    expect(res.status).toBe(403);
  });

  test("a customer-made application is checked by Access alone", async () => {
    const res = await worker.fetch(
      get("https://app.customer.com/", await tokenFor("anyone@else.io")),
      makeEnv({ access: PROTECTED }),
    );
    expect(res.status).toBe(200);
  });

  test("before migration 0017 the token is still enforced, without the list", async () => {
    const env = makeEnv({ access: MANAGED, preManagedMigration: true });
    expect((await worker.fetch(get("https://app.customer.com/"), env)).status).toBe(403);
    const res = await worker.fetch(
      get("https://app.customer.com/", await tokenFor("anyone@else.io")),
      env,
    );
    expect(res.status).toBe(200);
  });
});

describe("a slug that reads like a preview", () => {
  // `site-a1b2c3d4-acme` parses as deployment a1b2c3d4 of `site`, and
  // `site-git-feature-acme` as branch `feature` of `site`; both script names are
  // also the production scripts of projects slugged `site-a1b2c3d4` and
  // `site-git-feature`.
  test.each([
    ["site-a1b2c3d4", "https://site-a1b2c3d4-acme.bycreek.com/"],
    ["site-git-feature", "https://site-git-feature-acme.bycreek.com/"],
  ])(
    "protected project %s is not reachable through its own default hostname",
    async (slug, url) => {
      const res = await worker.fetch(
        get(url),
        makeEnv({ access: {}, otherProjects: { [slug]: PROTECTED } }),
      );
      expect(res.status).toBe(403);
      expect(dispatched).toEqual([]);
    },
  );

  test("its own token does not open it there either", async () => {
    const token = await signer.sign(validClaims());
    const res = await worker.fetch(
      get("https://site-a1b2c3d4-acme.bycreek.com/", token),
      makeEnv({ access: {}, otherProjects: { "site-a1b2c3d4": PROTECTED } }),
    );
    expect(res.status).toBe(403);
    expect(dispatched).toEqual([]);
  });

  test("a collision fails closed: the parsed owner's protection still applies", async () => {
    const res = await worker.fetch(
      get("https://site-a1b2c3d4-acme.bycreek.com/"),
      makeEnv({ access: PROTECTED, otherProjects: { "site-a1b2c3d4": {} } }),
    );
    expect(res.status).toBe(403);
  });

  test("both unprotected: served", async () => {
    const res = await worker.fetch(
      get("https://site-a1b2c3d4-acme.bycreek.com/"),
      makeEnv({ access: {}, otherProjects: { "site-a1b2c3d4": {} } }),
    );
    expect(res.status).toBe(200);
  });
});

describe("unprotected project", () => {
  test.each([
    "https://site-acme.bycreek.com/",
    "https://site-git-feature-acme.bycreek.com/",
    "https://site-a1b2c3d4-acme.bycreek.com/",
    "https://app.customer.com/",
  ])("%s serves without a token and fetches no keys", async (url) => {
    const res = await worker.fetch(get(url), makeEnv({}));
    expect(res.status).toBe(200);
    expect(certFetches).toEqual([]);
  });

  test("before migration 0016 every lookup falls back and serves", async () => {
    for (const url of [
      "https://site-acme.bycreek.com/",
      "https://site-git-feature-acme.bycreek.com/",
      "https://site-a1b2c3d4-acme.bycreek.com/",
      "https://app.customer.com/",
    ]) {
      const res = await worker.fetch(
        get(url),
        makeEnv({ access: PROTECTED, preAccessMigration: true }),
      );
      expect(res.status).toBe(200);
    }
    expect(dispatched.map((d) => d.name)).toEqual([
      "site-dep_1-acme",
      "site-git-feature-acme",
      "site-a1b2c3d4-acme",
      "site-dep_1-acme",
    ]);
  });
});
