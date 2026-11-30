import { createFileRoute } from "@tanstack/react-router";
import { BindingsPanel } from "./-components/BindingsPanel";
import { ProtectionPanel } from "./-components/ProtectionPanel";
import { useFeatures } from "@/lib/api-context";
import { useCurrentTeam } from "@/lib/auth";
import { DangerZone, GeneralSettings } from "./-components/settings/general";
import { GitHubConnectionSection } from "./-components/settings/github-connection";
import { TriggersSection } from "./-components/settings/triggers";

export const Route = createFileRoute("/_authenticated/projects/$projectId/settings")({
  component: ProjectSettingsTab,
});

function ProjectSettingsTab() {
  const { projectId } = Route.useParams();
  const features = useFeatures();
  const { team } = useCurrentTeam();

  return (
    // One column, the narrow page width, like every other settings page.
    <div className="max-w-3xl space-y-8">
      <GeneralSettings projectId={projectId} />
      <GitHubConnectionSection projectId={projectId} />
      <TriggersSection projectId={projectId} />
      {/* Cloudflare Access goes through the team's Cloudflare connection: hosted Creek only.
          Keyed by team and project, so switching either starts from clean state. */}
      {features.teams && team && (
        <ProtectionPanel key={`${team.id}:${projectId}`} team={team} projectId={projectId} />
      )}
      <BindingsPanel projectId={projectId} />
      <DangerZone projectId={projectId} />
    </div>
  );
}
