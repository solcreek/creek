// One custom domain: its status, actions, and the DNS records to set.
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, CheckCircle2, Copy, Trash2 } from "lucide-react";
import { Alert, AlertDescription } from "@solcreek/ui/components/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@solcreek/ui/components/alert-dialog";
import { Badge } from "@solcreek/ui/components/badge";
import { Button } from "@solcreek/ui/components/button";
import { Spinner } from "@solcreek/ui/components/spinner";
import { api } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
import {
  type ActivateResult,
  type CustomDomain,
  type DomainDetail,
  type DomainsTeam,
  domainsKey,
  errorMessage,
  isPrimary,
  recordsOf,
  successorOf,
} from "./shared";

function StatusBadge({ status }: { status: CustomDomain["status"] }) {
  switch (status) {
    case "active":
      return <Badge variant="success">Active</Badge>;
    case "pending":
      return <Badge variant="warning">Pending</Badge>;
    case "provisioning":
      return <Badge variant="info">Provisioning</Badge>;
    case "failed":
      return <Badge variant="error">Failed</Badge>;
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}

function statusHint(domain: CustomDomain): string | null {
  switch (domain.status) {
    case "pending":
      return "Waiting for DNS. Set the DNS records, then activate.";
    case "provisioning":
      return "The edge is setting this domain up.";
    case "failed":
      return "The edge no longer has this hostname. Remove it and add it again.";
    default:
      return null;
  }
}

export function DomainRow({
  projectId,
  team,
  domain,
  domains,
  dnsOpen,
  onToggleDns,
}: {
  projectId: string;
  team: DomainsTeam;
  domain: CustomDomain;
  domains: CustomDomain[];
  dnsOpen: boolean;
  onToggleDns: () => void;
}) {
  const queryClient = useQueryClient();
  const listKey = domainsKey(team, projectId);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const active = domain.status === "active";
  const primary = isPrimary(domain);
  const hint = statusHint(domain);

  const activate = useMutation({
    mutationFn: () =>
      api<ActivateResult>(`/projects/${projectId}/domains/${domain.id}/activate`, {
        method: "POST",
        team: team.slug,
      }),
    // The list, and this domain's own records (the edge may have answered);
    // not every open domain's, each of which asks the edge again.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: listKey, exact: true });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.domains.one(team.id, projectId, domain.id),
        exact: true,
      });
    },
  });

  const makePrimary = useMutation({
    mutationFn: () =>
      api(`/projects/${projectId}/domains/${domain.id}/primary`, {
        method: "POST",
        team: team.slug,
      }),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: listKey, exact: true }),
  });

  const remove = useMutation({
    mutationFn: () =>
      api(`/projects/${projectId}/domains/${domain.id}`, { method: "DELETE", team: team.slug }),
    onSuccess: () => setConfirmingRemove(false),
    // Also on failure: a domain removed elsewhere meanwhile drops out of the list.
    // Only the list: refetching this row's open DNS records would ask for a
    // domain that no longer exists.
    onSettled: () => void queryClient.invalidateQueries({ queryKey: listKey, exact: true }),
  });

  const successor = primary ? successorOf(domains, domain) : undefined;

  return (
    <li className="space-y-3 p-4 sm:px-6">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-56">
          <div className="flex flex-wrap items-center gap-2">
            {active ? (
              <a
                href={`https://${domain.hostname}`}
                target="_blank"
                rel="noreferrer"
                className="font-medium [overflow-wrap:anywhere] hover:underline"
              >
                {domain.hostname}
              </a>
            ) : (
              <span className="font-medium [overflow-wrap:anywhere]">{domain.hostname}</span>
            )}
            <StatusBadge status={domain.status} />
            {primary && <Badge variant="info">Primary</Badge>}
          </div>
          {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!active && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => activate.mutate()}
              loading={activate.isPending}
            >
              Activate
            </Button>
          )}
          {!primary && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => makePrimary.mutate()}
              loading={makePrimary.isPending}
            >
              Make primary
            </Button>
          )}
          <Button size="sm" variant="ghost" aria-expanded={dnsOpen} onClick={onToggleDns}>
            {dnsOpen ? "Hide DNS" : "DNS records"}
          </Button>
          <AlertDialog
            open={confirmingRemove}
            onOpenChange={(open) => {
              setConfirmingRemove(open);
              if (!open) remove.reset();
            }}
          >
            <AlertDialogTrigger
              render={
                <Button size="icon-sm" variant="ghost" aria-label={`Remove ${domain.hostname}`} />
              }
            >
              <Trash2 />
            </AlertDialogTrigger>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle className="text-lg [overflow-wrap:anywhere]">
                  Remove {domain.hostname}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Creek stops serving this project on {domain.hostname} and releases it at the edge.{" "}
                  {primary &&
                    (successor
                      ? `It is the primary domain: ${successor.hostname} becomes the primary one.`
                      : "It is the only domain: the default hostname serves the site itself again.")}
                </AlertDialogDescription>
                {remove.isError && (
                  <Alert variant="error" className="mt-2 text-left">
                    <AlertTriangle />
                    <AlertDescription className="text-foreground">
                      Could not remove the domain: {errorMessage(remove.error)}
                    </AlertDescription>
                  </Alert>
                )}
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="ghost" />}>Cancel</AlertDialogClose>
                <Button
                  variant="destructive"
                  onClick={() => remove.mutate()}
                  loading={remove.isPending}
                >
                  Remove domain
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </div>
      </div>

      {/* A "not verified yet" answer goes stale once a later read finds the
          domain active (its DNS records refresh status from the edge). */}
      {activate.isSuccess && (activate.data.ok || !active) && (
        <ActivateNotice result={activate.data} />
      )}
      {activate.isError && (
        <Alert variant="error">
          <AlertTriangle />
          <AlertDescription className="text-foreground">
            Could not activate: {errorMessage(activate.error)}
          </AlertDescription>
        </Alert>
      )}
      {makePrimary.isError && (
        <Alert variant="error">
          <AlertTriangle />
          <AlertDescription className="text-foreground">
            Could not make it primary: {errorMessage(makePrimary.error)}
          </AlertDescription>
        </Alert>
      )}

      {dnsOpen && <DnsRecords projectId={projectId} team={team} domain={domain} />}
    </li>
  );
}

