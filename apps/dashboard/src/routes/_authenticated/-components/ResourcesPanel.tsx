/**
 * Team-level Resources panel.
 *
 * List / create / rename / delete team-owned resources. Attach/detach
 * lives on the project Settings page — here we show "attached projects"
 * per row as a read-only badge.
 *
 * Accepts an optional `kind` prop to filter by resource type.
 */

import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "@solcreek/ui/components/button";
import { Badge } from "@solcreek/ui/components/badge";
import { Input } from "@solcreek/ui/components/input";
import { Card, CardPanel } from "@solcreek/ui/components/card";
import { EmptyDescription, EmptyHeader } from "@solcreek/ui/components/empty";
import { ConfirmAction } from "@/components/confirm-action";
import { Page, PageHeader } from "@/components/page";
import { EmptyFrame, LoadingState } from "@/components/states";
import { queryKeys } from "@/lib/query-keys";

interface Resource {
  id: string;
  teamId: string;
  kind: string;
  name: string;
  cfResourceId: string | null;
  cfResourceType: string | null;
  status: string;
  createdAt: number;
  updatedAt: number;
}

interface ResourceDetail extends Resource {
  bindings: Array<{ projectId: string; projectSlug: string; bindingName: string }>;
}

const NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/;

const KIND_LABELS: Record<string, string> = {
  database: "Database",
  storage: "Storage",
  cache: "Cache",
  ai: "AI",
};

const KIND_DESCRIPTIONS: Record<string, string> = {
  database: "D1 SQL databases. Attach to projects as env.DB.",
  storage: "R2 object storage buckets. Attach to projects as env.STORAGE.",
  cache: "KV key-value namespaces. Attach to projects as env.KV.",
  ai: "Workers AI bindings. Attach to projects as env.AI.",
};

const KIND_CLI_HINT: Record<string, string> = {
  database: "creek db create <name>",
  storage: "creek storage create <name>",
  cache: "creek cache create <name>",
  ai: "creek ai create <name>",
};

export function ResourcesPanel({ kind }: { kind?: string } = {}) {
  const qc = useQueryClient();
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: queryKeys.resources.all,
    queryFn: () => api<{ resources: Resource[] }>("/resources"),
  });

  const create = useMutation({
    mutationFn: (input: { kind: string; name: string }) =>
      api("/resources", { method: "POST", body: JSON.stringify(input) }),
    onSuccess: () => {
      setShowCreate(false);
      setNewName("");
      setCreateError(null);
      qc.invalidateQueries({ queryKey: queryKeys.resources.all });
    },
    onError: (err) => setCreateError((err as Error).message),
  });

  const filtered = kind ? data?.resources?.filter((r) => r.kind === kind) : data?.resources;

  const label = kind ? (KIND_LABELS[kind] ?? kind) : "Resources";
  const description = kind
    ? KIND_DESCRIPTIONS[kind]
    : "Team-owned databases, storage buckets, and caches. Attach to one or more projects from the project's Settings page.";
  const cliHint = kind
    ? (KIND_CLI_HINT[kind] ?? `creek resource create <name>`)
    : "creek db create <name>";

  return (
    <Page width="narrow">
      <PageHeader
        title={label}
        description={description}
        actions={
          !showCreate && (
            <Button size="sm" onClick={() => setShowCreate(true)}>
              Create
            </Button>
          )
        }
      />
      <div className="space-y-4">
        {showCreate && (
          <Card>
            <CardPanel className="space-y-3 p-4">
              <div className="flex gap-2">
                {!kind && (
                  <select
                    value={kind ?? "database"}
                    disabled
                    className="rounded-md border border-border bg-background px-2 py-1 text-sm"
                  >
                    <option value="database">database</option>
                    <option value="storage">storage</option>
                    <option value="cache">cache</option>
                    <option value="ai">ai</option>
                  </select>
                )}
                <Input
                  placeholder="name (lowercase, dash/underscore)"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  className="flex-1"
                />
                <Button
                  size="sm"
                  disabled={!NAME_RE.test(newName) || create.isPending}
                  onClick={() => create.mutate({ kind: kind ?? "database", name: newName })}
                >
                  {create.isPending ? "Creating..." : "Create"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setShowCreate(false);
                    setNewName("");
                    setCreateError(null);
                  }}
                >
                  Cancel
                </Button>
              </div>
              {createError && <p className="text-xs text-destructive">{createError}</p>}
              {newName && !NAME_RE.test(newName) && (
                <p className="text-xs text-warning-foreground">
                  Name must be lowercase, start with a letter, &le;63 chars; hyphen and underscore
                  OK.
                </p>
              )}
            </CardPanel>
          </Card>
        )}

        {isLoading ? (
          <LoadingState />
        ) : !filtered?.length ? (
          <EmptyFrame>
            <EmptyHeader>
              <EmptyDescription>
                No {kind ? KIND_LABELS[kind]?.toLowerCase() + " resources" : "resources"} yet.
                Create one above or via <code className="font-mono">{cliHint}</code>.
              </EmptyDescription>
            </EmptyHeader>
          </EmptyFrame>
        ) : (
          <Card render={<ul />} className="divide-y divide-border">
            {filtered.map((r) => (
              <ResourceRow key={r.id} resource={r} showKind={!kind} />
            ))}
          </Card>
        )}
      </div>
    </Page>
  );
}

