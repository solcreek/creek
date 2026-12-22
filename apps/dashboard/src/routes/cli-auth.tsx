import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { openCliTab } from "@/lib/cli-connection";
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
  | { status: "review" | "fallback" }
  | { status: "creating" }
  | { status: "done" }
  | { status: "unconfirmed"; keyName: string }
  | { status: "error"; error: string };

function CliAuthPage() {
  const request = Route.useSearch();
  const { port, state, expiresAt } = request;
  return <CliAuthRequest key={[port, state, expiresAt].join(":")} {...request} />;
}

function CliAuthRequest({ port, state, expiresAt }: ReturnType<typeof Route.useSearch>) {
  const { data: session, isPending } = authClient.useSession();
  const [outcome, setOutcome] = useState<KeyOutcome>({ status: "review" });
  // Create the key at most once, even if the session object is refreshed.
  const startedRef = useRef(false);
  const paramsMissing =
    !Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{32}$/.test(state);

  useEffect(() => {
    if (expiresAt === undefined || (outcome.status !== "review" && outcome.status !== "fallback"))
      return;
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
    const approvedUser = session.user.id;
    const fallback = outcome.status === "fallback";
    const legacy = expiresAt === undefined;
    // Released CLIs cannot prove readiness. Never mint a key for them
    // until the user has reviewed the separate older-CLI warning.
    if (legacy && !fallback) return setOutcome({ status: "fallback" });
    startedRef.current = true;
    const fail = (error: string) => setOutcome({ status: "error", error });
    if (expired(expiresAt)) return fail(EXPIRED);
    setOutcome({ status: "creating" });
    const local = `http://localhost:${port}`;
    const options = {
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      mode: "cors",
    } as const;
    let tab: Awaited<ReturnType<typeof openCliTab>> | undefined;
    try {
      if (fallback) {
        if (!legacy) tab = await openCliTab(local, state);
      } else {
        const ready = await fetch(`${local}/ready?state=${state}`, {
          ...options,
          signal: AbortSignal.timeout(5000),
        });
        if (ready.status !== 204)
          return fail("Could not confirm this CLI request. Start sign-in again.");
      }
    } catch {
      if (fallback)
        return fail("Cannot reach the local CLI. Check the terminal and start sign-in again.");
      startedRef.current = false;
      return setOutcome({ status: "fallback" });
    }

    let keyId: string | undefined;
    const keyName = `CLI (${new Date().toISOString()})`;
    let handoffStarted = false;
    let reason = "Could not connect to the CLI.";
    try {
      if (expired(expiresAt)) return fail(EXPIRED);
      const result = await authClient.apiKey.create({ name: keyName });
      const key = result.data?.key;
      keyId = result.data?.id;
      if (!key || !keyId) throw new Error("Incomplete key response");
      // The browser cookie may have changed after the user approved the
      // displayed account. Better Auth returns the actual owner on the key.
      if (!approvedUser || result.data?.referenceId !== approvedUser) {
        reason = "The key owner does not match the approved account. Sign in again.";
        throw new Error(reason);
      }
      if (expired(expiresAt)) throw new Error(EXPIRED);
      // From here the CLI may already have saved the key, even if its
      // response is lost. Only the CLI can safely discard a delivered key.
      handoffStarted = true;
      if (tab) {
        await tab.send(key);
      } else if (legacy) {
        // The user explicitly approved the GET-only redirect above.
        window.location.assign(`${local}/callback?` + new URLSearchParams({ key, state }));
      } else {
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
      if (handoffStarted) return setOutcome({ status: "unconfirmed", keyName });
      if (!keyId) return fail(`Failed to create API key. ${CLEANUP}`);
      const deleted = await authClient.apiKey.delete({ keyId }).catch(() => null);
      fail(`${reason} ${deleted?.data?.success ? "The unused key was revoked." : CLEANUP}`);
    } finally {
      tab?.close();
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

        {(status === "review" || status === "fallback") && (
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
            {status === "fallback" && (
              <p role="alert" className="text-sm">
                {expiresAt === undefined ? (
                  <>
                    We cannot verify that the older CLI is listening on localhost:{port}. Continuing
                    sends your full-access key in the URL, which may be logged. Update the CLI and
                    restart sign-in for a safer connection. Only continue if your own terminal is
                    still waiting for this sign-in. If it fails, review API Keys and revoke any
                    unused CLI key.
                  </>
                ) : (
                  <>
                    Cannot reach the local CLI directly. If your terminal is still waiting, open a
                    local tab to finish connecting.
                  </>
                )}
              </p>
            )}
            <Button key={status} className="w-full" onClick={approve}>
              {status === "fallback"
                ? expiresAt === undefined
                  ? "Continue with older CLI"
                  : "Open local CLI tab"
                : "Connect Creek CLI"}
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

        {status === "unconfirmed" && outcome.status === "unconfirmed" && (
          <div className="space-y-3">
            <p role="status" className="text-sm">
              We could not confirm delivery. Check your terminal or agent and run{" "}
              <code>creek whoami --json</code> on this computer. If <code>key.name</code> matches
              the name below, the CLI is using this key.
            </p>
            <p className="break-words font-mono text-sm">{outcome.keyName}</p>
            <p className="text-sm">Only revoke this key if you confirm it is unused.</p>
            <a className="underline" href="/api-keys">
              Review API Keys
            </a>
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
