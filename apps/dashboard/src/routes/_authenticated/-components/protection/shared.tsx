// Types, constants and small pieces every part of the protection panel uses.
import { AlertTriangle, CheckCircle2, ExternalLink } from "lucide-react";
import { ApiError } from "@/lib/api";

/** The scopes that let Creek count Zero Trust seats and give them back. */
export const USERS_READ_SCOPE = "access-users.read";
export const SEATS_WRITE_SCOPE = "access-seats.write";
/** Login method types that already sign people in with Google. */
export const GOOGLE_TYPES = ["google", "google-apps"];
/** Warn this many seats before the Free plan's limit. */
export const SEATS_WARN_MARGIN = 5;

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

export interface ManagedBody {
  accountId?: string;
  emails: string[];
  emailDomains: string[];
  teamMembers: boolean;
  /** Left out keeps what is saved; [] offers all of the account's. */
  loginMethods?: string[];
  bypassPaths: string[];
}

/** The customer's own Google OAuth client, for POST /access/login-methods/google. */
export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

export interface RemoveResult {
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

export function errorMessage(err: unknown): string {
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

export function isLoginMethod(value: unknown): value is LoginMethod {
  const v = value as Partial<LoginMethod> | null;
  return (
    !!v && typeof v.id === "string" && typeof v.name === "string" && typeof v.type === "string"
  );
}

/** A refused save, with the Cloudflare setup link when the refusal carries one. */
export function SaveError({ error, prefix = "" }: { error: unknown; prefix?: string }) {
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

export function Notice({
  tone,
  children,
}: {
  tone: "ok" | "warn" | "error";
  children: React.ReactNode;
}) {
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
