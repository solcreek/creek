// Project settings: name and production branch, and deleting the project.
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "@solcreek/ui/components/button";
import { Input } from "@solcreek/ui/components/input";
import { Card, CardPanel } from "@solcreek/ui/components/card";
import { PageSection } from "@/components/page";
import { queryKeys } from "@/lib/query-keys";

export function GeneralSettings({ projectId }: { projectId: string }) {
  const { data: project } = useQuery({
    queryKey: queryKeys.project.detail(projectId),
    queryFn: () => api<{ slug: string; productionBranch: string }>(`/projects/${projectId}`),
  });

  const [branch, setBranch] = useState(project?.productionBranch ?? "main");

  return (
    <PageSection title="General">
      <Card>
        <CardPanel className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">Project Name</label>
            <Input value={project?.slug ?? projectId} disabled className="opacity-60" />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">Production Branch</label>
            <Input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" />
          </div>
        </CardPanel>
      </Card>
    </PageSection>
  );
}

export function DangerZone({ projectId }: { projectId: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [confirmSlug, setConfirmSlug] = useState("");

  const deleteProject = useMutation({
    mutationFn: () => api(`/projects/${projectId}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      navigate({ to: "/projects" });
    },
  });

  return (
    <PageSection title="Danger Zone" tone="danger">
      <Card className="border-destructive/30">
        <CardPanel className="space-y-4">
          <div>
            <p className="text-sm font-medium">Delete Project</p>
            <p className="mt-1 text-xs text-muted-foreground">
              This will permanently delete the project, all deployments, environment variables, and
              custom domains. This action cannot be undone.
            </p>
          </div>
          <div className="space-y-2">
            <Input
              value={confirmSlug}
              onChange={(e) => setConfirmSlug(e.target.value)}
              placeholder={projectId}
            />
          </div>
          <Button
            variant="destructive"
            size="sm"
            disabled={confirmSlug !== projectId || deleteProject.isPending}
            onClick={() => deleteProject.mutate()}
          >
            {deleteProject.isPending ? "Deleting..." : "Delete Project"}
          </Button>
        </CardPanel>
      </Card>
    </PageSection>
  );
}
