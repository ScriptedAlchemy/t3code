import { EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  buildProjectGroups,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import type { RegisteredSettingsPage } from "@t3tools/plugin-api/ui-registry";
import { useUiCompositionValue } from "../../federation/uiComposition";
import type { EnvironmentPresentation } from "../../state/environments";
import { useOptionalSettingsScope } from "../settings/SettingsScopeContext";
import { workspaceRuntimeRequestGeneration } from "./workspaceRuntimeRequests";

export function settingsPageGeneration(
  environment: EnvironmentPresentation | null,
  page: RegisteredSettingsPage,
) {
  return environment?.connection.phase === "connected"
    ? workspaceRuntimeRequestGeneration(environment.serverConfig, environment, page)
    : null;
}

/** The browser shares a registry across machines. Only the selected machine can admit a page. */
export function useSettingsPages(target?: EnvironmentPresentation | null) {
  const scope = useOptionalSettingsScope();
  const environment = target === undefined ? (scope?.environment ?? null) : target;
  const pages = useUiCompositionValue((snapshot) => snapshot.settingsPages);
  return pages.filter((page) => settingsPageGeneration(environment, page) !== null);
}

/** A page ID is its plugin's ID and one more segment. */
export function pluginIdOfSettingsPage(pageId: string) {
  return pageId.slice(0, pageId.lastIndexOf("/"));
}

/**
 * Settings names its target by machine, project group and checkout. The thread only rides along
 * so a page opened from it can return there; it never selects a target.
 */
export interface PluginSettingsSearch {
  readonly machine?: string;
  readonly project?: string;
  readonly checkout?: string;
  readonly projectId?: ProjectId;
  readonly threadId?: ThreadId;
  readonly resultKey?: string;
}

/**
 * Opens the details page of the plugin that declares `page`, at that page's options.
 * `search` is absent for an unscoped link, which keeps the Settings scope already selected. A
 * result key names a search hit and is only meaningful inside the scope that found it.
 */
export function pluginSettingsPageLink(
  page: { readonly id: string },
  search?: PluginSettingsSearch,
  resultKey?: string,
) {
  return {
    to: "/settings/plugins/$" as const,
    params: { _splat: pluginIdOfSettingsPage(page.id) },
    search: {
      ...search,
      page: page.id,
      ...(search && resultKey !== undefined && { resultKey }),
    },
  };
}

export interface PluginSettingsWorld {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly thread: (ref: ScopedThreadRef) => EnvironmentThreadShell | null;
  readonly grouping: ProjectGroupingSettings;
  readonly primaryEnvironmentId: EnvironmentId | null;
}

export function retainedPluginThread(
  target: { readonly environmentId: string; readonly projectId: string | null },
  shell: EnvironmentThreadShell | null,
): ThreadId | undefined {
  return shell &&
    shell.environmentId === target.environmentId &&
    (target.projectId === null || shell.projectId === target.projectId) &&
    shell.deletedAt === null &&
    shell.archivedAt === null
    ? shell.id
    : undefined;
}

/**
 * The Settings search that selects the one environment or checkout `scope` names, or null when
 * the host cannot vouch for it. A refused scope must not fall back to a broader target.
 */
export function pluginSettingsSearch(
  scope: PluginPageScope,
  world: PluginSettingsWorld,
): PluginSettingsSearch | null {
  const { environmentId, projectId, threadId } = scope;
  if (!environmentId) return projectId || threadId ? null : {};
  const shell = threadId
    ? world.thread({
        environmentId: EnvironmentId.make(environmentId),
        threadId: ThreadId.make(threadId),
      })
    : null;
  const thread = retainedPluginThread({ environmentId, projectId: projectId ?? null }, shell);
  const search = { machine: environmentId, ...(thread && { threadId: thread }) };
  if (!projectId) return search;
  // Group every project as Settings does: it lists one project per checkout, so a duplicate of
  // another project has no target of its own.
  for (const group of buildProjectGroups({
    projects: world.projects,
    settings: world.grouping,
    preferredEnvironmentId: world.primaryEnvironmentId,
  })) {
    const member = group.members.find(
      ({ project }) => project.environmentId === environmentId && project.id === projectId,
    );
    if (!member) continue;
    if (member.project.isScratch || member.project.archivedAt != null) return null;
    return {
      ...search,
      project: group.key,
      checkout: member.physicalProjectKey,
      projectId: member.project.id,
    };
  }
  return null;
}
