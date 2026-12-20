import { createFileRoute } from "@tanstack/react-router";

import { PluginSettingsPage } from "../components/plugins/PluginSettingsPage";

export const Route = createFileRoute("/_chat/settings/extensions/$")({
  component: PluginSettingsRoute,
});

function PluginSettingsRoute() {
  const { _splat } = Route.useParams();
  return <PluginSettingsPage id={_splat} />;
}