/** Activate is honest: only `active` when the edge confirms the hostname. */
function ActivateNotice({ result }: { result: ActivateResult }) {
  if (result.ok) {
    return (
      <Alert variant="success" role="status">
        <CheckCircle2 />
        <AlertDescription className="text-foreground">
          {result.manual
            ? "Activated as a manual override: this server has no edge to verify DNS against."
            : "Active. DNS is verified and the certificate is in place."}
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert variant="warning" role="status">
      <AlertTriangle />
      <AlertDescription className="text-foreground">
        {result.message ?? "Not verified yet. Set the DNS records, then try again."}
      </AlertDescription>
    </Alert>
  );
}

function DnsRecords({
  projectId,
  team,
  domain,
}: {
  projectId: string;
  team: DomainsTeam;
  domain: CustomDomain;
}) {
  const queryClient = useQueryClient();
  const detail = useQuery({
    queryKey: queryKeys.domains.one(team.id, projectId, domain.id),
    queryFn: () =>
      api<DomainDetail>(`/projects/${projectId}/domains/${domain.id}`, { team: team.slug }),
  });

  // Reading one domain asks the edge for its status: when that moved on,
  // the list behind this row is stale.
  const fresh = detail.data?.status;
  const teamId = team.id;
  useEffect(() => {
    if (fresh && fresh !== domain.status) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.domains.list(teamId, projectId),
        exact: true,
      });
    }
  }, [fresh, domain.status, projectId, teamId, queryClient]);

  if (detail.isLoading) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner className="size-4" /> Loading DNS records…
      </p>
    );
  }
  if (detail.error) {
    return (
      <Alert variant="error">
        <AlertTriangle />
        <AlertDescription className="text-foreground">
          Could not load the DNS records: {errorMessage(detail.error)}
        </AlertDescription>
      </Alert>
    );
  }
  if (!detail.data) return null;

  return (
    <div className="space-y-3 rounded-xl border bg-muted/40 p-3 sm:p-4">
      <p className="text-xs text-muted-foreground">
        {domain.status === "active"
          ? "DNS records for this domain:"
          : "Create these records at your DNS provider:"}
      </p>
      {recordsOf(detail.data.dns).map((record) => (
        <div key={`${record.type}:${record.name}`} className="space-y-2">
          <div className="flex items-start gap-2">
            <Badge variant="outline" className="mt-0.5 font-mono">
              {record.type}
            </Badge>
            <p className="text-xs text-muted-foreground">{record.purpose}</p>
          </div>
          <dl className="grid gap-2 sm:grid-cols-2">
            <CopyField label="Name" value={record.name} />
            <CopyField label={record.type === "CNAME" ? "Target" : "Value"} value={record.value} />
          </dl>
        </div>
      ))}
    </div>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 flex items-center gap-1 rounded-lg border bg-background py-0.5 pr-0.5 pl-2.5">
        <code className="min-w-0 flex-1 font-mono text-xs select-all [overflow-wrap:anywhere]">
          {value}
        </code>
        <CopyButton value={value} label={`Copy ${label.toLowerCase()} ${value}`} />
      </dd>
    </div>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={label}
        onClick={() => {
          navigator.clipboard?.writeText(value).then(
            () => setCopied(true),
            // Denied clipboard: the value stays selectable to copy by hand.
            () => {},
          );
        }}
      >
        {copied ? <Check className="text-success-foreground" /> : <Copy />}
      </Button>
      <span aria-live="polite" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </>
  );
}
