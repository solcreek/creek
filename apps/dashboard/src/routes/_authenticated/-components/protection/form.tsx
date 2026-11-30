// Turning protection on or editing it, and adding Google as a sign-in method.
import { useState } from "react";
import { Button } from "@solcreek/ui/components/button";
import { Textarea } from "@solcreek/ui/components/textarea";
import { ApiError } from "@/lib/api";
import { NativeSelect } from "@/components/native-select";

import {
  type AccessStatus,
  GOOGLE_TYPES,
  type GoogleClient,
  type LoginMethod,
  type ManagedAccessView,
  type ManagedBody,
  Notice,
  SaveError,
  isLoginMethod,
  splitList,
} from "./shared";

export function ProtectionForm({
  initial,
  bypassPaths,
  accounts,
  pending,
  error,
  onSubmit,
  onAddGoogle,
  onCancel,
}: {
  initial: Extract<AccessStatus, { managed: ManagedAccessView }> | null;
  bypassPaths: string[];
  accounts: { id: string; name: string }[];
  pending: boolean;
  error: unknown;
  onSubmit: (body: ManagedBody) => void;
  /** Adds Google sign-in to the account; resolves to the new login method. */
  onAddGoogle: (client: GoogleClient) => Promise<LoginMethod>;
  onCancel: () => void;
}) {
  const m = initial?.managed;
  const [teamMembers, setTeamMembers] = useState(m ? m.teamMembers : true);
  const [emails, setEmails] = useState((m?.emails ?? []).join("\n"));
  const [domains, setDomains] = useState((m?.emailDomains ?? []).join("\n"));
  const [paths, setPaths] = useState(bypassPaths.join("\n"));
  const [accountId, setAccountId] = useState(m?.accountId ?? accounts[0]?.id ?? "");
  // Choosing needs the account's list, known once a setup exists and Creek
  // may read it; until then the sign-in page offers all of them. Taken once,
  // with the selection: a refresh while editing must not show a chooser the
  // selection was not made from (an untouched save would then offer all).
  const [methods, setMethods] = useState(() => initial?.accountLoginMethods ?? []);
  // Whether that list could be read, from the same moment: a refresh that
  // makes it readable must not offer to add a Google the form cannot see.
  const [methodsKnown] = useState(() => !!initial?.accountLoginMethods);
  // Google sign-in can be added once Creek manages the setup and can read
  // the account's login methods (so it knows there is none yet).
  const canAddGoogle = methodsKnown && !methods.some((x) => GOOGLE_TYPES.includes(x.type));
  const [googleChosen, setGoogleChosen] = useState(false);
  const chooseGoogle = (method: LoginMethod) => {
    setMethods((ms) => (ms.some((x) => x.id === method.id) ? ms : [...ms, method]));
    setLoginMethods([method.id]);
    setGoogleChosen(true);
  };
  const [loginMethods, setLoginMethods] = useState<string[]>(
    (m?.loginMethods ?? []).filter((id) => methods.some((x) => x.id === id)),
  );
  const [localError, setLocalError] = useState<string | null>(null);
  // A choice to show and send: several methods to pick from, or Google just
  // added and chosen (even as the account's only one: offered alone, it is
  // what sends people straight to Google).
  const choosing = methods.length > 1 || googleChosen;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const body: ManagedBody = {
      emails: splitList(emails),
      emailDomains: splitList(domains),
      teamMembers,
      bypassPaths: splitList(paths),
      ...(choosing ? { loginMethods } : {}),
    };
    if (!body.teamMembers && !body.emails.length && !body.emailDomains.length) {
      setLocalError("Say who can sign in: the team, some emails, or an email domain.");
      return;
    }
    setLocalError(null);
    onSubmit(accountId ? { ...body, accountId } : body);
  };

  return (
    <form className="space-y-4" onSubmit={submit}>
      {accounts.length > 1 && (
        <div className="space-y-1">
          <label htmlFor="protection-account" className="text-sm font-medium">
            Cloudflare account
          </label>
          <NativeSelect
            id="protection-account"
            className="w-full"
            value={accountId}
            disabled={!!m}
            onChange={(e) => setAccountId(e.target.value)}
          >
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </NativeSelect>
          {m && (
            <p className="text-xs text-muted-foreground">
              To move to another account, turn protection off first.
            </p>
          )}
        </div>
      )}

      <fieldset className="space-y-3">
        <legend className="text-sm font-medium">Who can sign in</legend>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={teamMembers}
            onChange={(e) => setTeamMembers(e.target.checked)}
          />
          Everyone on this team
        </label>
        <div className="space-y-1">
          <label htmlFor="protection-emails" className="text-sm">
            Other people's emails
          </label>
          <Textarea
            id="protection-emails"
            value={emails}
            onChange={(e) => setEmails(e.target.value)}
            placeholder={"alice@example.com\nbob@partner.io"}
            rows={3}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="protection-domains" className="text-sm">
            Everyone with an email on these domains
          </label>
          <Textarea
            id="protection-domains"
            value={domains}
            onChange={(e) => setDomains(e.target.value)}
            placeholder="example.com"
            rows={2}
          />
        </div>
      </fieldset>

      {(choosing || canAddGoogle) && (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">How people sign in</legend>
          {choosing &&
            methods.map((method) => (
              <label key={method.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={loginMethods.includes(method.id)}
                  onChange={(e) =>
                    setLoginMethods((ids) =>
                      e.target.checked ? [...ids, method.id] : ids.filter((id) => id !== method.id),
                    )
                  }
                />
                {method.name}
              </label>
            ))}
          {choosing && (
            <p className="text-xs text-muted-foreground">
              With none checked, the sign-in page offers all of them. Check only one, say Google,
              and people go straight to it. The list above still decides who gets in.
            </p>
          )}
          {canAddGoogle && initial && (
            <AddGoogleSignIn
              teamDomain={initial.teamDomain}
              onAdd={onAddGoogle}
              onAdded={chooseGoogle}
            />
          )}
          {googleChosen && (
            <Notice tone="ok">
              Google sign-in is ready and checked as the only way in: save to send people straight
              to Google.
            </Notice>
          )}
        </fieldset>
      )}

      <div className="space-y-1">
        <label htmlFor="protection-paths" className="text-sm font-medium">
          Public paths
        </label>
        <Textarea
          id="protection-paths"
          value={paths}
          onChange={(e) => setPaths(e.target.value)}
          placeholder={"/health\n/api/webhooks/*"}
          rows={2}
        />
        <p className="text-xs text-muted-foreground">
          Anyone can open these without signing in, and everything under them: /health also opens
          /health/live. One per line.
        </p>
      </div>

      {localError && <Notice tone="error">{localError}</Notice>}
      {!!error && <SaveError error={error} />}

      <div className="flex items-center gap-2">
        <Button size="sm" type="submit" disabled={pending}>
          {pending ? "Saving…" : initial ? "Save" : "Turn on protection"}
        </Button>
        <Button size="sm" variant="ghost" type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Creek makes or updates the Access applications in your Cloudflare account. Changes take
        effect within about a minute.
      </p>
    </form>
  );
}

