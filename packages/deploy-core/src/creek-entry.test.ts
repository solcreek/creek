// @ts-nocheck — Node.js test: it writes the generated entry to disk and
// imports it, under vitest (Node), not workerd. deploy-core's tsconfig carries
// only Workers types, so type checking is off for this one file, as in
// control-plane's schema-audit.test.ts.
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CREEK_ENTRY_MODULE,
  canWrapEntry,
  creekEntryModuleName,
  creekEntrySource,
  queueProps,
  queueWireMessage,
  scheduledProps,
} from "./creek-entry.js";

/** Write `main` at `mainModule` next to its entry, and import the entry. */
async function loadEntry(mainModule: string, main: string) {
  const dir = mkdtempSync(join(tmpdir(), "creek-entry-"));
  const mainPath = join(dir, mainModule);
  mkdirSync(dirname(mainPath), { recursive: true });
  writeFileSync(mainPath, main);
  writeFileSync(join(dir, CREEK_ENTRY_MODULE), creekEntrySource(mainModule));
  return import(pathToFileURL(join(dir, CREEK_ENTRY_MODULE)).href);
}

const CRON = scheduledProps("*/5 * * * *", Date.UTC(2026, 10, 30, 12, 5));

const OBJECT_MAIN = `
export class Counter {}
export const calls = [];
export default {
  name: "app",
  async fetch(request, env, ctx) {
    calls.push(["fetch", this.name, request.url, env.KEY, ctx.props]);
    return new Response("page");
  },
  async scheduled(controller, env, ctx) {
    calls.push(["scheduled", this.name, controller.cron, controller.scheduledTime, env.KEY]);
    if (env.FAIL) throw new Error("job failed");
  },
  async queue(batch, env) {
    calls.push(["queue", this.name, batch, env.KEY]);
  },
};
`;

describe("scheduled entry: handler object", () => {
  it("passes a visitor's request to the project's fetch unchanged", async () => {
    const mod = await loadEntry("index.js", OBJECT_MAIN);
    const res = await mod.default.fetch(
      new Request("https://app.example/x"),
      { KEY: "k" },
      { props: {} },
    );
    expect(await res.text()).toBe("page");
    expect(mod.calls).toEqual([["fetch", "app", "https://app.example/x", "k", {}]]);
  });

  it("runs scheduled() for a cron call and answers 204", async () => {
    const mod = await loadEntry("index.js", OBJECT_MAIN);
    const res = await mod.default.fetch(
      new Request("https://app.example/"),
      { KEY: "k" },
      { props: CRON },
    );
    expect(res.status).toBe(204);
    expect(mod.calls).toEqual([
      ["scheduled", "app", "*/5 * * * *", Date.UTC(2026, 10, 30, 12, 5), "k"],
    ]);
  });

  it("answers 500 with the error when scheduled() throws", async () => {
    const mod = await loadEntry("index.js", OBJECT_MAIN);
    const res = await mod.default.fetch(
      new Request("https://app.example/"),
      { FAIL: true },
      { props: CRON },
    );
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("job failed");
  });

  it("answers 501 when the project has no scheduled()", async () => {
    const mod = await loadEntry(
      "index.js",
      `export default { fetch() { return new Response("page"); } };`,
    );
    const res = await mod.default.fetch(new Request("https://app.example/"), {}, { props: CRON });
    expect(res.status).toBe(501);
    expect(mod.default.scheduled).toBeUndefined();
  });

  it("keeps the project's other handlers and named exports", async () => {
    const mod = await loadEntry("index.js", OBJECT_MAIN);
    expect(typeof mod.Counter).toBe("function");
    await mod.default.queue("batch", { KEY: "k" });
    expect(mod.calls).toEqual([["queue", "app", "batch", "k"]]);
    expect(mod.default.email).toBeUndefined();
  });

  it("imports a main module in a subdirectory", async () => {
    const mod = await loadEntry("server/entry.mjs", OBJECT_MAIN);
    const res = await mod.default.fetch(new Request("https://app.example/"), {}, { props: CRON });
    expect(res.status).toBe(204);
  });
});

