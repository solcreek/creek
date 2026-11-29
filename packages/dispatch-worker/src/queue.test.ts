/**
 * Creek consumes project queues and delivers each batch to the production
 * deployment's script. The owner lookup runs against a real SQLite database
 * (node:sqlite) holding the columns it reads.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { CronEnv } from "./cron.js";
import { UNDELIVERED_RETRY_SECONDS, deliverQueueBatch } from "./queue.js";

/** The entry's answer: JSON with its marker header. */
function entryAnswer(body: unknown): Response {
  return Response.json(body, { headers: { "creek-queue-answer": "1" } });
}

const RESOURCE = "9e32b731-0000-4000-8000-000000000001";
const QUEUE = "creek-q-9e32b731";
const DEP_OLD = "1111aaaa-0000-4000-8000-000000000001";
const DEP_NEW = "2222bbbb-0000-4000-8000-000000000002";

let sqlite: DatabaseSync;
let calls: Array<{ script: string; props: unknown; url: string; body: any }>;
let answer: (body: any) => Response | Promise<Response>;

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
      };
      return stmt;
    },
  } as unknown as D1Database;
}

function env(): CronEnv {
  return {
    DB: d1(sqlite),
    CREEK_DOMAIN: "bycreek.com",
    DISPATCHER: {
      get(name, args) {
        return {
          async fetch(request: Request) {
            const body = await request.json();
            calls.push({ script: name, props: args?.props, url: request.url, body });
            return answer(body);
          },
        };
      },
    },
  };
}

interface FakeMessage {
  id: string;
  timestamp: Date;
  attempts: number;
  body: unknown;
  ack: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
}

