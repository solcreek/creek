import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { createLocalTestEnv, seedTestData, type LocalTestEnv } from "../../local/test-env.js";
import { createTestApp, TEST_USER, TEST_TEAM } from "../../test-helpers.js";
import { grantClient } from "../cloudflare-connection/grant-object.js";
import {
  lostAccess,
  parseManagedInput,
  readManaged,
  type ManagedAccess,
} from "./access-managed.js";
import {
  SWEEP_LIMIT,
  sameSet,
  sweepManagedAccess,
  syncManagedAccess,
  syncTeamManagedAccess,
} from "./access-sync.js";

/**
 * PUT /projects/:id/access/managed: Creek makes the Access applications in the
 * team's own Cloudflare account. Cloudflare is a fake that behaves as the real
 * API did when probed on 2026-11-28 (inline policies are replaced on update,
 * the AUD survives an update, a missing app is a 404).
 */

const PROJECT_ID = "proj-1";
const ACCOUNT = "a".repeat(32);
const OTHER_ACCOUNT = "b".repeat(32);
const CF_TOKEN = "cf-access-token";
const TEAM_DOMAIN = "acme-zt.cloudflareaccess.com";
const ALL_SCOPES = ["access.write", "access-acct.read", "access-acct.write"];

interface FakeApp {
  aud: string;
  body: any;
}

// Login methods as Cloudflare lists them (ids are UUIDs).
const OTP = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "One-time PIN",
  type: "onetimepin",
};
const GOOGLE = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Google Workspace",
  type: "google-apps",
};

let testEnv: LocalTestEnv;
let app: ReturnType<typeof createTestApp>;
const originalFetch = globalThis.fetch;

/** The fake Cloudflare account. */
let cf: {
  org: string | null;
  /** The account's login methods, as GET /access/identity_providers lists them. */
  idps: { id: string; name: string; type: string }[];
  apps: Map<string, FakeApp>;
  calls: string[];
  /** Zero Trust users by email, as GET /access/users lists them. */
  users: Map<string, { seat_uid: string; access_seat: boolean; gateway_seat: boolean }>;
  /** Bodies of PATCH /access/seats. */
  seatPatches: unknown[];
  /** Answer GET /access/users with a result that is not a list. */
  usersMalformed?: boolean;
  /** Runs on every call before it is answered: lets a test act mid-request. */
  onCall?: (method: string, path: string) => void;
  /** Refuse matching calls; with `skip`, only after letting that many through. */
  fail: {
    method: string;
    path: RegExp;
    status: number;
    message?: string;
    skip?: number;
  } | null;
};
let nextId = 0;

function cfJson(status: number, body: unknown) {
  return Response.json(body, { status });
}

function fakeCloudflare(method: string, path: string, body: any): Response {
  cf.calls.push(`${method} ${path}`);
  cf.onCall?.(method, path);
  if (cf.fail && cf.fail.method === method && cf.fail.path.test(path)) {
    if (cf.fail.skip) {
      cf.fail.skip--;
      return fakeAccount(method, path, body);
    }
    const { status, message } = cf.fail;
    return cfJson(status, {
      success: false,
      errors: [{ code: 1, message: message ?? "refused" }],
    });
  }
  return fakeAccount(method, path, body);
}

/** An account that never set up Zero Trust, as Cloudflare answered on 2026-11-29. */
function notEnabled(): Response {
  return cfJson(403, {
    success: false,
    errors: [
      {
        code: 9999,
        message:
          "access.api.error.not_enabled: Access is not enabled. Visit the Access dashboard at https://dash.cloudflare.com/ and click the 'Enable Access' button.",
      },
    ],
  });
}

function fakeAccount(method: string, path: string, body: any): Response {
  const base = `/client/v4/accounts/${ACCOUNT}/access`;
  if (!path.startsWith(base)) {
    return cfJson(403, {
      success: false,
      errors: [{ code: 10000, message: "Authentication error" }],
    });
  }
  const rest = path.slice(base.length);
  if (rest === "/organizations") {
    if (method === "GET") {
      return cf.org
        ? cfJson(200, {
            success: true,
            result: { auth_domain: cf.org, name: "x" },
          })
        : notEnabled();
    }
    cf.org = TEAM_DOMAIN;
    return cfJson(200, {
      success: true,
      result: { auth_domain: cf.org, name: body.name },
    });
  }
  // Shapes as probed 2026-11-29 on a real account.
  if (rest === "/users" && method === "GET") {
    if (cf.usersMalformed) return cfJson(200, { success: true, result: null });
    const result = [...cf.users].map(([email, u]) => ({ email, ...u }));
    return cfJson(200, { success: true, result });
  }
  if (rest === "/seats" && method === "PATCH") {
    cf.seatPatches.push(body);
    for (const s of body as { seat_uid: string; access_seat: boolean; gateway_seat: boolean }[]) {
      for (const u of cf.users.values()) {
        if (u.seat_uid === s.seat_uid) {
          u.access_seat = s.access_seat;
          u.gateway_seat = s.gateway_seat;
        }
      }
    }
    return cfJson(200, { success: true, result: body });
  }
  if (rest === "/identity_providers") {
    if (!cf.org) return notEnabled();
    if (method === "GET") {
      return cfJson(200, {
        success: true,
        result: cf.idps,
      });
    }
    const idp = { id: "33333333-3333-4333-8333-333333333333", ...body };
    cf.idps.push(idp);
    return cfJson(200, { success: true, result: idp });
  }
  if (rest === "/apps" && method === "POST") {
    const id = `app-${++nextId}`;
    const aud = nextId.toString(16).padStart(64, "0");
    cf.apps.set(id, { aud, body });
    return cfJson(200, { success: true, result: { id, aud } });
  }
  const m = rest.match(/^\/apps\/([^/]+)$/);
  if (m) {
    const existing = cf.apps.get(m[1]!);
    if (!existing)
      return cfJson(404, {
        success: false,
        errors: [{ code: 12130, message: "not found" }],
      });
    if (method === "PUT") {
      existing.body = body;
      return cfJson(200, {
        success: true,
        result: { id: m[1], aud: existing.aud },
      });
    }
    if (method === "DELETE") {
      cf.apps.delete(m[1]!);
      return cfJson(200, { success: true, result: { id: m[1] } });
    }
  }
  return cfJson(400, {
    success: false,
    errors: [{ code: 1, message: `unexpected ${method} ${rest}` }],
  });
}

/** DNS-over-HTTPS answers by domain; anything not listed has a mail server. */
let dns: Map<string, "none" | "null-mx" | "nxdomain" | "fail">;

function fakeDns(name: string): Response {
  const kind = dns.get(name);
  const question = [{ name, type: 15 }];
  if (kind === "fail") return new Response("upstream error", { status: 502 });
  if (kind === "nxdomain") return Response.json({ Status: 3, Question: question });
  if (kind === "none") return Response.json({ Status: 0, Question: question });
  const data = kind === "null-mx" ? "0 ." : `10 mx.${name}.`;
  return Response.json({ Status: 0, Question: question, Answer: [{ name, type: 15, data }] });
}

async function connect(scopes = ALL_SCOPES, accounts = [{ id: ACCOUNT, name: "Acme" }]) {
  await grantClient(testEnv.env, TEST_TEAM.id).connect({
    teamId: TEST_TEAM.id,
    userId: TEST_USER.id,
    tokens: {
      accessToken: CF_TOKEN,
      refreshToken: null,
      expiresAt: Date.now() + 3600_000,
      scopes,
    },
    accounts,
  });
}

function addDomain(hostname: string, isPrimary = false) {
  testEnv.db.db.exec(
    `INSERT INTO custom_domain (id, projectId, hostname, status, isPrimary, createdAt)
     VALUES ('d-${hostname}', '${PROJECT_ID}', '${hostname}', 'active', ${isPrimary ? 1 : 0}, ${Date.now()})`,
  );
}

function addMember(email: string) {
  const now = Date.now();
  const id = `u-${email}`;
  testEnv.db.db.exec(
    `INSERT INTO user (id, name, email, createdAt, updatedAt) VALUES ('${id}', 'x', '${email}', ${now}, ${now});
     INSERT INTO member (id, userId, organizationId, role, createdAt)
       VALUES ('m-${email}', '${id}', '${TEST_TEAM.id}', 'member', ${now})`,
  );
}

