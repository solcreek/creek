import { describe, test, expect, beforeEach, afterEach } from "vitest";
import {
  createLocalTestEnv,
  seedTestData,
  seedProject,
  type LocalTestEnv,
} from "../../local/test-env.js";
import { createTestApp, TEST_USER, TEST_TEAM } from "../../test-helpers.js";

let testEnv: LocalTestEnv;
let app: ReturnType<typeof createTestApp>;
let teamId: string;

beforeEach(() => {
  testEnv = createLocalTestEnv();
  seedTestData(testEnv);
  app = createTestApp(TEST_USER, TEST_TEAM.id, TEST_TEAM.slug);
  teamId = TEST_TEAM.id;
});

afterEach(() => {
  testEnv.cleanup();
});

function req(method: string, path: string, body?: unknown) {
  const init: RequestInit = { method };
  if (body) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return app.request(path, init, testEnv.env);
}

// --- Projects CRUD ---

describe("POST /projects", () => {
  test("creates project with valid slug", async () => {
    const res = await req("POST", "/projects", { slug: "my-app" });
    expect(res.status).toBe(201);
    const json = (await res.json()) as any;
    expect(json.project).toBeDefined();

    // Verify project actually exists in DB
    const row = testEnv.db.db
      .prepare("SELECT slug FROM project WHERE organizationId = ? AND slug = ?")
      .get(teamId, "my-app") as any;
    expect(row).toBeDefined();
    expect(row.slug).toBe("my-app");
  });

  test("rejects invalid slug (uppercase)", async () => {
    const res = await req("POST", "/projects", { slug: "My-App" });
    expect(res.status).toBe(400);
  });

  test("rejects slug containing -git-", async () => {
    const res = await req("POST", "/projects", { slug: "my-git-app" });
    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json.message).toContain("-git-");
  });

  test("rejects duplicate slug in same team (strict mode, default)", async () => {
    seedProject(testEnv, "my-app");
    const res = await req("POST", "/projects", { slug: "my-app" });
    expect(res.status).toBe(409);
  });

  test("autoResolveSlug falls back to slug-2 when base is taken", async () => {
    seedProject(testEnv, "my-app");

    const res = await req("POST", "/projects", {
      slug: "my-app",
      autoResolveSlug: true,
    });
    expect(res.status).toBe(201);

    // Verify the resolved slug is "my-app-2"
    const json = (await res.json()) as any;
    expect(json.project.slug).toBe("my-app-2");

    // Verify in DB
    const row = testEnv.db.db
      .prepare("SELECT slug FROM project WHERE organizationId = ? AND slug = ?")
      .get(teamId, "my-app-2") as any;
    expect(row).toBeDefined();
  });

  test("autoResolveSlug walks past multiple collisions to find a free suffix", async () => {
    seedProject(testEnv, "my-app");
    seedProject(testEnv, "my-app-2");
    seedProject(testEnv, "my-app-3");

    const res = await req("POST", "/projects", {
      slug: "my-app",
      autoResolveSlug: true,
    });
    expect(res.status).toBe(201);

    const json = (await res.json()) as any;
    expect(json.project.slug).toBe("my-app-4");
  });

  test("autoResolveSlug does not append suffix when base is already free", async () => {
    const res = await req("POST", "/projects", {
      slug: "my-app",
      autoResolveSlug: true,
    });
    expect(res.status).toBe(201);

    const json = (await res.json()) as any;
    expect(json.project.slug).toBe("my-app");
  });

  test("persists githubRepo field when provided", async () => {
    const res = await req("POST", "/projects", {
      slug: "my-app",
      githubRepo: "linyiru/my-app",
    });
    expect(res.status).toBe(201);

    // Verify githubRepo in DB
    const row = testEnv.db.db
      .prepare("SELECT githubRepo FROM project WHERE slug = ? AND organizationId = ?")
      .get("my-app", teamId) as any;
    expect(row).toBeDefined();
    expect(row.githubRepo).toBe("linyiru/my-app");
  });
});

