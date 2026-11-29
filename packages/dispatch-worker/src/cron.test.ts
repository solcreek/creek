/**
 * Creek fires projects' cron schedules at the production deployment's script.
 *
 * The cron query runs against a real SQLite database (node:sqlite) holding the
 * columns it reads, so the selection — production deployments carrying the
 * scheduled entry, the script the pointer names — is exercised, not mocked.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { CRON_RUN_RETENTION_MS, runCronTick, type CronEnv } from "./cron.js";

const DEP_OLD = "1111aaaa-0000-4000-8000-000000000001";
const DEP_NEW = "2222bbbb-0000-4000-8000-000000000002";
const DEP_PLAIN = "3333cccc-0000-4000-8000-000000000003";

/** 2026-11-30 09:00 UTC, a Monday. */
const MONDAY_9 = Date.UTC(2026, 10, 30, 9, 0);

let sqlite: DatabaseSync;
let calls: Array<{ script: string; props: unknown; limits: unknown; url: string; method: string }>;
let answer: (script: string) => Response | Promise<Response>;

function d1(db: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      let params: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          params = args;
          return stmt;
        },
        async all() {
          return { results: db.prepare(sql).all(...(params as never[])) };
        },
        async run() {
          return db.prepare(sql).run(...(params as never[]));
        },
      };
      return stmt;
    },
  } as unknown as D1Database;
}

function cronRuns() {
  return sqlite
    .prepare(
      "SELECT projectId, deploymentId, cron, scheduledTime, status, error FROM cron_run ORDER BY projectId",
    )
    .all();
}

function env(): CronEnv {
  return {
    DB: d1(sqlite),
    CREEK_DOMAIN: "bycreek.com",
    DISPATCHER: {
      get(name, args, options) {
        return {
          async fetch(request: Request) {
            calls.push({
              script: name,
              props: args?.props,
              limits: options?.limits,
              url: request.url,
              method: request.method,
            });
            return answer(name);
          },
        };
      },
    },
  };
}