describe("scheduled entry: waitUntil work", () => {
  // scheduled() hands a job to ctx.waitUntil and returns at once.
  const DEFERRING_MAIN = `
export const log = [];
export default {
  fetch() { return new Response("page"); },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      new Promise((resolve) => setTimeout(resolve, 20)).then(() => {
        log.push("job done");
        if (env.FAIL) throw new Error("job failed");
        ctx.waitUntil(Promise.resolve().then(() => log.push("follow-up done")));
      }),
    );
    log.push("returned");
  },
};
`;

  it("answers only after the work handed to waitUntil, including work it hands on", async () => {
    const mod = await loadEntry("index.js", DEFERRING_MAIN);
    const outer = { props: CRON, waitUntil: () => {}, passThroughOnException: () => {} };

    const res = await mod.default.fetch(new Request("https://app.example/"), {}, outer);
    mod.log.push(`answered ${res.status}`);

    expect(mod.log).toEqual(["returned", "job done", "follow-up done", "answered 204"]);
  });

  it("answers 500 when that work fails", async () => {
    const mod = await loadEntry("index.js", DEFERRING_MAIN);
    const res = await mod.default.fetch(
      new Request("https://app.example/"),
      { FAIL: true },
      { props: CRON, waitUntil: () => {} },
    );
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("job failed");
  });

  it("still waits for longer work when one job fails early, then answers 500", async () => {
    const mod = await loadEntry(
      "index.js",
      `export const log = [];
export default {
  fetch() {},
  scheduled(controller, env, ctx) {
    ctx.waitUntil(Promise.reject(new Error("quick job failed")));
    ctx.waitUntil(new Promise((r) => setTimeout(r, 30)).then(() => log.push("slow job done")));
  },
};`,
    );
    const res = await mod.default.fetch(
      new Request("https://app.example/"),
      {},
      { props: CRON, waitUntil: () => {} },
    );
    mod.log.push(`answered ${res.status}`);

    expect(mod.log).toEqual(["slow job done", "answered 500"]);
    expect(await res.text()).toContain("quick job failed");
  });

  it("waits for work handed off before scheduled() threw", async () => {
    const mod = await loadEntry(
      "index.js",
      `export const log = [];
export default {
  fetch() {},
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(new Promise((r) => setTimeout(r, 20)).then(() => log.push("job done")));
    throw new Error("handler failed");
  },
};`,
    );
    const res = await mod.default.fetch(
      new Request("https://app.example/"),
      {},
      { props: CRON, waitUntil: () => {} },
    );
    mod.log.push(`answered ${res.status}`);

    expect(mod.log).toEqual(["job done", "answered 500"]);
    expect(await res.text()).toContain("handler failed");
  });

  it("leaves the rest of the context as it was", async () => {
    const mod = await loadEntry(
      "index.js",
      `export default {
        fetch() {},
        scheduled(controller, env, ctx) { ctx.passThroughOnException(); env.seen = ctx.props; },
      };`,
    );
    let passed = false;
    const env: Record<string, unknown> = {};
    const outer = {
      props: CRON,
      waitUntil: () => {},
      passThroughOnException: () => (passed = true),
    };

    expect((await mod.default.fetch(new Request("https://app.example/"), env, outer)).status).toBe(
      204,
    );
    expect(passed).toBe(true);
    expect(env.seen).toEqual(CRON);
  });

  it("waits for a WorkerEntrypoint's this.ctx.waitUntil work, then restores its ctx", async () => {
    const mod = await loadEntry(
      "index.js",
      `export const log = [];
class Entrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export default class App extends Entrypoint {
  fetch() { return new Response("page"); }
  scheduled() {
    this.ctx.waitUntil(new Promise((r) => setTimeout(r, 20)).then(() => log.push("job done")));
  }
}`,
    );
    const outer = { props: CRON, waitUntil: () => {} };
    const app = new mod.default(outer, {});

    const res = await app.fetch(new Request("https://app.example/"));
    mod.log.push(`answered ${res.status}`);

    expect(mod.log).toEqual(["job done", "answered 204"]);
    expect(app.ctx).toBe(outer);
  });
});

