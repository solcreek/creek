import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import {
  createLocalTestEnv,
  seedTestData,
  seedProject,
  type LocalTestEnv,
} from "../../local/test-env.js";
import { createTestApp, TEST_USER, TEST_TEAM } from "../../test-helpers.js";

const { ensureQueueConsumer } = vi.hoisted(() => ({ ensureQueueConsumer: vi.fn() }));
vi.mock("../resources/cloudflare.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../resources/cloudflare.js")>()),
  ensureQueueConsumer,
}));

let testEnv: LocalTestEnv;
let app: ReturnType<typeof createTestApp>;
let teamId: string;

beforeEach(() => {
  ensureQueueConsumer.mockReset();
  ensureQueueConsumer.mockResolvedValue(true);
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

const PROJECT_ID = "proj-1";
const CURRENT_DEPLOY = "deploy-current";
const PREVIOUS_DEPLOY = "deploy-previous";

function setupProject(productionDeploymentId: string | null = CURRENT_DEPLOY) {
  const now = Date.now();
  testEnv.db.db.exec(
    `INSERT OR IGNORE INTO project (id, slug, organizationId, productionDeploymentId, createdAt, updatedAt)
     VALUES ('${PROJECT_ID}', 'my-app', '${teamId}', ${productionDeploymentId === null ? "NULL" : `'${productionDeploymentId}'`}, ${now}, ${now})`,
  );
}

function setupDeployment(id: string, status = "active", version = 1, triggerType = "cli") {
  const now = Date.now();
  testEnv.db.db.exec(
    `INSERT OR IGNORE INTO deployment (id, projectId, version, status, triggerType, createdAt, updatedAt)
     VALUES ('${id}', '${PROJECT_ID}', ${version}, '${status}', '${triggerType}', ${now}, ${now})`,
  );
}

describe("POST /projects/:id/rollback", () => {
  test("rolls back to specified deployment", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment(PREVIOUS_DEPLOY, "active", 2);

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {
      deploymentId: PREVIOUS_DEPLOY,
    });

    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body.ok).toBe(true);
    expect(body.rolledBackTo).toBe(PREVIOUS_DEPLOY);
    expect(body.previousDeploymentId).toBe(CURRENT_DEPLOY);
    expect(body.url).toContain("my-app");
  });

  test("rolls back to previous deployment when no ID specified", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment(PREVIOUS_DEPLOY, "active", 2);

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {});

    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body.ok).toBe(true);
    expect(body.rolledBackTo).toBe(PREVIOUS_DEPLOY);
  });

  test("stores rollback message", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment(PREVIOUS_DEPLOY, "active", 2);

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {
      deploymentId: PREVIOUS_DEPLOY,
      message: "revert bad deploy",
    });

    expect(res.status).toBe(200);
    // Verify the rollback deployment record was created with the message
    const row = testEnv.db.db
      .prepare(
        "SELECT commitMessage FROM deployment WHERE triggerType = 'rollback' AND projectId = ?",
      )
      .get(PROJECT_ID) as { commitMessage: string | null } | undefined;
    expect(row).toBeDefined();
    expect(row!.commitMessage).toBe("revert bad deploy");
  });

  test("creates deployment record with rollback trigger type", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment(PREVIOUS_DEPLOY, "active", 2);

    await req("POST", `/projects/${PROJECT_ID}/rollback`, {
      deploymentId: PREVIOUS_DEPLOY,
    });

    const row = testEnv.db.db
      .prepare(
        "SELECT triggerType FROM deployment WHERE triggerType = 'rollback' AND projectId = ?",
      )
      .get(PROJECT_ID) as { triggerType: string } | undefined;
    expect(row).toBeDefined();
    expect(row!.triggerType).toBe("rollback");
  });

  test("rejects when project not found", async () => {
    const res = await req("POST", `/projects/nonexistent/rollback`, {});
    expect(res.status).toBe(404);
  });

  test("rejects when no production deployment exists", async () => {
    setupProject(null);

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {});
    expect(res.status).toBe(400);
    const body = await res.json<any>();
    expect(body.error).toBe("no_production");
  });

  test("rejects when no previous deployment available", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    // Only the current deploy exists — no previous

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {});
    expect(res.status).toBe(400);
    const body = await res.json<any>();
    expect(body.error).toBe("no_previous");
  });

  test("implicit previous skips synthetic rollback rows", async () => {
    // production is a rollback row (v3); v2 is also rollback; v1 is the real deploy.
    setupProject("deploy-rb-2");
    setupDeployment("deploy-real", "active", 1, "cli");
    setupDeployment("deploy-rb-1", "active", 2, "rollback");
    setupDeployment("deploy-rb-2", "active", 3, "rollback");

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {});
    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body.ok).toBe(true);
    expect(body.rolledBackTo).toBe("deploy-real");
  });

  test("implicit previous is no_previous when only rollback rows remain", async () => {
    setupProject("deploy-rb-2");
    setupDeployment("deploy-rb-1", "active", 1, "rollback");
    setupDeployment("deploy-rb-2", "active", 2, "rollback");

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {});
    expect(res.status).toBe(400);
    const body = await res.json<any>();
    expect(body.error).toBe("no_previous");
  });

  test("rejects rollback to non-active deployment", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment("deploy-failed", "failed", 2);

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {
      deploymentId: "deploy-failed",
    });
    expect(res.status).toBe(400);
    const body = await res.json<any>();
    expect(body.error).toBe("invalid_target");
  });

  test("rejects rollback to current production (no-op)", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {
      deploymentId: CURRENT_DEPLOY,
    });
    expect(res.status).toBe(400);
    const body = await res.json<any>();
    expect(body.error).toBe("already_production");
  });

  test("rejects rollback to non-existent deployment", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    // Don't seed the target deployment

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {
      deploymentId: "nonexistent",
    });
    expect(res.status).toBe(400);
    const body = await res.json<any>();
    expect(body.error).toBe("invalid_target");
  });

  // Production serves the script of the deployment the pointer names, and a
  // rollback row has none: pointing production at one would serve nothing.
  test("rejects rollback to a rollback record", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment("deploy-rollback-row", "active", 2, "rollback");

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {
      deploymentId: "deploy-rollback-row",
    });
    expect(res.status).toBe(400);
    expect((await res.json<any>()).error).toBe("invalid_target");
    const project = testEnv.db.db
      .prepare("SELECT productionDeploymentId FROM project WHERE id = ?")
      .get(PROJECT_ID) as { productionDeploymentId: string };
    expect(project.productionDeploymentId).toBe(CURRENT_DEPLOY);
  });
});

