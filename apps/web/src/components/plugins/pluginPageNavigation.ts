import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";

import { randomUUID } from "~/lib/utils";

export type ProjectNavigationProject = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "title" | "archivedAt" | "isScratch" | "workspaceRoot" | "createdAt"
>;

type ProjectIncarnation = Pick<ProjectNavigationProject, "workspaceRoot" | "createdAt"> & {
  readonly generation: string;
};

export function projectNavigationDestinations(
  environmentId: EnvironmentId,
  projects: ReadonlyArray<ProjectNavigationProject>,
  known: ReadonlyMap<string, ProjectIncarnation> = new Map(),
) {
  const incarnations = new Map<string, ProjectIncarnation>();
  const destinations = projects
    .filter(
      (project) =>
        project.environmentId === environmentId && !project.isScratch && project.archivedAt == null,
    )
    .map((project) => {
      const prior = known.get(project.id);
      const incarnation =
        prior?.workspaceRoot === project.workspaceRoot && prior.createdAt === project.createdAt
          ? prior
          : {
              workspaceRoot: project.workspaceRoot,
              createdAt: project.createdAt,
              generation: randomUUID(),
            };
      incarnations.set(project.id, incarnation);
      return { projectId: project.id, label: project.title, generation: incarnation.generation };
    })
    .sort((a, b) => a.label.localeCompare(b.label) || a.projectId.localeCompare(b.projectId));
  return { destinations, incarnations };
}

export function validatePluginPageSearch(raw: Record<string, unknown>) {
  const readId = (value: unknown) =>
    typeof value === "string" && value.length <= 256 && value.trim() === value && value.length > 0
      ? value
      : undefined;
  const environmentId = readId(raw.environmentId);
  const projectId = readId(raw.projectId);
  const threadId = readId(raw.threadId);
  return Object.freeze({
    ...(environmentId && { environmentId: EnvironmentId.make(environmentId) }),
    ...(environmentId && projectId && { projectId: ProjectId.make(projectId) }),
    ...(environmentId && threadId && { threadId: ThreadId.make(threadId) }),
  });
}

export function pluginPageLink(page: Pick<RegisteredPluginPage, "id">, scope?: PluginPageScope) {
  return {
    to: "/extensions/$" as const,
    params: { _splat: page.id },
    ...(scope && { search: validatePluginPageSearch({ ...scope }) }),
  };
}