describe("GET /projects", () => {
  test("lists projects for team", async () => {
    seedProject(testEnv, "app-one");
    seedProject(testEnv, "app-two");

    const res = await req("GET", "/projects");
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json).toHaveLength(2);
  });

  test("each project carries its production URL and newest deployment", async () => {
    const live = seedProject(testEnv, "live");
    const custom = seedProject(testEnv, "custom");
    const failing = seedProject(testEnv, "failing");
    seedProject(testEnv, "fresh");
    const dep = (id: string, projectId: string, version: number, status: string, at: number) =>
      testEnv.db.db.exec(
        `INSERT INTO deployment (id, projectId, version, status, triggerType, createdAt, updatedAt)
         VALUES ('${id}', '${projectId}', ${version}, '${status}', 'github', ${at}, ${at})`,
      );
    dep("l1", live, 1, "active", 1000);
    dep("l2", live, 2, "active", 2000);
    dep("c1", custom, 1, "active", 1000);
    dep("f1", failing, 1, "active", 1000);
    dep("f2", failing, 2, "failed", 3000);
    testEnv.db.db.exec(
      `UPDATE project SET productionDeploymentId = 'l2' WHERE id = '${live}';
       UPDATE project SET productionDeploymentId = 'c1' WHERE id = '${custom}';
       UPDATE project SET productionDeploymentId = 'f2' WHERE id = '${failing}';
       INSERT INTO custom_domain (id, projectId, hostname, status, isPrimary, createdAt)
         VALUES ('cd1', '${custom}', 'www.example.test', 'active', 1, 0),
                ('cd2', '${live}', 'pending.example.test', 'pending', 1, 0);`,
    );

    const res = await req("GET", "/projects");
    const bySlug = Object.fromEntries(((await res.json()) as any[]).map((p) => [p.slug, p]));
    expect(bySlug.live.productionUrl).toBe(`https://live-${TEST_TEAM.slug}.bycreek.com`);
    expect(bySlug.live.lastDeployment).toEqual({
      id: "l2",
      status: "active",
      triggerType: "github",
      createdAt: 2000,
    });
    expect(bySlug.custom.productionUrl).toBe("https://www.example.test");
    // A pointer to a deployment that is not active serves nothing to link to.
    expect(bySlug.failing.productionUrl).toBeNull();
    expect(bySlug.failing.lastDeployment.status).toBe("failed");
    expect(bySlug.fresh.productionUrl).toBeNull();
    expect(bySlug.fresh.lastDeployment).toBeNull();
    expect(bySlug.live).not.toHaveProperty("_lastDeployment");
  });

  test("a project's newest deployment is read by index, not by sorting its history", () => {
    const plan = (
      testEnv.db.db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT id FROM deployment WHERE projectId = ?
           ORDER BY version DESC LIMIT 1`,
        )
        .all("p") as { detail: string }[]
    ).map((r) => r.detail);
    expect(plan.join("\n")).toContain("idx_deployment_project_version");
    expect(plan.join("\n")).not.toContain("TEMP B-TREE");
  });

  test("before migration 0014 (no primary domain) it still lists, with the default URL", async () => {
    const id = seedProject(testEnv, "live");
    testEnv.db.db.exec(
      `INSERT INTO deployment (id, projectId, version, status, triggerType, createdAt, updatedAt)
         VALUES ('l1', '${id}', 1, 'active', 'cli', 1000, 1000);
       UPDATE project SET productionDeploymentId = 'l1' WHERE id = '${id}';
       DROP INDEX idx_custom_domain_primary;
       ALTER TABLE custom_domain DROP COLUMN isPrimary;`,
    );

    const res = await req("GET", "/projects");
    expect(res.status).toBe(200);
    const [p] = (await res.json()) as any[];
    expect(p.productionUrl).toBe(`https://live-${TEST_TEAM.slug}.bycreek.com`);
    expect(p.lastDeployment.id).toBe("l1");
  });

  test("returns empty array when no projects", async () => {
    const res = await req("GET", "/projects");
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json).toEqual([]);
  });
});

