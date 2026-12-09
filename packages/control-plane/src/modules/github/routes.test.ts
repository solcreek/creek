import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types.js";
import type { AuthUser, TenantContext } from "../tenant/types.js";
import { github } from "./routes.js";
import {
  createLocalTestEnv,
  seedTestData,
  seedProject,
  type LocalTestEnv,
} from "../../local/test-env.js";
import { TEST_USER, TEST_TEAM } from "../../test-helpers.js";

// Mock the external collaborators so we can assert on the synthesized
// PushPayload without actually calling GitHub, remote-builder, or runDeployJob.
vi.mock("./api.js", () => ({
  exchangeInstallationToken: vi.fn().mockResolvedValue("mock-installation-token"),
  exchangeUserOAuthCode: vi.fn().mockResolvedValue(null),
  getAppInstallation: vi.fn().mockResolvedValue(null),
  getAuthenticatedGitHubUserId: vi.fn().mockResolvedValue(null),
  getRepoInstallationId: vi.fn().mockResolvedValue(123),
  isGitHubOrgAdmin: vi.fn().mockResolvedValue(false),
  userHasInstallationAccess: vi.fn().mockResolvedValue(null),
  getLatestCommit: vi.fn(),
  getRepoInfo: vi.fn().mockResolvedValue({ id: 987654321, defaultBranch: "main" }),
  listInstallationRepos: vi.fn().mockResolvedValue([]),
  createCommitStatus: vi.fn().mockResolvedValue(undefined),
  createOrUpdatePRComment: vi.fn().mockResolvedValue(undefined),
  formatPreviewComment: vi.fn().mockReturnValue("preview comment"),
}));

vi.mock("./handlers.js", () => ({
  handlePush: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./scan.js", () => ({
  scanRepo: vi.fn().mockResolvedValue({
    framework: null,
    configType: null,
    bindings: [],
    envHints: [],
    deployable: false,
  }),
}));

// Build a wrapper app that injects the tenant middleware context
// (user/teamId/teamSlug) that the github routes expect, matching how
// tenantMiddleware runs in production.
function buildApp(
  _env: Env,
  opts: { role?: string; userId?: string; teamId?: string; teamSlug?: string } = {},
) {
  type GitHubEnv = {
    Bindings: Env;
    Variables: TenantContext;
  };
  const app = new Hono<GitHubEnv>();
  // Surface errors as JSON with full stack so assertions against non-2xx
  // responses get the real failure instead of a generic 500.
  app.onError((err, c) => {
    console.error("[test app onError]", err);
    return c.json({ error: "test_error", message: err.message, stack: err.stack }, 500);
  });
  app.use("*", async (c, next) => {
    const user: AuthUser = { ...TEST_USER, id: opts.userId ?? TEST_USER.id };
    c.set("user", user);
    c.set("teamId", opts.teamId ?? TEST_TEAM.id);
    c.set("teamSlug", opts.teamSlug ?? TEST_TEAM.slug);
    c.set("memberRole", opts.role ?? "owner");
    return next();
  });
  app.route("/github", github);
  return app;
}

// Hono's app.request() requires an ExecutionContext for c.executionCtx.waitUntil
// to work. Minimal stub that just swallows the promises.
const mockExecutionCtx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let testEnv: LocalTestEnv;
let app: ReturnType<typeof buildApp>;

beforeEach(async () => {
  vi.clearAllMocks();
  testEnv = createLocalTestEnv();
  seedTestData(testEnv);
  app = buildApp(testEnv.env);
});

afterEach(() => {
  testEnv.cleanup();
});

