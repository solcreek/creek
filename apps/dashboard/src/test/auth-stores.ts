import { authClient } from "@/lib/auth";
import { server } from "./mocks/server.js";

type QueryAtom = {
  get(): Record<string, unknown>;
  set(v: Record<string, unknown>): void;
};

const QUERIES = ["session", "activeOrganization", "listOrganizations"];
const SIGNALS = ["$sessionSignal", "$activeOrgSignal", "$listOrg"];
const SETTLE_TIMEOUT_MS = 2000;

const atoms = () => authClient.$store.atoms as unknown as Record<string, QueryAtom | undefined>;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/**
 * Every better-auth request in flight, counted one by one at the network (MSW)
 * level. The stores' own isRefetching is one flag per query: with two requests
 * for the same query overlapping, it turns false when either ends.
 */
const inFlight = new Set<string>();
server.events.on("request:start", ({ request, requestId }) => {
  if (new URL(request.url).pathname.startsWith("/api/auth/")) inFlight.add(requestId);
});
server.events.on("request:end", ({ requestId }) => {
  inFlight.delete(requestId);
});
// A handler that throws ends its request without request:end (MSW answers it
// with a 500 and emits only this); left in the set it would fail every later
// reset in the file.
server.events.on("unhandledException", ({ requestId }) => {
  inFlight.delete(requestId);
});

/**
 * better-auth keeps the session and the organization queries in module-level
 * nanostores, shared by every test in a file, and nothing ties a response to
 * the request that is current: a refetch keeps the old data until an answer
 * lands (useAuthQuery's onRequest leaves `data` as it is), and whichever
 * answer lands last wins. So a test could render on the previous test's team,
 * or have a request the previous test started (against its handlers) land
 * after its own reset. Under load the cloudflare-panel "no active team" test
 * did both, sending 'test-team' where it expected 'second-team'.
 *
 * This first lets every auth request already in flight land, then puts the
 * queries back to their never-loaded state (data null, pending), asks for
 * fresh answers from the handlers installed now, and waits for those too: no
 * answer from before can arrive afterwards. Install a test's handlers first,
 * then await it. Throws if requests are still running after the timeout, so
 * an incomplete reset never passes for a clean one.
 */
export async function resetAuthStores(): Promise<void> {
  await drained();
  for (const name of QUERIES) {
    const atom = atoms()[name];
    if (atom) {
      atom.set({ ...atom.get(), data: null, error: null, isPending: true, isRefetching: false });
    }
  }
  for (const signal of SIGNALS) authClient.$store.notify(signal);
  await drained();
}

/** Until no auth request is in flight and the last answers have been applied. */
async function drained(): Promise<void> {
  await tick(); // let refetches just asked for start
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (inFlight.size > 0) {
    if (Date.now() > deadline) {
      throw new Error(
        `resetAuthStores: ${inFlight.size} auth request(s) still running after ${SETTLE_TIMEOUT_MS} ms`,
      );
    }
    await tick(5);
  }
  await tick(); // the stores apply an answer after the response resolves
}