describe("scheduled entry: WorkerEntrypoint class", () => {
  const CLASS_MAIN = `
export const calls = [];
class Entrypoint {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
}
export default class App extends Entrypoint {
  async fetch(request) {
    calls.push(["fetch", request.url, this.env.KEY]);
    return new Response("page");
  }
  async scheduled(controller) {
    calls.push(["scheduled", controller.cron, this.env.KEY]);
  }
}
`;

  it("passes a visitor's request to the project's fetch", async () => {
    const mod = await loadEntry("index.js", CLASS_MAIN);
    const app = new mod.default({ props: {} }, { KEY: "k" });
    expect(await (await app.fetch(new Request("https://app.example/x"))).text()).toBe("page");
    expect(mod.calls).toEqual([["fetch", "https://app.example/x", "k"]]);
  });

  it("runs scheduled() for a cron call", async () => {
    const mod = await loadEntry("index.js", CLASS_MAIN);
    const app = new mod.default({ props: CRON }, { KEY: "k" });
    expect((await app.fetch(new Request("https://app.example/"))).status).toBe(204);
    expect(mod.calls).toEqual([["scheduled", "*/5 * * * *", "k"]]);
  });
});

describe("creek entry: queue batches", () => {
  const QUEUE = queueProps("creek-q-1234abcd");

  function wire(...bodies: unknown[]) {
    return bodies.map((body, i) =>
      queueWireMessage({
        id: `m${i + 1}`,
        timestamp: new Date(Date.UTC(2026, 10, 30, 12, i)),
        attempts: 1,
        body,
      }),
    );
  }

  function call(messages: unknown[]) {
    return new Request("https://app.example/__creek/queue", {
      method: "POST",
      body: JSON.stringify({ messages }),
    });
  }

  const QUEUE_MAIN = `
export const seen = [];
export default {
  name: "app",
  fetch() { return new Response("page"); },
  async queue(batch, env, ctx) {
    seen.push({ app: this.name, queue: batch.queue, env: env.KEY, props: ctx.props });
    for (const m of batch.messages) {
      seen.push({ id: m.id, body: m.body, attempts: m.attempts, at: m.timestamp.toISOString() });
      if (m.body.do === "ack") m.ack();
      if (m.body.do === "retry") m.retry({ delaySeconds: 30 });
    }
    if (env.FAIL) throw new Error("queue handler failed");
  },
};
`;

  it("hands the batch to queue() and answers one decision per message", async () => {
    const mod = await loadEntry("index.js", QUEUE_MAIN);
    const res = await mod.default.fetch(
      call(wire({ do: "ack" }, { do: "retry" }, { do: "nothing" })),
      { KEY: "k" },
      { props: QUEUE, waitUntil: () => {} },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("creek-queue-answer")).toBe("1");
    expect(await res.json()).toEqual({
      results: [
        { id: "m1", action: "ack" },
        { id: "m2", action: "retry", delaySeconds: 30 },
        // Undecided, and the handler succeeded: acked, as on Cloudflare.
        { id: "m3", action: "ack" },
      ],
      error: null,
    });
    expect(mod.seen[0]).toEqual({ app: "app", queue: "creek-q-1234abcd", env: "k", props: QUEUE });
    expect(mod.seen[1]).toEqual({
      id: "m1",
      body: { do: "ack" },
      attempts: 1,
      at: "2026-11-30T12:00:00.000Z",
    });
  });

  it("retries the undecided messages when the handler throws, keeping explicit acks", async () => {
    const mod = await loadEntry("index.js", QUEUE_MAIN);
    const res = await mod.default.fetch(
      call(wire({ do: "ack" }, { do: "nothing" })),
      { FAIL: true },
      { props: QUEUE, waitUntil: () => {} },
    );

    const body = await res.json();
    expect(body.results).toEqual([
      { id: "m1", action: "ack" },
      { id: "m2", action: "retry" },
    ]);
    expect(body.error).toContain("queue handler failed");
  });

  it("applies ackAll and retryAll to the messages left undecided", async () => {
    const mod = await loadEntry(
      "index.js",
      `export default {
        fetch() {},
        queue(batch, env) {
          batch.messages[0].ack();
          if (env.ALL === "retry") batch.retryAll({ delaySeconds: 5 });
          else batch.ackAll();
        },
      };`,
    );
    const ctx = { props: QUEUE, waitUntil: () => {} };

    const retried = await (
      await mod.default.fetch(call(wire({}, {})), { ALL: "retry" }, ctx)
    ).json();
    expect(retried.results).toEqual([
      { id: "m1", action: "ack" },
      { id: "m2", action: "retry", delaySeconds: 5 },
    ]);
    const acked = await (await mod.default.fetch(call(wire({}, {})), {}, ctx)).json();
    expect(acked.results.map((r) => r.action)).toEqual(["ack", "ack"]);
  });

  it("keeps a message's first decision, and the batch's, as Cloudflare does", async () => {
    const mod = await loadEntry(
      "index.js",
      `export default {
        fetch() {},
        queue(batch) {
          const [a, b] = batch.messages;
          a.retry({ delaySeconds: 30 });
          a.ack();
          b.ack();
          b.retry();
          batch.retryAll({ delaySeconds: 9 });
          batch.ackAll();
        },
      };`,
    );
    const res = await mod.default.fetch(
      call(wire({}, {}, {})),
      {},
      {
        props: QUEUE,
        waitUntil: () => {},
      },
    );

    expect((await res.json()).results).toEqual([
      { id: "m1", action: "retry", delaySeconds: 30 },
      { id: "m2", action: "ack" },
      { id: "m3", action: "retry", delaySeconds: 9 },
    ]);
  });

  it("ignores a message's ack or retry after the batch is decided, as Cloudflare does", async () => {
    const mod = await loadEntry(
      "index.js",
      `export default {
        fetch() {},
        queue(batch, env) {
          if (env.ALL === "ack") batch.ackAll();
          else batch.retryAll({ delaySeconds: 9 });
          batch.messages[0].retry();
          batch.messages[1].ack();
        },
      };`,
    );
    const ctx = { props: QUEUE, waitUntil: () => {} };

    const acked = await (await mod.default.fetch(call(wire({}, {})), { ALL: "ack" }, ctx)).json();
    expect(acked.results.map((r) => r.action)).toEqual(["ack", "ack"]);
    const retried = await (await mod.default.fetch(call(wire({}, {})), {}, ctx)).json();
    expect(retried.results).toEqual([
      { id: "m1", action: "retry", delaySeconds: 9 },
      { id: "m2", action: "retry", delaySeconds: 9 },
    ]);
  });

  it("carries a binary body as bytes, and a Date as its ISO string", async () => {
    const mod = await loadEntry(
      "index.js",
      `export const seen = [];
export default {
  fetch() {},
  queue(batch) { for (const m of batch.messages) seen.push(m.body); },
};`,
    );
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    await mod.default.fetch(
      call(wire(bytes.buffer, bytes.subarray(3), new Date(Date.UTC(2026, 0, 1)))),
      {},
      { props: QUEUE, waitUntil: () => {} },
    );

    expect(mod.seen[0]).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(mod.seen[0])]).toEqual([0, 1, 2, 253, 254, 255]);
    expect([...new Uint8Array(mod.seen[1])]).toEqual([253, 254, 255]);
    expect(mod.seen[2]).toBe("2026-01-01T00:00:00.000Z");
  });

  it("delivers an object body that looks like the binary encoding as it is", async () => {
    const mod = await loadEntry(
      "index.js",
      `export const seen = [];
export default {
  fetch() {},
  queue(batch) { for (const m of batch.messages) seen.push(m.body); },
};`,
    );
    const body = { $creekBytes: "Bwg=", encoding: "base64", job: "process" };
    const res = await mod.default.fetch(
      call(wire(body, "Bwg=")),
      {},
      {
        props: QUEUE,
        waitUntil: () => {},
      },
    );

    expect(res.status).toBe(200);
    expect(mod.seen).toEqual([body, "Bwg="]);
  });

  it("refuses a body that cannot travel as JSON", () => {
    expect(() => wire(10n)).toThrow();
  });

  it.each([
    ["a Map", new Map([["a", 1]])],
    ["a Set", new Set([1])],
    ["a Map nested in an object", { tags: new Map() }],
    ["a Set nested in an array", [new Set([1])]],
    ["binary nested in an object", { data: new Uint8Array([1]) }],
    ["a RegExp", /x/],
    ["NaN", { n: Number.NaN }],
  ])("refuses %s, which JSON would empty without complaint", (_label, body) => {
    expect(() => wire(body)).toThrow(TypeError);
  });

  it("accepts plain values, null-prototype objects and Dates", () => {
    const bare = Object.assign(Object.create(null), { a: 1 });
    expect(
      wire({ a: [1, "x", null, true] }, bare, { at: new Date(0) }, null).map((m) => m.body),
    ).toEqual([{ a: [1, "x", null, true] }, bare, { at: new Date(0) }, null]);
  });

  it("waits for queue() waitUntil work, and counts it failing as the handler failing", async () => {
    const mod = await loadEntry(
      "index.js",
      `export const log = [];
export default {
  fetch() {},
  queue(batch, env, ctx) {
    ctx.waitUntil(new Promise((r) => setTimeout(r, 20)).then(() => {
      log.push("job done");
      throw new Error("deferred job failed");
    }));
  },
};`,
    );
    const res = await mod.default.fetch(call(wire({})), {}, { props: QUEUE, waitUntil: () => {} });
    mod.log.push("answered");

    expect(mod.log).toEqual(["job done", "answered"]);
    const body = await res.json();
    expect(body.results).toEqual([{ id: "m1", action: "retry" }]);
    expect(body.error).toContain("deferred job failed");
  });

  it("answers 501 without a queue() handler, and 400 without a batch", async () => {
    const plain = await loadEntry(
      "index.js",
      `export default { fetch() { return new Response("page"); } };`,
    );
    const ctx = { props: QUEUE, waitUntil: () => {} };
    expect((await plain.default.fetch(call(wire({})), {}, ctx)).status).toBe(501);

    const mod = await loadEntry("index.js", QUEUE_MAIN);
    const bad = new Request("https://app.example/", { method: "POST", body: "not json" });
    expect((await mod.default.fetch(bad, {}, ctx)).status).toBe(400);
  });

  it("delivers to a WorkerEntrypoint's queue(), with this.ctx tracking its waitUntil", async () => {
    const mod = await loadEntry(
      "index.js",
      `export const log = [];
class Entrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export default class App extends Entrypoint {
  fetch() { return new Response("page"); }
  queue(batch) {
    this.ctx.waitUntil(new Promise((r) => setTimeout(r, 20)).then(() => log.push("job done")));
    batch.messages[0].retry();
  }
}`,
    );
    const outer = { props: QUEUE, waitUntil: () => {} };
    const app = new mod.default(outer, {});

    const res = await app.fetch(call(wire({})));
    mod.log.push("answered");

    expect(mod.log).toEqual(["job done", "answered"]);
    expect((await res.json()).results).toEqual([{ id: "m1", action: "retry" }]);
    expect(app.ctx).toBe(outer);
  });

  it("still passes a visitor's request to fetch", async () => {
    const mod = await loadEntry("index.js", QUEUE_MAIN);
    const res = await mod.default.fetch(call(wire({})), {}, { props: {}, waitUntil: () => {} });
    expect(await res.text()).toBe("page");
    expect(mod.seen).toEqual([]);
  });
});

describe("creekEntryModuleName", () => {
  it("is __creek_entry.mjs when the project has no module of that name", () => {
    expect(creekEntryModuleName(["index.js", "server/__creek_entry.mjs"])).toBe(
      "__creek_entry.mjs",
    );
  });

  it("picks the first unused name when the project's modules take it", () => {
    expect(creekEntryModuleName(["__creek_entry.mjs", "./__creek_entry_2.mjs"])).toBe(
      "__creek_entry_3.mjs",
    );
  });
});

describe("canWrapEntry", () => {
  it.each([
    ["index.js", true],
    ["server/index.mjs", true],
    ["worker.cjs", false],
    ["index.py", false],
  ])("%s → %s", (main, expected) => {
    expect(canWrapEntry(main)).toBe(expected);
  });
});
