import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { authClient } from "@/lib/auth";
import { Button } from "@solcreek/ui/components/button";

export const Route = createFileRoute("/cli-auth")({
  validateSearch: (search: Record<string, unknown>) => ({
    port: Number(search.port) || 0,
    state: String(search.state || ""),
  }),
  component: CliAuthPage,
});

const MISSING_PARAMS_ERROR = "Missing port or state parameter. Please run `creek login` again.";

type KeyOutcome =
  | { status: "review" }
  | { status: "creating" }
  | { status: "redirecting" }
  | { status: "done" }
  | { status: "error"; error: string };

function CliAuthPage() {
  const { port, state } = Route.useSearch();
  const { data: session, isPending } = authClient.useSession();
  const [outcome, setOutcome] = useState<KeyOutcome>({ status: "review" });
  // Create the key at most once, even if the session object is refreshed.
  const startedRef = useRef(false);
  const paramsMissing = !Number.isInteger(port) || port < 1 || port > 65535 || !state;

  useEffect(() => {
    if (isPending || paramsMissing) return;

    if (!session?.user) {
      // Not logged in — the login page will handle it
      // Redirect to login with a return URL back here
      const query = new URLSearchParams({ port: String(port), state });
      window.location.href = `/login?redirect=${encodeURIComponent(`/cli-auth?${query}`)}`;
      return;
    }
  }, [session, isPending, port, state, paramsMissing]);

  function approve() {
    if (!session?.user || paramsMissing || startedRef.current) return;
    startedRef.current = true;
    setOutcome({ status: "creating" });

    // User is authenticated — create API key and redirect to CLI
    authClient.apiKey
      .create({ name: `CLI (${new Date().toLocaleDateString()})` })
      .then((result) => {
        const key = (result.data as any)?.key;
        if (!key) {
          setOutcome({ status: "error", error: "Failed to create API key. Please try again." });
          return;
        }

        setOutcome({ status: "redirecting" });

        // Redirect to CLI's local server with the key
        window.location.href = `http://localhost:${port}/callback?key=${encodeURIComponent(key)}&state=${encodeURIComponent(state)}`;

        // Show success state in case redirect is blocked
        setTimeout(() => setOutcome({ status: "done" }), 1000);
      })
      .catch((err: unknown) => {
        setOutcome({
          status: "error",
          error: err instanceof Error ? err.message : "Failed to create API key",
        });
      });
  }

  const status = paramsMissing
    ? "error"
    : isPending || !session?.user
      ? "checking"
      : outcome.status;
  const error = paramsMissing
    ? MISSING_PARAMS_ERROR
    : outcome.status === "error"
      ? outcome.error
      : "";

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
              Creek will save an API key on this computer. The CLI and local agents using it can
              manage projects and data across your teams.
            </p>
            <p className="text-sm">
              Continue only if you started this sign-in. You can close this tab to cancel.
            </p>
            <Button className="w-full" onClick={approve}>
              Connect Creek CLI
            </Button>
          </div>
        )}

        {status === "creating" && <p className="text-muted-foreground">Creating API key...</p>}

        {status === "redirecting" && <p className="text-muted-foreground">Redirecting to CLI...</p>}

        {status === "done" && (
          <div className="space-y-2">
            <p className="text-success-foreground">Check your terminal or agent</p>
            <p className="text-sm text-muted-foreground">
              If the connection timed out, start sign-in again.
            </p>
          </div>
        )}

        {status === "error" && (
          <div className="space-y-3">
            <p className="text-destructive">{error}</p>
            <Button variant="outline" onClick={() => window.location.reload()}>
              Try again
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
