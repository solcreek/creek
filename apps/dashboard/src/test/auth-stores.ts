import { authClient } from "@/lib/auth";

type QueryAtom = {
  get(): Record<string, unknown>;
  set(v: Record<string, unknown>): void;
};

const QUERIES = ["session", "activeOrganization", "listOrganizations"];
const SIGNALS = ["$sessionSignal", "$activeOrgSignal", "$listOrg"];

const atoms = () => authClient.$store.atoms as unknown as Record<string, QueryAtom | undefined>;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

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
 * This puts every query back to its never-loaded state (data null, pending),
 * asks for fresh answers from the handlers installed now, and waits until no
 * request is in flight, so nothing from before can land afterwards. Install a
 * test's handlers first, then await it.
 */
export async function resetAuthStores(): Promise<void> {
  for (const name of QUERIES) {
    const atom = atoms()[name];
    if (atom) {
      atom.set({ ...atom.get(), data: null, error: null, isPending: true, isRefetching: false });
    }
  }
  for (const signal of SIGNALS) authClient.$store.notify(signal);
  await settled();
}

/** Until no mounted query is fetching (bounded, so a stuck mock cannot hang a test). */
async function settled(): Promise<void> {
  await tick(); // let the refetches start: they set isRefetching on request
  const deadline = Date.now() + 2000;
  while (QUERIES.some((name) => atoms()[name]?.get().isRefetching === true)) {
    if (Date.now() > deadline) return;
    await tick(10);
  }
}
