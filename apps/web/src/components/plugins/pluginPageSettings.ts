import { EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ExtensionSettingValue } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  buildProjectGroups,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type {
  PluginPageScope,
  PluginSettingField,
  PluginSettingState,
} from "@t3tools/plugin-api/ui";
import { useUiCompositionValue } from "../../federation/uiComposition";

export function useSettingsPages() {
  return useUiCompositionValue((snapshot) => snapshot.settingsPages);
}

/** The host owns these keys, so a plugin cannot read or overwrite another plugin's values. */
export function extensionSettingKey(pageId: string, fieldId: string, projectId: ProjectId | null) {
  return JSON.stringify([pageId, fieldId, projectId]);
}

export function acceptsPluginSetting(
  field: PluginSettingField,
  value: unknown,
): value is ExtensionSettingValue {
  switch (field.kind) {
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "text":
      return typeof value === "string" && value.length <= 4096;
    case "secret-reference":
      return isSecretReference(value);
  }
}

/** A project value wins over the environment value, which wins over the declared default. */
export function resolvePluginSetting(
  pageId: string,
  field: PluginSettingField,
  projectId: ProjectId | null,
  saved: Readonly<Record<string, ExtensionSettingValue>>,
): PluginSettingState {
  for (const id of projectId ? [projectId, null] : [null]) {
    const source = id ? ("project" as const) : ("environment" as const);
    if (!field.scopes.includes(source)) continue;
    const value = saved[extensionSettingKey(pageId, field.id, id)];
    if (acceptsPluginSetting(field, value))
      return Object.freeze({
        value: typeof value === "object" ? Object.freeze({ ...value }) : value,
        source,
      });
  }
  return Object.freeze({ value: field.default, source: "default" as const });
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