beforeEach(async () => {
  testEnv = createLocalTestEnv();
  seedTestData(testEnv);
  testEnv.env.ENCRYPTION_KEY = "test-encryption-key";
  app = createTestApp(TEST_USER, TEST_TEAM.id, TEST_TEAM.slug);
  const now = Date.now();
  testEnv.db.db.exec(
    `INSERT INTO project (id, slug, organizationId, productionBranch, createdAt, updatedAt) VALUES
       ('${PROJECT_ID}', 'my-app', '${TEST_TEAM.id}', 'main', ${now}, ${now})`,
  );
  addDomain("app.acme.com", true);
  cf = {
    org: TEAM_DOMAIN,
    idps: [OTP],
    apps: new Map(),
    calls: [],
    users: new Map(),
    seatPatches: [],
    fail: null,
  };
  dns = new Map();
  nextId = 0;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    if (url.hostname === "api.cloudflare.com") {
      const auth = new Headers(init?.headers).get("authorization");
      if (auth !== `Bearer ${CF_TOKEN}`) {
        return cfJson(401, {
          success: false,
          errors: [{ code: 10000, message: "bad token" }],
        });
      }
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      return fakeCloudflare(init?.method ?? "GET", url.pathname, body);
    }
    if (url.hostname === "cloudflare-dns.com") {
      return fakeDns(url.searchParams.get("name")!);
    }
    return originalFetch(input as any, init);
  }) as any;
});

afterEach(() => {
  testEnv.cleanup();
  globalThis.fetch = originalFetch;
  // Tests that silence console.error must not silence it for the next ones.
  vi.restoreAllMocks();
});

function req(method: string, path: string, body?: unknown) {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return app.request(path, init, testEnv.env);
}

const put = (body: unknown) => req("PUT", `/projects/${PROJECT_ID}/access/managed`, body);

const stored = () =>
  testEnv.db.db
    .prepare(
      "SELECT accessTeamDomain, accessAud, accessBypassPaths, accessManaged FROM project WHERE id = ?",
    )
    .get(PROJECT_ID) as Record<string, string | null>;

const auditActions = () =>
  testEnv.db.db
    .prepare("SELECT action FROM audit_log ORDER BY rowid")
    .all()
    .map((r: any) => r.action);

const mutations = () => cf.calls.filter((c) => !c.startsWith("GET"));

describe("PUT /projects/:id/access/managed", () => {
  test("creates the application on every custom domain and protects the project with it", async () => {
    await connect();
    addDomain("www.acme.com");
    const res = await put({
      emails: ["Bob@Example.com"],
      emailDomains: ["@acme.com"],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body).toMatchObject({
      protected: true,
      teamDomain: TEAM_DOMAIN,
      hostnames: ["app.acme.com", "www.acme.com"],
      managed: {
        accountId: ACCOUNT,
        emails: ["bob@example.com"],
        emailDomains: ["acme.com"],
        teamMembers: false,
      },
    });

    expect(cf.apps.size).toBe(1);
    const [[appId, created]] = [...cf.apps];
    expect(created.body).toMatchObject({
      type: "self_hosted",
      domain: "app.acme.com",
      destinations: [
        { type: "public", uri: "app.acme.com" },
        { type: "public", uri: "www.acme.com" },
      ],
      policies: [
        {
          decision: "allow",
          include: [
            { email: { email: "bob@example.com" } },
            { email_domain: { domain: "acme.com" } },
          ],
        },
      ],
    });

    const row = stored();
    expect(row.accessTeamDomain).toBe(TEAM_DOMAIN);
    expect(row.accessAud).toBe(created.aud);
    expect(row.accessBypassPaths).toBe("[]");
    expect(readManaged(row.accessManaged)).toMatchObject({
      appId,
      bypassAppId: null,
    });
    expect(auditActions()).toEqual(["domain.access_update"]);

    const get = (await (await req("GET", `/projects/${PROJECT_ID}/access`)).json()) as any;
    expect(get).toMatchObject({
      protected: true,
      aud: created.aud,
      managed: body.managed,
    });
    expect(JSON.stringify(get)).not.toContain(CF_TOKEN);
  });

  test("saving again updates the same application in place and keeps its AUD", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    const firstAud = stored().accessAud;
    cf.calls = [];

    const res = await put({ emailDomains: ["acme.com"] });
    expect(res.status).toBe(200);
    // a@example.com is off the list, but no session is ended (the dispatch
    // worker refuses it), and without the seat scopes no seat is touched.
    expect(mutations()).toEqual([`PUT /client/v4/accounts/${ACCOUNT}/access/apps/app-1`]);
    expect(cf.apps.get("app-1")!.body.policies[0].include).toEqual([
      { email_domain: { domain: "acme.com" } },
    ]);
    expect(stored().accessAud).toBe(firstAud);
  });

  test("bypass paths get a second application on every host and path; clearing them deletes it", async () => {
    await connect();
    addDomain("www.acme.com");
    await put({
      emails: ["a@example.com"],
      bypassPaths: ["/health", "/api/hooks/*"],
    });

    const { bypassAppId, appId } = readManaged(stored().accessManaged)!;
    expect(bypassAppId).not.toBeNull();
    expect(cf.apps.get(appId)!.body.policies[0].decision).toBe("allow");
    const bypass = cf.apps.get(bypassAppId!)!;
    expect(bypass.body.destinations.map((d: any) => d.uri)).toEqual([
      "app.acme.com/health",
      "app.acme.com/api/hooks/*",
      "www.acme.com/health",
      "www.acme.com/api/hooks/*",
    ]);
    expect(bypass.body.policies).toEqual([
      expect.objectContaining({
        decision: "bypass",
        include: [{ everyone: {} }],
      }),
    ]);
    expect(stored().accessBypassPaths).toBe('["/health","/api/hooks/*"]');

    // Left out, they are kept (like loginMethods): a change to the list alone
    // must not open or close paths.
    await put({ emails: ["b@example.com"] });
    expect(stored().accessBypassPaths).toBe('["/health","/api/hooks/*"]');
    expect(cf.apps.has(bypassAppId!)).toBe(true);

    await put({ emails: ["a@example.com"], bypassPaths: [] });
    expect(cf.apps.has(bypassAppId!)).toBe(false);
    expect(cf.apps.has(appId)).toBe(true);
    expect(readManaged(stored().accessManaged)!.bypassAppId).toBeNull();
    expect(stored().accessBypassPaths).toBe("[]");
  });

  test("an application deleted at Cloudflare is made again, with its new AUD saved", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    cf.apps.clear();
    const res = await put({ emails: ["a@example.com"] });
    expect(res.status).toBe(200);
    expect([...cf.apps.keys()]).toEqual(["app-2"]);
    expect(stored().accessAud).toBe(cf.apps.get("app-2")!.aud);
  });

  test("teamMembers adds the Creek team's members' emails", async () => {
    await connect();
    const res = await put({ teamMembers: true });
    expect(res.status).toBe(200);
    expect(cf.apps.get("app-1")!.body.policies[0].include).toEqual([
      { email: { email: TEST_USER.email } },
    ]);
  });

  test("sets up Zero Trust and One-time PIN when the account has neither", async () => {
    cf.org = null;
    cf.idps = [];
    await connect();
    const res = await put({ emails: ["a@example.com"] });
    expect(res.status).toBe(200);
    expect(mutations().slice(0, 2)).toEqual([
      `POST /client/v4/accounts/${ACCOUNT}/access/organizations`,
      `POST /client/v4/accounts/${ACCOUNT}/access/identity_providers`,
    ]);
    expect(stored().accessTeamDomain).toBe(TEAM_DOMAIN);
  });

  test("without access-acct.write, no Zero Trust: 409 with the setup link, nothing created", async () => {
    cf.org = null;
    await connect(["access.write", "access-acct.read"]);
    const res = await put({ emails: ["a@example.com"] });
    expect(res.status).toBe(409);
    const body = (await res.json()) as any;
    expect(body.error).toBe("zero_trust_setup_required");
    expect(body.setupUrl).toBe(`https://dash.cloudflare.com/${ACCOUNT}/one/onboarding`);
    expect(mutations()).toEqual([]);
    expect(stored().accessAud).toBeNull();
  });

  test("a 403 that is a missing permission, not missing Zero Trust, is not taken for setup", async () => {
    cf.fail = {
      method: "GET",
      path: /\/access\/organizations$/,
      status: 403,
      message: "Authentication error",
    };
    await connect();
    const res = await put({ emails: ["a@example.com"] });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe("cloudflare_forbidden");
    expect(mutations()).toEqual([]);
  });

  test("without access-acct.write, no login method: 409 login_method_required", async () => {
    cf.idps = [];
    await connect(["access.write", "access-acct.read"]);
    const res = await put({ emails: ["a@example.com"] });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe("login_method_required");
    expect(mutations()).toEqual([]);
  });

  test("another save landing mid-request wins; this request's applications are deleted", async () => {
    await connect();
    const theirs = JSON.stringify({ accountId: ACCOUNT, appId: "app-theirs", bypassAppId: null });
    cf.onCall = (method, path) => {
      if (method === "POST" && path.endsWith("/apps")) {
        testEnv.db.db
          .prepare("UPDATE project SET accessAud = ?, accessManaged = ? WHERE id = ?")
          .run("ef".repeat(32), theirs, PROJECT_ID);
      }
    };
    const res = await put({ emails: ["a@example.com"] });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe("conflict");
    expect(cf.apps.size).toBe(0);
    expect(stored().accessManaged).toBe(theirs);
    expect(auditActions()).toEqual([]);
  });

  test("a managed save landing during a customer-app PUT is not overwritten", async () => {
    await connect();
    const theirs = JSON.stringify({ accountId: ACCOUNT, appId: "app-theirs", bypassAppId: null });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/cdn-cgi/access/certs")) {
        // The keys check runs between the managed_by_creek check and the save.
        testEnv.db.db
          .prepare("UPDATE project SET accessManaged = ? WHERE id = ?")
          .run(theirs, PROJECT_ID);
        return Response.json({ keys: [{ kid: "k1" }] });
      }
      return originalFetch(input as any);
    }) as any;
    const res = await req("PUT", `/projects/${PROJECT_ID}/access`, {
      teamDomain: "other.cloudflareaccess.com",
      aud: "cd".repeat(32),
    });
    expect(res.status).toBe(409);
    expect(stored().accessManaged).toBe(theirs);
    expect(stored().accessAud).toBeNull();
  });

  test("a failure after creating applications deletes them and saves nothing", async () => {
    await connect();
    // The main application is made; the bypass one is refused.
    cf.fail = {
      method: "POST",
      path: /\/apps$/,
      status: 400,
      message: "too many destinations",
      skip: 1,
    };

    const res = await put({
      emails: ["a@example.com"],
      bypassPaths: ["/health"],
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error).toBe("cloudflare_rejected");
    expect(body.message).toContain("too many destinations");
    expect(cf.apps.size).toBe(0);
    expect(stored().accessAud).toBeNull();
    expect(auditActions()).toEqual([]);
  });

  test("a Cloudflare permission refusal is a 409 that says to reconnect", async () => {
    await connect();
    cf.fail = {
      method: "POST",
      path: /\/apps$/,
      status: 403,
      message: "Authentication error",
    };
    const res = await put({ emails: ["a@example.com"] });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe("cloudflare_forbidden");
  });

  test("a project without a custom domain: 400 no_custom_domain, Cloudflare untouched", async () => {
    await connect();
    testEnv.db.db.exec("DELETE FROM custom_domain");
    const res = await put({ emails: ["a@example.com"] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toBe("no_custom_domain");
    expect(cf.calls).toEqual([]);
  });

  test("Cloudflare not connected: 409 cloudflare_not_connected", async () => {
    const res = await put({ emails: ["a@example.com"] });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe("cloudflare_not_connected");
  });

  test("a grant on several accounts needs accountId, and only a granted one", async () => {
    await connect(ALL_SCOPES, [
      { id: ACCOUNT, name: "Acme" },
      { id: OTHER_ACCOUNT, name: "Other" },
    ]);
    const none = await put({ emails: ["a@example.com"] });
    expect(none.status).toBe(400);
    const noneBody = (await none.json()) as any;
    expect(noneBody.error).toBe("account_required");
    expect(noneBody.accounts).toHaveLength(2);

    const foreign = await put({
      emails: ["a@example.com"],
      accountId: "c".repeat(32),
    });
    expect(((await foreign.json()) as any).error).toBe("account_not_granted");

    const ok = await put({ emails: ["a@example.com"], accountId: ACCOUNT });
    expect(ok.status).toBe(200);
    // Once set, the account is remembered…
    expect((await put({ emails: ["b@example.com"] })).status).toBe(200);
    // …and cannot silently move.
    const moved = await put({
      emails: ["a@example.com"],
      accountId: OTHER_ACCOUNT,
    });
    expect(moved.status).toBe(409);
    expect(((await moved.json()) as any).error).toBe("account_change");
  });

  test("a member without domain:manage cannot provision", async () => {
    await connect();
    testEnv.db.db.exec("UPDATE member SET role = 'member'");
    expect((await put({ emails: ["a@example.com"] })).status).toBe(403);
    expect(cf.calls).toEqual([]);
  });

  test.each([
    [{}, "Say who may get in"],
    [{ emails: ["not-an-email"] }, "Invalid email"],
    [{ emailDomains: ["acme"] }, "Invalid email domain"],
    [{ emails: ["a@example.com"], bypassPaths: ["/"] }, "Invalid bypass path"],
    [{ emails: ["a@example.com"], accountId: "nope" }, "accountId"],
    [{ teamMembers: "yes" }, "teamMembers"],
  ])("refuses %j", async (body, message) => {
    await connect();
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).message).toContain(message);
    expect(cf.calls).toEqual([]);
  });
});