describe("GET /projects/:idOrSlug", () => {
  test("returns project by slug", async () => {
    seedProject(testEnv, "my-app");

    const res = await req("GET", "/projects/my-app");
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.slug).toBe("my-app");
  });

  test("returns 404 for non-existent project", async () => {
    const res = await req("GET", "/projects/nonexistent");
    expect(res.status).toBe(404);
  });
});

describe("DELETE /projects/:idOrSlug", () => {
  test("deletes existing project", async () => {
    seedProject(testEnv, "my-app");

    const res = await req("DELETE", "/projects/my-app");
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.ok).toBe(true);

    // Verify it's actually gone
    const row = testEnv.db.db
      .prepare("SELECT id FROM project WHERE slug = ? AND organizationId = ?")
      .get("my-app", teamId);
    expect(row).toBeUndefined();
  });

  test("deletes a deployed project with all its child rows (FK constraint safe)", async () => {
    // A project that was actually deployed has deployment + build_log +
    // resource-binding rows. D1 enforces the foreign keys, so deleting the
    // project without first removing these fails with "FOREIGN KEY constraint
    // failed" (the production 500). foreign_keys is ON in the test env, so this
    // reproduces it.
    seedProject(testEnv, "deployed-app", { id: "proj-del" });
    const db = testEnv.db.db;
    const now = Date.now();
    db.exec(
      `INSERT INTO deployment (id, projectId, version, status, triggerType, createdAt, updatedAt)
       VALUES ('dep-del', 'proj-del', 1, 'active', 'cli', ${now}, ${now})`,
    );
    db.exec(
      `INSERT INTO build_log (deploymentId, status, startedAt, r2Key)
       VALUES ('dep-del', 'success', ${now}, 'logs/dep-del.ndjson.gz')`,
    );
    db.exec(
      `INSERT INTO resource (id, teamId, kind, name, createdAt, updatedAt)
       VALUES ('res-del', '${teamId}', 'database', 'db', ${now}, ${now})`,
    );
    db.exec(
      `INSERT INTO project_resource_binding (projectId, bindingName, resourceId, createdAt)
       VALUES ('proj-del', 'DATABASE', 'res-del', ${now})`,
    );

    const res = await req("DELETE", "/projects/deployed-app");
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).ok).toBe(true);

    const count = (sql: string) => (db.prepare(sql).get() as { c: number }).c;
    expect(count("SELECT COUNT(*) c FROM project WHERE id = 'proj-del'")).toBe(0);
    expect(count("SELECT COUNT(*) c FROM deployment WHERE projectId = 'proj-del'")).toBe(0);
    expect(count("SELECT COUNT(*) c FROM build_log WHERE deploymentId = 'dep-del'")).toBe(0);
    expect(
      count("SELECT COUNT(*) c FROM project_resource_binding WHERE projectId = 'proj-del'"),
    ).toBe(0);
    // The team-owned resource itself is intentionally kept (only the binding goes).
    expect(count("SELECT COUNT(*) c FROM resource WHERE id = 'res-del'")).toBe(1);
  });

  test("deletes a project with a registered custom domain and queues the hostname", async () => {
    // The cleanup insert used to omit the NOT NULL createdAt, so this delete
    // failed for any project whose custom domain had reached Cloudflare.
    seedProject(testEnv, "domain-app", { id: "proj-dom" });
    const db = testEnv.db.db;
    db.exec(
      `INSERT INTO custom_domain (id, projectId, hostname, status, createdAt, cfCustomHostnameId)
       VALUES ('cd-1', 'proj-dom', 'app.example.com', 'active', ${Date.now()}, 'cfh-1')`,
    );

    const res = await req("DELETE", "/projects/domain-app");

    expect(res.status).toBe(200);
    expect(db.prepare("SELECT id FROM project WHERE id = 'proj-dom'").get()).toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT resourceType, cfResourceId, cfResourceName, status, reason FROM resource_cleanup_queue",
        )
        .all(),
    ).toEqual([
      {
        resourceType: "custom_hostname",
        cfResourceId: "cfh-1",
        cfResourceName: "app.example.com",
        status: "pending",
        reason: "project_deleted",
      },
    ]);
  });

  test("a project delete that fails queues no Cloudflare cleanup", async () => {
    // The hostname must not be torn down while the project and its domain
    // stay: queueing is part of the delete's transaction.
    seedProject(testEnv, "flaky-app", { id: "proj-flaky" });
    const db = testEnv.db.db;
    db.exec(
      `INSERT INTO custom_domain (id, projectId, hostname, status, createdAt, cfCustomHostnameId)
       VALUES ('cd-2', 'proj-flaky', 'flaky.example.com', 'active', ${Date.now()}, 'cfh-2')`,
    );
    // Fail the delete transaction after its statements have run.
    const env = testEnv.env as unknown as { DB: D1Database };
    const batch = env.DB.batch.bind(env.DB);
    env.DB.batch = ((stmts: D1PreparedStatement[]) =>
      batch([
        ...stmts,
        env.DB.prepare("INSERT INTO no_such_table VALUES (1)"),
      ])) as typeof env.DB.batch;

    const res = await req("DELETE", "/projects/flaky-app");

    expect(res.status).toBe(500);
    expect(db.prepare("SELECT id FROM project WHERE id = 'proj-flaky'").get()).toBeDefined();
    expect(db.prepare("SELECT COUNT(*) AS n FROM resource_cleanup_queue").get()).toEqual({ n: 0 });
  });

  test("returns 404 for non-existent project", async () => {
    const res = await req("DELETE", "/projects/nonexistent");
    expect(res.status).toBe(404);
  });
});

