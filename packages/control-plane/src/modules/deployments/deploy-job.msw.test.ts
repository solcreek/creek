import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { gunzipSync } from "node:zlib";
import {
  createLocalTestEnv,
  seedTestData,
  seedProject,
  type LocalTestEnv,
} from "../../local/test-env.js";
import {
  runDeployJob,
  withDeployHeartbeat,
  consumeDeployJobBatch,
  serverFileKey,
} from "./deploy-job.js";
import {
  buildR2Key,
  deployStageLogKey,
  readLogLines,
  storeBuildLog,
} from "../build-logs/storage.js";
import type { BuildLogLine } from "../build-logs/types.js";

// Integration: drives the full async deploy pipeline (read R2 bundle ->
// provision -> deploy to WfP -> status) against a real test DB + R2, with
// MSW mocking every Cloudflare API call. Asserts the status orchestration
// (active on success, failed + failedStep on a CF error) that nothing else
// covers. Fabricated IDs only.
const NS =
  "https://api.cloudflare.com/client/v4/accounts/:acc/workers/dispatch/namespaces/:ns/scripts/:name";

// Captured body of every observability settings PATCH, across all tests. A
// default handler (below) keeps the call satisfied everywhere; the dedicated
// observability test asserts on it. Reset per-test.
let settingsPatches: Array<Record<string, unknown>> = [];

const server = setupServer(
  // The post-upload observability enablement fires on every successful deploy;
  // handle it by default so it doesn't trip onUnhandledRequest across tests.
  http.patch(`${NS}/settings`, async ({ request }) => {
    const fd = await (request as unknown as { formData(): Promise<FormData> }).formData();
    settingsPatches.push(JSON.parse(await (fd.get("settings") as unknown as File).text()));
    return HttpResponse.json({ success: true, result: {}, errors: [] });
  }),
);
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  settingsPatches = [];
  server.resetHandlers();
});
afterAll(() => server.close());

let testEnv: LocalTestEnv;
beforeEach(() => {
  testEnv = createLocalTestEnv();
  seedTestData(testEnv);
  seedProject(testEnv, "myapp", { id: "proj-myapp" });
  // A pending deployment row for runDeployJob to drive to a terminal state.
  testEnv.db.db.exec(
    `INSERT INTO deployment (id, projectId, version, status, triggerType, createdAt, updatedAt)
     VALUES ('dep-1', 'proj-myapp', 1, 'pending', 'api', ${Date.now()}, ${Date.now()})`,
  );
  // Token must be set or deployWithAssets short-circuits (local-dev mode).
  testEnv.env.CLOUDFLARE_API_TOKEN = "test-token";
});
afterEach(() => testEnv.cleanup());

async function stageBundle(extraAssets: Record<string, string> = {}) {
  const bundle = {
    manifest: { assets: ["index.html"], hasWorker: false, entrypoint: null, renderMode: "spa" },
    assets: { "index.html": btoa("<html>hi</html>"), ...extraAssets },
  };
  await testEnv.env.ASSETS.put("bundles/dep-1.json", JSON.stringify(bundle));
}

const input = {
  deploymentId: "dep-1",
  projectId: "proj-myapp",
  projectSlug: "myapp",
  teamId: "team-1",
  teamSlug: "team",
  plan: "free",
  branch: null,
  productionBranch: "main",
  framework: null,
};

function deploymentRow() {
  return testEnv.db.db
    .prepare("SELECT status, failedStep, errorMessage FROM deployment WHERE id = 'dep-1'")
    .get() as {
    status: string;
    failedStep: string | null;
    errorMessage: string | null;
  };
}

function buildLogRow() {
  return testEnv.db.db
    .prepare(
      "SELECT status, lines, errorCode, errorStep, r2Key, bytes FROM build_log WHERE deploymentId = 'dep-1'",
    )
    .get() as
    | {
        status: string;
        lines: number;
        errorCode: string | null;
        errorStep: string | null;
        r2Key: string;
        bytes: number;
      }
    | undefined;
}

/** Fetch + gunzip the stored ndjson log and parse its lines. */
async function readLogEntries(): Promise<BuildLogLine[]> {
  const key = buildR2Key("team", "myapp", "dep-1");
  const obj = await testEnv.env.LOGS_BUCKET!.get(key);
  if (!obj) return [];
  const gz = Buffer.from(await obj.arrayBuffer());
  const ndjson = gunzipSync(gz).toString("utf-8");
  return ndjson
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as BuildLogLine);
}

