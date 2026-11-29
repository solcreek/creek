import { createFileRoute } from "@tanstack/react-router";
import { ResourcesPanel } from "../-components/ResourcesPanel";

export const Route = createFileRoute("/_authenticated/resources/storage")({
  // The panel is the whole page: its header names the kind and holds Create.
  component: () => <ResourcesPanel kind="storage" />,
});
