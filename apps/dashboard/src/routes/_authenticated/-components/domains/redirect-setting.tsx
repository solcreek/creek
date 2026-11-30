// Whether the default hostname redirects to the primary domain.
import { useId } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { Alert, AlertDescription } from "@solcreek/ui/components/alert";
import {
  Card,
  CardDescription,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@solcreek/ui/components/card";
import { Switch } from "@solcreek/ui/components/switch";
import { api } from "@/lib/api";
import { LoadingState } from "@/components/states";
import { queryKeys } from "@/lib/query-keys";
import {
  type CustomDomain,
  type DomainsTeam,
  type ProjectRedirectSetting,
  errorMessage,
  isPrimary,
} from "./shared";

/**
 * Whether the default {project}-{team} hostname redirects to the primary
 * domain. The dispatch worker answers it with a 308 once the primary domain
 * is active; with the redirect off it serves the site, marked noindex.
 */
export function RedirectSetting({
  projectId,
  team,
  domains,
}: {
  projectId: string;
  team: DomainsTeam;
  domains: CustomDomain[] | undefined;
}) {
  const queryClient = useQueryClient();
  const labelId = useId();
  // Under ["project", projectId] so a project refresh elsewhere reaches it,
  // with the team so another team's same-slug project never answers for it.
  const projectKey = queryKeys.project.detailForTeam(projectId, team);

  const project = useQuery({
    queryKey: projectKey,
    queryFn: () => api<ProjectRedirectSetting>(`/projects/${projectId}`, { team: team.slug }),
  });

  const update = useMutation({
    mutationFn: (redirectToPrimary: boolean) =>
      api<{ ok: boolean; redirectToPrimary: boolean }>(`/projects/${projectId}/domains`, {
        method: "PATCH",
        team: team.slug,
        body: JSON.stringify({ redirectToPrimary }),
      }),
    onSuccess: (result) => {
      queryClient.setQueryData<ProjectRedirectSetting>(projectKey, (prev) =>
        prev ? { ...prev, redirectToPrimaryDomain: result.redirectToPrimary ? 1 : 0 } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: projectKey, exact: true });
    },
  });

  const setting = project.data?.redirectToPrimaryDomain;
  // An API from before primary domains has no setting to show.
  if (project.isSuccess && (setting === undefined || setting === null)) return null;

  const on = Boolean(setting);
  const primary = domains?.find(isPrimary);

  let state: string | null = null;
  if (project.isSuccess && domains) {
    if (on) {
      state = !primary
        ? "The project has no domain yet: the redirect starts once one is added and active."
        : primary.status === "active"
          ? `The default hostname redirects to ${primary.hostname}.`
          : `${primary.hostname} is ${primary.status}: the redirect starts once it is active.`;
    } else {
      state =
        primary?.status === "active"
          ? `The default hostname serves the site itself, marked noindex so search engines list ${primary.hostname} instead.`
          : "The default hostname serves the site itself.";
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Redirect to the primary domain</CardTitle>
        <CardDescription>
          The primary domain is the project's canonical address. With the redirect on, the project's
          default hostname answers with a permanent redirect (308) to it, keeping the path and
          query.
        </CardDescription>
      </CardHeader>
      <CardPanel className="space-y-3">
        {project.isLoading ? (
          <LoadingState />
        ) : project.error ? (
          <Alert variant="error">
            <AlertTriangle />
            <AlertDescription className="text-foreground">
              Could not load the redirect setting: {errorMessage(project.error)}
            </AlertDescription>
          </Alert>
        ) : (
          <>
            <div className="flex items-center justify-between gap-4">
              <span id={labelId} className="text-sm font-medium">
                Redirect the default hostname
              </span>
              <Switch
                aria-labelledby={labelId}
                checked={on}
                disabled={update.isPending}
                onCheckedChange={(checked) => update.mutate(checked)}
              />
            </div>
            {state && <p className="text-sm text-muted-foreground">{state}</p>}
          </>
        )}
        {update.isError && (
          <Alert variant="error">
            <AlertTriangle />
            <AlertDescription className="text-foreground">
              Could not change the redirect: {errorMessage(update.error)}
            </AlertDescription>
          </Alert>
        )}
      </CardPanel>
    </Card>
  );
}
