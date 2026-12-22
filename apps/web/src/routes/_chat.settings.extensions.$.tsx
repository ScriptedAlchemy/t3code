import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

import { PageUnavailable } from "../components/plugins/PluginPageSurface";
import { PluginSettingsPage } from "../components/plugins/PluginSettingsPage";
import { readPluginPageResultKey } from "../components/plugins/pluginPageNavigation";

const readId = (value: unknown) =>
  typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
    ? value
    : undefined;

export const Route = createFileRoute("/_chat/settings/extensions/$")({
  // The settings route validates the Settings scope axes. Here are only what a plugin page adds:
  // the thread and result it was opened from, and the environment and project of a direct link.
  validateSearch: (raw: Record<string, unknown>) => {
    const environmentId = readId(raw.environmentId);
    const projectId = readId(raw.projectId);
    const threadId = readId(raw.threadId);
    const resultKey = readPluginPageResultKey(raw.resultKey);
    return {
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
  },
  component: PluginSettingsRoute,
});

function PluginSettingsRoute() {
  const { _splat } = Route.useParams();
  const search = Route.useSearch();
  const { environmentId, projectId, threadId, resultKey, machine, project, checkout } = search;
  if (
    (Object.hasOwn(search, "projectId") && !projectId) ||
    (Object.hasOwn(search, "environmentId") && !environmentId) ||
    (projectId && !environmentId && !(machine && project && checkout))
  )
    return <PageUnavailable />;
  return (
    <PluginSettingsPage
      id={_splat}
      threadId={threadId}
      resultKey={resultKey}
      environmentId={environmentId}
      projectId={projectId}
    />
  );
}
