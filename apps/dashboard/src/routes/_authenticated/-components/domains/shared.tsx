// Shapes and helpers every part of the domains panel uses.
import { ApiError } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";

// Shapes of the control-plane routes under /projects/:project/domains
// (packages/control-plane/src/modules/domains/routes.ts). The CLI's
// `creek domains` drives the same routes.

/** A row of GET /projects/:project/domains. */
export interface CustomDomain {
  id: string;
  projectId: string;
  hostname: string;
  /** pending → active once the edge confirms DNS; failed when the edge dropped it. */
  status: "pending" | "provisioning" | "active" | "failed" | (string & {});
  /** 1 on the project's primary domain. Absent from an API without primary domains. */
  isPrimary?: number | boolean;
  createdAt: number;
}

interface DnsRecord {
  type: "CNAME" | "TXT";
  name: string;
  value: string;
  /** Why to set it, in words a person can act on (apex wording included). */
  purpose: string;
}

interface DnsInstruction {
  /** The routing record alone; predates `records`. */
  cname: { name: string; target: string };
  apex?: boolean;
  /** Every record to set, routing first. */
  records?: DnsRecord[];
}

/** GET /projects/:project/domains/:id — refreshes status from the edge. */
export interface DomainDetail extends CustomDomain {
  dns: DnsInstruction;
}

export interface AddDomainResult {
  domain: CustomDomain;
  verification: DnsInstruction | null;
  idempotent?: boolean;
}

/** POST …/:id/activate. Only `active` when the edge confirms (or, with no edge, `manual`). */
export interface ActivateResult {
  ok: boolean;
  status?: "active" | "pending_dns" | "pending_edge";
  message?: string;
  manual?: boolean;
}

/** The project row (GET /projects/:project): only the redirect setting is read here. */
export interface ProjectRedirectSetting {
  /** 0/1 from the database; absent before primary domains existed. */
  redirectToPrimaryDomain?: number | boolean | null;
}

/**
 * The team whose project this panel shows and changes. Project slugs are
 * unique per team only, and the sidebar can switch teams while this page stays
 * open, so every request names the team (x-creek-team) and every cache key
 * carries its ID. Render the panel with key={team.id}.
 */
export interface DomainsTeam {
  id: string;
  slug: string;
}

/** Cache key of the project's domain list; a domain's detail key extends it. */
export function domainsKey(team: DomainsTeam, projectId: string) {
  return queryKeys.domains.list(team.id, projectId);
}

export const isPrimary = (d: CustomDomain) => Boolean(d.isPrimary);

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 403) return "You don't have permission to manage domains on this team.";
    return err.message || err.code;
  }
  return err instanceof Error ? err.message : String(err);
}

/** The routing record plus any ownership record; falls back to `cname` for an older API. */
export function recordsOf(dns: DnsInstruction): DnsRecord[] {
  if (dns.records?.length) return dns.records;
  return [
    {
      type: "CNAME",
      name: dns.cname.name,
      value: dns.cname.target,
      purpose: "Routes the domain to Creek.",
    },
  ];
}

/**
 * The domain the control plane promotes when the primary one is removed:
 * the oldest active domain, else the oldest of any status
 * (domains/primary.ts promotePrimaryIfNone).
 */
export function successorOf(
  domains: CustomDomain[],
  removing: CustomDomain,
): CustomDomain | undefined {
  return domains
    .filter((d) => d.id !== removing.id)
    .sort(
      (a, b) =>
        Number(b.status === "active") - Number(a.status === "active") ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id),
    )[0];
}