/**
 * Add Google sign-in from the customer's own Google OAuth client. Creek
 * passes the secret to Cloudflare and keeps nothing; once added, Google is
 * chosen as the only way in (saved with the form).
 */
function AddGoogleSignIn({
  teamDomain,
  onAdd,
  onAdded,
}: {
  teamDomain: string;
  onAdd: (client: GoogleClient) => Promise<LoginMethod>;
  onAdded: (method: LoginMethod) => void;
}) {
  const [open, setOpen] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const origin = `https://${teamDomain}`;
  const redirect = `${origin}/cdn-cgi/access/callback`;

  const add = async () => {
    setAdding(true);
    setError(null);
    try {
      onAdded(await onAdd({ clientId: clientId.trim(), clientSecret: clientSecret.trim() }));
    } catch (err) {
      // The account has Google sign-in already: use that one.
      const existing = err instanceof ApiError ? err.body.loginMethod : null;
      if (
        err instanceof ApiError &&
        err.code === "login_method_exists" &&
        isLoginMethod(existing)
      ) {
        onAdded(existing);
      } else {
        setError(err);
      }
    } finally {
      setAdding(false);
    }
  };

  if (!open) {
    return (
      <Button size="sm" variant="outline" type="button" onClick={() => setOpen(true)}>
        Add Google sign-in
      </Button>
    );
  }
  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <p className="text-sm">
        People sign in with their Google account, through an OAuth client of your own. In{" "}
        <a
          href="https://console.cloud.google.com/apis/credentials"
          target="_blank"
          rel="noopener noreferrer"
          className="underline"
        >
          Google Cloud Console
        </a>
        , create an OAuth client of type Web application with:
      </p>
      <dl className="space-y-1 text-xs">
        <div>
          <dt className="text-muted-foreground">Authorized JavaScript origin</dt>
          <dd className="font-mono break-all">{origin}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Authorized redirect URI</dt>
          <dd className="font-mono break-all">{redirect}</dd>
        </div>
      </dl>
      <p className="text-xs text-muted-foreground">
        With its audience set to Internal, only your Google Workspace can sign in. The list above
        still decides who gets in.
      </p>
      <div className="space-y-1">
        <label htmlFor="google-client-id" className="text-sm">
          Client ID
        </label>
        <input
          id="google-client-id"
          className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-sm"
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
          placeholder="1234-abc.apps.googleusercontent.com"
          autoComplete="off"
        />
      </div>
      <div className="space-y-1">
        <label htmlFor="google-client-secret" className="text-sm">
          Client secret
        </label>
        <input
          id="google-client-secret"
          type="password"
          className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-sm"
          value={clientSecret}
          onChange={(e) => setClientSecret(e.target.value)}
          autoComplete="off"
        />
        <p className="text-xs text-muted-foreground">
          Creek hands it to Cloudflare and does not keep it.
        </p>
      </div>
      {!!error && <SaveError error={error} />}
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          type="button"
          onClick={add}
          disabled={adding || !clientId.trim() || !clientSecret.trim()}
        >
          {adding ? "Adding…" : "Add Google"}
        </Button>
        <Button size="sm" variant="ghost" type="button" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
