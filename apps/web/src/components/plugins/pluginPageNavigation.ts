import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import * as Option from "effect/Option";

import type { ThreadRouteTarget } from "~/threadRoutes";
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

/** Null means the project's root. Undefined means the thread cannot vouch for a checkout. */
export function livePluginWorktree(
  state: EnvironmentThreadState | null,
  scope: PluginPageScope,
  shell: EnvironmentThreadShell | null,
): string | null | undefined {
  if (!state || state.status !== "live" || Option.isSome(state.error)) return undefined;
  const thread = Option.getOrNull(state.data)?.thread;
  if (
    !thread ||
    thread.id !== scope.threadId ||
    thread.projectId !== scope.projectId ||
    thread.deletedAt !== null ||
    thread.archivedAt !== null
  )
    return undefined;
  // The shell may omit an idle child. If both projections are present, wait for agreement.
  if (
    shell &&
    (shell.environmentId !== scope.environmentId ||
      shell.id !== thread.id ||
      shell.projectId !== thread.projectId ||
      shell.worktreePath !== thread.worktreePath ||
      shell.deletedAt !== null ||
      shell.archivedAt !== null)
  )
    return undefined;
  return thread.worktreePath;
}

export function readPluginPageResultKey(value: unknown) {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9:._~-]{0,2047}$/.test(value)
    ? value
    : undefined;
}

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
    ...(environmentId && projectId && resultKey && { resultKey }),
  });
}

/** While a route is loading, its search must never fall through to another project's client. */
export function pluginPaletteScope({
  extensionLocation,
  route,
  activeThread,
  activeDraftThread,
  defaultProjectRef,
}: {
  readonly extensionLocation: Record<string, unknown> | undefined;
  readonly route: ThreadRouteTarget | null;
  readonly activeThread: (ScopedProjectRef & { readonly id: ThreadId }) | null | undefined;
  readonly activeDraftThread: ScopedProjectRef | null | undefined;
  readonly defaultProjectRef: ScopedProjectRef | null;
}) {
  if (extensionLocation) return validatePluginPageSearch(extensionLocation);
  if (route?.kind === "server") {
    const { environmentId, threadId } = route.threadRef;
    return activeThread?.id === threadId && activeThread.environmentId === environmentId
      ? { environmentId, threadId, projectId: activeThread.projectId }
      : undefined;
  }
  if (route?.kind === "draft") {
    return activeDraftThread
      ? { environmentId: activeDraftThread.environmentId, projectId: activeDraftThread.projectId }
      : undefined;
  }
  return defaultProjectRef ?? undefined;
}

export function pluginPageLink(
  page: Pick<RegisteredPluginPage, "id">,
  scope?: PluginPageScope,
  resultKey?: string,
) {
  return {
    to: "/extensions/$" as const,
    params: { _splat: page.id },
    ...(scope && { search: validatePluginPageSearch({ ...scope, resultKey }) }),
  };
}