describe("runDeployJob (integration via MSW)", () => {
  it("marks the deployment active after a successful WfP deploy", async () => {
    let scriptPut = false;
    server.use(
      // asset upload session: no buckets => nothing to upload
      http.post(`${NS}/assets-upload-session`, () =>
        HttpResponse.json({
          success: true,
          result: { jwt: "session-jwt", buckets: [] },
          errors: [],
        }),
      ),
      // worker script upload
      http.put(NS, () => {
        scriptPut = true;
        return HttpResponse.json({ success: true, result: { id: "script" }, errors: [] });
      }),
    );

    await stageBundle();
    await runDeployJob(testEnv.env, input);

    expect(scriptPut).toBe(true);
    expect(deploymentRow().status).toBe("active");
  });

  // formal/production-serving finding 4 (failures-active): once the activation
  // batch commits, the deployment is production and served; a later failure
  // must not mark it failed.
  it("keeps a production deployment active when its manifest cannot be stored", async () => {
    server.use(
      http.post(`${NS}/assets-upload-session`, () =>
        HttpResponse.json({ success: true, result: { jwt: "j", buckets: [] }, errors: [] }),
      ),
      http.put(NS, () =>
        HttpResponse.json({ success: true, result: { id: "script" }, errors: [] }),
      ),
    );
    await stageBundle();
    const assets = testEnv.env.ASSETS as unknown as {
      put: (key: string, ...rest: unknown[]) => Promise<unknown>;
    };
    const realPut = assets.put.bind(assets);
    assets.put = async (key: string, ...rest: unknown[]) => {
      if (key.endsWith("dep-1/_manifest.json")) throw new Error("R2: simulated");
      return realPut(key, ...rest);
    };

    await runDeployJob(testEnv.env, input);

    expect(deploymentRow()).toEqual({ status: "active", failedStep: null, errorMessage: null });
    const project = testEnv.db.db
      .prepare("SELECT productionDeploymentId FROM project WHERE id = 'proj-myapp'")
      .get() as { productionDeploymentId: string };
    expect(project.productionDeploymentId).toBe("dep-1");
    expect(buildLogRow()?.status).toBe("success");
    const lines = await readLogEntries();
    expect(
      lines.some((l) => l.level === "warn" && l.msg.includes("manifest could not be stored")),
    ).toBe(true);
  });

  it("leaves local configuration out of the upload manifest", async () => {
    const manifests: string[][] = [];
    server.use(
      http.post(`${NS}/assets-upload-session`, async ({ request }) => {
        const { manifest } = (await request.json()) as { manifest: Record<string, unknown> };
        manifests.push(Object.keys(manifest));
        return HttpResponse.json({
          success: true,
          result: { jwt: "session-jwt", buckets: [] },
          errors: [],
        });
      }),
      http.put(NS, () =>
        HttpResponse.json({ success: true, result: { id: "script" }, errors: [] }),
      ),
    );

    await stageBundle({ ".dev.vars": btoa("A=1") });
    await runDeployJob(testEnv.env, input);

    expect(deploymentRow().status).toBe("active");
    expect(manifests.length).toBeGreaterThan(0);
    for (const manifest of manifests) expect(manifest).toEqual(["/index.html"]);
  });

  it("enables observability on the deployed tenant script (settings PATCH)", async () => {
    server.use(
      http.post(`${NS}/assets-upload-session`, () =>
        HttpResponse.json({
          success: true,
          result: { jwt: "session-jwt", buckets: [] },
          errors: [],
        }),
      ),
      http.put(NS, () =>
        HttpResponse.json({ success: true, result: { id: "script" }, errors: [] }),
      ),
    );

    await stageBundle();
    await runDeployJob(testEnv.env, input);

    expect(deploymentRow().status).toBe("active");
    // The production deploy path (control-plane's OWN deployScriptWithAssets)
    // must enable Workers Logs on the tenant script via the settings endpoint.
    // This exact call was missing from this copy — the deploy-core fix didn't
    // apply here — leaving tenant scripts unobservable. Locking it in ensures a
    // future divergence fails CI instead of silently shipping.
    // The pipeline deploys the tenant script (prod + alias), each of which must
    // enable observability — assert every settings PATCH turns it on.
    expect(settingsPatches.length).toBeGreaterThanOrEqual(1);
    expect(
      settingsPatches.every(
        (p) => (p.observability as { enabled?: boolean } | undefined)?.enabled === true,
      ),
    ).toBe(true);
  });

  it("records failed + failedStep when the WfP deploy errors", async () => {
    server.use(
      http.post(`${NS}/assets-upload-session`, () =>
        HttpResponse.json({
          success: true,
          result: { jwt: "session-jwt", buckets: [] },
          errors: [],
        }),
      ),
      http.put(NS, () =>
        HttpResponse.json({ success: false, errors: [{ code: 10000, message: "namespace boom" }] }),
      ),
    );

    await stageBundle();
    await runDeployJob(testEnv.env, input);

    const row = deploymentRow();
    expect(row.status).toBe("failed");
    expect(row.failedStep).toBe("deploying");
    expect(row.errorMessage).toContain("namespace boom");
  });

  it("reclaims R2 staging (bundle + server files) after a failed deploy", async () => {
    server.use(
      http.post(`${NS}/assets-upload-session`, () =>
        HttpResponse.json({ success: true, result: { jwt: "j", buckets: [] }, errors: [] }),
      ),
      http.put(NS, () =>
        HttpResponse.json({ success: false, errors: [{ code: 10000, message: "boom" }] }),
      ),
    );
    await stageBundle();
    // A leftover binary server file from the CLI's /serverfile upload — the
    // cleanup lists the prefix, so it's reclaimed even though this SPA bundle
    // doesn't reference it.
    await testEnv.env.ASSETS.put(
      "bundles/dep-1-server/worker.js",
      new TextEncoder().encode("stale-worker"),
    );

    await runDeployJob(testEnv.env, input);

    expect(deploymentRow().status).toBe("failed");
    expect(await testEnv.env.ASSETS.get("bundles/dep-1.json")).toBeNull();
    expect(await testEnv.env.ASSETS.get("bundles/dep-1-server/worker.js")).toBeNull();
  });

  it("a user-declared worker reaches WfP with an ASSETS binding and run_worker_first", async () => {
    // creek.toml [build] run_worker_first travels in the staged manifest and
    // must come out the other end as upload metadata (solcreek/creek#56).
    const metas: Array<{
      bindings: Array<{ type: string; name: string }>;
      assets: { config: Record<string, unknown> };
    }> = [];
    server.use(
      http.post(`${NS}/assets-upload-session`, () =>
        HttpResponse.json({ success: true, result: { jwt: "j", buckets: [] }, errors: [] }),
      ),
      http.put(NS, async ({ request }) => {
        const fd = await (request as unknown as { formData(): Promise<FormData> }).formData();
        metas.push(JSON.parse(await (fd.get("metadata") as unknown as File).text()));
        return HttpResponse.json({ success: true, result: { id: "s" }, errors: [] });
      }),
    );
    await testEnv.env.ASSETS.put(
      "bundles/dep-1.json",
      JSON.stringify({
        manifest: {
          assets: ["index.html"],
          hasWorker: true,
          entrypoint: "dist/worker.js",
          renderMode: "worker",
          runWorkerFirst: ["/", "/api/*"],
        },
        assets: { "index.html": btoa("<html>hi</html>") },
        serverFiles: {
          "worker.js": btoa("export default { fetch() { return new Response('w'); } };"),
        },
      }),
    );

    await runDeployJob(testEnv.env, input);

    expect(deploymentRow().status).toBe("active");
    expect(metas.length).toBeGreaterThan(0);
    for (const meta of metas) {
      expect(meta.bindings).toContainEqual({ type: "assets", name: "ASSETS" });
      expect(meta.assets.config.run_worker_first).toEqual(["/", "/api/*"]);
    }
  });

  describe("main module", () => {
    const worker = "export default { fetch() { return new Response('w'); } };";
    let uploads: Array<{ mainModule: string; parts: string[] }>;

    beforeEach(() => {
      uploads = [];
      server.use(
        http.post(`${NS}/assets-upload-session`, () =>
          HttpResponse.json({ success: true, result: { jwt: "j", buckets: [] }, errors: [] }),
        ),
        http.put(NS, async ({ request }) => {
          const fd = await (request as unknown as { formData(): Promise<FormData> }).formData();
          const meta = JSON.parse(await (fd.get("metadata") as unknown as File).text());
          uploads.push({
            mainModule: meta.main_module,
            parts: [...fd.keys()].filter((k) => k !== "metadata"),
          });
          return HttpResponse.json({ success: true, result: { id: "s" }, errors: [] });
        }),
      );
    });

    function manifest(extra: Record<string, unknown>) {
      return {
        assets: ["index.html"],
        hasWorker: true,
        entrypoint: null,
        renderMode: "worker",
        ...extra,
      };
    }

    it("runs the declared module from separately staged server files", async () => {
      // The current CLI stages server files as binary R2 objects.
      for (const name of ["worker.js", "index.js"]) {
        await testEnv.env.ASSETS.put(serverFileKey("dep-1", name), worker);
      }
      await testEnv.env.ASSETS.put(
        "bundles/dep-1.json",
        JSON.stringify({
          manifest: manifest({ mainModule: "index.js" }),
          assets: { "index.html": btoa("<html>hi</html>") },
          serverFileNames: ["worker.js", "index.js"],
        }),
      );

      await runDeployJob(testEnv.env, input);

      expect(deploymentRow().status).toBe("active");
      expect(uploads.length).toBeGreaterThan(0);
      for (const u of uploads) {
        expect(u.mainModule).toBe("index.js");
        expect(u.parts.sort()).toEqual(["index.js", "worker.js"]);
      }
    });

    it("runs the declared module from inline server files", async () => {
      await testEnv.env.ASSETS.put(
        "bundles/dep-1.json",
        JSON.stringify({
          manifest: manifest({ mainModule: "app.mjs" }),
          assets: { "index.html": btoa("<html>hi</html>") },
          serverFiles: { "chunk.js": btoa("export {}"), "app.mjs": btoa(worker) },
        }),
      );

      await runDeployJob(testEnv.env, input);

      expect(deploymentRow().status).toBe("active");
      expect(uploads.every((u) => u.mainModule === "app.mjs")).toBe(true);
    });

    it("without one, guesses like the sandbox path — entry.mjs included", async () => {
      // An Astro adapter bundle from an older client: the adapter entry is
      // entry.mjs, and it is not the first file.
      await testEnv.env.ASSETS.put(
        "bundles/dep-1.json",
        JSON.stringify({
          manifest: manifest({ entrypoint: "entry.mjs" }),
          assets: { "index.html": btoa("<html>hi</html>") },
          serverFiles: {
            "_@astrojs-ssr-adapter.mjs": btoa("export {}"),
            "entry.mjs": btoa(worker),
          },
        }),
      );

      await runDeployJob(testEnv.env, input);

      expect(uploads.every((u) => u.mainModule === "entry.mjs")).toBe(true);
    });

    it("a declared module that was not staged fails the deploy before any upload", async () => {
      await testEnv.env.ASSETS.put(
        "bundles/dep-1.json",
        JSON.stringify({
          manifest: manifest({ mainModule: "index.js" }),
          assets: { "index.html": btoa("<html>hi</html>") },
          serverFiles: { "worker.js": btoa(worker) },
        }),
      );

      await runDeployJob(testEnv.env, input);

      const row = deploymentRow();
      expect(row.status).toBe("failed");
      expect(row.errorMessage).toContain("not one of the uploaded server files");
      expect(uploads).toEqual([]);
    });
  });

  describe("scheduled entry (cron)", () => {
    const worker = "export default { fetch() { return new Response('w'); }, scheduled() {} };";
    let uploads: Array<{ meta: Record<string, unknown>; files: Record<string, string> }>;

    beforeEach(() => {
      uploads = [];
      server.use(
        http.post(`${NS}/assets-upload-session`, () =>
          HttpResponse.json({ success: true, result: { jwt: "j", buckets: [] }, errors: [] }),
        ),
        http.put(NS, async ({ request }) => {
          const fd = await (request as unknown as { formData(): Promise<FormData> }).formData();
          const meta = JSON.parse(await (fd.get("metadata") as unknown as File).text());
          const files: Record<string, string> = {};
          for (const key of fd.keys()) {
            if (key !== "metadata") files[key] = await (fd.get(key) as unknown as File).text();
          }
          uploads.push({ meta, files });
          return HttpResponse.json({ success: true, result: { id: "s" }, errors: [] });
        }),
      );
    });

    async function stage(extra: Record<string, unknown>, renderMode = "worker") {
      await testEnv.env.ASSETS.put(
        "bundles/dep-1.json",
        JSON.stringify({
          manifest: {
            assets: ["index.html"],
            hasWorker: renderMode !== "spa",
            entrypoint: null,
            renderMode,
            mainModule: renderMode === "spa" ? undefined : "app.mjs",
          },
          assets: { "index.html": btoa("<html>hi</html>") },
          ...(renderMode === "spa" ? {} : { serverFiles: { "app.mjs": btoa(worker) } }),
          ...extra,
        }),
      );
    }

    function scheduledEntry(): number {
      return (
        testEnv.db.db.prepare("SELECT scheduledEntry FROM deployment WHERE id = 'dep-1'").get() as {
          scheduledEntry: number;
        }
      ).scheduledEntry;
    }

    it("wraps the main module of a deployment that declares cron, and records it", async () => {
      await stage({ cron: ["*/5 * * * *"] });

      await runDeployJob(testEnv.env, input);

      expect(deploymentRow().status).toBe("active");
      expect(scheduledEntry()).toBe(1);
      expect(uploads.length).toBeGreaterThan(0);
      for (const u of uploads) {
        expect(u.meta.main_module).toBe("__creek_entry.mjs");
        expect(Object.keys(u.files).sort()).toEqual(["__creek_entry.mjs", "app.mjs"]);
        expect(u.files["__creek_entry.mjs"]).toContain('from "./app.mjs"');
        // Cloudflare ignores cron in upload metadata; Creek fires it instead.
        expect(u.meta).not.toHaveProperty("triggers");
      }
    });

    it("names the entry so it never collides with the project's own modules", async () => {
      await testEnv.env.ASSETS.put(
        "bundles/dep-1.json",
        JSON.stringify({
          manifest: {
            assets: ["index.html"],
            hasWorker: true,
            entrypoint: null,
            renderMode: "worker",
            mainModule: "__creek_entry.mjs",
          },
          assets: { "index.html": btoa("<html>hi</html>") },
          serverFiles: { "__creek_entry.mjs": btoa(worker) },
          cron: ["0 * * * *"],
        }),
      );

      await runDeployJob(testEnv.env, input);

      expect(deploymentRow().status).toBe("active");
      expect(uploads.length).toBeGreaterThan(0);
      for (const u of uploads) {
        expect(u.meta.main_module).toBe("__creek_entry_2.mjs");
        expect(Object.keys(u.files).sort()).toEqual(["__creek_entry.mjs", "__creek_entry_2.mjs"]);
        expect(u.files["__creek_entry_2.mjs"]).toContain('from "./__creek_entry.mjs"');
        expect(u.files["__creek_entry.mjs"]).toBe(worker);
      }
    });

    it("never marks a deployment whose target uploaded no entry", async () => {
      // Without a token the Cloudflare target uploads nothing (local dev mode).
      delete (testEnv.env as { CLOUDFLARE_API_TOKEN?: string }).CLOUDFLARE_API_TOKEN;
      await stage({ cron: ["*/5 * * * *"] });

      await runDeployJob(testEnv.env, input);

      expect(deploymentRow().status).toBe("active");
      expect(uploads).toEqual([]);
      expect(scheduledEntry()).toBe(0);
      const lines = await readLogEntries();
      expect(
        lines.some((l) => l.level === "warn" && l.msg.includes("this server has no edge")),
      ).toBe(true);
    });

    describe("queue", () => {
      let consumerRequests: Array<{ method: string; body?: unknown }>;

      beforeEach(() => {
        consumerRequests = [];
        const QUEUES = "https://api.cloudflare.com/client/v4/accounts/:acc/queues";
        server.use(
          http.post(QUEUES, () =>
            HttpResponse.json({ success: true, result: { queue_id: "q-new" }, errors: [] }),
          ),
          http.get(`${QUEUES}/:queue/consumers`, () => {
            consumerRequests.push({ method: "GET" });
            return HttpResponse.json({ success: true, result: [], errors: [] });
          }),
          http.post(`${QUEUES}/:queue/consumers`, async ({ request }) => {
            consumerRequests.push({ method: "POST", body: await request.json() });
            return HttpResponse.json({ success: true, result: {}, errors: [] });
          }),
        );
      });

      it("wraps a queue deployment and registers the dispatch worker as the consumer", async () => {
        await stage({ queue: true });

        await runDeployJob(testEnv.env, input);

        expect(deploymentRow().status).toBe("active");
        expect(scheduledEntry()).toBe(2);
        expect(uploads.length).toBeGreaterThan(0);
        expect(uploads.every((u) => u.meta.main_module === "__creek_entry.mjs")).toBe(true);
        expect(consumerRequests).toEqual([
          { method: "GET" },
          { method: "POST", body: expect.objectContaining({ script_name: "creek-dispatch" }) },
        ]);
      });

      it("registers no consumer for a branch deploy", async () => {
        await stage({ queue: true });

        await runDeployJob(testEnv.env, { ...input, branch: "feature" });

        expect(deploymentRow().status).toBe("active");
        expect(consumerRequests).toEqual([]);
      });

      it("says the consumer will not run for a static site, and registers none", async () => {
        await stage({ queue: true }, "spa");

        await runDeployJob(testEnv.env, input);

        expect(scheduledEntry()).toBe(0);
        expect(consumerRequests).toEqual([]);
        const lines = await readLogEntries();
        expect(
          lines.some(
            (l) => l.level === "warn" && l.msg.includes("The queue consumer will not run"),
          ),
        ).toBe(true);
      });

      it("finishes the deploy when the consumer cannot be registered, and says so", async () => {
        server.use(
          http.get(
            "https://api.cloudflare.com/client/v4/accounts/:acc/queues/:queue/consumers",
            () =>
              HttpResponse.json({ success: false, errors: [{ code: 10000, message: "denied" }] }),
          ),
        );
        await stage({ queue: true });

        await runDeployJob(testEnv.env, input);

        expect(deploymentRow().status).toBe("active");
        const lines = await readLogEntries();
        expect(
          lines.some((l) => l.level === "warn" && l.msg.includes("could not be registered")),
        ).toBe(true);
      });
    });

    it("leaves a deployment without cron unwrapped", async () => {
      await stage({});

      await runDeployJob(testEnv.env, input);

      expect(scheduledEntry()).toBe(0);
      for (const u of uploads) {
        expect(u.meta.main_module).toBe("app.mjs");
        expect(Object.keys(u.files)).toEqual(["app.mjs"]);
      }
    });

    it("cannot wrap a static site, and says its cron will not run", async () => {
      await stage({ cron: ["0 * * * *"] }, "spa");

      await runDeployJob(testEnv.env, input);

      expect(deploymentRow().status).toBe("active");
      expect(scheduledEntry()).toBe(0);
      const lines = await readLogEntries();
      expect(
        lines.some((l) => l.level === "warn" && l.msg.includes("Cron schedules will not run")),
      ).toBe(true);
    });

    it("names a schedule Creek cannot run", async () => {
      await stage({ cron: ["0 18 * * 6L", "0 * * * *"] });

      await runDeployJob(testEnv.env, input);

      expect(scheduledEntry()).toBe(1);
      const lines = await readLogEntries();
      const warning = lines.find((l) => l.level === "warn" && l.msg.includes("will not run"));
      expect(warning?.msg).toContain("Cron schedule(s) 0 18 * * 6L will not run");
    });
  });

  it("fails at the uploading step when the bundle is missing from staging", async () => {
    // No stageBundle() — R2 has no bundle for dep-1.
    await runDeployJob(testEnv.env, input);
    const row = deploymentRow();
    expect(row.status).toBe("failed");
    expect(row.failedStep).toBe("uploading");
  });

  it("queue consumer runs the job to active and acks the message", async () => {
    server.use(
      http.post(`${NS}/assets-upload-session`, () =>
        HttpResponse.json({ success: true, result: { jwt: "j", buckets: [] }, errors: [] }),
      ),
      http.put(NS, () => HttpResponse.json({ success: true, result: { id: "s" }, errors: [] })),
    );
    await stageBundle();

    let acked = 0;
    let retried = 0;
    await consumeDeployJobBatch(
      { messages: [{ body: input, ack: () => acked++, retry: () => retried++ }] },
      testEnv.env,
    );

    expect(deploymentRow().status).toBe("active");
    expect(acked).toBe(1);
    expect(retried).toBe(0);
  });

  it("queue consumer acks (not retries) a job that fails deterministically", async () => {
    // No bundle staged — the job marks the deployment failed itself. The
    // message must be ACKED: redelivering a deterministic failure would just
    // re-fail (and could flip a failed row back to in-flight states). retry()
    // is reserved for infra-level crashes (the job throwing).
    let acked = 0;
    let retried = 0;
    await consumeDeployJobBatch(
      { messages: [{ body: input, ack: () => acked++, retry: () => retried++ }] },
      testEnv.env,
    );

    expect(deploymentRow().status).toBe("failed");
    expect(acked).toBe(1);
    expect(retried).toBe(0);
  });

  it("queue consumer acks (not retries) a malformed message body (poison message)", async () => {
    let acked = 0;
    let retried = 0;
    await consumeDeployJobBatch(
      {
        messages: [
          { body: { garbage: true }, ack: () => acked++, retry: () => retried++ },
          { body: null, ack: () => acked++, retry: () => retried++ },
          // JSON.stringify throws on BigInt — the malformed-body log must not
          // crash before the ack (that would re-create the poison-retry loop).
          { body: { deploymentId: 1n }, ack: () => acked++, retry: () => retried++ },
          // Partial body: right ids but missing plan/branch — still malformed.
          {
            body: { ...input, plan: undefined, branch: undefined },
            ack: () => acked++,
            retry: () => retried++,
          },
        ],
      },
      testEnv.env,
    );
    expect(acked).toBe(4);
    expect(retried).toBe(0);
    // The seeded deployment was never touched.
    expect(deploymentRow().status).toBe("pending");
  });

  it("uploads every bucket the session asks for (bounded-concurrency loop)", async () => {
    const UPLOAD = "https://api.cloudflare.com/client/v4/accounts/:acc/workers/assets/upload";
    const BUCKETS = [["h1"], ["h2"], ["h3"], ["h4"], ["h5"], ["h6"], ["h7"]]; // > CONCURRENCY (6)
    let uploadCalls = 0;
    server.use(
      http.post(`${NS}/assets-upload-session`, () =>
        HttpResponse.json({
          success: true,
          result: { jwt: "session-jwt", buckets: BUCKETS },
          errors: [],
        }),
      ),
      http.post(UPLOAD, () => {
        uploadCalls++;
        return HttpResponse.json({ success: true, result: { jwt: "completion-jwt" }, errors: [] });
      }),
      http.put(NS, () =>
        HttpResponse.json({ success: true, result: { id: "script" }, errors: [] }),
      ),
    );

    await stageBundle();
    await runDeployJob(testEnv.env, input);

    expect(deploymentRow().status).toBe("active");
    // Every bucket uploaded, none dropped by the concurrency pool: the count is
    // a whole multiple of the 7 buckets (once per deployed script).
    expect(uploadCalls).toBeGreaterThanOrEqual(BUCKETS.length);
    expect(uploadCalls % BUCKETS.length).toBe(0);
  });
});