// --- Health ---

describe("GET /health", () => {
  test("returns ok", async () => {
    const res = await app.request("/health", { method: "GET" }, testEnv.env);
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.status).toBe("ok");
  });
});

// --- RBAC ---

describe("RBAC", () => {
  test("member role cannot create project (403)", async () => {
    // Re-seed with member role
    testEnv.db.db.exec("DELETE FROM member");
    const now = Date.now();
    testEnv.db.db.exec(
      `INSERT INTO member (id, userId, organizationId, role, createdAt) VALUES ('mem-2', '${TEST_USER.id}', '${teamId}', 'member', ${now})`,
    );

    const res = await req("POST", "/projects", { slug: "new-app" });
    expect(res.status).toBe(403);
    const json = (await res.json()) as any;
    expect(json.error).toBe("forbidden");
  });

  test("member role cannot delete project (403)", async () => {
    testEnv.db.db.exec("DELETE FROM member");
    const now = Date.now();
    testEnv.db.db.exec(
      `INSERT INTO member (id, userId, organizationId, role, createdAt) VALUES ('mem-2', '${TEST_USER.id}', '${teamId}', 'member', ${now})`,
    );

    const res = await req("DELETE", "/projects/some-app");
    expect(res.status).toBe(403);
  });

  test("admin role can create project but cannot delete", async () => {
    // Admin can create
    testEnv.db.db.exec("DELETE FROM member");
    const now = Date.now();
    testEnv.db.db.exec(
      `INSERT INTO member (id, userId, organizationId, role, createdAt) VALUES ('mem-2', '${TEST_USER.id}', '${teamId}', 'admin', ${now})`,
    );

    const createRes = await req("POST", "/projects", { slug: "new-app" });
    expect(createRes.status).toBe(201);

    // Admin cannot delete
    const deleteRes = await req("DELETE", "/projects/some-app");
    expect(deleteRes.status).toBe(403);
  });

  test("owner role can do everything", async () => {
    // seedTestData defaults to owner — already tested by all other tests
    const res = await req("POST", "/projects", { slug: "new-app" });
    expect(res.status).toBe(201);
  });

  test("non-member gets 403", async () => {
    // Remove all member records
    testEnv.db.db.exec("DELETE FROM member");

    const res = await req("POST", "/projects", { slug: "new-app" });
    expect(res.status).toBe(403);
    const json = (await res.json()) as any;
    expect(json.message).toContain("Not a member");
  });
});