describe("POST /github/deploy-latest", () => {
  test("returns 400 when projectId is missing", async () => {
    const res = await app.request(
      "/github/deploy-latest",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("validation");
  });

  test("returns 404 when project does not exist", async () => {
    const res = await app.request(
      "/github/deploy-latest",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: "nope" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("not_found");
    expect(body.message).toBe("Project not found");
  });

  test("returns 404 when project has no github_connection", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });

    const res = await app.request(
      "/github/deploy-latest",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: "proj-1" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("not_found");
    expect(body.message).toContain("no GitHub connection");
  });

  test("returns 404 when GitHub has no commit on production branch", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });
    seedGithubInstallation(12345, TEST_TEAM.id);
    seedGithubConnection("proj-1", {
      installationId: 12345,
      repoOwner: "myorg",
      repoName: "my-app",
      productionBranch: "main",
    });

    const { getLatestCommit } = await import("./api.js");
    (getLatestCommit as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);

    const res = await app.request(
      "/github/deploy-latest",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: "proj-1" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("not_found");
    expect(body.message).toContain("main");
  });

  test("happy path: dispatches handlePush with synthesized payload", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });
    seedGithubInstallation(12345, TEST_TEAM.id);
    seedGithubConnection("proj-1", {
      installationId: 12345,
      repoOwner: "myorg",
      repoName: "my-app",
      productionBranch: "main",
    });

    const { getLatestCommit } = await import("./api.js");
    (getLatestCommit as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      sha: "abc123def456",
      message: "feat: ship it",
    });

    const { handlePush } = await import("./handlers.js");

    const res = await app.request(
      "/github/deploy-latest",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: "proj-1" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; commitSha: string; branch: string };
    expect(body).toEqual({ ok: true, commitSha: "abc123def456", branch: "main" });

    expect(handlePush).toHaveBeenCalledTimes(1);
    const [, payload] = (handlePush as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(payload).toEqual({
      ref: "refs/heads/main",
      after: "abc123def456",
      head_commit: { message: "feat: ship it" },
      repository: {
        owner: { login: "myorg" },
        name: "my-app",
        clone_url: "https://github.com/myorg/my-app.git",
      },
      installation: { id: 12345 },
    });
  });

  test("accepts project slug and resolves it to the UUID before connection lookup", async () => {
    seedProject(testEnv, "my-app", { id: "proj-uuid-xyz" });
    seedGithubInstallation(999, TEST_TEAM.id);
    seedGithubConnection("proj-uuid-xyz", {
      installationId: 999,
      repoOwner: "linyiru",
      repoName: "my-app",
      productionBranch: "main",
    });

    const { getLatestCommit } = await import("./api.js");
    (getLatestCommit as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      sha: "sha123",
      message: "chore: bump",
    });

    const res = await app.request(
      "/github/deploy-latest",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: "my-app" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  test("returns 404 when connection installation is not owned by caller's team", async () => {
    seedOtherTeam("other-team", "other-team");
    seedProject(testEnv, "my-app", { id: "proj-1" });
    seedGithubInstallation(777, "other-team");
    seedGithubConnection("proj-1", {
      installationId: 777,
      repoOwner: "other-org",
      repoName: "other-app",
      productionBranch: "main",
    });

    const { exchangeInstallationToken } = await import("./api.js");

    const res = await app.request(
      "/github/deploy-latest",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: "proj-1" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(404);
    expect(exchangeInstallationToken).not.toHaveBeenCalled();
  });
});

describe("GET /github/connections/by-project/:projectId", () => {
  test("returns 404 when project does not exist", async () => {
    const res = await app.request(
      "/github/connections/by-project/nope",
      { method: "GET" },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not_found");
  });

  test("returns { connection: null } when project has no connection", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });

    const res = await app.request(
      "/github/connections/by-project/proj-1",
      { method: "GET" },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { connection: unknown };
    expect(body.connection).toBeNull();
  });

  test("returns the connection row when it exists", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });
    seedGithubConnection("proj-1", {
      id: "conn-1",
      installationId: 12345,
      repoOwner: "linyiru",
      repoName: "subs-landing-page",
      productionBranch: "main",
    });

    const res = await app.request(
      "/github/connections/by-project/proj-1",
      { method: "GET" },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      connection: {
        id: string;
        repoOwner: string;
        repoName: string;
        productionBranch: string;
      } | null;
    };
    expect(body.connection).not.toBeNull();
    expect(body.connection!.id).toBe("conn-1");
    expect(body.connection!.repoOwner).toBe("linyiru");
    expect(body.connection!.repoName).toBe("subs-landing-page");
    expect(body.connection!.productionBranch).toBe("main");
  });

  test("accepts project slug (matches dashboard /projects/:slug route)", async () => {
    seedProject(testEnv, "subs-landing-page", { id: "proj-uuid" });
    seedGithubConnection("proj-uuid", {
      id: "conn-slug",
      installationId: 1,
      repoOwner: "linyiru",
      repoName: "subs-landing-page",
      productionBranch: "main",
    });

    const res = await app.request(
      "/github/connections/by-project/subs-landing-page",
      { method: "GET" },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { connection: { id: string } | null };
    expect(body.connection?.id).toBe("conn-slug");
  });
});

