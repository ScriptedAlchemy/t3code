import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { randomUUID } from "~/lib/utils";

type Incarnation = Pick<EnvironmentProject, "workspaceRoot" | "createdAt"> & {
  readonly generation: string;
};

/** Names each admitted project incarnation without disclosing its root. Retired IDs are dropped. */
export function projectNavigationDestinations(
  environmentId: EnvironmentId,
  projects: ReadonlyArray<
    Pick<
      EnvironmentProject,
      "environmentId" | "id" | "title" | "archivedAt" | "isScratch" | "workspaceRoot" | "createdAt"
    >
  >,
  includeArchived: boolean,
  known: ReadonlyMap<string, Incarnation> = new Map(),
) {
  const incarnations = new Map<string, Incarnation>();
  const destinations = projects
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        !project.isScratch &&
        (project.archivedAt == null || includeArchived),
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
