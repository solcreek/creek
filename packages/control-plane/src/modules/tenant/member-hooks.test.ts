import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { createFixture, type Fixture } from "./scoped-key-fixture.js";

/**
 * A change to a team's members reaches the team's Creek-managed Access
 * applications: Better Auth's member hooks hand a sync to waitUntil. The sync
 * itself is tested in domains/access-managed.test.ts.
 */

const synced = vi.hoisted(() => [] as string[]);
vi.mock("../domains/access-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../domains/access-sync.js")>()),
  syncTeamManagedAccess: async (_env: unknown, teamId: string) => {
    synced.push(teamId);
  },
}));

const ORIGIN = "http://localhost:5173";

let f: Fixture;

beforeEach(() => {
  synced.length = 0;
  f = createFixture();
});

afterEach(() => f.cleanup());

describe("member changes sync the team's managed Access", () => {
  test("removing a member schedules a sync of that team", async () => {
    const owner = await f.signUp("owner@acme.com");
    const other = await f.signUp("leaver@acme.com");
    await f.sql(
      "INSERT INTO member (id, userId, organizationId, role, createdAt) VALUES ('m-x', ?, ?, 'member', ?)",
      other.userId,
      owner.orgId,
      Math.floor(Date.now() / 1000),
    );
    synced.length = 0;

    const res = await f.call(
      "POST",
      "/api/auth/organization/remove-member",
      { cookie: owner.cookie, origin: ORIGIN },
      { memberIdOrEmail: "leaver@acme.com", organizationId: owner.orgId },
    );
    expect(res.status).toBe(200);
    await f.settle();
    expect(synced).toEqual([owner.orgId]);
  });
});
