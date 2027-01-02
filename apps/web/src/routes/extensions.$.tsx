import { createFileRoute, redirect } from "@tanstack/react-router";

import { PluginPageSurface } from "../components/plugins/PluginPageSurface";
import { validatePluginPageSearch } from "../components/plugins/pluginPageNavigation";
import { ScreenViewPage } from "../components/plugins/ScreenViewPage";
import { SidebarInset } from "../components/ui/sidebar";
import { useUiCompositionValue } from "../federation/uiComposition";

export const Route = createFileRoute("/extensions/$")({
  beforeLoad: ({ context }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  validateSearch: validatePluginPageSearch,
  component: PluginPageRoute,
});

function PluginPageRoute() {
  const { _splat } = Route.useParams();
  const scope = Route.useSearch();
  const view = useUiCompositionValue((snapshot) =>
    snapshot.screenViews.find((entry) => entry.id === _splat),
  );
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto bg-background">
        {view ? (
          <ScreenViewPage viewId={view.id} scope={scope} />
        ) : (
          <PluginPageSurface id={_splat} scope={scope} />
        )}
      </div>
    </SidebarInset>
  );
}
