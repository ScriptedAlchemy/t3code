import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { readPluginPageResultKey } from "./pluginPageNavigation";

const readId = (value: unknown) =>
  typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
    ? value
    : undefined;

/**
 * The settings route validates the Settings scope axes. Here are only what a plugin adds: the
 * settings page to open, the registry whose listing to show, the thread and result it was opened from, and the environment and project
 * of a direct link.
 */
export function validatePluginSettingsSearch(raw: Record<string, unknown>) {
  const environmentId = readId(raw.environmentId);
  const projectId = readId(raw.projectId);
  const threadId = readId(raw.threadId);
  const resultKey = readPluginPageResultKey(raw.resultKey);
  return {
    ...(Object.hasOwn(raw, "page") && { page: readId(raw.page) }),
    ...(Object.hasOwn(raw, "source") && { source: readId(raw.source) }),
    ...(Object.hasOwn(raw, "environmentId") && {
      environmentId: environmentId ? EnvironmentId.make(environmentId) : undefined,
    }),
    ...(Object.hasOwn(raw, "projectId") && {
      projectId: projectId ? ProjectId.make(projectId) : undefined,
    }),
    ...(Object.hasOwn(raw, "threadId") && {
      threadId: threadId ? ThreadId.make(threadId) : undefined,
    }),
    ...(Object.hasOwn(raw, "resultKey") && { resultKey }),
  };
}

/** A link that names a target it can't vouch for must not open on a broader one. */
export function refusesPluginSettingsSearch(
  search: ReturnType<typeof validatePluginSettingsSearch> & {
    readonly machine?: string | undefined;
    readonly project?: string | undefined;
    readonly checkout?: string | undefined;
  },
) {
  const { environmentId, projectId, machine, project, checkout } = search;
  return (
    (Object.hasOwn(search, "projectId") && !projectId) ||
    (Object.hasOwn(search, "environmentId") && !environmentId) ||
    (projectId !== undefined && !environmentId && !(machine && project && checkout))
  );
}