describe("ordering and the lease", () => {
  test("a failure at the bypass step leaves the allow-list as it was", async () => {
    await connect();
    await put({ emails: ["a@example.com"], bypassPaths: ["/health"] });
    const { appId, bypassAppId } = readManaged(stored().accessManaged)!;
    cf.fail = { method: "PUT", path: new RegExp(`/apps/${bypassAppId}$`), status: 400 };

    const res = await put({ emails: ["b@example.com"], bypassPaths: ["/status"] });
    expect(res.status).toBe(400);
    expect(cf.apps.get(appId)!.body.policies[0].include).toEqual([
      { email: { email: "a@example.com" } },
    ]);
  });

  test("a change while another holds the lease: 409 busy, Cloudflare untouched", async () => {
    await connect();
    testEnv.db.db
      .prepare("UPDATE project SET accessLockedUntil = ? WHERE id = ?")
      .run(Date.now() + 60_000, PROJECT_ID);
    for (const res of [
      await put({ emails: ["a@example.com"] }),
      await req("PUT", `/projects/${PROJECT_ID}/access`, {
        teamDomain: TEAM_DOMAIN,
        aud: "cd".repeat(32),
      }),
      await req("DELETE", `/projects/${PROJECT_ID}/access`),
    ]) {
      expect(res.status).toBe(409);
      expect(((await res.json()) as any).error).toBe("busy");
    }
    expect(cf.calls).toEqual([]);
  });

  test("an expired lease is taken over, and every change gives its lease back", async () => {
    await connect();
    const lease = () =>
      (
        testEnv.db.db
          .prepare("SELECT accessLockedUntil FROM project WHERE id = ?")
          .get(PROJECT_ID) as any
      ).accessLockedUntil;
    testEnv.db.db
      .prepare("UPDATE project SET accessLockedUntil = ? WHERE id = ?")
      .run(Date.now() - 1, PROJECT_ID);
    expect((await put({ emails: ["a@example.com"] })).status).toBe(200);
    expect(lease()).toBeNull();

    cf.fail = { method: "PUT", path: /\/apps\//, status: 400 };
    expect((await put({ emails: ["b@example.com"] })).status).toBe(400);
    expect(lease()).toBeNull();
  });
});

describe("DELETE /projects/:id (the project itself)", () => {
  test("deletes Creek's Access applications with the project", async () => {
    await connect();
    await put({ emails: ["a@example.com"], bypassPaths: ["/health"] });
    const res = await req("DELETE", `/projects/${PROJECT_ID}`);
    expect(res.status).toBe(200);
    expect(cf.apps.size).toBe(0);
  });

  test("waits for an Access change in flight: 409 busy while the lease is held", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    testEnv.db.db
      .prepare("UPDATE project SET accessLockedUntil = ? WHERE id = ?")
      .run(Date.now() + 60_000, PROJECT_ID);
    const res = await req("DELETE", `/projects/${PROJECT_ID}`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe("busy");
    expect(cf.apps.size).toBe(1);
    expect(stored().accessManaged).not.toBeNull();
  });

  test("keeps the project when the applications cannot be deleted", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    cf.fail = { method: "DELETE", path: /\/apps\//, status: 500 };
    const res = await req("DELETE", `/projects/${PROJECT_ID}`);
    expect(res.status).toBe(409);
    const body = (await res.json()) as any;
    expect(body).toMatchObject({ error: "access_cleanup_failed", accountId: ACCOUNT });
    expect(body.appIds).toHaveLength(1);
    expect(cf.apps.size).toBe(1);
    expect(stored().accessManaged).not.toBeNull();
  });
});

describe("DELETE /projects/:id/access on a managed project", () => {
  test("deletes Creek's applications, then the settings", async () => {
    await connect();
    await put({ emails: ["a@example.com"], bypassPaths: ["/health"] });
    expect(cf.apps.size).toBe(2);

    const res = await req("DELETE", `/projects/${PROJECT_ID}/access`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, protected: false });
    expect(cf.apps.size).toBe(0);
    expect(stored()).toEqual({
      accessTeamDomain: null,
      accessAud: null,
      accessBypassPaths: null,
      accessManaged: null,
    });
    expect(auditActions()).toEqual(["domain.access_update", "domain.access_remove"]);
  });

  test("when Cloudflare cannot be reached, protection still comes off and the leftovers are named", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    await grantClient(testEnv.env, TEST_TEAM.id).disconnect();

    const res = await req("DELETE", `/projects/${PROJECT_ID}/access`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.protected).toBe(false);
    expect(body.cloudflareCleanup).toMatchObject({
      ok: false,
      accountId: ACCOUNT,
      appIds: ["app-1"],
    });
    expect(stored().accessAud).toBeNull();
    expect(cf.apps.size).toBe(1);
  });
});

