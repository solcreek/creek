import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { authClient } from "@/lib/auth";
import { Button } from "@solcreek/ui/components/button";
import { TurnstileWidget, type TurnstileWidgetHandle } from "@/components/turnstile-widget";

const TURNSTILE_SITEKEY = import.meta.env.VITE_TURNSTILE_SITEKEY?.trim() || "";

export const Route = createFileRoute("/login")({
  validateSearch: (search: Record<string, unknown>) => ({
    redirect: search.redirect as string | undefined,
  }),
  component: LoginPage,
});

function LoginPage() {
  const navigate = useNavigate();
  const { redirect: redirectTo } = Route.useSearch();
  const fromCli = typeof redirectTo === "string" && redirectTo.startsWith("/cli-auth?");
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  const turnstileRef = useRef<TurnstileWidgetHandle>(null);

  const turnstileAction = mode === "signin" ? "login" : "signup";
  const turnstileRequired = Boolean(TURNSTILE_SITEKEY);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (turnstileRequired && !turnstileToken) {
      setError("Please complete the security verification.");
      return;
    }

    setLoading(true);
    setError("");

    const fetchOptions = turnstileToken
      ? { headers: { "cf-turnstile-response": turnstileToken } }
      : undefined;

    try {
      if (mode === "signup") {
        const result = await authClient.signUp.email({
          name: name || email.split("@")[0],
          email,
          password,
          fetchOptions,
        });
        if (result.error) {
          setError(result.error.message ?? "Sign up failed");
          return;
        }
      } else {
        const result = await authClient.signIn.email({
          email,
          password,
          fetchOptions,
        });
        if (result.error) {
          setError(result.error.message ?? "Sign in failed");
          return;
        }
      }

      if (redirectTo) {
        window.location.href = redirectTo;
      } else {
        navigate({ to: "/projects" });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setLoading(false);
      // Turnstile tokens are single-use; always reset after an attempt.
      turnstileRef.current?.reset();
      setTurnstileToken("");
    }
  };

  const handleSocialLogin = async (provider: "github" | "google") => {
    // Better Auth is hosted at api.creek.dev; a relative path would resolve
    // against that host and send users to api.creek.dev/projects instead of
    // app.creek.dev/projects. Always pass an absolute URL on the dashboard
    // origin. Only accept relative paths from `redirect` to prevent open
    // redirects.
    const safePath = redirectTo?.startsWith("/") ? redirectTo : "/projects";
    await authClient.signIn.social({
      provider,
      callbackURL: `${window.location.origin}${safePath}`,
    });
  };

  return (
    <div className="flex min-h-screen items-center justify-center">
      <div className="w-full max-w-sm space-y-6 p-6">
        <div className="text-center">
          <h1 className="text-2xl font-bold">{fromCli ? "Connect Creek CLI" : "Creek"}</h1>
          {fromCli && (
            <p className="mt-2 text-sm text-muted-foreground">
              Sign in or create an account here. Next, you can review access for this computer. Keep
              your password and keys out of chat.
            </p>
          )}
          <p className="text-muted-foreground mt-1">
            {mode === "signin" ? "Sign in to your account" : "Create your account"}
          </p>
        </div>

        <div className="space-y-3">
          <Button variant="outline" className="w-full" onClick={() => handleSocialLogin("github")}>
            Continue with GitHub
          </Button>
          <Button variant="outline" className="w-full" onClick={() => handleSocialLogin("google")}>
            Continue with Google
          </Button>
        </div>

        <div className="relative">
          <div className="absolute inset-0 flex items-center">
            <div className="w-full border-t border-border" />
          </div>
          <div className="relative flex justify-center text-xs uppercase">
            <span className="bg-background px-2 text-muted-foreground">or</span>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          {mode === "signup" && (
            <input
              type="text"
              placeholder="Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus:border-ring focus:ring-2 focus:ring-ring/50"
            />
          )}
          <input
            type="email"
            placeholder="Email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus:border-ring focus:ring-2 focus:ring-ring/50"
          />
          <input
            type="password"
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={8}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus:border-ring focus:ring-2 focus:ring-ring/50"
          />
          {turnstileRequired && (
            <TurnstileWidget
              ref={turnstileRef}
              sitekey={TURNSTILE_SITEKEY}
              action={turnstileAction}
              onToken={setTurnstileToken}
              onError={() =>
                setError("Security verification failed to load. Please refresh and try again.")
              }
              className="flex justify-center pt-1"
            />
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
          <Button
            type="submit"
            className="w-full"
            disabled={loading || (turnstileRequired && !turnstileToken)}
          >
            {loading
              ? mode === "signin"
                ? "Signing in..."
                : "Creating account..."
              : mode === "signin"
                ? "Sign in"
                : "Create account"}
          </Button>
        </form>

        <p className="text-center text-sm text-muted-foreground">
          {mode === "signin" ? (
            <>
              Don't have an account?{" "}
              <button
                type="button"
                onClick={() => {
                  setMode("signup");
                  setError("");
                  setTurnstileToken("");
                }}
                className="text-foreground underline underline-offset-4"
              >
                Sign up
              </button>
            </>
          ) : (
            <>
              Already have an account?{" "}
              <button
                type="button"
                onClick={() => {
                  setMode("signin");
                  setError("");
                  setTurnstileToken("");
                }}
                className="text-foreground underline underline-offset-4"
              >
                Sign in
              </button>
            </>
          )}
        </p>
      </div>
    </div>
  );
}