describe("POST /github/connect", () => {
  test("returns 400 when required fields are missing", async () => {
    const res = await app.request(
      "/github/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: "proj-1" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("validation");
  });

  test("returns 404 when project is not owned by caller's team", async () => {
    // No project seeded -> not found
    const res = await app.request(
      "/github/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-nope",
          installationId: 123,
          repoOwner: "linyiru",
          repoName: "test-repo",
        }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not_found");
  });

  test("returns 409 when project already has a github_connection", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });
    seedGithubInstallation(123, TEST_TEAM.id);
    seedGithubConnection("proj-1", {
      id: "existing-conn",
      installationId: 999,
      repoOwner: "linyiru",
      repoName: "other-repo",
      productionBranch: "main",
    });

    const res = await app.request(
      "/github/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          installationId: 123,
          repoOwner: "linyiru",
          repoName: "test-repo",
        }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("conflict");
    expect(body.message).toContain("already has a GitHub connection");
  });

  test("returns 409 when the target repo is already connected to another project", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });
    seedGithubInstallation(123, TEST_TEAM.id);
    // Another project owns the target repo
    seedProject(testEnv, "other-app", { id: "other-proj" });
    seedGithubConnection("other-proj", {
      installationId: 999,
      repoOwner: "linyiru",
      repoName: "shared-repo",
      productionBranch: "main",
    });

    const res = await app.request(
      "/github/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          installationId: 123,
          repoOwner: "linyiru",
          repoName: "shared-repo",
        }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("conflict");
    expect(body.message).toContain("already connected");
  });

  test("returns 404 when installation is owned by another team", async () => {
    seedOtherTeam("other-team", "other-team");
    seedProject(testEnv, "my-app", { id: "proj-1" });
    seedGithubInstallation(555, "other-team");

    const { exchangeInstallationToken } = await import("./api.js");

    const res = await app.request(
      "/github/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          installationId: 555,
          repoOwner: "other-org",
          repoName: "other-repo",
        }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(404);
    expect(exchangeInstallationToken).not.toHaveBeenCalled();
  });

  test("returns 404 when installation is unclaimed", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });
    seedGithubInstallation(556, null);

    const { exchangeInstallationToken } = await import("./api.js");

    const res = await app.request(
      "/github/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          installationId: 556,
          repoOwner: "unclaimed-org",
          repoName: "repo",
        }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(404);
    expect(exchangeInstallationToken).not.toHaveBeenCalled();
  });

  test("returns 404 when installation does not exist", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });

    const { exchangeInstallationToken } = await import("./api.js");

    const res = await app.request(
      "/github/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          installationId: 999999,
          repoOwner: "missing-org",
          repoName: "repo",
        }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(404);
    expect(exchangeInstallationToken).not.toHaveBeenCalled();
  });

  test("returns 404 when repository is not covered by the installation", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });
    seedGithubInstallation(123, TEST_TEAM.id);

    const { getRepoInstallationId, exchangeInstallationToken } = await import("./api.js");
    (getRepoInstallationId as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(888);

    const mismatchRes = await app.request(
      "/github/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          installationId: 123,
          repoOwner: "other-org",
          repoName: "other-repo",
        }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(mismatchRes.status).toBe(404);
    expect(exchangeInstallationToken).not.toHaveBeenCalled();

    (getRepoInstallationId as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    const missingRes = await app.request(
      "/github/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          installationId: 123,
          repoOwner: "other-org",
          repoName: "other-repo",
        }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(missingRes.status).toBe(404);
    expect(exchangeInstallationToken).not.toHaveBeenCalled();
  });

  test("happy path: inserts connection row with repoId and updates project.githubRepo", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });
    seedGithubInstallation(123, TEST_TEAM.id);

    const res = await app.request(
      "/github/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          installationId: 123,
          repoOwner: "linyiru",
          repoName: "my-app",
          productionBranch: "dev",
        }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as { ok: boolean; connectionId: string; repoId: number | null };
    expect(body.ok).toBe(true);
    expect(body.connectionId).toBeTruthy();
    // repoId comes from the mocked getRepoInfo
    expect(body.repoId).toBe(987654321);

    // Verify DB: github_connection row
    const conn = testEnv.db.db
      .prepare("SELECT * FROM github_connection WHERE projectId = 'proj-1'")
      .get() as any;
    expect(conn).toBeDefined();
    expect(conn.installationId).toBe(123);
    expect(conn.repoId).toBe(987654321);
    expect(conn.repoOwner).toBe("linyiru");
    expect(conn.repoName).toBe("my-app");
    expect(conn.productionBranch).toBe("dev");

    // Verify DB: project.githubRepo updated, and the project's production
    // branch follows the connection's (API deploys and API key scope checks
    // read the project; GitHub deploys read the connection).
    const proj = testEnv.db.db
      .prepare("SELECT githubRepo, productionBranch FROM project WHERE id = 'proj-1'")
      .get() as any;
    expect(proj.githubRepo).toBe("linyiru/my-app");
    expect(proj.productionBranch).toBe("dev");
  });

  test("still creates connection when getRepoInfo fails (repoId = null)", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });
    seedGithubInstallation(123, TEST_TEAM.id);

    const { getRepoInfo } = await import("./api.js");
    (getRepoInfo as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);

    const res = await app.request(
      "/github/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          installationId: 123,
          repoOwner: "linyiru",
          repoName: "my-app",
        }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as { repoId: number | null };
    expect(body.repoId).toBeNull();

    const conn = testEnv.db.db
      .prepare("SELECT repoId FROM github_connection WHERE projectId = 'proj-1'")
      .get() as any;
    expect(conn.repoId).toBeNull();
  });
});