describe("PUT /projects/:id/access on a managed project", () => {
  test("is refused, so Creek's applications are never orphaned", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    const before = stored();
    const res = await req("PUT", `/projects/${PROJECT_ID}/access`, {
      teamDomain: "other.cloudflareaccess.com",
      aud: "cd".repeat(32),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe("managed_by_creek");
    expect(stored()).toEqual(before);
  });
});

describe("GET /projects/:id/access on a managed project", () => {
  const get = async () =>
    (await (await req("GET", `/projects/${PROJECT_ID}/access`)).json()) as any;

  test("lists the custom domains and who the team-member rule covers, in sync", async () => {
    await connect();
    await put({ teamMembers: true, emails: ["guest@partner.io"] });

    const body = await get();
    expect(body.hostnames).toEqual(["app.acme.com"]);
    expect(body.managed).toEqual({
      accountId: ACCOUNT,
      emails: ["guest@partner.io"],
      emailDomains: [],
      teamMembers: true,
      loginMethods: [],
      memberEmails: [TEST_USER.email],
      appliedMemberEmails: [TEST_USER.email],
      outOfSync: { hostnames: false, members: false },
    });
    expect(body.noMailDomains).toEqual([]);
    expect(body.noMxDomains).toEqual([]);
  });

  test("a custom domain or member added since the last sync shows as out of sync", async () => {
    await connect();
    await put({ teamMembers: true });
    addDomain("www.acme.com");
    addMember("new@acme.com");

    const body = await get();
    expect(body.hostnames).toEqual(["app.acme.com", "www.acme.com"]);
    expect(body.managed.memberEmails).toEqual(["new@acme.com", TEST_USER.email]);
    // Cloudflare still has the members of the last sync.
    expect(body.managed.appliedMemberEmails).toEqual([TEST_USER.email]);
    expect(body.managed.outOfSync).toEqual({ hostnames: true, members: true });

    // Saving again syncs both.
    await put({ teamMembers: true });
    expect((await get()).managed.outOfSync).toEqual({ hostnames: false, members: false });
  });

  test("without the team-member rule, new members are not a change", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    addMember("new@acme.com");

    const body = await get();
    expect(body.managed.memberEmails).toEqual([]);
    expect(body.managed.appliedMemberEmails).toBeNull();
    expect(body.managed.outOfSync.members).toBe(false);
  });

  test("a setup saved before Creek recorded the sync is not reported out of sync", async () => {
    await connect();
    await put({ teamMembers: true });
    const m = JSON.parse(stored().accessManaged!);
    delete m.appliedHostnames;
    delete m.appliedMemberEmails;
    testEnv.db.db
      .prepare("UPDATE project SET accessManaged = ? WHERE id = ?")
      .run(JSON.stringify(m), PROJECT_ID);
    addDomain("www.acme.com");

    expect((await get()).managed.outOfSync).toEqual({ hostnames: false, members: false });
  });

  test("names the listed email domains that cannot receive the one-time PIN", async () => {
    dns.set("nomx.dev", "none");
    dns.set("nullmx.dev", "null-mx");
    dns.set("gone.dev", "nxdomain");
    dns.set("flaky.dev", "fail");
    await connect();
    await put({
      emails: ["a@nomx.dev", "b@nullmx.dev", "c@flaky.dev", "d@example.com"],
      emailDomains: ["gone.dev"],
    });

    // No MX is only likely trouble (SMTP may fall back to A/AAAA), so it is
    // reported apart from the certain cases. A failed lookup is not evidence.
    const body = await get();
    expect(body.noMailDomains).toEqual(["gone.dev", "nullmx.dev"]);
    expect(body.noMxDomains).toEqual(["nomx.dev"]);
  });

  test("reports the account's Zero Trust seats in use, when the grant may read them", async () => {
    const seat = (uid: string, access: boolean, gateway = false) => ({
      seat_uid: uid,
      access_seat: access,
      gateway_seat: gateway,
    });
    cf.users.set("a@x.io", seat("s-a", true));
    cf.users.set("b@x.io", seat("s-b", true, true)); // both: still one seat
    cf.users.set("wrap@x.io", seat("s-w", false, true)); // client only: a seat too
    cf.users.set("gone@x.io", seat("s-c", false)); // seat given back: not counted
    await connect([...ALL_SCOPES, "access-users.read"]);
    await put({ emails: ["a@x.io"] });

    expect((await get()).seats).toEqual({ used: 3, freePlanLimit: 50 });
  });

  test("a user list too long to read whole reports seats as unknown, not a partial count", async () => {
    // The fake answers every page with the same 100 users: the list never ends.
    for (let i = 0; i < 100; i++) {
      cf.users.set(`u${i}@x.io`, { seat_uid: `s${i}`, access_seat: true, gateway_seat: false });
    }
    await connect([...ALL_SCOPES, "access-users.read"]);
    await put({ emails: ["a@x.io"] });
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect((await get()).seats).toBeNull();
  });

  test("a user list in an unexpected shape reports seats as unknown, and says why", async () => {
    cf.users.set("a@x.io", { seat_uid: "s-a", access_seat: true, gateway_seat: false });
    cf.usersMalformed = true;
    await connect([...ALL_SCOPES, "access-users.read"]);
    await put({ emails: ["a@x.io"] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    expect((await get()).seats).toBeNull();
    expect(String(errors.mock.calls.at(-1)?.[1])).toMatch(/unexpected shape/);
  });

  test("seats are null without access-users.read, and nothing is asked", async () => {
    await connect();
    await put({ emails: ["a@x.io"] });
    cf.calls = [];
    expect((await get()).seats).toBeNull();
    expect(cf.calls.filter((c) => c.endsWith("/users"))).toEqual([]);
  });

  test("unprotected and customer-made setups carry the custom domains only", async () => {
    expect(await get()).toEqual({ protected: false, hostnames: ["app.acme.com"] });
  });
});

describe("keeping Cloudflare in sync", () => {
  const mainApp = () => cf.apps.get(readManaged(stored().accessManaged)!.appId)!.body;
  const allowed = () =>
    mainApp()
      .policies[0].include.map((r: any) => r.email?.email ?? `@${r.email_domain.domain}`)
      .sort();
  const syncAudits = () =>
    testEnv.db.db
      .prepare("SELECT userId, metadata FROM audit_log WHERE action = 'domain.access_sync'")
      .all() as { userId: string; metadata: string }[];

  beforeEach(() => {
    // The edge (Cloudflare for SaaS) is not under test here.
    testEnv.env.CLOUDFLARE_ZONE_ID = undefined as any;
  });

  test("adding a custom domain adds it to the Access application", async () => {
    await connect();
    await put({ emails: ["a@example.com"], bypassPaths: ["/health"] });
    cf.calls = [];

    const res = await req("POST", `/projects/${PROJECT_ID}/domains`, { hostname: "www.acme.com" });
    expect(res.status).toBe(201);

    expect(mainApp().destinations).toEqual(
      expect.arrayContaining([
        { type: "public", uri: "app.acme.com" },
        { type: "public", uri: "www.acme.com" },
      ]),
    );
    const bypass = cf.apps.get(readManaged(stored().accessManaged)!.bypassAppId!)!.body;
    expect(bypass.destinations).toContainEqual({ type: "public", uri: "www.acme.com/health" });
    expect(readManaged(stored().accessManaged)!.appliedHostnames).toEqual([
      "app.acme.com",
      "www.acme.com",
    ]);
    const [audit] = syncAudits();
    expect(audit!.userId).toBe("system");
    expect(JSON.parse(audit!.metadata).previousHostnames).toEqual(["app.acme.com"]);
  });

  test("removing a custom domain drops it from the Access application", async () => {
    addDomain("www.acme.com");
    await connect();
    await put({ emails: ["a@example.com"] });

    const res = await req("DELETE", `/projects/${PROJECT_ID}/domains/d-www.acme.com`);
    expect(res.status).toBe(200);
    expect(mainApp().destinations).toEqual([{ type: "public", uri: "app.acme.com" }]);
  });

  test("a domain added to an unprotected project changes nothing at Cloudflare", async () => {
    await connect();
    const res = await req("POST", `/projects/${PROJECT_ID}/domains`, { hostname: "www.acme.com" });
    expect(res.status).toBe(201);
    expect(cf.calls).toEqual([]);
  });

  test("a new primary domain is not a change: the same domains, reordered", async () => {
    addDomain("www.acme.com");
    await connect();
    await put({ emails: ["a@example.com"] });
    cf.calls = [];

    const res = await req("POST", `/projects/${PROJECT_ID}/domains/d-www.acme.com/primary`);
    expect(res.status).toBe(200);
    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toEqual({ status: "in_sync" });
    const body = (await (await req("GET", `/projects/${PROJECT_ID}/access`)).json()) as any;
    expect(body.managed.outOfSync).toEqual({ hostnames: false, members: false });
    // Nothing synced: GET only reads the account's login methods to show them.
    expect(cf.calls).toEqual([`GET /client/v4/accounts/${ACCOUNT}/access/identity_providers`]);
  });

  test("a member who joined or left is let in or shut out by the team's sync", async () => {
    await connect();
    await put({ teamMembers: true, emails: ["guest@partner.io"] });
    addMember("new@acme.com");

    await syncTeamManagedAccess(testEnv.env, TEST_TEAM.id);
    expect(allowed()).toEqual(["guest@partner.io", "new@acme.com", TEST_USER.email].sort());

    testEnv.db.db.exec("DELETE FROM member WHERE id = 'm-new@acme.com'");
    await syncTeamManagedAccess(testEnv.env, TEST_TEAM.id);
    expect(allowed()).toEqual(["guest@partner.io", TEST_USER.email].sort());
    const audits = syncAudits().map((a) => JSON.parse(a.metadata).memberEmails);
    expect(audits).toEqual([["new@acme.com", TEST_USER.email], [TEST_USER.email]]);
  });

  test("repeated emails neither hide a departure nor count as a change", async () => {
    expect(sameSet(["a@x.io", "b@x.io"], ["a@x.io", "a@x.io"])).toBe(false);
    expect(sameSet(["a@x.io", "a@x.io", "b@x.io"], ["b@x.io", "a@x.io"])).toBe(true);

    // Two accounts whose emails differ only in case are one address.
    await connect();
    addMember("Twin@acme.com");
    addMember("twin@acme.com");
    await put({ teamMembers: true });
    expect(readManaged(stored().accessManaged)!.appliedMemberEmails).toEqual(
      ["twin@acme.com", TEST_USER.email].sort(),
    );
    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toEqual({ status: "in_sync" });
  });

  test("a team-only allow-list with nobody left turns everyone away", async () => {
    await connect();
    await put({ teamMembers: true });
    testEnv.db.db.exec(`DELETE FROM member WHERE organizationId = '${TEST_TEAM.id}'`);

    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toMatchObject({ status: "synced" });
    expect(mainApp().policies).toEqual([
      expect.objectContaining({ decision: "deny", include: [{ everyone: {} }] }),
    ]);
    expect(readManaged(stored().accessManaged)!.appliedMemberEmails).toEqual([]);
    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toEqual({ status: "in_sync" });

    // Someone joins: back to an allow-list.
    addMember("new@acme.com");
    await syncManagedAccess(testEnv.env, PROJECT_ID);
    expect(mainApp().policies[0].decision).toBe("allow");
    expect(allowed()).toEqual(["new@acme.com"]);
  });

  test("a person still cannot save an allow-list with nobody on it", async () => {
    await connect();
    // The only member has no address an allow-list can name.
    testEnv.db.db.exec(`UPDATE user SET email = 'not-an-email' WHERE id = '${TEST_USER.id}'`);
    const res = await put({ teamMembers: true });
    expect(res.status).toBe(400);
    expect(cf.apps.size).toBe(0);
  });

  test("the cron syncs what changed, and leaves an in-sync project untouched", async () => {
    await connect();
    await put({ teamMembers: true });
    addMember("new@acme.com");
    cf.calls = [];

    expect(await sweepManagedAccess(testEnv.env)).toBe(1);
    expect(allowed()).toContain("new@acme.com");

    cf.calls = [];
    const before = stored().accessManaged;
    expect(await sweepManagedAccess(testEnv.env)).toBe(0);
    expect(cf.calls).toEqual([]);
    expect(stored().accessManaged).toBe(before);
  });

  test("a row saved before Creek recorded the sync is synced once, to record it", async () => {
    await connect();
    await put({ teamMembers: true });
    const m = JSON.parse(stored().accessManaged!);
    delete m.appliedHostnames;
    delete m.appliedMemberEmails;
    testEnv.db.db
      .prepare("UPDATE project SET accessManaged = ? WHERE id = ?")
      .run(JSON.stringify(m), PROJECT_ID);

    expect(await sweepManagedAccess(testEnv.env)).toBe(1);
    const after = readManaged(stored().accessManaged)!;
    expect(after.appliedHostnames).toEqual(["app.acme.com"]);
    expect(after.appliedMemberEmails).toEqual([TEST_USER.email]);
    expect(await sweepManagedAccess(testEnv.env)).toBe(0);
  });

  test("a project whose Access settings are being changed is left for later", async () => {
    await connect();
    await put({ teamMembers: true });
    addMember("new@acme.com");
    testEnv.db.db
      .prepare("UPDATE project SET accessLockedUntil = ? WHERE id = ?")
      .run(Date.now() + 60_000, PROJECT_ID);
    cf.calls = [];

    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toEqual({ status: "busy" });
    expect(cf.calls).toEqual([]);
  });

  test("a sync Cloudflare refuses keeps the saved setup and gives the lease back", async () => {
    await connect();
    await put({ teamMembers: true });
    const before = stored().accessManaged;
    addMember("new@acme.com");
    cf.fail = { method: "PUT", path: /\/apps\//, status: 400, message: "nope" };

    const outcome = await syncManagedAccess(testEnv.env, PROJECT_ID);
    expect(outcome).toMatchObject({ status: "failed", code: "cloudflare_rejected" });
    expect(stored().accessManaged).toBe(before);
    const lease = testEnv.db.db
      .prepare("SELECT accessLockedUntil FROM project WHERE id = ?")
      .get(PROJECT_ID) as any;
    expect(lease.accessLockedUntil).toBeNull();
    expect(syncAudits()).toEqual([]);
  });

  test("a disconnected Cloudflare account fails the sync without throwing", async () => {
    await connect();
    await put({ teamMembers: true });
    addMember("new@acme.com");
    await grantClient(testEnv.env, TEST_TEAM.id).disconnect();

    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toMatchObject({
      status: "failed",
      code: "cloudflare_not_connected",
    });
  });

  test("with every custom domain removed there is nothing to sync, and no retrying", async () => {
    await connect();
    await put({ teamMembers: true });
    testEnv.db.db.exec("DELETE FROM custom_domain");
    addMember("new@acme.com");
    cf.calls = [];

    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toEqual({ status: "in_sync" });
    expect(cf.calls).toEqual([]);
  });

  test("one cron tick syncs at most SWEEP_LIMIT projects", async () => {
    await connect();
    await put({ teamMembers: true });
    const now = Date.now();
    const managed = stored().accessManaged!;
    const insert = testEnv.db.db.prepare(
      `INSERT INTO project (id, slug, organizationId, productionBranch, createdAt, updatedAt,
         accessTeamDomain, accessAud, accessManaged) VALUES (?, ?, ?, 'main', ?, ?, ?, ?, ?)`,
    );
    for (let i = 0; i < SWEEP_LIMIT + 5; i++) {
      insert.run(`p${i}`, `p${i}`, TEST_TEAM.id, now, now, TEAM_DOMAIN, "ab".repeat(32), managed);
      testEnv.db.db.exec(
        `INSERT INTO custom_domain (id, projectId, hostname, status, isPrimary, createdAt)
         VALUES ('d${i}', 'p${i}', 'p${i}.acme.com', 'active', 1, ${now})`,
      );
    }
    addMember("new@acme.com"); // every project lets the members in: all drifted

    expect(await sweepManagedAccess(testEnv.env)).toBe(SWEEP_LIMIT);
    expect(await sweepManagedAccess(testEnv.env)).toBe(6);

    // A quiet tick costs the same few queries however many projects there are.
    const prepare = vi.spyOn(testEnv.env.DB, "prepare");
    expect(await sweepManagedAccess(testEnv.env)).toBe(0);
    expect(prepare).toHaveBeenCalledTimes(3);
  });
});

describe("giving back the seats of people who lose access", () => {
  const SEAT_SCOPES = [...ALL_SCOPES, "access-users.read", "access-seats.write"];
  const seated = (uid: string, gateway = false) => ({
    seat_uid: uid,
    access_seat: true,
    gateway_seat: gateway,
  });
  const pending = () => readManaged(stored().accessManaged)!.pendingSeatReleases;
  const syncAudits = () =>
    (
      testEnv.db.db
        .prepare("SELECT metadata FROM audit_log WHERE action = 'domain.access_sync'")
        .all() as { metadata: string }[]
    ).map((r) => JSON.parse(r.metadata).seatRelease);

  test("nobody is signed out: Creek ends no Access session", async () => {
    cf.users.set("b@partner.io", seated("s-b"));
    await connect(SEAT_SCOPES);
    await put({ emails: ["a@partner.io", "b@partner.io"] });
    await put({ emails: ["a@partner.io"] });
    // Neither revoke_user (the person, every app) nor revoke_tokens (the app,
    // everyone): the dispatch worker refuses whoever is off the list.
    expect(cf.calls.filter((c) => /revoke/.test(c))).toEqual([]);
  });

  test("a person's save gives back the seat of whoever it takes off the list", async () => {
    cf.users.set("a@partner.io", seated("s-a"));
    cf.users.set("b@partner.io", seated("s-b", true));
    await connect(SEAT_SCOPES);
    await put({ emails: ["a@partner.io", "b@partner.io"] });

    const res = await put({ emails: ["a@partner.io"] });
    expect(((await res.json()) as any).seatRelease).toEqual({
      freed: ["b@partner.io"],
      failed: [],
      skipped: null,
    });
    // Only the Access seat goes; a Gateway seat is not Creek's to give back.
    expect(cf.seatPatches).toEqual([[{ seat_uid: "s-b", access_seat: false, gateway_seat: true }]]);
    expect(cf.users.get("a@partner.io")!.access_seat).toBe(true);
    expect(pending()).toEqual([]);
  });

  test("a member who left gives back their seat when the sync drops them", async () => {
    addMember("leaver@acme.com");
    cf.users.set("leaver@acme.com", seated("s-l"));
    await connect(SEAT_SCOPES);
    await put({ teamMembers: true, emails: ["guest@partner.io"] });
    testEnv.db.db.exec("DELETE FROM member WHERE id = 'm-leaver@acme.com'");

    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toMatchObject({
      status: "synced",
      seatRelease: { freed: ["leaver@acme.com"], failed: [], skipped: null },
    });
    expect(syncAudits()).toEqual([{ freed: ["leaver@acme.com"], failed: [], skipped: null }]);
  });

  test("whoever still gets in by email or domain keeps their seat", async () => {
    addMember("member@acme.com");
    cf.users.set("member@acme.com", seated("s-m"));
    await connect(SEAT_SCOPES);
    await put({ teamMembers: true, emails: ["a@partner.io"] });

    // Team members off, but acme.com is allowed by domain now.
    await put({ emails: ["a@partner.io"], emailDomains: ["acme.com"] });
    expect(cf.users.get("member@acme.com")!.access_seat).toBe(true);
  });

  test("dropping an email domain gives back the seats of the people it let in", async () => {
    cf.users.set("a@acme.com", seated("s-a"));
    cf.users.set("b@acme.com", seated("s-b", true));
    cf.users.set("c@partner.io", seated("s-c"));
    await connect(SEAT_SCOPES);
    await put({ emails: ["c@partner.io"], emailDomains: ["acme.com"] });

    const res = await put({ emails: ["c@partner.io"] });
    expect(((await res.json()) as any).seatRelease).toEqual({
      freed: ["a@acme.com", "b@acme.com"],
      failed: [],
      skipped: null,
    });
    expect(cf.seatPatches).toEqual([
      [
        { seat_uid: "s-a", access_seat: false, gateway_seat: false },
        { seat_uid: "s-b", access_seat: false, gateway_seat: true },
      ],
    ]);
    expect(cf.users.get("c@partner.io")!.access_seat).toBe(true);
    expect(pending()).toEqual([]);
  });

  test("someone of a dropped domain the list still names keeps their seat", async () => {
    addMember("member@acme.com");
    cf.users.set("member@acme.com", seated("s-m"));
    cf.users.set("kept@acme.com", seated("s-k"));
    cf.users.set("gone@acme.com", seated("s-g"));
    await connect(SEAT_SCOPES);
    await put({ teamMembers: true, emailDomains: ["acme.com"] });

    // The domain goes; one person stays by email, one as a team member.
    const res = await put({ teamMembers: true, emails: ["kept@acme.com"] });
    expect(((await res.json()) as any).seatRelease.freed).toEqual(["gone@acme.com"]);
    expect(cf.users.get("member@acme.com")!.access_seat).toBe(true);
    expect(cf.users.get("kept@acme.com")!.access_seat).toBe(true);
  });

  test("a dropped domain still owed is let off once the list takes the domain back", async () => {
    cf.users.set("a@acme.com", seated("s-a"));
    await connect(SEAT_SCOPES);
    await put({ emails: ["c@partner.io"], emailDomains: ["acme.com"] });
    cf.fail = { method: "PATCH", path: /\/seats$/, status: 500 };
    vi.spyOn(console, "error").mockImplementation(() => {});

    await put({ emails: ["c@partner.io"] });
    expect(pending()).toEqual(["@acme.com"]);

    cf.fail = null;
    await put({ emails: ["c@partner.io"], emailDomains: ["acme.com"] });
    expect(pending()).toEqual([]);
    expect(cf.users.get("a@acme.com")!.access_seat).toBe(true);
  });

  test("someone who never signed in holds no seat, and nothing is sent for them", async () => {
    await connect(SEAT_SCOPES);
    await put({ emails: ["a@partner.io", "b@partner.io"] });
    const res = await put({ emails: ["a@partner.io"] });
    expect(((await res.json()) as any).seatRelease.freed).toEqual([]);
    expect(cf.seatPatches).toEqual([]);
    expect(pending()).toEqual([]);
  });

  test("without the seat scopes nothing is read, touched or kept owed", async () => {
    cf.users.set("b@partner.io", seated("s-b"));
    await connect();
    await put({ emails: ["a@partner.io", "b@partner.io"] });
    const res = await put({ emails: ["a@partner.io"] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).seatRelease).toEqual({
      freed: [],
      failed: [],
      skipped: "scope_missing",
    });
    expect(cf.calls.filter((c) => /\/(users|seats)$/.test(c))).toEqual([]);
    expect(cf.users.get("b@partner.io")!.access_seat).toBe(true);
    expect(pending()).toEqual([]);
  });

  test("a seat Cloudflare will not free stays owed, and the change stands", async () => {
    cf.users.set("b@partner.io", seated("s-b"));
    await connect(SEAT_SCOPES);
    await put({ emails: ["a@partner.io", "b@partner.io"] });
    cf.fail = { method: "PATCH", path: /\/seats$/, status: 500 };
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await put({ emails: ["a@partner.io"] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).seatRelease).toEqual({
      freed: [],
      failed: ["b@partner.io"],
      skipped: null,
    });
    expect(allowedEmails()).toEqual(["a@partner.io"]);
    expect(pending()).toEqual(["b@partner.io"]);

    // The next sync frees it.
    cf.fail = null;
    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toMatchObject({
      status: "synced",
      seatRelease: { freed: ["b@partner.io"], failed: [] },
    });
    expect(pending()).toEqual([]);
    expect(cf.users.get("b@partner.io")!.access_seat).toBe(false);
  });

  test("seat releases a request never got to are finished by the next sync", async () => {
    cf.users.set("b@partner.io", seated("s-b"));
    await connect(SEAT_SCOPES);
    await put({ emails: ["a@partner.io"] });
    // As if a request saved a change dropping b@ and died before freeing the seat.
    const m = JSON.parse(stored().accessManaged!);
    m.pendingSeatReleases = ["b@partner.io"];
    testEnv.db.db
      .prepare("UPDATE project SET accessManaged = ? WHERE id = ?")
      .run(JSON.stringify(m), PROJECT_ID);
    cf.calls = [];

    expect(await sweepManagedAccess(testEnv.env)).toBe(1);
    expect(mutations()).toEqual([`PATCH /client/v4/accounts/${ACCOUNT}/access/seats`]);
    expect(pending()).toEqual([]);
    expect(await sweepManagedAccess(testEnv.env)).toBe(0);
  });

  test("a row saved as owing revocations is read as owing seats", async () => {
    cf.users.set("b@partner.io", seated("s-b"));
    await connect(SEAT_SCOPES);
    await put({ emails: ["a@partner.io"] });
    // Rows from before Creek stopped ending sessions name the list differently.
    const m = JSON.parse(stored().accessManaged!);
    delete m.pendingSeatReleases;
    m.pendingRevocations = ["b@partner.io"];
    testEnv.db.db
      .prepare("UPDATE project SET accessManaged = ? WHERE id = ?")
      .run(JSON.stringify(m), PROJECT_ID);

    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toMatchObject({
      status: "synced",
      seatRelease: { freed: ["b@partner.io"] },
    });
    expect(pending()).toEqual([]);
  });

  test("a seat Cloudflare keeps refusing is retried without an audit row each time", async () => {
    cf.users.set("b@partner.io", seated("s-b"));
    await connect(SEAT_SCOPES);
    await put({ emails: ["a@partner.io", "b@partner.io"] });
    cf.fail = { method: "PATCH", path: /\/seats$/, status: 500 };
    vi.spyOn(console, "error").mockImplementation(() => {});
    await put({ emails: ["a@partner.io"] });

    for (let i = 0; i < 2; i++) {
      expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toMatchObject({
        status: "failed",
        code: "seat_release_failed",
      });
    }
    expect(pending()).toEqual(["b@partner.io"]);
    expect(syncAudits()).toEqual([]);
  });

  test("a seat already free when retried settles what is owed, not a failure", async () => {
    cf.users.set("b@partner.io", seated("s-b"));
    await connect(SEAT_SCOPES);
    await put({ emails: ["a@partner.io", "b@partner.io"] });
    cf.fail = { method: "PATCH", path: /\/seats$/, status: 500 };
    vi.spyOn(console, "error").mockImplementation(() => {});
    await put({ emails: ["a@partner.io"] });
    expect(pending()).toEqual(["b@partner.io"]);
    // Freed meanwhile, outside this retry (in the dashboard, or by a cut-off attempt).
    cf.fail = null;
    cf.users.set("b@partner.io", { ...seated("s-b"), access_seat: false });

    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toMatchObject({
      status: "synced",
      seatRelease: { freed: [], failed: [], skipped: null },
    });
    expect(pending()).toEqual([]);
    expect(syncAudits()).toEqual([]);
    expect(await sweepManagedAccess(testEnv.env)).toBe(0);
  });

  test("a disconnected grant drops what is owed once, instead of retrying every tick", async () => {
    cf.users.set("b@partner.io", seated("s-b"));
    await connect(SEAT_SCOPES);
    await put({ emails: ["a@partner.io", "b@partner.io"] });
    cf.fail = { method: "PATCH", path: /\/seats$/, status: 500 };
    vi.spyOn(console, "error").mockImplementation(() => {});
    await put({ emails: ["a@partner.io"] });
    expect(pending()).toEqual(["b@partner.io"]);
    await grantClient(testEnv.env, TEST_TEAM.id).disconnect();

    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toMatchObject({
      status: "synced",
      seatRelease: { freed: [], failed: [], skipped: "not_connected" },
    });
    expect(pending()).toEqual([]);
    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toEqual({ status: "in_sync" });
  });

  test("someone let back in before their seat was freed is no longer owed a release", async () => {
    cf.users.set("b@partner.io", seated("s-b"));
    await connect(SEAT_SCOPES);
    await put({ emails: ["a@partner.io", "b@partner.io"] });
    cf.fail = { method: "PATCH", path: /\/seats$/, status: 500 };
    vi.spyOn(console, "error").mockImplementation(() => {});
    await put({ emails: ["a@partner.io"] });
    expect(pending()).toEqual(["b@partner.io"]);

    cf.fail = null;
    await put({ emails: ["a@partner.io", "b@partner.io"] });
    expect(pending()).toEqual([]);
    expect(cf.users.get("b@partner.io")!.access_seat).toBe(true);
  });

  function allowedEmails() {
    const { appId } = readManaged(stored().accessManaged)!;
    return cf.apps.get(appId)!.body.policies[0].include.map((r: any) => r.email.email);
  }
});

describe("choosing the login methods people see", () => {
  const mainApp = () => cf.apps.get(readManaged(stored().accessManaged)!.appId)!.body;

  beforeEach(() => {
    cf.idps = [OTP, GOOGLE];
  });

  test("by default the sign-in page offers every login method of the account", async () => {
    await connect();
    expect((await put({ emails: ["a@example.com"] })).status).toBe(200);
    expect(mainApp()).toMatchObject({ allowed_idps: [], auto_redirect_to_identity: false });
    expect(readManaged(stored().accessManaged)!.loginMethods).toEqual([]);
  });

  test("one login method: offered alone, and people go straight to it", async () => {
    await connect();
    const res = await put({ emails: ["a@example.com"], loginMethods: [GOOGLE.id] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).managed.loginMethods).toEqual([GOOGLE.id]);
    expect(mainApp()).toMatchObject({
      allowed_idps: [GOOGLE.id],
      auto_redirect_to_identity: true,
    });
  });

  test("several: offered as a choice, without going straight to one", async () => {
    await connect();
    await put({ emails: ["a@example.com"], loginMethods: [GOOGLE.id, OTP.id] });
    expect(mainApp()).toMatchObject({
      allowed_idps: [OTP.id, GOOGLE.id],
      auto_redirect_to_identity: false,
    });
  });

  test("a save that leaves them out keeps them; an empty list offers all again", async () => {
    await connect();
    await put({ emails: ["a@example.com"], loginMethods: [GOOGLE.id] });
    await put({ emails: ["b@example.com"] });
    expect(mainApp().allowed_idps).toEqual([GOOGLE.id]);
    await put({ emails: ["b@example.com"], loginMethods: [] });
    expect(mainApp()).toMatchObject({ allowed_idps: [], auto_redirect_to_identity: false });
  });

  test("an id the account does not have is refused with the account's list, nothing changed", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    cf.calls = [];
    const res = await put({
      emails: ["a@example.com"],
      loginMethods: ["44444444-4444-4444-8444-444444444444"],
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error).toBe("login_method_unknown");
    expect(body.loginMethods).toEqual([OTP, GOOGLE]);
    expect(mutations()).toEqual([]);
  });

  test("not allowed to read the login methods: a named choice is refused, not ignored", async () => {
    await connect();
    cf.fail = { method: "GET", path: /\/identity_providers$/, status: 403 };
    const res = await put({ emails: ["a@example.com"], loginMethods: [GOOGLE.id] });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe("login_methods_unreadable");
  });

  test("a sync drops a saved login method the account no longer has", async () => {
    await connect();
    await put({ emails: ["a@example.com"], loginMethods: [GOOGLE.id, OTP.id] });
    cf.idps = [OTP];
    addDomain("www.acme.com");

    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toMatchObject({ status: "synced" });
    expect(mainApp()).toMatchObject({ allowed_idps: [OTP.id], auto_redirect_to_identity: true });
    expect(readManaged(stored().accessManaged)!.loginMethods).toEqual([OTP.id]);
  });

  test("a sync keeps the saved choice when Cloudflare fails to list the login methods", async () => {
    await connect();
    await put({ emails: ["a@example.com"], loginMethods: [GOOGLE.id] });
    addDomain("www.acme.com");
    cf.calls = [];
    cf.fail = { method: "GET", path: /\/identity_providers$/, status: 503 };
    vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await syncManagedAccess(testEnv.env, PROJECT_ID)).toMatchObject({ status: "synced" });
    expect(mainApp().allowed_idps).toEqual([GOOGLE.id]);
    expect(mainApp().destinations).toContainEqual({ type: "public", uri: "www.acme.com" });
    // Listed once per change, for setup and for the choice alike.
    expect(cf.calls.filter((c) => c.endsWith("/identity_providers"))).toHaveLength(1);
  });

  test("a person naming login methods during such a failure is told to retry", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    cf.fail = { method: "GET", path: /\/identity_providers$/, status: 503 };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await put({ emails: ["a@example.com"], loginMethods: [GOOGLE.id] });
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error).toBe("cloudflare_unavailable");
  });

  test("a first setup still fails when Cloudflare cannot list the login methods", async () => {
    await connect();
    cf.fail = { method: "GET", path: /\/identity_providers$/, status: 503 };
    const res = await put({ emails: ["a@example.com"] });
    expect(res.status).toBe(502);
    expect(cf.apps.size).toBe(0);
  });

  test("GET lists the account's login methods to choose from", async () => {
    await connect();
    await put({ emails: ["a@example.com"], loginMethods: [GOOGLE.id] });
    const body = (await (await req("GET", `/projects/${PROJECT_ID}/access`)).json()) as any;
    expect(body.managed.loginMethods).toEqual([GOOGLE.id]);
    expect(body.accountLoginMethods).toEqual([OTP, GOOGLE]);
  });

  test("GET shows null when the login methods cannot be read", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    cf.fail = { method: "GET", path: /\/identity_providers$/, status: 403 };
    const body = (await (await req("GET", `/projects/${PROJECT_ID}/access`)).json()) as any;
    expect(body.accountLoginMethods).toBeNull();
  });
});

