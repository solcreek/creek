import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@solcreek/ui/components/button";
import { Textarea } from "@solcreek/ui/components/textarea";
import { AlertTriangle, CheckCircle2, ExternalLink, ShieldCheck } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import type { CloudflareStatus, CloudflareTeam } from "./CloudflarePanel";
import { PageSection } from "@/components/page";
import { LoadingState } from "@/components/states";
import { queryKeys } from "@/lib/query-keys";
import { NativeSelect } from "@/components/native-select";

/** The scopes that let Creek count Zero Trust seats and give them back. */
const USERS_READ_SCOPE = "access-users.read";
const SEATS_WRITE_SCOPE = "access-seats.write";
/** Login method types that already sign people in with Google. */
const GOOGLE_TYPES = ["google", "google-apps"];
/** Warn this many seats before the Free plan's limit. */
const SEATS_WARN_MARGIN = 5;

/** Who a Creek-managed setup lets in, as GET /projects/:id/access reports it. */
export interface ManagedAccessView {
  accountId: string;
  emails: string[];
  emailDomains: string[];
  teamMembers: boolean;
  /** The team's members today, when teamMembers is on. */
  memberEmails: string[];
  /** The members Cloudflare lets in until the next sync; null when unknown or teamMembers is off. */
  appliedMemberEmails: string[] | null;
  /** Whether Cloudflare still has the domains and members of the last sync. */
  outOfSync: { hostnames: boolean; members: boolean };
  /** Login method ids the sign-in page offers; empty for all of the account's. */
  loginMethods: string[];
}

/** A login method (identity provider) of the Cloudflare account. */
export interface LoginMethod {
  id: string;
  name: string;
  type: string;
}

/** GET /projects/:id/access. */
export type AccessStatus =
  | { protected: false; hostnames: string[] }
  | {
      protected: true;
      teamDomain: string;
      aud: string;
      bypassPaths: string[];
      hostnames: string[];
      managed: null;
    }
  | {
      protected: true;
      teamDomain: string;
      aud: string;
      bypassPaths: string[];
      hostnames: string[];
      managed: ManagedAccessView;
      /** Listed email domains mail cannot reach: no such domain, or a null MX. */
      noMailDomains: string[];
      /** Listed email domains with no MX record: mail most likely fails. */
      noMxDomains: string[];
      /** Zero Trust seats taken in the account (all its Access apps); null when unreadable. */
      seats?: { used: number; freePlanLimit: number } | null;
      /** Every login method of the account, to choose from; null when unreadable. */
      accountLoginMethods?: LoginMethod[] | null;
    };

interface ManagedBody {
  accountId?: string;
  emails: string[];
  emailDomains: string[];
  teamMembers: boolean;
  /** Left out keeps what is saved; [] offers all of the account's. */
  loginMethods?: string[];
  bypassPaths: string[];
}

/** The customer's own Google OAuth client, for POST /access/login-methods/google. */
interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

interface RemoveResult {
  ok: true;
  protected: false;
  cloudflareCleanup?: { ok: false; message: string; accountId: string; appIds: string[] };
}

/** Lines or commas, trimmed, empties dropped. */
export function splitList(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 403) return "You don't have permission to change this project's protection.";
    return err.message || err.code;
  }
  return err instanceof Error ? err.message : String(err);
}

/** A Cloudflare dashboard link some refusals carry (Zero Trust not set up yet, no login method). */
function setupUrlOf(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  const url = err.body.setupUrl;
  return typeof url === "string" && url.startsWith("https://dash.cloudflare.com/") ? url : null;
}

/**
 * Cloudflare Access protection for a project: Creek makes the Access
 * applications in the team's connected Cloudflare account and keeps them in
 * line with who may get in.
 */
