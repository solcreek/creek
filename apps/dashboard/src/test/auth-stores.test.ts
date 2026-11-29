import { describe, test, expect } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "./mocks/server.js";
import { authClient } from "../lib/auth.js";
import { resetAuthStores } from "./auth-stores.js";

const API_URL = "http://localhost:8787";
const ORG_URL = `${API_URL}/api/auth/organization/get-full-organization`;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

type Atom = {
  get(): { data: unknown };
  listen(cb: () => void): () => void;
};
const activeOrg = () =>
  (authClient.$store.atoms as unknown as Record<string, Atom>).activeOrganization;

describe("resetAuthStores", () => {
  test("an older request that answers after the reset's own cannot overwrite it", async () => {
    // Keep the query mounted, as a rendered component would.
    const unlisten = activeOrg().listen(() => {});
    try {
      // Two requests from "the previous test", overlapping: a slow one, then a
      // fast one. When the fast one ends the store's isRefetching turns false
      // while the slow one still runs; only counting requests sees it.
      server.use(
        http.get(ORG_URL, async () => {
          await tick(200);
          return HttpResponse.json({ id: "org-old", slug: "old-team" });
        }),
      );
      authClient.$store.notify("$activeOrgSignal");
      await tick();
      server.use(http.get(ORG_URL, () => HttpResponse.json({ id: "org-mid", slug: "mid-team" })));
      authClient.$store.notify("$activeOrgSignal");
      await tick(); // both in flight now

      // This test's handler: no active team, answering at once.
      server.use(http.get(ORG_URL, () => HttpResponse.json(null)));
      await resetAuthStores();

      expect(activeOrg().get().data).toBeNull();
      await tick(300); // well past the old request
      expect(activeOrg().get().data).toBeNull();
    } finally {
      unlisten();
    }
  });

  test("a handler that throws does not leave its request counted forever", async () => {
    const unlisten = activeOrg().listen(() => {});
    try {
      server.use(
        http.get(ORG_URL, () => {
          throw new Error("handler bug");
        }),
      );
      authClient.$store.notify("$activeOrgSignal");
      await tick(50);
      server.use(http.get(ORG_URL, () => HttpResponse.json(null)));
      await expect(resetAuthStores()).resolves.toBeUndefined();
    } finally {
      unlisten();
    }
  });

  test("a request still running at the deadline fails the reset", async () => {
    const unlisten = activeOrg().listen(() => {});
    try {
      server.use(
        http.get(ORG_URL, async () => {
          await tick(2600);
          return HttpResponse.json(null);
        }),
      );
      await expect(resetAuthStores()).rejects.toThrow(/still running/);
      await tick(700); // let it finish before the next test
    } finally {
      unlisten();
    }
  }, 10_000);
});
