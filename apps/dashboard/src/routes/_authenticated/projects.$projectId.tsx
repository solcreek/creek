import { createFileRoute, Link, Outlet } from "@tanstack/react-router";
import { useFeatures, useApiMode } from "@/lib/api-context";
import { RouteErrorFallback } from "@/components/route-error";
import { Page, PageHeader } from "@/components/page";
import { NavTabs, navTabClass } from "@/components/nav-tabs";

export const Route = createFileRoute("/_authenticated/projects/$projectId")({
  component: ProjectLayout,
  errorComponent: RouteErrorFallback,
});

type Tab = {
  to:
    | "/projects/$projectId"
    | "/projects/$projectId/analytics"
    | "/projects/$projectId/logs"
    | "/projects/$projectId/env"
    | "/projects/$projectId/domains"
    | "/projects/$projectId/settings";
  label: string;
};

function ProjectLayout() {
  const { projectId } = Route.useParams();
  const mode = useApiMode();
  const features = useFeatures();

  const tabs: Tab[] =
    mode === "creekd"
      ? [
          { to: "/projects/$projectId", label: "Overview" },
          { to: "/projects/$projectId/logs", label: "Logs" },
        ]
      : [
          { to: "/projects/$projectId", label: "Deployments" },
          ...(features.analytics
            ? [{ to: "/projects/$projectId/analytics", label: "Analytics" } as const]
            : []),
          { to: "/projects/$projectId/logs", label: "Logs" },
          ...(features.envVars
            ? [{ to: "/projects/$projectId/env", label: "Environment" } as const]
            : []),
          ...(features.customDomains
            ? [{ to: "/projects/$projectId/domains", label: "Domains" } as const]
            : []),
          { to: "/projects/$projectId/settings", label: "Settings" },
        ];

  return (
    <Page>
      {/* The header's breadcrumb leads back to Projects. */}
      <PageHeader title={projectId} />

      <NavTabs label={`${projectId} sections`}>
        {tabs.map((tab) => (
          <Link
            key={tab.to}
            to={tab.to}
            params={{ projectId }}
            // The first tab is the project's index page: active only there,
            // not on every page under it.
            activeOptions={{ exact: tab.to === "/projects/$projectId" }}
            className={navTabClass}
          >
            {tab.label}
          </Link>
        ))}
      </NavTabs>

      <Outlet />
    </Page>
  );
}