describe("DELETE /github/connections/:id", () => {
  test("returns 404 when the connection does not belong to the caller's team", async () => {
    // No connection seeded -> not found
    const res = await app.request(
      "/github/connections/conn-nope",
      { method: "DELETE" },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not_found");
  });

  test("deletes the connection and clears project.githubRepo when owned", async () => {
    seedProject(testEnv, "my-app", { id: "proj-1" });
    // Set githubRepo so we can verify it gets cleared
    testEnv.db.db
      .prepare("UPDATE project SET githubRepo = ? WHERE id = ?")
      .run("linyiru/my-app", "proj-1");
    seedGithubConnection("proj-1", {
      id: "conn-1",
      installationId: 123,
      repoOwner: "linyiru",
      repoName: "my-app",
      productionBranch: "main",
    });

    const res = await app.request(
      "/github/connections/conn-1",
      { method: "DELETE" },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);

    // Connection deleted
    const conn = testEnv.db.db.prepare("SELECT * FROM github_connection WHERE id = 'conn-1'").get();
    expect(conn).toBeUndefined();

    // githubRepo cleared
    const proj = testEnv.db.db
      .prepare("SELECT githubRepo FROM project WHERE id = 'proj-1'")
      .get() as any;
    expect(proj.githubRepo).toBeNull();
  });
});

describe("POST /github/installations/state and /claim", () => {
  test("POST /github/installations/state issues a state token, preserves safe returnTo, and sweeps expired rows", async () => {
    const expiredAt = Date.now() - 5000;
    testEnv.db.db
      .prepare(
        `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt)
         VALUES ('github-install-sender:999', 'github-install-sender', '{"senderId":"1"}', ?, ?, ?)`,
      )
      .run(expiredAt, expiredAt, expiredAt);

    const res = await app.request(
      "/github/installations/state",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ returnTo: "/projects/my-app/settings" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as { state: string; installUrl: string };
    expect(body.state).toBeTruthy();
    expect(body.installUrl).toContain("https://github.com/apps/creek-deploy/installations/new");
    expect(body.installUrl).toContain(`state=${encodeURIComponent(body.state)}`);

    const row = testEnv.db.db
      .prepare("SELECT * FROM verification WHERE id = ? AND identifier = 'github-install-state'")
      .get(body.state) as { value: string; expiresAt: number } | undefined;
    expect(row).toBeDefined();
    expect(JSON.parse(row!.value)).toEqual({
      userId: TEST_USER.id,
      teamId: TEST_TEAM.id,
      returnTo: "/projects/my-app/settings",
    });
    expect(row!.expiresAt).toBeGreaterThan(Date.now());

    // Expired sender row was swept
    const expiredSender = testEnv.db.db
      .prepare("SELECT id FROM verification WHERE id = 'github-install-sender:999'")
      .get();
    expect(expiredSender).toBeUndefined();

    // Invalid returnTo is normalized to null
    const unsafeRes = await app.request(
      "/github/installations/state",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ returnTo: "//example.com/elsewhere" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(unsafeRes.status).toBe(201);
    const unsafeBody = (await unsafeRes.json()) as { state: string };
    const unsafeRow = testEnv.db.db
      .prepare("SELECT value FROM verification WHERE id = ?")
      .get(unsafeBody.state) as { value: string };
    expect(JSON.parse(unsafeRow.value).returnTo).toBeNull();
  });

  test("POST /claim rejects missing state with 400", async () => {
    seedGithubInstallation(42, null);

    const res = await app.request(
      "/github/installations/42/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
      testEnv.env,
      mockExecutionCtx,
    );

    expect(res.status).toBe(400);
  });

  test("POST /claim rejects unknown, expired, or mismatched state with 403", async () => {
    seedGithubInstallation(42, null);

    const unknownRes = await app.request(
      "/github/installations/42/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "does-not-exist" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(unknownRes.status).toBe(403);

    seedInstallState("expired-state", TEST_USER.id, TEST_TEAM.id, Date.now() - 1000);
    const expiredRes = await app.request(
      "/github/installations/42/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "expired-state" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(expiredRes.status).toBe(403);

    seedInstallState("other-user-state", "other-user", TEST_TEAM.id, Date.now() + 60_000);
    const wrongUserRes = await app.request(
      "/github/installations/42/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "other-user-state" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(wrongUserRes.status).toBe(403);
  });

  test("POST /claim rejects when caller lacks GitHub installation ownership proof", async () => {
    seedGithubInstallation(42, null);
    seedInstallState("valid-state", TEST_USER.id, TEST_TEAM.id, Date.now() + 60_000);

    // Caller has no linked GitHub account and no OAuth code
    const noLinkRes = await app.request(
      "/github/installations/42/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "valid-state" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(noLinkRes.status).toBe(403);
    const noLinkBody = (await noLinkRes.json()) as { error: string };
    expect(noLinkBody.error).toBe("github_account_required");

    // Caller has a different GitHub account than the installation owner
    seedGithubAccount(TEST_USER.id, "11111");
    const { getAppInstallation } = await import("./api.js");
    (getAppInstallation as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 42,
      account: { id: 22222, login: "other-user", type: "User" },
    });

    const mismatchRes = await app.request(
      "/github/installations/42/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "valid-state" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(mismatchRes.status).toBe(403);

    // Still unclaimed in DB
    const row = testEnv.db.db
      .prepare("SELECT organizationId FROM github_installation WHERE id = 42")
      .get() as { organizationId: string | null };
    expect(row.organizationId).toBeNull();
  });

  test("POST /claim binds User installation when linked GitHub account matches and consumes state", async () => {
    seedGithubInstallation(42, null);
    seedInstallState("valid-state", TEST_USER.id, TEST_TEAM.id, Date.now() + 60_000);
    seedGithubAccount(TEST_USER.id, "123456");

    const { getAppInstallation } = await import("./api.js");
    (getAppInstallation as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 42,
      account: { id: 123456, login: "owner-user", type: "User" },
    });

    const res = await app.request(
      "/github/installations/42/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "valid-state" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(res.status).toBe(200);

    const row = testEnv.db.db
      .prepare("SELECT organizationId FROM github_installation WHERE id = 42")
      .get() as { organizationId: string | null };
    expect(row.organizationId).toBe(TEST_TEAM.id);

    // Single-use state cannot be reused on another installation
    seedGithubInstallation(43, null);
    const reuseRes = await app.request(
      "/github/installations/43/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "valid-state" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(reuseRes.status).toBe(403);
  });

  test("POST /claim checks webhook sender for Organization installations", async () => {
    seedGithubInstallation(44, null, "Organization", "acme-org");
    seedInstallState("org-state", TEST_USER.id, TEST_TEAM.id, Date.now() + 60_000);
    seedGithubAccount(TEST_USER.id, "9001");

    const { getAppInstallation } = await import("./api.js");
    (getAppInstallation as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 44,
      account: { id: 500, login: "acme-org", type: "Organization" },
    });

    // Missing sender row -> 403
    const noSenderRes = await app.request(
      "/github/installations/44/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "org-state" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(noSenderRes.status).toBe(403);

    // Matching sender row -> 200
    const now = Date.now();
    testEnv.db.db
      .prepare(
        `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt)
         VALUES ('github-install-sender:44', 'github-install-sender', ?, ?, ?, ?)`,
      )
      .run(JSON.stringify({ senderId: "9001" }), now + 60_000, now, now);

    const okRes = await app.request(
      "/github/installations/44/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "org-state" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(okRes.status).toBe(200);
  });

  test("POST /claim verifies OAuth code and requires org admin or installer match for Organization installs", async () => {
    seedGithubInstallation(45, null);
    seedInstallState("oauth-state", TEST_USER.id, TEST_TEAM.id, Date.now() + 60_000);

    testEnv.env.GITHUB_APP_CLIENT_ID = "app-client-id";
    testEnv.env.GITHUB_APP_CLIENT_SECRET = "app-client-secret";

    const {
      exchangeUserOAuthCode,
      userHasInstallationAccess,
      getAuthenticatedGitHubUserId,
      isGitHubOrgAdmin,
    } = await import("./api.js");
    (exchangeUserOAuthCode as unknown as ReturnType<typeof vi.fn>).mockResolvedValue("ghu_token");
    (userHasInstallationAccess as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);

    const deniedRes = await app.request(
      "/github/installations/45/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "oauth-state", code: "oauth-code-1" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(deniedRes.status).toBe(403);

    // Organization installation: plain repo member (not admin, not installer) is denied
    seedGithubInstallation(46, null, "Organization", "acme-org");
    seedInstallState("org-oauth-state", TEST_USER.id, TEST_TEAM.id, Date.now() + 60_000);
    (userHasInstallationAccess as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 46,
      account: { id: 500, login: "acme-org", type: "Organization" },
    });
    (getAuthenticatedGitHubUserId as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      "12345",
    );
    (isGitHubOrgAdmin as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(false);

    const orgMemberRes = await app.request(
      "/github/installations/46/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "org-oauth-state", code: "oauth-code-2" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(orgMemberRes.status).toBe(403);

    // Organization admin succeeds
    (userHasInstallationAccess as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 46,
      account: { id: 500, login: "acme-org", type: "Organization" },
    });
    (getAuthenticatedGitHubUserId as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      "12345",
    );
    (isGitHubOrgAdmin as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);

    const orgAdminRes = await app.request(
      "/github/installations/46/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "org-oauth-state", code: "oauth-code-3" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(orgAdminRes.status).toBe(200);

    // Personal (User) installation denies non-owner collaborator
    (userHasInstallationAccess as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 45,
      account: { id: 123456, login: "owner-user", type: "User" },
    });
    (getAuthenticatedGitHubUserId as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      "999999",
    );
    const userMismatchRes = await app.request(
      "/github/installations/45/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "oauth-state", code: "oauth-code-4" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(userMismatchRes.status).toBe(403);

    // Personal (User) installation succeeds when GitHub user matches installation owner
    (userHasInstallationAccess as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 45,
      account: { id: 123456, login: "owner-user", type: "User" },
    });
    (getAuthenticatedGitHubUserId as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      "123456",
    );
    const okRes = await app.request(
      "/github/installations/45/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "oauth-state", code: "oauth-code-5" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(okRes.status).toBe(200);
  });

  test("POST /claim falls back to linked GitHub account when OAuth code exchange returns null", async () => {
    seedGithubInstallation(47, null);
    seedInstallState("fallback-state", TEST_USER.id, TEST_TEAM.id, Date.now() + 60_000);
    seedGithubAccount(TEST_USER.id, "123456");

    testEnv.env.GITHUB_APP_CLIENT_ID = "app-client-id";
    testEnv.env.GITHUB_APP_CLIENT_SECRET = "app-client-secret";

    const { exchangeUserOAuthCode, getAppInstallation } = await import("./api.js");
    (exchangeUserOAuthCode as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    (getAppInstallation as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 47,
      account: { id: 123456, login: "owner-user", type: "User" },
    });

    const res = await app.request(
      "/github/installations/47/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "fallback-state", code: "expired-code" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(res.status).toBe(200);
  });
});

describe("GitHub route permissions", () => {
  test("team member is denied management routes and allowed read/deploy routes", async () => {
    const memberApp = buildApp(testEnv.env, { role: "member" });
    seedProject(testEnv, "my-app", { id: "proj-1" });
    seedGithubInstallation(123, TEST_TEAM.id);
    seedGithubConnection("proj-1", {
      id: "conn-1",
      installationId: 123,
      repoOwner: "linyiru",
      repoName: "my-app",
      productionBranch: "main",
    });

    const stateRes = await memberApp.request(
      "/github/installations/state",
      { method: "POST" },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(stateRes.status).toBe(403);

    const claimRes = await memberApp.request(
      "/github/installations/123/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "s" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(claimRes.status).toBe(403);

    const connectRes = await memberApp.request(
      "/github/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          installationId: 123,
          repoOwner: "linyiru",
          repoName: "another",
        }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(connectRes.status).toBe(403);

    const deleteRes = await memberApp.request(
      "/github/connections/conn-1",
      { method: "DELETE" },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(deleteRes.status).toBe(403);

    const scanRes = await memberApp.request(
      "/github/scan/linyiru/my-app",
      { method: "POST" },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(scanRes.status).toBe(403);

    // Allowed for member: list installations, list connections, deploy-latest
    const listInstRes = await memberApp.request(
      "/github/installations",
      { method: "GET" },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(listInstRes.status).toBe(200);

    const listConnRes = await memberApp.request(
      "/github/connections",
      { method: "GET" },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(listConnRes.status).toBe(200);

    const { getLatestCommit } = await import("./api.js");
    (getLatestCommit as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      sha: "def456",
      message: "deploy",
    });
    const deployRes = await memberApp.request(
      "/github/deploy-latest",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: "proj-1" }),
      },
      testEnv.env,
      mockExecutionCtx,
    );
    expect(deployRes.status).toBe(200);
  });
});

function seedOtherTeam(id: string, slug: string) {
  testEnv.db.db
    .prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
    .run(id, slug, slug, Date.now());
}

function seedGithubInstallation(
  id: number,
  organizationId: string | null,
  accountType = "User",
  accountLogin = "linyiru",
) {
  const now = Date.now();
  testEnv.db.db
    .prepare(
      `INSERT OR REPLACE INTO github_installation (id, accountLogin, accountType, organizationId, appId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, 999, ?, ?)`,
    )
    .run(id, accountLogin, accountType, organizationId, now, now);
}

function seedInstallState(state: string, userId: string, teamId: string, expiresAt: number) {
  const now = Date.now();
  testEnv.db.db
    .prepare(
      `INSERT OR REPLACE INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt)
       VALUES (?, 'github-install-state', ?, ?, ?, ?)`,
    )
    .run(state, JSON.stringify({ userId, teamId }), expiresAt, now, now);
}

function seedGithubAccount(userId: string, accountId: string) {
  const now = Date.now();
  testEnv.db.db
    .prepare(
      `INSERT OR REPLACE INTO account (id, userId, accountId, providerId, createdAt, updatedAt)
       VALUES (?, ?, ?, 'github', ?, ?)`,
    )
    .run(`acc-${userId}`, userId, accountId, now, now);
}

/**
 * Helper: seed a github_connection row.
 */
function seedGithubConnection(
  projectId: string,
  opts: {
    id?: string;
    installationId: number;
    repoOwner: string;
    repoName: string;
    productionBranch: string;
  },
) {
  const id = opts.id ?? crypto.randomUUID();
  const now = Date.now();
  testEnv.db.db
    .prepare(
      `INSERT INTO github_connection (id, projectId, installationId, repoOwner, repoName, productionBranch, autoDeployEnabled, previewEnabled, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)`,
    )
    .run(
      id,
      projectId,
      opts.installationId,
      opts.repoOwner,
      opts.repoName,
      opts.productionBranch,
      now,
    );
}