function schema(withScheduledEntry = true, withCronRun = true) {
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE organization (id TEXT PRIMARY KEY, slug TEXT, plan TEXT);
    CREATE TABLE project (id TEXT PRIMARY KEY, slug TEXT, organizationId TEXT,
                          productionDeploymentId TEXT, triggers TEXT);
    CREATE TABLE deployment (id TEXT PRIMARY KEY, projectId TEXT
                             ${withScheduledEntry ? ", scheduledEntry INTEGER NOT NULL DEFAULT 0" : ""});
    INSERT INTO organization VALUES ('org-1', 'acme', 'pro');
  `);
  if (withCronRun) {
    sqlite.exec(`
      CREATE TABLE cron_run (id TEXT PRIMARY KEY, projectId TEXT NOT NULL, deploymentId TEXT NOT NULL,
                             cron TEXT NOT NULL, scheduledTime INTEGER NOT NULL, status INTEGER,
                             error TEXT, durationMs INTEGER NOT NULL);
    `);
  }
}

function project(slug: string, pointer: string | null, cron: string[] | null) {
  sqlite
    .prepare("INSERT INTO project VALUES (?, ?, 'org-1', ?, ?)")
    .run(`p-${slug}`, slug, pointer, cron ? JSON.stringify({ cron, queue: false }) : null);
}

function deployment(id: string, slug: string, scheduledEntry: 0 | 1 | 2) {
  sqlite.prepare("INSERT INTO deployment VALUES (?, ?, ?)").run(id, `p-${slug}`, scheduledEntry);
}

beforeEach(() => {
  schema();
  calls = [];
  answer = () => new Response(null, { status: 204 });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("runCronTick", () => {
  test("fires a due schedule at the production deployment's script, with the schedule in props", async () => {
    deployment(DEP_NEW, "app", 1);
    project("app", DEP_NEW, ["0 9 * * 1-5"]);

    const runs = await runCronTick(env(), MONDAY_9 + 1234);

    expect(calls).toEqual([
      {
        script: "app-2222bbbb-acme",
        props: { __creek: { event: "scheduled", cron: "0 9 * * 1-5", scheduledTime: MONDAY_9 } },
        limits: expect.objectContaining({ cpuMs: expect.any(Number) }),
        url: "https://app-acme.bycreek.com/__creek/scheduled",
        method: "POST",
      },
    ]);
    expect(runs).toEqual([
      expect.objectContaining({ scriptName: "app-2222bbbb-acme", status: 204 }),
    ]);
  });

  test("follows the production pointer: after a rollback cron runs the older deployment", async () => {
    // 2: the entry deployed with a queue also runs cron.
    deployment(DEP_OLD, "app", 1);
    deployment(DEP_NEW, "app", 2);
    project("app", DEP_NEW, ["* * * * *"]);

    await runCronTick(env(), MONDAY_9);
    sqlite.prepare("UPDATE project SET productionDeploymentId = ? WHERE slug = 'app'").run(DEP_OLD);
    await runCronTick(env(), MONDAY_9 + 60_000);

    expect(calls.map((c) => c.script)).toEqual(["app-2222bbbb-acme", "app-1111aaaa-acme"]);
  });

  test("skips a schedule that is not due, and one Creek cannot parse", async () => {
    deployment(DEP_NEW, "app", 1);
    project("app", DEP_NEW, ["0 9 * * 0", "0 9 L * *", "0 9 * * *"]); // Sunday, Quartz, daily

    await runCronTick(env(), MONDAY_9);

    expect(calls.map((c) => (c.props as { __creek: { cron: string } }).__creek.cron)).toEqual([
      "0 9 * * *",
    ]);
  });

  test("never fires at a production deployment without the scheduled entry", async () => {
    deployment(DEP_PLAIN, "legacy", 0);
    project("legacy", DEP_PLAIN, ["* * * * *"]);

    expect(await runCronTick(env(), MONDAY_9)).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("never fires for a project without a production deployment", async () => {
    deployment(DEP_NEW, "draft", 1);
    project("draft", null, ["* * * * *"]);

    await runCronTick(env(), MONDAY_9);

    expect(calls).toEqual([]);
  });

  test("ignores triggers that are not valid JSON", async () => {
    deployment(DEP_NEW, "app", 1);
    project("app", DEP_NEW, null);
    sqlite.prepare("UPDATE project SET triggers = 'not json' WHERE slug = 'app'").run();

    expect(await runCronTick(env(), MONDAY_9)).toEqual([]);
  });

  test("reports a failing run and still fires the others", async () => {
    deployment(DEP_OLD, "broken", 1);
    deployment(DEP_NEW, "app", 1);
    project("broken", DEP_OLD, ["* * * * *"]);
    project("app", DEP_NEW, ["* * * * *"]);
    answer = (script) => {
      if (script.startsWith("broken")) throw new Error("Worker not found");
      return new Response("boom", { status: 500 });
    };

    const runs = await runCronTick(env(), MONDAY_9);

    expect(runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ project: "broken", error: "Worker not found" }),
        expect.objectContaining({ project: "app", status: 500 }),
      ]),
    );
  });

  test("records each run, failed or not, for cron-logs", async () => {
    deployment(DEP_OLD, "broken", 1);
    deployment(DEP_NEW, "app", 1);
    project("broken", DEP_OLD, ["* * * * *"]);
    project("app", DEP_NEW, ["0 9 * * 1-5"]);
    answer = (script) => {
      if (script.startsWith("broken")) throw new Error("Worker not found");
      return new Response(null, { status: 204 });
    };

    await runCronTick(env(), MONDAY_9 + 1234);

    expect(cronRuns()).toEqual([
      {
        projectId: "p-app",
        deploymentId: DEP_NEW,
        cron: "0 9 * * 1-5",
        scheduledTime: MONDAY_9,
        status: 204,
        error: null,
      },
      {
        projectId: "p-broken",
        deploymentId: DEP_OLD,
        cron: "* * * * *",
        scheduledTime: MONDAY_9,
        status: null,
        error: "Worker not found",
      },
    ]);
  });

  test("records the entry's answer as the error when scheduled() fails", async () => {
    deployment(DEP_NEW, "app", 1);
    project("app", DEP_NEW, ["* * * * *"]);
    answer = () => new Response("Error: job failed", { status: 500 });

    await runCronTick(env(), MONDAY_9);

    expect(cronRuns()).toEqual([
      expect.objectContaining({ status: 500, error: "Error: job failed" }),
    ]);
  });

  test("on the hour, drops runs older than the retention", async () => {
    const insert = sqlite.prepare(
      "INSERT INTO cron_run VALUES (?, 'p-old', 'd', '* * * * *', ?, 204, NULL, 1)",
    );
    insert.run("expired", MONDAY_9 - CRON_RUN_RETENTION_MS - 60_000);
    insert.run("kept", MONDAY_9 - CRON_RUN_RETENTION_MS + 60_000);

    await runCronTick(env(), MONDAY_9 + 60_000);
    expect(sqlite.prepare("SELECT id FROM cron_run ORDER BY id").all()).toHaveLength(2);

    await runCronTick(env(), MONDAY_9);
    expect(sqlite.prepare("SELECT id FROM cron_run").all()).toEqual([{ id: "kept" }]);
  });

  test("records a run that has ended while another is still waiting on its deployment", async () => {
    deployment(DEP_OLD, "slow", 1);
    deployment(DEP_NEW, "app", 1);
    project("slow", DEP_OLD, ["* * * * *"]);
    project("app", DEP_NEW, ["* * * * *"]);
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    answer = async (script) => {
      if (script.startsWith("slow")) await stalled;
      return new Response(null, { status: 204 });
    };

    const tick = runCronTick(env(), MONDAY_9);
    await vi.waitFor(() => expect(cronRuns()).toHaveLength(1));
    expect(cronRuns()[0]).toMatchObject({ projectId: "p-app", status: 204 });

    release();
    await tick;
    expect(cronRuns()).toHaveLength(2);
  });

  test("still fires, and reports the runs, before migration 0019", async () => {
    schema(true, false);
    deployment(DEP_NEW, "app", 1);
    project("app", DEP_NEW, ["* * * * *"]);

    const runs = await runCronTick(env(), MONDAY_9);

    expect(runs).toEqual([expect.objectContaining({ project: "app", status: 204 })]);
    expect(calls).toHaveLength(1);
  });

  test("fires nothing, without throwing, before migration 0018", async () => {
    schema(false);
    sqlite.prepare("INSERT INTO deployment VALUES (?, ?)").run(DEP_NEW, "p-app");
    project("app", DEP_NEW, ["* * * * *"]);

    expect(await runCronTick(env(), MONDAY_9)).toEqual([]);
    expect(calls).toEqual([]);
  });
});
