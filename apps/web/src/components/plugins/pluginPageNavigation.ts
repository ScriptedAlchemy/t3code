import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";

export function projectNavigationDestinations(
  environmentId: EnvironmentId,
  projects: ReadonlyArray<
    Pick<EnvironmentProject, "environmentId" | "id" | "title" | "archivedAt" | "isScratch">
  >,
  includeArchived: boolean,
) {
  return projects
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        !project.isScratch &&
        (project.archivedAt == null || includeArchived),
    )
    .map((project) => ({ projectId: project.id, label: project.title }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.projectId.localeCompare(b.projectId));
}

export const readPluginPageResultKey = (value: unknown) =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9:._~-]{0,2047}$/.test(value)
    ? value
    : undefined;

export function validatePluginPageSearch(raw: Record<string, unknown>) {
  const readId = (value: unknown) =>
    typeof value === "string" && value.length <= 256 && value.trim() === value && value.length > 0
      ? value
      : undefined;
  const environmentId = readId(raw.environmentId);
  const projectId = readId(raw.projectId);
  const threadId = readId(raw.threadId);
  const resultKey = readPluginPageResultKey(raw.resultKey);
  return Object.freeze({
    ...(environmentId && { environmentId: EnvironmentId.make(environmentId) }),
    ...(environmentId && projectId && { projectId: ProjectId.make(projectId) }),
    ...(environmentId && threadId && { threadId: ThreadId.make(threadId) }),
    ...(resultKey && { resultKey }),
  });
}

export function pluginPageLink(
  page: Pick<RegisteredPluginPage, "id" | "kind">,
  scope?: PluginPageScope,
  resultKey?: string,
) {
  const key = readPluginPageResultKey(resultKey);
  return {
    to:
      page.kind === "settings.page"
        ? ("/settings/extensions/$" as const)
        : ("/extensions/$" as const),
    params: { _splat: page.id },
    ...((scope || key) && { search: { ...scope, ...(key && { resultKey: key }) } }),
  };
}
