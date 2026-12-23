import { createFileRoute, redirect } from "@tanstack/react-router";

import { PageUnavailable } from "../components/plugins/PluginPageSurface";
import { pluginIdOfSettingsPage } from "../components/plugins/pluginPageSettings";
import {
  refusesPluginSettingsSearch,
  validatePluginSettingsSearch,
} from "../components/plugins/pluginSettingsSearch";

// Plugin settings pages moved to the details page of the plugin that declares them.
export const Route = createFileRoute("/_chat/settings/extensions/$")({
  validateSearch: validatePluginSettingsSearch,
  beforeLoad: ({ params, search }) => {
    // Redirecting rebuilds the address without its invalid values, so refuse those here.
    if (refusesPluginSettingsSearch(search)) return;
    const page = params._splat ?? "";
    throw redirect({
      to: "/settings/plugins/$",
      params: { _splat: pluginIdOfSettingsPage(page) },
      search: { ...search, page },
      replace: true,
    });
  },
  component: PageUnavailable,
});