export function ProtectionPanel({
  team,
  projectId,
}: {
  /**
   * The team the page shows. Every request names it with x-creek-team, and
   * every cache entry is keyed by it, so a team switch in another tab can
   * neither show another team's Cloudflare connection nor change a project
   * of the same name in another team. Render with key={team and project}.
   */
  team: CloudflareTeam;
  projectId: string;
}) {
  const queryClient = useQueryClient();
  const accessKey = queryKeys.project.access(projectId, team);
  const [editing, setEditing] = useState(false);
  const [confirmingOff, setConfirmingOff] = useState(false);

  const access = useQuery({
    queryKey: accessKey,
    queryFn: () => api<AccessStatus>(`/projects/${projectId}/access`, { team: team.slug }),
  });
  // Shares CloudflarePanel's cache entry for this team.
  const cloudflare = useQuery({
    queryKey: queryKeys.cloudflare.status(team),
    queryFn: () => api<CloudflareStatus>("/integrations/cloudflare", { team: team.slug }),
  });

  const save = useMutation({
    mutationFn: (body: ManagedBody) =>
      api<unknown>(`/projects/${projectId}/access/managed`, {
        method: "PUT",
        team: team.slug,
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      setEditing(false);
      void queryClient.invalidateQueries({ queryKey: accessKey });
    },
  });

  const addGoogle = useMutation({
    mutationFn: (body: GoogleClient) =>
      api<{ ok: true; loginMethod: LoginMethod }>(
        `/projects/${projectId}/access/login-methods/google`,
        { method: "POST", team: team.slug, body: JSON.stringify(body) },
      ),
    // The account's list now has it; the open form keeps its own copy.
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: accessKey }),
  });

  const remove = useMutation({
    mutationFn: () =>
      api<RemoveResult>(`/projects/${projectId}/access`, { method: "DELETE", team: team.slug }),
    onSettled: () => {
      setConfirmingOff(false);
      void queryClient.invalidateQueries({ queryKey: accessKey });
    },
  });

  const status = access.data;
  const cf = cloudflare.data;
  const connected = cf?.connected === true && !cf.needsReauth;
  const accounts = cf?.connected ? cf.accounts : [];

  let content: React.ReactNode;
  if (access.isLoading) {
    content = <LoadingState />;
  } else if (access.error || !status) {
    content = (
      <p className="text-sm text-destructive">
        Could not load protection: {errorMessage(access.error)}
      </p>
    );
  } else if (editing) {
    content = (
      <ProtectionForm
        initial={status.protected && status.managed ? status : null}
        bypassPaths={status.protected ? status.bypassPaths : []}
        accounts={accounts}
        // Adding Google ends by choosing it: a save meanwhile would send the
        // old choice and close the form before that lands.
        pending={save.isPending || addGoogle.isPending}
        error={save.error}
        onSubmit={(body) => save.mutate(body)}
        onAddGoogle={async (body) => (await addGoogle.mutateAsync(body)).loginMethod}
        onCancel={() => {
          setEditing(false);
          save.reset();
          addGoogle.reset();
        }}
      />
    );
  } else if (!status.protected) {
    content = (
      <Unprotected
        hostnames={status.hostnames}
        cloudflare={cf}
        cloudflareLoading={cloudflare.isLoading}
        onStart={() => setEditing(true)}
      />
    );
  } else {
    content = (
      <div className="space-y-4">
        <p className="flex items-center gap-2 text-sm">
          <ShieldCheck className="size-4 text-success-foreground" />
          Protected by Cloudflare Access
          <span className="font-mono text-xs text-muted-foreground">{status.teamDomain}</span>
        </p>

        {status.managed ? (
          <ManagedSummary
            status={status}
            syncing={save.isPending}
            syncError={save.error}
            grantedScopes={connected ? cf.grantedScopes : null}
            onSync={() =>
              save.mutate({
                accountId: status.managed.accountId,
                emails: status.managed.emails,
                emailDomains: status.managed.emailDomains,
                teamMembers: status.managed.teamMembers,
                bypassPaths: status.bypassPaths,
              })
            }
          />
        ) : (
          <CustomerAppSummary status={status} />
        )}

        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          {(status.managed || connected) && (
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
              {status.managed ? "Edit" : "Let Creek manage it"}
            </Button>
          )}
          {confirmingOff ? (
            <>
              <Button
                size="sm"
                variant="destructive"
                onClick={() => remove.mutate()}
                disabled={remove.isPending}
              >
                {remove.isPending ? "Turning off…" : "Confirm: turn off protection"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmingOff(false)}>
                Cancel
              </Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => setConfirmingOff(true)}>
              Turn off protection
            </Button>
          )}
        </div>
        {confirmingOff && (
          <p className="text-xs text-muted-foreground">
            Anyone will be able to open this project's custom domains and preview URLs again.
            {status.managed && " Creek deletes the Access applications it made."}
          </p>
        )}
      </div>
    );
  }

  return (
    <PageSection title="Protection">
      <div className="space-y-4 rounded-lg border border-border p-4">
        <p className="text-sm text-muted-foreground">
          Put this project behind Cloudflare Access, so only the people you list can open it. While
          it is on, Creek also closes the project's preview URLs on bycreek.com.
        </p>
        {content}
        {remove.isError && (
          <Notice tone="error">Could not turn off protection: {errorMessage(remove.error)}</Notice>
        )}
        {remove.data?.cloudflareCleanup && (
          <Notice tone="error">
            {remove.data.cloudflareCleanup.message}{" "}
            <span className="font-mono text-xs">
              {remove.data.cloudflareCleanup.appIds.join(", ")}
            </span>
          </Notice>
        )}
      </div>
    </PageSection>
  );
}