describe("runDeployJob deploy-stage logging (B2)", () => {
  const okHandlers = () => [
    http.post(`${NS}/assets-upload-session`, () =>
      HttpResponse.json({ success: true, result: { jwt: "session-jwt", buckets: [] }, errors: [] }),
    ),
    http.put(NS, () => HttpResponse.json({ success: true, result: { id: "script" }, errors: [] })),
  ];

  it("persists a server-side stage log on a successful deploy", async () => {
    server.use(...okHandlers());
    await stageBundle();
    await runDeployJob(testEnv.env, input);

    const row = buildLogRow();
    expect(row?.status).toBe("success");
    expect(row?.lines).toBeGreaterThan(0);

    const entries = await readLogEntries();
    const steps = entries.map((e) => e.step);
    expect(steps).toContain("upload");
    expect(steps).toContain("provision");
    expect(steps).toContain("activate");
    // The last line marks the terminal state so a reader sees it went active.
    expect(entries.at(-1)?.msg).toMatch(/active/i);
    expect(entries.every((e) => e.level !== "error")).toBe(true);
  });

  it("persists a failure log with the failing step and an error line", async () => {
    server.use(
      http.post(`${NS}/assets-upload-session`, () =>
        HttpResponse.json({
          success: true,
          result: { jwt: "session-jwt", buckets: [] },
          errors: [],
        }),
      ),
      http.put(NS, () =>
        HttpResponse.json({ success: false, errors: [{ code: 10000, message: "namespace boom" }] }),
      ),
    );
    await stageBundle();
    await runDeployJob(testEnv.env, input);

    const row = buildLogRow();
    expect(row?.status).toBe("failed");
    expect(row?.errorStep).toBe("deploying");
    expect(row?.errorCode).toBe("deploy_error");

    const entries = await readLogEntries();
    const errorLine = entries.find((e) => e.level === "error");
    expect(errorLine?.step).toBe("activate");
    expect(errorLine?.msg).toContain("namespace boom");
  });

  it("attributes a malformed bundle to the uploading step, not deploying", async () => {
    // Invalid JSON in staging — the failure belongs to the upload stage.
    await testEnv.env.ASSETS.put("bundles/dep-1.json", "{ not valid json");
    await runDeployJob(testEnv.env, input);

    expect(deploymentRow().failedStep).toBe("uploading");
    const row = buildLogRow();
    expect(row?.status).toBe("failed");
    expect(row?.errorStep).toBe("uploading");
    const errorLine = (await readLogEntries()).find((e) => e.level === "error");
    expect(errorLine?.step).toBe("upload");
  });

  it("does not clobber an existing client/remote-builder build log", async () => {
    // Simulate a build_log row the CLI/remote-builder already uploaded.
    testEnv.db.db.exec(
      `INSERT INTO build_log (deploymentId, status, startedAt, endedAt, bytes, lines, truncated, errorCode, errorStep, r2Key)
       VALUES ('dep-1', 'success', ${Date.now()}, ${Date.now()}, 4242, 99, 0, NULL, NULL, 'client/sentinel/key')`,
    );

    server.use(...okHandlers());
    await stageBundle();
    await runDeployJob(testEnv.env, input);

    // Deploy still succeeds…
    expect(deploymentRow().status).toBe("active");
    // …but the pre-existing (richer) log row is untouched — not overwritten.
    const row = buildLogRow();
    expect(row?.bytes).toBe(4242);
    expect(row?.lines).toBe(99);
    expect(row?.r2Key).toBe("client/sentinel/key");
  });
});