function ResourceRow({ resource, showKind = true }: { resource: Resource; showKind?: boolean }) {
  const qc = useQueryClient();
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState(resource.name);

  const { data: detail } = useQuery({
    queryKey: queryKeys.resources.detail(resource.id),
    queryFn: () => api<ResourceDetail>(`/resources/${resource.id}`),
  });

  const rename = useMutation({
    mutationFn: (name: string) =>
      api(`/resources/${resource.id}`, {
        method: "PATCH",
        body: JSON.stringify({ name }),
      }),
    onSuccess: () => {
      setRenaming(false);
      qc.invalidateQueries({ queryKey: queryKeys.resources.all });
      qc.invalidateQueries({ queryKey: queryKeys.resources.detail(resource.id) });
    },
  });

  const del = useMutation({
    mutationFn: () => api(`/resources/${resource.id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.resources.all }),
  });

  const attachedTo = detail?.bindings ?? [];

  return (
    <li className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
      <div className="flex items-center gap-2 min-w-0 flex-1">
        {showKind && (
          <Badge variant="outline" size="sm" className="font-mono">
            {resource.kind}
          </Badge>
        )}
        {renaming ? (
          <Input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            className="h-7 text-xs"
            autoFocus
          />
        ) : (
          <Link
            to="/resources/$resourceId"
            params={{ resourceId: resource.id }}
            className="font-mono truncate hover:underline"
          >
            {resource.name}
          </Link>
        )}
        {attachedTo.length > 0 ? (
          <span className="text-muted-foreground truncate">
            &rarr; {attachedTo.map((b) => `${b.projectSlug}:${b.bindingName}`).join(", ")}
          </span>
        ) : (
          <span className="text-muted-foreground">unattached</span>
        )}
      </div>
      <div className="flex items-center gap-1 shrink-0">
        {renaming ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={!NAME_RE.test(newName) || newName === resource.name}
              onClick={() => rename.mutate(newName)}
            >
              Save
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setRenaming(false);
                setNewName(resource.name);
              }}
            >
              Cancel
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" size="sm" onClick={() => setRenaming(true)}>
              Rename
            </Button>
            <ConfirmAction
              trigger={
                <Button
                  variant="ghost"
                  size="sm"
                  title={
                    attachedTo.length > 0 ? "Detach from all projects before deleting" : undefined
                  }
                />
              }
              disabled={attachedTo.length > 0 || del.isPending}
              title={`Delete "${resource.name}"?`}
              description="The backing Cloudflare resource will be scheduled for cleanup, and its data cannot be recovered. This cannot be undone."
              confirmLabel="Delete"
              onConfirm={() => del.mutate()}
            >
              Delete
            </ConfirmAction>
          </>
        )}
      </div>
    </li>
  );
}
