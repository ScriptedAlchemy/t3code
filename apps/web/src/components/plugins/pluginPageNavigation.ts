import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";

export function validatePluginPageSearch(raw: Record<string, unknown>): PluginPageScope {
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

export function pluginPageLink(
  page: Pick<RegisteredPluginPage, "id" | "kind">,
  scope?: PluginPageScope,
) {
  return {
    to:
      page.kind === "settings.page"
        ? ("/settings/extensions/$" as const)
        : ("/extensions/$" as const),
    params: { _splat: page.id },
    ...(scope && { search: scope }),
  };
}