function Unprotected({
  hostnames,
  cloudflare,
  cloudflareLoading,
  onStart,
}: {
  hostnames: string[];
  cloudflare: CloudflareStatus | undefined;
  cloudflareLoading: boolean;
  onStart: () => void;
}) {
  if (!hostnames.length) {
    return (
      <p className="text-sm">
        Add a custom domain first. Access protects a domain on a zone in your own Cloudflare
        account.
      </p>
    );
  }
  if (cloudflareLoading) {
    return <LoadingState />;
  }
  if (!cloudflare?.configured) {
    return (
      <p className="text-sm text-muted-foreground">
        Cloudflare Access is not available on this Creek instance.
      </p>
    );
  }
  if (!cloudflare.connected || cloudflare.needsReauth) {
    return (
      <p className="text-sm">
        {cloudflare.connected ? "Reconnect" : "Connect"} your Cloudflare account under{" "}
        <Link to="/settings" className="underline">
          Settings → Cloudflare
        </Link>{" "}
        first: Creek makes the Access applications there, and Access seats are billed to that
        account.
      </p>
    );
  }
  return (
    <div className="space-y-3">
      <p className="text-sm">
        Protects <HostList hostnames={hostnames} />.
      </p>
      <Button size="sm" onClick={onStart}>
        Protect with Cloudflare Access
      </Button>
    </div>
  );
}

function HostList({ hostnames }: { hostnames: string[] }) {
  return (
    <>
      {hostnames.map((h, i) => (
        <span key={h}>
          {i > 0 && ", "}
          <span className="font-mono text-xs">{h}</span>
        </span>
      ))}
    </>
  );
}

