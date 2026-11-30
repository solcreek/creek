// What the panel shows for a protected project: hostnames, sign-in methods, members, seats.
import { Link } from "@tanstack/react-router";
import { Button } from "@solcreek/ui/components/button";
import type { CloudflareStatus } from "../CloudflarePanel";
import { LoadingState } from "@/components/states";

import {
  type AccessStatus,
  type LoginMethod,
  type ManagedAccessView,
  Notice,
  SEATS_WARN_MARGIN,
  SEATS_WRITE_SCOPE,
  SaveError,
  USERS_READ_SCOPE,
} from "./shared";

export function Unprotected({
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

export function ManagedSummary({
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
 * (dispatch worker PROTECTED_ROUTE_CACHE_TTL, 10 s). Ending their sessions at
 * once is a different act, for a lost laptop or a stolen account, and only
 * the customer can do it: Cloudflare can sign one person out of every Access
 * application in the account, never out of just this one, so Creek does not
 * do it for them (PR #184). Cloudflare documents no deep link to the page.
 */
function RevokeHint({ accountId }: { accountId: string }) {
  return (
    <p className="text-xs text-muted-foreground">
      Taking someone off this list keeps them out of this project within 10 seconds. To end their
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
 * team as it is now, cached 10 s, PR #184). Someone an email or domain rule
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
          No longer on the team: Creek turns them away within 10 seconds, though Cloudflare still
          lets them sign in until it is updated:{" "}
          <span className="font-mono">{stillIn.join(", ")}</span>
        </span>
      )}
    </>
  );
}

export function CustomerAppSummary({
  status,
}: {
  status: Extract<AccessStatus, { managed: null }>;
}) {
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
