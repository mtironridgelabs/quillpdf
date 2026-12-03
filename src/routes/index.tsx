import { createFileRoute } from "@tanstack/react-router";
import { Workspace } from "@/components/quire/workspace";

export const Route = createFileRoute("/")({
  component: Workspace,
});