describe("withDeployHeartbeat", () => {
  function updatedAt(): number {
    return (
      testEnv.db.db.prepare("SELECT updatedAt FROM deployment WHERE id = 'dep-1'").get() as {
        updatedAt: number;
      }
    ).updatedAt;
  }
  function setDeploying(staleMs: number): void {
    testEnv.db.db
      .prepare("UPDATE deployment SET status = 'deploying', updatedAt = ? WHERE id = 'dep-1'")
      .run(Date.now() - staleMs);
  }

  it("advances updatedAt while a slow deploy is in flight", async () => {
    setDeploying(10 * 60 * 1000); // looks stale to the reaper
    const before = updatedAt();
    await withDeployHeartbeat(
      testEnv.env,
      "dep-1",
      () => new Promise((r) => setTimeout(r, 70)), // outlives ~3 beats
      20,
    );
    expect(updatedAt()).toBeGreaterThan(before);
    // Beaten to roughly "now", no longer stale.
    expect(Date.now() - updatedAt()).toBeLessThan(60 * 1000);
  });

  it("returns the wrapped function's value and stops beating after it settles", async () => {
    setDeploying(0);
    const result = await withDeployHeartbeat(testEnv.env, "dep-1", async () => "ok", 20);
    expect(result).toBe("ok");
    const settled = updatedAt();
    await new Promise((r) => setTimeout(r, 60)); // would be >2 beats if still running
    expect(updatedAt()).toBe(settled); // no further beats
  });

  it("propagates the wrapped function's error (and still stops beating)", async () => {
    setDeploying(0);
    await expect(
      withDeployHeartbeat(
        testEnv.env,
        "dep-1",
        async () => {
          throw new Error("deploy boom");
        },
        20,
      ),
    ).rejects.toThrow("deploy boom");
  });

  it("does not resurrect a row the reaper already failed", async () => {
    // Reaper marks it failed mid-deploy; a late heartbeat must not flip it back.
    testEnv.db.db
      .prepare("UPDATE deployment SET status = 'failed', updatedAt = ? WHERE id = 'dep-1'")
      .run(Date.now() - 1000);
    const before = updatedAt();
    await withDeployHeartbeat(
      testEnv.env,
      "dep-1",
      () => new Promise((r) => setTimeout(r, 50)),
      20,
    );
    // status guard means the beats no-op'd; updatedAt untouched.
    expect(updatedAt()).toBe(before);
    expect(
      (
        testEnv.db.db.prepare("SELECT status FROM deployment WHERE id = 'dep-1'").get() as {
          status: string;
        }
      ).status,
    ).toBe("failed");
  });
});

