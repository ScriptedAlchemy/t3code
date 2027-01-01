import { useAtomValue } from "@effect/atom-react";
import { pairedRuntimePage } from "@t3tools/client-runtime/pluginRuntime/contributions";
import {
  navigationPageHandlers,
  navigationPageMount,
  navigationPageRouteParams,
  navigationPageTarget,
} from "@t3tools/client-runtime/pluginRuntime/navigationPage";
import { pluginPageAdmitted, pluginReadOwner } from "@t3tools/client-runtime/pluginRuntime/search";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import type { DetailRoutes } from "../../routes.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { PluginSettingsPageView } from "../settings/PluginSettingsPageScreen.tsx";
import { PluginRuntimeView } from "./PluginRuntimeView.tsx";
import { PLUGIN_RUNTIME_ROUTES } from "./runtimeRoutes.ts";
import { useFeatureBridge } from "./useFeatureBridge.ts";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions.ts";

/**
 * A plugin's web navigation page, drawn by the server's plugin runtime. Opened by an `extensions/`
 * link or by a sibling page; a sibling is pushed onto this tab's stack, so Back returns here.
 */
export function PluginPageScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PluginPage"];
  const target = navigationPageTarget(params);
  const environmentId = EnvironmentId.make(params.environmentId);
  const selection = usePluginRuntimeSelection(environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  // The page reads only its own plugin's operations, in its own scope. A reloaded release or a
  // changed grant is a new context, so the page remounts and its old reads end.
  const bridge = useFeatureBridge(
    target ? pluginReadOwner(target.scope) : null,
    pluginPageAdmitted(config, environmentId, params.pluginId),
  );
  const feature = bridge.context;
  const pageId = `${params.pluginId}/${params.pageId}`;
  // A sibling, like an `extensions/` link, may name a native page paired with either page kind.
  const isPage = (id: string) => pairedRuntimePage(selection.contributions, id) !== null;
  const paired = pairedRuntimePage(selection.contributions, pageId);
  const contribution = selection.contributions.find(
    (entry) => entry.surface === "navigation.page" && entry.id === pageId,
  );
  const mount =
    target &&
    navigationPageMount({
      contributionId: pageId,
      scope: target.scope,
      ...(target.resultKey ? { resultKey: target.resultKey } : {}),
      ...(feature ? { feature } : {}),
    });

  // apps/mobile's native page paired with a settings page: the same values, saves and resets as
  // that settings page. Settings belong to an environment or project, never to a thread.
  if (target && paired?.surface === "settings.page")
    return (
      <PluginSettingsPageView
        params={{
          environmentId,
          pluginId: params.pluginId,
          contributionId: pageId,
          title: paired.title,
          projectId: target.scope.projectId ? ProjectId.make(target.scope.projectId) : null,
        }}
      />
    );
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: contribution?.title ?? m(msg("Plugin")) }} />
      {/* An invalid link mounts nothing; a page this server lacks says so in the runtime view. */}
      {!mount ? null : selection.status === "loading" ? (
        <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator />
        </View>
      ) : (
        <PluginRuntimeView
          key={JSON.stringify(mount)}
          environmentId={environmentId}
          mount={mount}
          label={contribution?.title ?? params.pageId}
          handlers={{
            ...bridge.handlers,
            ...navigationPageHandlers({
              mount,
              isShown: () => navigation.isFocused(),
              open: (next) => {
                // Only a page this environment serves is pushed.
                if (!isPage(`${next.pluginId}/${next.pageId}`)) return false;
                navigation.push(
                  PLUGIN_RUNTIME_ROUTES["navigation.page"],
                  navigationPageRouteParams(next),
                );
                return true;
              },
            }),
          }}
        />
      )}
    </View>
  );
}
