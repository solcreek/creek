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
  SCHEDULED_ENTRY_MODULE,
  canWrapScheduled,
  scheduledEntryModuleName,
  scheduledEntrySource,
  scheduledProps,
} from "./scheduled-entry.js";

/** Write `main` at `mainModule` next to its entry, and import the entry. */
async function loadEntry(mainModule: string, main: string) {
  const dir = mkdtempSync(join(tmpdir(), "creek-entry-"));
  const mainPath = join(dir, mainModule);
  mkdirSync(dirname(mainPath), { recursive: true });
  writeFileSync(mainPath, main);
  writeFileSync(join(dir, SCHEDULED_ENTRY_MODULE), scheduledEntrySource(mainModule));
  return import(pathToFileURL(join(dir, SCHEDULED_ENTRY_MODULE)).href);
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

describe("scheduledEntryModuleName", () => {
  it("is __creek_entry.mjs when the project has no module of that name", () => {
    expect(scheduledEntryModuleName(["index.js", "server/__creek_entry.mjs"])).toBe(
      "__creek_entry.mjs",
    );
  });

  it("picks the first unused name when the project's modules take it", () => {
    expect(scheduledEntryModuleName(["__creek_entry.mjs", "./__creek_entry_2.mjs"])).toBe(
      "__creek_entry_3.mjs",
    );
  });
});

describe("canWrapScheduled", () => {
  it.each([
    ["index.js", true],
    ["server/index.mjs", true],
    ["worker.cjs", false],
    ["index.py", false],
  ])("%s → %s", (main, expected) => {
    expect(canWrapScheduled(main)).toBe(expected);
  });
});