describe("adding Google sign-in", () => {
  const CLIENT_ID = "684147386047-abcdefghij0123456789.apps.googleusercontent.com";
  const SECRET = "GOCSPX-not-a-real-secret";
  const addGoogle = (body: unknown) =>
    req("POST", `/projects/${PROJECT_ID}/access/login-methods/google`, body);
  const posts = () => mutations().filter((c) => c.endsWith("/identity_providers"));

  test("adds a google login method from the customer's client, and keeps no secret", async () => {
    await connect();
    expect((await put({ emails: ["a@example.com"] })).status).toBe(200);
    const res = await addGoogle({ clientId: ` ${CLIENT_ID} `, clientSecret: SECRET });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.loginMethod).toEqual({
      id: "33333333-3333-4333-8333-333333333333",
      name: "Google",
      type: "google",
    });
    expect(cf.idps.at(-1)).toMatchObject({
      type: "google",
      config: { client_id: CLIENT_ID, client_secret: SECRET },
    });

    // Recorded without the secret, which is nowhere in Creek's database.
    const audit = testEnv.db.db
      .prepare("SELECT metadata FROM audit_log WHERE action = 'domain.access_login_method_add'")
      .get() as { metadata: string };
    expect(JSON.parse(audit.metadata)).toMatchObject({ accountId: ACCOUNT, clientId: CLIENT_ID });
    expect(audit.metadata).not.toContain(SECRET);
    expect(JSON.stringify(stored())).not.toContain(SECRET);

    // Offered alone, it is where people go straight to.
    cf.idps = [OTP, body.loginMethod];
    expect(
      (await put({ emails: ["a@example.com"], loginMethods: [body.loginMethod.id] })).status,
    ).toBe(200);
    const { appId } = readManaged(stored().accessManaged)!;
    expect(cf.apps.get(appId)!.body).toMatchObject({
      allowed_idps: [body.loginMethod.id],
      auto_redirect_to_identity: true,
    });
  });

  test.each([
    ["no client ID", { clientSecret: SECRET }],
    ["a client ID that is not Google's", { clientId: "abc", clientSecret: SECRET }],
    ["no secret", { clientId: CLIENT_ID, clientSecret: "  " }],
    ["a secret with spaces", { clientId: CLIENT_ID, clientSecret: "two words" }],
  ])("%s is refused before Cloudflare is asked", async (_name, body) => {
    await connect();
    await put({ emails: ["a@example.com"] });
    const res = await addGoogle(body);
    expect(res.status).toBe(400);
    expect(posts()).toEqual([]);
  });

  test("a project Creek does not manage is refused", async () => {
    await connect();
    const res = await addGoogle({ clientId: CLIENT_ID, clientSecret: SECRET });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe("not_managed");
    expect(posts()).toEqual([]);
  });

  test("a grant without access-acct.write is told to reconnect, and nothing is added", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    await connect(["access.write", "access-acct.read"]);
    const res = await addGoogle({ clientId: CLIENT_ID, clientSecret: SECRET });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe("scope_missing");
    expect(posts()).toEqual([]);
  });

  test("an account that already has Google sign-in keeps it, and is pointed to it", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    const theirs = {
      id: "44444444-4444-4444-8444-444444444444",
      name: "Our Google",
      type: "google",
    };
    cf.idps = [OTP, theirs];
    const res = await addGoogle({ clientId: CLIENT_ID, clientSecret: SECRET });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "login_method_exists", loginMethod: theirs });
    expect(posts()).toEqual([]);
  });

  test("a refusal from Cloudflare is passed on", async () => {
    await connect();
    await put({ emails: ["a@example.com"] });
    cf.fail = { method: "POST", path: /identity_providers$/, status: 400, message: "bad config" };
    const res = await addGoogle({ clientId: CLIENT_ID, clientSecret: SECRET });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "cloudflare_rejected" });
  });
});

