import { describe, test, expect, vi, beforeEach } from "vitest";

// Provisioning calls the Cloudflare API; stand in for it so the test is about
// which bindings a sandbox gets.
vi.mock("@solcreek/deploy-core", () => ({
  createD1Database: vi.fn(async (_env: unknown, name: string) => `d1:${name}`),
  createR2Bucket: vi.fn(async () => undefined),
  createKVNamespace: vi.fn(async (_env: unknown, name: string) => `kv:${name}`),
}));

import { createD1Database, createKVNamespace, createR2Bucket } from "@solcreek/deploy-core";
import {
  MAX_SANDBOX_D1,
  MAX_SANDBOX_KV,
  MAX_SANDBOX_R2,
  MAX_SANDBOX_RESOURCES,
  migrationDatabase,
  provisionSandboxResources,
  validateSandboxBindings,
} from "./provision.js";
import type { Env } from "./types.js";

const env = {} as Env;

beforeEach(() => vi.clearAllMocks());

describe("provisionSandboxResources: binding names match production (#61)", () => {
  test("a database is bound as DATABASE and as the DB alias, one database", async () => {
    const { bindings, provisioned } = await provisionSandboxResources(env, "abc123", [
      { type: "d1", bindingName: "DATABASE" },
    ]);

    expect(bindings).toEqual([
      { type: "d1", name: "DATABASE", id: "d1:sbox-abc123-database" },
      { type: "d1", name: "DB", id: "d1:sbox-abc123-database" },
    ]);
    // The alias is a second name for the same database, not a second database:
    // one resource created, one recorded for cleanup.
    expect(createD1Database).toHaveBeenCalledTimes(1);
    expect(provisioned.d1).toEqual([
      { binding: "DATABASE", name: "sbox-abc123-database", id: "d1:sbox-abc123-database" },
    ]);
  });

  test("a cache is bound as CACHE and as the KV alias", async () => {
    const { bindings } = await provisionSandboxResources(env, "abc123", [
      { type: "kv", bindingName: "CACHE" },
    ]);
    expect(bindings.map((b) => b.name)).toEqual(["CACHE", "KV"]);
    expect(bindings[1]).toMatchObject({
      type: "kv_namespace",
      namespace_id: "kv:sbox-abc123-cache",
    });
  });

  test("a binding the project already calls DB is not shadowed by the alias", async () => {
    const { bindings } = await provisionSandboxResources(env, "abc123", [
      { type: "d1", bindingName: "DATABASE" },
      { type: "r2", bindingName: "DB" },
    ]);
    expect(bindings.filter((b) => b.name === "DB")).toEqual([
      { type: "r2_bucket", name: "DB", bucket_name: "sbox-abc123-db" },
    ]);
  });
});

describe("provisionSandboxResources: DATABASE and DB declared together", () => {
  test("share one database, in either order", async () => {
    for (const names of [
      ["DATABASE", "DB"],
      ["DB", "DATABASE"],
    ]) {
      vi.clearAllMocks();
      const { bindings, provisioned } = await provisionSandboxResources(
        env,
        "abc123",
        names.map((bindingName) => ({ type: "d1", bindingName })),
      );
      const id = `d1:sbox-abc123-${names[0].toLowerCase()}`;
      expect(bindings).toEqual([
        { type: "d1", name: names[0], id },
        { type: "d1", name: names[1], id },
      ]);
      expect(createD1Database).toHaveBeenCalledTimes(1);
      expect(provisioned.d1).toHaveLength(1);
    }
  });

  test("does not share a partner's resource of another type", async () => {
    const { bindings } = await provisionSandboxResources(env, "abc123", [
      { type: "kv", bindingName: "DB" },
      { type: "d1", bindingName: "DATABASE" },
    ]);
    expect(createD1Database).toHaveBeenCalledTimes(1);
    expect(bindings).toEqual([
      { type: "kv_namespace", name: "DB", namespace_id: "kv:sbox-abc123-db" },
      { type: "d1", name: "DATABASE", id: "d1:sbox-abc123-database" },
    ]);
  });

  test("CACHE and KV share one namespace", async () => {
    const { bindings, provisioned } = await provisionSandboxResources(env, "abc123", [
      { type: "kv", bindingName: "CACHE" },
      { type: "kv", bindingName: "KV" },
    ]);
    expect(bindings).toEqual([
      { type: "kv_namespace", name: "CACHE", namespace_id: "kv:sbox-abc123-cache" },
      { type: "kv_namespace", name: "KV", namespace_id: "kv:sbox-abc123-cache" },
    ]);
    expect(provisioned.kv).toHaveLength(1);
  });
});

describe("provisionSandboxResources: one name, one binding", () => {
  test("refuses a name declared with two types, before creating anything", async () => {
    await expect(
      provisionSandboxResources(env, "abc123", [
        { type: "d1", bindingName: "DATABASE" },
        { type: "r2", bindingName: "IMAGES" },
        { type: "images", bindingName: "IMAGES" },
      ]),
    ).rejects.toThrow("IMAGES is declared as both r2 and images");
    expect(createD1Database).not.toHaveBeenCalled();
  });

  test("binds a requirement declared twice with one type once", async () => {
    const { bindings } = await provisionSandboxResources(env, "abc123", [
      { type: "images", bindingName: "IMAGES" },
      { type: "images", bindingName: "IMAGES" },
    ]);
    expect(bindings).toEqual([{ type: "images", name: "IMAGES" }]);
  });
});

