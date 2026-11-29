/**
 * Per-project Bindings panel (project Settings page).
 *
 * Shows which team resources are attached to this project under which
 * ENV var names. Allows attach via dropdown-of-existing-resources and
 * detach inline.
 */

import { useState, useMemo } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "@solcreek/ui/components/button";
import { Badge } from "@solcreek/ui/components/badge";
import { Input } from "@solcreek/ui/components/input";
import { Card, CardPanel } from "@solcreek/ui/components/card";
import { EmptyDescription, EmptyHeader } from "@solcreek/ui/components/empty";
import { ConnectionError } from "@/components/connection-error";
import { ConfirmAction } from "@/components/confirm-action";
import { PageSection } from "@/components/page";
import { EmptyFrame, LoadingState } from "@/components/states";
import { queryKeys } from "@/lib/query-keys";
import { NativeSelect } from "@/components/native-select";

interface Resource {
  id: string;
  kind: string;
  name: string;
  status: string;
}

interface Binding {
  bindingName: string;
  resourceId: string;
  kind: string;
  name: string;
  status: string;
  createdAt: number;
}

const BINDING_NAME_RE = /^[A-Z][A-Z0-9_]{0,62}$/;

export function BindingsPanel({ projectId }: { projectId: string }) {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [selectedResourceId, setSelectedResourceId] = useState<string>("");
  const [bindingName, setBindingName] = useState("DB");
  const [attachError, setAttachError] = useState<string | null>(null);

  const { data: resources } = useQuery({
    queryKey: queryKeys.resources.all,
    queryFn: () => api<{ resources: Resource[] }>("/resources"),
  });

  const {
    data: bindings,
    isLoading,
    error: bindingsError,
    refetch: refetchBindings,
  } = useQuery({
    queryKey: queryKeys.bindings(projectId),
    queryFn: () => api<{ bindings: Binding[] }>(`/projects/${projectId}/bindings`),
  });

  const attach = useMutation({
    mutationFn: (input: { resourceId: string; bindingName: string }) =>
      api(`/projects/${projectId}/bindings`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: () => {
      setAdding(false);
      setSelectedResourceId("");
      setBindingName("DB");
      setAttachError(null);
      qc.invalidateQueries({ queryKey: queryKeys.bindings(projectId) });
    },
    onError: (err) => setAttachError((err as Error).message),
  });

  const detach = useMutation({
    mutationFn: (name: string) =>
      api(`/projects/${projectId}/bindings/${name}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.bindings(projectId) }),
  });

  // Don't show resources that are already bound under any name — users
  // occasionally want the same resource under two names, but it's rare.
  // Keeping the UI simple; attach by CLI is the escape hatch.
  const availableResources = useMemo(() => {
    const bound = new Set(bindings?.bindings.map((b) => b.resourceId) ?? []);
    return (resources?.resources ?? []).filter((r) => r.status === "active" && !bound.has(r.id));
  }, [resources, bindings]);

  return (
    <PageSection
      title="Resource bindings"
      description={
        <>
          Which team resources are available in this project's runtime and under which ENV var name.
          Your code reads <code className="font-mono">env.DB</code> etc. — no wrangler.toml
          hand-editing needed.
        </>
      }
      actions={
        !adding &&
        availableResources.length > 0 && (
          <Button size="sm" onClick={() => setAdding(true)}>
            Attach
          </Button>
        )
      }
    >
      <div className="space-y-4">
        {adding && (
          <Card>
            <CardPanel className="space-y-3 p-4">
              <div className="flex flex-wrap items-center gap-2">
                <NativeSelect
                  aria-label="Resource"
                  value={selectedResourceId}
                  onChange={(e) => setSelectedResourceId(e.target.value)}
                  size="sm"
                >
                  <option value="">Choose resource…</option>
                  {availableResources.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.kind}: {r.name}
                    </option>
                  ))}
                </NativeSelect>
                <span className="text-xs text-muted-foreground">as env.</span>
                <Input
                  value={bindingName}
                  onChange={(e) => setBindingName(e.target.value.toUpperCase())}
                  className="h-8 w-32 text-sm font-mono"
                />
                <Button
                  size="sm"
                  disabled={
                    !selectedResourceId || !BINDING_NAME_RE.test(bindingName) || attach.isPending
                  }
                  onClick={() => attach.mutate({ resourceId: selectedResourceId, bindingName })}
                >
                  {attach.isPending ? "Attaching..." : "Attach"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setAdding(false);
                    setAttachError(null);
                  }}
                >
                  Cancel
                </Button>
              </div>
              {attachError && <p className="text-xs text-destructive">{attachError}</p>}
              {bindingName && !BINDING_NAME_RE.test(bindingName) && (
                <p className="text-xs text-warning-foreground">
                  Binding name must be uppercase, start with a letter, ≤63 chars.
                </p>
              )}
            </CardPanel>
          </Card>
        )}

        {isLoading ? (
          <LoadingState />
        ) : bindingsError ? (
          <ConnectionError error={bindingsError} onRetry={() => refetchBindings()} />
        ) : !bindings?.bindings?.length ? (
          <EmptyFrame>
            <EmptyHeader>
              <EmptyDescription>
                No resources attached. Create one in team Settings → Resources, then attach it here.
              </EmptyDescription>
            </EmptyHeader>
          </EmptyFrame>
        ) : (
          <Card render={<ul />} className="divide-y divide-border">
            {bindings.bindings.map((b) => (
              <li
                key={b.bindingName}
                className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-mono text-foreground">env.{b.bindingName}</span>
                  <span className="text-muted-foreground">→</span>
                  <Badge variant="outline" size="sm" className="font-mono">
                    {b.kind}
                  </Badge>
                  <span className="font-mono truncate">{b.name}</span>
                </div>
                <ConfirmAction
                  trigger={<Button variant="ghost" size="sm" />}
                  title={`Detach env.${b.bindingName}?`}
                  description={
                    <>
                      Removes the binding to <span className="font-mono">{b.name}</span> from this
                      project. The resource and its data are kept.
                    </>
                  }
                  confirmLabel="Detach"
                  onConfirm={() => detach.mutate(b.bindingName)}
                >
                  Detach
                </ConfirmAction>
              </li>
            ))}
          </Card>
        )}
      </div>
    </PageSection>
  );
}