function batch(queue: string, ...bodies: unknown[]) {
  const messages: FakeMessage[] = bodies.map((body, i) => ({
    id: `m${i + 1}`,
    timestamp: new Date(Date.UTC(2026, 10, 30, 12, i)),
    attempts: 1,
    body,
    ack: vi.fn(),
    retry: vi.fn(),
  }));
  return {
    queue,
    messages,
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<unknown> & { messages: FakeMessage[]; retryAll: any };
}

function schema(withEntry = true) {
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE organization (id TEXT PRIMARY KEY, slug TEXT, plan TEXT);
    CREATE TABLE project (id TEXT PRIMARY KEY, slug TEXT, organizationId TEXT, productionDeploymentId TEXT);
    CREATE TABLE deployment (id TEXT PRIMARY KEY, projectId TEXT
                             ${withEntry ? ", scheduledEntry INTEGER NOT NULL DEFAULT 0" : ""});
    CREATE TABLE resource (id TEXT PRIMARY KEY, kind TEXT, name TEXT);
    CREATE TABLE project_resource_binding (projectId TEXT, bindingName TEXT, resourceId TEXT);
    INSERT INTO organization VALUES ('org-1', 'acme', 'pro');
  `);
}

/** Project `slug` with production `pointer`, owning the queue under QUEUE. */
function owner(slug: string, pointer: string | null, entry: 0 | 1 | 2 = 2) {
  sqlite.prepare("INSERT INTO project VALUES (?, ?, 'org-1', ?)").run(`p-${slug}`, slug, pointer);
  if (pointer) {
    sqlite.prepare("INSERT INTO deployment VALUES (?, ?, ?)").run(pointer, `p-${slug}`, entry);
  }
  sqlite.prepare("INSERT OR IGNORE INTO resource VALUES (?, 'queue', 'jobs')").run(RESOURCE);
  sqlite
    .prepare("INSERT INTO project_resource_binding VALUES (?, 'QUEUE', ?)")
    .run(`p-${slug}`, RESOURCE);
}

beforeEach(() => {
  schema();
  calls = [];
  answer = (body) =>
    entryAnswer({
      results: body.messages.map((m: { id: string }) => ({ id: m.id, action: "ack" })),
      error: null,
    });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("deliverQueueBatch", () => {
  test("delivers the batch to the production deployment's script and applies each decision", async () => {
    owner("app", DEP_NEW);
    answer = () =>
      entryAnswer({
        results: [
          { id: "m1", action: "ack" },
          { id: "m2", action: "retry", delaySeconds: 30 },
        ],
        error: null,
      });
    const b = batch(QUEUE, { n: 1 }, new Uint8Array([7, 8]).buffer);

    const outcome = await deliverQueueBatch(env(), b);

    expect(calls).toEqual([
      {
        script: "app-2222bbbb-acme",
        props: { __creek: { event: "queue", queue: QUEUE } },
        url: "https://app-acme.bycreek.com/__creek/queue",
        body: {
          messages: [
            { id: "m1", timestamp: Date.UTC(2026, 10, 30, 12, 0), attempts: 1, body: { n: 1 } },
            {
              id: "m2",
              timestamp: Date.UTC(2026, 10, 30, 12, 1),
              attempts: 1,
              encoding: "base64",
              body: "Bwg=",
            },
          ],
        },
      },
    ]);
    expect(b.messages[0].ack).toHaveBeenCalledOnce();
    expect(b.messages[1].retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(outcome).toEqual({
      delivered: true,
      scriptName: "app-2222bbbb-acme",
      acked: 1,
      retried: 1,
      error: null,
    });
  });

  test("follows the production pointer: after a rollback the older deployment consumes", async () => {
    owner("app", DEP_NEW);
    sqlite.prepare("INSERT INTO deployment VALUES (?, 'p-app', 2)").run(DEP_OLD);

    await deliverQueueBatch(env(), batch(QUEUE, {}));
    sqlite.prepare("UPDATE project SET productionDeploymentId = ? WHERE slug = 'app'").run(DEP_OLD);
    await deliverQueueBatch(env(), batch(QUEUE, {}));

    expect(calls.map((c) => c.script)).toEqual(["app-2222bbbb-acme", "app-1111aaaa-acme"]);
  });

  test("retries a message the answer left out", async () => {
    owner("app", DEP_NEW);
    answer = () => entryAnswer({ results: [{ id: "m1", action: "ack" }], error: "boom" });
    const b = batch(QUEUE, {}, {});

    const outcome = await deliverQueueBatch(env(), b);

    expect(b.messages[1].retry).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({ acked: 1, retried: 1, error: "boom" });
  });

  test.each([
    ["a queue that is not a Creek project queue", "other-queue", () => owner("app", DEP_NEW)],
    ["a queue no project owns", QUEUE, () => {}],
    ["a project with no production deployment", QUEUE, () => owner("app", null)],
    ["a production deployment without the entry", QUEUE, () => owner("app", DEP_NEW, 0)],
    [
      "a production deployment whose entry was deployed without the queue (or is cron-only)",
      QUEUE,
      () => owner("app", DEP_NEW, 1),
    ],
    [
      "a queue two projects bind",
      QUEUE,
      () => {
        owner("app", DEP_NEW);
        owner("other", DEP_OLD);
      },
    ],
  ])("never calls a script for %s: the batch is retried later", async (_label, queue, seed) => {
    seed();
    const b = batch(queue, {});

    const outcome = await deliverQueueBatch(env(), b);

    expect(calls).toEqual([]);
    expect(b.retryAll).toHaveBeenCalledWith({ delaySeconds: UNDELIVERED_RETRY_SECONDS });
    expect(outcome.delivered).toBe(false);
  });

  test("retries every message when the script does not answer 200", async () => {
    owner("app", DEP_NEW);
    answer = () => new Response("This deployment has no queue() handler", { status: 501 });
    const b = batch(QUEUE, {}, {});

    const outcome = await deliverQueueBatch(env(), b);

    for (const m of b.messages) {
      expect(m.retry).toHaveBeenCalledWith({ delaySeconds: UNDELIVERED_RETRY_SECONDS });
      expect(m.ack).not.toHaveBeenCalled();
    }
    expect(outcome).toEqual({ delivered: false, reason: "app-2222bbbb-acme answered 501" });
  });

  test.each([
    [
      "a 200 without the entry's header (the cron-only entry passed it to fetch)",
      () => Response.json({ results: [], error: null }),
    ],
    ["a non-JSON answer", () => new Response("<html>", { headers: { "creek-queue-answer": "1" } })],
    ["null", () => entryAnswer(null)],
    ["{} with no results", () => entryAnswer({})],
    ["a malformed result entry", () => entryAnswer({ results: [null], error: null })],
    [
      "an unknown action",
      () => entryAnswer({ results: [{ id: "m1", action: "drop" }], error: null }),
    ],
  ])("retries every message after the delay for %s", async (_label, make) => {
    owner("app", DEP_NEW);
    answer = make;
    const b = batch(QUEUE, {}, {});

    const outcome = await deliverQueueBatch(env(), b);

    for (const m of b.messages) {
      expect(m.retry).toHaveBeenCalledWith({ delaySeconds: UNDELIVERED_RETRY_SECONDS });
      expect(m.ack).not.toHaveBeenCalled();
    }
    expect(outcome.delivered).toBe(false);
  });

  test("retries every message when dispatching throws", async () => {
    owner("app", DEP_NEW);
    answer = () => {
      throw new Error("Worker not found");
    };
    const b = batch(QUEUE, {});

    expect(await deliverQueueBatch(env(), b)).toEqual({
      delivered: false,
      reason: "Worker not found",
    });
    expect(b.messages[0].retry).toHaveBeenCalledOnce();
  });

  test("holds back a message whose body cannot travel, and delivers the rest", async () => {
    owner("app", DEP_NEW);
    const b = batch(QUEUE, 10n, { ok: true });

    await deliverQueueBatch(env(), b);

    expect(b.messages[0].retry).toHaveBeenCalledWith({ delaySeconds: UNDELIVERED_RETRY_SECONDS });
    expect(calls[0].body.messages.map((m: { id: string }) => m.id)).toEqual(["m2"]);
    expect(b.messages[1].ack).toHaveBeenCalledOnce();
  });

  test("delivers nothing, without throwing, before migration 0018", async () => {
    schema(false);
    sqlite.prepare("INSERT INTO project VALUES ('p-app', 'app', 'org-1', ?)").run(DEP_NEW);
    sqlite.prepare("INSERT INTO deployment VALUES (?, 'p-app')").run(DEP_NEW);
    sqlite.prepare("INSERT INTO resource VALUES (?, 'queue', 'jobs')").run(RESOURCE);
    sqlite
      .prepare("INSERT INTO project_resource_binding VALUES ('p-app', 'QUEUE', ?)")
      .run(RESOURCE);
    const b = batch(QUEUE, {});

    expect((await deliverQueueBatch(env(), b)).delivered).toBe(false);
    expect(calls).toEqual([]);
    expect(b.retryAll).toHaveBeenCalledOnce();
  });
});