describe("lostAccess", () => {
  const managed = (over: Partial<ManagedAccess>): ManagedAccess => ({
    accountId: ACCOUNT,
    appId: "app",
    bypassAppId: null,
    emails: [],
    emailDomains: [],
    teamMembers: false,
    appliedHostnames: [],
    appliedMemberEmails: null,
    pendingSeatReleases: [],
    loginMethods: [],
    ...over,
  });

  test("a first setup takes nobody's access", () => {
    expect(lostAccess(null, managed({ emails: ["a@x.io"] }))).toEqual([]);
  });

  test("an email that moves from the member rule to the list keeps access", () => {
    const before = managed({ teamMembers: true, appliedMemberEmails: ["a@x.io"] });
    expect(lostAccess(before, managed({ emails: ["a@x.io"] }))).toEqual([]);
  });

  test("members not recorded (rows from before the sync) cannot be named", () => {
    const before = managed({ teamMembers: true, appliedMemberEmails: null, emails: ["b@x.io"] });
    expect(lostAccess(before, managed({ emails: ["c@x.io"] }))).toEqual(["b@x.io"]);
  });

  test("a dropped email domain is owed as @domain: its people are found when seats go back", () => {
    const before = managed({ emailDomains: ["x.io", "y.io"] });
    expect(lostAccess(before, managed({ emailDomains: ["y.io"] }))).toEqual(["@x.io"]);
  });

  test("a domain still on the list is not owed", () => {
    const before = managed({ emailDomains: ["x.io"] });
    expect(lostAccess(before, managed({ emailDomains: ["x.io"], emails: ["c@y.io"] }))).toEqual([]);
  });
});

describe("parseManagedInput", () => {
  test("lower-cases, trims and de-duplicates", () => {
    expect(
      parseManagedInput({
        emails: [" A@Example.com", "a@example.com"],
        emailDomains: ["@Acme.com", "acme.com"],
      }),
    ).toEqual({
      ok: true,
      input: {
        accountId: null,
        emails: ["a@example.com"],
        emailDomains: ["acme.com"],
        teamMembers: false,
        loginMethods: null,
      },
    });
  });

  test("login methods: ids, lower-cased and sorted; left out keeps what is saved", () => {
    const parse = (loginMethods: unknown) =>
      parseManagedInput({ emails: ["a@example.com"], loginMethods });
    expect(parse([GOOGLE.id.toUpperCase(), OTP.id, GOOGLE.id])).toMatchObject({
      ok: true,
      input: { loginMethods: [OTP.id, GOOGLE.id] },
    });
    expect(parse([])).toMatchObject({ ok: true, input: { loginMethods: [] } });
    expect(parse(undefined)).toMatchObject({ ok: true, input: { loginMethods: null } });
    expect(parse(["google"])).toEqual({ ok: false, message: 'Invalid login method id "google"' });
    expect(parse("x")).toMatchObject({ ok: false });
  });
});
