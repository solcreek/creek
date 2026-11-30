import { createFileRoute } from "@tanstack/react-router";
import { useApiMode } from "@/lib/api-context";
import { AppOverviewTab } from "./-components/deployments/app-overview";
import { DeploymentsTab } from "./-components/deployments/deployment-list";

export const Route = createFileRoute("/_authenticated/projects/$projectId/")({
  component: ProjectIndexTab,
});

function ProjectIndexTab() {
  const mode = useApiMode();
  if (mode === "creekd") return <AppOverviewTab />;
  return <DeploymentsTab />;
}