describe("migrationDatabase", () => {
  test("is the database DATABASE and DB share", async () => {
    const { provisioned } = await provisionSandboxResources(env, "abc123", [
      { type: "d1", bindingName: "DATABASE" },
      { type: "d1", bindingName: "DB" },
    ]);
    expect(migrationDatabase(provisioned)?.id).toBe("d1:sbox-abc123-database");
  });

  test("prefers DATABASE over other D1s, then DB, else the first D1, else none", async () => {
    const d1 = (binding: string) => ({ binding, name: binding, id: binding });
    expect(migrationDatabase({ d1: [d1("AUDIT"), d1("DATABASE")] })?.binding).toBe("DATABASE");
    expect(migrationDatabase({ d1: [d1("AUDIT"), d1("DB")] })?.binding).toBe("DB");
    expect(migrationDatabase({ d1: [d1("AUDIT"), d1("MAIN")] })?.binding).toBe("AUDIT");
    expect(migrationDatabase({})).toBeUndefined();
  });
});

describe("validateSandboxBindings & resource limits", () => {
  test("exports expected resource limits", () => {
    expect(MAX_SANDBOX_D1).toBe(1);
    expect(MAX_SANDBOX_R2).toBe(1);
    expect(MAX_SANDBOX_KV).toBe(1);
    expect(MAX_SANDBOX_RESOURCES).toBe(3);
  });

  test("rejects worker_loader before any D1/R2/KV is created", async () => {
    await expect(
      provisionSandboxResources(env, "abc123", [
        { type: "d1", bindingName: "DB" },
        { type: "r2", bindingName: "MEDIA" },
        { type: "kv", bindingName: "CACHE" },
        { type: "worker_loader", bindingName: "LOADER" },
      ]),
    ).rejects.toThrow("worker_loader binding is not allowed in anonymous sandboxes");
    expect(createD1Database).not.toHaveBeenCalled();
    expect(createR2Bucket).not.toHaveBeenCalled();
    expect(createKVNamespace).not.toHaveBeenCalled();
  });

  test("rejects >1 D1 before creating any resource", async () => {
    await expect(
      provisionSandboxResources(env, "abc123", [
        { type: "d1", bindingName: "DB" },
        { type: "d1", bindingName: "AUDIT" },
      ]),
    ).rejects.toThrow(/at most 1 D1 database/);
    expect(createD1Database).not.toHaveBeenCalled();
  });

  test("DATABASE + DB alias counts as 1 D1 and is allowed", () => {
    expect(() =>
      validateSandboxBindings([
        { type: "d1", bindingName: "DATABASE" },
        { type: "d1", bindingName: "DB" },
      ]),
    ).not.toThrow();
  });

  test("rejects >1 R2 before creating any resource", async () => {
    await expect(
      provisionSandboxResources(env, "abc123", [
        { type: "r2", bindingName: "MEDIA" },
        { type: "r2", bindingName: "ASSETS_B" },
      ]),
    ).rejects.toThrow(/at most 1 R2 bucket/);
    expect(createR2Bucket).not.toHaveBeenCalled();
  });

  test("rejects >1 KV before creating any resource", async () => {
    await expect(
      provisionSandboxResources(env, "abc123", [
        { type: "kv", bindingName: "CACHE" },
        { type: "kv", bindingName: "SESSIONS" },
      ]),
    ).rejects.toThrow(/at most 1 KV namespace/);
    expect(createKVNamespace).not.toHaveBeenCalled();
  });

  test("CACHE + KV alias counts as 1 KV and is allowed", () => {
    expect(() =>
      validateSandboxBindings([
        { type: "kv", bindingName: "CACHE" },
        { type: "kv", bindingName: "KV" },
      ]),
    ).not.toThrow();
  });

  test("allows 1 D1 + 1 R2 + 1 KV (total 3)", async () => {
    const { bindings, provisioned } = await provisionSandboxResources(env, "abc123", [
      { type: "d1", bindingName: "DATABASE" },
      { type: "d1", bindingName: "DB" },
      { type: "r2", bindingName: "MEDIA" },
      { type: "kv", bindingName: "CACHE" },
      { type: "kv", bindingName: "KV" },
    ]);
    expect(createD1Database).toHaveBeenCalledTimes(1);
    expect(createR2Bucket).toHaveBeenCalledTimes(1);
    expect(createKVNamespace).toHaveBeenCalledTimes(1);
    expect(provisioned.d1).toHaveLength(1);
    expect(provisioned.r2).toHaveLength(1);
    expect(provisioned.kv).toHaveLength(1);
    expect(bindings.length).toBeGreaterThanOrEqual(5);
  });
});
