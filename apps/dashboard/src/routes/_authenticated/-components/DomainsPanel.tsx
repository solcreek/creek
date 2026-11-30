import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Globe, Info, Plus } from "lucide-react";
import { Alert, AlertDescription } from "@solcreek/ui/components/alert";
import { Button } from "@solcreek/ui/components/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@solcreek/ui/components/card";
import {
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@solcreek/ui/components/empty";
import { Field, FieldLabel } from "@solcreek/ui/components/field";
import { Input } from "@solcreek/ui/components/input";
import { ConnectionError } from "@/components/connection-error";
import { api } from "@/lib/api";
import { EmptyFrame, LoadingState } from "@/components/states";
import {
  type AddDomainResult,
  type CustomDomain,
  type DomainsTeam,
  domainsKey,
  errorMessage,
} from "./domains/shared";
import { DomainRow } from "./domains/domain-row";
import { RedirectSetting } from "./domains/redirect-setting";

/**
 * A project's custom domains: add, DNS records, activate, primary, redirect
 * and remove — what `creek domains` does from the CLI.
 */
export function DomainsPanel({ projectId, team }: { projectId: string; team: DomainsTeam }) {
  const queryClient = useQueryClient();
  const listKey = domainsKey(team, projectId);
  const [hostname, setHostname] = useState("");
  // Domains whose DNS records are shown; a domain just added opens its own.
  const [openDns, setOpenDns] = useState<Record<string, boolean>>({});

  const domains = useQuery({
    queryKey: listKey,
    queryFn: () => api<CustomDomain[]>(`/projects/${projectId}/domains`, { team: team.slug }),
  });

  const add = useMutation({
    mutationFn: (name: string) =>
      api<AddDomainResult>(`/projects/${projectId}/domains`, {
        method: "POST",
        team: team.slug,
        body: JSON.stringify({ hostname: name }),
      }),
    onSuccess: (result) => {
      setHostname("");
      if (result.domain.status !== "active") {
        setOpenDns((prev) => ({ ...prev, [result.domain.id]: true }));
      }
      void queryClient.invalidateQueries({ queryKey: listKey, exact: true });
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const name = hostname.trim();
    if (name) add.mutate(name);
  };

  const list = domains.data ?? [];

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Custom domains</CardTitle>
          <CardDescription>
            Serve this project on a domain you own. Add it here, point its DNS at Creek, and the
            certificate is issued once the record resolves.
          </CardDescription>
        </CardHeader>
        <CardPanel className="space-y-3">
          <form onSubmit={submit} className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <Field className="min-w-0 flex-1">
              <FieldLabel>Domain</FieldLabel>
              <Input
                value={hostname}
                onChange={(e) => {
                  setHostname(e.target.value);
                  if (add.isError || add.data?.idempotent) add.reset();
                }}
                placeholder="app.example.com"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={add.isError || undefined}
              />
            </Field>
            <Button type="submit" disabled={!hostname.trim()} loading={add.isPending}>
              <Plus data-icon="inline-start" />
              Add domain
            </Button>
          </form>
          {add.isError && (
            <Alert variant="error">
              <AlertTriangle />
              <AlertDescription className="text-foreground">
                Could not add the domain: {errorMessage(add.error)}
              </AlertDescription>
            </Alert>
          )}
          {add.data?.idempotent && (
            <Alert variant="info" role="status">
              <Info />
              <AlertDescription className="text-foreground">
                {add.data.domain.hostname} is already a domain of this project.
              </AlertDescription>
            </Alert>
          )}
        </CardPanel>

        <div className="border-t">
          {domains.isLoading ? (
            <LoadingState label="Loading domains…" className="p-6" />
          ) : domains.error ? (
            <div className="p-4 sm:p-6">
              <ConnectionError error={domains.error} onRetry={() => void domains.refetch()} />
            </div>
          ) : list.length === 0 ? (
            <EmptyFrame bordered={false}>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Globe />
                </EmptyMedia>
                <EmptyTitle className="text-base">No custom domains</EmptyTitle>
                <EmptyDescription>
                  The project is served on its default hostname only. Add a domain above, or run{" "}
                  <code className="rounded bg-code-bg px-1 font-mono text-xs">
                    creek domains add app.example.com
                  </code>
                </EmptyDescription>
              </EmptyHeader>
            </EmptyFrame>
          ) : (
            <ul className="divide-y" aria-label="Custom domains">
              {list.map((domain) => (
                <DomainRow
                  key={domain.id}
                  projectId={projectId}
                  team={team}
                  domain={domain}
                  domains={list}
                  dnsOpen={Boolean(openDns[domain.id])}
                  onToggleDns={() =>
                    setOpenDns((prev) => ({ ...prev, [domain.id]: !prev[domain.id] }))
                  }
                />
              ))}
            </ul>
          )}
        </div>
      </Card>

      <RedirectSetting projectId={projectId} team={team} domains={domains.data} />
    </div>
  );
}
