import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { authClient } from "@/lib/auth";
import { Button } from "@solcreek/ui/components/button";

export const Route = createFileRoute("/cli-auth")({
  validateSearch: (search: Record<string, unknown>) => ({
    port: Number(search.port) || 0,
    state: String(search.state || ""),
    expiresAt: search.expiresAt === undefined ? undefined : Number(search.expiresAt),
  }),
  component: CliAuthPage,
});

const MISSING_PARAMS_ERROR = "Missing port or state parameter. Please run `creek login` again.";

const EXPIRED = "This CLI request expired. Start a new sign-in from the terminal or agent.";
const CLEANUP = "Review API Keys in the dashboard and revoke any unused CLI key before retrying.";

function expired(expiresAt: number | undefined) {
  return expiresAt !== undefined && (!Number.isFinite(expiresAt) || Date.now() >= expiresAt);
}

type KeyOutcome =
  | { status: "review" }
  | { status: "creating" }
  | { status: "done" }
  | { status: "error"; error: string };

function CliAuthPage() {
  const { port, state, expiresAt } = Route.useSearch();
  const { data: session, isPending } = authClient.useSession();
  const [outcome, setOutcome] = useState<KeyOutcome>({ status: "review" });
  // Create the key at most once, even if the session object is refreshed.
  const startedRef = useRef(false);
  const paramsMissing =
    !Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{32}$/.test(state);

  useEffect(() => {
    if (expiresAt === undefined || outcome.status !== "review") return;
    const timer = setTimeout(
      () => {
        if (!startedRef.current) setOutcome({ status: "error", error: EXPIRED });
      },
      Math.max(0, expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [expiresAt, outcome.status]);

  useEffect(() => {
    if (isPending || paramsMissing || expired(expiresAt)) return;

    if (!session?.user) {
      const query = new URLSearchParams({ port: String(port), state });
      if (expiresAt !== undefined) query.set("expiresAt", String(expiresAt));
      window.location.href = `/login?redirect=${encodeURIComponent(`/cli-auth?${query}`)}`;
      return;
    }
  }, [session, isPending, port, state, expiresAt, paramsMissing]);

  async function approve() {
    if (!session?.user || paramsMissing || startedRef.current) return;
    startedRef.current = true;
    const fail = (error: string) => setOutcome({ status: "error", error });
    if (expired(expiresAt)) return fail(EXPIRED);
    setOutcome({ status: "creating" });
    const local = `http://localhost:${port}`;
    const legacy = expiresAt === undefined;
    const options = {
      credentials: "omit",
      // Fetch only permits "follow" for opaque legacy responses.
      redirect: legacy ? "follow" : "error",
      cache: "no-store",
      mode: legacy ? "no-cors" : "cors",
    } as const;
    try {
      // Old CLIs answer unknown paths with a 404 and no CORS headers. For
      // those we can only confirm a listener is reachable.
      const ready = await fetch(`${local}/ready`, {
        ...options,
        signal: AbortSignal.timeout(5000),
      });
      if (!legacy && (!ready.ok || (await ready.text()) !== state))
        return fail("Could not confirm this CLI request. Start sign-in again.");
    } catch {
      return fail(
        "Cannot reach the local CLI. Check browser permission for local connections and start sign-in again.",
      );
    }
    if (expired(expiresAt)) return fail(EXPIRED);

    let keyId: string | undefined;
    try {
      const result = await authClient.apiKey.create({ name: `CLI (${new Date().toISOString()})` });
      const key = result.data?.key;
      keyId = result.data?.id;
      if (!key || !keyId) throw new Error("Incomplete key response");
      if (legacy) {
        // Legacy listeners accept only GET. Keep the dashboard open so a
        // connection failure can still trigger cleanup by key ID.
        await fetch(`${local}/callback?` + new URLSearchParams({ key, state }), {
          ...options,
          signal: AbortSignal.timeout(5000),
        });
      } else {
        if (expired(expiresAt)) throw new Error(EXPIRED);
        const response = await fetch(`${local}/callback?state=${state}`, {
          ...options,
          method: "POST",
          body: new URLSearchParams({ key }),
          signal: AbortSignal.timeout(5000),
        });
        if (response.status !== 204) throw new Error("CLI did not acknowledge receipt");
      }
      setOutcome({ status: "done" });
    } catch {
      if (!keyId) return fail(`Failed to create API key. ${CLEANUP}`);
      const deleted = await authClient.apiKey.delete({ keyId }).catch(() => null);
      fail(
        `Could not connect to the CLI. ${deleted?.data?.success ? "The unused key was revoked." : CLEANUP}`,
      );
    }
  }

  const error = paramsMissing
    ? MISSING_PARAMS_ERROR
    : outcome.status === "error"
      ? outcome.error
      : "";
  const status = error ? "error" : isPending || !session?.user ? "checking" : outcome.status;

  return (
    <div className="flex min-h-screen items-center justify-center">
      <div className="w-full max-w-sm space-y-4 p-6 text-center">
        <h1 className="text-2xl font-bold">Creek CLI</h1>

        {status === "checking" && (
          <p className="text-muted-foreground">Checking authentication...</p>
        )}

        {status === "review" && (
          <div className="space-y-4">
            <h2 className="text-lg font-semibold">Connect this computer?</h2>
            <p className="text-sm break-words">
              Signed in as <strong>{session?.user.email}</strong>
            </p>
            <p className="text-sm text-muted-foreground">
              The CLI saves an API key on this computer. The CLI and local agents using it get your
              full access across all teams. They can deploy to production and delete projects and
              data. If you are a platform admin, the key also grants platform admin access.
            </p>
            <p className="text-sm">
              Continue only if you started this sign-in. Your browser may ask to connect to the
              local CLI. Close this tab to cancel.
            </p>
            <Button className="w-full" onClick={approve}>
              Connect Creek CLI
            </Button>
          </div>
        )}

        {status === "creating" && (
          <p className="text-muted-foreground">Connecting to Creek CLI...</p>
        )}

        {status === "done" && (
          <div className="space-y-2">
            <p className="text-success-foreground">Check your terminal or agent</p>
            <p className="text-sm text-muted-foreground">
              Confirm that the CLI verified and saved your key. If it failed, review API Keys and
              revoke any unused CLI key before retrying.
            </p>
          </div>
        )}

        {status === "error" && (
          <div className="space-y-3">
            <p className="text-destructive">{error}</p>
            {error.includes(CLEANUP) && (
              <a className="underline" href="/api-keys">
                Review API Keys
              </a>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