function ManagedSummary({
  status,
  syncing,
  syncError,
  onSync,
  grantedScopes,
}: {
  status: Extract<AccessStatus, { managed: ManagedAccessView }>;
  syncing: boolean;
  syncError: unknown;
  onSync: () => void;
  /** What the team's Cloudflare grant allows; null when unknown (not connected, loading). */
  grantedScopes: string[] | null;
}) {
  const m = status.managed;
  const lacks = (...scopes: string[]) =>
    grantedScopes !== null && scopes.some((s) => !grantedScopes.includes(s));
  const cannotFreeSeats = lacks(USERS_READ_SCOPE, SEATS_WRITE_SCOPE);
  const seats = status.seats;
  const seatsNearlyFull = !!seats && seats.used >= seats.freePlanLimit - SEATS_WARN_MARGIN;
  const changed = [
    m.outOfSync.hostnames && "custom domains",
    m.outOfSync.members && "team members",
  ].filter(Boolean);

  return (
    <div className="space-y-4">
      {changed.length > 0 && (
        <Notice tone="warn">
          <p>
            The project's {changed.join(" and ")} changed since Cloudflare was last updated, so
            Access still uses the old list. Creek updates it within a few minutes; if this stays,
            update it now to see what is in the way.
            {m.outOfSync.hostnames &&
              " Until then, a custom domain Access does not cover yet is closed to everyone."}
          </p>
          <Button size="sm" variant="outline" className="mt-2" onClick={onSync} disabled={syncing}>
            {syncing ? "Updating…" : "Update Cloudflare"}
          </Button>
        </Notice>
      )}
      {!!syncError && <SaveError error={syncError} prefix="Update failed: " />}

      {cannotFreeSeats && (
        <Notice tone="warn">
          Someone taken off this list keeps their Zero Trust seat: Creek may not read or give back
          seats.{" "}
          <Link to="/settings" className="underline">
            Reconnect Cloudflare
          </Link>{" "}
          and allow every permission Creek asks for.
        </Notice>
      )}

      {seatsNearlyFull && (
        <Notice tone="warn">
          This Cloudflare account has {seats.used} Zero Trust seats taken; the Free plan includes{" "}
          {seats.freePlanLimit}. Once every seat is taken, new people cannot sign in. Creek gives a
          seat back when it takes someone off a list; others can be removed under Zero Trust →
          Users.
        </Notice>
      )}

      {status.noMailDomains.length > 0 && (
        <Notice tone="warn">
          These domains cannot receive email, so nobody on them can get a sign-in code:{" "}
          <span className="font-mono text-xs">{status.noMailDomains.join(", ")}</span>
        </Notice>
      )}
      {status.noMxDomains.length > 0 && (
        <Notice tone="warn">
          These domains have no mail server (MX) record, so a sign-in code sent to them most likely
          never arrives: <span className="font-mono text-xs">{status.noMxDomains.join(", ")}</span>
        </Notice>
      )}

      <dl className="space-y-3 text-sm">
        <div>
          <dt className="text-muted-foreground">Custom domains</dt>
          <dd>
            <HostList hostnames={status.hostnames} />
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Who can sign in</dt>
          <dd>
            <ul className="space-y-1">
              {m.teamMembers && (
                <li>
                  Everyone on this team
                  <span className="block font-mono text-xs text-muted-foreground">
                    {m.memberEmails.length ? m.memberEmails.join(", ") : "No members with an email"}
                  </span>
                  <MemberDrift
                    today={m.memberEmails}
                    applied={m.outOfSync.members ? m.appliedMemberEmails : null}
                    listed={(e) => listedByRule(e, m.emails, m.emailDomains)}
                  />
                </li>
              )}
              {m.emails.map((e) => (
                <li key={e} className="font-mono text-xs">
                  {e}
                </li>
              ))}
              {m.emailDomains.map((d) => (
                <li key={d}>
                  Anyone with an <span className="font-mono text-xs">@{d}</span> address
                </li>
              ))}
            </ul>
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Sign-in</dt>
          <dd>
            <SignInMethods chosen={m.loginMethods} all={status.accountLoginMethods ?? null} />
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Public paths</dt>
          <dd className="font-mono text-xs">
            {status.bypassPaths.length ? status.bypassPaths.join(", ") : "None"}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Cloudflare account</dt>
          <dd className="font-mono text-xs">{m.accountId}</dd>
        </div>
        {seats && (
          <div>
            <dt className="text-muted-foreground">Zero Trust seats</dt>
            <dd>
              {seats.used} taken in this account{" "}
              <span className="text-xs text-muted-foreground">
                (the Free plan includes {seats.freePlanLimit}; a person takes one on first sign-in)
              </span>
            </dd>
          </div>
        )}
      </dl>

      <p className="text-xs text-muted-foreground">
        People sign in with a one-time PIN sent by email. Cloudflare sends it only to addresses on
        this list: anyone else is told a code was sent, but gets nothing.
      </p>
      <RevokeHint accountId={m.accountId} />
    </div>
  );
}

/**
 * Taking someone off the list (or the team) is what keeps them out of this
 * project: Creek checks every request against it, as cached with the route
 * (dispatch worker ROUTE_CACHE_TTL, 60 s). Ending their sessions at
 * once is a different act, for a lost laptop or a stolen account, and only
 * the customer can do it: Cloudflare can sign one person out of every Access
 * application in the account, never out of just this one, so Creek does not
 * do it for them (PR #184). Cloudflare documents no deep link to the page.
 */
function RevokeHint({ accountId }: { accountId: string }) {
  return (
    <p className="text-xs text-muted-foreground">
      Taking someone off this list keeps them out of this project within a minute. To end their
      sign-in everywhere at once, for example after a lost laptop or a stolen account, revoke them
      in{" "}
      <a
        href={`https://dash.cloudflare.com/${encodeURIComponent(accountId)}`}
        target="_blank"
        rel="noreferrer"
        className="underline"
      >
        Cloudflare
      </a>
      : Zero Trust → Team &amp; Resources → Users, select them, then Action → Revoke. That signs
      them out of every Access application in this account, not only this project's.
    </p>
  );
}

/** Which login methods the sign-in page offers, by name where the account's list is known. */
function SignInMethods({ chosen, all }: { chosen: string[]; all: LoginMethod[] | null }) {
  if (!chosen.length) {
    return (
      <>
        Any login method of the account
        {!!all?.length && (
          <span className="block text-xs text-muted-foreground">
            {all.map((x) => x.name).join(", ")}
          </span>
        )}
      </>
    );
  }
  if (!all) {
    // Unreadable is not removed: say what was chosen without naming it.
    return (
      <>
        {chosen.length === 1
          ? "Straight to the one login method chosen"
          : `A choice of ${chosen.length} chosen login methods`}
        <span className="block text-xs text-muted-foreground">
          Creek cannot read this account's login methods to name them.
        </span>
      </>
    );
  }
  const names = chosen.map(
    (id) => all.find((x) => x.id === id)?.name ?? "a login method the account no longer has",
  );
  return chosen.length === 1 ? <>Straight to {names[0]}</> : <>Choice of {names.join(", ")}</>;
}

