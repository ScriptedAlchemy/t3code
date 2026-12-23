import { createFileRoute } from "@tanstack/react-router";

import { PageUnavailable } from "../components/plugins/PluginPageSurface";
import {
  refusesPluginSettingsSearch,
  validatePluginSettingsSearch,
} from "../components/plugins/pluginSettingsSearch";
import { DirectProjectPage } from "../components/plugins/PluginSettingsPage";
import { PluginDetailsPanel } from "../components/settings/PluginDetailsPanel";
import { SettingsPageContainer } from "../components/settings/settingsLayout";

export const Route = createFileRoute("/_chat/settings/plugins/$")({
  validateSearch: validatePluginSettingsSearch,
  component: PluginDetailsRoute,
});

function PluginDetailsRoute() {
  const { _splat } = Route.useParams();
  const search = Route.useSearch();
  const { environmentId, projectId, threadId, resultKey, page, source } = search;
  if (!_splat || refusesPluginSettingsSearch(search))
    return (
      <SettingsPageContainer>
        <PageUnavailable />
      </SettingsPageContainer>
    );
  if (environmentId && projectId)
    return (
      <DirectProjectPage
        id={page}
        threadId={threadId}
        resultKey={resultKey}
        environmentId={environmentId}
        projectId={projectId}
      />
    );
  return (
    <PluginDetailsPanel
      key={JSON.stringify([_splat, source])}
      pluginId={_splat}
      source={source}
      page={page}
      projectId={projectId}
      threadId={threadId}
      resultKey={resultKey}
    />
  );
}