describe("runDeployJob release migrations ([release] migrations, #57)", () => {
  const D1 = "https://api.cloudflare.com/client/v4/accounts/:acc/d1/database";
  // Ordered record of the calls that matter: D1 queries and the script upload.
  let calls: string[];
  // Names the fake database already has in _creek_migrations.
  let applied: string[];
  let failOn: string | null;

  const handlers = () => [
    http.get(D1, () => HttpResponse.json({ success: true, result: [], errors: [] })),
    http.post(D1, () =>
      HttpResponse.json({ success: true, result: { uuid: "d1-uuid" }, errors: [] }),
    ),
    http.post(`${D1}/:id/query`, async ({ request, params }) => {
      const { sql } = (await request.json()) as { sql: string };
      calls.push(`d1:${params.id as string}:${sql}`);
      if (failOn && sql.includes(failOn)) {
        return HttpResponse.json(
          { success: false, errors: [{ code: 7500, message: "no such table: missing" }] },
          { status: 400 },
        );
      }
      if (sql.startsWith("SELECT name FROM _creek_migrations")) {
        return HttpResponse.json({
          success: true,
          result: [{ results: applied.map((name) => ({ name })) }],
          errors: [],
        });
      }
      return HttpResponse.json({ success: true, result: [{ results: [] }], errors: [] });
    }),
    http.post(`${NS}/assets-upload-session`, () =>
      HttpResponse.json({ success: true, result: { jwt: "j", buckets: [] }, errors: [] }),
    ),
    http.put(NS, () => {
      calls.push("script-upload");
      return HttpResponse.json({ success: true, result: { id: "s" }, errors: [] });
    }),
  ];

  beforeEach(() => {
    calls = [];
    applied = [];
    failOn = null;
  });

  async function stageWithMigrations(extra: Record<string, unknown> = {}) {
    await testEnv.env.ASSETS.put(
      "bundles/dep-1.json",
      JSON.stringify({
        manifest: { assets: ["index.html"], hasWorker: false, entrypoint: null, renderMode: "spa" },
        assets: { "index.html": btoa("<html>hi</html>") },
        bindings: [{ type: "d1", bindingName: "DB" }],
        releaseMigrations: true,
        migrations: [
          { name: "0001_init.sql", statements: ["CREATE TABLE a (id INTEGER);"] },
          { name: "0002_it's.sql", statements: ["CREATE TABLE b (id INTEGER);"] },
        ],
        ...extra,
      }),
    );
  }

  const d1Calls = () => calls.filter((c) => c.startsWith("d1:"));

  it("applies pending migrations to the provisioned D1 before the worker goes live", async () => {
    server.use(...handlers());
    await stageWithMigrations();

    await runDeployJob(testEnv.env, input);

    expect(deploymentRow().status).toBe("active");
    const upload = calls.indexOf("script-upload");
    const migrationB = calls.findIndex((c) => c.includes("CREATE TABLE b"));
    expect(migrationB).toBeGreaterThan(-1);
    expect(upload).toBeGreaterThan(migrationB);
    // Every query targets the database provisioned for the DB binding.
    expect(d1Calls().every((c) => c.startsWith("d1:d1-uuid:"))).toBe(true);
    // The same tracking table and names as `creek db migrate`, each recorded
    // in the request that runs its statements (name quote-escaped).
    expect(d1Calls()[0]).toContain("CREATE TABLE IF NOT EXISTS _creek_migrations");
    const second = calls.find((c) => c.includes("CREATE TABLE b"))!;
    expect(second).toContain(
      "INSERT INTO _creek_migrations (name, applied_at) VALUES ('0002_it''s.sql',",
    );
  });

  it("keeps the applied-migration lines after the CLI's log replaces the main one", async () => {
    server.use(...handlers());
    await stageWithMigrations();
    await runDeployJob(testEnv.env, input);

    // The CLI uploads its own log after the deploy turns active.
    await storeBuildLog(testEnv.env, {
      team: "team",
      project: "myapp",
      deploymentId: "dep-1",
      status: "success",
      startedAt: 1,
      endedAt: 2,
      body:
        JSON.stringify({ ts: 1, step: "build", stream: "creek", level: "info", msg: "cli" }) + "\n",
    });

    const mainKey = buildR2Key("team", "myapp", "dep-1");
    const main = (await readLogLines(testEnv.env.LOGS_BUCKET!, mainKey)) ?? [];
    expect(main.join("\n")).not.toContain("Applied migration");
    const stage = (await readLogLines(testEnv.env.LOGS_BUCKET!, deployStageLogKey(mainKey))) ?? [];
    expect(stage.join("\n")).toContain("Applied migration 0001_init.sql");
    expect(stage.join("\n")).toContain("Applied migration 0002_it's.sql");
  });

  it("skips migrations the database already recorded", async () => {
    applied = ["0001_init.sql"];
    server.use(...handlers());
    await stageWithMigrations();

    await runDeployJob(testEnv.env, input);

    expect(deploymentRow().status).toBe("active");
    expect(calls.some((c) => c.includes("CREATE TABLE a"))).toBe(false);
    expect(calls.some((c) => c.includes("CREATE TABLE b"))).toBe(true);
  });

  it("never migrates on a branch deploy (it shares the production database)", async () => {
    server.use(...handlers());
    await stageWithMigrations();

    await runDeployJob(testEnv.env, { ...input, branch: "feature-x" });

    expect(deploymentRow().status).toBe("active");
    expect(d1Calls()).toEqual([]);
    const entries = await readLogEntries();
    expect(entries.some((e) => e.msg.includes("Skipping release migrations"))).toBe(true);
  });

  it("fails at provisioning, naming the migration, and never uploads the worker", async () => {
    failOn = "CREATE TABLE b";
    server.use(...handlers());
    await stageWithMigrations();

    await runDeployJob(testEnv.env, input);

    const row = deploymentRow();
    expect(row.status).toBe("failed");
    expect(row.failedStep).toBe("provisioning");
    expect(row.errorMessage).toContain("migration 0002_it's.sql failed");
    expect(calls).not.toContain("script-upload");
    // The real message classifies as a migration failure, not a binding error.
    expect(buildLogRow()?.errorCode).toBe("migration_failed");
  });

  it("refuses when several databases are bound and none is DATABASE or DB", async () => {
    server.use(...handlers());
    await stageWithMigrations({
      bindings: [
        { type: "d1", bindingName: "MAIN" },
        { type: "d1", bindingName: "AUDIT" },
      ],
    });

    await runDeployJob(testEnv.env, input);

    const row = deploymentRow();
    expect(row.status).toBe("failed");
    expect(row.failedStep).toBe("provisioning");
    expect(row.errorMessage).toContain("none is bound as DATABASE or DB");
    expect(buildLogRow()?.errorCode).toBe("migration_target");
    expect(d1Calls()).toEqual([]);
    expect(calls).not.toContain("script-upload");
  });

  it("does nothing when the switch is off, even if migrations are present", async () => {
    server.use(...handlers());
    await stageWithMigrations({ releaseMigrations: false });

    await runDeployJob(testEnv.env, input);

    expect(deploymentRow().status).toBe("active");
    expect(d1Calls()).toEqual([]);
  });
});