/** Whether an email or email-domain rule lets this address in, as the dispatch worker matches it. */
function listedByRule(email: string, emails: string[], domains: string[]): boolean {
  const e = email.trim().toLowerCase();
  const domain = e.slice(e.lastIndexOf("@") + 1);
  return (
    emails.some((x) => x.trim().toLowerCase() === e) ||
    domains.some((d) => d.trim().toLowerCase() === domain)
  );
}

/**
 * Until Cloudflare is updated, it signs in the members of the last sync: name
 * who is a member but cannot sign in yet, and who left and can still sign in
 * to Cloudflare, though the dispatch worker turns them away (it checks the
 * team as it is now, cached 15 s, PR #184). Someone an email or domain rule
 * names is let in either way, so neither line names them.
 */
function MemberDrift({
  today,
  applied,
  listed,
}: {
  today: string[];
  applied: string[] | null;
  listed: (email: string) => boolean;
}) {
  if (!applied) return null;
  const notYet = today.filter((e) => !applied.includes(e) && !listed(e));
  const stillIn = applied.filter((e) => !today.includes(e) && !listed(e));
  return (
    <>
      {notYet.length > 0 && (
        <span className="block text-xs text-warning-foreground">
          Can't sign in until Cloudflare is updated:{" "}
          <span className="font-mono">{notYet.join(", ")}</span>
        </span>
      )}
      {stillIn.length > 0 && (
        <span className="block text-xs text-warning-foreground">
          No longer on the team: Creek turns them away within 15 seconds, though Cloudflare still
          lets them sign in until it is updated:{" "}
          <span className="font-mono">{stillIn.join(", ")}</span>
        </span>
      )}
    </>
  );
}

function CustomerAppSummary({ status }: { status: Extract<AccessStatus, { managed: null }> }) {
  return (
    <div className="space-y-3 text-sm">
      <p className="text-muted-foreground">
        Uses an Access application you made in your own Cloudflare account. Change who can sign in
        there.
      </p>
      <dl className="space-y-2">
        <div>
          <dt className="text-muted-foreground">Custom domains</dt>
          <dd>
            <HostList hostnames={status.hostnames} />
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Application audience (AUD)</dt>
          <dd className="break-all font-mono text-xs">{status.aud}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Public paths</dt>
          <dd className="font-mono text-xs">
            {status.bypassPaths.length ? status.bypassPaths.join(", ") : "None"}
          </dd>
        </div>
      </dl>
    </div>
  );
}

function ProtectionForm({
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

function isLoginMethod(value: unknown): value is LoginMethod {
  const v = value as Partial<LoginMethod> | null;
  return (
    !!v && typeof v.id === "string" && typeof v.name === "string" && typeof v.type === "string"
  );
}

/** A refused save, with the Cloudflare setup link when the refusal carries one. */
function SaveError({ error, prefix = "" }: { error: unknown; prefix?: string }) {
  const setupUrl = setupUrlOf(error);
  return (
    <Notice tone="error">
      {prefix}
      {errorMessage(error)}
      {setupUrl && (
        <a
          href={setupUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-1 flex items-center gap-1 underline"
        >
          Open Cloudflare <ExternalLink className="size-3" />
        </a>
      )}
    </Notice>
  );
}

function Notice({ tone, children }: { tone: "ok" | "warn" | "error"; children: React.ReactNode }) {
  const Icon = tone === "ok" ? CheckCircle2 : AlertTriangle;
  const styles = {
    ok: "border-success/30 bg-success/5",
    warn: "border-warning/40 bg-warning/10",
    error: "border-destructive/30 bg-destructive/5",
  }[tone];
  const iconColor = {
    ok: "text-success-foreground",
    warn: "text-warning-foreground",
    error: "text-destructive",
  }[tone];
  return (
    <div
      role={tone === "ok" ? "status" : "alert"}
      className={`flex items-start gap-2 rounded-md border p-3 text-sm ${styles}`}
    >
      <Icon className={`mt-0.5 size-4 shrink-0 ${iconColor}`} />
      <div className="flex-1">{children}</div>
    </div>
  );
}
