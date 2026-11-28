import { createFileRoute } from "@tanstack/react-router";
import { useFeatures } from "@/lib/api-context";
import { useCurrentTeam } from "@/lib/auth";
import { DomainsPanel } from "./-components/DomainsPanel";

export const Route = createFileRoute("/_authenticated/projects/$projectId/domains")({
  component: DomainsTab,
});

function DomainsTab() {
  const { projectId } = Route.useParams();
  const features = useFeatures();
  // The team the sidebar shows. Project slugs are unique per team only, so the
  // panel names this team on every request and in every cache key.
  const { team, isPending } = useCurrentTeam();
  // The tab is hidden in creekd mode; this covers a typed-in URL.
  if (!features.customDomains) {
    return (
      <p className="text-sm text-muted-foreground">
        Custom domains are not available on this server.
      </p>
    );
  }
  if (!team) {
    return (
      <p className="text-sm text-muted-foreground">
        {isPending ? "Loading…" : "Select a team in the sidebar to manage its domains."}
      </p>
    );
  }
  // key: a team switch starts the panel over, dropping any open dialog or notice.
  return (
    <DomainsPanel key={team.id} projectId={projectId} team={{ id: team.id, slug: team.slug }} />
  );
}