describe("POST /projects/:id/deployments/:deploymentId/promote", () => {
  test("promotes an active deployment", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment(PREVIOUS_DEPLOY, "active", 2);

    const res = await req("POST", `/projects/${PROJECT_ID}/deployments/${PREVIOUS_DEPLOY}/promote`);
    expect(res.status).toBe(200);
    expect((await res.json<any>()).productionDeploymentId).toBe(PREVIOUS_DEPLOY);
  });

  test("rejects promoting a rollback record", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment("deploy-rollback-row", "active", 2, "rollback");

    const res = await req(
      "POST",
      `/projects/${PROJECT_ID}/deployments/deploy-rollback-row/promote`,
    );
    expect(res.status).toBe(400);
    expect((await res.json<any>()).error).toBe("invalid_target");
    const project = testEnv.db.db
      .prepare("SELECT productionDeploymentId FROM project WHERE id = ?")
      .get(PROJECT_ID) as { productionDeploymentId: string };
    expect(project.productionDeploymentId).toBe(CURRENT_DEPLOY);
  });
});

describe("GET /projects/:id/rollback", () => {
  test("previews implicit previous without mutating", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 2);
    setupDeployment(PREVIOUS_DEPLOY, "active", 1);

    const res = await req("GET", `/projects/${PROJECT_ID}/rollback`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      currentDeploymentId: CURRENT_DEPLOY,
      targetDeploymentId: PREVIOUS_DEPLOY,
      targetStatus: "active",
    });

    const prod = testEnv.db.db
      .prepare("SELECT productionDeploymentId FROM project WHERE id = ?")
      .get(PROJECT_ID) as { productionDeploymentId: string };
    expect(prod.productionDeploymentId).toBe(CURRENT_DEPLOY);
  });

  test("skips synthetic rollback rows past the 20-row list page", async () => {
    setupProject("deploy-prod");
    setupDeployment("deploy-real", "active", 1, "cli");
    for (let i = 0; i < 25; i++) {
      setupDeployment(`deploy-rb-${i}`, "active", i + 2, "rollback");
    }
    setupDeployment("deploy-prod", "active", 27, "cli");

    const list = await req("GET", `/projects/${PROJECT_ID}/deployments`);
    expect(list.status).toBe(200);
    const rows = (await list.json()) as Array<{ id: string }>;
    expect(rows).toHaveLength(20);
    expect(rows.some((r) => r.id === "deploy-real")).toBe(false);

    const res = await req("GET", `/projects/${PROJECT_ID}/rollback`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      currentDeploymentId: "deploy-prod",
      targetDeploymentId: "deploy-real",
      targetStatus: "active",
    });
  });

  test("returns a null target when only rollback rows remain", async () => {
    setupProject("deploy-rb-2");
    setupDeployment("deploy-rb-1", "active", 1, "rollback");
    setupDeployment("deploy-rb-2", "active", 2, "rollback");

    const res = await req("GET", `/projects/${PROJECT_ID}/rollback`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      currentDeploymentId: "deploy-rb-2",
      targetDeploymentId: null,
      targetStatus: null,
    });
  });

  test("resolves an explicit deploymentId", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 2);
    setupDeployment(PREVIOUS_DEPLOY, "failed", 1);

    const res = await req(
      "GET",
      `/projects/${PROJECT_ID}/rollback?deploymentId=${PREVIOUS_DEPLOY}`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      currentDeploymentId: CURRENT_DEPLOY,
      targetDeploymentId: PREVIOUS_DEPLOY,
      targetStatus: "failed",
    });
  });

  test("404s when the project is missing", async () => {
    const res = await req("GET", `/projects/nonexistent/rollback`);
    expect(res.status).toBe(404);
  });
});

