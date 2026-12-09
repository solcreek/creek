import { useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "@/lib/api";
import { authClient } from "@/lib/auth";
import { RepoPicker } from "@/components/repo-picker";
import { Button } from "@solcreek/ui/components/button";
import { Card, CardHeader, CardPanel, CardTitle } from "@solcreek/ui/components/card";
import { Loader2 } from "lucide-react";
import { Page, PageHeader } from "@/components/page";
import { queryKeys } from "@/lib/query-keys";

export const Route = createFileRoute("/_authenticated/github/setup")({
  component: GitHubSetupPage,
  validateSearch: (search: Record<string, unknown>) => ({
    installation_id: Number(search.installation_id) || 0,
    state: typeof search.state === "string" && search.state.length > 0 ? search.state : undefined,
    code: typeof search.code === "string" && search.code.length > 0 ? search.code : undefined,
    error: typeof search.error === "string" && search.error.length > 0 ? search.error : undefined,
  }),
});

interface InstallationRow {
  id: number;
  accountLogin: string;
}

function GitHubSetupPage() {
  const { installation_id, state, code, error: linkError } = Route.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [claimed, setClaimed] = useState(false);

  const installationsQuery = useQuery({
    queryKey: queryKeys.github.installations(),
    queryFn: () => api<InstallationRow[]>("/github/installations"),
    enabled: installation_id > 0,
  });

  const alreadyClaimed =
    installationsQuery.data?.some((inst) => inst.id === installation_id) ?? false;
  const isReady = claimed || alreadyClaimed;

  // Claim the installation only after explicit confirmation with a valid setup state.
  const claimMutation = useMutation({
    mutationFn: () =>
      api<{ ok: boolean; returnTo?: string | null }>(
        `/github/installations/${installation_id}/claim`,
        {
          method: "POST",
          body: JSON.stringify({
            state,
            ...(code ? { code } : {}),
          }),
        },
      ),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.github.installations() });
      if (data.returnTo && data.returnTo.startsWith("/") && !data.returnTo.startsWith("//")) {
        navigate({ to: data.returnTo as never });
        return;
      }
      setClaimed(true);
    },
  });

  const needsGitHubLink =
    claimMutation.error instanceof ApiError &&
    claimMutation.error.code === "github_account_required";

  // Fetch repos once installation ownership is confirmed
  const { data: repos, isLoading: reposLoading } = useQuery({
    queryKey: queryKeys.github.repos(installation_id),
    queryFn: () => api<any[]>(`/github/installations/${installation_id}/repos`),
    enabled: installation_id > 0 && isReady,
  });

  if (!installation_id) {
    return (
      <Page width="narrow">
        <PageHeader
          title="GitHub Setup"
          description="Missing installation ID. Please install the Creek GitHub App first."
        />
      </Page>
    );
  }

  if (installationsQuery.isLoading && !isReady) {
    return (
      <div className="flex items-center justify-center p-12">
        <Loader2 className="mr-2 size-5 animate-spin" />
        <span className="text-muted-foreground">Checking GitHub installation...</span>
      </div>
    );
  }

  if (!isReady) {
    return (
      <Page width="narrow">
        <PageHeader
          title="GitHub Setup"
          description="Connect your GitHub App installation to import repositories."
        />
        <Card>
          <CardHeader>
            <CardTitle render={<h2 />}>
              {state ? "Confirm GitHub Installation" : "Confirmation Token Required"}
            </CardTitle>
          </CardHeader>
          <CardPanel className="space-y-4">
            {!state ? (
              <>
                <p className="text-sm text-muted-foreground">
                  This setup link is missing its confirmation token. Start the GitHub App
                  installation from the New Project page to verify ownership.
                </p>
                <Button onClick={() => navigate({ to: "/new" })}>Go to New Project</Button>
              </>
            ) : (
              <>
                <p className="text-sm text-muted-foreground">
                  Confirm connecting GitHub App installation{" "}
                  <span className="font-mono text-foreground">#{installation_id}</span> to your
                  current team.
                </p>
                {claimMutation.isError ? (
                  <p className="text-sm text-destructive">
                    {(claimMutation.error as Error)?.message || "Failed to connect installation"}
                  </p>
                ) : (
                  linkError && (
                    <p className="text-sm text-destructive">
                      {linkError.toLowerCase().includes("email")
                        ? "Your GitHub primary email must match your Creek account email to link."
                        : `GitHub account linking failed (${linkError}).`}
                    </p>
                  )
                )}
                <div className="flex gap-2">
                  {needsGitHubLink ? (
                    <Button
                      onClick={() =>
                        authClient.linkSocial({
                          provider: "github",
                          callbackURL: window.location.href,
                          errorCallbackURL: window.location.href,
                        })
                      }
                    >
                      Link GitHub Account
                    </Button>
                  ) : (
                    <Button
                      onClick={() => claimMutation.mutate()}
                      disabled={claimMutation.isPending}
                    >
                      {claimMutation.isPending ? (
                        <>
                          <Loader2 className="mr-2 size-4 animate-spin" />
                          Connecting...
                        </>
                      ) : (
                        "Confirm & Connect"
                      )}
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    onClick={() => navigate({ to: "/new" })}
                    disabled={claimMutation.isPending}
                  >
                    Cancel
                  </Button>
                </div>
              </>
            )}
          </CardPanel>
        </Card>
      </Page>
    );
  }

  if (reposLoading) {
    return (
      <div className="flex items-center justify-center p-12">
        <Loader2 className="mr-2 size-5 animate-spin" />
        <span className="text-muted-foreground">Loading repositories...</span>
      </div>
    );
  }

  return (
    <Page width="narrow">
      <PageHeader
        title="Import Repository"
        description="Select a repository to deploy. Creek auto-detects your framework and configuration."
      />

      <RepoPicker
        repos={repos ?? []}
        installationId={installation_id}
        onImport={(repo) => {
          navigate({
            to: "/new/configure",
            search: {
              url: undefined,
              installation_id,
              owner: repo.owner,
              repo: repo.name,
            },
          });
        }}
      />
    </Page>
  );
}
