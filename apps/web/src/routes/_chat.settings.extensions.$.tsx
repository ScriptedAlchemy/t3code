import { createFileRoute } from "@tanstack/react-router";
import { PluginPageSurface } from "../components/plugins/PluginPageSurface";

export const Route = createFileRoute("/_chat/settings/extensions/$")({
  component: PluginRoute,
});

function PluginRoute() {
  const { _splat } = Route.useParams();
  return <PluginPageSurface id={_splat} kind="settings.page" />;
}
