import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@solcreek/ui/components/button";
import { ShieldCheck } from "lucide-react";
import { api } from "@/lib/api";
import type { CloudflareStatus, CloudflareTeam } from "./CloudflarePanel";
import { PageSection } from "@/components/page";
import { LoadingState } from "@/components/states";
import { queryKeys } from "@/lib/query-keys";

import {
  type AccessStatus,
  type GoogleClient,
  type LoginMethod,
  type ManagedBody,
  Notice,
  type RemoveResult,
  errorMessage,
} from "./protection/shared";
import { ProtectionForm } from "./protection/form";
import { CustomerAppSummary, ManagedSummary, Unprotected } from "./protection/summary";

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
