import { createFileRoute } from "@tanstack/react-router";
import { PluginPageSurface } from "../components/plugins/PluginPageSurface";

import { validatePluginPageSearch } from "../components/plugins/pluginPageNavigation";

export const Route = createFileRoute("/_chat/settings/extensions/$")({
  validateSearch: validatePluginPageSearch,
  component: PluginRoute,
});

function PluginRoute() {
  const { _splat } = Route.useParams();
  const search = Route.useSearch();
  return (
    <PluginPageSurface
      scope={validatePluginPageSearch({ ...search })}
      id={_splat}
      kind="settings.page"
    />
  );
}