describe("moving production registers the queue consumer", () => {
  function bindQueue() {
    const now = Date.now();
    testEnv.db.db.exec(
      `INSERT INTO resource (id, teamId, kind, name, cfResourceId, cfResourceType, createdAt, updatedAt)
       VALUES ('9e32b731-0000-4000-8000-000000000000', '${teamId}', 'queue', 'q', 'cf-queue-1', 'queue', ${now}, ${now})`,
    );
    testEnv.db.db.exec(
      `INSERT INTO project_resource_binding (projectId, bindingName, resourceId, createdAt)
       VALUES ('${PROJECT_ID}', 'QUEUE', '9e32b731-0000-4000-8000-000000000000', ${now})`,
    );
  }
  function withEntry(id: string, value = 2) {
    testEnv.db.db.exec(`UPDATE deployment SET scheduledEntry = ${value} WHERE id = '${id}'`);
  }

  test("promote registers it when the deployment carries the entry", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment(PREVIOUS_DEPLOY, "active", 2);
    bindQueue();
    withEntry(PREVIOUS_DEPLOY);

    const res = await req("POST", `/projects/${PROJECT_ID}/deployments/${PREVIOUS_DEPLOY}/promote`);
    expect(res.status).toBe(200);
    expect(ensureQueueConsumer).toHaveBeenCalledTimes(1);
    expect(ensureQueueConsumer.mock.calls[0][1]).toBe("cf-queue-1");
  });

  test("rollback registers it when the target carries the entry", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment(PREVIOUS_DEPLOY, "active", 2);
    bindQueue();
    withEntry(PREVIOUS_DEPLOY);

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {
      deploymentId: PREVIOUS_DEPLOY,
    });
    expect(res.status).toBe(200);
    expect(ensureQueueConsumer).toHaveBeenCalledTimes(1);
    expect(ensureQueueConsumer.mock.calls[0][1]).toBe("cf-queue-1");
  });

  test("a cron-only deployment (entry without the queue) registers nothing", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment(PREVIOUS_DEPLOY, "active", 2);
    bindQueue();
    withEntry(PREVIOUS_DEPLOY, 1);

    const res = await req("POST", `/projects/${PROJECT_ID}/rollback`, {
      deploymentId: PREVIOUS_DEPLOY,
    });
    expect(res.status).toBe(200);
    expect(ensureQueueConsumer).not.toHaveBeenCalled();
  });

  test("a deployment without the entry registers nothing", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment(PREVIOUS_DEPLOY, "active", 2);
    bindQueue();

    const res = await req("POST", `/projects/${PROJECT_ID}/deployments/${PREVIOUS_DEPLOY}/promote`);
    expect(res.status).toBe(200);
    expect(ensureQueueConsumer).not.toHaveBeenCalled();
  });

  test("a project without a queue registers nothing", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment(PREVIOUS_DEPLOY, "active", 2);
    withEntry(PREVIOUS_DEPLOY);

    const res = await req("POST", `/projects/${PROJECT_ID}/deployments/${PREVIOUS_DEPLOY}/promote`);
    expect(res.status).toBe(200);
    expect(ensureQueueConsumer).not.toHaveBeenCalled();
  });

  test("a registration failure still moves production", async () => {
    setupProject();
    setupDeployment(CURRENT_DEPLOY, "active", 1);
    setupDeployment(PREVIOUS_DEPLOY, "active", 2);
    bindQueue();
    withEntry(PREVIOUS_DEPLOY);
    ensureQueueConsumer.mockRejectedValue(new Error("CF API error"));

    const res = await req("POST", `/projects/${PROJECT_ID}/deployments/${PREVIOUS_DEPLOY}/promote`);
    expect(res.status).toBe(200);
    const project = testEnv.db.db
      .prepare("SELECT productionDeploymentId FROM project WHERE id = ?")
      .get(PROJECT_ID) as { productionDeploymentId: string };
    expect(project.productionDeploymentId).toBe(PREVIOUS_DEPLOY);
  });
});
