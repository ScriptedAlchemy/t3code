import {
  type PluginScreenStack,
  type PluginScreenTarget,
  reopenPluginScreen,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import { StackActions, type StackNavigationProp } from "nitro-ui-navigation";

import type { DetailRoutes, SettingsRoutes } from "../../routes.ts";

/**
 * Opens a plugin's screen on this tab's stack. One with a live `view` that is already open there
 * takes the new target and keeps its mounted page.
 */
export function openPluginScreen(
  navigation: Pick<
    StackNavigationProp<DetailRoutes> | StackNavigationProp<SettingsRoutes>,
    "dispatch" | "getState"
  >,
  target: PluginScreenTarget,
  view: true | undefined,
): void {
  const state: PluginScreenStack = navigation.getState();
  const reopened = view ? reopenPluginScreen(state, "PluginView", target) : null;
  navigation.dispatch(
    reopened ? { type: "RESET", payload: reopened } : StackActions.push("PluginView", target),
  );
}
