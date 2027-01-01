import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  navigationPageHandlers,
  navigationPageMount,
  navigationPageRouteParams,
  type NavigationPageTarget,
} from "@t3tools/client-runtime/pluginRuntime/navigationPage";
import { pluginPageAdmitted, pluginReadOwner } from "@t3tools/client-runtime/pluginRuntime/search";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { NativePageEntry } from "@t3tools/plugin-api/native-registry";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppActivityIndicator } from "../components/ui/AppActivityIndicator";
import { AppBar } from "../components/ui/AppBar";
import { useBarOverlap } from "../components/ui/useBarInset";
import { PluginRuntimeView } from "../features/plugins/PluginRuntimeView";
import { PLUGIN_RUNTIME_ROUTES } from "../features/plugins/runtimeRoutes";
import { useFeatureBridge } from "../features/plugins/useFeatureBridge";
import { usePluginRuntimeSelection } from "../features/plugins/usePluginRuntimeContributions";
import { serverEnvironment } from "../state/server";

/**
 * A plugin's web navigation page on a route no native page answers, drawn by the server's plugin
 * runtime. The route, its deep link and Back are the native page's own; a sibling the page opens is
 * pushed onto this stack, so Back returns here.
 */
export function RuntimeNavigationPage(props: {
  readonly target: NavigationPageTarget;
  readonly nativePages: ReadonlyArray<NativePageEntry>;
  readonly isSheet: boolean;
  readonly back: () => void;
}) {
  const { target } = props;
  const gt = useGT();
  const navigation = useNavigation();
  const overlap = useBarOverlap();
  const environmentId = EnvironmentId.make(target.scope.environmentId);
  const selection = usePluginRuntimeSelection(environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  // The page reads only its own plugin's operations, in its own scope. A reloaded release or a
  // changed grant is a new context, so the page remounts and its old reads end.
  const bridge = useFeatureBridge(
    pluginReadOwner(target.scope),
    pluginPageAdmitted(config, environmentId, target.pluginId),
  );
  const feature = bridge.context;
  const pageId = `${target.pluginId}/${target.pageId}`;
  const isPage = (id: string) =>
    selection.contributions.some(
      (contribution) => contribution.surface === "navigation.page" && contribution.id === id,
    );
  const contribution = selection.contributions.find(
    (entry) => entry.surface === "navigation.page" && entry.id === pageId,
  );
  const mount = navigationPageMount({
    contributionId: pageId,
    scope: target.scope,
    ...(target.resultKey ? { resultKey: target.resultKey } : {}),
    ...(feature ? { feature } : {}),
  });
  const title = contribution?.title ?? gt`Extensions`;

  // The runtime view says when to connect, and when this server does not run the page.
  const body = (() => {
    if (mount === null) return null;
    if (selection.status === "loading") return <AppActivityIndicator />;
    return (
      <PluginRuntimeView
        key={JSON.stringify(mount)}
        environmentId={environmentId}
        mount={mount}
        label={contribution?.title ?? target.pageId}
        handlers={{
          ...bridge.handlers,
          ...navigationPageHandlers({
            mount,
            isShown: () => navigation.isFocused(),
            open: (next) => {
              const id = `${next.pluginId}/${next.pageId}`;
              // Only a page this environment serves, natively or in the runtime, is pushed.
              const native = props.nativePages.some(
                (page) =>
                  page.release.pluginId === next.pluginId &&
                  page.declaration.localId === next.pageId,
              );
              if (!native && !isPage(id)) return false;
              navigation.dispatch(
                StackActions.push(
                  PLUGIN_RUNTIME_ROUTES["navigation.page"],
                  navigationPageRouteParams(next),
                ),
              );
              return true;
            },
          }),
        }}
      />
    );
  })();

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={title}
        {...(props.isSheet ? { onClose: props.back } : { onBack: props.back })}
      />
      <View className="flex-1" style={{ marginTop: overlap }}>
        {body}
      </View>
    </View>
  );
}
